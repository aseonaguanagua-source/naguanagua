import ExcelJS from 'exceljs';
import { saveAs } from 'file-saver';
import { supabase } from '@/lib/supabase';
import { fetchAllPaginated } from '@/lib/supabasePaginate';
import { desglosarPago, COLS_INMUEBLE_DESGLOSE } from '@/lib/desglosePago';
import { isResidencialInm } from '@/lib/calculos';
import { logos } from '@/lib/logosBase64';

/**
 * Libro de Ventas (formato Providencia SNAT/2025/000054) — modelo "Formato Libro de Ventas Agosto 2026.xlsx".
 * Hoja 1 "Resumen y Declaración" + Hoja 2 "Libro de Ventas" (24 columnas).
 * - Contribuyente = RIF J/G ; No contribuyente = cédula V/E/P.
 * - Las retenciones de IVA (pagos tipo "Retencion de IVA") no son ventas: se asocian a su pago (pago_vinculado).
 */
const RIF_IAMEC = 'G-20008614-9';
const ORGANISMO = 'INSTITUTO AUTÓNOMO MUNICIPAL DE ECOSOCIALISMO DE NAGUANAGUA (IAMEC)';
const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
export const parseDet = (p: any) => { try { return typeof p.detalles === 'string' ? JSON.parse(p.detalles || '{}') : (p.detalles || {}); } catch { return {}; } };
const esRetencion = (p: any) => /retenci/i.test(String(p.tipo || ''));
const esContribuyente = (id: string) => /^[JG]/i.test(String(id || '').trim());
const fechaISO = (d: any) => {
  const x = new Date(d);
  return isNaN(x.getTime()) ? '' : new Date(x.getTime() - 4 * 3600 * 1000).toISOString().slice(0, 10);
};
export const fechaEmisionDoc = (p: any, det?: any): string => {
  const d = det || parseDet(p);
  const fd = d?.factura_digital || {};
  // Si no es una factura previa anulada, priorizar fecha_emision_override
  if (!p?._pagoOriginalId && d?.fecha_emision_override && /^\d{4}-\d{2}-\d{2}/.test(String(d.fecha_emision_override).trim())) {
    return String(d.fecha_emision_override).trim().slice(0, 10);
  }
  if (fd.fecha_emision) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(fd.fecha_emision).trim())) return String(fd.fecha_emision).trim();
    const f = fechaISO(fd.fecha_emision);
    if (f) return f;
  }
  const rawEmis = fd.raw_response?.resultado?.fechaEmision;
  if (rawEmis && typeof rawEmis === 'string') {
    const m = rawEmis.trim().match(/^(\d{2})\/(\d{2})\/(\d{4})/);
    if (m) return `${m[3]}-${m[2]}-${m[1]}`;
    if (/^\d{4}-\d{2}-\d{2}/.test(rawEmis.trim())) return rawEmis.trim().slice(0, 10);
  }
  return fechaISO(p?.created_at);
};
const dmy = (iso: string) => { const [y, m, d] = String(iso || '').slice(0, 10).split('-'); return d ? `${d}/${m}/${y}` : iso; };

