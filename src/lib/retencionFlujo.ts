import { supabaseAdmin as supabase } from '@/lib/supabaseAdmin';
import { getResendClient, DEFAULT_RESEND_FROM } from '@/lib/emailClient';
import { TheFactoryHKA } from '@/lib/thefactoryhka';
import { isFictitiousEmail } from '@/lib/formatters';

/**
 * FLUJO DE PAGOS CON RETENCIÓN DE IVA (agentes de retención, 75%)
 *
 *  1. Caja cobra con retención  → detalles.monto_retencion_iva > 0
 *  2. Se emite la factura en TFHKA SIN enviarla al contribuyente     → retencion.estado = 'esperando_planilla'
 *     y se le envían por correo SOLO los datos de la factura para que llene su planilla.
 *  3. El contribuyente sube la planilla en Soy Contribuyente → Retenciones → retencion.estado = 'planilla_recibida'
 *  4. Hacienda verifica:  Aprobar → se envía la factura por correo  → retencion.estado = 'aprobada'
 *                         Rechazar → se avisa y puede subirla de nuevo → retencion.estado = 'rechazada'
 *
 * El estado vive en pagos_reportados.detalles.factura_digital.retencion
 */

export type EstadoRetencion = 'esperando_planilla' | 'planilla_recibida' | 'aprobada' | 'rechazada';

export interface RetencionPago {
  estado: EstadoRetencion;
  base: number;
  iva: number;
  retenido: number;
  total: number;
  /** total - retenido (lo que efectivamente pagó en caja) */
  pagado: number;
  exento?: number;
  subtotal?: number;
  retencion_id?: string;
  datos_enviados_at?: string;
  datos_enviados_a?: string;
  planilla_recibida_at?: string;
  revisado_at?: string;
  revisado_por?: string;
  motivo_rechazo?: string;
  factura_enviada_at?: string;
  factura_enviada_a?: string;
}

export const PORC_RETENCION = 0.75;
export const RIF_IAMEC = 'G-20008614-9';
export const NOMBRE_IAMEC = 'Instituto Autónomo Municipal de Ecosocialismo Naguanagua (IAMEC)';

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const fmtBs = (n: number) => (Number(n) || 0).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s: any) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));

export const parseDet = (d: any): any => {
  if (!d) return {};
  if (typeof d === 'string') { try { return JSON.parse(d); } catch { return {}; } }
  return d;
};

export const pagoTieneRetencion = (det: any): boolean => {
  if (!det) return false;
  if ((parseFloat(String(det.monto_retencion_iva || 0)) || 0) > 0) return true;
  if ((parseFloat(String(det.retencion_iva || 0)) || 0) > 0) return true;
  if (det.factura_digital?.retencion) return true;
  if (det.agente_retencion === true) return true;
  return false;
};

/** Correo real del contribuyente (null si no tiene o es ficticio / comodín). */
export async function correoContribuyente(identidad: string, det?: any): Promise<string | null> {
  const fallback = TheFactoryHKA.getFallbackEmail().toLowerCase();
  const backup = TheFactoryHKA.getBackupEmail().toLowerCase();
  const limpiarValido = (raw: any): string | null => {
    const c = String(raw || '').trim().toLowerCase();
    if (!c || !c.includes('@') || isFictitiousEmail(c) || c === fallback || c === backup) return null;
    return c;
  };

  const rawId = String(identidad || '').trim().toUpperCase();
  const sinGuion = rawId.replace(/-/g, '');
  const conGuion = /^[VEJPG]\d/.test(sinGuion) ? `${sinGuion[0]}-${sinGuion.slice(1)}` : rawId;
  const identVariants = Array.from(new Set([rawId, sinGuion, conGuion].filter(Boolean)));

  // 1. Priorizar correo vivo de la ficha del inmueble específico del pago
  const codInm = String(det?.codigo_inmueble || det?.cod_inmueble || '').trim().toUpperCase();
  if (codInm) {
    const { data: inmCod } = await supabase
      .from('inmuebles')
      .select('correo_electronico')
      .ilike('inmueble', codInm)
      .limit(1)
      .maybeSingle();
    const ok = limpiarValido(inmCod?.correo_electronico);
    if (ok) return ok;
  }

  // 2. Buscar en cualquier inmueble del contribuyente (con/sin guion), saltando correos ficticios
  if (identVariants.length > 0) {
    const { data: inms } = await supabase
      .from('inmuebles')
      .select('correo_electronico')
      .in('identidad', identVariants)
      .not('correo_electronico', 'is', null)
      .limit(20);
    for (const row of inms || []) {
      const ok = limpiarValido((row as any)?.correo_electronico);
      if (ok) return ok;
    }

    // 3. Buscar en contribuyentes (con/sin guion)
    const { data: conts } = await supabase
      .from('contribuyentes')
      .select('email')
      .in('identidad', identVariants)
      .limit(5);
    for (const row of conts || []) {
      const ok = limpiarValido((row as any)?.email);
      if (ok) return ok;
    }

    // 4. Buscar en condominios si aplica
    const codCondo = String(det?.codigo_condominio || det?.condominio?.codigo || '').trim().toUpperCase();
    const { data: condos } = codCondo
      ? await supabase.from('condominios').select('correo').ilike('codigo', codCondo).limit(2)
      : await supabase.from('condominios').select('correo').in('identidad', identVariants).limit(2);
    for (const row of condos || []) {
      const ok = limpiarValido((row as any)?.correo);
      if (ok) return ok;
    }
  }

  // 5. Fallback al correo guardado en detalles del pago
  return limpiarValido(det?.correo) || limpiarValido(det?.factura_digital?.correo_utilizado) || null;
}

