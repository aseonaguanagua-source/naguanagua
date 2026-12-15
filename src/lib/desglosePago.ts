import { calcularDeudaInmueble, r2, PORCENTAJE_RETENCION_AGENTE } from './deudaMensual';
import { extraerCodigoInmueble, parseDetalles } from './documentoPago';
import { isResidencialInm } from './calculos';

/**
 * Desglose de un pago de Caja por período: base, IVA y multa de cada mes pagado, y multas sueltas (MULTA-*).
 * Se reconstruye con la deuda que el contribuyente tenía AL PAGAR (detalles.deuda_previa) y la tasa del pago,
 * usando la misma fórmula única de Caja (calcularDeudaInmueble).
 */

const MESES = ['ENERO', 'FEBRERO', 'MARZO', 'ABRIL', 'MAYO', 'JUNIO', 'JULIO', 'AGOSTO', 'SEPTIEMBRE', 'OCTUBRE', 'NOVIEMBRE', 'DICIEMBRE'];
const etiqueta = (d: Date) => `${MESES[d.getMonth()]} ${d.getFullYear()}`;

export interface LineaDesglose {
  codigo: string;
  /** "SEPTIEMBRE 2026" o "MULTA POR MORA" */
  periodo: string;
  tipo: 'mes' | 'multa' | 'otro';
  esResidencial: boolean;
  base: number;
  iva: number;
  multa: number;
  retencion: number;
  total: number;
}

export interface DesglosePago {
  lineas: LineaDesglose[];
  /** "DESDE AGOSTO 2026 HASTA SEPTIEMBRE 2026 (2 MESES)" */
  periodoTexto?: string;
  /** La suma del desglose coincide con el monto pagado (tolerancia de redondeo) */
  cuadra: boolean;
  totalCalculado: number;
  esAbono: boolean;
}

/** Fecha de referencia para reconstruir los meses de deuda_previa en hora de Venezuela (mediodía).
 * Prioriza deuda_previa_at / fecha_conciliado / recibo_caja_at porque deuda_previa.meses_deuda se capturó
 * en esa fecha (no en la fecha retroactiva del comprobante bancario cuando se carga un pago de un mes anterior). */
function fechaPagoVE(pago: any, det: any): Date {
  const snapIso = det?.deuda_previa_at || det?.fecha_conciliado || det?.recibo_caja_at;
  if (snapIso) {
    const tSnap = new Date(new Date(snapIso).getTime() - 4 * 3600 * 1000);
    if (!isNaN(tSnap.getTime())) {
      return new Date(tSnap.getUTCFullYear(), tSnap.getUTCMonth(), tSnap.getUTCDate(), 12, 0, 0);
    }
  }
  const iso = String(det?.fecha_transaccion || '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(y, m - 1, d, 12, 0, 0);
  }
  const t = new Date(new Date(pago.created_at).getTime() - 4 * 3600 * 1000);
  return new Date(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate(), 12, 0, 0);
}

/**
 * @param inmMap inmuebles por código (necesita: inmueble, tipo, clasificacion, actividad_principal, mmv_mes,
 *               cant_inmuebles, notas, agente_retencion, meses_deuda, multa_bs, deuda_congelada_bs)
 */
