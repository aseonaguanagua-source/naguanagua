import { NextResponse } from 'next/server';
import { supabaseAdmin as supabase } from '@/lib/supabaseAdmin';
import { TheFactoryHKA } from '@/lib/thefactoryhka';
import { anularRetencionesDePago } from '@/lib/retencionFlujo';
import { isResidencialInm, cleanClasificacionActividad } from '@/lib/calculos';
import { enviarFacturaConCopiaInterna, enviarNotificacionAnulacionFactura } from '@/lib/facturaMailer';
import { isFictitiousEmail } from '@/lib/formatters';
import { pagoTieneRetencion, calcularRetencion, enviarDatosFacturaRetencion, portalRetencionesUrl } from '@/lib/retencionFlujo';
import { extraerCodigoInmueble } from '@/lib/documentoPago';
import { descontarSaldoFavor } from '@/lib/saldoFavor';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Mutex en memoria para serializar la asignación de correlativos de Nota de Crédito
let ncCorrelativoMutex: Promise<number> = Promise.resolve(0);
let ultimoNcAsignadoMemoria = 0;

/** Siguiente N° de Nota de Crédito (correlativo propio Tipo 03, serie vacía) protegido con mutex y máximo numérico real. */
async function siguienteNumeroNotaCredito(sb: any): Promise<number> {
  const nextPromise = ncCorrelativoMutex.catch(() => 0).then(async () => {
    const ultTfhka = await TheFactoryHKA.ultimoDocumento('', '03');
    let ultDb = 0;
    try {
      const { data } = await sb
        .from('pagos_reportados')
        .select('detalles')
        .not('detalles->factura_digital->nota_credito->tfhka_seq', 'is', null)
        .order('created_at', { ascending: false })
        .limit(200);
      for (const row of data || []) {
        const d = row?.detalles;
        const nc = (typeof d === 'string' ? JSON.parse(d) : d)?.factura_digital?.nota_credito;
        const seq = parseInt(String(nc?.tfhka_seq ?? nc?.numero_documento ?? 0), 10) || 0;
        if (seq > ultDb) ultDb = seq;
      }
    } catch { /* sin registros */ }
    const siguiente = Math.max(ultTfhka ?? 0, ultDb, ultimoNcAsignadoMemoria) + 1;
    ultimoNcAsignadoMemoria = siguiente;
    return siguiente;
  });

  ncCorrelativoMutex = nextPromise;
  return nextPromise;
}

function numeroALetras(monto: number): string {
  const unidades = ['', 'UN', 'DOS', 'TRES', 'CUATRO', 'CINCO', 'SEIS', 'SIETE', 'OCHO', 'NUEVE'];
  const decenas = ['', 'DIEZ', 'VEINTE', 'TREINTA', 'CUARENTA', 'CINCUENTA', 'SESENTA', 'SETENTA', 'OCHENTA', 'NOVENTA'];
  const especiales: Record<number, string> = {
    11: 'ONCE', 12: 'DOCE', 13: 'TRECE', 14: 'CATORCE', 15: 'QUINCE',
    16: 'DIECISEIS', 17: 'DIECISIETE', 18: 'DIECIOCHO', 19: 'DIECINUEVE',
    21: 'VEINTIUN', 22: 'VEINTIDOS', 23: 'VEINTITRES', 24: 'VEINTICUATRO', 25: 'VEINTICINCO',
    26: 'VEINTISEIS', 27: 'VEINTISIETE', 28: 'VEINTIOCHO', 29: 'VEINTINUEVE'
  };
  const centenas = ['', 'CIENTO', 'DOSCIENTOS', 'TRESCIENTOS', 'CUATROCIENTOS', 'QUINIENTOS', 'SEISCIENTOS', 'SETECIENTOS', 'OCHOCIENTOS', 'NOVECIENTOS'];

  function convertirGrupo(n: number): string {
    if (n === 0) return '';
    if (n === 100) return 'CIEN';
    if (especiales[n]) return especiales[n];
    if (n < 10) return unidades[n];
    if (n < 100) {
      const d = Math.floor(n / 10);
      const u = n % 10;
      return u === 0 ? decenas[d] : `${decenas[d]} Y ${unidades[u]}`;
    }
    const c = Math.floor(n / 100);
    const resto = n % 100;
    return resto === 0 ? centenas[c] : `${centenas[c]} ${convertirGrupo(resto)}`;
  }

  const entero = Math.floor(Math.abs(monto));
  const decimales = Math.round((Math.abs(monto) - entero) * 100);
  
  if (entero === 0) return `CERO BOLIVARES CON ${String(decimales).padStart(2, '0')}/100`;

  let resultado = '';
  const millones = Math.floor(entero / 1000000);
  const miles = Math.floor((entero % 1000000) / 1000);
  const resto = entero % 1000;

  if (millones > 0) {
    resultado += millones === 1 ? 'UN MILLON' : `${convertirGrupo(millones)} MILLONES`;
    if (miles > 0 || resto > 0) resultado += ' ';
  }
  if (miles > 0) {
    resultado += miles === 1 ? 'MIL' : `${convertirGrupo(miles)} MIL`;
    if (resto > 0) resultado += ' ';
  }
  if (resto > 0) {
    resultado += convertirGrupo(resto);
  }

  return `${resultado} BOLIVARES CON ${String(decimales).padStart(2, '0')}/100`;
}

function formatearFecha(isoString: string): string {
  // Siempre en hora de Venezuela (el servidor de Vercel corre en UTC)
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(isoString) ? `${isoString}T12:00:00-04:00` : isoString);
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Caracas', day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(d);
  const get = (t: string) => parts.find(p => p.type === t)?.value || '';
  return `${get('day')}/${get('month')}/${get('year')}`;
}

async function restaurarDeudaPreviaAnulacion(detPago: any, recibos: string[]) {
  try {
    const previaRaw: any[] = Array.isArray(detPago?.deuda_previa) ? detPago.deuda_previa : [];
    const propCodesPago = new Set<string>();
    (recibos || []).forEach((r: string) => {
      const m = String(r).match(/(?:RECIB-HIST|dummy-hist|CM|RECIB|MULTA)-([A-Z0-9_-]+?)(?:-M\d+)?$/i);
      if (m && m[1]) propCodesPago.add(m[1].toUpperCase());
      const mDir = String(r).match(/(URB\d+|AURI\d+)/i);
      if (mDir && mDir[1]) propCodesPago.add(mDir[1].toUpperCase());
    });
    if (detPago?.cod_inmueble) propCodesPago.add(String(detPago.cod_inmueble).trim().toUpperCase());
    if (detPago?.codigo_inmueble) propCodesPago.add(String(detPago.codigo_inmueble).trim().toUpperCase());
    if (detPago?.inmueble) propCodesPago.add(String(detPago.inmueble).trim().toUpperCase());
    if (Array.isArray(detPago?.recibo_caja)) {
      detPago.recibo_caja.forEach((rc: any) => {
        if (rc?.codContribuyente) propCodesPago.add(String(rc.codContribuyente).trim().toUpperCase());
        if (rc?.inmueble) propCodesPago.add(String(rc.inmueble).trim().toUpperCase());
      });
    }

    const previa = propCodesPago.size > 0
      ? previaRaw.filter((dp: any) => {
          if (dp?.unidad || dp?.condominio || dp?.aseo_pendiente_desde) return true;
          const cod = String(dp?.inmueble || '').trim().toUpperCase();
          return cod && propCodesPago.has(cod);
        })
      : previaRaw;

    if (previa.length > 0) {
      for (const dp of previa) {
        if (!dp) continue;
        // Si es una unidad individual de condominio
        if (dp.unidad) {
          const updUnidad: any = {
            aseo_pendiente_desde: dp.aseo_pendiente_desde ?? null,
            multa_meses: dp.multa_meses ?? 0,
            abono_bs: dp.abono_bs ?? 0
          };
          if (dp.multa_exonerada_hasta !== undefined) updUnidad.multa_exonerada_hasta = dp.multa_exonerada_hasta;
          await supabase.from('condominio_unidades').update(updUnidad).eq('id', dp.unidad);
        } else if (dp.condominio || dp.aseo_pendiente_desde) {
          // Si es condominio matriz
          const updCondo: any = {
            aseo_pendiente_desde: dp.aseo_pendiente_desde,
            multa_meses: dp.multa_meses ?? 0,
            abono_bs: dp.abono_bs ?? 0
          };
          if (dp.multa_exonerada_hasta !== undefined) updCondo.multa_exonerada_hasta = dp.multa_exonerada_hasta;
          if (dp.condominio) {
            await supabase.from('condominios').update(updCondo).eq('id', dp.condominio);
          } else if (dp.id) {
            await supabase.from('condominios').update(updCondo).eq('id', dp.id);
          } else if (dp.inmueble || dp.codigo) {
            await supabase.from('condominios').update(updCondo).eq('codigo', dp.inmueble || dp.codigo);
          }
        } else {
          // Si es inmueble ordinario: NUNCA rebajar meses_deuda por debajo del valor actual en base de datos
          // (ej. si hubo ajuste manual de deuda posterior o corte mensual)
          let curInm: any = null;
          if (dp.id) {
            const { data } = await supabase.from('inmuebles').select('id, meses_deuda, deuda_mmv, multa_bs, mmv_mes').eq('id', dp.id).maybeSingle();
            curInm = data;
          } else if (dp.inmueble) {
            const { data } = await supabase.from('inmuebles').select('id, meses_deuda, deuda_mmv, multa_bs, mmv_mes').eq('inmueble', dp.inmueble).maybeSingle();
            curInm = data;
          }
          const curMeses = Math.max(0, parseInt(String(curInm?.meses_deuda ?? 0), 10) || 0);
          const prevMeses = Math.max(0, parseInt(String(dp.meses_deuda ?? 0), 10) || 0);
          const finalMeses = Math.max(prevMeses, curMeses);
          const mmvMes = parseFloat(String(curInm?.mmv_mes || 0)) || 0;
          const prevDeudaMmv = parseFloat(String(dp.deuda_mmv || 0)) || 0;
          const curDeudaMmv = parseFloat(String(curInm?.deuda_mmv || 0)) || 0;
          const finalDeudaMmv = finalMeses > prevMeses && mmvMes > 0
            ? parseFloat((finalMeses * mmvMes).toFixed(6))
            : Math.max(prevDeudaMmv, curDeudaMmv);

          const updInm: any = {};
          if (dp.meses_deuda !== undefined) updInm.meses_deuda = finalMeses;
          if (dp.deuda_mmv !== undefined) updInm.deuda_mmv = finalDeudaMmv;
          if (dp.multa_bs !== undefined) updInm.multa_bs = Math.max(parseFloat(String(dp.multa_bs || 0)) || 0, parseFloat(String(curInm?.multa_bs || 0)) || 0);
          if (dp.deuda_congelada_bs !== undefined) updInm.deuda_congelada_bs = dp.deuda_congelada_bs;
          if (Object.keys(updInm).length > 0) {
            if (dp.id) {
              await supabase.from('inmuebles').update(updInm).eq('id', dp.id);
            } else if (dp.inmueble) {
              await supabase.from('inmuebles').update(updInm).eq('inmueble', dp.inmueble);
            }
          }
        }
      }
    }

    // Reabrir facturas internas si existen
    if (recibos && recibos.length > 0) {
      const formalRecibos = recibos.filter((r: string) => !r.startsWith('RECIB-HIST-') && !r.startsWith('MULTA-') && r !== 'RECIB-DEUDA');
      if (formalRecibos.length > 0) {
        await supabase.from('facturas').update({ estado: 'Pendiente' }).in('referencia', formalRecibos);
      }
    }

    await revertirNotaCreditoYSaldoFavorGenerado(detPago);
  } catch (eRest) {
    console.error('Error restaurando deuda previa en anulación:', eRest);
  }
}