const cleanId = (s: any) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export const codigosDePago = (det: any, p?: any): string[] => {
  const s = new Set<string>();
  if (!det && !p) return [];
  const d = det || {};

  const addSplitCodes = (raw: any) => {
    if (!raw) return;
    if (Array.isArray(raw)) {
      raw.forEach(addSplitCodes);
      return;
    }
    String(raw)
      .split(/[,;]+/)
      .map(part => part.trim().toUpperCase())
      .filter(Boolean)
      .forEach(code => s.add(code));
  };

  // Determinar si es un pago individual de un local/hijo (modo CONTRIBUYENTE o RIF distinto al del condominio padre)
  const pIdClean = cleanId(p?.identidad);
  const condoIdClean = cleanId(d.condominio?.identidad);
  const esComercialHijo =
    d.modo === 'CONTRIBUYENTE' ||
    (String(d.condominio?.tipo || '').toUpperCase().includes('COMERCIAL') &&
      Array.isArray(d.condominio?.lineas) &&
      d.condominio.lineas.length === 1) ||
    (pIdClean && condoIdClean && pIdClean !== condoIdClean);

  let tieneCondoGeneral = false;
  if (!esComercialHijo) {
    // 1. Condominios residenciales / cobro general de junta: priorizar el código principal del condominio (ej. URB005770)
    if (d.condominio?.codigo) { addSplitCodes(d.condominio.codigo); tieneCondoGeneral = true; }
    if (d.condominio_codigo) { addSplitCodes(d.condominio_codigo); tieneCondoGeneral = true; }
    if (d.cod_condominio) { addSplitCodes(d.cod_condominio); tieneCondoGeneral = true; }
  }

  // 2. Campos directos de inmueble principal (soporta listas separadas por coma ej. "AURI004069, AURI004068")
  addSplitCodes(d.cod_inmueble);
  addSplitCodes(d.codigo_inmueble);
  addSplitCodes(d.inmueble);
  addSplitCodes(p?.inmueble);

  // 3. Si es local/hijo individual, buscar primero en las líneas hijas antes de usar el código del condominio padre
  if (esComercialHijo && Array.isArray(d.condominio?.lineas)) {
    d.condominio.lineas.forEach((l: any) => {
      if (l?.inmueble) addSplitCodes(l.inmueble);
    });
  }

  // Si es junta de condominio o local comercial hijo ya resuelto, NO expandir las líneas hijas ni recibos internos
  if ((tieneCondoGeneral || esComercialHijo) && s.size > 0) {
    return [...s].filter(Boolean);
  }

  // 3b. Solo si no hay código principal, buscar en líneas hijas
  if (Array.isArray(d.condominio?.lineas)) {
    d.condominio.lineas.forEach((l: any) => {
      if (l?.inmueble) addSplitCodes(l.inmueble);
    });
  }

  // 4. Array de recibos y mapa de montos pagados (fuente autoritativa de lo cobrado en la transacción,
  //    incluso cuando cod_inmueble solo guardó el primer inmueble en un pago conjunto)
  const addFromRefStr = (rawRef: any) => {
    const str = String(rawRef || '').toUpperCase().trim();
    const m = str.match(/^(?:RECIB-HIST-(.+)-M\d+|MULTA-(.+?)(?:-M\d+)?|CM-(.+?)-\d{4}-\d{2}|CONDO-(.+?)-\d+)$/);
    if (m) {
      s.add(m[1] || m[2] || m[3] || m[4]);
    } else if (/^[A-Z]{3,4}\d{4,8}$/.test(str)) {
      s.add(str);
    } else if (s.size === 0 && /^(?:SRV|SERV)[-_]/i.test(str)) {
      s.add(str);
    }
  };
  (Array.isArray(d.recibos) ? d.recibos : []).forEach(addFromRefStr);
  if (d.montos && typeof d.montos === 'object') {
    Object.keys(d.montos).forEach(addFromRefStr);
  }

  // 4b. Servicios especiales, tala y poda o convenios seleccionados en este pago
  (Array.isArray(d.servicios) ? d.servicios : []).forEach((srv: any) => {
    if (typeof srv === 'object') {
      if (srv?.inmueble) s.add(String(srv.inmueble).trim().toUpperCase());
      else if (srv?.referencia) s.add(String(srv.referencia).trim().toUpperCase());
    } else if (typeof srv === 'string' && srv.trim()) {
      s.add(srv.trim().toUpperCase());
    }
  });
  (Array.isArray(d.tala_poda) ? d.tala_poda : []).forEach((srv: any) => {
    if (typeof srv === 'object') {
      if (srv?.inmueble) s.add(String(srv.inmueble).trim().toUpperCase());
      else if (srv?.referencia) s.add(String(srv.referencia).trim().toUpperCase());
    } else if (typeof srv === 'string' && srv.trim()) {
      s.add(srv.trim().toUpperCase());
    }
  });
  (Array.isArray(d.cuotas) ? d.cuotas : []).forEach((cuo: any) => {
    if (typeof cuo === 'object') {
      if (cuo?.inmueble) s.add(String(cuo.inmueble).trim().toUpperCase());
      else if (cuo?.numeroConv) s.add(String(cuo.numeroConv).trim().toUpperCase());
      else if (cuo?.convId) s.add(`CONV-${String(cuo.convId).slice(0, 8).toUpperCase()}`);
    } else if (typeof cuo === 'string' && cuo.trim()) {
      s.add(cuo.trim().toUpperCase());
    }
  });

  if (s.size > 0) {
    return [...s].filter(Boolean);
  }

  // 5. Recibos de caja (solo si no vino en recibos/montos, ignorando cédulas/RIF en codContribuyente)
  const isRifLike = (val: string) => /^[VEJGP]-?\d+$/i.test(val.trim());
  (Array.isArray(d.recibo_caja) ? d.recibo_caja : []).forEach((rc: any) => {
    if (rc?.inmueble && !isRifLike(String(rc.inmueble))) s.add(String(rc.inmueble).trim().toUpperCase());
    if (rc?.codigo_inmueble && !isRifLike(String(rc.codigo_inmueble))) s.add(String(rc.codigo_inmueble).trim().toUpperCase());
    if (rc?.cod_inmueble && !isRifLike(String(rc.cod_inmueble))) s.add(String(rc.cod_inmueble).trim().toUpperCase());
    if (rc?.codContribuyente && !isRifLike(String(rc.codContribuyente))) s.add(String(rc.codContribuyente).trim().toUpperCase());
  });

  if (s.size > 0) {
    return [...s].filter(Boolean);
  }

  // 6. Deuda previa (último recurso solo si el pago no tiene recibos ni código de inmueble)
  (Array.isArray(d.deuda_previa) ? d.deuda_previa : []).forEach((dp: any) => {
    if (dp?.inmueble) s.add(String(dp.inmueble).trim().toUpperCase());
    if (dp?.codigo) s.add(String(dp.codigo).trim().toUpperCase());
  });

  // Fallback al código del condominio si no se halló código de local individual
  if (s.size === 0 && esComercialHijo) {
    if (d.condominio?.codigo) s.add(String(d.condominio.codigo).trim().toUpperCase());
    if (d.condominio_codigo) s.add(String(d.condominio_codigo).trim().toUpperCase());
    if (d.cod_condominio) s.add(String(d.cod_condominio).trim().toUpperCase());
  }

  return [...s].filter(Boolean);
};

/** Inmuebles (columnas de desglose) de los códigos que aparecen en los pagos. */
export async function cargarInmMapPagos(pagos: any[]): Promise<Map<string, any>> {
  const inmMap = new Map<string, any>();
  const todosCods = [...new Set(pagos.flatMap(p => codigosDePago(parseDet(p), p)))];
  for (let i = 0; i < todosCods.length; i += 200) {
    const { data } = await supabase.from('inmuebles').select(COLS_INMUEBLE_DESGLOSE).in('inmueble', todosCods.slice(i, i + 200));
    (data || []).forEach((r: any) => inmMap.set(String(r.inmueble).toUpperCase(), r));
  }
  const padresFaltantes = [...new Set(
    [...inmMap.values()]
      .map((r: any) => String(r?.padre_id || '').trim().toUpperCase())
      .filter((pid: string) => pid && !pid.startsWith('CONDO-') && !inmMap.has(pid))
  )];
  for (let i = 0; i < padresFaltantes.length; i += 200) {
    const { data } = await supabase.from('inmuebles').select(COLS_INMUEBLE_DESGLOSE).in('inmueble', padresFaltantes.slice(i, i + 200));
    (data || []).forEach((r: any) => inmMap.set(String(r.inmueble).toUpperCase(), r));
  }
  return inmMap;
}

/**
 * Si el código de inmueble corresponde a una actividad hija dentro de un contenedor N/A
 * individual (no condominio), devuelve el código principal de la matriz N/A (`padre_id`).
 */