export function desglosarPago(pago: any, inmMap: Map<string, any>): DesglosePago {
  const det = parseDetalles(pago.detalles);
  const refs: string[] = Array.isArray(det.recibos) ? det.recibos : [];
  const montos: Record<string, any> = det.montos && typeof det.montos === 'object' ? det.montos : {};
  const tasa = parseFloat(String(det.tasa_bcv_original || det.recibo_caja?.[0]?.tasaBcv || det.tasa_bcv_aplicada || det.tasa_bcv || 0)) || 0;
  const monto = r2(parseFloat(String(pago.monto || 0)));
  const abonoPrevio = r2(parseFloat(String(det.abono_previo_descontado || 0)));
  const saldoUsado = r2(parseFloat(String(det.saldo_usado || det.descuento_saldo_favor || det.saldo_favor_usado || 0)));
  const retencionIva = r2(parseFloat(String(det.monto_retencion_iva || det.retencion_iva || 0)));
  const totalSel = r2(parseFloat(String(det.total_seleccionado || 0)));
  const montoFac = r2(parseFloat(String(det.monto_factura || det.montoTotal || 0)));
  const montoNetoRaw = r2(parseFloat(String(det.monto_neto_factura || 0)));
  const sumPagosAgr = Array.isArray(det.pagos_agregados) && det.pagos_agregados.length > 1
    ? r2(det.pagos_agregados.reduce((s: number, x: any) => s + (parseFloat(String(x?.monto || 0)) || 0), 0))
    : 0;
  const sumFormasPago = Array.isArray(det.formasPago) && det.formasPago.length > 1
    ? r2(det.formasPago.reduce((s: number, x: any) => s + (parseFloat(String(x?.monto || 0)) || 0), 0))
    : 0;
  const montoNeto = det.es_abono
    ? monto
    : totalSel > 0
      ? r2(totalSel - retencionIva)
      : (!det.es_pago_adicional && montoFac > 0 && (montoFac >= monto || abonoPrevio > 0 || saldoUsado > 0))
        ? r2(montoFac - retencionIva)
        : montoNetoRaw > 0
          ? ((abonoPrevio > 0 || saldoUsado > 0) && Math.abs(montoNetoRaw - monto) <= 1 ? r2(montoNetoRaw + abonoPrevio + saldoUsado) : montoNetoRaw)
          : Math.max(sumPagosAgr, sumFormasPago) > monto
            ? Math.max(sumPagosAgr, sumFormasPago)
            : r2(monto + abonoPrevio + saldoUsado);
  const hoy = fechaPagoVE(pago, det);
  const esAbono = !!det.es_abono;

  const previa = new Map<string, any>();
  (Array.isArray(det.deuda_previa) ? det.deuda_previa : []).forEach((d: any) => { if (d?.inmueble) previa.set(String(d.inmueble), d); });

  const lineas: LineaDesglose[] = [];
  const fechasMeses: Date[] = [];

  // Agrupar referencias por inmueble
  const porCodigo = new Map<string, string[]>();
  for (const ref of refs) {
    const cod = extraerCodigoInmueble(ref) || '__';
    if (!porCodigo.has(cod)) porCodigo.set(cod, []);
    porCodigo.get(cod)!.push(ref);
  }

  for (const [codigo, refsCod] of porCodigo) {
    const inmActual = inmMap.get(codigo);
    const prev = previa.get(codigo);
    const inm = { ...(inmActual || {}), ...(prev ? { meses_deuda: prev.meses_deuda, multa_bs: prev.multa_bs, deuda_congelada_bs: prev.deuda_congelada_bs } : {}) };
    const esRes = inmActual ? isResidencialInm(inmActual) : true;
    const retiene = !esRes && inmActual?.agente_retencion === true;

    // Multas sueltas (locales de condominio / condominios especiales)
    for (const ref of refsCod.filter(r => /^MULTA-/i.test(r))) {
      const m = r2(parseFloat(String(montos[ref] ?? 0)) || ((parseFloat(String(inm.multa_bs || 0)) || 0) + (parseFloat(String(inm.deuda_congelada_bs || 0)) || 0)));
      if (m > 0) lineas.push({ codigo, periodo: 'MULTA POR MORA', tipo: 'multa', esResidencial: esRes, base: 0, iva: 0, multa: m, retencion: 0, total: m });
    }

    // Meses históricos RECIB-HIST-{COD}-M{i}
    const hist = refsCod
      .map(r => ({ r, n: parseInt(r.match(/^RECIB-HIST-.+-M(\d+)$/i)?.[1] || '0') }))
      .filter(x => x.n > 0)
      .sort((a, b) => a.n - b.n);
    if (hist.length > 0 && inmActual) {
      // Meses que debía al pagar: snapshot; si no hay (pagos viejos), deuda actual + meses pagados (o abonados)
      const yaDesconto = pago.estado === 'Aprobado' || pago.estado === 'Conciliado' || Boolean(det?.fecha_conciliado);
      const maxHistIdx = hist[hist.length - 1].n;
      let total = parseInt(String(prev?.meses_deuda ?? '')) || 0;
      if (total > 0) {
        total = Math.max(total, maxHistIdx);
      } else {
        const deudaActual = parseInt(String(inmActual.meses_deuda || 0)) || 0;
        const ahoraVE = new Date(Date.now() - 4 * 3600 * 1000);
        const mesesPosterioresAlPago = Math.max(
          0,
          (ahoraVE.getUTCFullYear() - hoy.getFullYear()) * 12 + (ahoraVE.getUTCMonth() - hoy.getMonth())
        );
        const deudaRestanteAlPagar = Math.max(0, deudaActual - mesesPosterioresAlPago);
        total = yaDesconto
          ? Math.max(maxHistIdx, deudaRestanteAlPagar + (esAbono ? 0 : hist.length))
          : Math.max(maxHistIdx, deudaRestanteAlPagar);
      }
      const sel = esAbono ? [] : hist.filter(x => x.n <= total);
      const meses = sel.map((x, idx) => ({
        emision: new Date(hoy.getFullYear(), hoy.getMonth() - total + x.n - 1, 1, 12, 0, 0),
        esUltimo: !(idx < sel.length - 1) || x.n >= total,
      }));
      let tasaEfectiva = tasa;
      if (tasaEfectiva <= 0 && meses.length > 0 && porCodigo.size === 1) {
        const dUnit = calcularDeudaInmueble({ ...inm, multa_bs: 0, deuda_congelada_bs: 0 }, 1, meses, hoy);
        const sumUnit = dUnit.porMes.reduce((s, p) => {
          const ret = retiene ? r2(p.iva * PORCENTAJE_RETENCION_AGENTE) : 0;
          return s + (p.total - ret);
        }, 0);
        if (sumUnit > 0) {
          tasaEfectiva = (montoNeto > 0 ? montoNeto : monto) / sumUnit;
        }
      }
      if (meses.length > 0 && tasaEfectiva > 0) {
        const d = calcularDeudaInmueble(inm, tasaEfectiva, meses, hoy);
        const explicitPeriodosYm = Array.isArray(det.periodos)
          ? det.periodos.map((x: any) => String(x || '').trim()).filter((x: string) => /^\d{4}-\d{2}$/.test(x))
          : [];
        const usarPeriodosExplicitos = porCodigo.size === 1 && explicitPeriodosYm.length === d.porMes.length;
        d.porMes.forEach((p, i) => {
          let f = meses[i].emision as Date;
          if (usarPeriodosExplicitos) {
            const [ey, em] = explicitPeriodosYm[i].split('-').map(Number);
            if (ey > 2000 && em >= 1 && em <= 12) {
              f = new Date(ey, em - 1, 1, 12, 0, 0);
            }
          }
          fechasMeses.push(f);
          const ret = retiene ? r2(p.iva * PORCENTAJE_RETENCION_AGENTE) : 0;
          lineas.push({ codigo, periodo: etiqueta(f), tipo: 'mes', esResidencial: esRes, base: p.base, iva: p.iva, multa: p.multa, retencion: ret, total: r2(p.total - ret) });
        });
      } else if (esAbono) {
        // Abono: los meses cubiertos dependen del monto; se listan los meses adeudados en el período
        hist.slice(0, total).forEach(x => fechasMeses.push(new Date(hoy.getFullYear(), hoy.getMonth() - total + x.n - 1, 1, 12, 0, 0)));
      }
    }

    // Otras referencias (facturas formales CM-, E-, CONDO-, etc.) con monto guardado
    for (const ref of refsCod.filter(r => !/^MULTA-|^RECIB-HIST-/i.test(r))) {
      const m = r2(parseFloat(String(montos[ref] ?? 0)));
      if (m > 0) {
        let lblPeriodo = ref;
        if (/^CONDO-/i.test(ref)) {
          const perSet = new Set<string>();
          if (Array.isArray(det.condominio?.lineas)) {
            det.condominio.lineas.forEach((lc: any) => {
              (Array.isArray(lc?.periodos) ? lc.periodos : []).forEach((pStr: any) => {
                const match = String(pStr || '').match(/^(\d{4})-(\d{2})$/);
                if (match) {
                  const y = Number(match[1]);
                  const mo = Number(match[2]) - 1;
                  if (mo >= 0 && mo < 12) {
                    perSet.add(`${MESES[mo]} ${y}`);
                    fechasMeses.push(new Date(y, mo, 1, 12, 0, 0));
                  }
                }
              });
            });
          }
          if (perSet.size > 0) {
            lblPeriodo = Array.from(perSet).join(' - ');
          } else if (det.periodos_pagados || det.recibo_caja?.[0]?.periodo) {
            lblPeriodo = String(det.periodos_pagados || det.recibo_caja?.[0]?.periodo).toUpperCase();
          }
        }
        lineas.push({ codigo, periodo: lblPeriodo, tipo: 'otro', esResidencial: esRes, base: m, iva: 0, multa: 0, retencion: 0, total: m });
      }
    }
  }

  const multaExplicitaPago = r2(parseFloat(String(det.multa_bs || det.monto_multa || det.montoMulta || det.factura_digital?.retencion?.exento || 0)));
  const baseExplicitaPago = r2(parseFloat(String(det.base_imponible || det.monto_servicio || det.factura_digital?.retencion?.base_imponible || 0)));
  const ivaExplicitoPago = r2(parseFloat(String(det.iva_monto || det.factura_digital?.retencion?.iva_total || 0)));
  const sumMultaInicial = r2(lineas.reduce((s, l) => s + l.multa, 0));

  if (!esAbono && multaExplicitaPago > 0.05 && sumMultaInicial <= 0.05 && lineas.length > 0) {
    // El pago incluye una multa por mora cobrada explícitamente, pero los inmuebles fueron exonerados o marcados con multa 0 posteriormente.
    // Reconstruimos la multa en el primer mes (mora) de cada inmueble y ajustamos base/IVA/retención al desglose real de la factura.
    const sumBaseIni = r2(lineas.reduce((s, l) => s + l.base, 0));
    const targetBase = baseExplicitaPago > 0 ? baseExplicitaPago : r2(Math.max(0, (montoFac || totalSel || (monto + retencionIva)) - multaExplicitaPago) / 1.16);
    const targetIva = ivaExplicitoPago > 0 ? ivaExplicitoPago : r2(targetBase * 0.16);
    const factorBase = sumBaseIni > 0 && targetBase > 0 ? (targetBase / sumBaseIni) : 1;

    // Identificar las líneas candidatas a llevar la multa (primer mes de cada inmueble con >1 mes, o todas las líneas de mes si solo hay 1 mes)
    const porInmMes = new Map<string, LineaDesglose[]>();
    lineas.filter(l => l.tipo === 'mes').forEach(l => {
      if (!porInmMes.has(l.codigo)) porInmMes.set(l.codigo, []);
      porInmMes.get(l.codigo)!.push(l);
    });
    const lineasConMora: LineaDesglose[] = [];
    for (const [, ls] of porInmMes) {
      if (ls.length > 1) {
        for (let i = 0; i < ls.length - 1; i++) lineasConMora.push(ls[i]);
      } else if (ls.length === 1) {
        lineasConMora.push(ls[0]);
      }
    }
    const candidatasMora = lineasConMora.length > 0 ? lineasConMora : lineas;

    lineas.forEach(l => {
      l.base = r2(l.base * factorBase);
      l.iva = l.esResidencial ? 0 : r2(l.base * 0.16);
    });
    // Ajustar redondeo de base e IVA
    const diffBase = r2(targetBase - lineas.reduce((s, l) => s + l.base, 0));
    if (Math.abs(diffBase) > 0 && lineas.length > 0) {
      lineas[lineas.length - 1].base = r2(lineas[lineas.length - 1].base + diffBase);
    }
    const diffIva = r2(targetIva - lineas.reduce((s, l) => s + l.iva, 0));
    if (Math.abs(diffIva) > 0 && lineas.length > 0 && !lineas[lineas.length - 1].esResidencial) {
      lineas[lineas.length - 1].iva = r2(lineas[lineas.length - 1].iva + diffIva);
    }

    const sumBaseMora = r2(candidatasMora.reduce((s, l) => s + l.base, 0));
    if (sumBaseMora > 0) {
      candidatasMora.forEach(l => {
        l.multa = r2(multaExplicitaPago * (l.base / sumBaseMora));
      });
      const diffMulta = r2(multaExplicitaPago - candidatasMora.reduce((s, l) => s + l.multa, 0));
      if (Math.abs(diffMulta) > 0) {
        candidatasMora[candidatasMora.length - 1].multa = r2(candidatasMora[candidatasMora.length - 1].multa + diffMulta);
      }
    }

    if (retencionIva > 0) {
      lineas.forEach(l => {
        l.retencion = l.iva > 0 ? r2(l.iva * PORCENTAJE_RETENCION_AGENTE) : 0;
      });
      const diffRet = r2(retencionIva - lineas.reduce((s, l) => s + l.retencion, 0));
      if (Math.abs(diffRet) > 0 && lineas.length > 0) {
        lineas[lineas.length - 1].retencion = r2(lineas[lineas.length - 1].retencion + diffRet);
      }
    }

    lineas.forEach(l => {
      l.total = r2(l.base + l.iva + l.multa - l.retencion);
    });
  }

  const totalCalculado = r2(lineas.reduce((s, l) => s + l.total, 0));
  const montoObjetivo = montoNeto > 0 ? montoNeto : monto;
  // Tolerancia: diferencias de redondeo/tasa (≤ 1% o Bs 1)
  const tol = Math.max(1, montoObjetivo * 0.01);
  let cuadra = !esAbono && lineas.length > 0 && Math.abs(totalCalculado - montoObjetivo) <= tol;
  if (!esAbono && lineas.length > 0 && totalCalculado > 0 && montoObjetivo > 0 && Math.abs(totalCalculado - montoObjetivo) > tol) {
    // Si la tasa o tarifa actual del inmueble cambió después del pago, escalar las líneas al monto histórico realmente pagado
    const factorHist = montoObjetivo / totalCalculado;
    lineas.forEach(l => {
      l.base = r2(l.base * factorHist);
      l.iva = r2(l.iva * factorHist);
      l.multa = r2(l.multa * factorHist);
      l.retencion = r2(l.retencion * factorHist);
      l.total = r2(l.base + l.iva + l.multa - l.retencion);
    });
    cuadra = true;
  }
  const sumaAjustada = r2(lineas.reduce((s, l) => s + l.total, 0));
  if (cuadra && sumaAjustada !== montoObjetivo && lineas.length > 0) {
    // Ajustar el redondeo en la última línea para que el recibo sume exactamente lo pagado
    const last = lineas[lineas.length - 1];
    const diff = r2(montoObjetivo - sumaAjustada);
    last.base = r2(last.base + diff);
    last.total = r2(last.total + diff);
  }

  const vistosMes = new Set<string>();
  const orden = [...fechasMeses]
    .sort((a, b) => a.getTime() - b.getTime())
    .filter(f => {
      const k = `${f.getFullYear()}-${f.getMonth()}`;
      if (vistosMes.has(k)) return false;
      vistosMes.add(k);
      return true;
    });

  const perExplicitoRaw = String(det.periodos_pagados || det.periodo || det.recibo_caja?.[0]?.periodo || '').trim().toUpperCase();
  const matchUnicoMes = perExplicitoRaw.match(/^(ENERO|FEBRERO|MARZO|ABRIL|MAYO|JUNIO|JULIO|AGOSTO|SEPTIEMBRE|OCTUBRE|NOVIEMBRE|DICIEMBRE)\s+(\d{4})$/);
  if (matchUnicoMes) {
    const etiquetaExplicita = `${matchUnicoMes[1]} ${matchUnicoMes[2]}`;
    const lineasMes = lineas.filter(l => l.tipo === 'mes');
    const codigosUnicos = new Set(lineasMes.map(l => l.codigo));
    if (lineasMes.length === codigosUnicos.size && lineasMes.length > 0) {
      lineas.forEach(l => {
        if (l.tipo === 'mes') l.periodo = etiquetaExplicita;
      });
      return { lineas, periodoTexto: etiquetaExplicita, cuadra, totalCalculado, esAbono };
    }
  }

  const periodoTexto = orden.length === 0 ? (perExplicitoRaw || undefined)
    : orden.length === 1 ? etiqueta(orden[0])
    : `DESDE ${etiqueta(orden[0])} HASTA ${etiqueta(orden[orden.length - 1])} (${orden.length} MESES)`;

  return { lineas, periodoTexto, cuadra, totalCalculado, esAbono };
}

/** Columnas de inmueble necesarias para desglosarPago. */
export const COLS_INMUEBLE_DESGLOSE =
  'inmueble, contribuyente, direccion, tipo, clasificacion, actividad_principal, mmv_mes, cant_inmuebles, notas, agente_retencion, meses_deuda, multa_bs, deuda_congelada_bs, correo_electronico, identidad, condominio_padre_id, padre_id';
