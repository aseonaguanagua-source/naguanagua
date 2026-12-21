import { NextResponse } from 'next/server';
import { supabaseAdmin as supabase } from '@/lib/supabaseAdmin';
import { TheFactoryHKA } from '@/lib/thefactoryhka';
import { isResidencialInm, cleanClasificacionActividad, isExoneradoTotalMultas, isMesExoneradoMulta } from '@/lib/calculos';
import { enviarFacturaConCopiaInterna } from '@/lib/facturaMailer';
import { isFictitiousEmail, sanitizarDireccionFiscal } from '@/lib/formatters';
import { pagoTieneRetencion, calcularRetencion, enviarDatosFacturaRetencion, portalRetencionesUrl } from '@/lib/retencionFlujo';
import { extraerCodigoInmueble } from '@/lib/documentoPago';
import { resolverConceptoPeriodoPago, resolverConceptoPeriodoMulta } from '@/lib/facturaPeriodoHelper';
import { acreditarSaldoFavor } from '@/lib/saldoFavor';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Mutex en memoria para serializar la asignación de correlativos dentro del mismo proceso
let correlativoMutex: Promise<number> = Promise.resolve(0);
let ultimoAsignadoMemoria = 0;

/** Siguiente N° de factura (correlativo propio, serie vacía) protegido contra condiciones de carrera y orden lexicográfico. */
async function siguienteNumeroDocumento(sb: any): Promise<number> {
  const nextPromise = correlativoMutex.catch(() => 0).then(async () => {
    const ultTfhka = await TheFactoryHKA.ultimoDocumento('', '01');
    let ultDb = 0;
    try {
      const [{ data: recentRows }, { data: maxDocRows }] = await Promise.all([
        sb
          .from('pagos_reportados')
          .select('detalles')
          .not('detalles->factura_digital->tfhka_seq', 'is', null)
          .order('created_at', { ascending: false })
          .limit(300),
        sb
          .from('pagos_reportados')
          .select('detalles')
          .like('detalles->factura_digital->>numero_documento', '9000%')
          .order('detalles->factura_digital->>numero_documento', { ascending: false })
          .limit(100),
      ]);

      const combined = [...(recentRows || []), ...(maxDocRows || [])];
      for (const row of combined) {
        const d = row?.detalles;
        const parsed = typeof d === 'string' ? JSON.parse(d) : d;
        const seq = parseInt(String(parsed?.factura_digital?.tfhka_seq ?? parsed?.factura_digital?.numero_documento ?? parsed?.factura_digital?.numeroDocumento ?? 0), 10) || 0;
        if (seq > ultDb) ultDb = seq;
        if (Array.isArray(parsed?.facturas_digitales_previas)) {
          for (const prev of parsed.facturas_digitales_previas) {
            const pSeq = parseInt(String(prev?.tfhka_seq ?? prev?.numero_documento ?? 0), 10) || 0;
            if (pSeq > ultDb) ultDb = pSeq;
          }
        }
      }
    } catch { /* sin registros */ }

    const siguiente = Math.max(ultTfhka ?? 0, ultDb, ultimoAsignadoMemoria) + 1;
    ultimoAsignadoMemoria = siguiente;
    return siguiente;
  });

  correlativoMutex = nextPromise;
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

export async function POST(request: Request) {
  try {
    const { 
      pagoId, recibos: recibosBody, montos: montosBody, contribuyente, identidad, formasPago, 
      montoTotal, isCondominio, concepto, montoServicio, montoMulta, 
      correoDestino, enviarCorreo = true, dryRun = false, totalManual, motivoAjuste, usuario,
      esRetencion, referencia, modulo, fechaEmisionOverride, fechaPagoOverride, fecha, reemitir = false,
      direccionOverride, bancoOverride, formaPagoOverride, conceptoMultaOverride, llevaMulta,
      liberarSinPlanilla = false, permitirMesCerrado = false
    } = await request.json();
    const r2 = (n: number) => Math.round(n * 100) / 100;
    // Total editado a mano en la verificación/emisión (con IVA). Si viene, la factura totaliza ESE monto.
    const totalManualNum = r2(parseFloat(String(totalManual ?? 0)) || 0);

    if (!pagoId) {
      return NextResponse.json({ error: 'Faltan datos obligatorios (pagoId requerido)' }, { status: 400 });
    }

    let recibos: string[] = Array.isArray(recibosBody) ? recibosBody : [];

    // REGLA: las multas de inmuebles COMERCIALES se facturan (ítem exento), incluso si el pago es solo multa
    // (p. ej. local de un condominio comercial). Las multas residenciales nunca se facturan.
    // Montos por referencia: del payload o, si no vienen (emisión por lote), los que guardó Caja en el pago.
    const montos: Record<string, any> = montosBody && typeof montosBody === 'object' ? montosBody : {};
    let montosMulta: Record<string, any> = { ...montos };
    if (recibos.some((r: string) => /^MULTA-/i.test(String(r)) && !montos[r])) {
      const { data: pagoMontos } = await supabase.from('pagos_reportados').select('detalles').eq('id', pagoId).maybeSingle();
      let dm: any = pagoMontos?.detalles || {};
      if (typeof dm === 'string') { try { dm = JSON.parse(dm); } catch { dm = {}; } }
      if (dm?.montos && typeof dm.montos === 'object') montosMulta = { ...dm.montos, ...montos };
    }

    // --- PAGOS DE LA CAJA DE CONDOMINIOS ---
    // La factura va a nombre de quien pagó (el condominio completo, o cada dueño por separado: una fila por dueño).
    // Los montos salen de los renglones guardados en el pago (no de Contribuyentes: los datos no se cruzan).
    let lineasCondo: any[] | null = null;
    let condoDet: any = null;
    const { data: pm }: any = await supabase.from('pagos_reportados').select('id, identidad, modulo, detalles, estado, tipo').eq('id', pagoId).maybeSingle();
    let dm: any = pm?.detalles || {};
    if (typeof dm === 'string') { try { dm = JSON.parse(dm); } catch { dm = {}; } }
    const esPagoAnuladoConFacturaPrevia = pm?.estado === 'Anulado' && Boolean(dm?.factura_digital?.anulada || dm?.factura_digital?.nota_credito || reemitir);
    if (pm && pm.estado !== 'Aprobado' && !esPagoAnuladoConFacturaPrevia) {
      return NextResponse.json({ 
        error: `No se puede emitir factura fiscal: el pago aún no ha sido conciliado (estado actual: "${pm.estado || 'Pendiente'}"). Debe ser aprobado en Conciliación Bancaria antes de facturar.` 
      }, { status: 400 });
    }
    const esPagoConRetencion = Boolean(
      esRetencion || 
      dm?.es_retencion || 
      dm?.conRetencion ||
      dm?.agente_retencion || 
      pm?.tipo === 'Retencion de IVA' || 
      (parseFloat(String(dm?.monto_retencion_iva || dm?.retencion_iva || 0)) > 0)
    );

    // Validación estricta contra emisión de abonos incompletos o pagos a los que les falta diferencia por cubrir
    if (!esPagoConRetencion && (
      dm?.es_abono === true ||
      dm?.abono === true ||
      pm?.tipo === 'Abono' ||
      dm?.pago_parcial === true ||
      (dm?.monto_pendiente !== undefined && parseFloat(String(dm.monto_pendiente)) > 0.05)
    ) && !dm?.abono_completado) {
      return NextResponse.json({ error: 'No se puede emitir factura electrónica para un abono o pago parcial. La factura solo se emite cuando se completa el pago total del mes.' }, { status: 400 });
    }

    // Verificar que el monto pagado + abonos vinculados + saldo a favor + retención cubra el total de la factura (sin diferencias faltantes)
    {
      const montoPropioPago = parseFloat(String(pm?.monto || dm?.monto_abonado || 0)) || 0;
      const esSaldoONotaPreCheck = (v: any) =>
        /saldo\s*a\s*favor|nota\s*de\s*credito/.test(
          String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
        );
      const sumPaGuardados = Array.isArray(dm?.pagos_agregados) && dm.pagos_agregados.length > 1
        ? dm.pagos_agregados
            .filter((pa: any) => !esSaldoONotaPreCheck(pa?.metodo || pa?.tipo || pa?.descripcion))
            .reduce((s: number, pa: any) => s + (parseFloat(String(pa?.monto || 0)) || 0), 0)
        : 0;
      const sumFpBancarias = Array.isArray(formasPago) && formasPago.length > 1
        ? formasPago
            .filter((fp: any) => !esSaldoONotaPreCheck(fp?.descripcion || fp?.tipo || fp?.metodo))
            .reduce((s: number, fp: any) => s + (parseFloat(String(fp?.monto || 0)) || 0), 0)
        : 0;
      const abonoPrevioDescontado = parseFloat(String(dm?.abono_previo_descontado || 0)) || 0;
      let sfUsadoEnPago = parseFloat(String(dm?.saldo_usado ?? dm?.descuentoSaldoFavor ?? dm?.descuento_saldo_favor ?? dm?.saldo_favor_usado ?? dm?.nota_credito_usada ?? dm?.monto_saldo_favor ?? 0)) || 0;
      if (sfUsadoEnPago === 0 && Array.isArray(dm?.pagos_agregados)) {
        sfUsadoEnPago = dm.pagos_agregados
          .filter((pa: any) => esSaldoONotaPreCheck(pa?.metodo || pa?.tipo || pa?.descripcion || pa?.referencia))
          .reduce((s: number, pa: any) => s + (parseFloat(String(pa?.monto || 0)) || 0), 0);
      }
      if (sfUsadoEnPago === 0 && Array.isArray(dm?.formasPago)) {
        sfUsadoEnPago = dm.formasPago
          .filter((fp: any) => esSaldoONotaPreCheck(fp?.descripcion || fp?.tipo || fp?.metodo || fp?.referencia))
          .reduce((s: number, fp: any) => s + (parseFloat(String(fp?.monto || 0)) || 0), 0);
      }
      const retIvaEnPago = parseFloat(String(dm?.monto_retencion_iva || dm?.retencion_iva || 0)) || 0;

      // Buscar pagos secundarios/hermanos aprobados del mismo grupo_pago o vinculados a este pagoId
      let sumaPagosHermanos = 0;
      const { data: hermanosDb } = await supabase
        .from('pagos_reportados')
        .select('id, monto, estado, grupo_pago, detalles')
        .eq('identidad', pm?.identidad || identidad)
        .eq('estado', 'Aprobado')
        .neq('id', pagoId);
      for (const h of hermanosDb || []) {
        let dh: any = h.detalles || {};
        if (typeof dh === 'string') { try { dh = JSON.parse(dh); } catch { dh = {}; } }
        const esHermano =
          (pm?.grupo_pago && h.grupo_pago === pm.grupo_pago) ||
          dh?.pago_principal_id === pagoId ||
          dh?.completado_con_pago_id === pagoId ||
          (Array.isArray(dm?.pagos_integrados_ids) && dm.pagos_integrados_ids.includes(h.id));
        if (esHermano) {
          sumaPagosHermanos += parseFloat(String(h.monto || 0)) || 0;
          if (sfUsadoEnPago === 0) {
            const sfH = parseFloat(String(dh?.saldo_usado ?? dh?.descuentoSaldoFavor ?? dh?.descuento_saldo_favor ?? dh?.saldo_favor_usado ?? 0)) || 0;
            if (sfH > 0) sfUsadoEnPago = sfH;
          }
        }
      }

      const montoBancarioCubierto = Math.max(
        montoPropioPago + sumaPagosHermanos,
        sumPaGuardados,
        sumFpBancarias > 0 && (sumaPagosHermanos > 0 || sumPaGuardados > 0) ? sumFpBancarias : montoPropioPago + sumaPagosHermanos
      );
      const montoFacturaRegistrado = Math.max(
        parseFloat(String(dm?.monto_factura || 0)) || 0,
        parseFloat(String(dm?.total_seleccionado || 0)) || 0
      );
      const objetivoFactura = totalManualNum > 0
        ? totalManualNum
        : (montoFacturaRegistrado > 0 ? montoFacturaRegistrado : (parseFloat(String(montoTotal || 0)) || 0));
      const retEstimada = esPagoConRetencion && retIvaEnPago <= 0 && objetivoFactura > 0
        ? r2((objetivoFactura - (objetivoFactura / 1.16)) * 0.75)
        : retIvaEnPago;
      const totalCubierto = r2(montoBancarioCubierto + (sumaPagosHermanos > 0 || sumPaGuardados > montoPropioPago ? 0 : abonoPrevioDescontado) + sfUsadoEnPago + retEstimada);
      const diferenciaFaltante = r2(objetivoFactura - totalCubierto);

      let tieneCongeladaPendienteEmitir = false;
      if (objetivoFactura > 0 && montoPropioPago > 0 && diferenciaFaltante > 0.009 && diferenciaFaltante <= 1.00) {
        const codEmitCheck = String(dm?.codigo_inmueble || dm?.cod_inmueble || '').trim().toUpperCase();
        const identEmitCheck = String(pm?.identidad || identidad || '').trim();
        let qCong = supabase
          .from('inmuebles')
          .select('id, deuda_congelada_bs')
          .gt('deuda_congelada_bs', 0.009)
          .neq('estado', 'Eliminado');
        if (codEmitCheck) {
          qCong = qCong.eq('inmueble', codEmitCheck);
        } else if (identEmitCheck) {
          qCong = qCong.eq('identidad', identEmitCheck);
        }
        const { data: inmsCongEmit } = await qCong.limit(1);
        tieneCongeladaPendienteEmitir = Boolean(inmsCongEmit && inmsCongEmit.length > 0);
      }

      if (objetivoFactura > 0 && montoPropioPago > 0 && (diferenciaFaltante > 1.00 || tieneCongeladaPendienteEmitir)) {
        const fmt = (n: number) => n.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const msgFaltante = `No se puede emitir la factura fiscal porque el pago tiene una diferencia faltante por cubrir de Bs. ${fmt(diferenciaFaltante)} (Total factura: Bs. ${fmt(objetivoFactura)} vs. Monto pagado/cubierto: Bs. ${fmt(totalCubierto)}). El contribuyente debe cancelar la diferencia antes de facturar.`;
        if (dryRun) {
          return NextResponse.json({
            success: false,
            dryRun: true,
            errores: [msgFaltante],
            montoCobrado: totalCubierto,
            totalAPagar: objetivoFactura
          }, { status: 400 });
        }
        return NextResponse.json({ error: msgFaltante, errores: [msgFaltante] }, { status: 400 });
      }
    }
    if ((pm?.modulo === 'condominios' || dm?.modulo === 'condominios') && Array.isArray(dm?.condominio?.lineas)) {
      lineasCondo = dm.condominio.lineas; condoDet = dm.condominio;
      if (condoDet && !condoDet.direccion && condoDet.codigo) {
        const { data: cRowDir } = await supabase
          .from('condominios')
          .select('codigo, nombre, identidad, direccion, correo')
          .eq('codigo', String(condoDet.codigo).trim().toUpperCase())
          .maybeSingle();
        if (cRowDir) {
          condoDet = { ...cRowDir, ...condoDet, direccion: cRowDir.direccion || condoDet.direccion };
        }
      }
    }

    // --- BUSINESS RULE: Only emit invoices for Commercial properties ---
    const finalIdentidad = (identidad || pm?.identidad || '').trim().toUpperCase();
    const idNaked = finalIdentidad.replace(/^[VJGEP]-?/i, '');
    const idVariants = [finalIdentidad, idNaked, `V-${idNaked}`, `J-${idNaked}`, `E-${idNaked}`, `G-${idNaked}`];
    const { data: userPropsRaw, error: propsErr } = await supabase
      .from('inmuebles')
      .select('inmueble, identidad, tipo, actividad_principal, direccion, correo_electronico, contribuyente, clasificacion, estado, mmv_mes, agente_retencion, padre_id')
      .in('identidad', idVariants);

    if (propsErr) {
      console.error("Props error:", propsErr);
      return NextResponse.json({ error: 'Error fetching user properties: ' + propsErr.message }, { status: 500 });
    }

    const userPropsMap = new Map<string, any>();
    for (const p of userPropsRaw || []) {
      if (p?.inmueble) userPropsMap.set(p.inmueble, p);
    }
    const parentCodes = Array.from(userPropsMap.keys());
    if (parentCodes.length > 0) {
      const { data: childProps } = await supabase
        .from('inmuebles')
        .select('inmueble, identidad, tipo, actividad_principal, direccion, correo_electronico, contribuyente, clasificacion, estado, mmv_mes, agente_retencion, padre_id')
        .in('padre_id', parentCodes);
      for (const cp of childProps || []) {
        if (cp?.inmueble && !userPropsMap.has(cp.inmueble)) {
          userPropsMap.set(cp.inmueble, cp);
        }
      }
    }
    const explicitPaymentCodes = Array.from(new Set([
      dm?.codigo_inmueble,
      dm?.cod_inmueble,
      dm?.inmueble,
      ...(Array.isArray(recibos) ? recibos.map((r: string) => extraerCodigoInmueble(r)) : []),
      ...(Array.isArray(dm?.recibos) ? dm.recibos.map((r: any) => extraerCodigoInmueble(String(r || ''))) : []),
      ...(Array.isArray(dm?.recibo_caja) ? dm.recibo_caja.map((r: any) => r?.codContribuyente || r?.inmueble) : []),
    ].map((c: any) => String(c || '').trim().toUpperCase()).filter((c: string) => Boolean(c) && !c.startsWith('CONDO-'))));
    const missingPaymentCodes = explicitPaymentCodes.filter((c) => !userPropsMap.has(c));
    if (missingPaymentCodes.length > 0) {
      const { data: explicitProps } = await supabase
        .from('inmuebles')
        .select('inmueble, identidad, tipo, actividad_principal, direccion, correo_electronico, contribuyente, clasificacion, estado, mmv_mes, agente_retencion, padre_id')
        .in('inmueble', missingPaymentCodes);
      for (const ep of explicitProps || []) {
        if (ep?.inmueble && !userPropsMap.has(ep.inmueble)) {
          userPropsMap.set(ep.inmueble, ep);
        }
      }
    }
    const userProps = Array.from(userPropsMap.values());

    let isComercial = false;
    const activeProps = (userProps || []).filter((p: any) => p.estado !== 'Eliminado');
    const paidActiveProps = explicitPaymentCodes.length > 0
      ? activeProps.filter((p: any) => explicitPaymentCodes.includes(String(p.inmueble || '').trim().toUpperCase()))
      : [];
    const propRef = paidActiveProps.find((p: any) => p.direccion && !/^[0\s.-]+$/i.test(String(p.direccion).trim()))
      || activeProps.find((p: any) => p.direccion && !/^[0\s.-]+$/i.test(String(p.direccion).trim()))
      || (paidActiveProps.length > 0 ? paidActiveProps[0] : (activeProps.length > 0 ? activeProps[0] : (userProps && userProps.length > 0 ? userProps[0] : null)));

    if (paidActiveProps.length > 0) {
      // Si el pago especifica códigos de inmueble, manda la clasificación de los inmuebles pagados
      isComercial = paidActiveProps.some((p: any) => !isResidencialInm(p));
    } else if (activeProps.length > 0) {
      // Comercial = al menos un inmueble que NO sea residencial (misma regla usada para el IVA)
      isComercial = activeProps.some((p: any) => !isResidencialInm(p));
    }

    // Solo si NO hay inmuebles registrados se usa el RIF J/G o el nombre como indicio comercial.
    // Si hay inmuebles, manda la clasificación del inmueble (un condominio residencial con RIF J no se factura).
    if (
      !isComercial &&
      activeProps.length === 0 &&
      (isCondominio ||
        (contribuyente || '').toUpperCase().includes('CENTRO COMERCIAL') ||
        finalIdentidad.startsWith('J') ||
        finalIdentidad.startsWith('G'))
    ) {
      isComercial = true;
    }

    if (lineasCondo) {
      // Comercial si algún renglón del pago no es residencial (REGLA vigente: lo residencial no se factura)
      isComercial = lineasCondo.some((l: any) => !l.residencial && ((Number(l.aseoBs) || 0) + (Number(l.multaBs) || 0)) > 0);
    }

    if (!isComercial) {
      return NextResponse.json({
        success: true,
        skipped: true,
        message: 'Emisión omitida: el contribuyente es residencial.'
      });
    }
    // ------------------------------------------------------------------

    const fechaActual = new Date();
    const horaStr = fechaActual.toLocaleTimeString('en-US', { timeZone: 'America/Caracas', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }).toLowerCase().replace(/[\s\u202f\u00a0]+/g, ' ');

    // Datos reales del pago registrado en caja (leídos temprano para fechas y snapshots de deuda)
    const { data: pagoRow } = await supabase
      .from('pagos_reportados')
      .select('identidad, monto, banco, referencia, tipo, detalles, created_at, modulo, grupo_pago')
      .eq('id', pagoId)
      .maybeSingle();
    let detPago: any = pagoRow?.detalles || {};
    if (typeof detPago === 'string') { try { detPago = JSON.parse(detPago); } catch { detPago = {}; } }

    const esVinculoAutomaticoSinGrupo = Boolean(detPago?.vinculado_a_referencia) && !pagoRow?.grupo_pago;
    const apuntaAOtroPrincipal = Boolean(detPago?.pago_principal_id && String(detPago.pago_principal_id) !== String(pagoId));
    if (!esVinculoAutomaticoSinGrupo && (detPago?.es_pago_adicional === true || apuntaAOtroPrincipal)) {
      let principalRealmenteActivo = Boolean(pagoRow?.grupo_pago);
      if (apuntaAOtroPrincipal) {
        const { data: pRow } = await supabase
          .from('pagos_reportados')
          .select('id, estado')
          .eq('id', detPago.pago_principal_id)
          .maybeSingle();
        principalRealmenteActivo = Boolean(pRow && pRow.estado === 'Aprobado');
      }
      if (principalRealmenteActivo) {
        return NextResponse.json({
          error: 'Este registro es un pago adicional de una transacción múltiple. La factura fiscal se emite desde el pago principal.',
        }, { status: 400 });
      }
    }

    if (recibos.length === 0 && Array.isArray(detPago?.recibos)) {
      recibos = detPago.recibos;
    }

    const { data: facturasBD } = lineasCondo || recibos.length === 0 ? { data: [] as any[] } : await supabase.from('facturas').select('*').in('referencia', recibos);

    const MESES_NOMBRES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

    const obtenerMesAseoTexto = (fechaBase?: string | Date) => {
      const res = resolverConceptoPeriodoPago(pagoRow);
      if (res && res !== 'Servicio de Aseo Urbano Comercial') {
        return res.replace(/^Servicio de Aseo Urbano Comercial\s*[-–]\s*/i, '');
      }
      if (detPago?.concepto) return String(detPago.concepto);
      if (detPago?.mes_aseo) return String(detPago.mes_aseo);
      if (detPago?.detalle) return String(detPago.detalle);
      const d = new Date(fechaBase || detPago?.fecha_transaccion || pagoRow?.created_at || fechaActual);
      if (!isNaN(d.getTime())) {
        // En aseo urbano de Naguanagua, los pagos realizados en el mes M corresponden al mes M-1 (ej. en Octubre se factura Septiembre)
        const mIdx = d.getUTCMonth() === 0 ? 11 : d.getUTCMonth() - 1;
        const anio = d.getUTCMonth() === 0 ? d.getUTCFullYear() - 1 : d.getUTCFullYear();
        return `${MESES_NOMBRES[mIdx]} ${anio}`;
      }
      return `${MESES_NOMBRES[fechaActual.getUTCMonth()]} ${fechaActual.getUTCFullYear()}`;
    };

    // Para RECIB-HIST-*, buscar en inmuebles (no están en tabla facturas)
    const histRecibos = recibos.filter((r: string) => r.startsWith('RECIB-HIST-'));
    const histItems: any[] = [];
    let excluidosResidenciales = 0;
    if (histRecibos.length > 0) {
      // Extraer códigos de inmueble de referencias: RECIB-HIST-{COD}-M{N}
      const codigosInm = [...new Set(histRecibos.map((r: string) => r.split('-').slice(2, -1).join('-')))];
      const { data: inmsHist } = await supabase
        .from('inmuebles')
        .select('inmueble, meses_deuda, deuda_mmv, deuda_congelada_bs, multa_bs, tipo, actividad_principal, notas')
        .in('inmueble', codigosInm);

      histRecibos.forEach((ref: string) => {
        const codInm = ref.split('-').slice(2, -1).join('-');
        const inm = (inmsHist || []).find((i: any) => i.inmueble === codInm);
        const esResidencial = isResidencialInm(inm);
        const pctMulta = esResidencial ? 0.10 : 0.12;
        const parts = ref.split('-');
        const mesNum = parseInt(parts[parts.length - 1]?.replace('M', '') || '1');

        const previa = Array.isArray(detPago?.deuda_previa)
          ? detPago.deuda_previa.find((d: any) => d?.inmueble === codInm)
          : null;
        const countHistThisInm = Math.max(1, histRecibos.filter((r: string) => r.split('-').slice(2, -1).join('-') === codInm).length);
        const totalMeses = Math.max(1, parseInt(previa?.meses_deuda || inm?.meses_deuda || countHistThisInm || '1'));
        const isUltimoMes = mesNum >= totalMeses;

        // Si hay deuda_previa, la cantidad de meses adeudados (previa.meses_deuda) fue capturada al momento de conciliar o registrar el pago
        const rawBaseDate = previa?.meses_deuda
          ? (detPago?.fecha_conciliado || detPago?.recibo_caja_at || pagoRow?.created_at || detPago?.fecha_transaccion || fechaActual)
          : (detPago?.fecha_transaccion || pagoRow?.created_at || fechaActual);
        const fechaPagoBase = new Date(/^\d{4}-\d{2}-\d{2}$/.test(String(rawBaseDate)) ? `${rawBaseDate}T12:00:00-04:00` : rawBaseDate);
        const dPer = new Date(Date.UTC(fechaPagoBase.getUTCFullYear(), fechaPagoBase.getUTCMonth() - totalMeses + mesNum - 1, 1));
        const periodoNombre = `${MESES_NOMBRES[dPer.getUTCMonth()]} ${dPer.getUTCFullYear()}`;

        // 1. MONTO BASE (Bolívares):
        // NUNCA usar inm?.deuda_mmv directamente como Bolívares (es MMV, no Bs).
        const montosFuente = (montos && typeof montos === 'object' && Object.keys(montos).some(k => k.startsWith('RECIB-') || k.startsWith('MULTA-')))
          ? montos
          : (detPago?.montos && typeof detPago.montos === 'object' ? detPago.montos : (montos || {}));
        const montoCaja = montosFuente && typeof montosFuente === 'object' && montosFuente[ref] ? parseFloat(String(montosFuente[ref])) : 0;
        // Detectar si `montos[RECIB-HIST-COD-M1]` viene del portal con la multa ya incluida (M1 > último mes sin multa)
        const ultimoRefInm = `RECIB-HIST-${codInm}-M${countHistThisInm}`;
        const montoUltimoMesInm = montosFuente && typeof montosFuente === 'object' && montosFuente[ultimoRefInm]
          ? parseFloat(String(montosFuente[ultimoRefInm]))
          : 0;
        const multaImplicitaMontoCaja = (
          !isUltimoMes &&
          countHistThisInm >= 2 &&
          montoCaja > 0 &&
          montoUltimoMesInm > 0 &&
          (montoCaja - montoUltimoMesInm) > montoUltimoMesInm * 0.05 &&
          (montoCaja - montoUltimoMesInm) < montoUltimoMesInm * 0.5
        )
          ? parseFloat((montoCaja - montoUltimoMesInm).toFixed(2))
          : 0;
        let montoBase = 0;
        let multaDeRc = 0;
        if (montoCaja > 0) {
          montoBase = multaImplicitaMontoCaja > 0 ? montoUltimoMesInm : montoCaja;
        } else if (detPago?.recibo_caja) {
          try {
            const rc = typeof detPago.recibo_caja === 'string' ? JSON.parse(detPago.recibo_caja) : detPago.recibo_caja;
            if (Array.isArray(rc) && rc.length > 0) {
              const subTotalRc = parseFloat(String(rc[0]?.subTotal || rc[0]?.baseImponible || '0')) || 0;
              const totalRc = parseFloat(String(rc[0]?.total || '0')) || 0;

              let sumaMultaConceptos = 0;
              let tieneConceptoAseo = false;
              if (Array.isArray(rc[0]?.conceptos)) {
                for (const c of rc[0].conceptos) {
                  const desc = String(c.descripcion || c.concepto || '').toLowerCase();
                  if (/multa|mora|sanci[oó]n/i.test(desc)) {
                    sumaMultaConceptos += (parseFloat(String(c.total || c.precioUnit || 0)) || 0);
                  } else if (/aseo|servicio|abono|recolecci[oó]n/i.test(desc)) {
                    tieneConceptoAseo = true;
                  }
                }
              }

              let exentoRc = 0;
              if (sumaMultaConceptos > 0) {
                exentoRc = sumaMultaConceptos;
              } else if (!tieneConceptoAseo) {
                const exDir = parseFloat(String(rc[0]?.exento || '0')) || 0;
                if (exDir > 0 && Math.abs(exDir - totalRc) > 0.05) {
                  exentoRc = exDir;
                }
              }
              multaDeRc = exentoRc;

              if (totalRc > 0) {
                montoBase = parseFloat(((totalRc - exentoRc) / histRecibos.length).toFixed(2));
              } else if (subTotalRc > 0) {
                const subConIva = esResidencial ? (subTotalRc - exentoRc) : (subTotalRc - exentoRc) * 1.16;
                montoBase = parseFloat((subConIva / histRecibos.length).toFixed(2));
              }
            }
          } catch (_) {}
        } else if (inm?.deuda_congelada_bs && parseFloat(String(inm.deuda_congelada_bs)) > 0) {
          montoBase = parseFloat(String(inm.deuda_congelada_bs));
        }

        // Fallback si aún no se determinó: totalRc es el total con IVA de los recibos
        if (montoBase <= 0) {
          const totalRc = parseFloat(String(detPago?.monto_factura || detPago?.total_seleccionado || montoTotal || pagoRow?.monto || '0'));
          if (totalRc > 0) {
            montoBase = parseFloat((totalRc / histRecibos.length).toFixed(2));
          }
        }

        // 2. MONTO MULTA (Bolívares):
        // Si hay recibo_caja: manda lo registrado en caja (si exento es 0, no hubo multa).
        // Si hay deuda_previa: manda si previa.multa_bs es 0 (exonerado / sin multa).
        // Si notas indica exoneración total o por mes, o si se eliminó la multa: no hay multa.
        const omitirSepPago = Boolean(detPago?.omitir_multa_septiembre);
        const esSoloMultasHist = Boolean(detPago?.soloMultas || detPago?.solo_multas || detPago?.condominio?.solo_multas);
        const sinMultaGlobal = !esSoloMultasHist && Boolean(
          llevaMulta === false ||
          detPago?.llevaMulta === false ||
          detPago?.sin_multas === true ||
          detPago?.solo_aseo === true ||
          detPago?.incluir_multas === false ||
          isExoneradoTotalMultas(inm?.notas) ||
          (Number(inm?.multa_bs || 0) <= 0 && String(inm?.notas || '').includes('EXONERACIÓN DE MULTAS'))
        );
        let montoMulta = 0;
        if (llevaMulta === false || isMesExoneradoMulta(inm?.notas, dPer, omitirSepPago)) {
          montoMulta = 0;
        } else if (multaImplicitaMontoCaja > 0) {
          montoMulta = multaImplicitaMontoCaja;
        } else if (sinMultaGlobal) {
          montoMulta = 0;
        } else if (detPago?.recibo_caja) {
          montoMulta = multaDeRc > 0 ? parseFloat((multaDeRc / histRecibos.length).toFixed(2)) : 0;
        } else if (previa && previa.multa_bs !== undefined && parseFloat(String(previa.multa_bs || 0)) > 0) {
          const multaPrevia = parseFloat(String(previa.multa_bs || 0));
          montoMulta = parseFloat((multaPrevia / countHistThisInm).toFixed(2));
        } else if (detPago?.multa_bs && parseFloat(String(detPago.multa_bs)) > 0 && !isUltimoMes) {
          const countM1 = Math.max(1, histRecibos.filter((r: string) => r.includes('-M1')).length);
          montoMulta = parseFloat((parseFloat(String(detPago.multa_bs)) / countM1).toFixed(2));
        } else if (montoMulta && parseFloat(String(montoMulta)) > 0 && !isUltimoMes) {
          const countM1 = Math.max(1, histRecibos.filter((r: string) => r.includes('-M1')).length);
          montoMulta = parseFloat((parseFloat(String(montoMulta)) / countM1).toFixed(2));
        } else if (inm?.multa_bs === 0 || isExoneradoTotalMultas(inm?.notas)) {
          montoMulta = 0;
        } else if (!isUltimoMes && totalMeses > 1) {
          montoMulta = parseFloat((montoBase * pctMulta).toFixed(2));
        }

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
    const propsParaMixto = paidActiveProps.length > 0 ? paidActiveProps : activeProps;
    const mmvRes = propsParaMixto.filter((p: any) => isResidencialInm(p)).reduce((s: number, p: any) => s + (parseFloat(p.mmv_mes) || 0), 0);
    const mmvCom = propsParaMixto.filter((p: any) => !isResidencialInm(p)).reduce((s: number, p: any) => s + (parseFloat(p.mmv_mes) || 0), 0);
    const esMixto = mmvRes > 0 && mmvCom > 0;
    const porcionComercial = esMixto ? mmvCom / (mmvCom + mmvRes) : 1;
    const itemsFacturas = facturasComerciales.map((fac: any) => {
      lineaNum++;
      const isRes = false;
      const montoRecibo = parseFloat(String(fac.monto || '0').replace(/[^0-9.]/g, ''));
      const montoTotalLinea = parseFloat((montoRecibo * porcionComercial).toFixed(2));
      const montoItem = isRes ? montoTotalLinea : parseFloat((montoTotalLinea / 1.16).toFixed(2));
      const valorIVA  = isRes ? 0 : r2(montoItem * 0.16);
      if (isRes) {
        totalExento += montoItem;
      } else {
        totalGravado += montoItem;
        totalIVA     += valorIVA;
      }

      let periodoNombre = '';
      if (fac.emision) {
        const dFac = new Date(fac.emision);
        if (!isNaN(dFac.getTime())) {
          periodoNombre = `${MESES_NOMBRES[dFac.getUTCMonth()]} ${dFac.getUTCFullYear()}`;
        }
      }
      const descItem = concepto
        ? (facturasComerciales.length > 1 ? `${String(concepto).trim()} (${fac.referencia})` : String(concepto).trim())
        : (detPago?.concepto
            ? (facturasComerciales.length > 1 ? `${String(detPago.concepto).trim()} (${fac.referencia})` : String(detPago.concepto).trim())
            : (periodoNombre
                ? `Servicio de Aseo Urbano${esMixto ? ' (porción comercial)' : ''} - Mes de ${periodoNombre} (${fac.referencia})`
                : `Servicio de Aseo Urbano${esMixto ? ' (porción comercial)' : ''} - ${fac.referencia}`));

      return {
        NumeroLinea:             String(lineaNum),
        CodigoCIIU:              "0198",
        CodigoPLU:               "ASEO001",
        IndicadorBienoServicio:  "2",
        Descripcion:             descItem.slice(0, 250),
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
      const valorIVAHist = isRes ? 0 : r2(baseFinal * 0.16);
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
        Descripcion:             (concepto ? (histItems.length > 1 ? `${String(concepto).trim()} (${h.ref})` : String(concepto).trim()) : (detPago?.concepto ? (histItems.length > 1 ? `${String(detPago.concepto).trim()} (${h.ref})` : String(detPago.concepto).trim()) : `Servicio de Aseo Urbano - Período ${h.periodoNombre || h.ref}`)).slice(0, 250),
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
    const esSoloMultasRef = multaRecibos.length === recibos.length || Boolean(detPago?.soloMultas || detPago?.solo_multas || detPago?.condominio?.solo_multas);
    const multaDescartadaGeneral = !esSoloMultasRef && Boolean(
      llevaMulta === false ||
      detPago?.llevaMulta === false ||
      detPago?.sin_multas === true ||
      detPago?.solo_aseo === true ||
      detPago?.incluir_multas === false
    );
    if (multaRecibos.length > 0 && !multaDescartadaGeneral) {
      const codsMulta = [...new Set(multaRecibos.map((r: string) => extraerCodigoInmueble(r)).filter(Boolean))] as string[];
      const { data: inmsMulta } = await supabase
        .from('inmuebles')
        .select('inmueble, tipo, clasificacion, actividad_principal, multa_bs, notas')
        .in('inmueble', codsMulta.length ? codsMulta : ['__none__']);
      const soloMultas = multaRecibos.length === recibos.length;
      for (const ref of multaRecibos) {
        const cod = extraerCodigoInmueble(ref);
        const inm = (inmsMulta || []).find((i: any) => i.inmueble === cod);
        if (inm && isResidencialInm(inm)) { excluidosResidenciales++; continue; }
        if (!soloMultas && inm && (isExoneradoTotalMultas(inm.notas) || (Number(inm.multa_bs || 0) <= 0 && String(inm.notas || '').includes('EXONERACIÓN DE MULTAS')))) {
          continue;
        }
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
      const totalAseoLineas = lineasCondo.reduce((s: number, l: any) => s + (Number(l?.aseoBs) || 0), 0);
      const totalMultaLineas = lineasCondo.reduce((s: number, l: any) => s + (Number(l?.multaBs) || 0), 0);
      const esExclusivoMultaCondo = totalAseoLineas <= 0 && totalMultaLineas > 0;
      for (const l of lineasCondo) {
        if (l.residencial) { excluidosResidenciales++; continue; }
        const donde = [l.inmueble, l.numero].filter(Boolean).join(' ') || condoDet?.codigo || '';
        const per = Array.isArray(l.periodos) && l.periodos.length ? ` (${l.periodos[0]}${l.periodos.length > 1 ? ` a ${l.periodos[l.periodos.length - 1]}` : ''})` : ` (${obtenerMesAseoTexto()})`;
        const aseo = parseFloat((Number(l.aseoBs) || 0).toFixed(2));
        const multa = parseFloat((Number(l.multaBs) || 0).toFixed(2));
        const descCustom = ((concepto && String(concepto).trim()) || (detPago?.concepto && String(detPago.concepto).trim())) || '';
        if (aseo > 0) {
          const descAseo = (lineasCondo.length === 1 && descCustom && multa === 0) ? descCustom : `Servicio de Aseo Urbano - ${condoDet?.nombre || 'Condominio'} ${donde}${l.actividad ? ` - ${l.actividad}` : ''}${per}`;
          itemsCondoMod.push(it(descAseo, 'ASEO001', aseo, true));
        }
        const sinMultas = !esExclusivoMultaCondo && (llevaMulta === false || detPago?.llevaMulta === false || detPago?.solo_aseo === true || detPago?.sin_multas === true || detPago?.incluir_multas === false || detPago?.modo_cobro === 'SOLO_ASEO');
        if (multa > 0 && !sinMultas) {
          const fmtPerMultaLinea = (ps: any): string => {
            if (!Array.isArray(ps) || ps.length === 0) return '';
            const mesesN = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
            const valid = ps.map((x: any) => String(x || '').trim()).filter((x: string) => /^\d{4}-\d{2}$/.test(x)).sort();
            if (valid.length === 0) return '';
            const fmtYm = (ym: string) => { const [y, m] = ym.split('-'); return `${mesesN[parseInt(m, 10) - 1] || m} ${y}`; };
            if (valid.length === 1) return ` (${fmtYm(valid[0])})`;
            const [y1, m1] = valid[0].split('-');
            const [y2, m2] = valid[valid.length - 1].split('-');
            if (valid.length === 2) return y1 === y2 ? ` (${mesesN[parseInt(m1, 10) - 1]} y ${mesesN[parseInt(m2, 10) - 1]} ${y1})` : ` (${fmtYm(valid[0])} y ${fmtYm(valid[1])})`;
            return y1 === y2 ? ` (${mesesN[parseInt(m1, 10) - 1]} a ${mesesN[parseInt(m2, 10) - 1]} ${y2})` : ` (${fmtYm(valid[0])} a ${fmtYm(valid[valid.length - 1])})`;
          };
          const perMultaTxt = fmtPerMultaLinea(l.periodosMultas);
          const descMulta = (conceptoMultaOverride && String(conceptoMultaOverride).trim())
            ? String(conceptoMultaOverride).trim()
            : ((lineasCondo.length === 1 && descCustom && aseo === 0)
                ? descCustom
                : `Multa por Mora - Aseo Urbano${perMultaTxt}${donde ? ` - ${donde}` : ''}`);
          itemsCondoMod.push(it(descMulta, 'MULT001', multa, false));
        }
      }
    }
    if ((!lineasCondo || itemsCondoMod.length === 0) && (isCondominio || condoRecibos.length > 0) && itemsFacturas.length === 0 && itemsHist.length === 0 && itemsMulta.length === 0 && excluidosResidenciales === 0) {
      lineaNum++;
      const totalNum = parseFloat(String(montoTotal || 0));
      const base = r2(totalNum / 1.16);
      const iva = r2(base * 0.16);
      totalGravado += base;
      totalIVA += iva;

      itemsCondo.push({
        NumeroLinea:             String(lineaNum),
        CodigoCIIU:              "0198",
        CodigoPLU:               "ASEO001",
        IndicadorBienoServicio:  "2",
        Descripcion:             (concepto || detPago?.concepto || `Servicio de Aseo Urbano - Mes de ${obtenerMesAseoTexto()} - Condominio ${contribuyente || 'General'}`).slice(0, 250),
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
    if ((!lineasCondo || itemsCondoMod.length === 0) && itemsFacturas.length === 0 && itemsHist.length === 0 && itemsMulta.length === 0 && itemsCondo.length === 0 && excluidosResidenciales === 0 && (parseFloat(String(montoTotal || 0)) > 0 || parseFloat(String(montoServicio || 0)) > 0)) {
      lineaNum++;
      const totalNum = parseFloat(String(montoTotal || 0));
      const multaNum = parseFloat(String(montoMulta || montos?.multa || 0));
      const baseServicio = montoServicio ? parseFloat(String(montoServicio)) : (totalNum - multaNum) / 1.16;
      const base = r2(baseServicio);
      const iva = r2(base * 0.16);

      totalGravado += base;
      totalIVA += iva;

      itemsGeneral.push({
        NumeroLinea:             String(lineaNum),
        CodigoCIIU:              "0198",
        CodigoPLU:               "ASEO001",
        IndicadorBienoServicio:  "2",
        Descripcion:             (concepto || detPago?.concepto || detPago?.mes_aseo || `Servicio de Aseo Urbano Comercial - Mes de ${obtenerMesAseoTexto()} - ${contribuyente || 'General'}`).slice(0, 250),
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

    const todosItems = [...itemsFacturas, ...itemsHist, ...itemsMulta, ...itemsCondo, ...itemsCondoMod, ...itemsGeneral];

    // Si no hay items, no emitir (nada que facturar)
    if (todosItems.length === 0) {
      return NextResponse.json({ success: true, skipped: true, message: excluidosResidenciales > 0 ? 'Emisión omitida: los conceptos pagados son residenciales.' : 'Sin items para facturar.' });
    }



    // Desglose exacto de recibos emitidos en caja si existen
    let rcSubTotal = 0, rcIva = 0, rcExento = 0, rcTotal = 0, periodoRecibo = '';
    if (detPago.recibo_caja) {
      try {
        const rcRaw = typeof detPago.recibo_caja === 'string' ? JSON.parse(detPago.recibo_caja) : detPago.recibo_caja;
        if (Array.isArray(rcRaw) && rcRaw.length > 0) {
          const codsPropiosEmit = new Set<string>(
            [
              ...(Array.isArray(recibos) ? recibos.map((r: any) => extraerCodigoInmueble(String(r || ''))) : []),
              detPago.codigo_inmueble,
              detPago.cod_inmueble,
              detPago.inmueble,
            ].map((c: any) => String(c || '').trim().toUpperCase()).filter(Boolean)
          );
          let rc = rcRaw;
          if (rc.length > 1 && codsPropiosEmit.size > 0) {
            const matched = rc.filter((r: any) => codsPropiosEmit.has(String(r?.codContribuyente || r?.inmueble || '').trim().toUpperCase()));
            if (matched.length > 0) rc = matched;
          }
          if (rc.length > 1) {
            const soloCom = rc.filter((r: any) => !String(r?.tipoContribuyente || '').toLowerCase().includes('residencial'));
            if (soloCom.length > 0) rc = soloCom;
          }
          const sumRcTotal = r2(rc.reduce((acc: number, r: any) => acc + (parseFloat(String(r.total || 0)) || 0), 0));
          const esRcAbono = rc.some((r: any) => Boolean(r?.esAbono || (Number(r?.montoPendiente || 0) > 0.01)));
          const mFacFull = parseFloat(String(detPago.monto_factura || detPago.total_seleccionado || detPago.montoTotal || 0)) || 0;
          periodoRecibo = rc[0]?.periodo || '';
          if (esRcAbono && mFacFull > sumRcTotal + 0.01) {
            rcTotal = r2(mFacFull);
            rcSubTotal = 0;
            rcIva = 0;
          } else {
            rcSubTotal = r2(rc.reduce((acc: number, r: any) => acc + (parseFloat(String(r.subTotal || 0)) || 0), 0));
            rcIva = r2(rc.reduce((acc: number, r: any) => acc + (parseFloat(String(r.iva || 0)) || 0), 0));
            rcTotal = sumRcTotal;
          }

          // 1. Revisar si el desglose de condominio indica explícitamente multas
          let multaCondo = 0;
          if (Array.isArray(detPago.condominio?.lineas)) {
            multaCondo = detPago.condominio.lineas.reduce((acc: number, l: any) => acc + (parseFloat(String(l?.multaBs || 0)) || 0), 0);
          }

          let sumaMultaConceptos = 0;
          let tieneConceptoAseo = false;
          for (const r of rc) {
            if (Array.isArray(r.conceptos)) {
              for (const c of r.conceptos) {
                const desc = String(c.descripcion || c.concepto || '').toLowerCase();
                if (/multa|mora|sanci[oó]n/i.test(desc)) {
                  sumaMultaConceptos += (parseFloat(String(c.total || c.precioUnit || 0)) || 0);
                } else if (/aseo|servicio|abono|recolecci[oó]n/i.test(desc)) {
                  tieneConceptoAseo = true;
                }
              }
            }
          }

          if (multaCondo > 0) {
            rcExento = r2(multaCondo);
          } else if (sumaMultaConceptos > 0) {
            rcExento = r2(sumaMultaConceptos);
          } else if (!tieneConceptoAseo) {
            // Si no hay conceptos de aseo identificados, tomar el exento directo si existe
            const exDirecto = r2(rc.reduce((acc: number, r: any) => acc + (parseFloat(String(r.exento || 0)) || 0), 0));
            // Salvaguarda: si es comercial y el exento es igual o casi igual al total, NO es multa
            if (exDirecto > 0 && Math.abs(exDirecto - rcTotal) > 0.05) {
              rcExento = exDirecto;
            }
          }
        }
      } catch (e) {}
    }

    // Unificación de actividades en una sola línea global de Aseo Urbano (no detallar actividades individuales)
    const itemsGravados = todosItems.filter((it: any) => it.CodigoImpuesto === 'G');
    const itemsExentos = todosItems.filter((it: any) => it.CodigoImpuesto !== 'G');

    let periodoGlobal = periodoRecibo || '';
    if (!periodoGlobal) {
      const matchPeriodo = todosItems[0]?.Descripcion?.match(/Per[íi]odo\s+([A-Z0-9\s]+)/i);
      if (matchPeriodo) periodoGlobal = matchPeriodo[1]?.trim();
    }

    // Agente de retención: la factura se emite por el MONTO BRUTO TOTAL (100% IVA), no por el neto pagado
    const conRetencion = esRetencion !== undefined ? !!esRetencion : (pagoTieneRetencion(detPago) || !!(propRef as any)?.agente_retencion);
    const montoFacturaGuardadoRaw = parseFloat(String(detPago.monto_factura || 0)) || 0;
    const montoRetencionGuardada = parseFloat(String(detPago.monto_retencion_iva || detPago.retencion_iva || 0)) || 0;
    const abonoPrevioDescontado = parseFloat(String(detPago.abono_previo_descontado || 0)) || 0;

    const totalEfectivoPagado = (() => {
      const mBase = parseFloat(String(pagoRow?.monto || 0)) || 0;
      const cubreExactoSuFactura =
        abonoPrevioDescontado <= 0.01 &&
        montoFacturaGuardadoRaw > 0 &&
        mBase > 0 &&
        Math.abs((mBase + (conRetencion ? montoRetencionGuardada : 0)) - montoFacturaGuardadoRaw) <= 2.00;
      if (cubreExactoSuFactura) {
        return r2(mBase);
      }
      if (Array.isArray(detPago?.pagos_agregados) && detPago.pagos_agregados.length > 0) {
        const sumPa = detPago.pagos_agregados
          .filter((p: any) => !String(p?.metodo || p?.tipo || '').toLowerCase().includes('saldo a favor') && !String(p?.metodo || p?.tipo || '').toLowerCase().includes('nota de credito'))
          .reduce((s: number, p: any) => s + (parseFloat(String(p?.monto || 0)) || 0), 0);
        if (abonoPrevioDescontado > 0 && detPago.pagos_agregados.length === 1 && Math.abs(sumPa - mBase) < 1) {
          return r2(sumPa + abonoPrevioDescontado);
        }
        return r2(sumPa);
      }
      if (Array.isArray(detPago?.formasPago) && detPago.formasPago.length > 0) {
        const sumFp = detPago.formasPago
          .filter((p: any) => !String(p?.descripcion || p?.tipo || p?.metodo || '').toLowerCase().includes('saldo a favor') && !String(p?.descripcion || p?.tipo || p?.metodo || '').toLowerCase().includes('nota de credito'))
          .reduce((s: number, p: any) => s + (parseFloat(String(p?.monto || 0)) || 0), 0);
        if (abonoPrevioDescontado > 0 && detPago.formasPago.length === 1 && Math.abs(sumFp - mBase) < 1) {
          return r2(sumFp + abonoPrevioDescontado);
        }
        return r2(sumFp);
      }
      return abonoPrevioDescontado > 0 ? r2(mBase + abonoPrevioDescontado) : mBase;
    })();

    const sfUsadoCheckRaw = parseFloat(String(detPago.saldo_usado ?? detPago.descuentoSaldoFavor ?? detPago.descuento_saldo_favor ?? detPago.saldo_favor_usado ?? detPago.nota_credito_usada ?? 0)) || 0;
    const saldoFavorGeneradoRaw = (() => {
      const explicitGen = parseFloat(String(detPago.saldo_a_favor_nuevo || detPago.monto_sobrante || detPago.saldo_favor_generado || 0)) || 0;
      if (explicitGen > 0.05) {
        // Salvaguarda: si saldo_favor_generado es idéntico a saldo_usado y el pago bancario + saldo_usado no excede la factura, era saldo_usado copiado por error
        const netoEx = montoFacturaGuardadoRaw > 0 ? r2(montoFacturaGuardadoRaw - (conRetencion ? montoRetencionGuardada : 0) - sfUsadoCheckRaw) : 0;
        if (sfUsadoCheckRaw > 0 && Math.abs(explicitGen - sfUsadoCheckRaw) <= 0.05 && totalEfectivoPagado <= netoEx + 1.00) {
          return 0;
        }
        return explicitGen;
      }
      const sfLegacy = parseFloat(String(detPago.saldo_favor || 0)) || 0;
      if (sfLegacy > 0.05 && !(sfUsadoCheckRaw > 0 && Math.abs(sfLegacy - sfUsadoCheckRaw) <= 0.05)) {
        return sfLegacy;
      }
      return 0;
    })();
    const saldoFavorGenerado = (() => {
      // Un redondeo de 1 a 5 céntimos (<= 0.05 Bs) por cambio de tasa BCV NUNCA es un saldo a favor ni Nota de Crédito
      if (saldoFavorGeneradoRaw > 0.05) return saldoFavorGeneradoRaw;
      const tieneSaldoFavorCeroExplicito = detPago.saldo_favor === 0 || detPago.saldo_favor_generado === 0;
      if (tieneSaldoFavorCeroExplicito && Array.isArray(detPago.condominio?.lineas) && detPago.condominio.lineas.length > 5) {
        return 0;
      }
      if (montoFacturaGuardadoRaw > 0 && totalEfectivoPagado > 0) {
        const netoExigido = r2(montoFacturaGuardadoRaw - (conRetencion ? montoRetencionGuardada : 0) - sfUsadoCheckRaw);
        if (totalEfectivoPagado > netoExigido + 0.50) {
          return r2(totalEfectivoPagado - netoExigido);
        }
      }
      return 0;
    })();

    const mNetoPagoGuardado = parseFloat(String(detPago.monto_neto_factura || 0)) || 0;
    const esMFacGuardadoNeto = conRetencion && montoRetencionGuardada > 0 && montoFacturaGuardadoRaw > 0 && (
      (mNetoPagoGuardado > 0 && Math.abs(montoFacturaGuardadoRaw - mNetoPagoGuardado) < 1) ||
      (Math.abs(montoFacturaGuardadoRaw - totalEfectivoPagado) < 1 && Math.abs(montoFacturaGuardadoRaw - (montoRetencionGuardada * 26 / 3)) < 25)
    );
    const montoFacturaGuardadoBase = esMFacGuardadoNeto ? r2(montoFacturaGuardadoRaw + montoRetencionGuardada) : montoFacturaGuardadoRaw;
    const montoFacturaGuardado = (!conRetencion && totalEfectivoPagado > 0 && montoFacturaGuardadoBase > 0 && Math.abs(totalEfectivoPagado - montoFacturaGuardadoBase) <= 0.05)
      ? totalEfectivoPagado
      : montoFacturaGuardadoBase;

    const explicitBase = parseFloat(String(montoServicio ?? montos?.servicio ?? 0)) || 0;
    const explicitMulta = parseFloat(String(montoMulta ?? montos?.multa ?? 0)) || 0;
    let explicitTotal = parseFloat(String(montoTotal ?? montos?.total ?? totalManualNum ?? 0)) || 0;
    if (explicitBase > 0 || explicitTotal > 0) {
      // Si el operador especificó montoServicio o montoTotal desde el modal,
      // preservar explicitTotal cuando la diferencia con (base * 1.16 + multa) sea solo redondeo de céntimos (<= 0.05)
      // para que el Total a Pagar coincida exactamente con lo cobrado en Caja (ej. 644.878,76 vs 644.878,77).
      const totalCalculado = r2(explicitBase * 1.16 + (llevaMulta === false ? 0 : explicitMulta));
      if (explicitTotal <= 0) {
        explicitTotal = totalCalculado;
      }
    }
    if (explicitTotal > 0 && totalManualNum === 0 && conRetencion && montoRetencionGuardada > 0) {
      const esExplicitNeto =
        (mNetoPagoGuardado > 0 && Math.abs(explicitTotal - mNetoPagoGuardado) < 1) ||
        (montoFacturaGuardado > explicitTotal + 1 && Math.abs(explicitTotal + montoRetencionGuardada - montoFacturaGuardado) < 5) ||
        (Math.abs(explicitTotal - totalEfectivoPagado) < 1 && Math.abs(explicitTotal - (montoRetencionGuardada * 26 / 3)) < 25);
      if (esExplicitNeto) {
        explicitTotal = r2(explicitTotal + montoRetencionGuardada);
      }
    }
    const tieneMontoMultaExplicito = (montoMulta !== undefined && montoMulta !== null && String(montoMulta).trim() !== '') ||
      (montos?.multa !== undefined && montos?.multa !== null && String(montos.multa).trim() !== '');

    const detallesItems: any[] = [];
    let numLinea = 1;
    totalGravado = 0;
    totalIVA = 0;
    totalExento = 0;

    // 1. DETERMINAR MONTO DE MULTA (BASE EXENTA)
    let baseExenta = 0;
    let multaCondoDirecta = 0;
    let aseoCondoDirecto = 0;
    if (Array.isArray(detPago.condominio?.lineas)) {
      multaCondoDirecta = r2(detPago.condominio.lineas.reduce((acc: number, l: any) => acc + (parseFloat(String(l?.multaBs || 0)) || 0), 0));
      aseoCondoDirecto = r2(detPago.condominio.lineas.reduce((acc: number, l: any) => acc + (parseFloat(String(l?.aseoBs || 0)) || 0), 0));
    }
    const esPagoExclusivoMulta = multaCondoDirecta > 0 && aseoCondoDirecto <= 0;

    const rc0CheckEmit = Array.isArray(detPago?.recibo_caja) && detPago.recibo_caja[0] ? detPago.recibo_caja[0] : null;
    const rcDiffMultaEmit = rc0CheckEmit && Number(rc0CheckEmit.baseImponible || 0) > 0 && Number(rc0CheckEmit.subTotal || 0) > Number(rc0CheckEmit.baseImponible || 0) + 0.05
      ? r2(Number(rc0CheckEmit.subTotal) - Number(rc0CheckEmit.baseImponible))
      : 0;
    const multaHistItemsEmit = itemsExentos.length > 0
      ? r2(itemsExentos.reduce((s: number, it: any) => s + (parseFloat(it.PrecioUnitario) || 0), 0))
      : 0;
    const tieneBanderaSinMultaEmit = Boolean(
      llevaMulta === false ||
      detPago?.llevaMulta === false ||
      detPago?.sin_multas === true ||
      detPago?.solo_aseo === true ||
      detPago?.incluir_multas === false
    );
    const multaGuardadaDetEmit = Number(
      detPago?.multa_bs ||
      detPago?.monto_multa ||
      detPago?.montoMulta ||
      detPago?.factura_digital?.retencion?.exento ||
      0
    ) || 0;
    const tieneMultaCobradaReal =
      explicitMulta > 0.05 ||
      multaGuardadaDetEmit > 0.05 ||
      multaCondoDirecta > 0.05 ||
      rcExento > 0.05 ||
      rcDiffMultaEmit > 0.05 ||
      (!tieneBanderaSinMultaEmit && multaHistItemsEmit > 0.05);

    const codsInRecibosEmit = new Set((recibos || []).map(extraerCodigoInmueble).filter(Boolean).map((c: any) => String(c).toUpperCase()));
    const propsFacturadosEmit = codsInRecibosEmit.size > 0
      ? activeProps.filter((p: any) => codsInRecibosEmit.has(String(p?.inmueble || '').toUpperCase()))
      : activeProps;
    const propsExonCheck = propsFacturadosEmit.length > 0 ? propsFacturadosEmit : activeProps;
    const inmActiveExonerado = !esPagoExclusivoMulta && !tieneMultaCobradaReal && propsExonCheck.length > 0 && propsExonCheck.every((p: any) =>
      isExoneradoTotalMultas(p?.notas) || (Number(p?.multa_bs || 0) <= 0 && String(p?.notas || '').includes('EXONERACIÓN DE MULTAS') && !String(p?.notas || '').includes('[EXONERADO:'))
    );
    const esSoloAseoDet = !esPagoExclusivoMulta && !tieneMultaCobradaReal && Boolean(
      llevaMulta === false ||
      detPago?.llevaMulta === false ||
      detPago?.solo_aseo ||
      detPago?.sin_multas ||
      detPago?.incluir_multas === false ||
      inmActiveExonerado
    );
    if (!esPagoExclusivoMulta && (llevaMulta === false || (!tieneMultaCobradaReal && (detPago?.llevaMulta === false || detPago?.sin_multas === true || inmActiveExonerado || (esSoloAseoDet && multaCondoDirecta === 0 && !tieneMontoMultaExplicito))))) {
      baseExenta = 0;
    } else if (tieneMontoMultaExplicito && (explicitMulta > 0 || !tieneMultaCobradaReal)) {
      // Si el operador o payload indicó explícitamente el monto de multa
      baseExenta = explicitMulta > 0 ? r2(explicitMulta) : 0;
    } else if (multaCondoDirecta > 0) {
      baseExenta = multaCondoDirecta;
    } else if (rcDiffMultaEmit > 0.05) {
      baseExenta = rcDiffMultaEmit;
    } else if (detPago.recibo_caja) {
      // Si hay recibo de caja emitido, manda el exento cobrado en caja (si es 0, no hay multa)
      baseExenta = rcExento > 0 ? rcExento : 0;
    } else if (Array.isArray(detPago.deuda_previa) && detPago.deuda_previa.some((dp: any) => dp.multa_bs !== undefined)) {
      const inmsPagados = [...new Set([
        ...recibos.map((r: string) => extraerCodigoInmueble(r)).filter(Boolean),
        detPago.codigo_inmueble,
        detPago.cod_inmueble
      ].filter(Boolean).map(x => String(x).trim().toUpperCase()))];

      const dpFiltrada = inmsPagados.length > 0
        ? detPago.deuda_previa.filter((dp: any) => inmsPagados.includes(String(dp.inmueble || '').trim().toUpperCase()))
        : detPago.deuda_previa;

      const rawDpMulta = dpFiltrada.reduce((acc: number, dp: any) => acc + (parseFloat(String(dp.multa_bs || 0)) || 0), 0);
      const tieneMultiMesesDp = dpFiltrada.some((dp: any) => parseInt(String(dp?.meses_deuda || 1), 10) > 1);
      const multaDirectaDet = [detPago.monto_multa, detPago.multa_bs, detPago.montoMulta]
        .map(v => parseFloat(String(v || 0)) || 0)
        .find(v => v > 0 && !(tieneMultiMesesDp && rawDpMulta > 0 && Math.abs(v - rawDpMulta) < 0.05)) || 0;

      if (multaDirectaDet > 0) {
        baseExenta = r2(multaDirectaDet);
      } else {
        const recsUpper = (recibos || []).map((r: string) => String(r || '').trim().toUpperCase());
        const tieneHistRecs = recsUpper.some((r: string) => /^RECIB-HIST-.+-M\d+$/i.test(r));
        const refTotEmit = parseFloat(String(detPago.monto_factura || detPago.total_seleccionado || montoTotal || 0)) || 0;
        let multaProporcional = 0;
        if (tieneHistRecs && refTotEmit > 0) {
          let pesoGravado = 0;
          let pesoMulta = 0;
          let algunMesMultado = false;
          for (const dp of dpFiltrada) {
            const cod = String(dp?.inmueble || '').trim().toUpperCase();
            const mInm = recsUpper
              .map((r: string) => r.match(/^RECIB-HIST-(.+)-M(\d+)$/i))
              .filter((m: RegExpMatchArray | null): m is RegExpMatchArray => Boolean(m && m[1].toUpperCase() === cod))
              .map((m: RegExpMatchArray) => parseInt(m[2], 10));
            if (mInm.length === 0) continue;
            const mesesDeudaInm = Math.max(1, parseInt(String(dp?.meses_deuda || 1), 10));
            const multaInmPrevia = parseFloat(String(dp?.multa_bs || 0)) || 0;
            const mesesConMora = multaInmPrevia > 0.05 ? mInm.filter((n: number) => n < mesesDeudaInm).length : 0;
            if (mesesConMora > 0) algunMesMultado = true;
            const pesoInm = ((parseFloat(String(dp?.deuda_mmv || 0)) || 0) / mesesDeudaInm) || 1;
            pesoGravado += pesoInm * mInm.length * 1.16;
            pesoMulta += pesoInm * mesesConMora * 0.12;
          }
          if (algunMesMultado && pesoMulta > 0 && pesoGravado > 0) {
            multaProporcional = r2(refTotEmit * (pesoMulta / (pesoGravado + pesoMulta)));
          }
        }
        baseExenta = multaProporcional > 0 ? multaProporcional : (rawDpMulta > 0 ? r2(rawDpMulta) : 0);
      }
    } else if (itemsExentos.length > 0) {
      baseExenta = r2(itemsExentos.reduce((s: number, it: any) => s + (parseFloat(it.PrecioUnitario) || 0), 0));
    } else if (!tieneBanderaSinMultaEmit && multaGuardadaDetEmit > 0.05) {
      baseExenta = r2(multaGuardadaDetEmit);
    }

    const esRcNeto = conRetencion && montoRetencionGuardada > 0 && rcTotal > 0 && (
      (mNetoPagoGuardado > 0 && Math.abs(rcTotal - mNetoPagoGuardado) < 1) ||
      (detPago.montoTotal && Math.abs(rcTotal - parseFloat(String(detPago.montoTotal))) < 1 && Math.abs(rcTotal - (montoRetencionGuardada * 26 / 3)) < 25) ||
      (detPago.total_seleccionado && parseFloat(String(detPago.total_seleccionado)) > rcTotal + 1) ||
      (montoFacturaGuardado > rcTotal + 1 && Math.abs(rcTotal + montoRetencionGuardada - montoFacturaGuardado) < 5) ||
      (Math.abs(rcTotal - totalEfectivoPagado) < 1 && Math.abs(rcTotal - (montoRetencionGuardada * 26 / 3)) < 25)
    );
    const rcTotalBruto = esRcNeto ? r2(rcTotal + montoRetencionGuardada) : rcTotal;

    // 2. DETERMINAR BASE GRAVADA E IVA
    let baseGravada = 0;
    let ivaGravado = 0;

    if (explicitTotal > 0) {
      const gravadoConIva = r2(Math.max(0, explicitTotal - baseExenta));
      if (gravadoConIva > 0.001) {
        if (explicitBase > 0 && Math.abs(explicitBase - r2(gravadoConIva / 1.16)) <= 0.05) {
          baseGravada = explicitBase;
          ivaGravado = r2(gravadoConIva - baseGravada);
        } else {
          baseGravada = r2(gravadoConIva / 1.16);
          ivaGravado = r2(gravadoConIva - baseGravada);
        }
      }
    } else if (explicitBase > 0) {
      baseGravada = r2(explicitBase);
      ivaGravado = r2(baseGravada * 0.16);
    } else if (rcTotalBruto > 0) {
      const gravadoConIva = r2(Math.max(0, rcTotalBruto - baseExenta));
      if (gravadoConIva > 0.001) {
        if (!esRcNeto && rcSubTotal > 0 && rcSubTotal !== rcTotalBruto && Math.abs((rcSubTotal + (rcIva || r2(rcSubTotal * 0.16)) + baseExenta) - rcTotalBruto) <= 0.05) {
          baseGravada = rcSubTotal;
          ivaGravado = rcIva > 0 ? rcIva : r2(baseGravada * 0.16);
        } else {
          baseGravada = r2(gravadoConIva / 1.16);
          ivaGravado = r2(gravadoConIva - baseGravada);
        }
      }
    } else if (itemsGravados.length > 0) {
      baseGravada = r2(itemsGravados.reduce((s: number, it: any) => s + (parseFloat(it.PrecioUnitario) || 0), 0));
      ivaGravado = r2(baseGravada * 0.16);
    }

    if (baseGravada > 0.001) {
      totalGravado = baseGravada;
      totalIVA = ivaGravado;
      detallesItems.push({
        NumeroLinea:             String(numLinea++),
        CodigoCIIU:              "0198",
        CodigoPLU:               "ASEO001",
        IndicadorBienoServicio:  "2",
        Descripcion:             (() => {
          const baseDesc = (concepto && String(concepto).trim()) || (detPago?.concepto && String(detPago.concepto).trim());
          if (baseDesc) return baseDesc.slice(0, 250);
          const actsSel = (detPago?.es_seleccion_actividades && Array.isArray(detPago?.actividades_seleccionadas))
            ? detPago.actividades_seleccionadas
                .filter((a: any) => a && (a.actividad || a.codigo))
                .map((a: any) => `${String(a.actividad || 'Actividad').trim()}${a.codigo ? ` (${String(a.codigo).trim()})` : ''}`)
            : [];
          const etiquetaActs = actsSel.length > 0 ? ` · Actividades: ${actsSel.join(', ')}` : '';
          return `Servicio de Aseo Urbano${periodoGlobal ? ` - Período ${periodoGlobal}` : ''}${etiquetaActs}`.slice(0, 250);
        })(),
        Cantidad:                "1",
        UnidadMedida:            "NIU",
        PrecioUnitario:          baseGravada.toFixed(2),
        PrecioUnitarioDescuento: null,
        MontoBonificacion:       null,
        DescripcionBonificacion: null,
        DescuentoMonto:          "0.00",
        RecargoMonto:            "0",
        PrecioItem:              baseGravada.toFixed(2),
        PrecioAntesDescuento:    baseGravada.toFixed(2),
        CodigoImpuesto:          "G",
        TasaIVA:                 "16",
        ValorIVA:                ivaGravado.toFixed(2),
        ValorTotalItem:          (baseGravada + ivaGravado).toFixed(2),
        InfoAdicionalItem:       [],
        ListaItemOTI:            null,
      });
    }

    // 3. AGREGAR LÍNEA DE MULTA SOLO SI EXISTE MULTA REAL (baseExenta > 0)
    if (baseExenta > 0) {
      totalExento = baseExenta;
      const conceptoMultaAuto = resolverConceptoPeriodoMulta({ ...(pagoRow || {}), detalles: detPago });
      const descMulta = (conceptoMultaOverride && String(conceptoMultaOverride).trim())
        ? String(conceptoMultaOverride).trim()
        : ((baseGravada <= 0.001 && ((concepto && String(concepto).trim()) || (detPago?.concepto && String(detPago.concepto).trim())))
          ? ((concepto && String(concepto).trim()) || (detPago?.concepto && String(detPago.concepto).trim()))
          : (conceptoMultaAuto && conceptoMultaAuto !== 'Multa por Mora - Aseo Urbano'
              ? conceptoMultaAuto
              : `Multa por Mora - Aseo Urbano${periodoGlobal ? ` - Período ${periodoGlobal}` : ''}`));

      detallesItems.push({
        NumeroLinea:             String(numLinea++),
        CodigoCIIU:              "0198",
        CodigoPLU:               "MULT001",
        IndicadorBienoServicio:  "2",
        Descripcion:             descMulta.slice(0, 250),
        Cantidad:                "1",
        UnidadMedida:            "NIU",
        PrecioUnitario:          baseExenta.toFixed(2),
        PrecioUnitarioDescuento: null,
        MontoBonificacion:       null,
        DescripcionBonificacion: null,
        DescuentoMonto:          "0.00",
        RecargoMonto:            "0",
        PrecioItem:              baseExenta.toFixed(2),
        PrecioAntesDescuento:    baseExenta.toFixed(2),
        CodigoImpuesto:          "E",
        TasaIVA:                 "0",
        ValorIVA:                "0.00",
        ValorTotalItem:          baseExenta.toFixed(2),
        InfoAdicionalItem:       [],
        ListaItemOTI:            null,
      });
    }

    // Detección de Nota de Crédito (Saldo a Favor) aplicada en el pago
    const saldoFavorUsado = (() => {
      let sf = parseFloat(String(
        detPago.saldo_usado ?? 
        detPago.descuentoSaldoFavor ?? 
        detPago.descuento_saldo_favor ?? 
        detPago.saldo_favor_usado ?? 
        detPago.nota_credito_usada ?? 
        detPago.monto_saldo_favor ?? 
        0
      )) || 0;
      if (sf === 0 && (String(pagoRow?.tipo || detPago.tipo || '').toLowerCase().includes('saldo a favor') || String(pagoRow?.tipo || detPago.tipo || '').toLowerCase().includes('nota de credito'))) {
        return parseFloat(String(pagoRow?.monto || 0)) || 0;
      }
      const esItemSF = (it: any) => {
        const t = `${it?.descripcion || ''} ${it?.metodo || ''} ${it?.tipo || ''} ${it?.referencia || ''}`
          .toLowerCase()
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '');
        return t.includes('saldo a favor') || t.includes('saldo favor') || t.includes('nota de credito') || t.includes('nc-saldo-favor');
      };
      if (sf === 0 && Array.isArray(detPago.pagos_agregados)) {
        sf = detPago.pagos_agregados
          .filter(esItemSF)
          .reduce((sum: number, pa: any) => sum + (parseFloat(String(pa.monto || 0)) || 0), 0);
      }
      if (sf === 0 && Array.isArray(detPago.formasPago)) {
        sf = detPago.formasPago
          .filter(esItemSF)
          .reduce((sum: number, fp: any) => sum + (parseFloat(String(fp.monto || 0)) || 0), 0);
      }
      if (sf === 0 && montoFacturaGuardado > 0 && abonoPrevioDescontado === 0 && detPago.saldo_usado === undefined) {
        const mFactura = montoFacturaGuardado;
        const mPago = totalEfectivoPagado;
        const mRet = montoRetencionGuardada;
        const sFavorGen = saldoFavorGenerado;
        const dif = Math.round((mFactura - mPago - mRet + (sFavorGen > 0 ? sFavorGen : 0)) * 100) / 100;
        if (dif > 0.05) {
          sf = dif;
        }
      }
      return Math.round(sf * 100) / 100;
    })();

    const sfReal = (conRetencion && Math.abs(saldoFavorGenerado - montoRetencionGuardada) < 0.05) ? 0 : saldoFavorGenerado;
    const brutoRealPagado = r2(totalEfectivoPagado + montoRetencionGuardada + saldoFavorUsado - sfReal);
    let montoCobrado = brutoRealPagado;
    if (montoFacturaGuardado > 0) {
      montoCobrado = (!esMixto && excluidosResidenciales === 0 && brutoRealPagado > 0 && Math.abs(brutoRealPagado - montoFacturaGuardado) > 0 && Math.abs(brutoRealPagado - montoFacturaGuardado) <= 0.10)
        ? brutoRealPagado
        : montoFacturaGuardado;
    } else if (rcTotalBruto > 0) {
      // Si el recibo de caja difiere entre 0,01 y 0,10 Bs respecto al monto bruto realmente cobrado en Caja/Banco
      // (por redondeo individual de líneas mensuales), priorizar brutoRealPagado para evitar descuadres de céntimos en SENIAT.
      montoCobrado = (!esMixto && excluidosResidenciales === 0 && brutoRealPagado > 0 && Math.abs(brutoRealPagado - rcTotalBruto) > 0 && Math.abs(brutoRealPagado - rcTotalBruto) <= 0.10)
        ? brutoRealPagado
        : rcTotalBruto;
    } else if (conRetencion) {
      const montoNeto = parseFloat(String(detPago.monto_neto_factura || 0));
      if (montoNeto > 0 && montoRetencionGuardada > 0) {
        montoCobrado = r2(montoNeto + montoRetencionGuardada);
      } else {
        const totalSel = parseFloat(String(detPago.total_seleccionado || 0));
        const deudaSis = parseFloat(String(detPago.deuda_total_sistema || 0));
        if (totalSel > 0) {
          montoCobrado = totalSel;
        } else if (deudaSis > 0) {
          montoCobrado = deudaSis;
        } else if (montoRetencionGuardada > 0) {
          montoCobrado = r2(Math.max(0, totalEfectivoPagado - sfReal) + montoRetencionGuardada + saldoFavorUsado);
        }
      }
    } else if (detPago.total_seleccionado && parseFloat(detPago.total_seleccionado) > 0) {
      montoCobrado = parseFloat(detPago.total_seleccionado);
    }

    const totalCalculado = totalGravado + totalExento + totalIVA;

    // Si los items calculados ya totalizan el servicio real (totalCalculado > 0)
    // y lo pagado/cobrado es igual o mayor (pagaron completo o por encima),
    // el objetivo de la factura electrónica es estrictamente el total del servicio (totalCalculado).
    // Excepción: cuando la diferencia entre montoCobrado y totalCalculado es de 1 a 5 céntimos (<= 0.05 Bs, por redondeo de tasa BCV),
    // igualar al montoCobrado para que el Total Documento coincida al céntimo con el Monto Conciliado.
    const objetivo = totalManualNum > 0
      ? totalManualNum
      : (conRetencion && montoRetencionGuardada > 0 && montoCobrado > totalCalculado + 1 && Math.abs(totalCalculado + montoRetencionGuardada - montoCobrado) < 5
          ? montoCobrado
          : (totalCalculado > 0 && Math.abs(montoCobrado - totalCalculado) <= 0.05
              ? montoCobrado
              : (totalCalculado > 0 && montoCobrado > totalCalculado + 0.05 ? totalCalculado : montoCobrado)));

    // Caja de Condominios: los renglones ya son exactos (si hubo residenciales, lo cobrado incluye esa parte)
    const aplicarCuadre = totalManualNum > 0 || (lineasCondo ? excluidosResidenciales === 0 : (!esMixto && excluidosResidenciales === 0));
    if (aplicarCuadre && objetivo > 0 && totalCalculado > 0 && Math.abs(totalCalculado - objetivo) >= 0.01) {
      if (Math.abs(totalCalculado - objetivo) <= 0.05) {
        // Diferencia de 1 a 5 céntimos por redondeo Base × 16%: ajustar directamente en el último ítem sin distorsionar por factor
        const dif = r2(objetivo - (totalGravado + totalExento + totalIVA));
        if (Math.abs(dif) >= 0.01) {
          const it: any = (detallesItems as any[])[detallesItems.length - 1];
          if (it && it.CodigoImpuesto === 'G') {
            const oldBase = parseFloat(it.PrecioUnitario);
            const oldIVA = parseFloat(it.ValorIVA);
            const targetItemTot = r2(oldBase + oldIVA + dif);
            const base = r2(targetItemTot / 1.16);
            const iva = r2(targetItemTot - base);
            it.PrecioUnitario = base.toFixed(2);
            it.PrecioItem = base.toFixed(2);
            it.PrecioAntesDescuento = base.toFixed(2);
            it.ValorIVA = iva.toFixed(2);
            it.ValorTotalItem = targetItemTot.toFixed(2);
            totalGravado = r2(totalGravado - oldBase + base);
            totalIVA = r2(totalIVA - oldIVA + iva);
          } else if (it) {
            const base = r2(parseFloat(it.PrecioUnitario) + dif);
            it.PrecioUnitario = base.toFixed(2);
            it.PrecioItem = base.toFixed(2);
            it.PrecioAntesDescuento = base.toFixed(2);
            it.ValorTotalItem = base.toFixed(2);
            totalExento = r2(totalExento + dif);
          }
        }
      } else {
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
            const targetItemTot = r2(oldBase + oldIVA + dif);
            const base = r2(targetItemTot / 1.16);
            const iva = r2(targetItemTot - base);
            it.PrecioUnitario = base.toFixed(2); it.PrecioItem = base.toFixed(2); it.PrecioAntesDescuento = base.toFixed(2);
            it.ValorIVA = iva.toFixed(2);
            it.ValorTotalItem = targetItemTot.toFixed(2);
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
    }

    const resolverPorcRetencion = (detObj: any, ivaTotal = totalIVA): 75 | 100 => {
      if (Number(detObj?.porcentaje_retencion_iva) === 100 || Number(detObj?.porcentaje_retencion) === 100 || Number(detObj?.factura_digital?.retencion?.porcentaje_retencion) === 100) {
        return 100;
      }
      const mRetG = parseFloat(String(detObj?.monto_retencion_iva || detObj?.retencion_iva || detObj?.recibo_caja?.[0]?.retencion || 0)) || 0;
      const mIvaG = ivaTotal > 0 ? ivaTotal : (parseFloat(String(detObj?.iva_monto || detObj?.recibo_caja?.[0]?.iva || 0)) || 0);
      if (mRetG > 0 && mIvaG > 0 && Math.abs(mRetG - mIvaG) <= 1.0) {
        return 100;
      }
      return 75;
    };

    // Cuadre exacto SENIAT/TFHKA para condominios comerciales con retención de IVA (75% o 100%) sin saldo a favor:
    // garantiza que Base * 16% = IVA, Ret = IVA * porcRet, y (Base + IVA + Exento - Ret) === totalEfectivoPagado
    if (conRetencion && sfReal === 0 && saldoFavorUsado === 0 && totalEfectivoPagado > 0 && detallesItems.length === 1 && detallesItems[0].CodigoImpuesto === 'G' && totalExento === 0) {
      const porcRetCuadre = resolverPorcRetencion(detPago, totalIVA);
      const factorNeto = 1 + 0.16 * (1 - porcRetCuadre / 100);
      const netoActual = r2(totalGravado + totalIVA - r2(totalIVA * (porcRetCuadre / 100)));
      if (Math.abs(netoActual - totalEfectivoPagado) > 0 && Math.abs(netoActual - totalEfectivoPagado) <= 1000) {
        const baseIdealCents = Math.round((totalEfectivoPagado / factorNeto) * 100);
        for (let delta = 0; delta <= 50; delta++) {
          for (const sign of delta === 0 ? [1] : [-1, 1]) {
            const bTry = (baseIdealCents + sign * delta) / 100;
            const iTry = r2(bTry * 0.16);
            const rTry = r2(iTry * (porcRetCuadre / 100));
            const totTry = r2(bTry + iTry);
            if (r2(totTry - rTry) === totalEfectivoPagado) {
              const it0: any = detallesItems[0];
              it0.PrecioUnitario = bTry.toFixed(2);
              it0.PrecioItem = bTry.toFixed(2);
              it0.PrecioAntesDescuento = bTry.toFixed(2);
              it0.ValorIVA = iTry.toFixed(2);
              it0.ValorTotalItem = totTry.toFixed(2);
              totalGravado = bTry;
              totalIVA = iTry;
              delta = 999;
              break;
            }
          }
        }
      }
    }

    // Detección precisa del inmueble facturado para contribuyentes con múltiples sedes/inmuebles (ej. Banco Activo)
    const condoRecibo = (recibos || []).find((r: string) => /^CONDO-/i.test(String(r)));
    const esCondominioPago = Boolean(
      pagoRow?.modulo === 'condominios' ||
      detPago?.modulo === 'condominios' ||
      detPago?.isCondominio ||
      detPago?.es_condominio ||
      condoDet ||
      lineasCondo
    );
    const condoModalidad = String(condoDet?.modalidad || detPago?.condominio?.modalidad || '').toUpperCase();
    const condoModoCaja = String(detPago?.condominio_modo || detPago?.modalidad_cobro || detPago?.condominio?.modalidad_cobro || '').toLowerCase();
    const tieneSoloMultasEmit = Boolean(detPago?.soloMultas || detPago?.solo_multas || detPago?.condominio?.solo_multas || condoDet?.solo_multas);
    const esModoContribuyente = tieneSoloMultasEmit || ['local', 'individual', 'multas_separadas'].includes(condoModoCaja) || ((detPago?.modo === 'CONTRIBUYENTE' || dm?.modo === 'CONTRIBUYENTE') && !['total', 'abono', 'completo', 'abono_locales'].includes(condoModoCaja));
    const esModoCondominio = !esModoContribuyente && (['total', 'abono', 'completo', 'abono_locales'].includes(condoModoCaja) || detPago?.modo === 'CONDOMINIO' || dm?.modo === 'CONDOMINIO');
    const esPagoPorLocal = Boolean(
      esCondominioPago && (
        esModoContribuyente ||
        (!esModoCondominio && (
          condoModalidad === 'INDIVIDUAL' ||
          Boolean(detPago?.condominio_hijos_pagados?.length)
        ))
      )
    );
    const esCondoGlobal = Boolean(
      esCondominioPago && (
        esModoCondominio ||
        (!esPagoPorLocal && (condoModalidad === 'CENTRALIZADO' || !esModoContribuyente))
      )
    );
    const condoCode = condoRecibo ? condoRecibo.split('-')[1] : (condoDet?.codigo || null);
    const codRc = detPago.recibo_caja?.[0]?.codContribuyente || detPago.recibo_caja?.[0]?.inmueble || null;
    const codHist = histRecibos.length > 0 ? histRecibos[0].split('-').slice(2, -1).join('-') : '';

    const lineaCom = lineasCondo?.find((l: any) => !l.residencial) || lineasCondo?.[0];
    const codInmEspecifico = esCondoGlobal
      ? ((condoDet?.codigo) || (condoCode) || (detPago.cod_inmueble && !String(detPago.cod_inmueble).startsWith('CONDO-') ? detPago.cod_inmueble : null) || (detPago.codigo_inmueble && !String(detPago.codigo_inmueble).startsWith('CONDO-') ? detPago.codigo_inmueble : null) || detPago.inmueble || (recibos || []).map(extraerCodigoInmueble).find(Boolean) || codHist)
      : (
          lineaCom?.inmueble ||
          lineasCondo?.[0]?.inmueble ||
          detPago?.condominio?.lineas?.[0]?.inmueble ||
          detPago?.condominio_hijos_pagados?.[0]?.inmueble ||
          (detPago.cod_inmueble && !String(detPago.cod_inmueble).startsWith('CONDO-') ? detPago.cod_inmueble : null) ||
          (detPago.codigo_inmueble && !String(detPago.codigo_inmueble).startsWith('CONDO-') ? detPago.codigo_inmueble : null) ||
          detPago.inmueble ||
          (codRc && /^[A-Z]{3,4}\d{4,8}$/i.test(codRc) ? codRc : null) ||
          codHist ||
          (condoCode && /^[A-Z]{3,4}\d{4,8}$/i.test(condoCode) ? condoCode : null) ||
          (recibos || []).map(extraerCodigoInmueble).find(Boolean)
        );

    // 1° Prioridad: Inmueble con coincidencia EXACTA de código
    let matchedPropEspecifico = codInmEspecifico
      ? ((activeProps || []).find((p: any) => p.inmueble === codInmEspecifico) || (userProps || []).find((p: any) => p.inmueble === codInmEspecifico))
      : null;

    // 2° Prioridad: Si no coincidió por código pero hay condoCode (y NO es factura global al condominio), buscar dentro de ese condominio padre
    if (!matchedPropEspecifico && condoCode && !esCondoGlobal) {
      matchedPropEspecifico = (activeProps || []).find((p: any) => p.condominio_padre_id === condoCode || p.padre_id === condoCode) ||
        (userProps || []).find((p: any) => p.condominio_padre_id === condoCode || p.padre_id === condoCode);
    }

    if (!matchedPropEspecifico && codInmEspecifico) {
      const { data: dbInm } = await supabase
        .from('inmuebles')
        .select('inmueble, tipo, actividad_principal, direccion, correo_electronico, contribuyente, clasificacion, estado, mmv_mes, agente_retencion, identidad, padre_id')
        .eq('inmueble', codInmEspecifico)
        .limit(1)
        .maybeSingle();
      if (dbInm) matchedPropEspecifico = dbInm;
    }

    // Consulta de información de servicios especiales si el pago contiene SRV-
    let srvDet: any = null;
    const srvRefs = Array.isArray(detPago?.servicios) ? detPago.servicios : [];
    if (srvRefs.length > 0 || String(pagoRow?.referencia || '').startsWith('SRV-')) {
      const srvRef = srvRefs[0] || pagoRow?.referencia;
      if (srvRef) {
        const { data: srvData } = await supabase
          .from('servicios_especiales')
          .select('direccion_evento, descripcion')
          .eq('referencia', String(srvRef).trim())
          .limit(1)
          .maybeSingle();
        srvDet = srvData;
      }
    }

    // Campos de la plantilla TFHKA (Guía de Mapeo §7): Campo/Valor en PascalCase
    // Si el inmueble facturado tiene padre_id (ej. actividad hija de ASOCIACION CARABOBEÑA DE TIRO URB030879
    // o de T.M.C.A URB034385), se resuelve a su padre_id; si es un local independiente (padre_id: null),
    // conserva su propio código sin ser reemplazado por otro inmueble N/A del mismo RIF.
    const resolverCodigoPrincipal = (cod: string | null | undefined): string => {
      const c = String(cod || '').trim().toUpperCase();
      if (!c) return '';
      const prop = (userProps || []).find((p: any) => String(p.inmueble || '').trim().toUpperCase() === c)
        || (matchedPropEspecifico && String(matchedPropEspecifico.inmueble || '').trim().toUpperCase() === c ? matchedPropEspecifico : null);
      if (prop?.padre_id) {
        return String(prop.padre_id).trim().toUpperCase();
      }
      return c;
    };

    const comRef: any = matchedPropEspecifico || activeProps.find((p: any) => !isResidencialInm(p)) || propRef;
    const codsComercialesPago = Array.from(new Set(
      (recibos || [])
        .map((r: string) => extraerCodigoInmueble(r))
        .filter((c): c is string => Boolean(c) && !codigosResidenciales.includes(String(c).toUpperCase()))
        .map((c: string) => resolverCodigoPrincipal(c))
        .filter(Boolean)
    ));
    const singleCodigoPrincipal = resolverCodigoPrincipal(
      (matchedPropEspecifico?.inmueble) || (lineaCom?.inmueble) || (condoDet?.codigo) || (condoCode) || codHist || comRef?.inmueble || ''
    );
    const codigoContribuyente = esCondoGlobal
      ? ((condoDet?.codigo) || (condoCode) || singleCodigoPrincipal || '')
      : (codsComercialesPago.length > 1
          ? codsComercialesPago.join(', ')
          : (codsComercialesPago[0] || singleCodigoPrincipal));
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
    const tipoPago = String(formaPagoOverride || pagoRow?.tipo || fp0.descripcion || 'Transferencia').trim();
    const bancoRaw = String(bancoOverride || pagoRow?.banco || fp0.banco || '').trim();
    const bancoPago = bancoRaw.toLowerCase() === tipoPago.toLowerCase() ? '' : bancoRaw;
    const refPago = (detPago?.es_subfactura_dividida && detPago?.referencia_factura_nota)
      ? String(detPago.referencia_factura_nota).trim()
      : String(referencia || pagoRow?.referencia || fp0.referencia || '').trim();
    const fTxP = String(detPago.fecha_transaccion || '').slice(0, 10);
    const fBancoP = String(detPago.fecha_banco || '').slice(0, 10);
    const fIngP = String(detPago.fecha_ingreso_caja || pagoRow?.created_at || '').slice(0, 10);
    const fTxPref = (fBancoP && fTxP && fBancoP < fTxP && fTxP === fIngP) ? fBancoP : (detPago.fecha_transaccion || detPago.fecha_banco);
    const fechaTxResuelta = detPago.fecha_pago_override || fTxPref || fp0.fecha || pagoRow?.created_at || fechaActual.toISOString();
    const fechaPago = fechaPagoOverride 
      ? `${fechaPagoOverride}T12:00:00-04:00`
      : (/^\d{4}-\d{2}-\d{2}$/.test(String(fechaTxResuelta).trim()) ? `${String(fechaTxResuelta).trim()}T12:00:00-04:00` : fechaTxResuelta);

    let docIdentParaEmision = (identidad && String(identidad).trim()) ? String(identidad).trim().toUpperCase() : finalIdentidad;
    if (!identidad || !String(identidad).trim()) {
      if (esPagoPorLocal) {
        const idLocal = (matchedPropEspecifico as any)?.identidad || detPago?.recibo_caja?.[0]?.rifCi || (finalIdentidad && finalIdentidad !== condoDet?.identidad ? finalIdentidad : null);
        if (idLocal && idLocal !== condoDet?.identidad) {
          docIdentParaEmision = idLocal;
        }
      } else if (esCondoGlobal) {
        const idCondo = condoDet?.identidad || detPago?.condominio?.identidad;
        if (idCondo) {
          docIdentParaEmision = idCondo;
        }
      }
    }
    const docIdentificacion = docIdentParaEmision.replace(/[^A-Z0-9-]/gi, '');
    const primeraLetra = docIdentificacion.charAt(0).toUpperCase();

    let tipoId: string;
    let numId: string;

    if (/^[VJGEP]$/.test(primeraLetra)) {
      // Identidad con prefijo explícito: V-12345678, J-12345678, etc.
      tipoId = primeraLetra;
      numId  = docIdentificacion.substring(1).replace(/^-/, '');
    } else {
      // Identidad sin prefijo (solo números) — detectar por nombre del contribuyente y tipo
      const nombreContrib = (contribuyente || '').toUpperCase();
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

    const esNombreCondominio = (str: any) => {
      if (!str) return false;
      const s = String(str).toUpperCase().trim();
      if (condoDet?.nombre && s === String(condoDet.nombre).toUpperCase().trim()) return true;
      if (detPago?.condominio?.nombre && s === String(detPago.condominio.nombre).toUpperCase().trim()) return true;
      if (/\bCONDOMINIO\b/i.test(s)) return true;
      return false;
    };

    // Consultar datos maestros del contribuyente en tabla oficial (con idVariants actualizadas)
    const idVariantsEmision = [docIdentParaEmision, docIdentificacion, numId, `V-${numId}`, `J-${numId}`, `E-${numId}`];
    const { data: contDb } = await supabase
      .from('contribuyentes')
      .select('nombre, direccion, email, telefono')
      .in('identidad', idVariantsEmision)
      .limit(1);
    const contribData = contDb?.[0];

    const codsPago = (Array.isArray(recibos) ? recibos : []).map(r => extraerCodigoInmueble(r)).filter(Boolean) as string[];
    if (codInmEspecifico) codsPago.push(String(codInmEspecifico).trim().toUpperCase());
    if (detPago?.codigo_inmueble) codsPago.push(String(detPago.codigo_inmueble).trim().toUpperCase());
    if (detPago?.cod_inmueble) codsPago.push(String(detPago.cod_inmueble).trim().toUpperCase());
    const normIdentComp = (s: any) => String(s || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
    const propDelPago = (userProps || []).find((p: any) =>
      codsPago.includes(String(p.inmueble || '').toUpperCase()) &&
      !esPlaceholderNombre(p.contribuyente) &&
      (!p.identidad || normIdentComp(p.identidad) === normIdentComp(docIdentParaEmision))
    );
    const rcRazon = detPago?.recibo_caja?.[0]?.razonSocial && !esPlaceholderNombre(detPago.recibo_caja[0].razonSocial) ? String(detPago.recibo_caja[0].razonSocial).trim() : null;

    let razonSocialFinal = '';

    if (contribuyente && String(contribuyente).trim()) {
      // Prioridad máxima: lo que el operador digitó o confirmó en el modal de emisión
      razonSocialFinal = String(contribuyente).trim();
    } else if (esPagoPorLocal) {
      // 1. Pago por local individual: la factura va SIEMPRE a nombre del local / propietario individual
      const candLocal = [
        matchedPropEspecifico?.contribuyente,
        rcRazon,
        contribData?.nombre,
        propDelPago?.contribuyente,
        contribuyente && !esNombreCondominio(contribuyente) ? contribuyente : null,
        detPago?.contribuyente && !esNombreCondominio(detPago.contribuyente) ? detPago.contribuyente : null,
        detPago?.contribuyente_nombre && !esNombreCondominio(detPago.contribuyente_nombre) ? detPago.contribuyente_nombre : null,
        propRef?.contribuyente && !esNombreCondominio(propRef.contribuyente) ? propRef.contribuyente : null
      ].find(cand => cand && !esPlaceholderNombre(cand) && !esNombreCondominio(cand));

      razonSocialFinal = candLocal ? String(candLocal).trim() : '';
      if (!razonSocialFinal || esPlaceholderNombre(razonSocialFinal)) {
        if (matchedPropEspecifico?.contribuyente && !esPlaceholderNombre(matchedPropEspecifico.contribuyente)) {
          razonSocialFinal = matchedPropEspecifico.contribuyente;
        } else if (rcRazon && !esPlaceholderNombre(rcRazon)) {
          razonSocialFinal = rcRazon;
        } else if (contribData?.nombre && !esPlaceholderNombre(contribData.nombre)) {
          razonSocialFinal = contribData.nombre;
        }
      }
    } else {
      // 2. Pago centralizado del condominio o contribuyente general
      razonSocialFinal = String(
        (esCondoGlobal ? (condoDet?.nombre || detPago?.condominio?.nombre) : null) ||
        (!esCondoGlobal ? propDelPago?.contribuyente : null) ||
        rcRazon ||
        contribuyente ||
        detPago?.contribuyente ||
        detPago?.contribuyente_nombre ||
        (esCondoGlobal ? null : propDelPago?.contribuyente) ||
        ''
      ).trim();
    }

    if (esPlaceholderNombre(razonSocialFinal) || (esPagoPorLocal && esNombreCondominio(razonSocialFinal))) {
      if (esCondoGlobal) {
        if (condoDet?.nombre && !esPlaceholderNombre(condoDet.nombre)) {
          razonSocialFinal = condoDet.nombre;
        } else if (detPago?.condominio?.nombre && !esPlaceholderNombre(detPago.condominio.nombre)) {
          razonSocialFinal = detPago.condominio.nombre;
        } else if (contribData?.nombre && !esPlaceholderNombre(contribData.nombre)) {
          razonSocialFinal = contribData.nombre;
        }
      } else if (matchedPropEspecifico?.contribuyente && !esPlaceholderNombre(matchedPropEspecifico.contribuyente)) {
        razonSocialFinal = matchedPropEspecifico.contribuyente;
      } else if (rcRazon && !esPlaceholderNombre(rcRazon)) {
        razonSocialFinal = rcRazon;
      } else if (contribData?.nombre && !esPlaceholderNombre(contribData.nombre) && (!esPagoPorLocal || !esNombreCondominio(contribData.nombre))) {
        razonSocialFinal = contribData.nombre;
      } else if (!esPagoPorLocal) {
        const candProp = (userProps || []).find((p: any) => !esPlaceholderNombre(p.contribuyente));
        if (candProp?.contribuyente) {
          razonSocialFinal = candProp.contribuyente;
        } else {
          let condoDb: any[] | null = null;
          if (codInmEspecifico) {
            const { data: byCod } = await supabase
              .from('condominios')
              .select('nombre')
              .eq('codigo', String(codInmEspecifico).trim().toUpperCase())
              .limit(1);
            if (byCod && byCod.length > 0) condoDb = byCod;
          }
          if (!condoDb || condoDb.length === 0) {
            const { data: byId } = await supabase
              .from('condominios')
              .select('nombre')
              .in('identidad', idVariants)
              .limit(1);
            condoDb = byId;
          }
          if (condoDb?.[0]?.nombre && !esPlaceholderNombre(condoDb[0].nombre)) {
            razonSocialFinal = condoDb[0].nombre;
          } else if (propRef?.contribuyente && !esPlaceholderNombre(propRef.contribuyente)) {
            razonSocialFinal = propRef.contribuyente;
          } else if (detPago?.contribuyente && !esPlaceholderNombre(detPago.contribuyente)) {
            razonSocialFinal = detPago.contribuyente;
          } else if (detPago?.contribuyente_nombre && !esPlaceholderNombre(detPago.contribuyente_nombre)) {
            razonSocialFinal = detPago.contribuyente_nombre;
          } else {
            razonSocialFinal = contribuyente || `Contribuyente ${numId}`;
          }
        }
      }
    }

    if (!razonSocialFinal || !razonSocialFinal.trim()) {
      razonSocialFinal = String(
        (esCondoGlobal ? (condoDet?.nombre || detPago?.condominio?.nombre) : null) ||
        matchedPropEspecifico?.contribuyente ||
        rcRazon ||
        detPago?.contribuyente || 
        detPago?.contribuyente_nombre || 
        propRef?.contribuyente || 
        contribuyente || 
        (esCondoGlobal ? 'Condominio' : `Contribuyente ${numId}`)
      ).trim();
    }

    const fechaEmisionFinal = fechaEmisionOverride || detPago?.fecha_emision_override || (fecha ? String(fecha).slice(0, 10) : '') || fechaActual.toISOString();
    let fechaEmisionYMD = /^\d{4}-\d{2}-\d{2}$/.test(String(fechaEmisionFinal).trim())
      ? String(fechaEmisionFinal).trim()
      : new Date(fechaEmisionFinal).toLocaleDateString('en-CA', { timeZone: 'America/Caracas' });
    // Regla TFHKA [1003] (máximo 40 días hacia atrás):
    // Se respeta la Fecha de Emisión indicada en la factura (independiente de la Fecha de Asignación de hoy),
    // para que toda factura con Fecha de Emisión de un mes (ej. noviembre) contabilice en ese mes.
    const hoyYMDCaracas = fechaActual.toLocaleDateString('en-CA', { timeZone: 'America/Caracas' });
    const diffDiasEmision = (new Date(`${hoyYMDCaracas}T12:00:00Z`).getTime() - new Date(`${fechaEmisionYMD}T12:00:00Z`).getTime()) / (1000 * 60 * 60 * 24);
    if (diffDiasEmision > 40) {
      fechaEmisionYMD = hoyYMDCaracas;
    }
    const fechaEmisionISO = `${fechaEmisionYMD}T12:00:00-04:00`;
    const fechaEmisionDDMMYYYY = formatearFecha(fechaEmisionYMD);

    const jsonTFHKA = {
      documentoElectronico: {
        Encabezado: {
          IdentificacionDocumento: {
            TipoDocumento:                "01",
            NumeroDocumento:              String(Math.floor(Date.now() / 1000)).slice(-10),
            TipoProveedor:                null,
            TipoTransaccion:              null,
            NumeroPlanillaImportacion:    null,
            NumeroExpedienteImportacion:  null,
            SerieFacturaAfectada:         null,
            NumeroFacturaAfectada:        null,
            FechaFacturaAfectada:         null,
            MontoFacturaAfectada:         null,
            ComentarioFacturaAfectada:    null,
            RegimenEspTributacion:        null,
            FechaEmision:                 fechaEmisionDDMMYYYY,
            FechaVencimiento:             fechaEmisionDDMMYYYY,
            HoraEmision:                  horaStr,
            Moneda:                       "BSD",
            Anulado:                      false,
            TipoDePago:                   "Inmediato",
            // El rango asignado por TFHKA es serie "NO APLICA" → se envía vacía
            Serie:                        "",
            Sucursal:                     "",
            TipoDeVenta:                  "Interna",
          },
          Vendedor: null,
          Comprador: {
            RazonSocial:          razonSocialFinal,
            TipoIdentificacion:   tipoId || "J",
            NumeroIdentificacion: numId,
            Direccion:            (() => {
              const uNum = esCondoGlobal ? null : (lineaCom?.numero ||
                lineaCom?.unidadNumero || 
                lineasCondo?.[0]?.numero ||
                lineasCondo?.[0]?.unidadNumero || 
                detPago?.condominio?.lineas?.[0]?.numero ||
                detPago?.condominio?.lineas?.[0]?.unidadNumero ||
                (matchedPropEspecifico as any)?.numero_local ||
                null);
              const nombreCondo = condoDet?.nombre || detPago?.condominio?.nombre || null;
              const parentDir = condoDet?.direccion || detPago?.condominio?.direccion || null;

              if (direccionOverride && String(direccionOverride).trim().length > 3) {
                const rawOverride = String(direccionOverride).trim();
                // Si es factura global al Condominio y el modal traía pre-cargada por error la dirección de un local hijo (ej. "W-43 MEZZANINA..."),
                // usar la dirección fiscal oficial del condominio (parentDir).
                const empiezaConLocalHijo = esCondoGlobal && parentDir && Array.isArray(lineasCondo) && lineasCondo.some((l: any) => {
                  const numL = String(l?.numero || l?.unidadNumero || '').trim().toUpperCase();
                  return numL && numL.length >= 2 && rawOverride.toUpperCase().startsWith(numL + ' ');
                });
                const baseOverride = empiezaConLocalHijo ? String(parentDir).trim() : rawOverride;
                return sanitizarDireccionFiscal(baseOverride, {
                  unidadNumero: uNum,
                  nombreCondo,
                  parentDir
                }) || 'NAGUANAGUA, EDO. CARABOBO';
              }
              
              const isValidDir = (d: any) => d && typeof d === 'string' && d.trim().length > 3 && d.trim() !== '0 0' && d.trim() !== '0' && d.trim().toUpperCase() !== 'N/A';
              const dirFiscal = contribData?.direccion;
              const dirEspecifica = matchedPropEspecifico?.direccion;
              const dirRecibo = detPago?.recibo_caja?.[0]?.domicilioFiscal;
              const dirSrv = srvDet?.direccion_evento;
              
              // Prioridad legal SENIAT y operativa municipal:
              // Si el cobro está asociado a un inmueble o local específico (matchedPropEspecifico o esPagoPorLocal) y tiene dirección válida,
              // se prioriza dirEspecifica para que la factura refleje exactamente el local/inmueble pagado
              // y no la dirección general de otro establecimiento del mismo contribuyente (ej. Local 01 vs Local 1A).
              const dirAnyProp = activeProps.find((p: any) => isValidDir(p.direccion))?.direccion || userProps.find((p: any) => isValidDir(p.direccion))?.direccion;
              const tieneInmuebleEspecifico = Boolean(matchedPropEspecifico || esPagoPorLocal || codInmEspecifico);
              const cand = esCondoGlobal
                ? (isValidDir(parentDir) ? parentDir : (isValidDir(dirFiscal) ? dirFiscal : (isValidDir(dirEspecifica) ? dirEspecifica : dirAnyProp)))
                : (tieneInmuebleEspecifico && isValidDir(dirEspecifica)
                  ? dirEspecifica
                  : (isValidDir(dirRecibo)
                    ? dirRecibo
                    : (isValidDir(dirEspecifica)
                      ? dirEspecifica
                      : (isValidDir(dirFiscal)
                        ? dirFiscal
                        : (isValidDir(dirSrv)
                          ? dirSrv
                          : (isValidDir(propRef?.direccion)
                            ? propRef?.direccion
                            : (isValidDir(dirAnyProp) ? dirAnyProp : parentDir)))))));
              
              return sanitizarDireccionFiscal(cand, {
                unidadNumero: uNum,
                nombreCondo,
                parentDir
              }) || 'NAGUANAGUA, EDO. CARABOBO';
            })(),
            Pais:                 "VE",
            Notificar:            null,
            Telefono:             [],
            Correo:               (() => {
              const fallback = TheFactoryHKA.getFallbackEmail();
              // Con retención: TFHKA notifica solo al archivo interno (la factura se envía al aprobar la planilla)
              if (conRetencion) return [TheFactoryHKA.getBackupEmail()];
              const cand = (
                correoDestino ||
                (esCondoGlobal
                  ? (condoDet?.correo || propRef?.correo_electronico || detPago?.condominio?.correo || contribData?.email || detPago?.correo)
                  : ((esPagoPorLocal ? matchedPropEspecifico?.correo_electronico : null) || propRef?.correo_electronico || contribData?.email || detPago?.correo)) ||
                ''
              ).trim();
              if (!cand) return [fallback];
              const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
              const list = cand
                .split(/[,;\s|/]+/)
                .map((s: string) => s.trim().toLowerCase())
                .filter((s: string) => s && emailRegex.test(s) && !isFictitiousEmail(s));
              return list.length > 0 ? [list[0]] : [fallback];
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
                ['06', 'Tarjeta de crédito', ['tarjeta de credito', 'tdc', 'credito', 'tmd', 'tvd', 'master', 'visa']],
                ['05', 'Tarjeta de débito',  ['tarjeta de debito', 'tdd', 'debito', 'punto de venta', 'pos']],
                ['03', 'Transferencia',      ['transferencia', 'zelle']],
                ['01', 'Depósito en cuenta', ['deposito']],
              ];
              const norm = tipoPago.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
              const hit = tabla.find(([, , keys]) => keys.some(k => norm.includes(k)));
              const codigo = hit ? hit[0] : '99';
              const casilla = (v: string, max: number) => v.replace(/\|/g, '/').trim().slice(0, max);
              const forma = casilla(hit ? hit[1] : tipoPago, 40);
              const fmtBsRef = (n: number) =>
                (Number(n) || 0).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
              // Si el monto real transferido/depositado supera el Total a Pagar de la factura (ej. generó Saldo a Favor),
              // TFHKA exige por regla [1016] que FormasPago.Monto coincida con TotalAPagar, por lo que dejamos constancia
              // del monto real del depósito bancario junto a la referencia para conciliación bancaria.
              const montoRealDeposito = r2(
                parseFloat(String(detPago.monto_conciliado || pagoRow?.monto || 0)) || 0
              );
              const esPagoUnicoConExcedente =
                (!Array.isArray(formasPago) || formasPago.length <= 1) &&
                (!Array.isArray(detPago.pagos_agregados) || detPago.pagos_agregados.length <= 1) &&
                montoRealDeposito > totalAPagar + 0.05;
              const refConDeposito = esPagoUnicoConExcedente && refPago && refPago !== 'N/A'
                ? `${refPago} (Dep: Bs. ${fmtBsRef(montoRealDeposito)})`
                : refPago;
              const ref = casilla(refConDeposito, 45);
              const banco = casilla(bancoPago, Math.max(0, 100 - 2 - forma.length - ref.length));

              const porcRet = resolverPorcRetencion(detPago, totalIVA);
              const retCalculada = r2(totalIVA * (porcRet / 100));
              const montoRetNum = conRetencion
                ? (retCalculada > 0 ? retCalculada : (parseFloat(String(detPago.monto_retencion_iva || detPago.retencion_iva || 0)) || 0))
                : 0;

              // Obtener lista de pagos múltiples (priorizando el array formasPago enviado desde el modal si tiene > 1 renglón)
              const fuenteMultiOriginal: any[] =
                Array.isArray(formasPago) && formasPago.length > 1
                  ? formasPago
                  : Array.isArray(detPago.formasPago) && detPago.formasPago.length > 1
                  ? detPago.formasPago
                  : Array.isArray(detPago.pagos_agregados) && detPago.pagos_agregados.length > 1
                  ? detPago.pagos_agregados
                  : [];

              const esItemSaldoFavor = (pa: any) => {
                const txt = `${pa?.descripcion || ''} ${pa?.metodo || ''} ${pa?.tipo || ''} ${pa?.referencia || ''}`
                  .toLowerCase()
                  .normalize('NFD')
                  .replace(/[\u0300-\u036f]/g, '');
                return (
                  txt.includes('saldo a favor') ||
                  txt.includes('saldo favor') ||
                  txt.includes('nota de credito') ||
                  txt.includes('nc-saldo-favor')
                );
              };

              const pagosBancarios = fuenteMultiOriginal.filter((pa: any) => !esItemSaldoFavor(pa));

              // Garantiza que la suma de FormasPago cuadre al céntimo con metaTotal y ningún Monto sea <= 0
              const cuadrarFormasPago = (lista: any[], metaTotal: number, cantBancarios: number) => {
                if (lista.length === 0 || metaTotal <= 0) return lista;
                const sumActual = r2(lista.reduce((acc, it) => acc + (parseFloat(it.Monto) || 0), 0));
                const diff = r2(metaTotal - sumActual);
                if (Math.abs(diff) < 0.01) return lista;

                // Intentar aplicar la diferencia a un único renglón (priorizando el último bancario) siempre que quede > 0
                const indicesCandidatos: number[] = [];
                for (let i = Math.min(cantBancarios, lista.length) - 1; i >= 0; i--) indicesCandidatos.push(i);
                for (let i = lista.length - 1; i >= 0; i--) {
                  if (!indicesCandidatos.includes(i)) indicesCandidatos.push(i);
                }
                for (const idx of indicesCandidatos) {
                  const actual = parseFloat(lista[idx]?.Monto) || 0;
                  if (r2(actual + diff) >= 0.01) {
                    // Si diff < -0.05 (hubo excedente que fue a Nota de Crédito), anotar el depósito real junto a la referencia
                    // para que el cajero vea el monto original del comprobante bancario (ej. 117.446,95) y el monto aplicado a esta factura
                    if (diff < -0.05 && typeof lista[idx].Descripcion === 'string') {
                      const parts = lista[idx].Descripcion.split('|');
                      const refOrig = (parts[2] || '').trim();
                      if (refOrig && !refOrig.includes('Dep:')) {
                        const depNota = `${refOrig} (Dep: Bs. ${fmtBsRef(actual)})`.slice(0, 45);
                        parts[2] = depNota;
                        lista[idx].Descripcion = parts.join('|');
                      }
                    }
                    lista[idx].Monto = r2(actual + diff).toFixed(2);
                    return lista;
                  }
                }

                // Si la diferencia negativa supera a cualquier renglón individual (sobrepago repartido en varios pagos),
                // prorratear proporcionalmente para que todos los renglones sean estrictamente > 0 y sumen metaTotal
                const factor = metaTotal / sumActual;
                let acum = 0;
                let maxIdx = 0;
                let maxVal = 0;
                for (let i = 0; i < lista.length; i++) {
                  const nuevo = Math.max(0.01, r2((parseFloat(lista[i].Monto) || 0) * factor));
                  lista[i].Monto = nuevo.toFixed(2);
                  acum = r2(acum + nuevo);
                  if (nuevo > maxVal) {
                    maxVal = nuevo;
                    maxIdx = i;
                  }
                }
                const rem = r2(metaTotal - acum);
                if (Math.abs(rem) >= 0.01 && r2(parseFloat(lista[maxIdx].Monto) + rem) >= 0.01) {
                  lista[maxIdx].Monto = r2(parseFloat(lista[maxIdx].Monto) + rem).toFixed(2);
                }
                return lista;
              };

              // Si hubo Saldo a Favor o Retención de IVA, desglosar claramente las formas de pago
              if (saldoFavorUsado > 0 || (conRetencion && montoRetNum > 0)) {
                const montoRetFinal = conRetencion && montoRetNum > 0 ? Math.min(totalAPagar, montoRetNum) : 0;
                const sumBancariosRaw = r2(
                  pagosBancarios.reduce((s, pa) => s + (parseFloat(String(pa?.monto || 0)) || 0), 0)
                );
                // Si hay múltiples pagos bancarios y también Saldo a Favor (y el total pagado superó la factura generando Nota de Crédito por excedente),
                // los pagos bancarios cubren su monto real y el Saldo a Favor cubre el remanente neto de la factura.
                const montoSF = pagosBancarios.length > 1 && sumBancariosRaw > 0
                  ? Math.min(saldoFavorUsado, Math.max(0, r2(totalAPagar - montoRetFinal - sumBancariosRaw)))
                  : Math.min(r2(totalAPagar - montoRetFinal), saldoFavorUsado);
                const montoNetoCaja = r2(totalAPagar - montoRetFinal - montoSF);

                const fps: any[] = [];

                if (pagosBancarios.length > 1 && montoNetoCaja > 0) {
                  let sumPa = 0;
                  for (const pa of pagosBancarios) {
                    const descPa = String(pa.descripcion || pa.metodo || pa.tipo || tipoPago).trim();
                    const nPa = descPa.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
                    const hPa = tabla.find(([, , keys]) => keys.some(k => nPa.includes(k)));
                    const cPa = hPa ? hPa[0] : codigo;
                    const fPa = casilla(hPa ? hPa[1] : descPa, 40);
                    const rPa = casilla(String(pa.referencia || ''), 25);
                    const bPa = casilla(String(pa.banco || bancoPago), Math.max(0, 100 - 2 - fPa.length - rPa.length));
                    const mPa = r2(parseFloat(String(pa.monto || 0)) || 0);
                    if (mPa > 0) {
                      sumPa = r2(sumPa + mPa);
                      fps.push({
                        Descripcion: [fPa, bPa, rPa].join('|'),
                        Fecha:       formatearFecha(pa.fecha || pa.fechaTransaccion || fechaPago),
                        Forma:       cPa,
                        Monto:       mPa.toFixed(2),
                        Moneda:      'BSD',
                        TipoCambio:  '0.0000',
                      });
                    }
                  }
                } else if (montoNetoCaja > 0) {
                  fps.push({
                    Descripcion: [forma, banco, ref].join('|'),
                    Fecha:       formatearFecha(fechaPago),
                    Forma:       codigo,
                    Monto:       montoNetoCaja.toFixed(2),
                    Moneda:      'BSD',
                    TipoCambio:  '0.0000',
                  });
                }
                const cantBancariosFps = fps.length;
                if (montoSF > 0) {
                  fps.push({
                    Descripcion: ['Compensación (Saldo a Favor)', '', 'NC-SALDO-FAVOR'].join('|'),
                    Fecha:       formatearFecha(fechaPago),
                    Forma:       '99',
                    Monto:       montoSF.toFixed(2),
                    Moneda:      'BSD',
                    TipoCambio:  '0.0000',
                  });
                }
                if (montoRetFinal > 0) {
                  fps.push({
                    Descripcion: [`Retención IVA ${porcRet}%`, '', ''].join('|'),
                    Fecha:       formatearFecha(fechaPago),
                    Forma:       '99',
                    Monto:       montoRetFinal.toFixed(2),
                    Moneda:      'BSD',
                    TipoCambio:  '0.0000',
                  });
                }

                return cuadrarFormasPago(fps, totalAPagar, cantBancariosFps);
              }

              // Múltiples formas de pago registradas o editadas en el modal (ej. Débito + Transferencia)
              if (pagosBancarios.length > 1) {
                let sumFp = 0;
                const fps = pagosBancarios
                  .map((fp: any) => {
                    const desc = String(fp.descripcion || fp.metodo || fp.tipo || 'Pago').trim();
                    const n = desc.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
                    const h = tabla.find(([, , keys]) => keys.some(k => n.includes(k)));
                    const c = h ? h[0] : (fp.forma || '99');
                    const f = casilla(h ? h[1] : desc, 40);
                    const r = casilla(String(fp.referencia || ''), 25);
                    const b = casilla(String(fp.banco || ''), Math.max(0, 100 - 2 - f.length - r.length));
                    const m = r2(parseFloat(String(fp.monto || 0)) || 0);
                    sumFp = r2(sumFp + m);
                    return {
                      Descripcion: [f, b, r].join('|'),
                      Fecha:       formatearFecha(fp.fecha || fp.fechaTransaccion || fechaPago),
                      Forma:       c,
                      Monto:       m.toFixed(2),
                      Moneda:      'BSD',
                      TipoCambio:  '0.0000',
                    };
                  })
                  .filter((it: any) => parseFloat(it.Monto) > 0);

                if (fps.length > 1 && sumFp > 0) {
                  return cuadrarFormasPago(fps, totalAPagar, fps.length);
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
              const porcRet = resolverPorcRetencion(detPago, totalIVA);
              const retCalculada = r2(totalIVA * (porcRet / 100));
              const montoRetNum = conRetencion
                ? (retCalculada > 0 ? retCalculada : (parseFloat(String(detPago.monto_retencion_iva || detPago.retencion_iva || 0)) || 0))
                : 0;
              const f2 = (n: number) => n.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
              const montoRetFinal = conRetencion && montoRetNum > 0 ? Math.min(totalAPagar, montoRetNum) : 0;
              const montoSF = Math.min(r2(totalAPagar - montoRetFinal), saldoFavorUsado);
              const montoNetoCaja = r2(totalAPagar - montoRetFinal - montoSF);
              const montoCompletoCaja = r2(montoNetoCaja + montoSF);

              // Monto registrado en la conciliación del pago (sumando multi-transferencias si aplica)
              const montoConciliado = totalEfectivoPagado > 0 ? totalEfectivoPagado : (parseFloat(String(detPago.monto_conciliado || pagoRow?.monto || 0)) || 0);
              const rawSfg = saldoFavorGenerado > 0
                ? saldoFavorGenerado
                : (parseFloat(String(detPago.saldo_a_favor_nuevo || detPago.monto_sobrante || detPago.saldo_favor || 0)) || 0);
              const saldoFavorGen = rawSfg > 0.05 ? rawSfg : 0;

              const fuenteObsMulti: any[] =
                Array.isArray(formasPago) && formasPago.length > 1
                  ? formasPago
                  : Array.isArray(detPago.formasPago) && detPago.formasPago.length > 1
                  ? detPago.formasPago
                  : Array.isArray(detPago.pagos_agregados) && detPago.pagos_agregados.length > 1
                  ? detPago.pagos_agregados
                  : [];

              const pagosObsBancarios = fuenteObsMulti.filter(
                (pa: any) =>
                  !String(pa?.descripcion || pa?.metodo || pa?.tipo || '').toLowerCase().includes('saldo a favor') &&
                  !String(pa?.descripcion || pa?.metodo || pa?.tipo || '').toLowerCase().includes('nota de credito')
              );

              const refsMulti = pagosObsBancarios.length > 1
                ? pagosObsBancarios
                    .map((pa: any) => {
                      const mTipo = String(pa.descripcion || pa.metodo || pa.tipo || tipoPago).trim();
                      const mBanco = String(pa.banco || '').trim();
                      const mRef = String(pa.referencia || '').trim();
                      return `${mTipo}${mBanco ? ' ' + mBanco : ''}${mRef ? ' Ref. ' + mRef : ''} (Bs. ${f2(parseFloat(String(pa.monto || 0)) || 0)})`;
                    })
                    .join(' + ')
                : '';

              const partes: string[] = [];
              if (montoConciliado > 0) {
                partes.push(
                  refsMulti
                    ? `Monto Conciliado: Bs. ${f2(montoConciliado)} (${refsMulti})`
                    : `Monto Conciliado: Bs. ${f2(montoConciliado)} (${tipoPago}${bancoPago ? ' ' + bancoPago : ''}${refPago ? ' Ref. ' + refPago : ''})`
                );
              } else if (montoNetoCaja > 0) {
                partes.push(
                  refsMulti
                    ? `Monto Pagado en Caja: Bs. ${f2(montoNetoCaja)} (${refsMulti})`
                    : `Monto Pagado en Caja: Bs. ${f2(montoNetoCaja)} (${tipoPago}${bancoPago ? ' ' + bancoPago : ''}${refPago ? ' Ref. ' + refPago : ''})`
                );
              }

              if (montoSF > 0) {
                partes.push(`Nota de Crédito Aplicada: Bs. ${f2(montoSF)}`);
              }
              if (saldoFavorGen > 0) {
                partes.push(`Nota de Crédito (Saldo a Favor Generado): Bs. ${f2(saldoFavorGen)}`);
              }
              if (montoRetFinal > 0) {
                partes.push(`Retención ${porcRet}% IVA: Bs. ${f2(montoRetFinal)}`);
              }
              partes.push(`Total Factura: Bs. ${f2(totalAPagar)}`);
              partes.push(`Pago ${String(pagoId).slice(0, 8).toUpperCase()}`);
              return partes.join(' | ').slice(0, 255);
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
      const porcRet = resolverPorcRetencion(detPago, totalIVA);
      const retCalculada = r2(totalIVA * (porcRet / 100));
      const montoRet = conRetencion ? (retCalculada || parseFloat(String(detPago?.monto_retencion_iva || detPago?.retencion_iva || 0))) : 0;
      const efectivoTotal = (() => {
        const sfDescontar = saldoFavorGeneradoRaw > 0.05 ? saldoFavorGeneradoRaw : 0;
        const esSfItem = (p: any) => /saldo\s*a\s*favor|nota\s*de\s*credito/.test(
          String(p?.descripcion || p?.metodo || p?.tipo || p?.referencia || '')
            .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
        );
        const sumBodyFp = Array.isArray(formasPago) && formasPago.length > 1
          ? formasPago.filter((p: any) => !esSfItem(p)).reduce((s: number, p: any) => s + (parseFloat(String(p?.monto || 0)) || 0), 0)
          : 0;
        if (sumBodyFp > 0) {
          const totConSf = Math.max(sumBodyFp, totalEfectivoPagado) + saldoFavorUsado;
          return Math.max(0, totConSf >= (totalAPagar - montoRet + sfDescontar - 0.10) ? totConSf - sfDescontar : totConSf);
        }
        if (Array.isArray(detPago?.pagos_agregados) && detPago.pagos_agregados.length > 0) {
          const sumPagos = Math.max(
            detPago.pagos_agregados.filter((p: any) => !esSfItem(p)).reduce((s: number, p: any) => s + (parseFloat(String(p?.monto || 0)) || 0), 0),
            totalEfectivoPagado
          );
          const totConSf = sumPagos + saldoFavorUsado;
          return Math.max(0, totConSf >= (totalAPagar - montoRet + sfDescontar - 0.10) ? totConSf - sfDescontar : totConSf);
        }
        if (Array.isArray(detPago?.formasPago) && detPago.formasPago.length > 0) {
          const sumFormas = Math.max(
            detPago.formasPago.filter((p: any) => !esSfItem(p)).reduce((s: number, p: any) => s + (parseFloat(String(p?.monto || 0)) || 0), 0),
            totalEfectivoPagado
          );
          const totConSf = sumFormas + saldoFavorUsado;
          return Math.max(0, totConSf >= (totalAPagar - montoRet + sfDescontar - 0.10) ? totConSf - sfDescontar : totConSf);
        }
        return Math.max(0, totalEfectivoPagado + saldoFavorUsado - sfDescontar);
      })();
      const montoCobradoNeto = efectivoTotal;
      const cobradoTotal = montoCobradoNeto + montoRet;
      if (montoCobradoNeto > 0 && !conRetencion && totalAPagar > montoCobradoNeto + tol + 1.0)
        erroresFiscales.push(`Total factura (${totalAPagar.toFixed(2)}) MAYOR a lo cobrado en caja + nota de crédito (${montoCobradoNeto.toFixed(2)}).`);
      if (montoCobradoNeto > 0 && conRetencion && totalAPagar > cobradoTotal + tol + 1.0)
        erroresFiscales.push(`Total factura (${totalAPagar.toFixed(2)}) MAYOR a lo cobrado en caja + retención + nota de crédito (${cobradoTotal.toFixed(2)}).`);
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
      console.log(`[TFHKA] Enviando Factura Real para pago ${pagoId}`);
      try {
        // Evitar doble emisión real del mismo pago (si está anulada, si proviene de demo/201 duplicado o se solicita reemitir, sí se permite emitir nueva factura oficial)
        const esDemoPrevio = String(nuevosDetalles.factura_digital?.url || '').includes('demo');
        const esDuplicadoPrevio = String(nuevosDetalles.factura_digital?.raw_response?.codigo || '') === '201';
        if (!reemitir && !esDemoPrevio && !esDuplicadoPrevio && nuevosDetalles.factura_digital?.emitida && nuevosDetalles.factura_digital?.tfhka_seq && !nuevosDetalles.factura_digital?.simulated && !nuevosDetalles.factura_digital?.anulada) {
          return NextResponse.json({ success: true, yaEmitida: true, url: nuevosDetalles.factura_digital.url, numeroControl: nuevosDetalles.factura_digital.numero_control });
        }

        let seq = await siguienteNumeroDocumento(supabase);
        let tfhkaResponse: any = null;
        for (let intento = 0; intento < 35; intento++) {
          jsonTFHKA.documentoElectronico.Encabezado.IdentificacionDocumento.NumeroDocumento = String(seq);
          tfhkaResponse = await TheFactoryHKA.emitirDocumento(jsonTFHKA.documentoElectronico);
          const respCode = String(tfhkaResponse?.codigo || '').trim();
          const val = JSON.stringify(tfhkaResponse?.validaciones || tfhkaResponse?.mensaje || '').toLowerCase();
          const esDuplicadoTfhka =
            respCode === '201' ||
            /documento duplicado/i.test(String(tfhkaResponse?.mensaje || '')) ||
            (/(existe|duplic|registrad|utilizad)/.test(val) && /n[uú]mero/.test(val)) ||
            /enviado previamente/i.test(val);

          // IMPORTANTE: Si TFHKA devuelve 201 (Documento duplicado), el resultado contiene el numeroControl y urlConsulta
          // de OTRO contribuyente que usó ese correlativo antes. ¡NUNCA aceptar 201 como emisión válida!
          if (tfhkaResponse?.resultado?.numeroControl && !esDuplicadoTfhka && respCode === '200') {
            ultimoAsignadoMemoria = Math.max(ultimoAsignadoMemoria, seq);
            break;
          }

          if (esDuplicadoTfhka || respCode === '99') {
            const ultRemoto = await TheFactoryHKA.ultimoDocumento('', '01');
            seq = Math.max(seq + 1, (ultRemoto ?? 0) + 1, ultimoAsignadoMemoria + 1);
            ultimoAsignadoMemoria = seq;
            continue;
          }
          break;
        }

        const respCodeFinal = String(tfhkaResponse?.codigo || '').trim();
        const esDuplicadoFinal = respCodeFinal === '201' || /documento duplicado/i.test(String(tfhkaResponse?.mensaje || ''));
        const finalUrl = !esDuplicadoFinal ? tfhkaResponse?.resultado?.urlConsulta : null;
        const finalControl = !esDuplicadoFinal ? tfhkaResponse?.resultado?.numeroControl : null;
        const finalDoc = !esDuplicadoFinal ? (tfhkaResponse?.resultado?.numeroDocumento || String(seq)) : String(seq);

        // TFHKA rechazó el documento o devolvió duplicado (201) tras todos los intentos: NO marcar como emitida ni asociar factura ajena
        if (!finalControl || esDuplicadoFinal) {
          const msg = `TFHKA ${tfhkaResponse?.codigo || ''}: ${(tfhkaResponse?.validaciones || []).join('; ') || tfhkaResponse?.mensaje || 'respuesta sin número de control único'}`;
          throw new Error(msg);
        }

        delete nuevosDetalles.factura_digital_error;
        if (
          nuevosDetalles.factura_digital?.anulada ||
          nuevosDetalles.factura_digital?.emitida ||
          nuevosDetalles.factura_digital?.numero_control ||
          nuevosDetalles.factura_digital?.numero_documento ||
          nuevosDetalles.factura_digital?.nota_credito
        ) {
          nuevosDetalles.facturas_digitales_previas = [
            ...(nuevosDetalles.facturas_digitales_previas || []),
            {
              ...nuevosDetalles.factura_digital,
              anulada: Boolean(nuevosDetalles.factura_digital?.anulada ?? true),
            }
          ];
        }
        if (tfhkaResponse?.resultado) {
          tfhkaResponse.resultado.fechaEmision = fechaEmisionDDMMYYYY;
        }
        delete nuevosDetalles.factura_digital_error;
        nuevosDetalles.usar_formato_sistema_pdf = false;
        delete nuevosDetalles.factura_digital_error;
      nuevosDetalles.fecha_emision_override = fechaEmisionYMD;
        if (
          fechaPagoOverride &&
          /^\d{4}-\d{2}-\d{2}$/.test(String(fechaPagoOverride).trim()) &&
          !nuevosDetalles.fecha_banco &&
          !nuevosDetalles.fecha_transaccion
        ) {
          const fpClean = String(fechaPagoOverride).trim();
          nuevosDetalles.fecha_transaccion = fpClean;
          nuevosDetalles.fecha_pago_override = fpClean;
        }
        nuevosDetalles.factura_digital = {
          emitida:          true,
          url:              finalUrl || null,
          numero_control:   finalControl,
          numero_documento: finalDoc,
          tfhka_seq:        parseInt(finalDoc, 10) || seq,
          fecha_emision:    fechaEmisionISO,
          fecha_asignacion: fechaActual.toISOString(),
          raw_response:     tfhkaResponse,
          ...(totalManualNum > 0 ? { total_manual: totalManualNum, monto_cobrado: montoCobrado, motivo_ajuste: motivoAjuste || null, ajustado_por: usuario || null } : {}),
        };
        if (totalManualNum > 0 && Math.abs(totalManualNum - montoCobrado) > 0.01) {
          await supabase.from('auditoria').insert({
            accion: 'Factura emitida con monto editado', usuario: usuario || 'Facturación electrónica',
            detalles: { pago_id: pagoId, identidad, contribuyente, monto_cobrado: montoCobrado, total_factura: totalManualNum, motivo: motivoAjuste || null, numero_control: finalControl, _categoria: 'FACTURACION', criticidad: 'ALTA' },
          });
        }
      } catch (err: any) {
        console.error("[TFHKA] Error en emisión real:", err.message);
        nuevosDetalles.factura_digital_error = err.message;
        if (nuevosDetalles.factura_digital && !nuevosDetalles.factura_digital.tfhka_seq) {
          delete nuevosDetalles.factura_digital; // quitar registros demo/falsos previos
        }
        await supabase.from('pagos_reportados').update({ detalles: nuevosDetalles }).eq('id', pagoId);
        return NextResponse.json({ error: 'Error en TFHKA: ' + err.message }, { status: 500 });
      }
    } else {
      console.log(`[SIMULACIÓN TFHKA] JSON generado:`, JSON.stringify(jsonTFHKA, null, 2));

      delete nuevosDetalles.factura_digital_error;
      nuevosDetalles.fecha_emision_override = fechaEmisionYMD;
      nuevosDetalles.factura_digital = {
        emitida:          true,
        url:              "https://democonsulta.thefactoryhka.com.ve/?doc=GhQVet4Fbe+vAHltz47VsoKrQ1NOzTmiOLp4jVe5oz4U01Z9FA/OdGcGnU9nU1co",
        numero_control:   `00-${(pagoId || '').replace(/-/g,'').slice(0,8).toUpperCase()}`,
        fecha_emision:    fechaEmisionISO,
        fecha_asignacion: fechaActual.toISOString(),
        simulated:        true,
        payload_generado: jsonTFHKA,
      };
    }

    // Envío por correo: Cliente + Copia Interna de Respaldo Fiscal (Costo 0 en The Factory)
    const fallbackEmail = TheFactoryHKA.getFallbackEmail();
    const rawCandEmail = (
      correoDestino ||
      (esCondoGlobal
        ? (condoDet?.correo || propRef?.correo_electronico || detPago?.condominio?.correo || contribData?.email || detPago?.correo)
        : ((esPagoPorLocal ? matchedPropEspecifico?.correo_electronico : null) || propRef?.correo_electronico || contribData?.email || detPago?.correo)) ||
      ''
    ).trim();
    const candEmail = rawCandEmail
      .split(/[,;\s|/]+/)
      .map((s: string) => s.trim().toLowerCase())
      .find((s: string) => /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(s) && !isFictitiousEmail(s)) || '';
    const esComodin = !candEmail || isFictitiousEmail(candEmail) || candEmail.toLowerCase() === fallbackEmail.toLowerCase();
    const emailFinal = esComodin ? fallbackEmail : candEmail;

    const esLiberadoSinPlanilla = Boolean(
      liberarSinPlanilla ||
      nuevosDetalles?.liberado_sin_planilla === true ||
      nuevosDetalles?.exonerado_planilla_retencion === true ||
      dm?.liberado_sin_planilla === true ||
      dm?.exonerado_planilla_retencion === true
    );
    if (esLiberadoSinPlanilla) {
      nuevosDetalles.liberado_sin_planilla = true;
      nuevosDetalles.exonerado_planilla_retencion = true;
      nuevosDetalles.retencion_aprobada = true;
      nuevosDetalles.liberado_sin_planilla_at = nuevosDetalles.liberado_sin_planilla_at || new Date().toISOString();
    }

    if (enviarCorreo && (!conRetencion || esLiberadoSinPlanilla)) {
      try {
        const envioInfo = await enviarFacturaConCopiaInterna({
          contribuyente: razonSocialFinal || 'Contribuyente',
          identidad: identidad || 'N/A',
          numeroControl: nuevosDetalles.factura_digital.numero_control,
          numeroDocumento: nuevosDetalles.factura_digital.numero_documento,
          monto: totalAPagar,
          fecha: nuevosDetalles.factura_digital.fecha_emision,
          urlPdf: nuevosDetalles.factura_digital.url,
          correoContribuyente: emailFinal,
          esCorreoComodin: esComodin,
        });
        nuevosDetalles.factura_digital.envio_correo = envioInfo;
        if (esLiberadoSinPlanilla) {
          const ahoraEnv = new Date().toISOString();
          nuevosDetalles.liberado_factura_enviada_at = ahoraEnv;
          nuevosDetalles.factura_digital.ultimo_envio_correo = {
            fecha: ahoraEnv,
            destinatario: emailFinal,
            exito: envioInfo.clienteEnviado || envioInfo.copiaInternaEnviada,
            liberado_sin_planilla: true,
          };
        }
      } catch (mailErr: any) {
        console.warn('Aviso enviando correos de factura digital:', mailErr.message);
      }
    }

    nuevosDetalles.factura_digital.correo_utilizado = emailFinal;
    nuevosDetalles.factura_digital.es_correo_comodin = esComodin;
    nuevosDetalles.factura_digital.requiere_actualizacion_correo = esComodin;

    // ── Agente de retención: estado del flujo (la factura queda retenida hasta aprobar la planilla, salvo si fue liberada sin planilla) ──
    if (conRetencion && nuevosDetalles.factura_digital?.emitida) {
      const porcRet = resolverPorcRetencion(detPago, totalIVA);
      const retCalc = calcularRetencion(totalGravado, totalIVA, totalExento, porcRet);
      nuevosDetalles.porcentaje_retencion = porcRet;
      nuevosDetalles.porcentaje_retencion_iva = porcRet;
      nuevosDetalles.monto_retencion_iva = retCalc.retenido;
      nuevosDetalles.retencion_iva = retCalc.retenido;
      nuevosDetalles.factura_digital.retencion = {
        ...(nuevosDetalles.factura_digital.retencion || {}),
        estado: esLiberadoSinPlanilla ? 'aprobada' : (nuevosDetalles.factura_digital.retencion?.estado || 'esperando_planilla'),
        liberado_sin_planilla: esLiberadoSinPlanilla ? true : nuevosDetalles.factura_digital.retencion?.liberado_sin_planilla,
        porcentaje_retencion: porcRet,
        ...retCalc,
      };
    }

    if (!esPlaceholderNombre(razonSocialFinal)) {
      nuevosDetalles.contribuyente = razonSocialFinal;
      nuevosDetalles.contribuyente_nombre = razonSocialFinal;
    }
    if (esPagoPorLocal && matchedPropEspecifico?.inmueble) {
      nuevosDetalles.codigo_inmueble = matchedPropEspecifico.inmueble;
      nuevosDetalles.cod_inmueble = matchedPropEspecifico.inmueble;
    }
    if (esRetencion !== undefined) {
      nuevosDetalles.agente_retencion = !!esRetencion;
      nuevosDetalles.es_retencion = !!esRetencion;
    }
    if (modulo) {
      nuevosDetalles.modulo = modulo;
    }
    if (Array.isArray(formasPago) && formasPago.length > 1) {
      const normalizedFps = formasPago
        .map((fp: any) => ({
          descripcion: String(fp?.descripcion || fp?.tipo || fp?.metodo || 'Transferencia').trim(),
          tipo: String(fp?.tipo || fp?.descripcion || fp?.metodo || 'Transferencia').trim(),
          metodo: String(fp?.metodo || fp?.descripcion || fp?.tipo || 'Transferencia').trim(),
          banco: String(fp?.banco || '').trim(),
          referencia: String(fp?.referencia || '').trim(),
          fecha: fp?.fecha || fechaPago,
          monto: r2(parseFloat(String(fp?.monto ?? 0).replace(',', '.')) || 0),
        }))
        .filter((fp: any) => fp.monto > 0);
      if (normalizedFps.length > 1) {
        nuevosDetalles.formasPago = normalizedFps;
        nuevosDetalles.pagos_agregados = normalizedFps.map((fp: any) => ({
          tipo: fp.tipo,
          metodo: fp.metodo,
          descripcion: fp.descripcion,
          banco: fp.banco,
          referencia: fp.referencia,
          fecha: String(fp.fecha || '').slice(0, 10),
          monto: fp.monto,
        }));
      }
    }
    nuevosDetalles.base_imponible = totalGravado;
    nuevosDetalles.iva_monto = totalIVA;
    nuevosDetalles.monto_factura = totalAPagar;
    if (llevaMulta === false || totalExento <= 0) {
      nuevosDetalles.sin_multas = true;
      nuevosDetalles.llevaMulta = false;
      nuevosDetalles.incluir_multas = false;
      nuevosDetalles.multa_bs = 0;
      nuevosDetalles.montoMulta = 0;
      nuevosDetalles.monto_multa = 0;
      if (Array.isArray(nuevosDetalles.deuda_previa)) {
        nuevosDetalles.deuda_previa = nuevosDetalles.deuda_previa.map((dp: any) => dp ? { ...dp, multa_bs: 0 } : dp);
      }
      if (Array.isArray(nuevosDetalles.condominio?.lineas)) {
        nuevosDetalles.condominio.lineas = nuevosDetalles.condominio.lineas.map((l: any) => l ? { ...l, multaBs: 0 } : l);
      }
      if (Array.isArray(nuevosDetalles.recibo_caja)) {
        nuevosDetalles.recibo_caja = nuevosDetalles.recibo_caja.map((rc: any) => {
          if (!rc) return rc;
          return {
            ...rc,
            exento: 0,
            conceptos: Array.isArray(rc.conceptos)
              ? rc.conceptos.filter((c: any) => !/multa|mora|sanci[oó]n/i.test(String(c?.descripcion || c?.concepto || '')))
              : rc.conceptos
          };
        });
      }
    } else {
      nuevosDetalles.llevaMulta = true;
      nuevosDetalles.multa_bs = totalExento;
      nuevosDetalles.montoMulta = totalExento;
    }
    if (nuevosDetalles.factura_digital) {
      nuevosDetalles.factura_digital.monto_total = totalAPagar;
    }
    nuevosDetalles.factura_digital_error = null;

    if (nuevosDetalles.es_abono === true) {
      nuevosDetalles.es_abono = false;
      nuevosDetalles.abono_completado = true;
    }

    // Si existe excedente real (p. ej. tras aplicar Retención 75% IVA o al re-emitir una factura que había sido anulada)
    // y no existe aún la Nota de Crédito activa en `documentos`, acreditarla y registrarla automáticamente.
    // IMPORTANTE: Si el pago fue cancelado únicamente con Saldo a Favor / Nota de Crédito, NUNCA debe generar
    // una nueva Nota de Crédito automática por excedente (evita devolver el saldo que se acaba de consumir).
    try {
      const refCleanNC = String(refPago || pagoRow?.referencia || '').replace(/\s*\(\+.*$/, '').trim();
      const tipoPagoNC = String(pagoRow?.tipo || detPago?.tipo || detPago?.metodo || '').trim();
      const pagosAgRealesNC = Array.isArray(nuevosDetalles.pagos_agregados)
        ? nuevosDetalles.pagos_agregados.filter((pa: any) => pa && !/saldo\s*a\s*favor|nota\s*de\s*cr[eé]dito/i.test(String(pa.metodo || pa.tipo || pa.descripcion || '')))
        : [];
      const esPagoSoloSaldoFavor =
        (
          /saldo\s*a\s*favor|nota\s*de\s*cr[eé]dito/i.test(tipoPagoNC) ||
          /^(NC|SF)-/i.test(refCleanNC)
        ) && pagosAgRealesNC.length === 0;

      const porcRetFinal = resolverPorcRetencion(nuevosDetalles, totalIVA);
      const retCalcFinal = conRetencion ? r2(totalIVA * (porcRetFinal / 100)) : 0;
      const retGuardadaFinal = parseFloat(String(nuevosDetalles.monto_retencion_iva || detPago?.monto_retencion_iva || detPago?.retencion_iva || 0)) || 0;
      const retEfectiva = conRetencion
        ? (retGuardadaFinal > 0 ? retGuardadaFinal : retCalcFinal)
        : 0;
      const netoExigidoFactura = Math.max(0, r2(totalAPagar - retEfectiva - saldoFavorUsado));
      // Si el pago es exclusivamente con Saldo a Favor (o totalEfectivoPagado solo duplica saldoFavorUsado), el efectivo real aportado es 0
      const efectivoRealAportado = esPagoSoloSaldoFavor
        ? 0
        : (saldoFavorUsado > 0 && Math.abs(totalEfectivoPagado - saldoFavorUsado) <= 5.00 && pagosAgRealesNC.length === 0
            ? 0
            : totalEfectivoPagado);
      const pagoCubreExactoConRetGuardada =
        conRetencion &&
        retGuardadaFinal > 0 &&
        Math.abs((efectivoRealAportado + retGuardadaFinal + saldoFavorUsado) - totalAPagar) <= 5.00;
      const excedentePorFactura = (!esPagoSoloSaldoFavor && !pagoCubreExactoConRetGuardada && efectivoRealAportado > netoExigidoFactura + 5.00)
        ? r2(efectivoRealAportado - netoExigidoFactura)
        : 0;
      const saldoFavorEfectivo = (esPagoSoloSaldoFavor || pagoCubreExactoConRetGuardada)
        ? 0
        : Math.max(saldoFavorGenerado >= 5.00 ? saldoFavorGenerado : 0, excedentePorFactura);

      if (esPagoSoloSaldoFavor) {
        nuevosDetalles.saldo_favor = 0;
        nuevosDetalles.saldo_favor_generado = 0;
        nuevosDetalles.saldo_favor_acreditado = false;
      } else if (saldoFavorEfectivo < 5.00 && saldoFavorGenerado > 0 && saldoFavorGenerado < 5.00) {
        nuevosDetalles.saldo_favor = 0;
        nuevosDetalles.saldo_favor_generado = 0;
      }

      if (saldoFavorEfectivo >= 5.00 && docIdentParaEmision) {
        const { data: docsExistentes } = await supabase
          .from('documentos')
          .select('id, estado, detalles')
          .eq('tipo', 'Nota de Credito')
          .in('identidad', idVariants)
          .neq('estado', 'Anulada')
          .neq('estado', 'Eliminada');

        const refCleanCheck = String(refPago || pagoRow?.referencia || '').replace(/\s*\(\+.*$/, '').trim();
        const yaTieneDocNC = (docsExistentes || []).some((d: any) => {
          const raw = typeof d.detalles === 'string' ? d.detalles : JSON.stringify(d.detalles || {});
          return (pagoId && raw.includes(pagoId)) || (refCleanCheck.length >= 6 && raw.includes(refCleanCheck));
        });

        if (!yaTieneDocNC) {
          const codTargetNC = esCondoGlobal
            ? (condoDet?.codigo || condoCode || undefined)
            : (codigoContribuyente ? String(codigoContribuyente).split(',')[0].trim() : undefined);
          await acreditarSaldoFavor(docIdentParaEmision, saldoFavorEfectivo, codTargetNC, supabase);
          await supabase.from('documentos').insert([{
            identidad: docIdentParaEmision,
            contribuyente: razonSocialFinal || docIdentParaEmision,
            tipo: 'Nota de Credito',
            estado: 'Vigente',
            detalles: JSON.stringify({
              monto: saldoFavorEfectivo.toFixed(2),
              monto_bs: saldoFavorEfectivo,
              ambito: esCondoGlobal ? 'CONDOMINIO' : (esPagoPorLocal ? 'LOCAL' : 'CONTRIBUYENTE'),
              codigo_inmueble: codTargetNC,
              codigo_condominio: (condoDet?.codigo || condoCode) || undefined,
              origen_referencia: `Excedente Factura ${nuevosDetalles.factura_digital?.numero_documento || ''}. Ref: ${refCleanCheck || ''}`.trim(),
              motivo: `Nota de crédito automática por excedente de pago${conRetencion ? ' (tras aplicar Retención IVA)' : ''}`,
              fecha_emision: new Date().toISOString(),
              pago_id: pagoId,
            }),
          }]);
          nuevosDetalles.saldo_favor = saldoFavorEfectivo;
          nuevosDetalles.saldo_favor_generado = saldoFavorEfectivo;
          nuevosDetalles.saldo_favor_acreditado = true;
        }
      }
    } catch (eAutoNC: any) {
      console.warn('Aviso verificando/creando Nota de Crédito en emitir:', eAutoNC?.message);
    }

    const updatePayload: any = { detalles: nuevosDetalles };
    if (pm?.estado === 'Anulado') updatePayload.estado = 'Aprobado';
    if (identidad && String(identidad).trim()) updatePayload.identidad = String(identidad).trim().toUpperCase();
    if (referencia && String(referencia).trim() && !detPago?.es_subfactura_dividida) {
      const cleanRefUpdate = String(referencia).replace(/\s*\(\+.*$/, '').trim();
      if (cleanRefUpdate) updatePayload.referencia = cleanRefUpdate;
    }
    if (modulo) updatePayload.modulo = modulo;
    if (totalManualNum > 0) updatePayload.monto = totalManualNum;
    // Preservar siempre pagoRow.created_at y las fechas de Conciliación Bancaria (no sobreescribir created_at con la Fecha de Emisión de la factura)
    if (/^\d{4}-\d{2}-\d{2}$/.test(fechaEmisionYMD)) {
      const fRegActual = pagoRow?.created_at ? new Date(new Date(pagoRow.created_at).getTime() - 4 * 3600 * 1000).toISOString().slice(0, 10) : '';
      if (fRegActual && !nuevosDetalles.fecha_transaccion && !nuevosDetalles.fecha_banco) {
        nuevosDetalles.fecha_transaccion = fRegActual;
      }
    }

    await supabase.from('pagos_reportados').update(updatePayload).eq('id', pagoId);
    if (detPago?.es_subfactura_dividida && detPago?.pago_conciliacion_padre_id && nuevosDetalles.factura_digital?.emitida) {
      try {
        const { data: padreRow } = await supabase
          .from('pagos_reportados')
          .select('id, detalles')
          .eq('id', detPago.pago_conciliacion_padre_id)
          .maybeSingle();
        if (padreRow) {
          let pDet: any = padreRow.detalles || {};
          if (typeof pDet === 'string') { try { pDet = JSON.parse(pDet); } catch { pDet = {}; } }
          pDet.subfacturas_emitidas = {
            ...(pDet.subfacturas_emitidas || {}),
            [pagoId]: {
              codigo: codigoContribuyente || detPago.codigo_inmueble || '',
              numero_documento: nuevosDetalles.factura_digital.numero_documento || null,
              numero_control: nuevosDetalles.factura_digital.numero_control || null,
              url: nuevosDetalles.factura_digital.url || null,
              monto_total: totalAPagar,
            }
          };
          await supabase.from('pagos_reportados').update({ detalles: pDet }).eq('id', padreRow.id);
        }
      } catch (eSubPad) {
        console.warn('Aviso actualizando subfacturas_emitidas en pago padre:', eSubPad);
      }
    }
    if (esLiberadoSinPlanilla || conRetencion) {
      await supabase
        .from('pagos_reportados')
        .update({ estado: 'Aprobado' })
        .filter('detalles->>pago_vinculado', 'eq', pagoId);
    }

    // Sincronizar pagos adicionales / abonos parciales vinculados a esta transacción múltiple
    try {
      const idsHijos = new Set<string>();
      const grpIdEmit = pagoRow?.grupo_pago || pagoId;
      if (pagoRow?.grupo_pago) {
        if (Array.isArray((detPago as any)?.pagosVinculadosIds)) (detPago as any).pagosVinculadosIds.forEach((id: string) => idsHijos.add(id));
        if (Array.isArray((detPago as any)?.pagos_vinculados_ids)) (detPago as any).pagos_vinculados_ids.forEach((id: string) => idsHijos.add(id));

        const { data: pagosHijosDb } = await supabase
          .from('pagos_reportados')
          .select('id, grupo_pago, detalles')
          .eq('grupo_pago', pagoRow.grupo_pago)
          .neq('id', pagoId);
        (pagosHijosDb || []).forEach(ph => idsHijos.add(ph.id));
      }

      // Si el pago tiene múltiples pagos_agregados (Pago Múltiple Activo) y aún no existen sus filas hijas en pagos_reportados, crearlas/actualizarlas para que siempre salgan en Conciliación
      const pagosAgEmitRaw = Array.isArray(nuevosDetalles.pagos_agregados)
        ? nuevosDetalles.pagos_agregados.filter((pa: any) => pa && !/saldo\s*a\s*favor|nota\s*de\s*cr[eé]dito/i.test(String(pa.metodo || pa.tipo || pa.descripcion || '')))
        : [];
      const seenPaEmit = new Set<string>();
      const pagosAgEmit = pagosAgEmitRaw.filter((pa: any) => {
        const r = String(pa.referencia || '').trim().toUpperCase();
        const m = Math.round((Number(pa.monto) || 0) * 100);
        const k = r ? `${r}|${m}` : `ID:${pa.id || Math.random()}`;
        if (seenPaEmit.has(k)) return false;
        seenPaEmit.add(k);
        return true;
      });
      if (pagosAgEmit.length > 1) {
        const pagoRefClean = String(pagoRow?.referencia || '').trim();
        const pagoMontoNum = Number(pagoRow?.monto || 0);
        // Identificar cuál elemento de pagosAgEmit corresponde realmente a pagoRow (por id, luego referencia, luego monto)
        // para NUNCA sobrescribir pagoRow con el monto de un abono previo ya registrado en otra fila.
        let mainPaIdx = pagosAgEmit.findIndex((pa: any) => pa.id && String(pa.id) === String(pagoId));
        if (mainPaIdx < 0 && pagoRefClean) {
          mainPaIdx = pagosAgEmit.findIndex((pa: any) => String(pa.referencia || '').trim() === pagoRefClean);
        }
        if (mainPaIdx < 0) {
          mainPaIdx = pagosAgEmit.findIndex((pa: any) => Math.abs(Number(pa.monto || 0) - pagoMontoNum) < 0.05);
        }
        if (mainPaIdx < 0) mainPaIdx = 0;

        const mainPaEmit = pagosAgEmit[mainPaIdx];
        if (!pagoRow?.grupo_pago || (mainPaEmit.monto > 0 && Math.abs(pagoMontoNum - Number(mainPaEmit.monto)) > 0.05)) {
          await supabase.from('pagos_reportados').update({
            grupo_pago: grpIdEmit,
            monto: mainPaEmit.monto > 0 ? mainPaEmit.monto : pagoRow?.monto,
          }).eq('id', pagoId);
        }

        const { data: hijosExistentesEmit } = await supabase
          .from('pagos_reportados')
          .select('id, referencia, monto, detalles')
          .or(`grupo_pago.eq.${grpIdEmit},detalles->>pago_principal_id.eq.${pagoId},detalles->>pago_integrador_id.eq.${pagoId}`)
          .neq('id', pagoId);

        const usadosEmit = new Set<string>();
        const reciboRefEmit = Array.isArray(nuevosDetalles.recibos) && nuevosDetalles.recibos[0]
          ? nuevosDetalles.recibos[0]
          : `MULTI-${String(pagoId).slice(0, 6)}`;

        for (let idxPa = 0; idxPa < pagosAgEmit.length; idxPa++) {
          if (idxPa === mainPaIdx) continue;
          const paEx = pagosAgEmit[idxPa];
          const refEx = String(paEx.referencia || '').trim();
          const montoEx = Number(paEx.monto) || 0;
          if (!refEx || montoEx <= 0) continue;

          // Verificar también si ya existe una fila de abono previo del mismo contribuyente con esa referencia y monto
          let matchH = (hijosExistentesEmit || []).find(
            (h: any) => !usadosEmit.has(h.id) && (String(h.referencia || '').trim() === refEx || Math.abs(Number(h.monto) - montoEx) < 0.05)
          );
          if (!matchH) {
            const identCleanEmit = String(finalIdentidad || pagoRow?.identidad || '').replace(/-/g, '').toUpperCase();
            const { data: existingByRef } = await supabase
              .from('pagos_reportados')
              .select('id, referencia, monto, identidad, estado, detalles')
              .eq('referencia', refEx)
              .neq('id', pagoId)
              .not('estado', 'in', '("Rechazado","Anulado","Reversado")')
              .limit(5);
            const foundByRef = (existingByRef || []).find(
              (h: any) => !usadosEmit.has(h.id) && (
                (identCleanEmit && String(h.identidad || '').replace(/-/g, '').toUpperCase() === identCleanEmit) ||
                Math.abs(Number(h.monto) - montoEx) < 0.05
              )
            );
            if (foundByRef) {
              matchH = foundByRef;
            }
          }

          if (matchH) {
            usadosEmit.add(matchH.id);
            idsHijos.add(matchH.id);
            // Si ya es un abono integrado existente, respetar su banco/tipo/detalles y solo asegurar grupo_pago
            if (matchH.detalles?.es_abono || matchH.detalles?.es_abono_integrado || matchH.detalles?.factura_digital?.es_abono_integrado) {
              await supabase.from('pagos_reportados').update({
                grupo_pago: grpIdEmit,
              }).eq('id', matchH.id);
              continue;
            }
          }

          const metodoRaw = String(paEx.metodo || paEx.tipo || paEx.descripcion || pagoRow?.tipo || 'Debito');
          const tipoNorm = /d[eé]bito|punto/i.test(metodoRaw)
            ? 'Debito'
            : (/cr[eé]dito|tmd|tvd/i.test(metodoRaw) ? 'Credito' : 'Transferencia');
          const fTxEx = String(paEx.fechaTransaccion || paEx.fecha || nuevosDetalles.fecha_transaccion || nuevosDetalles.fecha_banco || String(pagoRow?.created_at || '').slice(0, 10)).slice(0, 10);

          const detH = {
            ...(matchH?.detalles || nuevosDetalles),
            referencia: refEx,
            banco: paEx.banco || pagoRow?.banco,
            tipo: tipoNorm,
            montoTotal: montoEx,
            montos: { [reciboRefEmit]: montoEx },
            banco_destino: nuevosDetalles.banco_destino || detPago?.banco_destino,
            fecha_transaccion: fTxEx,
            fecha_banco: fTxEx,
            pago_principal_id: pagoId,
            es_pago_adicional: true,
            saldo_favor: 0,
            saldo_favor_generado: 0,
            saldo_usado: 0,
            saldo_favor_usado: 0,
            descuento_saldo_favor: 0,
            factura_digital: {
              emitida: true,
              es_pago_adicional: true,
              pago_principal_id: pagoId,
              url: nuevosDetalles.factura_digital?.url || null,
              numero_control: nuevosDetalles.factura_digital?.numero_control || null,
              numero_documento: nuevosDetalles.factura_digital?.numero_documento || null,
              fecha_emision: nuevosDetalles.factura_digital?.fecha_emision || new Date().toISOString(),
            },
          };

          if (matchH) {
            await supabase.from('pagos_reportados').update({
              identidad: finalIdentidad || pagoRow?.identidad,
              referencia: refEx,
              monto: montoEx,
              banco: paEx.banco || pagoRow?.banco,
              tipo: tipoNorm,
              grupo_pago: grpIdEmit,
              detalles: detH,
            }).eq('id', matchH.id);
          } else {
            const newChildId = crypto.randomUUID();
            const payloadChild: any = {
              id: newChildId,
              identidad: finalIdentidad || pagoRow?.identidad,
              monto: montoEx,
              banco: paEx.banco || pagoRow?.banco || tipoNorm,
              referencia: refEx,
              tipo: tipoNorm,
              estado: (pagoRow as any)?.estado || 'Aprobado',
              modulo: modulo || pagoRow?.modulo || 'caja',
              grupo_pago: grpIdEmit,
              created_at: pagoRow?.created_at || new Date().toISOString(),
              detalles: detH,
            };
            const { error: errChild } = await supabase.from('pagos_reportados').insert(payloadChild);
            if (errChild && (errChild.code === '23505' || errChild.message.includes('duplicate'))) {
              // Verificar que no exista ya una transferencia activa con la misma referencia antes de crear un sufijo
              const identCleanDup = String(finalIdentidad || pagoRow?.identidad || '').replace(/-/g, '').toUpperCase();
              const { data: dupCheckEmit } = await supabase
                .from('pagos_reportados')
                .select('id, identidad, monto, estado')
                .eq('referencia', refEx)
                .not('estado', 'in', '("Rechazado","Anulado","Reversado")')
                .limit(5);
              const yaExisteEmit = (dupCheckEmit || []).some(
                (d: any) =>
                  String(d.id) === String(pagoId) ||
                  (identCleanDup && String(d.identidad || '').replace(/-/g, '').toUpperCase() === identCleanDup) ||
                  Math.abs(Number(d.monto) - montoEx) < 0.05
              );
              if (!yaExisteEmit) {
                payloadChild.referencia = `${refEx}-${Date.now().toString().slice(-4)}`;
                await supabase.from('pagos_reportados').insert(payloadChild);
              }
            }
          }
        }
      }

      // También vincular abonos parciales previos del mismo contribuyente que fueron absorbidos en esta factura
      const refComp = `${referencia || ''} ${pagoRow?.referencia || ''} ${detPago?.referencia || ''}`;
      const plusMatch = refComp.match(/\(\+\s*([^)]+)\)/);
      const refsAbsorbidas = plusMatch
        ? plusMatch[1].split(/[,\s+]+/).map((s: string) => s.trim()).filter(Boolean)
        : [];
      const recibosPrin = Array.isArray(recibos) ? recibos.map((r: any) => String(r).toUpperCase()) : [];
      const extraerSrvsEmit = (detObj: any): string[] => [
        ...(Array.isArray(detObj?.servicios) ? detObj.servicios : []),
        ...(Array.isArray(detObj?.tala_poda) ? detObj.tala_poda : []),
      ].map((s: any) => String(typeof s === 'string' ? s : s?.referencia || '').trim().toUpperCase()).filter(Boolean);
      const serviciosPrin = extraerSrvsEmit(detPago);

      if (finalIdentidad && !detPago?.es_subfactura_dividida) {
        const { data: abonosCand } = await supabase
          .from('pagos_reportados')
          .select('id, monto, referencia, estado, created_at, detalles')
          .in('identidad', idVariants)
          .eq('estado', 'Aprobado')
          .neq('id', pagoId);

        const idsIntegrados: string[] = Array.isArray(nuevosDetalles.pagos_integrados_ids)
          ? [...nuevosDetalles.pagos_integrados_ids]
          : [];

        for (const cand of abonosCand || []) {
          let dCand: any = cand.detalles || {};
          if (typeof dCand === 'string') { try { dCand = JSON.parse(dCand); } catch { dCand = {}; } }
          const yaEmitidoCand = Boolean(
            dCand?.factura_digital?.emitida ||
            dCand?.factura_digital?.numero_control ||
            dCand?.factura_digital?.numero_documento ||
            dCand?.abono_cerrado_ciclo_octubre ||
            (dCand?.abono_completado && dCand?.completado_con_pago_id && dCand.completado_con_pago_id !== pagoId)
          );
          if (yaEmitidoCand) continue;
          const refCandClean = String(cand.referencia || '').replace(/\s*\(\+.*$/, '').trim();
          const enPagosAgregadosPrin = Array.isArray(detPago?.pagos_agregados) && detPago.pagos_agregados.some((pa: any) =>
            pa?.id === cand.id || (refCandClean && String(pa?.referencia || '').trim() === refCandClean)
          );
          const esExplicito = Boolean(refCandClean && refsAbsorbidas.includes(refCandClean)) || enPagosAgregadosPrin || dCand?.completado_con_pago_id === pagoId || dCand?.pago_principal_id === pagoId;
          const esAbonoCand = dCand?.es_abono === true || dCand?.abono === true || dCand?.pago_parcial === true;
          const recibosCand = Array.isArray(dCand?.recibos) ? dCand.recibos.map((r: any) => String(r).toUpperCase()) : [];
          const serviciosCand = extraerSrvsEmit(dCand);
          const mismosRecibos = recibosCand.length > 0 && recibosCand.every((r: string) => recibosPrin.includes(r)) && recibosCand.length === recibosPrin.length;
          const mismosServicios = serviciosCand.length > 0 && serviciosCand.every((s: string) => serviciosPrin.includes(s)) && serviciosCand.length === serviciosPrin.length;
          const mismosConceptosEmit = mismosRecibos || mismosServicios;
          const montoCandNum = parseFloat(String(cand.monto || 0)) || 0;
          const montoFacCand = parseFloat(String(dCand?.monto_factura || dCand?.total_seleccionado || dCand?.monto_neto_factura || 0)) || 0;
          const candCubreSuPropiaFactura = dCand?.es_abono === false || (montoFacCand > 0 && montoCandNum >= montoFacCand - 1.00);
          const montoPrinNum = parseFloat(String(pagoRow?.monto || 0)) || 0;
          const abonoPrevioPrin = parseFloat(String(detPago?.abono_previo_descontado || 0)) || 0;
          const sumPaPrin = Array.isArray(detPago?.pagos_agregados) && detPago.pagos_agregados.length > 1
            ? detPago.pagos_agregados.reduce((s: number, pa: any) => s + (parseFloat(String(pa?.monto || 0)) || 0), 0)
            : 0;
          const prinYaCubiertoSinCand = !enPagosAgregadosPrin && ((montoPrinNum + abonoPrevioPrin >= totalAPagar - 1.00) || (sumPaPrin >= totalAPagar - 1.00));
          const mismaFacturaObjetivo = montoFacCand <= 0 || totalAPagar <= 0 || Math.abs(montoFacCand - totalAPagar) <= 1.00;
          const esComplementoParcial = !candCubreSuPropiaFactura && !prinYaCubiertoSinCand && mismaFacturaObjetivo && mismosConceptosEmit && montoCandNum > 0 && montoPrinNum > 0 && (montoCandNum + montoPrinNum) <= totalAPagar * 1.15 && Math.abs(new Date(cand.created_at).getTime() - new Date(pagoRow?.created_at || new Date()).getTime()) <= 15 * 86400 * 1000;
          const comparteRecibos = (!candCubreSuPropiaFactura && !prinYaCubiertoSinCand && mismaFacturaObjetivo && esAbonoCand && mismosConceptosEmit && new Date(cand.created_at) <= new Date(pagoRow?.created_at || new Date())) || esComplementoParcial;

          if (esExplicito || comparteRecibos) {
            dCand.pago_principal_id = pagoId;
            dCand.pago_integrador_id = pagoId;
            dCand.completado_con_pago_id = pagoId;
            dCand.es_abono = true;
            dCand.abono_completado = true;
            dCand.es_abono_integrado = true;
            dCand.es_pago_adicional = false;
            dCand.tipo_registro_multi = 'ANTICIPO';
            dCand.factura_digital = {
              ...(nuevosDetalles.factura_digital || {}),
              emitida: true,
              es_copia_integrada: true,
              es_abono_integrado: true,
              pago_principal_id: pagoId,
              pago_integrador_id: pagoId,
            };
            delete dCand.factura_digital_error;
            await supabase.from('pagos_reportados').update({ detalles: dCand }).eq('id', cand.id);
            if (!idsIntegrados.includes(cand.id)) idsIntegrados.push(cand.id);
          }
        }
        if (idsIntegrados.length > 0) {
          nuevosDetalles.pagos_integrados_ids = idsIntegrados;
          nuevosDetalles.es_pago_adicional = false;
          nuevosDetalles.tipo_registro_multi = 'DIFERENCIA';
          await supabase.from('pagos_reportados').update({ detalles: nuevosDetalles }).eq('id', pagoId);
        }

        // Si este pago era parte de un Pago Múltiple / Abono Parcial o un pago multi-inmueble cuya deuda aún no había sido descontada
        // (ej. cuando ambos pagos se registraron como abono, o cuando Conciliación falló por cod_inmueble separado por comas),
        // verificar si la deuda en `inmuebles` sigue igual a `deuda_previa` y descontarla ahora.
        const histRefsEmit = recibosPrin.filter((r: string) => r.startsWith('RECIB-HIST-') || r.startsWith('DUMMY-HIST-'));
        const deudaPrevArr: any[] = Array.isArray(nuevosDetalles.deuda_previa)
          ? nuevosDetalles.deuda_previa
          : (Array.isArray(detPago?.deuda_previa) ? detPago.deuda_previa : []);
        const totalCubiertoEmit =
          totalEfectivoPagado +
          (parseFloat(String(nuevosDetalles.monto_retencion_iva || detPago?.monto_retencion_iva || 0)) || 0) +
          (parseFloat(String(nuevosDetalles.saldo_usado || detPago?.saldo_usado || saldoFavorUsado || 0)) || 0) +
          (parseFloat(String(nuevosDetalles.abono_previo_descontado || detPago?.abono_previo_descontado || 0)) || 0);
        const facturaCubiertaAl100 = totalAPagar > 0 && totalCubiertoEmit >= totalAPagar - 5.00;
        if (facturaCubiertaAl100 && histRefsEmit.length > 0 && deudaPrevArr.length > 0) {
          {
            const codesInRefs = Array.from(new Set(histRefsEmit.map((r: string) => {
              const m = r.match(/(?:RECIB-HIST|DUMMY-HIST)-([A-Z0-9_-]+?)(?:-M?\d+)?$/i);
              return m && m[1] ? m[1].toUpperCase() : '';
            }).filter(Boolean)));
            if (codesInRefs.length > 0) {
              const { data: inmsCheck } = await supabase
                .from('inmuebles')
                .select('id, inmueble, meses_deuda, deuda_mmv, multa_bs, mmv_mes, padre_id, condominio_padre_id')
                .in('inmueble', codesInRefs);
              const parentsToSync = new Set<string>();
              for (const inmRow of inmsCheck || []) {
                const codU = String(inmRow.inmueble || '').toUpperCase();
                const histThis = histRefsEmit.filter((r: string) => r.includes(`-${codU}-`));
                const mesesPagados = histThis.length;
                if (mesesPagados <= 0) continue;
                const snap = deudaPrevArr.find((dp: any) => String(dp?.inmueble || '').toUpperCase() === codU || dp?.id === inmRow.id);
                const prevMeses = snap && snap.meses_deuda != null ? parseInt(String(snap.meses_deuda), 10) : null;
                const curMeses = Math.max(0, parseInt(String(inmRow.meses_deuda || 0), 10));
                if (prevMeses !== null && !isNaN(prevMeses) && curMeses >= prevMeses && curMeses > 0) {
                  const nuevoMeses = Math.max(0, curMeses - mesesPagados);
                  const dMmv = parseFloat(String(inmRow.deuda_mmv || 0));
                  const mBs = parseFloat(String(inmRow.multa_bs || 0));
                  const nuevaDeudaMmv = nuevoMeses === 0 ? 0 : parseFloat(((dMmv * nuevoMeses) / (curMeses || 1)).toFixed(6));
                  const nuevaMultaBs = nuevoMeses === 0 ? 0 : parseFloat(((mBs * nuevoMeses) / (curMeses || 1)).toFixed(2));
                  await supabase.from('inmuebles').update({
                    meses_deuda: nuevoMeses,
                    deuda_mmv: nuevaDeudaMmv,
                    multa_bs: nuevaMultaBs,
                    ...(nuevoMeses === 0 ? { deuda_congelada_bs: 0 } : {})
                  }).eq('id', inmRow.id);
                  if (inmRow.padre_id) parentsToSync.add(inmRow.padre_id);
                  if (inmRow.condominio_padre_id) parentsToSync.add(inmRow.condominio_padre_id);
                }
              }
              for (const pCode of Array.from(parentsToSync)) {
                const { data: parentInm } = await supabase.from('inmuebles').select('id, inmueble, actividad_principal').eq('inmueble', pCode).maybeSingle();
                if (parentInm && String(parentInm.actividad_principal || '').trim().toUpperCase() === 'N/A') {
                  const { data: childrenInms } = await supabase
                    .from('inmuebles')
                    .select('meses_deuda, deuda_mmv, multa_bs')
                    .or(`padre_id.eq.${pCode},condominio_padre_id.eq.${pCode}`)
                    .neq('estado', 'Eliminado');
                  if (childrenInms && childrenInms.length > 0) {
                    const maxM = Math.max(0, ...childrenInms.map((c: any) => parseInt(String(c.meses_deuda || 0), 10) || 0));
                    const sumD = Math.round(childrenInms.reduce((s: number, c: any) => s + (parseFloat(String(c.deuda_mmv || 0)) || 0), 0) * 10000) / 10000;
                    const sumM = Math.round(childrenInms.reduce((s: number, c: any) => s + (parseFloat(String(c.multa_bs || 0)) || 0), 0) * 100) / 100;
                    await supabase.from('inmuebles').update({
                      meses_deuda: maxM,
                      deuda_mmv: maxM === 0 ? 0 : sumD,
                      multa_bs: maxM === 0 ? 0 : sumM,
                      ...(maxM === 0 ? { deuda_congelada_bs: 0 } : {})
                    }).eq('id', parentInm.id);
                  }
                }
              }
            }
          }
        }
      }

      if (idsHijos.size > 0) {
        const cleanId = (s: any) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        for (const hId of idsHijos) {
          const { data: rowHijo } = await supabase.from('pagos_reportados').select('identidad, grupo_pago, detalles').eq('id', hId).maybeSingle();
          const dHijo = rowHijo?.detalles || {};
          // Salvaguarda: nunca propagar factura_digital a un pago independiente sin el mismo grupo_pago,
          // ni a otra parte de un cobro repartido entre distintos dueños en Caja de Condominios
          const esPagoRepartidoOtraFactura = Boolean(dHijo?.grupo_pago?.partes > 1 && dHijo?.grupo_pago?.parte !== detPago?.grupo_pago?.parte);
          const distintaIdentidad = Boolean(pagoRow?.identidad && rowHijo?.identidad && cleanId(pagoRow.identidad) !== cleanId(rowHijo.identidad));
          if (!pagoRow?.grupo_pago || rowHijo?.grupo_pago !== pagoRow.grupo_pago || Boolean(dHijo?.vinculado_a_referencia) || esPagoRepartidoOtraFactura || distintaIdentidad) {
            continue;
          }
          dHijo.pago_principal_id = pagoId;
          dHijo.es_pago_adicional = true;
          dHijo.factura_digital = {
            emitida: true,
            es_pago_adicional: true,
            pago_principal_id: pagoId,
            url: nuevosDetalles.factura_digital?.url || null,
            numero_control: nuevosDetalles.factura_digital?.numero_control || null,
            numero_documento: nuevosDetalles.factura_digital?.numero_documento || null,
            fecha_emision: nuevosDetalles.factura_digital?.fecha_emision || new Date().toISOString()
          };
          delete dHijo.factura_digital_error;
          await supabase.from('pagos_reportados').update({ detalles: dHijo }).eq('id', hId);
        }
      }
    } catch (syncErr: any) {
      console.warn('Aviso sincronizando pagos hijos:', syncErr.message);
    }

    // Correo con los DATOS de la factura (no la factura) para que el agente llene su comprobante de retención (solo si no fue liberado sin planilla)
    let retencionInfo: any = null;
    if (conRetencion && !esLiberadoSinPlanilla && nuevosDetalles.factura_digital?.emitida && !nuevosDetalles.factura_digital.simulated) {
      const origin = new URL(request.url).origin;
      retencionInfo = await enviarDatosFacturaRetencion(pagoId, portalRetencionesUrl(origin)).catch((e: any) => ({ ok: false, correo: null, error: e.message }));
    }

    return NextResponse.json({
      success: true,
      simulated: !isTfhkaEnabled,
      url: nuevosDetalles.factura_digital.url,
      numeroControl: nuevosDetalles.factura_digital.numero_control,
      numeroDocumento: nuevosDetalles.factura_digital.numero_documento,
      correoUtilizado: emailFinal,
      esCorreoComodin: esComodin,
      retencion: conRetencion ? { estado: nuevosDetalles.factura_digital?.retencion?.estado, datosEnviados: retencionInfo?.ok || false, correo: retencionInfo?.correo || null, error: retencionInfo?.error } : undefined,
    });

  } catch (err: any) {
    console.error("Error al emitir factura digital:", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