async function revertirNotaCreditoYSaldoFavorGenerado(detPago: any, pagoRow?: any, nuevosDetalles?: any) {
  try {
    const pId = String(pagoRow?.id || detPago?.id || detPago?.pago_id || '');
    const rawIdent = String(pagoRow?.identidad || detPago?.identidad || '').trim().toUpperCase();
    const sinG = rawIdent.replace(/-/g, '');
    const conG = /^[VEJPG]\d/.test(sinG) ? `${sinG[0]}-${sinG.slice(1)}` : rawIdent;
    const identVariants = Array.from(new Set([rawIdent, sinG, conG].filter(Boolean)));
    const ident = conG || rawIdent;
    const codCondo = String(detPago?.codigo_condominio || detPago?.condominio?.codigo || detPago?.cod_inmueble || '').trim().toUpperCase() || undefined;

    const addRefTokens = (set: Set<string>, val: any) => {
      const s = String(val || '').trim();
      if (!s) return;
      set.add(s);
      // Limpiar prefijo RECH-...-hex y sufijos (+ ...)
      const sinRech = s.replace(/^RECH-/i, '').replace(/-[0-9a-f]{6}$/i, '').trim();
      if (sinRech) set.add(sinRech);
      const baseSinPlus = sinRech.replace(/\s*\(\+[^)]*\)/g, '').trim();
      if (baseSinPlus) set.add(baseSinPlus);
      const plusMatches = sinRech.matchAll(/\(\+\s*([^)]+)\)/g);
      for (const m of plusMatches) {
        if (m[1]) {
          m[1].split(/[,\s+]+/).map(x => x.trim()).filter(Boolean).forEach(x => set.add(x));
        }
      }
    };

    const refsToCheck = new Set<string>();
    if (pId) refsToCheck.add(pId);
    addRefTokens(refsToCheck, pagoRow?.referencia);
    addRefTokens(refsToCheck, detPago?.referencia);
    addRefTokens(refsToCheck, detPago?.referencia_original);
    addRefTokens(refsToCheck, detPago?.referencia_origen);
    if (Array.isArray(detPago?.formasPago)) {
      detPago.formasPago.forEach((fp: any) => addRefTokens(refsToCheck, fp?.referencia));
    }
    if (Array.isArray(detPago?.pagos_agregados)) {
      detPago.pagos_agregados.forEach((pa: any) => addRefTokens(refsToCheck, pa?.referencia));
    }

    let docsParaAnular: any[] = [];
    if (identVariants.length > 0) {
      const { data: docsContrib } = await supabase
        .from('documentos')
        .select('*')
        .eq('tipo', 'Nota de Credito')
        .in('identidad', identVariants);

      if (docsContrib && docsContrib.length > 0) {
        docsParaAnular = docsContrib.filter((d: any) => {
          const raw = typeof d.detalles === 'string' ? d.detalles : JSON.stringify(d.detalles || {});
          return [...refsToCheck].some(r => r.length >= 4 && raw.includes(r));
        });
      }
    }

    let totalDescontadoDocs = 0;
    if (docsParaAnular.length > 0) {
      for (const docNC of docsParaAnular) {
        let detNC: any = {};
        try {
          detNC = typeof docNC.detalles === 'string' ? JSON.parse(docNC.detalles) : (docNC.detalles || {});
        } catch {}
        const rawM = String(detNC.monto_bs ?? detNC.monto ?? 0);
        const montoNC = (rawM.includes(',') ? parseFloat(rawM.replace(/\./g, '').replace(',', '.')) : parseFloat(rawM.replace(/[^\d.]/g, ''))) || 0;
        if (montoNC > 0 && ident) {
          try {
            await descontarSaldoFavor(ident, montoNC, codCondo, supabase, true);
            totalDescontadoDocs += montoNC;
          } catch (eDesc) {
            console.warn('Error descontando saldo a favor de NC eliminada:', eDesc);
          }
        }
        await supabase.from('documentos').delete().eq('id', docNC.id);
      }
    }

    const excedenteGenerado = parseFloat(String(
      detPago?.saldo_a_favor_nuevo ||
      detPago?.monto_sobrante ||
      detPago?.saldo_favor ||
      detPago?.saldo_favor_generado ||
      detPago?.saldo_favor_bs ||
      detPago?.monto_saldo_favor ||
      0
    )) || 0;

    if (excedenteGenerado > totalDescontadoDocs + 0.05 && ident) {
      const diffDesc = Math.round((excedenteGenerado - totalDescontadoDocs) * 100) / 100;
      try {
        await descontarSaldoFavor(ident, diffDesc, codCondo, supabase, true);
      } catch (eDesc) {
        console.warn('Error descontando excedente en anulación:', eDesc);
      }
    }

    for (const target of [detPago, nuevosDetalles].filter(Boolean)) {
      target.saldo_favor = 0;
      target.saldo_a_favor_nuevo = 0;
      target.monto_sobrante = 0;
      target.saldo_favor_generado = 0;
      target.saldo_favor_bs = 0;
      target.monto_saldo_favor = 0;
      target.saldo_favor_acreditado = false;
    }
  } catch (eNC) {
    console.error('Error revirtiendo nota de crédito/saldo a favor en anulación:', eNC);
  }
}

