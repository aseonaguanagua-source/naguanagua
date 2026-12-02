import { NextResponse } from 'next/server';
import { supabaseAdmin as supabase } from '@/lib/supabaseAdmin';
import { extraerCodigoInmueble, parseDetalles } from '@/lib/documentoPago';
import { isResidencialInm } from '@/lib/calculos';
import { desglosarPago, COLS_INMUEBLE_DESGLOSE, LineaDesglose } from '@/lib/desglosePago';
import { resolverConceptoPeriodoPago } from '@/lib/facturaPeriodoHelper';
import { obtenerCorrelativoReciboPago, generarCodigoControlWeb } from '@/lib/correlativoRecibo';

/** Conceptos del recibo a partir del desglose por período (base, IVA, retención y multa de cada mes). */
function conceptosDeDesglose(lineas: LineaDesglose[]) {
  const out: { descripcion: string; precioUnit: number; total: number }[] = [];
  for (const l of lineas) {
    if (l.tipo === 'multa') { out.push({ descripcion: `Multa por mora - Aseo Urbano (${l.codigo})`, precioUnit: l.multa, total: l.multa }); continue; }
    if (l.tipo === 'otro') { out.push({ descripcion: `Servicio de Aseo Urbano (${l.periodo})`, precioUnit: l.total, total: l.total }); continue; }
    out.push({ descripcion: `Aseo Urbano ${l.periodo} - Base Imponible (${l.codigo})`, precioUnit: l.base, total: l.base });
    if (l.iva > 0) out.push({ descripcion: `Aseo Urbano ${l.periodo} - IVA (16%)`, precioUnit: l.iva, total: l.iva });
    if (l.retencion > 0) out.push({ descripcion: `Aseo Urbano ${l.periodo} - Retención IVA (75%)`, precioUnit: -l.retencion, total: -l.retencion });
    if (l.multa > 0) out.push({ descripcion: `Aseo Urbano ${l.periodo} - Multa (${l.esResidencial ? '10%' : '12%'})`, precioUnit: l.multa, total: l.multa });
  }
  return out;
}

export const dynamic = 'force-dynamic';

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

const formaPagoTexto = (tipo: string) => {
  const t = String(tipo || '');
  if (t === 'TMD') return 'TMD (TARJETA CRÉDITO MASTER)';
  if (t === 'TVD') return 'TVD (TARJETA CRÉDITO VISA)';
  if (t === 'Credito') return 'TARJETA DE CRÉDITO';
  if (t === 'Debito') return 'PUNTO DE VENTA (DÉBITO)';
  if (/transfer|pago m[oó]vil/i.test(t)) return 'TRANSFERENCIA';
  return t || 'PUNTO DE VENTA';
};

/**
 * Recibo de Caja de un pago, para descargar/reimprimir desde Facturación Electrónica.
 *  - Si Caja guardó el recibo al cobrar (detalles.recibo_caja) se devuelve tal cual (original).
 *  - Si es un pago anterior a esa mejora, se reconstruye con los datos guardados en el pago.
 */