function marco(titulo: string, subtitulo: string, cuerpo: string): string {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><title>${esc(titulo)} - IAMEC Naguanagua</title></head>
<body style="margin:0;padding:0;background:#f8fafc;font-family:Arial,Helvetica,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;padding:30px 0;"><tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;max-width:600px;border:1px solid #e2e8f0;">
<tr><td style="background:linear-gradient(135deg,#092617 0%,#11422b 100%);padding:24px;text-align:center;border-bottom:3px solid #b8cd29;">
<div style="color:#b8cd29;font-size:11px;font-weight:bold;letter-spacing:2px;">ALCALDÍA BOLIVARIANA DE NAGUANAGUA &bull; IAMEC</div>
<h1 style="margin:6px 0 0;color:#ffffff;font-size:18px;">${esc(titulo)}</h1>
<p style="margin:6px 0 0;color:#dcfce7;font-size:12px;">${esc(subtitulo)}</p></td></tr>
<tr><td style="padding:28px;">${cuerpo}</td></tr>
<tr><td style="background:#f1f5f9;padding:16px 24px;text-align:center;border-top:1px solid #e2e8f0;font-size:11px;color:#64748b;">
${esc(NOMBRE_IAMEC)} &bull; R.I.F. ${RIF_IAMEC}<br>Naguanagua, Estado Carabobo</td></tr>
</table></td></tr></table></body></html>`;
}

const fila = (k: string, v: string, fuerte = false) =>
  `<tr><td style="padding:7px 10px;color:#64748b;border-bottom:1px solid #e2e8f0;">${esc(k)}</td><td style="padding:7px 10px;text-align:right;color:#0f172a;border-bottom:1px solid #e2e8f0;${fuerte ? 'font-weight:bold;' : ''}">${v}</td></tr>`;

export function htmlDatosFactura(p: {
  contribuyente: string; identidad: string; numeroDocumento: string; numeroControl: string; fechaEmision: string;
  ret: RetencionPago; portalUrl: string; esCopiaInterna?: boolean; correoCliente?: string | null;
}): string {
  const fecha = new Intl.DateTimeFormat('es-VE', { timeZone: 'America/Caracas', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(p.fechaEmision));
  const tieneExento = Boolean(p.ret.exento && p.ret.exento > 0);
  const subtotalVal = p.ret.subtotal || (tieneExento ? r2(p.ret.base + (p.ret.exento || 0)) : p.ret.base);

  const cuerpo = `
${p.esCopiaInterna ? `<p style="margin:0 0 14px;padding:8px 12px;background:#fef3c7;color:#92400e;font-size:12px;font-weight:bold;border-radius:6px;">COPIA DE ARCHIVO &mdash; ${p.correoCliente ? `enviado a ${esc(p.correoCliente)}` : 'el contribuyente NO tiene correo registrado: entregue estos datos por otra vía'}</p>` : ''}
<p style="margin:0 0 14px;font-size:15px;color:#1e293b;">Estimado(a) <strong>${esc(p.contribuyente)}</strong> (R.I.F.: <strong>${esc(p.identidad)}</strong>),</p>
<p style="margin:0 0 18px;font-size:14px;color:#475569;line-height:1.6;">Hemos recibido su pago del Servicio de Aseo Urbano. Como <strong>Agente de Retención de IVA</strong>, a continuación le indicamos los datos de la factura para que elabore su <strong>comprobante de retención</strong>:</p>
<table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:18px;">
${fila('Emisor', `${esc(NOMBRE_IAMEC)}`)}
${fila('R.I.F. del emisor', RIF_IAMEC, true)}
${fila('N° de Factura', esc(p.numeroDocumento || '-'), true)}
${fila('N° de Control', esc(p.numeroControl || '-'), true)}
${fila('Fecha de emisión', esc(fecha))}
${tieneExento ? fila('Subtotal', `Bs ${fmtBs(subtotalVal)}`) : ''}
${tieneExento ? fila('Exento', `Bs ${fmtBs(p.ret.exento || 0)}`) : ''}
${fila(tieneExento ? 'Base imponible (G)' : 'Base imponible', `Bs ${fmtBs(p.ret.base)}`)}
${fila('IVA (16%)', `Bs ${fmtBs(p.ret.iva)}`)}
${fila('Total factura', `Bs ${fmtBs(p.ret.total)}`, true)}
${fila('IVA retenido (75%)', `<span style="color:#b91c1c;">Bs ${fmtBs(p.ret.retenido)}</span>`, true)}
${fila('Monto pagado', `Bs ${fmtBs(p.ret.pagado)}`)}
</table>
<div style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:8px;padding:14px 16px;font-size:13px;color:#065f46;line-height:1.6;">
<strong>Siguiente paso:</strong> ingrese a <strong>Soy Contribuyente</strong> &rarr; <strong>Retenciones</strong>, seleccione esta factura y suba su comprobante de retención (PDF).<br>
Una vez verificado y aprobado por la Dirección de Hacienda, le enviaremos la <strong>factura fiscal digital</strong> a este correo.
${p.portalUrl ? `<div style="text-align:center;margin-top:12px;"><a href="${esc(p.portalUrl)}" style="display:inline-block;background:#166534;color:#ffffff;text-decoration:none;padding:10px 20px;border-radius:6px;font-weight:bold;">Subir comprobante de retención</a></div>` : ''}
</div>
<div style="margin:16px 0 0;padding:12px;background:#fef3c7;border:1px dashed #f59e0b;border-radius:8px;font-size:12px;color:#92400e;text-align:center;line-height:1.4;">
<strong>AVISO FISCAL:</strong> Este correo NO contiene la factura fiscal ni ningún archivo adjunto. Su factura fiscal definitiva le será enviada automáticamente una vez que la Dirección de Hacienda verifique y apruebe su comprobante de retención.
</div>
<p style="margin:16px 0 0;font-size:11px;color:#94a3b8;text-align:center;">Instituto Autónomo Municipal de Ecosocialismo Naguanagua (IAMEC)</p>`;
  return marco('DATOS PARA SU COMPROBANTE DE RETENCIÓN', 'AGENTE DE RETENCIÓN DE IVA (75%)', cuerpo);
}

export function htmlRechazo(p: { contribuyente: string; numeroDocumento: string; motivo: string; portalUrl: string }): string {
  const cuerpo = `
<p style="margin:0 0 14px;font-size:15px;color:#1e293b;">Estimado(a) <strong>${esc(p.contribuyente)}</strong>,</p>
<p style="margin:0 0 14px;font-size:14px;color:#475569;line-height:1.6;">Su comprobante de retención para la factura <strong>N° ${esc(p.numeroDocumento)}</strong> no pudo ser aprobado por el siguiente motivo:</p>
<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:12px 14px;color:#991b1b;font-size:14px;margin-bottom:16px;">${esc(p.motivo)}</div>
<p style="margin:0;font-size:14px;color:#475569;line-height:1.6;">Por favor corrija y suba nuevamente el comprobante en <strong>Soy Contribuyente &rarr; Retenciones</strong>.</p>
${p.portalUrl ? `<div style="text-align:center;margin-top:14px;"><a href="${esc(p.portalUrl)}" style="display:inline-block;background:#166534;color:#ffffff;text-decoration:none;padding:10px 20px;border-radius:6px;font-weight:bold;">Subir comprobante corregido</a></div>` : ''}`;
  return marco('COMPROBANTE DE RETENCIÓN RECHAZADO', 'AGENTE DE RETENCIÓN DE IVA', cuerpo);
}

export const portalRetencionesUrl = (origin?: string) => {
  const base = (origin || process.env.NEXT_PUBLIC_SITE_URL || process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, '');
  return base ? `${base}/portal/retenciones` : '';
};

/** Totales de la retención a partir de los totales de la factura emitida. */
export function calcularRetencion(baseGravada: number, totalIva: number, totalExento: number = 0, porcentaje: number = 75): Omit<RetencionPago, 'estado'> {
  const base = r2(baseGravada), iva = r2(totalIva), exento = r2(totalExento);
  const subtotal = r2(base + exento);
  const factor = Number(porcentaje) === 100 ? 1.0 : PORC_RETENCION;
  const retenido = r2(iva * factor);
  const total = r2(subtotal + iva);
  return { base, iva, retenido, total, pagado: r2(total - retenido), exento, subtotal };
}

/**
 * Envía al contribuyente los DATOS de la factura (no la factura) para que llene su planilla,
 * con copia al archivo interno. Actualiza retencion.datos_enviados_at.
 */
export async function enviarDatosFacturaRetencion(pagoId: string, portalUrl?: string): Promise<{ ok: boolean; correo: string | null; error?: string }> {
  const { data: pago, error } = await supabase.from('pagos_reportados').select('id, identidad, detalles').eq('id', pagoId).maybeSingle();
  if (error || !pago) return { ok: false, correo: null, error: error?.message || 'Pago no encontrado' };
  const det = parseDet(pago.detalles);
  const fd = det.factura_digital || {};
  const ret: RetencionPago | undefined = fd.retencion;
  if (!fd.emitida || !ret) return { ok: false, correo: null, error: 'La factura no está emitida o el pago no tiene retención.' };

  const correo = await correoContribuyente(pago.identidad, det);
  const contribuyente = det.contribuyente || pago.identidad;

  // MODO DE PRUEBA: Bloquear envíos de correos de retención
  if (TheFactoryHKA.isDemoMode() && process.env.RESEND_FORCE_ENABLE !== 'true') {
    console.log('[retencionFlujo] Entorno de prueba / DEMO: Notificación por correo a agente de retención omitida.');
    fd.retencion = { ...ret, datos_enviados_at: new Date().toISOString(), datos_enviados_a: correo || 'simulado@modo-prueba.local' };
    det.factura_digital = fd;
    await supabase.from('pagos_reportados').update({ detalles: det }).eq('id', pagoId);
    return { ok: true, correo, error: undefined };
  }

  const base = { contribuyente, identidad: pago.identidad, numeroDocumento: fd.numero_documento || '', numeroControl: fd.numero_control || '', fechaEmision: fd.fecha_emision || new Date().toISOString(), ret, portalUrl: portalUrl || portalRetencionesUrl() };
  const resend = getResendClient();
  const backup = TheFactoryHKA.getBackupEmail();
  let okCliente = false; let err: string | undefined;
  try {
    if (correo) {
      const r: any = await resend.emails.send({ from: DEFAULT_RESEND_FROM, to: [correo], subject: `Datos de su factura N° ${base.numeroDocumento} para comprobante de retención - IAMEC Naguanagua`, html: htmlDatosFactura(base) });
      if (r?.error) throw new Error(r.error.message || 'Error enviando');
      okCliente = true;
    }
  } catch (e: any) { err = e.message; }
  try {
    await resend.emails.send({ from: DEFAULT_RESEND_FROM, to: [backup], subject: `[ARCHIVO] Datos retención factura N° ${base.numeroDocumento} - ${contribuyente}`, html: htmlDatosFactura({ ...base, esCopiaInterna: true, correoCliente: correo }) });
  } catch { /* copia interna best-effort */ }

  fd.retencion = { ...ret, datos_enviados_at: okCliente ? new Date().toISOString() : ret.datos_enviados_at, datos_enviados_a: okCliente ? correo! : ret.datos_enviados_a };
  det.factura_digital = fd;
  await supabase.from('pagos_reportados').update({ detalles: det }).eq('id', pagoId);
  return { ok: okCliente, correo, error: correo ? err : 'El contribuyente no tiene correo registrado.' };
}

/** Busca el pago asociado a una planilla de retención. */
export async function pagoDeRetencion(retencionId: string): Promise<any | null> {
  const { data } = await supabase
    .from('pagos_reportados')
    .select('id, identidad, monto, detalles')
    .eq('detalles->factura_digital->retencion->>retencion_id', retencionId)
    .limit(1);
  if (data?.[0]) return data[0];

  // Fallback 1: Buscar en retenciones_iva para extraer identidad y posibles datos de factura
  const { data: retRow } = await supabase
    .from('retenciones_iva')
    .select('*')
    .eq('id', retencionId)
    .maybeSingle();

  if (!retRow) return null;

  // Buscar por número de documento en codigo_retencion (ej: FAC-90001151678 o 90001151678)
  const docMatch = String(retRow.codigo_retencion || retRow.planilla_url || '').match(/(\d{8,12})/);
  if (docMatch) {
    const docNum = docMatch[1];
    const { data: byDoc } = await supabase
      .from('pagos_reportados')
      .select('id, identidad, monto, detalles')
      .or(`detalles.ilike.%${docNum}%`)
      .limit(5);
    const foundDoc = (byDoc || []).find((p: any) => {
      const d = parseDet(p.detalles);
      return String(d.factura_digital?.numero_documento || d.factura_digital?.tfhka_seq || '').includes(docNum);
    }) || byDoc?.[0];
    if (foundDoc) return foundDoc;
  }

  // Buscar por número de control de factura si está presente
  if (retRow.factura_control) {
    const ctrlClean = String(retRow.factura_control).replace(/[,()]/g, '').trim();
    const idLimpio = (retRow.identidad || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    const { data: byCtrl } = await supabase
      .from('pagos_reportados')
      .select('id, identidad, monto, detalles')
      .or(`detalles.ilike.%${ctrlClean}%`)
      .limit(10);
    const foundCtrl = (byCtrl || []).find((p: any) => {
      const d = parseDet(p.detalles);
      const pId = (p.identidad || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
      return d.factura_digital?.numero_control === ctrlClean && (!idLimpio || pId === idLimpio);
    });
    if (foundCtrl) return foundCtrl;
  }

  // Fallback 2: Buscar pagos emitidos con retención para esta identidad (con y sin guion)
  if (retRow.identidad) {
    const safeRetId = String(retRow.identidad).replace(/[,()]/g, '').trim();
    const idLimpio = safeRetId.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    const idConGuion = idLimpio.length > 1 ? `${idLimpio[0]}-${idLimpio.slice(1)}` : idLimpio;
    const { data: byIdent } = await supabase
      .from('pagos_reportados')
      .select('id, identidad, monto, detalles')
      .or(`identidad.eq.${safeRetId},identidad.eq.${idLimpio},identidad.eq.${idConGuion}`)
      .order('created_at', { ascending: false })
      .limit(25);

    const matchIdent = (byIdent || []).find((p: any) => {
      const d = parseDet(p.detalles);
      if (!d.factura_digital?.emitida) return false;
      if (d.factura_digital?.retencion) return true;
      if (parseFloat(String(d.monto_retencion_iva || d.retencion_iva || 0)) > 0) return true;
      return false;
    });

    if (matchIdent) return matchIdent;
  }

  return null;
}


/**
 * Anula/cancela las retenciones vinculadas a un pago o factura cuando ésta es anulada, rechazada o eliminada:
 *  1) Marca (o elimina si eliminarPagoRetencion=true) los pagos_reportados con tipo='Retencion de IVA' y detalles->>pago_vinculado = pagoId.
 *  2) Marca como 'Anulada' las filas en retenciones_iva asociadas por retencionId, factura_control o codigo_retencion (FAC-<doc>),
 *     siempre que no estén vinculadas a otro pago/factura activo vigente.
 */
export async function anularRetencionesDePago(
  sb: typeof supabase,
  params: {
    pagoId: string;
    identidad?: string;
    numeroControl?: string;
    numeroDocumento?: string;
    retencionId?: string;
    motivo?: string;
    eliminarPagoRetencion?: boolean;
  }
): Promise<void> {
  const pagoId = String(params.pagoId || '').trim();
  const motivo = String(params.motivo || 'Anulada automáticamente: factura o pago de origen fue anulado o eliminado.').trim();
  const ctrl = String(params.numeroControl || '').trim();
  const docNum = String(params.numeroDocumento || '').trim();
  const retId = String(params.retencionId || '').trim();

  // 1. Cancelar o eliminar filas hijas tipo 'Retencion de IVA' en pagos_reportados
  if (pagoId) {
    try {
      if (params.eliminarPagoRetencion) {
        await sb
          .from('pagos_reportados')
          .delete()
          .eq('tipo', 'Retencion de IVA')
          .filter('detalles->>pago_vinculado', 'eq', pagoId);
      } else {
        const { data: linkedRets } = await sb
          .from('pagos_reportados')
          .select('id, detalles')
          .eq('tipo', 'Retencion de IVA')
          .filter('detalles->>pago_vinculado', 'eq', pagoId);
        for (const lr of linkedRets || []) {
          const lrDet = parseDet(lr.detalles);
          lrDet.nota_anulacion = motivo;
          lrDet.fecha_anulacion = new Date().toISOString();
          await sb.from('pagos_reportados').update({ estado: 'Rechazado', detalles: lrDet }).eq('id', lr.id);
        }
      }
    } catch (e) {
      console.warn('[anularRetencionesDePago] Error limpiando pagos_reportados Retencion de IVA:', e);
    }
  }

  // 2. Buscar filas en retenciones_iva asociadas
  try {
    const orFilters: string[] = [];
    if (retId) orFilters.push(`id.eq.${retId}`);
    if (ctrl) orFilters.push(`factura_control.eq.${ctrl}`);
    if (docNum) orFilters.push(`codigo_retencion.eq.FAC-${docNum}`);
    if (orFilters.length === 0) return;

    const { data: candRets } = await sb
      .from('retenciones_iva')
      .select('id, identidad, factura_control, codigo_retencion, estado')
      .or(orFilters.join(','))
      .neq('estado', 'Anulada');

    for (const r of candRets || []) {
      const rCtrl = String(r.factura_control || '').trim();
      const rCod = String(r.codigo_retencion || '').trim();
      const rDoc = rCod.toUpperCase().startsWith('FAC-') ? rCod.slice(4).trim() : '';

      // Verificar si existe OTRO pago activo (no anulado ni rechazado) usando esta misma retención
      let tieneOtroPagoActivo = false;
      const identRaw = String(r.identidad || params.identidad || '').trim();
      if (identRaw) {
        const digits = identRaw.replace(/[^0-9]/g, '').replace(/^0+/, '');
        const { data: pagosCheck } = digits.length >= 5
          ? await sb
              .from('pagos_reportados')
              .select('id, estado, detalles')
              .ilike('identidad', `%${digits.slice(-7)}%`)
              .not('estado', 'in', '(Rechazado,Anulado,Reversado,Condonado)')
              .neq('id', pagoId || '00000000-0000-0000-0000-000000000000')
              .limit(30)
          : { data: [] as any[] };
        for (const pc of pagosCheck || []) {
          const pDet = parseDet(pc.detalles);
          const pFd = pDet?.factura_digital || {};
          if (pFd.anulada === true || pFd.nota_credito?.emitida === true) continue;
          const matchRetId = pFd.retencion?.retencion_id && String(pFd.retencion.retencion_id) === String(r.id);
          const matchCtrl = rCtrl && pFd.numero_control && String(pFd.numero_control).trim() === rCtrl;
          const matchDoc = rDoc && pFd.numero_documento && String(pFd.numero_documento).trim() === rDoc;
          if (matchRetId || matchCtrl || matchDoc) {
            tieneOtroPagoActivo = true;
            break;
          }
        }
      }

      if (!tieneOtroPagoActivo) {
        await sb
          .from('retenciones_iva')
          .update({ estado: 'Anulada', motivo_rechazo: motivo })
          .eq('id', r.id);
      }
    }
  } catch (e) {
    console.warn('[anularRetencionesDePago] Error actualizando retenciones_iva:', e);
  }
}