export function resolverCodigoPrincipalInm(cod: string, inmMap: Map<string, any>): string {
  const cleanCod = String(cod || '').trim().toUpperCase();
  if (!cleanCod) return '';
  const r = inmMap.get(cleanCod);
  if (!r) return cleanCod;
  const pid = String(r.padre_id || '').trim().toUpperCase();
  if (pid && !pid.startsWith('CONDO-') && !r.condominio_padre_id) {
    const parent = inmMap.get(pid);
    if (!parent) return pid;
    if (!parent.condominio_padre_id) {
      const normRif = (v: any) => String(v || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
      const rifHijo = normRif(r.identidad);
      const rifPadre = normRif(parent.identidad);
      if (!rifHijo || !rifPadre || rifHijo === rifPadre) {
        return pid;
      }
    }
  }
  return cleanCod;
}

/**
 * Montos fiscales de un pago: base gravada, IVA, exento (residencial + multas) y total con IVA.
 * Usa el desglose oficial de Caja (misma fórmula del cobro); si no cuadra (abonos, pagos sin detalle)
 * reparte el monto según el tipo de inmueble.
 */
export function montosPago(p: any, det: any, inmMap: Map<string, any>, retConocida: number) {
  const monto = Number(p.monto) || 0;
  const fd = det?.factura_digital || null;
  const fdRet = fd?.retencion || null;
  const fdTotalOficial = Number(fd?.monto_total || fdRet?.total || 0) || 0;
  const tieneFacturaFiscal = Boolean(fd?.emitida || fd?.numero_documento || fd?.numero_control);

  // 1. Si tiene factura digital con datos oficiales de retención/desglose fiscal (fuente primaria SENIAT cuando recibo_caja es borrador/abono o tiene IVA en 0)
  if (fdRet && Number(fdRet.base) > 0 && Number(fdRet.total) > 0) {
    const b = Number(fdRet.base) || 0;
    const iv = Number(fdRet.iva) || 0;
    const tot = Number(fdRet.total) || (b + iv);
    const exExplicito = Number(fdRet.exento) || 0;
    const exCalc = exExplicito > 0 ? exExplicito : Math.max(0, r2(tot - b - iv));
    const exFinal = exCalc > 0.05 ? exCalc : 0;
    const ret = retConocida > 0 ? retConocida : (Number(fdRet.retenido) || 0);
    return {
      base: r2(b),
      iva: r2(iv),
      exento: r2(exFinal),
      total: r2(tot),
      ret: r2(ret),
    };
  }

  // 2. Si el pago tiene desglose en recibo_caja (filtrando recibos residenciales mezclados y separando Multas Exentas de Base Gravada 16%)
  if (Array.isArray(det?.recibo_caja) && det.recibo_caja.length > 0) {
    let rcList = det.recibo_caja;
    if (tieneFacturaFiscal && rcList.length > 1) {
      const soloCom = rcList.filter((rc: any) => {
        const tc = String(rc?.tipoContribuyente || '').toLowerCase();
        const codRc = String(rc?.codContribuyente || rc?.inmueble || '').trim().toUpperCase();
        if (tc.includes('residencial') || codRc.startsWith('AURI')) return false;
        const inmRc = codRc ? inmMap.get(codRc) : null;
        if (inmRc && isResidencialInm(inmRc)) return false;
        return true;
      });
      if (soloCom.length > 0) rcList = soloCom;
    }

    let rcBase = 0, rcIva = 0, rcExento = 0, rcTotal = 0;
    let esRcAbonoIncompleto = false;
    rcList.forEach((rc: any) => {
      if (rc?.esAbono || Number(rc?.montoPendiente || 0) > 0.05) {
        esRcAbonoIncompleto = true;
      }
      const subRaw = Number(rc.subTotal) || 0;
      const iv = Number(rc.iva) || 0;
      const exRaw = Number(rc.exento) || 0;
      const tot = Number(rc.total) || (subRaw + iv + exRaw);

      let sub = subRaw;
      let ex = exRaw;
      if (iv > 0 && tot > 0) {
        const baseImpGuardada = Number(rc.baseImponible) || 0;
        const baseDesdeIva = r2(iv / 0.16);
        const residuoExento = r2(tot - baseDesdeIva - iv);
        if (baseImpGuardada > 0 && Math.abs(baseImpGuardada * 0.16 - iv) <= 0.50) {
          // Si trae baseImponible explícita que cuadra al 16% con el IVA, el resto hasta (tot - iv) es Multa Exenta
          sub = r2(baseImpGuardada);
          ex = Math.max(0, r2(tot - sub - iv));
        } else if (Math.abs(subRaw - tot) <= 0.05 && Math.abs(residuoExento) <= 0.50) {
          // Caso donde subTotal guardó el total con IVA incluido y sin multa
          sub = r2(tot - iv);
          ex = 0;
        } else if (subRaw + iv + exRaw > tot + 0.50 && exRaw > 0 && Math.abs((tot - iv - exRaw) * 0.16 - iv) <= 0.50) {
          // Caso donde subTotal guardó (Base + Multa) y exento también guardó Multa
          sub = r2(tot - iv - exRaw);
          ex = r2(exRaw);
        } else if (exRaw === 0 && residuoExento > 1.00 && subRaw > baseDesdeIva + 1.00) {
          // Caso de las 104 facturas comerciales con Multa Exenta sumada dentro de subTotal con exento = 0
          sub = baseDesdeIva;
          ex = Math.max(0, residuoExento);
        }
      }

      rcBase += sub;
      rcIva += iv;
      rcExento += ex;
      rcTotal += tot;
    });

    // No usar recibo_caja si era solo el comprobante de un abono parcial menor al total real de la factura SENIAT,
    // o si era un borrador "Pago en Verificación" con IVA = 0 sobre una factura comercial gravada
    const rcObsoletoFrenteAFactura =
      tieneFacturaFiscal &&
      ((esRcAbonoIncompleto && fdTotalOficial > rcTotal + 0.50) ||
        (rcIva === 0 && Number(det?.iva_monto || 0) > 0));

    if (rcTotal > 0 && !rcObsoletoFrenteAFactura) {
      const codsPago = codigosDePago(det, p);
      const esAgenteRet =
        det?.agente_retencion === true ||
        Number(det?.monto_retencion_iva || det?.retencion_iva || 0) > 0 ||
        codsPago.some((c: string) => inmMap.get(String(c).trim().toUpperCase())?.agente_retencion === true);
      const retExplicita = Number(det?.monto_retencion_iva || det?.retencion_iva || 0) || 0;
      const retCalculada =
        retConocida > 0
          ? retConocida
          : retExplicita > 0
            ? retExplicita
            : (esAgenteRet && rcIva > 0 ? r2(rcIva * 0.75) : 0);
      return {
        base: r2(rcBase),
        iva: r2(rcIva),
        exento: r2(rcExento),
        total: r2(rcTotal),
        ret: r2(retCalculada),
      };
    }
  }

  try {
    const d = desglosarPago(p, inmMap);
    if (d.cuadra && d.lineas.length) {
      let base = 0, iva = 0, exento = 0, ret = 0;
      d.lineas.forEach(l => {
        ret += l.retencion;
        if (l.tipo === 'otro' && !l.esResidencial) { const b = l.base / 1.16; base += b; iva += l.base - b; return; }
        if (l.esResidencial) exento += l.base + l.multa;
        else { base += l.base; iva += l.iva; exento += l.multa; }
      });
      return { base: r2(base), iva: r2(iva), exento: r2(exento), total: r2(base + iva + exento), ret: r2(retConocida || ret) };
    }
  } catch { /* respaldo abajo */ }
  const cods = codigosDePago(det);
  const inms = cods.map(c => inmMap.get(c)).filter(Boolean);
  const comercial = inms.length ? inms.some((i: any) => !isResidencialInm(i)) : esContribuyente(p.identidad);
  // Para facturas completas (no abonos ni sub-pagos), usar el monto del documento/factura sin incluir sobrepagos bancarios (saldo_favor)
  const montoDocNeto = (!det?.es_abono && !det?.es_pago_adicional)
    ? (Number(det?.monto_neto_factura || det?.total_seleccionado || det?.monto_factura || det?.montoTotal || monto) || monto)
    : monto;
  if (!comercial) return { base: 0, iva: 0, exento: r2(montoDocNeto), total: r2(montoDocNeto), ret: 0 };
  const bruto = (det?.monto_factura && !det?.es_abono && !det?.es_pago_adicional && Number(det.monto_factura) >= montoDocNeto)
    ? Number(det.monto_factura)
    : montoDocNeto + (retConocida || 0);
  const base = r2(bruto / 1.16);
  return { base, iva: r2(bruto - base), exento: 0, total: r2(bruto), ret: r2(retConocida || 0) };
}

export const generarLibroVentas = async (pagosFiltrados: any[], contribuyentes: any[], tipo: 'Diario' | 'Semanal' | 'Mensual', fechaInicio: string, fechaFin: string) => {
  const fIni = String(fechaInicio || '').slice(0, 10);
  const fFin = String(fechaFin || '').slice(0, 10);

  // Asegurar la carga completa de pagos_reportados del período en horario Caracas (-04:00),
  // incluyendo pagos Anulados o Rechazados que posean factura fiscal o nota de crédito,
  // para que el Libro de Ventas coincida 100% con Facturación Electrónica sin importar desde qué vista se invoque.
  let basePagos = pagosFiltrados;
  if (/^\d{4}-\d{2}-\d{2}$/.test(fIni) && /^\d{4}-\d{2}-\d{2}$/.test(fFin)) {
    try {
      // Ampliar ventana de consulta +-7 días sobre created_at para capturar facturas cuya Fecha Doc. (fecha_emision)
      // cae dentro de [fIni, fFin] aunque el pago se haya registrado días antes/después; luego se filtra estrictamente por fechaEmisionDoc.
      const dIniBuf = new Date(`${fIni}T00:00:00.000-04:00`);
      dIniBuf.setUTCDate(dIniBuf.getUTCDate() - 7);
      const dFinBuf = new Date(`${fFin}T23:59:59.999-04:00`);
      dFinBuf.setUTCDate(dFinBuf.getUTCDate() + 7);
      const desdeIso = dIniBuf.toISOString();
      const hastaIso = dFinBuf.toISOString();
      const fetched: any[] = await fetchAllPaginated(
        (from, to) =>
          supabase
            .from('pagos_reportados')
            .select('*')
            .gte('created_at', desdeIso)
            .lte('created_at', hastaIso)
            .order('created_at', { ascending: true })
            .order('id', { ascending: true })
            .range(from, to),
        { throwOnError: true }
      );
      // También incluir facturas emitidas dentro de [fIni, fFin] cuyo created_at sea anterior a la ventana +-7 días (paginado completo con reintentos)
      try {
        const extraOrLV = fIni === fFin
          ? `detalles->>fecha_emision_override.eq.${fIni},detalles->factura_digital->>fecha_emision.ilike.${fIni}*`
          : `and(detalles->>fecha_emision_override.gte.${fIni},detalles->>fecha_emision_override.lte.${fFin}),and(detalles->factura_digital->>fecha_emision.gte.${fIni},detalles->factura_digital->>fecha_emision.lte.${fFin}T23:59:59)`;
        const seenLV = new Set(fetched.map((r: any) => String(r.id)));
        const extraRows = await fetchAllPaginated(
          (from, to) =>
            supabase
              .from('pagos_reportados')
              .select('*')
              .not('estado', 'in', '(Reversado,Condonado)')
              .or(extraOrLV)
              .order('id', { ascending: true })
              .range(from, to)
        );
        extraRows.forEach((r: any) => {
          if (!seenLV.has(String(r.id))) {
            fetched.push(r);
            seenLV.add(String(r.id));
          }
        });
      } catch {}

      if (fetched.length > 0) {
        basePagos = fetched;
      }
    } catch (e) {
      console.warn('Fallback a pagosFiltrados en generarLibroVentas:', e);
    }
  }

  if (basePagos.length === 0) {
    alert('No hay pagos para exportar.');
    return;
  }

  // Retenciones por pago vinculado
  const retPorPago = new Map<string, { monto: number; ref: string; fecha: string }>();
  basePagos.filter(esRetencion).forEach(p => {
    const d = parseDet(p);
    if (d.pago_vinculado) retPorPago.set(String(d.pago_vinculado), { monto: Number(p.monto) || 0, ref: String(p.referencia || ''), fecha: fechaISO(p.created_at) });
  });

  // Consultar auditoría y retenciones_iva para cruzar anulaciones, números de factura y comprobantes de retención SENIAT
  const mapaAnulacionesAudit = new Map<string, any>();
  const mapaComprobantesRetAudit = new Map<string, { comp: string; fecha: string }>();
  const retIvaById = new Map<string, any>();
  const retIvaByControl = new Map<string, any>();
  const retIvaByDoc = new Map<string, any>();
  const retIvaByRif = new Map<string, any[]>();
  const docByControlFromRet = new Map<string, string>();

  try {
    const [{ data: auditRows }, { data: retRows }] = await Promise.all([
      supabase
        .from('auditoria')
        .select('*')
        .or('accion.ilike.%anula%,accion.ilike.%retenci%')
        .order('created_at', { ascending: false }),
      supabase
        .from('retenciones_iva')
        .select('*')
        .order('created_at', { ascending: false }),
    ]);

    if (Array.isArray(retRows)) {
      retRows.forEach((r: any) => {
        if (r.id) retIvaById.set(String(r.id), r);
        const ctrl = String(r.factura_control || '').trim();
        const cod = String(r.codigo_retencion || '').trim();
        const docNum = /^FAC-/i.test(cod) ? cod.replace(/^FAC-/i, '').trim() : '';
        if (ctrl) {
          if (!retIvaByControl.has(ctrl)) retIvaByControl.set(ctrl, r);
          if (docNum && !docByControlFromRet.has(ctrl)) docByControlFromRet.set(ctrl, docNum);
        }
        if (docNum && !retIvaByDoc.has(docNum)) {
          retIvaByDoc.set(docNum, r);
        }
        const rifKey = cleanId(r.contribuyente_rif);
        if (rifKey) {
          if (!retIvaByRif.has(rifKey)) retIvaByRif.set(rifKey, []);
          retIvaByRif.get(rifKey)!.push(r);
        }
      });
    }

    if (Array.isArray(auditRows)) {
      auditRows.forEach((a: any) => {
        const d = typeof a.detalles === 'string' ? JSON.parse(a.detalles || '{}') : (a.detalles || {});
        const pid = d.pago_id || d.pagoId;
        const fac = d.factura ? String(d.factura) : null;
        
        // Mapear anulaciones
        if (/anula/i.test(a.accion || '')) {
          if (pid && !mapaAnulacionesAudit.has(pid)) {
            mapaAnulacionesAudit.set(pid, {
              fecha_anulacion: a.created_at,
              numero_factura: d.numero_factura || d.numeroFactura || null,
              numero_nota_credito: d.numero_nota_credito || d.numeroNotaCredito || 'NC-001',
            });
          }
        }

        // Mapear comprobantes de retención oficiales SENIAT
        const comp = d.comprobante || d.nro_comprobante || d.numero_comprobante;
        if (comp) {
          const compClean = String(comp).trim();
          const fechaRet = (d.fecha_comprobante || a.created_at || '').slice(0, 10);
          if (pid && !mapaComprobantesRetAudit.has(pid)) {
            mapaComprobantesRetAudit.set(pid, { comp: compClean, fecha: fechaRet });
          }
          if (fac && !mapaComprobantesRetAudit.has(fac)) {
            mapaComprobantesRetAudit.set(fac, { comp: compClean, fecha: fechaRet });
          }
        }
      });
    }
  } catch (errAudit) {
    console.warn('No se pudo cargar auditoría/retenciones:', errAudit);
  }

  const esPreviaValidaFiscal = (prev: any): boolean => {
    if (!prev || typeof prev !== 'object') return false;
    if (String(prev.url || '').includes('democonsulta.thefactoryhka.com.ve')) return false;
    if (prev.nota_descarte || String(prev?.raw_response?.codigo || '') === '201') return false;
    const docPrev = String(prev?.numero_documento || prev?.tfhka_seq || '').trim();
    const ctrlPrev = String(prev?.numero_control || '').trim();
    if (!docPrev && !ctrlPrev) return false;
    if (!docPrev && /^00-[0-9A-F]{8}$/i.test(ctrlPrev)) return false;
    return Boolean(prev.emitida || docPrev || ctrlPrev || prev.anulada || prev.nota_credito);
  };

  const ventasBase = basePagos
    .filter(p => {
      if (esRetencion(p)) return false;
      const det = parseDet(p);
      const esHijoSecundario = Boolean(
        (det.pago_principal_id && det.pago_principal_id !== p.id) ||
        det.factura_digital?.es_pago_adicional === true ||
        det.factura_digital?.es_copia_integrada === true
      );
      if (esHijoSecundario) return false;
      const fd = det.factura_digital;
      const infoAudit = mapaAnulacionesAudit.get(String(p.id));
      const ncFiscalReal = Boolean(
        (fd?.nota_credito && !fd.nota_credito.manual && fd.nota_credito.numero_documento !== 'ANULADA-MANUAL') ||
        (det.nota_credito_digital && !det.nota_credito_digital.manual)
      );
      const tieneDocFiscal = Boolean(fd?.emitida || fd?.numero_documento || fd?.numero_control || ncFiscalReal || infoAudit?.numero_factura);
      const esAnuladaAudit = Boolean(infoAudit && tieneDocFiscal);
      const previasValidas = Array.isArray(det.facturas_digitales_previas)
        ? det.facturas_digitales_previas.filter(esPreviaValidaFiscal)
        : [];
      const tienePrevias = previasValidas.length > 0;

      // Requisito: En el Libro de Ventas van todas las operaciones que tengan Factura Digital emitida o anulada/rechazada con número fiscal
      return Boolean(
        esAnuladaAudit ||
        tienePrevias ||
        ncFiscalReal ||
        (fd && (fd.emitida || fd.numero_documento || fd.numero_control || ncFiscalReal || ((fd.anulada || fd.rechazada) && tieneDocFiscal))) ||
        (/anulad|rechaz/i.test(String(p.estado || '')) && tieneDocFiscal)
      );
    });

  // Expandir también las facturas anuladas previas (facturas_digitales_previas) que fueron reemplazadas por una reemisión.
  // Se conserva created_at del pago original para que el día de cobro coincida 100% con Facturación Electrónica y con los reportes diarios/mensuales.
  const docsYaIncluidos = new Set<string>();
  const ventas: any[] = [];

  ventasBase.forEach(p => {
    const det = parseDet(p);
    const fd = det.factura_digital || {};
    const previas = Array.isArray(det.facturas_digitales_previas)
      ? det.facturas_digitales_previas.filter(esPreviaValidaFiscal)
      : [];

    const docActual = String(fd.numero_documento || '').trim();
    const ctrlActual = String(fd.numero_control || '').trim();
    const infoAudit = mapaAnulacionesAudit.get(String(p.id));
    const ncFiscalActual = Boolean(
      (fd?.nota_credito && !fd.nota_credito.manual && fd.nota_credito.numero_documento !== 'ANULADA-MANUAL') ||
      (det.nota_credito_digital && !det.nota_credito_digital.manual)
    );
    if (docActual || ctrlActual || fd.emitida || ncFiscalActual || infoAudit?.numero_factura) {
      const fDocActual = fechaEmisionDoc(p, det);
      const enRangoActual = !(fIni && fFin && fDocActual && (fDocActual < fIni || fDocActual > fFin));
      if (enRangoActual) {
        const keyActual = `${docActual}::${ctrlActual}`;
        if (!(docActual || ctrlActual) || !docsYaIncluidos.has(keyActual)) {
          if (docActual || ctrlActual) docsYaIncluidos.add(keyActual);
          ventas.push(p);
        }
      }
    }

    previas.forEach((prev: any, idxPrev: number) => {
      const docPrev = String(prev?.numero_documento || prev?.tfhka_seq || '').trim();
      const ctrlPrev = String(prev?.numero_control || '').trim();
      const keyPrev = `${docPrev}::${ctrlPrev}`;
      if (docsYaIncluidos.has(keyPrev)) return;

      const prevRow = {
        ...p,
        id: `${p.id}_prev_${idxPrev}`,
        _pagoOriginalId: p.id,
        estado: 'Anulado',
        created_at: p.created_at,
        detalles: {
          ...det,
          ...(prev?.monto_total ? { monto_factura: prev.monto_total } : {}),
          factura_digital: {
            ...prev,
            anulada: true,
            nota_credito: prev?.nota_credito || det.nota_credito_digital || { numero_documento: 'ANULADA-REEMITIDA' },
          },
        },
      };
      const fDocPrev = fechaEmisionDoc(prevRow, prevRow.detalles);
      if (fIni && fFin && fDocPrev && (fDocPrev < fIni || fDocPrev > fFin)) {
        return;
      }
      docsYaIncluidos.add(keyPrev);
      ventas.push(prevRow);
    });
  });

  ventas.sort((a, b) => {
    const fa = fechaEmisionDoc(a);
    const fb = fechaEmisionDoc(b);
    return fa !== fb ? fa.localeCompare(fb) : String(a.created_at).localeCompare(String(b.created_at));
  });

  // Inmuebles de los pagos (para el desglose fiscal)
  const inmMap = await cargarInmMapPagos(ventas);

  const nombreDe = (id: string, det: any, p?: any) => {
    const cods = codigosDePago(det, p);
    const cod0 = cods[0] ? String(cods[0]).trim().toUpperCase() : '';
    const inm = cod0 ? inmMap.get(cod0) : null;
    const detNombre =
      (det?.contribuyente_nombre && det.contribuyente_nombre !== id ? det.contribuyente_nombre : '') ||
      (det?.contribuyente && det.contribuyente !== id ? det.contribuyente : '');
    const fdRazon = det?.factura_digital?.razon_social && det.factura_digital.razon_social !== id ? det.factura_digital.razon_social : '';
    const c = contribuyentes.find((x: any) => cleanId(x.Identidad || x.identidad) === cleanId(id));
    const raw =
      (det?.historial_edicion_fiscal && detNombre ? detNombre : '') ||
      fdRazon ||
      inm?.contribuyente ||
      detNombre ||
      det?.recibo_caja?.[0]?.razonSocial ||
      c?.Contribuyente ||
      id;
    return String(raw || '').replace(/^\d+\s*-\s*(?=[A-Za-z])/, '').trim();
  };

  const wb = new ExcelJS.Workbook();
  const wsRes = wb.addWorksheet('Resumen y Declaración');
  const ws = wb.addWorksheet('Libro de Ventas');

  // ── Hoja Libro de Ventas ──
  const headers = [
    'N° Op.', 'Fecha Doc.', 'N° RIF', 'Nombre o Razón Social', 'N° Planilla Export.', 'N° Factura / Doc.', 'N° Control',
    'N° Nota Débito', 'N° Nota Crédito', 'Tipo Transac.', 'N° Doc. Afectado', 'Total Ventas Con IVA', 'Ventas Exentas',
    'Ventas Exoneradas / No Sujetas', 'Base Imponible (Contribuyente)', '% Alícuota', 'Débito Fiscal (Contribuyente)',
    'Base Imponible (No Contribuyente)', '% Alícuota', 'Débito Fiscal (No Contribuyente)', 'IVA Retenido (Comprador)',
    'Fecha Comprobante Ret.', 'N° Comprobante Retención', 'IGTF Percibido (3%)',
  ];
  const n = headers.length;
  const per = (() => {
    const d = new Date(`${fIni}T12:00:00`);
    return isNaN(d.getTime()) ? '' : `${MESES[d.getMonth()].toUpperCase()} ${d.getFullYear()}`;
  })();
  [7, 11, 16, 34, 12, 14, 12, 11, 11, 9, 12, 15, 13, 14, 15, 8, 14, 15, 8, 14, 14, 13, 18, 12].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  for (let r = 1; r <= 4; r++) {
    ws.getRow(r).height = 18;
  }
  const titulo = (row: number, txt: string, size = 11.5, color = 'FF000000') => {
    ws.mergeCells(row, 4, row, 14);
    const c = ws.getCell(row, 4);
    c.value = txt;
    c.font = { name: 'Arial', size, bold: true, color: { argb: color } };
    c.alignment = { horizontal: 'center', vertical: 'middle' };
  };
  const addLogoToSheet = (targetWs: any, base64Str: string, colFrom: number, rowFrom: number, width: number, height: number) => {
    try {
      if (!base64Str) return;
      const base64Data = base64Str.split(',')[1] || base64Str;
      const imageId = wb.addImage({ base64: base64Data, extension: 'png' });
      targetWs.addImage(imageId, {
        tl: { col: colFrom, row: rowFrom },
        ext: { width, height }
      });
    } catch (e) {
      console.warn('No se pudo incrustar logo en Libro de Ventas:', e);
    }
  };
  addLogoToSheet(ws, (logos as any).instituto || logos.alcaldia, 0.25, 0.15, 160, 54);
  addLogoToSheet(ws, logos.iamec, 14.3, 0.2, 160, 49);

  titulo(1, 'REPÚBLICA BOLIVARIANA DE VENEZUELA - ESTADO CARABOBO', 10.5);
  titulo(2, ORGANISMO, 11.5);
  titulo(3, `LIBRO DE VENTAS E INGRESOS POR SERVICIO DE ASEO URBANO${tipo === 'Mensual' && per ? ' - ' + per : ''}`, 11.5, 'FF1F4E78');
  titulo(4, `RIF: ${RIF_IAMEC}   |   Período: ${dmy(fIni)} al ${dmy(fFin)}`, 9.5, 'FF334155');

  const hr = ws.getRow(6);
  headers.forEach((h, i) => {
    const c = hr.getCell(i + 1);
    c.value = h;
    c.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 9 };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E78' } };
    c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    c.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
  });
  hr.height = 42;

  const T = { total: 0, exento: 0, exon: 0, baseC: 0, ivaC: 0, baseN: 0, ivaN: 0, ret: 0, igtf: 0 };
  let facturas = 0;
  let facturasAnuladasCount = 0;
  const usuariosRes = new Set<string>();
  const usuariosCom = new Set<string>();
  let rowIdx = 7;

  ventas.forEach((p, i) => {
    const det = parseDet(p);
    const contrib = esContribuyente(p.identidad);
    const lookupId = String(p._pagoOriginalId || p.id);
    const ret = retPorPago.get(lookupId);
    const m = montosPago(p, det, inmMap, r2(ret?.monto ?? Number(det.monto_retencion_iva || 0)));
    const retMonto = m.ret;
    const fd = det.factura_digital || {};
    const rawAudit = !p._pagoOriginalId ? mapaAnulacionesAudit.get(String(p.id)) : null;
    // Si la factura actual fue reemitida y está activa (no anulada), un registro viejo de auditoría de una factura previa no debe marcarla como anulada
    const auditAplicaActual = Boolean(
      rawAudit &&
      !(
        fd.emitida &&
        !fd.anulada &&
        !fd.rechazada &&
        !fd.nota_credito &&
        !det.nota_credito_digital &&
        p.estado === 'Aprobado' &&
        (!rawAudit.numero_factura || String(rawAudit.numero_factura).trim() !== String(fd.numero_documento || '').trim())
      )
    );
    const infoAudit = auditAplicaActual ? rawAudit : null;
    const ncFiscalRow = Boolean(
      (fd?.nota_credito && !fd.nota_credito.manual && fd.nota_credito.numero_documento !== 'ANULADA-MANUAL') ||
      (det.nota_credito_digital && !det.nota_credito_digital.manual)
    );
    const esAnulada = Boolean(
      infoAudit ||
      fd.anulada ||
      fd.rechazada ||
      ncFiscalRow ||
      /anulad|rechaz/i.test(String(p.estado || ''))
    );
    const ncInfo = fd.nota_credito || det.nota_credito_digital;
    
    // N° Factura / Doc (recuperando también desde retenciones_iva cuando una factura anulada perdió numero_documento)
    const ctrlStr = String(fd.numero_control || '').trim();
    const nroDoc =
      fd.numero_documento ||
      infoAudit?.numero_factura ||
      (ctrlStr ? docByControlFromRet.get(ctrlStr) : '') ||
      '';
    if (esAnulada) {
      facturasAnuladasCount++;
    } else {
      facturas++;
    }
    (m.iva > 0 ? usuariosCom : usuariosRes).add(String(p.identidad || ''));

    // Requisito 2 y 6: Tipo de Transacción según SENIAT (01-REG para regulares, 03-REG para anuladas/NC)
    const tipoTransac = esAnulada ? '03-REG' : '01-REG';
    const nroNotaCredito = esAnulada ? (ncInfo?.numero_documento || ncInfo?.tfhka_seq || infoAudit?.numero_nota_credito || (fd.rechazada ? 'ANULADA-CAJA' : 'NC-001')) : '';
    const nroDocAfectado = esAnulada ? (nroDoc || infoAudit?.numero_factura || '') : '';

    // Si está anulada, los montos en el libro fiscal se reflejan en negativo o en 0 según la NC
    const factorSigno = esAnulada ? -1 : 1;
    const totalVentas = r2(m.total * factorSigno);
    const exentoVentas = r2(m.exento * factorSigno);
    const baseC = contrib ? r2(m.base * factorSigno) : 0;
    const ivaC = contrib ? r2(m.iva * factorSigno) : 0;
    const baseN = contrib ? 0 : r2(m.base * factorSigno);
    const ivaN = contrib ? 0 : r2(m.iva * factorSigno);
    const retFiscal = esAnulada ? 0 : retMonto;

    // Buscar registro en retenciones_iva
    const retRow =
      (fd.retencion?.retencion_id ? retIvaById.get(String(fd.retencion.retencion_id)) : null) ||
      (ctrlStr ? retIvaByControl.get(ctrlStr) : null) ||
      (nroDoc ? retIvaByDoc.get(String(nroDoc).trim()) : null) ||
      (() => {
        const listRif = retIvaByRif.get(cleanId(p.identidad));
        if (!listRif || !listRif.length) return null;
        return listRif.find(r => Math.abs((Number(r.monto_retenido) || 0) - retMonto) < 5) || listRif[0];
      })();

    // Número y fecha de comprobante de retención
    const auditCompInfo = mapaComprobantesRetAudit.get(String(p.id)) || (nroDoc ? mapaComprobantesRetAudit.get(String(nroDoc)) : null);
    let compRetFinal = '';
    let fechaCompRetFinal = '';

    const esPlanillaValida = (s: string) => {
      if (!s) return false;
      const u = s.toUpperCase();
      if (u === 'CAJA' || u === 'COBRO CAJA' || u === 'PENDIENTE' || u === 'S/N' || u === 'N/A' || u.startsWith('RET-')) return false;
      return true;
    };

    if (retMonto > 0 || auditCompInfo || retRow) {
      const posiblesComprobantes = [
        auditCompInfo?.comp,
        retRow?.numero_planilla,
        det.comprobante_retencion,
        det.numero_comprobante_retencion,
        fd.retencion?.comprobante,
        fd.retencion?.numero_comprobante,
        fd.retencion?.comprobante_numero,
        ret?.ref,
      ];

      for (const cand of posiblesComprobantes) {
        if (!cand) continue;
        const candStr = String(cand).trim();
        if (esPlanillaValida(candStr)) {
          compRetFinal = candStr;
          break;
        }
      }

      // Fallback si solo existe código de retención o referencia interna
      if (!compRetFinal && retRow?.codigo_retencion) {
        compRetFinal = String(retRow.codigo_retencion).trim();
      } else if (!compRetFinal && ret?.ref) {
        compRetFinal = ret.ref;
      }

      fechaCompRetFinal = (
        auditCompInfo?.fecha ||
        (retRow?.fecha_planilla ? String(retRow.fecha_planilla).slice(0, 10) : '') ||
        det.fecha_comprobante_retencion ||
        fd.retencion?.fecha_comprobante ||
        ret?.fecha ||
        fechaEmisionDoc(p, det)
      );
    }

    const nroCompRet = esAnulada ? '' : compRetFinal;
    const fechaCompRet = esAnulada ? '' : fechaCompRetFinal;

    const vals: any[] = [
      i + 1, fechaEmisionDoc(p, det), p.identidad || '', nombreDe(p.identidad, det, p), '', nroDoc, fd.numero_control || '',
      '', nroNotaCredito, tipoTransac, nroDocAfectado, totalVentas, exentoVentas, 0,
      baseC, 0.16, ivaC,
      baseN, 0.16, ivaN,
      retFiscal, fechaCompRet, nroCompRet, 0,
    ];
    const row = ws.getRow(rowIdx++);
    vals.forEach((v, k) => {
      const c = row.getCell(k + 1);
      c.value = v;
      c.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      c.font = { size: 9 };
      if ([12, 13, 14, 15, 17, 18, 20, 21, 24].includes(k + 1)) c.numFmt = '#,##0.00;[Red]-#,##0.00;0.00';
      if ([16, 19].includes(k + 1)) c.numFmt = '0%';
    });
    if (!esAnulada) {
      T.total += totalVentas; T.exento += exentoVentas;
      if (contrib) { T.baseC += baseC; T.ivaC += ivaC; } else { T.baseN += baseN; T.ivaN += ivaN; }
      T.ret += retFiscal;
    }
  });

  const tot = ws.getRow(rowIdx);
  tot.getCell(1).value = 'TOTALES';
  const totVals: Record<number, number> = { 12: T.total, 13: T.exento, 14: T.exon, 15: T.baseC, 17: T.ivaC, 18: T.baseN, 20: T.ivaN, 21: T.ret, 24: T.igtf };
  for (let k = 1; k <= n; k++) {
    const c = tot.getCell(k);
    if (totVals[k] !== undefined) { c.value = r2(totVals[k]); c.numFmt = '#,##0.00'; }
    c.font = { bold: true, size: 9 };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE7E6E6' } };
    c.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
  }
  ws.views = [{ state: 'frozen', ySplit: 6 }];

  // ── Hoja Resumen y Declaración ──
  wsRes.getColumn(1).width = 68; wsRes.getColumn(2).width = 25; wsRes.getColumn(3).width = 25; wsRes.getColumn(4).width = 24;
  for (let r = 1; r <= 4; r++) {
    wsRes.getRow(r).height = 18;
  }
  addLogoToSheet(wsRes, (logos as any).instituto || logos.alcaldia, 0.05, 0.15, 135, 45);
  addLogoToSheet(wsRes, logos.iamec, 3.05, 0.18, 135, 42);

  const put = (r: number, vals: any[], opts: { bold?: boolean; fill?: string; fmt?: boolean } = {}) => {
    vals.forEach((v, k) => {
      const c = wsRes.getCell(r, k + 1);
      c.value = v;
      if (opts.bold) c.font = { bold: true };
      if (opts.fill) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: opts.fill } };
      if (opts.fmt && typeof v === 'number') c.numFmt = k === 3 ? '0.00%' : '#,##0.00';
      c.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
    });
  };
  wsRes.mergeCells('A1:C1'); wsRes.getCell('A1').value = 'REPÚBLICA BOLIVARIANA DE VENEZUELA - ESTADO CARABOBO'; wsRes.getCell('A1').font = { bold: true, size: 10 }; wsRes.getCell('A1').alignment = { horizontal: 'center', vertical: 'middle' };
  wsRes.mergeCells('A2:C2'); wsRes.getCell('A2').value = ORGANISMO; wsRes.getCell('A2').font = { bold: true, size: 10.5 }; wsRes.getCell('A2').alignment = { horizontal: 'center', vertical: 'middle' };
  wsRes.mergeCells('A3:C3'); wsRes.getCell('A3').value = 'RESUMEN DEL LIBRO DE VENTAS (DECLARACIÓN IVA)'; wsRes.getCell('A3').font = { bold: true, size: 11, color: { argb: 'FF1F4E78' } }; wsRes.getCell('A3').alignment = { horizontal: 'center', vertical: 'middle' };
  wsRes.mergeCells('A4:C4'); wsRes.getCell('A4').value = `RIF: ${RIF_IAMEC}   |   Período: ${dmy(fIni)} al ${dmy(fFin)}`; wsRes.getCell('A4').font = { bold: true, size: 9.5, color: { argb: 'FF334155' } }; wsRes.getCell('A4').alignment = { horizontal: 'center', vertical: 'middle' };

  put(6, ['DATOS GENERALES DE LA OFICINA DE RECAUDACIÓN', '', '', ''], { bold: true, fill: 'FFD9E1F2' });
  put(7, ['Organismo / Entidad: Oficina de Recaudación de Aseo Urbano - Naguanagua', 'RIF:', RIF_IAMEC, '']);
  put(8, [`Período Impositivo: ${per ? per + ' ' : ''}(${dmy(fIni)} al ${dmy(fFin)})`, 'Fecha de Elaboración:', dmy(fechaISO(new Date())), '']);
  put(9, ['Marco Normativo: Providencia SNAT/2025/000054 / L-IVA', 'Estatus del Período:', ventas.length ? 'CON OPERACIONES' : 'SIN OPERACIONES', '']);

  put(11, ['RESUMEN DE VENTAS Y DÉBITOS FISCALES', '', '', ''], { bold: true, fill: 'FFD9E1F2' });
  put(12, ['Concepto / Descripción del Rubro', 'Base Imponible (Bs.)', 'Débito Fiscal (Bs.)', '% Total'], { bold: true, fill: 'FF1F4E78' });
  for (let k = 1; k <= 4; k++) wsRes.getCell(12, k).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  const totalBase = T.exento + T.exon + T.baseC + T.baseN;
  const pct = (x: number) => (totalBase > 0 ? x / totalBase : 0);
  const rubros: [string, number, number][] = [
    ['Total Ventas Exportación', 0, 0],
    ['Total Ventas Internas No Gravadas (Exentas)', T.exento, 0],
    ['Total Ventas Internas No Gravadas (Exoneradas / No Sujetas)', T.exon, 0],
    ['Total Ventas Afectadas en Alícuota General (16%) - Contribuyentes', T.baseC, T.ivaC],
    ['Total Ventas Afectadas en Alícuota General (16%) - No Contribuyentes', T.baseN, T.ivaN],
    ['Total Ventas Afectadas en Alícuota Reducida (8%)', 0, 0],
    ['Total Ventas Afectadas en Alícuota General + Adicional (31%)', 0, 0],
  ];
  rubros.forEach((rb, k) => put(13 + k, [rb[0], r2(rb[1]), r2(rb[2]), pct(rb[1])], { fmt: true }));
  put(20, ['TOTAL DE VENTAS INTERNAS Y DÉBITOS FISCALES', r2(totalBase), r2(T.ivaC + T.ivaN), totalBase > 0 ? 1 : 0], { bold: true, fmt: true, fill: 'FFE7E6E6' });

  put(22, ['COMPLEMENTO DE RETENCIONES Y AJUSTES', '', '', ''], { bold: true, fill: 'FFD9E1F2' });
  put(23, ['Total IVA Retenido por Compradores (Soportes Recibidos)', r2(T.ret), '', ''], { fmt: true });
  put(24, ['Ajuste a los Débitos Fiscales de Períodos Anteriores', 0, '', ''], { fmt: true });
  put(25, ['Total General IVA Cobrado / Facturado en el Mes', r2(T.ivaC + T.ivaN), '', ''], { fmt: true });

  const anuladas = facturasAnuladasCount;
  put(27, ['ESTADÍSTICAS DEL PERÍODO', '', '', ''], { bold: true, fill: 'FFD9E1F2' });
  put(28, ['FACTURAS EMITIDAS (VIGENTES SENIAT)', facturas, '', '']);
  put(29, ['FACTURAS ANULADAS (NOTA DE CRÉDITO)', anuladas, '', '']);
  put(30, ['TOTAL FACTURAS GENERADAS (EMITIDAS + ANULADAS)', facturas + anuladas, '', '']);
  put(31, ['DOCUMENTOS (FACTURAS + RECIBOS) REGISTRADOS', ventas.length, '', '']);
  put(32, ['USUARIOS RESIDENCIALES ATENDIDOS INCLUYENDO CONDOMINIOS', usuariosRes.size, '', '']);
  put(33, ['USUARIOS COMERCIALES ATENDIDOS INCLUYENDO CENTROS COMERCIALES', usuariosCom.size, '', '']);
  put(35, ['Notas: Contribuyente = RIF J/G; No contribuyente = cédula V/E. Las retenciones de IVA se reflejan en la línea de su factura.', '', '', '']);

  const buffer = await wb.xlsx.writeBuffer();
  saveAs(new Blob([buffer]), `Libro_Ventas_${fIni}_${fFin}.xlsx`);
};