export async function POST(request: Request) {
  try {
    const { 
      pagoId, recibos: recibosBody, montos: montosBody, contribuyente, identidad, formasPago, 
      montoTotal, isCondominio, concepto, montoServicio, montoMulta, 
      correoDestino, enviarCorreo = true, dryRun = false, totalManual, motivoAjuste, usuario,
      numeroFactura, forzarMarcadoAnulada
    } = await request.json();
    // Total editado a mano en la verificación/emisión (con IVA). Si viene, la factura totaliza ESE monto.
    const totalManualNum = Math.round((parseFloat(String(totalManual ?? 0)) || 0) * 100) / 100;

    if (!pagoId) {
      return NextResponse.json({ error: 'Faltan datos obligatorios (pagoId requerido)' }, { status: 400 });
    }

    const u = String(usuario || 'Administrador').trim().toLowerCase();
    let cleanUser = u.includes('(') ? u.split('(')[1].replace(')','').trim() : u;
    cleanUser = cleanUser.replace(/^[a-z]-/i, '').trim();
    
    // Check if user is in the allowed list or is admin
    const allowedUsers = ['isamar', 'raquel', 'dzara', 'nell', 'admin', 'administrador', 'cajero', 'supervisor'];
    
    const { data: trab } = await supabase.from('trabajadores').select('usuario, rol').ilike('usuario', cleanUser).limit(1).maybeSingle();
    const esAdmin = !!trab && (trab.rol === 'Administrador' || trab.rol === 'Personalizado');
    
    if (!esAdmin && !allowedUsers.includes(cleanUser) && cleanUser.length > 0) {
      return NextResponse.json({ error: 'Solo administradores pueden anular facturas.' }, { status: 403 });
    }

    const { data: pagoRow } = await supabase
      .from('pagos_reportados')
      .select('id, identidad, monto, banco, referencia, tipo, estado, detalles, created_at, modulo')
      .eq('id', pagoId)
      .maybeSingle();

    if (!pagoRow) {
      return NextResponse.json({ error: 'Pago no encontrado' }, { status: 404 });
    }

    let dm: any = pagoRow?.detalles || {};
    if (typeof dm === 'string') { try { dm = JSON.parse(dm); } catch { dm = {}; } }
    let detPago = dm;

    // Permitir marcar como anulada manualmente si el usuario ya la anuló directamente en el portal de TFHKA
    if (forzarMarcadoAnulada) {
      let nuevosDetalles = { ...dm };
      if (!nuevosDetalles.factura_digital) nuevosDetalles.factura_digital = {};
      nuevosDetalles.factura_digital.anulada = true;
      delete nuevosDetalles.factura_digital_error;
      nuevosDetalles.factura_digital.nota_credito = {
        emitida: true,
        numero_documento: 'ANULADA-MANUAL',
        numero_control: 'NC-MANUAL',
        fecha_emision: new Date().toISOString(),
        manual: true
      };

      const facturaAfectadaNum = numeroFactura || 
        dm.factura_digital?.numero_documento || 
        dm.factura_digital?.numero || 
        dm.factura_digital?.tfhka_seq || 
        dm.factura_digital?.raw_response?.resultado?.numeroDocumento ||
        (dm.factura_digital?.numero_control ? String(parseInt(String(dm.factura_digital.numero_control).replace(/^00-0*/, '') || '0', 10)) : null);

      if (pagoTieneRetencion(dm) || dm.conRetencion || dm.es_retencion) {
        if (nuevosDetalles.factura_digital?.retencion) {
          nuevosDetalles.factura_digital.retencion.estado = 'anulada';
          nuevosDetalles.factura_digital.retencion.fecha_anulacion = new Date().toISOString();
          nuevosDetalles.factura_digital.retencion.nota_credito = 'ANULADA-MANUAL';
        }
        try {
          await supabase.from('pagos_reportados').update({
            estado: 'Rechazado',
            detalles: {
              nota: `Retención anulada automáticamente por anulación manual de factura digital ${facturaAfectadaNum || ''}.`,
              fecha_anulacion: new Date().toISOString(),
              factura_anulada: facturaAfectadaNum || '',
              nota_credito: 'ANULADA-MANUAL'
            }
          }).or(`detalles->>pago_vinculado.eq.${pagoId},id.eq.${nuevosDetalles.pago_retencion_id || '00000000-0000-0000-0000-000000000000'}`)
            .eq('tipo', 'Retencion de IVA');
        } catch (eRet) {
          console.warn('Error cancelando pago de retencion vinculado:', eRet);
        }
        await anularRetencionesDePago(supabase, {
          pagoId,
          identidad: pagoRow.identidad,
          numeroControl: dm.factura_digital?.numero_control,
          numeroDocumento: String(facturaAfectadaNum || ''),
          retencionId: dm.factura_digital?.retencion?.retencion_id,
          motivo: `Anulada automáticamente por anulación manual de factura ${facturaAfectadaNum || dm.factura_digital?.numero_control || ''}.`,
        });
      }

      dm.id = dm.id || pagoId;
      dm.pago_id = dm.pago_id || pagoId;
      dm.identidad = dm.identidad || pagoRow.identidad;
      dm.referencia = dm.referencia || pagoRow.referencia;
      // IMPORTANTE: Al anular la factura fiscal (para reemitirla con corrección), NO se debe
      // desconciliar el pago bancario, ni restaurar la deuda en Caja, ni revertir la Nota de Crédito por excedente
      // si el pago en pagos_reportados permanece 'Aprobado' para reemisión.
      const estadoPreservado = pagoRow.estado === 'Aprobado' ? 'Aprobado' : 'Anulado';
      if (estadoPreservado !== 'Aprobado') {
        await revertirNotaCreditoYSaldoFavorGenerado(dm, pagoRow, nuevosDetalles);
      }
      await supabase.from('pagos_reportados').update({ estado: estadoPreservado, detalles: nuevosDetalles }).eq('id', pagoId);

      // Notificar por correo al contribuyente y copia a archivo fiscal
      const emailDestinoManual = (correoDestino || dm.factura_digital?.correo_utilizado || dm.correo || '').trim();
      if (emailDestinoManual) {
        try {
          await enviarNotificacionAnulacionFactura({
            contribuyente: dm.contribuyente || dm.contribuyente_nombre || 'Contribuyente',
            identidad: pagoRow.identidad || '',
            numeroFactura: String(facturaAfectadaNum || ''),
            numeroControlFactura: dm.factura_digital?.numero_control,
            monto: parseFloat(String(dm.factura_digital?.retencion?.total || dm.factura_digital?.monto_total || dm.factura_digital?.montoTotal || dm.monto_factura || pagoRow.monto || 0)) || 0,
            fecha: new Date().toISOString(),
            motivo: motivoAjuste || 'Anulación administrativa de factura',
            correoContribuyente: emailDestinoManual,
          });
        } catch (eMail) {
          console.warn('Aviso enviando correo de anulación manual:', eMail);
        }
      }

      await supabase.from('auditoria').insert({
        accion: 'Factura marcada como anulada manualmente',
        usuario: cleanUser || 'Sistema',
        detalles: { pagoId, identidad: pagoRow.identidad, numeroFactura: facturaAfectadaNum }
      });
      return NextResponse.json({ success: true, anuladaManualmente: true });
    }
    
    if (!dm?.factura_digital?.emitida || dm?.factura_digital?.anulada) {
       return NextResponse.json({ error: 'La factura no está emitida o ya fue anulada.' }, { status: 400 });
    }
    
    const facturaAfectada = numeroFactura || 
      dm.factura_digital?.numero_documento || 
      dm.factura_digital?.numero || 
      dm.factura_digital?.tfhka_seq || 
      dm.factura_digital?.raw_response?.resultado?.numeroDocumento ||
      (dm.factura_digital?.numero_control ? String(parseInt(String(dm.factura_digital.numero_control).replace(/^00-0*/, '') || '0', 10)) : null);
    if (!facturaAfectada) return NextResponse.json({ error: 'Falta el número de factura afectada.' }, { status: 400 });

    const identResuelta = (identidad || pagoRow.identidad || dm.identidad || '').trim();
    const contribResuelto = (contribuyente || dm.contribuyente || dm.nombre || '').trim();
    const recibos: string[] = Array.isArray(recibosBody) && recibosBody.length > 0 
      ? recibosBody 
      : (Array.isArray(dm.recibos) ? dm.recibos : []);

    // Montos por referencia: del payload o, si no vienen, los guardados en el pago
    const montos: Record<string, any> = (montosBody && typeof montosBody === 'object' && Object.keys(montosBody).length > 0)
      ? montosBody 
      : (dm?.montos && typeof dm.montos === 'object' ? dm.montos : {});
    let montosMulta: Record<string, any> = { ...montos };
    if (Array.isArray(recibos) && recibos.some((r: string) => /^MULTA-/i.test(String(r)) && !montos[r])) {
      if (dm?.montos && typeof dm.montos === 'object') montosMulta = { ...dm.montos, ...montos };
    }

    const montoTotalNum = parseFloat(String(montoTotal ?? dm.factura_digital?.retencion?.total ?? dm.factura_digital?.monto_total ?? dm.monto_factura ?? dm.montoTotal ?? pagoRow.monto ?? 0)) || 0;

    // --- PAGOS DE LA CAJA DE CONDOMINIOS ---
    let lineasCondo: any[] | null = null;
    let condoDet: any = null;
    if ((pagoRow?.modulo === 'condominios' || dm?.modulo === 'condominios') && Array.isArray(dm?.condominio?.lineas)) {
      lineasCondo = dm.condominio.lineas; condoDet = dm.condominio;
    }

    // --- BUSINESS RULE: Only emit invoices for Commercial properties ---
    const idNaked = (identResuelta || '').replace(/^[VJGEP]-?/i, '');
    const idVariants = [identResuelta, idNaked, `V-${idNaked}`, `J-${idNaked}`, `E-${idNaked}`].filter(Boolean);
    const { data: userProps, error: propsErr } = await supabase
      .from('inmuebles')
      .select('inmueble, tipo, actividad_principal, direccion, correo_electronico, contribuyente, clasificacion, estado, mmv_mes, padre_id')
      .in('identidad', idVariants);

    if (propsErr) {
      console.error("Props error:", propsErr);
      return NextResponse.json({ error: 'Error fetching user properties: ' + propsErr.message }, { status: 500 });
    }

    let isComercial = false;
    const activeProps = (userProps || []).filter((p: any) => p.estado !== 'Eliminado');
    const propRef = activeProps.length > 0 ? activeProps[0] : (userProps && userProps.length > 0 ? userProps[0] : null);

    if (activeProps.length > 0) {
      isComercial = activeProps.some((p: any) => !isResidencialInm(p));
    }

    if (
      !isComercial &&
      activeProps.length === 0 &&
      (isCondominio ||
        (contribResuelto || '').toUpperCase().includes('CENTRO COMERCIAL') ||
        identResuelta.startsWith('J') ||
        identResuelta.startsWith('G'))
    ) {
      isComercial = true;
    }

    if (lineasCondo) {
      isComercial = lineasCondo.some((l: any) => !l.residencial && ((Number(l.aseoBs) || 0) + (Number(l.multaBs) || 0)) > 0);
    }

    // Si la factura digital ya estaba emitida, por definición es comercial y amerita nota de crédito
    if (dm.factura_digital?.emitida) {
      isComercial = true;
    }

    if (!isComercial) {
      return NextResponse.json({
        error: 'No se puede anular: el contribuyente es residencial y no tiene factura comercial asociada.'
      }, { status: 400 });
    }
    // ------------------------------------------------------------------

    const fechaActual = new Date();
    const horaStr = fechaActual.toLocaleTimeString('en-US', { timeZone: 'America/Caracas', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }).toLowerCase().replace(/[\s\u202f\u00a0]+/g, ' ');

    const { data: facturasBD } = (lineasCondo || recibos.length === 0) ? { data: [] as any[] } : await supabase.from('facturas').select('*').in('referencia', recibos);

    const MESES_NOMBRES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

    const obtenerMesAseoTexto = (fechaBase?: string | Date) => {
      if (detPago?.concepto) return String(detPago.concepto);
      if (detPago?.mes_aseo) return String(detPago.mes_aseo);
      if (detPago?.detalle) return String(detPago.detalle);
      const d = new Date(fechaBase || detPago?.fecha_transaccion || pagoRow?.created_at || fechaActual);
      if (!isNaN(d.getTime())) {
        const mIdx = d.getUTCMonth() === 0 ? 11 : d.getUTCMonth() - 1;
        const anio = d.getUTCMonth() === 0 ? d.getUTCFullYear() - 1 : d.getUTCFullYear();
        return `${MESES_NOMBRES[mIdx]} ${anio}`;
      }
      return `${MESES_NOMBRES[fechaActual.getUTCMonth()]} ${fechaActual.getUTCFullYear()}`;
    };

    // Para RECIB-HIST-*, buscar en inmuebles (no están en tabla facturas)
    const histRecibos = (recibos || []).filter((r: string) => typeof r === 'string' && r.startsWith('RECIB-HIST-'));
    const histItems: any[] = [];
    let excluidosResidenciales = 0;
    if (histRecibos.length > 0) {
      // Extraer códigos de inmueble de referencias: RECIB-HIST-{COD}-M{N}
      const codigosInm = [...new Set(histRecibos.map((r: string) => r.split('-').slice(2, -1).join('-')))];
      const { data: inmsHist } = await supabase
        .from('inmuebles')
        .select('inmueble, meses_deuda, deuda_mmv, deuda_congelada_bs, multa_bs, tipo, actividad_principal')
        .in('inmueble', codigosInm);

      histRecibos.forEach((ref: string) => {
        const codInm = ref.split('-').slice(2, -1).join('-');
        const inm = (inmsHist || []).find((i: any) => i.inmueble === codInm);
        
        // Prioridad de montos (en Bolívares, NUNCA usar inm?.deuda_mmv directamente como Bs):
        // 1. montos[ref] del payload de la caja (precalculado, más confiable)
        // 2. recibo_caja o deuda_congelada_bs del inmueble
        // 3. montoTotal / pagoRow.monto como fallback
        const montoCaja = montos && typeof montos === 'object' && montos[ref] ? parseFloat(String(montos[ref])) : 0;
        let montoReciboCajaBs = 0;
        if (detPago?.recibo_caja) {
          try {
            const rc = typeof detPago.recibo_caja === 'string' ? JSON.parse(detPago.recibo_caja) : detPago.recibo_caja;
            if (Array.isArray(rc) && rc.length > 0) {
              const totalRc = parseFloat(String(rc[0]?.total || rc[0]?.subTotal || '0')) || 0;
              if (totalRc > 0) montoReciboCajaBs = parseFloat((totalRc / (histRecibos.length || 1)).toFixed(2));
            }
          } catch {}
        }
        let montoBase = montoCaja > 0
          ? montoCaja
          : (montoReciboCajaBs > 0 ? montoReciboCajaBs : parseFloat(String(inm?.deuda_congelada_bs || '0')));

        // Fallback: si deuda ya fue limpiada y no hay monto de caja
        const fallbackTotalBs = montoTotalNum > 0 ? montoTotalNum : (parseFloat(String(pagoRow?.monto || '0')) || 0);
        if (montoBase <= 0 && fallbackTotalBs > 0) {
          // Dividir montoTotal entre la cantidad de recibos HIST
          montoBase = fallbackTotalBs / (histRecibos.length || 1);
        }

        // MULTA: calcular como % del base (NO usar multa_bs que es el total histórico acumulado)
        // Residencial: 10%, Comercial/Industrial: 12%
        // REGLA OFICIAL: El último mes facturado (septiembre pagado en octubre) es SIN multa
        const esResidencial = dm.factura_digital?.emitida ? false : isResidencialInm(inm);
        const pctMulta = esResidencial ? 0.10 : 0.12;
        const parts = ref.split('-');
        const mesNum = parseInt(parts[parts.length - 1]?.replace('M', '') || '1');

        // Calcular período real cancelado (mes y año en español)
        const previa = Array.isArray(detPago?.deuda_previa)
          ? detPago.deuda_previa.find((d: any) => d?.inmueble === codInm)
          : null;
        const countHistThisInm = histRecibos.filter((r: string) => r.split('-').slice(2, -1).join('-') === codInm).length;
        const totalMeses = Math.max(1, parseInt(previa?.meses_deuda || inm?.meses_deuda || countHistThisInm || '1'));
        const isUltimoMes = mesNum >= totalMeses;
        const montoMulta = (!isUltimoMes && totalMeses > 1) ? parseFloat((montoBase * pctMulta).toFixed(2)) : 0;

        const fechaPagoBase = new Date(detPago?.fecha_transaccion || pagoRow?.created_at || fechaActual);
        const dPer = new Date(Date.UTC(fechaPagoBase.getUTCFullYear(), fechaPagoBase.getUTCMonth() - totalMeses + mesNum - 1, 1));
        const periodoNombre = `${MESES_NOMBRES[dPer.getUTCMonth()]} ${dPer.getUTCFullYear()}`;

        // REGLA: nada residencial se factura (ni como exento)
        if (esResidencial) { excluidosResidenciales++; return; }
        if (montoBase > 0) histItems.push({ ref, montoBase, montoMulta, tipoInm: inm?.tipo || '', esRes: false, periodoNombre });
      });
    }

    let totalGravado = 0;
    let totalExento  = 0;
    let totalIVA     = 0;
    let lineaNum     = 0;

    // Items de facturas normales: SOLO comerciales (16% IVA). Lo residencial no sale en la factura.
    const codigosResidenciales = (userProps || [])
      .filter((p: any) => p.inmueble && isResidencialInm(p))
      .map((p: any) => String(p.inmueble).toUpperCase());
    const facturasComerciales = (facturasBD || []).filter((fac: any) => {
      const ref = String(fac.referencia || '').toUpperCase();
      const esRes = isResidencialInm(fac) || codigosResidenciales.some((c: string) => ref.includes(c));
      if (esRes) excluidosResidenciales++;
      return !esRes;
    });
    // Contribuyente mixto (residencial + comercial): los recibos mensuales no indican el inmueble,
    // así que solo se factura la porción comercial (proporcional al mmv_mes de cada inmueble).
    const mmvRes = activeProps.filter((p: any) => isResidencialInm(p)).reduce((s: number, p: any) => s + (parseFloat(p.mmv_mes) || 0), 0);
    const mmvCom = activeProps.filter((p: any) => !isResidencialInm(p)).reduce((s: number, p: any) => s + (parseFloat(p.mmv_mes) || 0), 0);
    const esMixto = mmvRes > 0 && mmvCom > 0;
    const porcionComercial = esMixto ? mmvCom / (mmvCom + mmvRes) : 1;
    const itemsFacturas = facturasComerciales.map((fac: any) => {
      lineaNum++;
      const isRes = false;
      const montoRecibo = parseFloat(String(fac.monto || '0').replace(/[^0-9.]/g, ''));
      const montoTotalLinea = parseFloat((montoRecibo * porcionComercial).toFixed(2));
      const montoItem = isRes ? montoTotalLinea : parseFloat((montoTotalLinea / 1.16).toFixed(2));
      const valorIVA  = isRes ? 0 : parseFloat((montoTotalLinea - montoItem).toFixed(2));
      if (isRes) {
        totalExento += montoItem;
      } else {
        totalGravado += montoItem;
        totalIVA     += valorIVA;
      }
      let periodoNombre = '';
      const fechaParaMes = fac.emision || fac.created_at;
      if (fechaParaMes) {
        const dFac = new Date(fechaParaMes);
        if (!isNaN(dFac.getTime())) {
          periodoNombre = `${MESES_NOMBRES[dFac.getUTCMonth()]} ${dFac.getUTCFullYear()}`;
        }
      }
      if (!periodoNombre) periodoNombre = obtenerMesAseoTexto();
      const descItem = `Servicio de Aseo Urbano${esMixto ? ' (porción comercial)' : ''} - Mes de ${periodoNombre} (${fac.referencia})`;

      return {
        NumeroLinea:             String(lineaNum),
        CodigoCIIU:              "0198",
        CodigoPLU:               "ASEO001",
        IndicadorBienoServicio:  "2",
        Descripcion:             descItem,
        Cantidad:                "1",
        UnidadMedida:            "NIU",
        PrecioUnitario:          montoItem.toFixed(2),
        PrecioUnitarioDescuento: null,
        MontoBonificacion:       null,
        DescripcionBonificacion: null,
        DescuentoMonto:          "0.00",
        RecargoMonto:            "0",
        PrecioItem:              montoItem.toFixed(2),
        PrecioAntesDescuento:    montoItem.toFixed(2),
        CodigoImpuesto:          isRes ? "E" : "G",
        TasaIVA:                 isRes ? "0" : "16",
        ValorIVA:                valorIVA.toFixed(2),
        ValorTotalItem:          (montoItem + valorIVA).toFixed(2),
        InfoAdicionalItem:       [],
        ListaItemOTI:            null,
      };
    });

    // Items de deuda histórica (Residencial Exento 0%, Comercial 16% IVA, Multas Exentas)
    const itemsHist = histItems.flatMap((h: any) => {
      const items = [];
      lineaNum++;
      const isRes = h.esRes;
      const baseFinal = isRes ? h.montoBase : parseFloat((h.montoBase / 1.16).toFixed(2));
      const valorIVAHist = isRes ? 0 : parseFloat((h.montoBase - baseFinal).toFixed(2));
      if (isRes) {
        totalExento += baseFinal;
      } else {
        totalGravado += baseFinal;
        totalIVA     += valorIVAHist;
      }
      items.push({
        NumeroLinea:             String(lineaNum),
        CodigoCIIU:              "0198",
        CodigoPLU:               "ASEO001",
        IndicadorBienoServicio:  "2",
        Descripcion:             `Servicio de Aseo Urbano - Mes de ${h.periodoNombre || obtenerMesAseoTexto()}${h.ref ? ` (${h.ref})` : ''}`,
        Cantidad:                "1",
        UnidadMedida:            "NIU",
        PrecioUnitario:          baseFinal.toFixed(2),
        PrecioUnitarioDescuento: null,
        MontoBonificacion:       null,
        DescripcionBonificacion: null,
        DescuentoMonto:          "0.00",
        RecargoMonto:            "0",
        PrecioItem:              baseFinal.toFixed(2),
        PrecioAntesDescuento:    baseFinal.toFixed(2),
        CodigoImpuesto:          isRes ? "E" : "G",
        TasaIVA:                 isRes ? "0" : "16",
        ValorIVA:                valorIVAHist.toFixed(2),
        ValorTotalItem:          (baseFinal + valorIVAHist).toFixed(2),
        InfoAdicionalItem:       [],
        ListaItemOTI:            null,
      });
      if (h.montoMulta > 0) {
        lineaNum++;
        totalExento += h.montoMulta;
        items.push({
          NumeroLinea:             String(lineaNum),
          CodigoCIIU:              "0198",
          CodigoPLU:               "MULT001",
          IndicadorBienoServicio:  "2",
          Descripcion:             `Multa por Mora - Período ${h.periodoNombre || h.ref}`,
          Cantidad:                "1",
          UnidadMedida:            "NIU",
          PrecioUnitario:          h.montoMulta.toFixed(2),
          PrecioUnitarioDescuento: null,
          MontoBonificacion:       null,
          DescripcionBonificacion: null,
          DescuentoMonto:          "0.00",
          RecargoMonto:            "0",
          PrecioItem:              h.montoMulta.toFixed(2),
          PrecioAntesDescuento:    h.montoMulta.toFixed(2),
          CodigoImpuesto:          "E",
          TasaIVA:                 "0",
          ValorIVA:                "0.00",
          ValorTotalItem:          h.montoMulta.toFixed(2),
          InfoAdicionalItem:       [],
          ListaItemOTI:            null,
        });
      }
      return items;
    });

    // Multas pagadas por referencia MULTA-{COD}: solo inmuebles comerciales, exentas de IVA.
    const multaRecibos = (recibos || []).filter((r: string) => /^MULTA-/i.test(String(r)));
    const itemsMulta: any[] = [];
    if (multaRecibos.length > 0) {
      const codsMulta = [...new Set(multaRecibos.map((r: string) => extraerCodigoInmueble(r)).filter(Boolean))] as string[];
      const { data: inmsMulta } = await supabase
        .from('inmuebles')
        .select('inmueble, tipo, clasificacion, actividad_principal')
        .in('inmueble', codsMulta.length ? codsMulta : ['__none__']);
      const soloMultas = multaRecibos.length === recibos.length;
      for (const ref of multaRecibos) {
        const cod = extraerCodigoInmueble(ref);
        const inm = (inmsMulta || []).find((i: any) => i.inmueble === cod);
        if (inm && isResidencialInm(inm)) { excluidosResidenciales++; continue; }
        let monto = parseFloat(String(montosMulta[ref] ?? 0)) || 0;
        // Pago de una sola multa sin monto guardado: se toma el total cobrado
        if (monto <= 0 && soloMultas && multaRecibos.length === 1) monto = parseFloat(String(montoTotal || 0)) || 0;
        if (monto <= 0) continue;
        monto = parseFloat(monto.toFixed(2));
        lineaNum++;
        totalExento += monto;
        itemsMulta.push({
          NumeroLinea:             String(lineaNum),
          CodigoCIIU:              "0198",
          CodigoPLU:               "MULT001",
          IndicadorBienoServicio:  "2",
          Descripcion:             `Multa por Mora - Aseo Urbano ${cod || ''}`.trim(),
          Cantidad:                "1",
          UnidadMedida:            "NIU",
          PrecioUnitario:          monto.toFixed(2),
          PrecioUnitarioDescuento: null,
          MontoBonificacion:       null,
          DescripcionBonificacion: null,
          DescuentoMonto:          "0.00",
          RecargoMonto:            "0",
          PrecioItem:              monto.toFixed(2),
          PrecioAntesDescuento:    monto.toFixed(2),
          CodigoImpuesto:          "E",
          TasaIVA:                 "0",
          ValorIVA:                "0.00",
          ValorTotalItem:          monto.toFixed(2),
          InfoAdicionalItem:       [],
          ListaItemOTI:            null,
        });
      }
    }

    const condoRecibos = (recibos || []).filter((r: string) => r.startsWith('CONDO-'));
    const itemsCondo: any[] = [];
    // Caja de Condominios: un renglón de aseo (IVA 16%) y uno de multa (exento) por cada local/actividad comercial
    const itemsCondoMod: any[] = [];
    if (lineasCondo) {
      const it = (desc: string, plu: string, base: number, gravado: boolean) => {
        lineaNum++;
        const iva = gravado ? parseFloat((base * 0.16).toFixed(2)) : 0;
        if (gravado) { totalGravado += base; totalIVA += iva; } else totalExento += base;
        return {
          NumeroLinea: String(lineaNum), CodigoCIIU: "0198", CodigoPLU: plu, IndicadorBienoServicio: "2",
          Descripcion: desc.slice(0, 250), Cantidad: "1", UnidadMedida: "NIU",
          PrecioUnitario: base.toFixed(2), PrecioUnitarioDescuento: null, MontoBonificacion: null, DescripcionBonificacion: null,
          DescuentoMonto: "0.00", RecargoMonto: "0", PrecioItem: base.toFixed(2), PrecioAntesDescuento: base.toFixed(2),
          CodigoImpuesto: gravado ? "G" : "E", TasaIVA: gravado ? "16" : "0", ValorIVA: iva.toFixed(2),
          ValorTotalItem: (base + iva).toFixed(2), InfoAdicionalItem: [], ListaItemOTI: null,
        };
      };
      for (const l of lineasCondo) {
        if (l.residencial) { excluidosResidenciales++; continue; }
        const donde = [l.inmueble, l.numero].filter(Boolean).join(' ') || condoDet?.codigo || '';
        const per = Array.isArray(l.periodos) && l.periodos.length ? ` (${l.periodos[0]}${l.periodos.length > 1 ? ` a ${l.periodos[l.periodos.length - 1]}` : ''})` : ` (${obtenerMesAseoTexto()})`;
        const aseo = parseFloat((Number(l.aseoBs) || 0).toFixed(2));
        const multa = parseFloat((Number(l.multaBs) || 0).toFixed(2));
        if (aseo > 0) itemsCondoMod.push(it(`Servicio de Aseo Urbano - ${condoDet?.nombre || 'Condominio'} ${donde}${l.actividad ? ` - ${l.actividad}` : ''}${per}`, 'ASEO001', aseo, true));
        if (multa > 0) itemsCondoMod.push(it(`Multa por Mora - Aseo Urbano ${donde}`, 'MULT001', multa, false));
      }
    }
    if (!lineasCondo && (isCondominio || condoRecibos.length > 0) && itemsFacturas.length === 0 && itemsHist.length === 0 && itemsMulta.length === 0 && excluidosResidenciales === 0) {
      lineaNum++;
      const totalNum = parseFloat(String(montoTotal || 0));
      const base = parseFloat((totalNum / 1.16).toFixed(2));
      const iva = parseFloat((totalNum - base).toFixed(2));
      totalGravado += base;
      totalIVA += iva;

      itemsCondo.push({
        NumeroLinea:             String(lineaNum),
        CodigoCIIU:              "0198",
        CodigoPLU:               "ASEO001",
        IndicadorBienoServicio:  "2",
        Descripcion:             `Servicio de Aseo Urbano - Mes de ${obtenerMesAseoTexto()} - Condominio ${contribuyente || 'General'}`.slice(0, 250),
        Cantidad:                "1",
        UnidadMedida:            "NIU",
        PrecioUnitario:          base.toFixed(2),
        PrecioUnitarioDescuento: null,
        MontoBonificacion:       null,
        DescripcionBonificacion: null,
        DescuentoMonto:          "0.00",
        RecargoMonto:            "0",
        PrecioItem:              base.toFixed(2),
        PrecioAntesDescuento:    base.toFixed(2),
        CodigoImpuesto:          "G",
        TasaIVA:                 "16.00",
        ValorIVA:                iva.toFixed(2),
        ValorTotalItem:          totalNum.toFixed(2),
        InfoAdicionalItem:       [],
        ListaItemOTI:            null,
      });
    }

    const itemsGeneral: any[] = [];
    if (!lineasCondo && itemsFacturas.length === 0 && itemsHist.length === 0 && itemsMulta.length === 0 && itemsCondo.length === 0 && excluidosResidenciales === 0 && (parseFloat(String(montoTotal || 0)) > 0 || parseFloat(String(montoServicio || 0)) > 0)) {
      lineaNum++;
      const totalNum = parseFloat(String(montoTotal || 0));
      const multaNum = parseFloat(String(montoMulta || montos?.multa || 0));
      const baseServicio = montoServicio ? parseFloat(String(montoServicio)) : (totalNum - multaNum) / 1.16;
      const base = parseFloat(baseServicio.toFixed(2));
      const iva = parseFloat(((totalNum - multaNum) - base).toFixed(2));

      totalGravado += base;
      totalIVA += iva;

      itemsGeneral.push({
        NumeroLinea:             String(lineaNum),
        CodigoCIIU:              "0198",
        CodigoPLU:               "ASEO001",
        IndicadorBienoServicio:  "2",
        Descripcion:             concepto || `Servicio de Aseo Urbano Comercial - Mes de ${obtenerMesAseoTexto()} - ${contribuyente || 'General'}`,
        Cantidad:                "1",
        UnidadMedida:            "NIU",
        PrecioUnitario:          base.toFixed(2),
        PrecioUnitarioDescuento: null,
        MontoBonificacion:       null,
        DescripcionBonificacion: null,
        DescuentoMonto:          "0.00",
        RecargoMonto:            "0",
        PrecioItem:              base.toFixed(2),
        PrecioAntesDescuento:    base.toFixed(2),
        CodigoImpuesto:          "G",
        TasaIVA:                 "16.00",
        ValorIVA:                iva.toFixed(2),
        ValorTotalItem:          (base + iva).toFixed(2),
        InfoAdicionalItem:       [],
        ListaItemOTI:            null,
      });

      if (multaNum > 0) {
        lineaNum++;
        totalExento += multaNum;
        itemsGeneral.push({
          NumeroLinea:             String(lineaNum),
          CodigoCIIU:              "0198",
          CodigoPLU:               "MULT001",
          IndicadorBienoServicio:  "2",
          Descripcion:             `Multa por Mora - Aseo Urbano`,
          Cantidad:                "1",
          UnidadMedida:            "NIU",
          PrecioUnitario:          multaNum.toFixed(2),
          PrecioUnitarioDescuento: null,
          MontoBonificacion:       null,
          DescripcionBonificacion: null,
          DescuentoMonto:          "0.00",
          RecargoMonto:            "0",
          PrecioItem:              multaNum.toFixed(2),
          PrecioAntesDescuento:    multaNum.toFixed(2),
          CodigoImpuesto:          "E",
          TasaIVA:                 "0",
          ValorIVA:                "0.00",
          ValorTotalItem:          multaNum.toFixed(2),
          InfoAdicionalItem:       [],
          ListaItemOTI:            null,
        });
      }
    }

    const r2 = (n: number) => Math.round(n * 100) / 100;
    const detallesItems = [...itemsFacturas, ...itemsHist, ...itemsMulta, ...itemsCondo, ...itemsCondoMod, ...itemsGeneral];

    // Si no hay renglones calculados (por ejemplo si ya se limpió la deuda en la base de datos),
    // reconstruir el renglón de anulación con base en lo cobrado / factura emitida
    if (detallesItems.length === 0) {
      const cobradoNum = (parseFloat(String(dm.monto_factura || dm.montoTotal || pagoRow?.monto || 0)) || 0);
      if (cobradoNum > 0) {
        lineaNum++;
        const base = r2(cobradoNum / 1.16);
        const iva = r2(cobradoNum - base);
        totalGravado += base;
        totalIVA += iva;
        const descPeriodo = obtenerMesAseoTexto();
        detallesItems.push({
          NumeroLinea:             String(lineaNum),
          CodigoCIIU:              "0198",
          CodigoPLU:               "ASEO001",
          IndicadorBienoServicio:  "2",
          Descripcion:             `Servicio de Aseo Urbano Comercial - Mes de ${descPeriodo} (Anulación Factura Nº ${facturaAfectada})`,
          Cantidad:                "1",
          UnidadMedida:            "NIU",
          PrecioUnitario:          base.toFixed(2),
          PrecioUnitarioDescuento: null,
          MontoBonificacion:       null,
          DescripcionBonificacion: null,
          DescuentoMonto:          "0.00",
          RecargoMonto:            "0",
          PrecioItem:              base.toFixed(2),
          PrecioAntesDescuento:    base.toFixed(2),
          CodigoImpuesto:          "G",
          TasaIVA:                 "16.00",
          ValorIVA:                iva.toFixed(2),
          ValorTotalItem:          cobradoNum.toFixed(2),
          InfoAdicionalItem:       [],
          ListaItemOTI:            null,
        });
      }
    }

    if (detallesItems.length === 0) {
      return NextResponse.json({ 
        error: 'No se pudieron determinar los renglones de la factura para generar la Nota de Crédito en The Factory HKA.' 
      }, { status: 400 });
    }

    // Agente de retención: la factura se emite pero NO se envía hasta aprobar su comprobante de retención
    const conRetencion = pagoTieneRetencion(detPago);

    // CUADRE: la factura debe totalizar el servicio facturado.
    // REGLA: Lo que esté por encima al pago NO se debe trasladar a la factura electrónica,
    // solo sumarse a la nota de crédito.
    const saldoFavorGenerado = parseFloat(String(detPago.saldo_a_favor_nuevo || detPago.monto_sobrante || detPago.saldo_favor || detPago.saldo_favor_generado || 0)) || 0;
    const montoFacturaGuardado = parseFloat(String(detPago.monto_factura || 0)) || 0;
    const montoRetencionGuardada = parseFloat(String(detPago.monto_retencion_iva || detPago.retencion_iva || 0)) || 0;

    const totalEfectivoPagado = (() => {
      if (Array.isArray(detPago?.pagos_agregados) && detPago.pagos_agregados.length > 0) {
        return detPago.pagos_agregados
          .filter((p: any) => !String(p?.metodo || p?.tipo || '').toLowerCase().includes('saldo a favor') && !String(p?.metodo || p?.tipo || '').toLowerCase().includes('nota de credito'))
          .reduce((s: number, p: any) => s + (parseFloat(String(p?.monto || 0)) || 0), 0);
      }
      if (Array.isArray(detPago?.formasPago) && detPago.formasPago.length > 0) {
        return detPago.formasPago
          .filter((p: any) => !String(p?.descripcion || p?.tipo || p?.metodo || '').toLowerCase().includes('saldo a favor') && !String(p?.descripcion || p?.tipo || p?.metodo || '').toLowerCase().includes('nota de credito'))
          .reduce((s: number, p: any) => s + (parseFloat(String(p?.monto || 0)) || 0), 0);
      }
      return parseFloat(String(pagoRow?.monto || 0)) || 0;
    })();

    const sfReal = (conRetencion && Math.abs(saldoFavorGenerado - montoRetencionGuardada) < 0.05) ? 0 : saldoFavorGenerado;
    let montoCobrado = totalEfectivoPagado + montoRetencionGuardada - sfReal;
    if (montoFacturaGuardado > 0) {
      montoCobrado = montoFacturaGuardado;
    }

    const totalCalculado = totalGravado + totalExento + totalIVA;

    // Si los items calculados ya totalizan el servicio real (totalCalculado > 0)
    // y lo pagado/cobrado es igual o mayor (pagaron completo o por encima),
    // el objetivo de la factura electrónica es estrictamente el total del servicio (totalCalculado).
    // Lo que esté por encima NO se traslada a la factura digital; solo va a la nota de crédito.
    const objetivo = totalManualNum > 0
      ? totalManualNum
      : (totalCalculado > 0 && montoCobrado >= totalCalculado - 0.05 ? totalCalculado : montoCobrado);

    // Caja de Condominios: los renglones ya son exactos (si hubo residenciales, lo cobrado incluye esa parte)
    const aplicarCuadre = totalManualNum > 0 || (lineasCondo ? excluidosResidenciales === 0 : (!esMixto && excluidosResidenciales === 0));
    if (aplicarCuadre && objetivo > 0 && totalCalculado > 0 && Math.abs(totalCalculado - objetivo) > 0.01) {
      const f = objetivo / totalCalculado;
      console.warn(`[TFHKA] Cuadre: calculado ${totalCalculado.toFixed(2)} vs ${totalManualNum > 0 ? 'manual' : 'cobrado'} ${objetivo.toFixed(2)} (factor ${f.toFixed(4)})`);
      totalGravado = 0; totalExento = 0; totalIVA = 0;
      for (const it of detallesItems as any[]) {
        const base = r2(parseFloat(it.PrecioUnitario) * f);
        const iva = it.CodigoImpuesto === 'G' ? r2(base * 0.16) : 0;
        it.PrecioUnitario = base.toFixed(2);
        it.PrecioItem = base.toFixed(2);
        it.PrecioAntesDescuento = base.toFixed(2);
        it.ValorIVA = iva.toFixed(2);
        it.ValorTotalItem = (base + iva).toFixed(2);
        if (it.CodigoImpuesto === 'G') { totalGravado += base; totalIVA += iva; } else { totalExento += base; }
      }
      totalGravado = r2(totalGravado); totalExento = r2(totalExento); totalIVA = r2(totalIVA);
      // Ajuste de céntimos: el total debe ser EXACTAMENTE el objetivo (se corrige en el último ítem gravado o exento)
      const dif = r2(objetivo - (totalGravado + totalExento + totalIVA));
      if (Math.abs(dif) >= 0.01) {
        const it: any = [...(detallesItems as any[])].reverse().find((x: any) => x.CodigoImpuesto !== 'G') || (detallesItems as any[])[detallesItems.length - 1];
        if (it.CodigoImpuesto === 'G') {
          const oldBase = parseFloat(it.PrecioUnitario);
          const oldIVA = parseFloat(it.ValorIVA);
          const base = r2((oldBase * 1.16 + dif) / 1.16);
          const iva = r2(base * 0.16);
          it.PrecioUnitario = base.toFixed(2); it.PrecioItem = base.toFixed(2); it.PrecioAntesDescuento = base.toFixed(2);
          it.ValorIVA = iva.toFixed(2);
          it.ValorTotalItem = (base + iva).toFixed(2);
          totalGravado = r2(totalGravado - oldBase + base);
          totalIVA = r2(totalIVA - oldIVA + iva);
        } else {
          const base = r2(parseFloat(it.PrecioUnitario) + dif);
          it.PrecioUnitario = base.toFixed(2); it.PrecioItem = base.toFixed(2); it.PrecioAntesDescuento = base.toFixed(2);
          it.ValorTotalItem = base.toFixed(2);
          totalExento = r2(totalExento + dif);
        }
      }
    }

    // Campos de la plantilla TFHKA (Guía de Mapeo §7): Campo/Valor en PascalCase
    const comRef: any = activeProps.find((p: any) => !isResidencialInm(p)) || propRef;
    const codHistRaw = (histRecibos.length > 0 ? histRecibos[0].split('-').slice(2, -1).join('-') : '')
      || String(detPago?.cod_inmueble || detPago?.codigo_inmueble || '').trim().toUpperCase();
    const propHist = codHistRaw ? (userProps || []).find((p: any) => String(p.inmueble || '').trim().toUpperCase() === codHistRaw.toUpperCase()) : null;
    const codHist = propHist?.padre_id ? String(propHist.padre_id).trim().toUpperCase() : codHistRaw;
    const lineaCom = lineasCondo?.find((l: any) => !l.residencial);
    const codigoContribuyente = lineasCondo ? (lineaCom?.inmueble || condoDet?.codigo || '') : (codHist || comRef?.inmueble || '');
    // N° de Licencia de Actividades Económicas: el NÚMERO registrado en el inmueble (nunca el nombre de la actividad).
    // Si el sistema no lo tiene, el campo no se envía.
    let licenciaAE = '';
    try {
      const codsLic = Array.from(new Set([codigoContribuyente, lineaCom?.inmueble, comRef?.inmueble].filter(Boolean).map(String)));
      if (codsLic.length) {
        const { data: lics } = await supabase.from('inmuebles').select('inmueble, licencia').in('inmueble', codsLic);
        licenciaAE = String(codsLic.map(c => (lics || []).find((l: any) => l.inmueble === c)?.licencia).find(v => String(v || '').trim()) || '').trim();
      }
    } catch { licenciaAE = ''; }
    const cajaLabel = String(detPago.cajero || '').trim() || '-';
    const fp0: any = (formasPago && formasPago[0]) || {};
    const tipoPago = String(pagoRow?.tipo || fp0.descripcion || 'Transferencia').trim();
    const bancoRaw = String(pagoRow?.banco || fp0.banco || '').trim();
    const bancoPago = bancoRaw.toLowerCase() === tipoPago.toLowerCase() ? '' : bancoRaw;
    const refPago = String(pagoRow?.referencia || fp0.referencia || '').trim();
    const fechaPago = detPago.fecha_transaccion || pagoRow?.created_at || fechaActual.toISOString();

    const docIdentificacion = (identResuelta || '').replace(/[^A-Z0-9-]/gi, '');
    const primeraLetra = docIdentificacion.charAt(0).toUpperCase();

    let tipoId: string;
    let numId: string;

    if (/^[VJGEP]$/.test(primeraLetra)) {
      // Identidad con prefijo explícito: V-12345678, J-12345678, etc.
      tipoId = primeraLetra;
      numId  = docIdentificacion.substring(1).replace(/^-/, '');
    } else {
      // Identidad sin prefijo (solo números) — detectar por nombre del contribuyente y tipo
      const nombreContrib = (contribResuelto || contribuyente || '').toUpperCase();
      const tipoInmueble  = (propRef?.tipo || '').toUpperCase();

      // Indicadores de persona jurídica (empresa)
      const esJuridica = /\b(C\.A\.|S\.A\.|S\.R\.L\.|C\.P\.|C\.V\.|A\.C\.|COMPANIA|EMPRESA|INVERSIONES|INDUSTRIAS|CORPORACION|FUNDACION|ASOCIACION|COOPERATIVA|C\.A$|S\.A$)\b/.test(nombreContrib);
      // Indicadores de persona extranjera (nombre no venezolano o FONDO)
      const esExtranjero = /\b(FUND(O|ACION)?|INTERNATIONAL|AMERICAN|GLOBAL|LATIN|CORP\.|LLC|LTD|LIMITED)\b/.test(nombreContrib);

      tipoId = esJuridica ? 'J'
             : esExtranjero && !tipoInmueble.includes('RESIDENCIAL') ? 'E'
             : 'V';
      numId  = docIdentificacion; // número completo sin prefijo
    }

    const subtotal   = totalGravado + totalExento;
    const totalAPagar = subtotal + totalIVA;

    // Helper para detectar si un texto es un RIF o marcador genérico en vez del nombre/razón social real
    const esPlaceholderNombre = (name: any) => {
      if (!name) return true;
      const str = String(name).trim().toUpperCase();
      if (!str || str === 'CONTRIBUYENTE' || str === 'N/A' || str === 'NULL' || str === 'UNDEFINED') return true;
      if (/^CONTRIBUYENTE\s+[VJGEP]?[-]?\d+/i.test(str)) return true;
      if (/^[VJGEP]-?\d+$/i.test(str)) return true;
      if (/^\d{6,}$/.test(str)) return true;
      return false;
    };

    let razonSocialFinal = String(contribResuelto || contribuyente || '').trim();
    if (esPlaceholderNombre(razonSocialFinal)) {
      // 1. Inmuebles del usuario ya cargados
      const candProp = (userProps || []).find((p: any) => !esPlaceholderNombre(p.contribuyente));
      if (candProp?.contribuyente) {
        razonSocialFinal = candProp.contribuyente;
      } else {
        // 2. Buscar en tabla contribuyentes
        const { data: contDb } = await supabase
          .from('contribuyentes')
          .select('nombre')
          .in('identidad', idVariants)
          .limit(1);
        if (contDb?.[0]?.nombre && !esPlaceholderNombre(contDb[0].nombre)) {
          razonSocialFinal = contDb[0].nombre;
        } else {
          // 3. Buscar en tabla condominios
          const { data: condoDb } = await supabase
            .from('condominios')
            .select('nombre')
            .in('identidad', idVariants)
            .limit(1);
          if (condoDb?.[0]?.nombre && !esPlaceholderNombre(condoDb[0].nombre)) {
            razonSocialFinal = condoDb[0].nombre;
          } else if (propRef?.contribuyente) {
            razonSocialFinal = propRef.contribuyente;
          } else {
            razonSocialFinal = contribResuelto || contribuyente || "CONTRIBUYENTE";
          }
        }
      }
    }

    const jsonTFHKA = {
      documentoElectronico: {
        Encabezado: {
          IdentificacionDocumento: {
            TipoDocumento:                "03", // 03 = Nota de Crédito
            NumeroDocumento:              String(Math.floor(Date.now() / 1000)).slice(-10),
            TipoProveedor:                null,
            TipoTransaccion:              null,
            NumeroPlanillaImportacion:    null,
            NumeroExpedienteImportacion:  null,
            SerieFacturaAfectada:         String(dm.factura_digital?.serie ?? dm.factura_digital?.serie_factura ?? ""),
            NumeroFacturaAfectada:        String(facturaAfectada),
            FechaFacturaAfectada:         (dm.factura_digital?.fecha_emision || dm.factura_digital?.fecha) ? formatearFecha((dm.factura_digital.fecha_emision || dm.factura_digital.fecha).split('T')[0]) : formatearFecha(fechaActual.toISOString()),
            MontoFacturaAfectada:         (parseFloat(String(dm.factura_digital?.retencion?.total || dm.factura_digital?.monto_total || dm.factura_digital?.montoTotal || dm.monto_factura || totalAPagar)) || totalAPagar).toFixed(2),
            ComentarioFacturaAfectada:    "Anulación de Factura",
            RegimenEspTributacion:        null,
            FechaEmision:                 formatearFecha(fechaActual.toISOString()),
            FechaVencimiento:             formatearFecha(fechaActual.toISOString()),
            HoraEmision:                  horaStr,
            Moneda:                       "BSD",
            Anulado:                      false,
            TipoDePago:                   "Inmediato",
            Serie:                        "",
            Sucursal:                     "",
            TipoDeVenta:                  "Interna",
          },
          Vendedor: null,
          Comprador: {
            TipoIdentificacion:   tipoId || "J",
            NumeroIdentificacion: numId,
            RazonSocial:          razonSocialFinal,
            Direccion:            String(propRef?.direccion || "NAGUANAGUA").trim().slice(0, 100),
            Ubigeo:               null,
            Pais:                 "VE",
            Notificar:            null,
            Telefono:             [],
            Correo:               (() => {
              const fallback = TheFactoryHKA.getFallbackEmail();
              // Con retención: TFHKA notifica solo al archivo interno (la factura se envía al aprobar la planilla)
              if (conRetencion) return [TheFactoryHKA.getBackupEmail()];
              const cand = (correoDestino || propRef?.correo_electronico || '').trim();
              if (!cand) return [fallback];
              const list = cand.split(/[,;\s]+/).map((s: string) => s.trim()).filter((s: string) => s && s.includes('@') && !isFictitiousEmail(s));
              return list.length > 0 ? list : [fallback];
            })(),
            OtrosEnvios:          null,
          },
          SujetoRetenido: null,
          Tercero:        null,
          Totales: {
            NroItems:               String(detallesItems.length),
            MontoGravadoTotal:      totalGravado.toFixed(2),
            MontoExentoTotal:       totalExento.toFixed(2),
            MontoPercibidoTotal:    "0.00",
            SubtotalAntesDescuento: subtotal.toFixed(2),
            TotalDescuento:         null,
            TotalRecargos:          null,
            Subtotal:               subtotal.toFixed(2),
            TotalIVA:               totalIVA.toFixed(2),
            MontoTotalConIVA:       totalAPagar.toFixed(2),
            TotalAPagar:            totalAPagar.toFixed(2),
            MontoEnLetras:          numeroALetras(totalAPagar),
            ListaRecargo:           null,
            ListaDescBonificacion:  null,
            ImpuestosSubtotal: [
              ...(totalExento > 0 ? [{
                CodigoTotalImp:   "E",
                AlicuotaImp:      "00.00",
                BaseImponibleImp: totalExento.toFixed(2),
                ValorTotalImp:    "00.00",
              }] : []),
              {
                CodigoTotalImp:   "G",
                AlicuotaImp:      "16.00",
                BaseImponibleImp: totalGravado.toFixed(2),
                ValorTotalImp:    totalIVA.toFixed(2),
              },
            ],
            OtrosImpuestosSubtotal: null,
            // Formas de pago: la plantilla lee Descripcion como "Forma|Banco|Referencia" (caso TFHKA 0154102)
            FormasPago: (() => {
              // Códigos fiscales TFHKA (mismos que SIGYR)
              const tabla: [string, string, string[]][] = [
                ['02', 'Pago Móvil',         ['pago movil', 'pagomovil', 'p2p', 'c2p']],
                ['06', 'Tarjeta de crédito', ['tarjeta de credito', 'tdc', 'credito']],
                ['05', 'Tarjeta de débito',  ['tarjeta de debito', 'tdd', 'debito', 'punto de venta', 'pos']],
                ['03', 'Transferencia',      ['transferencia', 'zelle']],
                ['01', 'Depósito en cuenta', ['deposito']],
                ['07', 'Cheque',             ['cheque']],
                ['09', 'Efectivo divisas',   ['divisa', 'dolar']],
                ['08', 'Efectivo',           ['efectivo']],
              ];
              const norm = tipoPago.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
              const hit = tabla.find(([, , keys]) => keys.some(k => norm.includes(k)));
              const codigo = hit ? hit[0] : '99';
              const casilla = (v: string, max: number) => v.replace(/\|/g, '/').trim().slice(0, max);
              const forma = casilla(hit ? hit[1] : tipoPago, 40);
              const ref = casilla(refPago, 25);
              const banco = casilla(bancoPago, Math.max(0, 100 - 2 - forma.length - ref.length));
              const porcRet = (Number(detPago?.porcentaje_retencion_iva) === 100 || Number(detPago?.porcentaje_retencion) === 100) ? 100 : 75;
              const retCalculada = r2(totalIVA * (porcRet / 100));
              const montoRetNum = conRetencion
                ? (retCalculada > 0 ? retCalculada : (parseFloat(String(detPago.monto_retencion_iva || detPago.retencion_iva || 0)) || 0))
                : 0;

              if (conRetencion && montoRetNum > 0 && totalAPagar > montoRetNum) {
                const montoNeto = r2(totalAPagar - montoRetNum);
                const montoRetFinal = r2(totalAPagar - montoNeto);
                return [
                  {
                    Descripcion: [forma, banco, ref].join('|'),
                    Fecha:       formatearFecha(fechaPago),
                    Forma:       codigo,
                    Monto:       montoNeto.toFixed(2), // Monto neto cancelado por transferencia
                    Moneda:      'BSD',
                    TipoCambio:  '0.0000',
                  },
                  {
                    Descripcion: [`Retención IVA ${porcRet}%`, '', ''].join('|'),
                    Fecha:       formatearFecha(fechaPago),
                    Forma:       '99', // Retención de IVA
                    Monto:       montoRetFinal.toFixed(2),
                    Moneda:      'BSD',
                    TipoCambio:  '0.0000',
                  }
                ];
              }

              // Múltiples formas de pago registradas en caja (sin retención)
              if (Array.isArray(detPago.formasPago) && detPago.formasPago.length > 1) {
                let sumFp = 0;
                const fps = detPago.formasPago.map((fp: any) => {
                  const desc = String(fp.descripcion || fp.tipo || 'Pago').trim();
                  const n = desc.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
                  const h = tabla.find(([, , keys]) => keys.some(k => n.includes(k)));
                  const c = h ? h[0] : (fp.forma || '99');
                  const f = casilla(h ? h[1] : desc, 40);
                  const r = casilla(String(fp.referencia || ''), 25);
                  const b = casilla(String(fp.banco || ''), Math.max(0, 100 - 2 - f.length - r.length));
                  const m = r2(parseFloat(String(fp.monto || 0)) || 0);
                  sumFp += m;
                  return {
                    Descripcion: [f, b, r].join('|'),
                    Fecha:       formatearFecha(fp.fecha || fechaPago),
                    Forma:       c,
                    Monto:       m.toFixed(2),
                    Moneda:      'BSD',
                    TipoCambio:  '0.0000',
                  };
                });
                if (Math.abs(sumFp - totalAPagar) <= 0.05) {
                  const difFp = r2(totalAPagar - sumFp);
                  if (difFp !== 0 && fps.length > 0) {
                    fps[fps.length - 1].Monto = (parseFloat(fps[fps.length - 1].Monto) + difFp).toFixed(2);
                  }
                  return fps;
                }
              }

              return [{
                Descripcion: [forma, banco, ref].join('|'),
                Fecha:       formatearFecha(fechaPago),
                Forma:       codigo,
                Monto:       totalAPagar.toFixed(2),  // DEBE coincidir con TotalAPagar exactamente
                Moneda:      'BSD',
                TipoCambio:  '0.0000',
              }];
            })(),
            TotalIGTF:         null,
            TotalIGTF_VES:     null,
            MontoTotalOTI:     null,
            MontoTotalIVAyOTI: null,
          },
          TotalesRetencion: null,
          TotalesOtraMoneda: null,
          Orden: null,
        },
        DetallesItems:    detallesItems,
        DetallesRetencion: null,
        Viajes:            null,
        // Nombres exactos de la plantilla (otros nombres TFHKA los ignora sin error)
        InfoAdicional: [
          ...(codigoContribuyente ? [{ Campo: 'CodigoContribuyente', Valor: String(codigoContribuyente).slice(0, 255) }] : []),
          ...(licenciaAE ? [{ Campo: 'LicenciaAE', Valor: licenciaAE.slice(0, 255) }] : []),
          { Campo: 'Caja',       Valor: cajaLabel.slice(0, 255) },
          {
            Campo: 'Observaciones',
            Valor: (() => {
              const porcRet = (Number(detPago?.porcentaje_retencion_iva) === 100 || Number(detPago?.porcentaje_retencion) === 100) ? 100 : 75;
              const retCalculada = r2(totalIVA * (porcRet / 100));
              const montoRetNum = conRetencion
                ? (retCalculada > 0 ? retCalculada : (parseFloat(String(detPago.monto_retencion_iva || detPago.retencion_iva || 0)) || 0))
                : 0;
              const f2 = (n: number) => n.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
              if (conRetencion && montoRetNum > 0) {
                const montoNeto = r2(totalAPagar - montoRetNum);
                return `Forma de Pago: ${tipoPago}${bancoPago ? ' ' + bancoPago : ''}${refPago ? ' Ref. ' + refPago : ''} por Bs. ${f2(montoNeto)} (Monto Cancelado sin Retención) | Retención ${porcRet}% IVA: Bs. ${f2(montoRetNum)}`.slice(0, 255);
              }
              return `Forma de Pago: ${tipoPago}${bancoPago ? ' ' + bancoPago : ''}${refPago ? ' Ref. ' + refPago : ''} por Bs. ${f2(totalAPagar)} (Cancelado) | Pago ${String(pagoId).slice(0, 8).toUpperCase()}`.slice(0, 255);
            })()
          },
        ],
        GuiaDespacho:      null,
        Transporte:        null,
        EsLote:            null,
        EsMinimo:          null,
      }
    };

    const isTfhkaEnabled = TheFactoryHKA.isEnabled();

    const { data: pagoData } = await supabase.from('pagos_reportados').select('detalles').eq('id', pagoId).maybeSingle();
    let nuevosDetalles: any = pagoData?.detalles || {};
    if (typeof nuevosDetalles === 'string') {
      try { nuevosDetalles = JSON.parse(nuevosDetalles); } catch(e) { nuevosDetalles = {}; }
    }

    // ===== VALIDACIÓN FISCAL OBLIGATORIA (una factura emitida NO se puede anular) =====
    const erroresFiscales: string[] = [];
    const tol = 0.05;
    const sumItems = (detallesItems as any[]).reduce((s, it) => s + (parseFloat(it.ValorTotalItem) || 0), 0);
    if (!(montoCobrado > 0)) erroresFiscales.push('El pago no tiene monto cobrado registrado; no se puede verificar el total.');
    if (totalManualNum > 0) {
      // Monto editado a mano (con motivo y auditoría): debe totalizar EXACTAMENTE lo escrito
      if (Math.abs(totalAPagar - totalManualNum) > tol)
        erroresFiscales.push(`Total factura (${totalAPagar.toFixed(2)}) no coincide con el monto editado (${totalManualNum.toFixed(2)}).`);
    } else {
      const porcRet = (Number(detPago?.porcentaje_retencion_iva) === 100 || Number(detPago?.porcentaje_retencion) === 100) ? 100 : 75;
      const retCalculada = r2(totalIVA * (porcRet / 100));
      const montoRet = conRetencion ? (retCalculada || parseFloat(String(detPago?.monto_retencion_iva || detPago?.retencion_iva || 0))) : 0;
      const efectivoTotal = (() => {
        if (Array.isArray(detPago?.pagos_agregados) && detPago.pagos_agregados.length > 0) {
          const sumPagos = detPago.pagos_agregados.reduce((s: number, p: any) => s + (parseFloat(String(p?.monto || 0)) || 0), 0);
          return Math.max(0, sumPagos - saldoFavorGenerado);
        }
        if (Array.isArray(detPago?.formasPago) && detPago.formasPago.length > 0) {
          const sumFormas = detPago.formasPago.reduce((s: number, p: any) => s + (parseFloat(String(p?.monto || 0)) || 0), 0);
          return Math.max(0, sumFormas - saldoFavorGenerado);
        }
        if (montoFacturaGuardado > 0) {
          return montoFacturaGuardado - (conRetencion ? montoRet : 0);
        }
        if (parseFloat(String(detPago?.monto_neto_factura || 0)) > 0) {
          return parseFloat(String(detPago.monto_neto_factura));
        }
        if (parseFloat(String(detPago?.total_seleccionado || 0)) > 0) {
          return parseFloat(String(detPago.total_seleccionado)) - (conRetencion ? montoRet : 0);
        }
        return totalEfectivoPagado - saldoFavorGenerado;
      })();
      const montoCobradoNeto = Math.max(efectivoTotal, (montoCobrado > 0 ? (conRetencion ? montoCobrado - montoRet : montoCobrado) : 0));
      const cobradoTotal = montoCobradoNeto + montoRet;
      if (montoCobradoNeto > 0 && !conRetencion && totalAPagar > montoCobradoNeto + tol)
        erroresFiscales.push(`Total factura (${totalAPagar.toFixed(2)}) MAYOR a lo cobrado en caja (${montoCobradoNeto.toFixed(2)}).`);
      if (montoCobradoNeto > 0 && conRetencion && totalAPagar > cobradoTotal + tol + 1.0)
        erroresFiscales.push(`Total factura (${totalAPagar.toFixed(2)}) MAYOR a lo cobrado en caja + retención (${cobradoTotal.toFixed(2)}).`);
    }
    if (Math.abs(sumItems - totalAPagar) > tol + 0.01 * detallesItems.length)
      erroresFiscales.push(`La suma de los ítems (${sumItems.toFixed(2)}) no coincide con el total (${totalAPagar.toFixed(2)}).`);
    if (Math.abs(totalIVA - totalGravado * 0.16) > tol + 0.01 * detallesItems.length)
      erroresFiscales.push(`IVA (${totalIVA.toFixed(2)}) no es el 16% de la base gravada (${totalGravado.toFixed(2)}).`);
    if (!numId) erroresFiscales.push('Falta el RIF/Cédula del comprador.');

    if (dryRun) {
      return NextResponse.json({ success: erroresFiscales.length === 0, dryRun: true, errores: erroresFiscales, montoCobrado, totalAPagar, payload: jsonTFHKA });
    }
    if (erroresFiscales.length > 0) {
      console.error('[TFHKA] Emisión BLOQUEADA por validación fiscal:', erroresFiscales);
      nuevosDetalles.factura_digital_error = 'Bloqueada por validación: ' + erroresFiscales.join(' | ');
      await supabase.from('pagos_reportados').update({ detalles: nuevosDetalles }).eq('id', pagoId);
      return NextResponse.json({ error: 'Emisión bloqueada (no se envió a TFHKA): ' + erroresFiscales.join(' | '), errores: erroresFiscales }, { status: 422 });
    }

    if (isTfhkaEnabled) {
      console.log(`[TFHKA] Enviando Nota de Crédito Real para pago ${pagoId}`);
      try {
        // Evitar doble anulación si la nota de crédito ya fue emitida
        if (nuevosDetalles.factura_digital?.nota_credito?.emitida && nuevosDetalles.factura_digital?.nota_credito?.tfhka_seq && !nuevosDetalles.factura_digital?.nota_credito?.simulated) {
          return NextResponse.json({ success: true, yaEmitida: true, url: nuevosDetalles.factura_digital.nota_credito.url, numeroControl: nuevosDetalles.factura_digital.nota_credito.numero_control });
        }

        let seq = await siguienteNumeroNotaCredito(supabase);
        let tfhkaResponse: any = null;
        for (let intento = 0; intento < 25; intento++) {
          jsonTFHKA.documentoElectronico.Encabezado.IdentificacionDocumento.NumeroDocumento = String(seq);
          tfhkaResponse = await TheFactoryHKA.emitirDocumento(jsonTFHKA.documentoElectronico);
          const respCode = String(tfhkaResponse?.codigo || '').trim();
          const val = JSON.stringify(tfhkaResponse?.validaciones || tfhkaResponse?.mensaje || '').toLowerCase();
          const esDuplicadoTfhka =
            respCode === '201' ||
            /documento duplicado/i.test(String(tfhkaResponse?.mensaje || '')) ||
            (/(existe|duplic|registrad|utilizad)/.test(val) && /n[uú]mero/.test(val)) ||
            /enviado previamente/i.test(val);

          if (tfhkaResponse?.resultado?.numeroControl && !esDuplicadoTfhka && respCode === '200') {
            ultimoNcAsignadoMemoria = Math.max(ultimoNcAsignadoMemoria, seq);
            break;
          }
          if (esDuplicadoTfhka || respCode === '99') {
            const ultRemoto = await TheFactoryHKA.ultimoDocumento('', '03');
            seq = Math.max(seq + 1, (ultRemoto ?? 0) + 1, ultimoNcAsignadoMemoria + 1);
            ultimoNcAsignadoMemoria = seq;
            continue;
          }
          break;
        }

        const respCodeFinal = String(tfhkaResponse?.codigo || '').trim();
        const esDuplicadoFinal = respCodeFinal === '201' || /documento duplicado/i.test(String(tfhkaResponse?.mensaje || ''));
        const finalUrl = !esDuplicadoFinal ? tfhkaResponse?.resultado?.urlConsulta : null;
        const finalControl = !esDuplicadoFinal ? tfhkaResponse?.resultado?.numeroControl : null;
        const finalDoc = !esDuplicadoFinal ? (tfhkaResponse?.resultado?.numeroDocumento || String(seq)) : String(seq);

        // TFHKA rechazó el documento (p.ej. 203 sin rango o 201 duplicado): NO marcar como emitida
        if (!finalControl || esDuplicadoFinal) {
          const msg = `TFHKA ${tfhkaResponse?.codigo || ''}: ${(tfhkaResponse?.validaciones || []).join('; ') || tfhkaResponse?.mensaje || 'respuesta sin número de control único'}`;
          throw new Error(msg);
        }

        delete nuevosDetalles.factura_digital_error;
        nuevosDetalles.factura_digital.anulada = true;
        nuevosDetalles.factura_digital.nota_credito = {
          emitida:          true,
          url:              finalUrl || null,
          numero_control:   finalControl,
          numero_documento: finalDoc,
          tfhka_seq:        parseInt(finalDoc, 10) || seq,
          fecha_emision:    new Date().toISOString(),
          raw_response:     tfhkaResponse,
        };

        if (conRetencion) {
          if (nuevosDetalles.factura_digital?.retencion) {
            nuevosDetalles.factura_digital.retencion.estado = 'anulada';
            nuevosDetalles.factura_digital.retencion.fecha_anulacion = new Date().toISOString();
            nuevosDetalles.factura_digital.retencion.nota_credito = finalDoc;
          }
          try {
            await supabase.from('pagos_reportados').update({
              estado: 'Rechazado',
              detalles: {
                nota: `Retención anulada automáticamente por anulación de factura digital ${facturaAfectada} (NC ${finalDoc}).`,
                fecha_anulacion: new Date().toISOString(),
                factura_anulada: facturaAfectada,
                nota_credito: finalDoc
              }
            }).or(`detalles->>pago_vinculado.eq.${pagoId},id.eq.${nuevosDetalles.pago_retencion_id || '00000000-0000-0000-0000-000000000000'}`)
              .eq('tipo', 'Retencion de IVA');
          } catch (eRet) {
            console.warn('Error cancelando pago de retencion vinculado:', eRet);
          }
          await anularRetencionesDePago(supabase, {
            pagoId,
            identidad: pagoRow.identidad,
            numeroControl: dm.factura_digital?.numero_control,
            numeroDocumento: String(facturaAfectada || ''),
            retencionId: dm.factura_digital?.retencion?.retencion_id,
            motivo: `Anulada automáticamente por anulación de factura ${facturaAfectada} (NC ${finalDoc}).`,
          });
        }
        
        await supabase.from('auditoria').insert({
          accion: 'Anulación de Factura Electrónica (Nota de Crédito)', usuario: cleanUser || 'Sistema',
          detalles: { pago_id: pagoId, identidad, contribuyente, numero_factura: facturaAfectada, numero_nota_credito: finalDoc, conRetencion, _categoria: 'FACTURACION', criticidad: 'ALTA' },
        });

      } catch (err: any) {
        console.error("[TFHKA] Error en emisión real de anulación:", err.message);
        const errMsg = String(err.message || '');
        if (errMsg.toLowerCase().includes('anulad')) {
          delete nuevosDetalles.factura_digital_error;
          nuevosDetalles.factura_digital.anulada = true;
          nuevosDetalles.factura_digital.nota_credito = {
            emitida: true,
            numero_documento: 'YA-ANULADA-TFHKA',
            numero_control: 'NC-YA-ANULADA',
            fecha_emision: new Date().toISOString(),
            raw_response: { error: errMsg }
          };
          await restaurarDeudaPreviaAnulacion(detPago, recibos || []);
          await revertirNotaCreditoYSaldoFavorGenerado(detPago, pagoRow, nuevosDetalles);
          await anularRetencionesDePago(supabase, {
            pagoId,
            identidad: pagoRow.identidad,
            numeroControl: dm.factura_digital?.numero_control,
            numeroDocumento: String(facturaAfectada || ''),
            retencionId: dm.factura_digital?.retencion?.retencion_id,
            motivo: 'Anulada automáticamente: factura ya figuraba anulada en The Factory HKA.',
          });
          await supabase.from('pagos_reportados').update({ estado: 'Anulado', detalles: nuevosDetalles }).eq('id', pagoId);
          return NextResponse.json({ success: true, yaAnuladaEnTfhka: true, message: 'La factura ya estaba anulada en The Factory HKA y fue sincronizada en el sistema.' });
        }
        nuevosDetalles.factura_digital_error = 'Error anulando en TFHKA: ' + err.message;
        await supabase.from('pagos_reportados').update({ detalles: nuevosDetalles }).eq('id', pagoId);
        return NextResponse.json({ error: 'Error en TFHKA: ' + err.message }, { status: 500 });
      }
    } else {
      console.log(`[SIMULACIÓN TFHKA ANULACION] JSON generado:`, JSON.stringify(jsonTFHKA, null, 2));

      nuevosDetalles.factura_digital.anulada = true;
      nuevosDetalles.factura_digital.nota_credito = {
        emitida:          true,
        url:              "https://democonsulta.thefactoryhka.com.ve/?doc=simulado",
        numero_control:   `NC-00-${(pagoId || '').replace(/-/g,'').slice(0,8).toUpperCase()}`,
        fecha_emision:    new Date().toISOString(),
        simulated:        true,
        payload_generado: jsonTFHKA,
      };
    }

    detPago.id = detPago.id || pagoId;
    detPago.pago_id = detPago.pago_id || pagoId;
    detPago.identidad = detPago.identidad || pagoRow.identidad;
    detPago.referencia = detPago.referencia || pagoRow.referencia;
    // IMPORTANTE: Al emitir Nota de Crédito / anular factura fiscal en Facturación Electrónica,
    // el pago bancario conciliado se mantiene en estado 'Aprobado' (con factura_digital.anulada = true)
    // para no alterar la solvencia del contribuyente, preservar su Nota de Crédito por excedente y permitir reemitir la factura corregida.
    const estadoPreservadoFinal = pagoRow.estado === 'Aprobado' ? 'Aprobado' : 'Anulado';
    if (estadoPreservadoFinal !== 'Aprobado') {
      await revertirNotaCreditoYSaldoFavorGenerado(detPago, pagoRow, nuevosDetalles);
    }
    await supabase.from('pagos_reportados').update({ estado: estadoPreservadoFinal, detalles: nuevosDetalles }).eq('id', pagoId);

    // Propagar anulada=true y nota_credito a pagos hermanos/integrados que compartan la misma factura fiscal
    try {
      const numDocAnulado = String(nuevosDetalles.factura_digital?.numero_documento || facturaAfectada || '').trim();
      if (numDocAnulado) {
        const { data: hermanos } = await supabase
          .from('pagos_reportados')
          .select('id, detalles')
          .eq('detalles->factura_digital->>numero_documento', numDocAnulado)
          .neq('id', pagoId);
        for (const h of hermanos || []) {
          const hDet = typeof h.detalles === 'string' ? (() => { try { return JSON.parse(h.detalles); } catch { return {}; } })() : { ...(h.detalles || {}) };
          const hFd = { ...(hDet.factura_digital || {}) };
          if (!hFd.anulada || !hFd.nota_credito) {
            hFd.anulada = true;
            if (nuevosDetalles.factura_digital?.nota_credito) {
              hFd.nota_credito = nuevosDetalles.factura_digital.nota_credito;
            }
            hDet.factura_digital = hFd;
            await supabase.from('pagos_reportados').update({ detalles: hDet }).eq('id', h.id);
          }
        }
      }
    } catch (eProp) {
      console.warn('Error propagando anulación a pagos hermanos:', eProp);
    }

    // Enviar notificación de anulación por correo al contribuyente y copia al archivo fiscal
    if (enviarCorreo) {
      const emailFinal = (correoDestino || detPago.factura_digital?.correo_utilizado || detPago.correo || propRef?.correo_electronico || '').trim();
      try {
        const ncInfo = nuevosDetalles.factura_digital.nota_credito;
        await enviarNotificacionAnulacionFactura({
          contribuyente: razonSocialFinal || detPago.contribuyente || 'Contribuyente',
          identidad: docIdentificacion || pagoRow.identidad || '',
          numeroFactura: String(facturaAfectada || ''),
          numeroControlFactura: dm.factura_digital?.numero_control,
          numeroNotaCredito: ncInfo?.numero_documento,
          numeroControlNC: ncInfo?.numero_control,
          monto: totalAPagar,
          fecha: ncInfo?.fecha_emision || new Date().toISOString(),
          motivo: motivoAjuste || 'Anulación de Factura Electrónica vía Nota de Crédito',
          urlNotaCredito: ncInfo?.url,
          correoContribuyente: emailFinal,
        });
      } catch (mailErr: any) {
        console.warn('Aviso enviando correo de anulación:', mailErr.message);
      }
    }

    return NextResponse.json({
      success: true,
      simulated: !isTfhkaEnabled,
      url: nuevosDetalles.factura_digital.nota_credito.url,
      numeroControl: nuevosDetalles.factura_digital.nota_credito.numero_control,
      numeroDocumento: nuevosDetalles.factura_digital.nota_credito.numero_documento,
    });

  } catch (err: any) {
    console.error("Error al emitir factura digital:", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