export async function GET(request: Request) {
  try {
    const pagoId = new URL(request.url).searchParams.get('pagoId') || '';
    if (!pagoId) return NextResponse.json({ error: 'pagoId requerido' }, { status: 400 });

    const { data: pago, error } = await supabase.from('pagos_reportados').select('*').eq('id', pagoId).maybeSingle();
    if (error) throw error;
    if (!pago) return NextResponse.json({ error: 'Pago no encontrado' }, { status: 404 });

    if (pago.estado !== 'Aprobado') {
      return NextResponse.json({ 
        error: `El pago no está conciliado (estado actual: "${pago.estado || 'Pendiente'}"). No se puede emitir ni descargar recibo hasta que sea aprobado en Conciliación Bancaria.` 
      }, { status: 400 });
    }

    const det = parseDetalles(pago.detalles);

    // Desglose real por período (incluye las multas pagadas)
    const refsAll: string[] = Array.isArray(det.recibos) ? det.recibos : [];
    const codsAll = [...new Set(refsAll.map(r => extraerCodigoInmueble(r)).filter(Boolean))] as string[];
    const { data: inmsDesg } = codsAll.length
      ? await supabase.from('inmuebles').select(COLS_INMUEBLE_DESGLOSE).in('inmueble', codsAll)
      : { data: [] as any[] };
    const desglose = desglosarPago(pago, new Map((inmsDesg || []).map((i: any) => [i.inmueble, i])));

    const refNum = await obtenerCorrelativoReciboPago(pago);

    if (Array.isArray(det.recibo_caja) && det.recibo_caja.length > 0) {
      // Recibo original de Caja: respetar el reciboNo/controlWeb que ya tenía guardado al emitirse (asegurando que controlWeb sea distinto a reciboNo)
      const recibos = det.recibo_caja.map((rc: any, idx: number) => {
        const suffix = det.recibo_caja.length > 1 ? `-${idx + 1}` : '';
        const rNo = rc.reciboNo || `${refNum}${suffix}`;
        const existingWebCore = String(rc.controlWeb || '').replace(/^WEB-/i, '').trim();
        const rNoCore = String(rNo || '').replace(/^WEB-/i, '').trim();
        const ctrlWeb = (!rc.controlWeb || existingWebCore === rNoCore)
          ? generarCodigoControlWeb(rNo, String(pago.id || rc.codContribuyente || ''))
          : rc.controlWeb;
        const cleanRc = {
          ...rc,
          reciboNo: rNo,
          controlWeb: ctrlWeb,
          ...(det.fecha_emision_override ? { fechaEmision: String(det.fecha_emision_override).slice(0, 10) } : {}),
        };
        const generico = Array.isArray(rc?.conceptos) && rc.conceptos.length === 1 && /Servicio de Aseo Urbano y Domiciliario|Abono/i.test(rc.conceptos[0]?.descripcion || '');
        if (det.recibo_caja.length === 1 && generico && desglose.cuadra) {
          return { ...cleanRc, conceptos: conceptosDeDesglose(desglose.lineas), periodo: desglose.periodoTexto || rc.periodo };
        }
        return cleanRc;
      });
      return NextResponse.json({ success: true, original: true, recibos });
    }

    // ── Reconstrucción ──
    const { data: cont } = await supabase.from('contribuyentes').select('nombre, direccion').eq('identidad', pago.identidad).limit(1).maybeSingle();
    const refs: string[] = Array.isArray(det.recibos) ? det.recibos : [];
    const montos: Record<string, any> = det.montos && typeof det.montos === 'object' ? det.montos : {};
    const codigos = [...new Set(refs.map(r => extraerCodigoInmueble(r)).filter(Boolean))] as string[];
    const { data: inms } = codigos.length
      ? await supabase.from('inmuebles').select('inmueble, contribuyente, direccion, tipo, clasificacion, actividad_principal').in('inmueble', codigos)
      : { data: [] as any[] };
    const inmMap = new Map((inms || []).map((i: any) => [i.inmueble, i]));

    const montoPagoCol = r2(parseFloat(String(pago.monto || 0)));
    const abonoPrevio = r2(parseFloat(String(det.abono_previo_descontado || 0)));
    const saldoUsado = r2(parseFloat(String(det.saldo_usado || det.descuento_saldo_favor || det.saldo_favor_usado || 0)));
    const retencionIva = r2(parseFloat(String(det.monto_retencion_iva || det.retencion_iva || 0)));
    const totalSel = r2(parseFloat(String(det.total_seleccionado || det.monto_factura || 0)));
    const sumDesglose = desglose.cuadra && desglose.lineas.length > 0
      ? r2(desglose.lineas.reduce((s, l) => s + l.total, 0))
      : 0;
    const rawFps = Array.isArray(det.pagos_agregados) && det.pagos_agregados.length > 1
      ? det.pagos_agregados
      : (Array.isArray(det.formasPago) && det.formasPago.length > 1 ? det.formasPago : null);
    const sumRawFps = rawFps ? r2(rawFps.reduce((s: number, fp: any) => s + (parseFloat(String(fp?.monto || 0)) || 0), 0)) : 0;
    const cubreSoloSuFactura = totalSel > 0 && montoPagoCol >= totalSel - 1 && abonoPrevio <= 0.01 && saldoUsado <= 0.01 && sumRawFps > montoPagoCol * 1.3;
    const formasPagoMulti = (!cubreSoloSuFactura && rawFps && rawFps.length > 1) ? rawFps : null;
    const refsMulti = formasPagoMulti
      ? Array.from(new Set(formasPagoMulti.map((fp: any) => String(fp?.referencia || '').trim()).filter(Boolean)))
      : [];
    const referenciaMulti = refsMulti.length > 1 ? refsMulti.join(' / ') : (pago.referencia || 'N/A');

    const monto = det.es_abono
      ? montoPagoCol
      : sumDesglose > montoPagoCol
        ? sumDesglose
        : totalSel > montoPagoCol
          ? r2(totalSel - retencionIva)
          : (formasPagoMulti && sumRawFps > montoPagoCol)
            ? sumRawFps
            : r2(montoPagoCol + abonoPrevio + saldoUsado);
    // Mes de cada referencia: HIST usa la deuda previa guardada en el pago (meses que debía al pagar)
    const MESES = ['ENERO','FEBRERO','MARZO','ABRIL','MAYO','JUNIO','JULIO','AGOSTO','SEPTIEMBRE','OCTUBRE','NOVIEMBRE','DICIEMBRE'];
    const mesesPrevios = new Map<string, number>();
    (Array.isArray(det.deuda_previa) ? det.deuda_previa : []).forEach((d: any) => {
      if (d?.inmueble) mesesPrevios.set(String(d.inmueble), parseInt(d.meses_deuda || '0') || 0);
    });
    const maxHistPorCod = new Map<string, number>();
    refs.forEach((r: string) => {
      const m = r.match(/^RECIB-HIST-(.+)-M(\d+)$/i);
      if (m) {
        const c = m[1].toUpperCase();
        const idx = parseInt(m[2], 10) || 0;
        maxHistPorCod.set(c, Math.max(maxHistPorCod.get(c) || 0, idx));
      }
    });
    const fechaRefSnap = det.deuda_previa_at || det.fecha_conciliado || det.recibo_caja_at || pago.created_at;
    const fechaPago = new Date(new Date(fechaRefSnap).getTime() - 4 * 3600 * 1000); // hora Venezuela
    const mesKey = (ref: string): string | null => {
      const h = ref.match(/^RECIB-HIST-(.+)-M(\d+)$/i);
      if (h) {
        const codUp = h[1].toUpperCase();
        const rawPrev = mesesPrevios.get(h[1]) || mesesPrevios.get(codUp) || 0;
        const maxIdx = maxHistPorCod.get(codUp) || parseInt(h[2], 10) || 0;
        const total = Math.max(rawPrev, maxIdx);
        if (!total) return null;
        const d = new Date(Date.UTC(fechaPago.getUTCFullYear(), fechaPago.getUTCMonth() - total + parseInt(h[2]) - 1, 1));
        return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      }
      const cm = ref.match(/-(\d{2})-(\d{4})$/);
      return cm ? `${cm[2]}-${cm[1]}` : null;
    };
    const lbl = (k: string) => `${MESES[parseInt(k.slice(5, 7)) - 1]} ${k.slice(0, 4)}`;
    const keys = [...new Set(refs.filter(r => !/^MULTA-/i.test(r)).map(mesKey).filter(Boolean) as string[])].sort();
    const conceptoUnificado = resolverConceptoPeriodoPago({
      ...pago,
      detalles: det,
      mesesServicio: refs.filter(r => !/^MULTA-/i.test(r)).length || 1,
      subtipo: (inms || []).some((i: any) => !isResidencialInm(i)) ? 'comercial' : 'residencial'
    });
    const periodoFromHelper = (() => {
      const m = conceptoUnificado.match(/-\s*(.+)$/);
      return m && m[1] ? m[1].trim().toUpperCase() : undefined;
    })();
    const periodo = periodoFromHelper || (keys.length === 0 ? undefined
      : keys.length === 1 ? lbl(keys[0])
      : `DESDE ${lbl(keys[0])} HASTA ${lbl(keys[keys.length - 1])} (${keys.length} MESES)`);

    const conceptos: { descripcion: string; precioUnit: number; total: number }[] = [];
    for (const ref of refs) {
      const m = r2(parseFloat(String(montos[ref] ?? 0)));
      if (m <= 0) continue;
      const cod = extraerCodigoInmueble(ref) || '';
      const mes = ref.match(/-M(\d+)$/i)?.[1];
      const k = mesKey(ref);
      const lblPeriodoRef = refs.filter(r => !/^MULTA-/i.test(r)).length === 1 && periodoFromHelper ? periodoFromHelper : (k ? lbl(k) : `Mes ${mes || ''} de deuda`);
      const desc = /^MULTA-/i.test(ref)
        ? `Multa por mora - Aseo Urbano (${cod})`
        : /^RECIB-HIST-/i.test(ref)
          ? `Servicio de Aseo Urbano - ${lblPeriodoRef} (${cod})`
          : `Servicio de Aseo Urbano ${lblPeriodoRef} (${ref})`;
      conceptos.push({ descripcion: desc, precioUnit: m, total: m });
    }
    const suma = r2(conceptos.reduce((s, c) => s + c.total, 0));
    const cuadra = conceptos.length > 0 && Math.abs(suma - monto) <= 0.05;
    const descUnicaFallback = periodo
      ? `Servicio de Aseo Urbano${esComercialTmp() ? ' Comercial' : ''} - ${periodo}${codigos[0] ? ` (${codigos[0]})` : ''}`
      : 'Servicio de Aseo Urbano y Domiciliario';
    function esComercialTmp() {
      return (inms || []).some((i: any) => !isResidencialInm(i));
    }
    const lineas = cuadra ? conceptos
      : desglose.cuadra ? conceptosDeDesglose(desglose.lineas)
      : [{ descripcion: descUnicaFallback, precioUnit: monto, total: monto }];

    const inmPrincipal: any = codigos.map(c => inmMap.get(c)).find(Boolean);
    const esComercial = (inms || []).some((i: any) => !isResidencialInm(i));
    const esAbono = !!det.es_abono;

    if (codigos.length > 1) {
      const recibosSeparados = codigos.map((cod, idx) => {
        const inm = inmMap.get(cod);
        const esRes = isResidencialInm(inm);
        const lineasDesgInm = desglose.cuadra ? desglose.lineas.filter(l => l.codigo === cod) : [];
        const conceptosInm = conceptos.filter(c => c.descripcion.includes(`(${cod})`));
        const usarDesgloseInm = conceptosInm.length === 0 && lineasDesgInm.length > 0;
        const subMonto = usarDesgloseInm
          ? r2(lineasDesgInm.reduce((s, l) => s + l.total, 0))
          : (r2(conceptosInm.reduce((s, c) => s + c.total, 0)) || r2(monto / codigos.length));
        const lineasInm = conceptosInm.length > 0
          ? conceptosInm
          : usarDesgloseInm
            ? conceptosDeDesglose(lineasDesgInm)
            : [{ descripcion: `Servicio de Aseo Urbano (${cod})`, precioUnit: subMonto, total: subMonto }];
        const subTot = usarDesgloseInm
          ? r2(lineasDesgInm.reduce((s, l) => s + l.base, 0))
          : (esRes ? subMonto : r2(subMonto / 1.16));
        const exentoInm = usarDesgloseInm
          ? r2(lineasDesgInm.reduce((s, l) => s + l.multa + (l.esResidencial ? l.base : 0), 0))
          : (esRes ? subMonto : 0);
        const ivaTot = usarDesgloseInm
          ? r2(lineasDesgInm.reduce((s, l) => s + l.iva, 0))
          : (esRes ? 0 : r2(subMonto - subTot));
        return {
          reciboNo: `${refNum}-${idx + 1}`,
          controlWeb: generarCodigoControlWeb(`${refNum}-${idx + 1}`, String(pago.id || cod || '')),
          fechaEmision: String(det.fecha_emision_override || det.fecha_transaccion || pago.created_at || '').slice(0, 10),
          codContribuyente: cod,
          razonSocial: inm?.contribuyente || det.contribuyente || cont?.nombre || '',
          domicilioFiscal: String(inm?.direccion || cont?.direccion || 'NAGUANAGUA, CARABOBO').toUpperCase(),
          rifCi: pago.identidad,
          caja: det.cajero || '',
          periodo: periodo || desglose.periodoTexto,
          conceptos: lineasInm,
          subTotal: subTot,
          exento: exentoInm,
          iva: ivaTot,
          total: subMonto,
          formaPago: formaPagoTexto(pago.tipo),
          banco: pago.banco || pago.tipo || '',
          referencia: referenciaMulti,
          ...(formasPagoMulti ? { pagosAgregados: formasPagoMulti } : {}),
          tasaBcv: parseFloat(String(det.tasa_bcv_original || det.recibo_caja?.[0]?.tasaBcv || det.tasa_bcv_aplicada || det.tasa_bcv || 0)) || undefined,
          tipoContribuyente: esRes ? 'Residencial' : 'Comercial',
          ...(esAbono ? { esAbono: true, montoCancelado: subMonto } : {}),
          pageBreakBefore: idx > 0,
        };
      });
      return NextResponse.json({ success: true, original: false, recibos: recibosSeparados });
    }

    const usarDesgloseSingle = desglose.cuadra && desglose.lineas.length > 0;
    const subTotalSingle = usarDesgloseSingle
      ? r2(desglose.lineas.reduce((s, l) => s + l.base, 0))
      : (esComercial ? r2(monto / 1.16) : monto);
    const ivaSingle = usarDesgloseSingle
      ? r2(desglose.lineas.reduce((s, l) => s + l.iva, 0))
      : (esComercial ? r2(monto - subTotalSingle) : 0);
    const exentoSingle = usarDesgloseSingle
      ? r2(desglose.lineas.reduce((s, l) => s + l.multa + (l.esResidencial ? l.base : 0), 0))
      : (esComercial ? 0 : monto);

    const recibo = {
      reciboNo: refNum,
      controlWeb: generarCodigoControlWeb(refNum, String(pago.id || codigos[0] || '')),
      fechaEmision: String(det.fecha_emision_override || det.fecha_transaccion || pago.created_at || '').slice(0, 10),
      codContribuyente: codigos[0] || pago.identidad,
      razonSocial: inmPrincipal?.contribuyente || det.contribuyente || cont?.nombre || '',
      domicilioFiscal: String(inmPrincipal?.direccion || cont?.direccion || 'NAGUANAGUA, CARABOBO').toUpperCase(),
      rifCi: pago.identidad,
      caja: det.cajero || '',
      periodo: det.es_condominio && Array.isArray(det.condominio?.lineas) 
        ? [...new Set(det.condominio.lineas.flatMap((l: any) => l.periodos || []))].join(', ') || periodo 
        : periodo || desglose.periodoTexto,
      conceptos: lineas,
      subTotal: subTotalSingle,
      exento: exentoSingle,
      iva: ivaSingle,
      total: monto,
      formaPago: formaPagoTexto(pago.tipo),
      banco: pago.banco || pago.tipo || '',
      referencia: pago.referencia || 'N/A',
      tasaBcv: parseFloat(String(det.tasa_bcv_original || det.recibo_caja?.[0]?.tasaBcv || det.tasa_bcv_aplicada || det.tasa_bcv || 0)) || undefined,
      tipoContribuyente: esComercial ? 'Comercial' : 'Residencial',
      ...(esAbono ? { esAbono: true, montoCancelado: monto } : {}),
      pageBreakBefore: false,
    };

    return NextResponse.json({ success: true, original: false, recibos: [recibo] });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || 'Error' }, { status: 500 });
  }
}
