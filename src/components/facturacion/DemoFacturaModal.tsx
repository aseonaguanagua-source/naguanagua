'use client';
import React, { useRef, useState, useEffect } from 'react';
import { X, Printer, Send, ShieldCheck, AlertTriangle, QrCode } from 'lucide-react';
import { formatBs } from '@/lib/formatCurrency';
import { supabase } from '@/lib/supabase';
import { sanitizarDireccionFiscal } from '@/lib/formatters';
import { resolverConceptoPeriodoPago, resolverConceptoPeriodoMulta } from '@/lib/facturaPeriodoHelper';
import { extraerCodigoInmueble } from '@/lib/documentoPago';

interface DemoFacturaProps {
  isOpen: boolean;
  onClose: () => void;
  pago: any;
  onProcederEmitir?: (pago: any, totalOverride?: number, totalRef?: number) => void;
}

export function DemoFacturaModal({ isOpen, onClose, pago, onProcederEmitir }: DemoFacturaProps) {
  const printAreaRef = useRef<HTMLDivElement>(null);
  const [inmuebleDireccion, setInmuebleDireccion] = useState<string>('');
  const [inmuebleLicencia, setInmuebleLicencia] = useState<string>('');
  const [simulacionTFHKA, setSimulacionTFHKA] = useState<any>(null);
  const [cargandoSimulacion, setCargandoSimulacion] = useState<boolean>(false);
  const [fechaEditable, setFechaEditable] = useState<string>('');
  const [fechaPagoEditable, setFechaPagoEditable] = useState<string>('');
  const [guardandoFecha, setGuardandoFecha] = useState<boolean>(false);

  const det = pago?.detalles || {};
  const esRetencion = Boolean(
    pago?.conRetencion ||
    pago?.esRetencion ||
    det.conRetencion ||
    det.es_retencion ||
    det.agente_retencion ||
    (parseFloat(String(det.monto_retencion_iva || 0)) > 0)
  );

  const montoPagado = parseFloat(String(pago?.monto || det.montoTotal || 0));
  const sFavorRaw = parseFloat(String(det.saldo_a_favor_nuevo || det.monto_sobrante || det.saldo_favor || det.saldo_favor_generado || 0)) || 0;
  const sFavor = sFavorRaw > 0.05 ? sFavorRaw : 0;
  let retGuardada = parseFloat(String(det.monto_retencion_iva || det.retencion_iva || det.factura_digital?.retencion?.retenido || pago?.montoRetencion || 0)) || 0;
  const sFavorReal = (esRetencion && Math.abs(sFavor - retGuardada) < 0.05) ? 0 : sFavor;

  // Detección de Nota de Crédito (Saldo a Favor) aplicada en caja
  const saldoFavorUsado = (() => {
    let sf = parseFloat(String(
      det.saldo_usado ?? 
      det.descuentoSaldoFavor ?? 
      det.descuento_saldo_favor ?? 
      det.saldo_favor_usado ?? 
      det.nota_credito_usada ?? 
      det.monto_saldo_favor ?? 
      pago?.saldoUsado ?? 
      pago?.descuentoSaldoFavor ?? 
      0
    )) || 0;
    if (sf === 0 && (String(pago?.tipo || det.tipo || '').toLowerCase().includes('saldo a favor') || String(pago?.tipo || det.tipo || '').toLowerCase().includes('nota de credito'))) {
      return parseFloat(String(pago?.monto || det.montoTotal || 0)) || 0;
    }
    if (sf === 0 && Array.isArray(det.pagos_agregados)) {
      sf = det.pagos_agregados
        .filter((pa: any) => String(pa?.metodo || pa?.tipo || '').toLowerCase().includes('saldo a favor') || String(pa?.metodo || pa?.tipo || '').toLowerCase().includes('nota de credito'))
        .reduce((sum: number, pa: any) => sum + (parseFloat(String(pa.monto || 0)) || 0), 0);
    }
    if (sf === 0 && Array.isArray(det.formasPago)) {
      sf = det.formasPago
        .filter((fp: any) => String(fp?.descripcion || fp?.tipo || fp?.metodo || '').toLowerCase().includes('saldo a favor') || String(fp?.descripcion || fp?.tipo || fp?.metodo || '').toLowerCase().includes('nota de credito'))
        .reduce((sum: number, fp: any) => sum + (parseFloat(String(fp.monto || 0)) || 0), 0);
    }
    if (sf === 0 && det.monto_factura) {
      const mFactura = parseFloat(String(det.monto_factura)) || 0;
      const mPago = parseFloat(String(pago?.monto || det.montoTotal || 0)) || 0;
      const mRet = parseFloat(String(det.monto_retencion_iva || det.retencion_iva || 0)) || 0;
      const mAbono = parseFloat(String(det.abono_previo_descontado || 0)) || 0;
      const sumMulti = Array.isArray(det.formasPago) && det.formasPago.length > 1
        ? det.formasPago.reduce((s: number, fp: any) => s + (parseFloat(String(fp?.monto || 0)) || 0), 0)
        : (Array.isArray(det.pagos_agregados) && det.pagos_agregados.length > 1
            ? det.pagos_agregados.reduce((s: number, fp: any) => s + (parseFloat(String(fp?.monto || 0)) || 0), 0)
            : 0);
      const tieneMultiOAbono =
        mAbono > 0 ||
        sumMulti > mPago + 0.05 ||
        Boolean(det.abono_completado) ||
        (Array.isArray(det.pagos_integrados_ids) && det.pagos_integrados_ids.length > 0);
      if (!tieneMultiOAbono) {
        const sFavorGen = parseFloat(String(det.saldo_a_favor_nuevo || det.monto_sobrante || det.saldo_favor || 0)) || 0;
        const dif = Math.round((mFactura - mPago - mRet + (sFavorGen > 0 ? sFavorGen : 0)) * 100) / 100;
        if (dif > 0.05) {
          sf = dif;
        }
      }
    }
    return Math.round(sf * 100) / 100;
  })();

  let totalFactura = 0;
  let baseImponible = 0;
  let iva = 0;
  let retencionIva = 0;

  // Desglose exacto de los recibos emitidos en caja si existen
  let rcSubTotal = 0, rcIva = 0, rcExento = 0, rcTotal = 0, periodoRecibo = '';
  let tieneReciboCaja = false;
  if (det.recibo_caja) {
    try {
      const rc = typeof det.recibo_caja === 'string' ? JSON.parse(det.recibo_caja) : det.recibo_caja;
      if (Array.isArray(rc) && rc.length > 0) {
        tieneReciboCaja = true;
        rcSubTotal = parseFloat(rc.reduce((acc: number, r: any) => acc + (parseFloat(String(r.subTotal || 0)) || 0), 0).toFixed(2));
        rcIva = parseFloat(rc.reduce((acc: number, r: any) => acc + (parseFloat(String(r.iva || 0)) || 0), 0).toFixed(2));
        rcTotal = parseFloat(rc.reduce((acc: number, r: any) => acc + (parseFloat(String(r.total || 0)) || 0), 0).toFixed(2));
        periodoRecibo = rc[0]?.periodo || '';

        // 1. Revisar si el desglose de condominio indica explícitamente multas
        let multaCondo = 0;
        if (Array.isArray(det.condominio?.lineas)) {
          multaCondo = det.condominio.lineas.reduce((acc: number, l: any) => acc + (parseFloat(String(l?.multaBs || 0)) || 0), 0);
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
          rcExento = parseFloat(multaCondo.toFixed(2));
        } else if (sumaMultaConceptos > 0) {
          rcExento = parseFloat(sumaMultaConceptos.toFixed(2));
        } else if (!tieneConceptoAseo) {
          const exDirecto = parseFloat(rc.reduce((acc: number, r: any) => acc + (parseFloat(String(r.exento || 0)) || 0), 0).toFixed(2));
          if (exDirecto > 0 && Math.abs(exDirecto - rcTotal) > 0.05) {
            rcExento = exDirecto;
          }
        }
      }
    } catch(e) {}
  }

  let exento = 0;
  let multaCondoDirecta = 0;
  if (Array.isArray(det.condominio?.lineas)) {
    multaCondoDirecta = parseFloat(det.condominio.lineas.reduce((acc: number, l: any) => acc + (parseFloat(String(l?.multaBs || 0)) || 0), 0).toFixed(2));
  }
  const multaEnMontosHistDemo = (() => {
    const montosObj = det.montos;
    if (!montosObj || typeof montosObj !== 'object') return 0;
    const byCod = new Map<string, Array<{ idx: number; val: number }>>();
    for (const [k, v] of Object.entries(montosObj)) {
      const m = String(k).match(/^RECIB-HIST-([A-Z0-9]+)-M(\d+)$/i);
      if (m) {
        const cod = m[1].toUpperCase();
        const idx = parseInt(m[2], 10);
        if (!byCod.has(cod)) byCod.set(cod, []);
        byCod.get(cod)!.push({ idx, val: parseFloat(String(v || 0)) || 0 });
      }
    }
    let sumM = 0;
    for (const arr of byCod.values()) {
      if (arr.length < 2) continue;
      arr.sort((a, b) => a.idx - b.idx);
      const lastVal = arr[arr.length - 1].val;
      if (lastVal <= 0) continue;
      for (let i = 0; i < arr.length - 1; i++) {
        const diff = Math.round((arr[i].val - lastVal) * 100) / 100;
        if (diff > lastVal * 0.05 && diff < lastVal * 0.5) {
          sumM = Math.round((sumM + diff) * 100) / 100;
        }
      }
    }
    return sumM;
  })();

  const multaExplicitaDemo = parseFloat(String(det?.multa_bs || det?.monto_multa || det?.montoMulta || pago?.montoMulta || 0)) || 0;
  const recibosDemoArr = Array.isArray(det?.recibos) ? det.recibos : (Array.isArray(pago?.recibos) ? pago.recibos : []);
  const esExclusivoMultaDemo = Boolean(
    (recibosDemoArr.length > 0 && recibosDemoArr.every((r: any) => /^MULTA-/i.test(String(r)))) ||
    (Array.isArray(det?.condominio?.lineas) && det.condominio.lineas.length > 0 &&
      det.condominio.lineas.every((l: any) => (parseFloat(String(l?.aseoBs || 0)) || 0) <= 0) &&
      det.condominio.lineas.some((l: any) => (parseFloat(String(l?.multaBs || 0)) || 0) > 0))
  );
  const tieneBanderaSinMultaDemo = !esExclusivoMultaDemo && multaCondoDirecta <= 0.05 && multaExplicitaDemo <= 0.05 && Boolean(
    pago?.tieneMulta === false ||
    pago?.llevaMulta === false ||
    det?.llevaMulta === false ||
    det?.sin_multas === true ||
    det?.solo_aseo === true ||
    det?.incluir_multas === false ||
    (pago?.montoMulta !== undefined && parseFloat(String(pago.montoMulta)) <= 0) ||
    (det?.montoMulta !== undefined && det?.montoMulta !== null && String(det.montoMulta).trim() !== '' && parseFloat(String(det.montoMulta)) <= 0)
  );
  const tieneMultaEnMontosDemo = Boolean(
    det?.montos &&
    typeof det.montos === 'object' &&
    Object.entries(det.montos).some(([k, v]) => /^MULTA-/i.test(k) && (parseFloat(String(v || 0)) || 0) > 0.05)
  );
  const tieneMultaDpDemo = Boolean(
    Array.isArray(det?.deuda_previa) &&
    det.deuda_previa.some((dp: any) => (parseFloat(String(dp?.multa_bs || 0)) || 0) > 0.05)
  );
  const tieneEvidenciaMultaDemo = Boolean(
    esExclusivoMultaDemo ||
    multaCondoDirecta > 0.05 ||
    multaExplicitaDemo > 0.05 ||
    rcExento > 0.05 ||
    recibosDemoArr.some((r: any) => /^MULTA-/i.test(String(r))) ||
    tieneMultaEnMontosDemo ||
    (!tieneBanderaSinMultaDemo && (tieneMultaDpDemo || multaEnMontosHistDemo > 0.05))
  );

  const exentoPorRetencionDemo = (() => {
    if (tieneBanderaSinMultaDemo || !tieneEvidenciaMultaDemo) return null;
    if (!esRetencion || retGuardada <= 0) return null;
    const porcRetCalc = Number(pago?.porcentajeRetencion || det?.porcentaje_retencion || det?.porcentaje_retencion_iva || det?.factura_digital?.retencion?.porcentaje_retencion || 75) === 100 ? 100 : 75;
    const ivaReal = Math.round((retGuardada / (porcRetCalc / 100)) * 100) / 100;
    const baseReal = Math.round((ivaReal / 0.16) * 100) / 100;
    const gravadoReal = Math.round((baseReal + ivaReal) * 100) / 100;
    const totCand = parseFloat(String(det?.monto_factura || det?.total_seleccionado || pago?.monto || 0)) || 0;
    const totBruto = totCand >= gravadoReal - 1 ? totCand : Math.round(((montoPagado || 0) + retGuardada) * 100) / 100;
    if (totBruto <= 0) return null;
    const diffEx = Math.round((totBruto - gravadoReal) * 100) / 100;
    if (Math.abs(diffEx) <= 1.00) return 0;
    if (diffEx > 1.00 && diffEx < totBruto * 0.35) return diffEx;
    return null;
  })();

  const sinMultaActiva = tieneBanderaSinMultaDemo || !tieneEvidenciaMultaDemo || exentoPorRetencionDemo === 0;

  const inmsPagadosDemo = [...new Set([
    ...(Array.isArray(det?.recibos) ? det.recibos : []).map((r: string) => extraerCodigoInmueble(r)).filter(Boolean),
    det.codigo_inmueble,
    det.cod_inmueble
  ].filter(Boolean).map(x => String(x).trim().toUpperCase()))];
  const dpFiltradaDemo = Array.isArray(det?.deuda_previa)
    ? (inmsPagadosDemo.length > 0
        ? det.deuda_previa.filter((dp: any) => inmsPagadosDemo.includes(String(dp.inmueble || '').trim().toUpperCase()))
        : det.deuda_previa)
    : [];
  const rawSumaDpDemo = dpFiltradaDemo.reduce((acc: number, dp: any) => acc + (parseFloat(String(dp?.multa_bs || 0)) || 0), 0);
  const tieneMultiMesesDpDemo = dpFiltradaDemo.some((dp: any) => parseInt(String(dp?.meses_deuda || 1), 10) > 1);
  const candMultasDemo = [
    det?.monto_multa,
    det?.multa_bs,
    det?.montoMulta,
    pago?.montoMulta
  ].map(v => parseFloat(String(v || 0)) || 0).filter(v => v > 0);
  const multaDirectaDemo = candMultasDemo.find(v => !(tieneMultiMesesDpDemo && rawSumaDpDemo > 0 && Math.abs(v - rawSumaDpDemo) < 0.05)) || 0;

  if (sinMultaActiva) {
    rcExento = 0;
    exento = 0;
  } else if (exentoPorRetencionDemo !== null && exentoPorRetencionDemo > 0) {
    exento = exentoPorRetencionDemo;
  } else if (multaCondoDirecta > 0) {
    exento = multaCondoDirecta;
  } else if (multaDirectaDemo > 0) {
    exento = multaDirectaDemo;
  } else if (tieneReciboCaja) {
    exento = rcExento;
  } else {
    exento = 0;
    if (exento === 0 && dpFiltradaDemo.length > 0) {
      const recsUpper = (Array.isArray(det?.recibos) ? det.recibos : []).map((r: string) => String(r || '').trim().toUpperCase());
      const tieneHistRecs = recsUpper.some((r: string) => /^RECIB-HIST-.+-M\d+$/i.test(r));
      const refTotalDemo = parseFloat(String(det?.monto_factura || det?.total_seleccionado || pago?.monto || 0)) || 0;
      if (tieneHistRecs && refTotalDemo > 0) {
        let pesoGravado = 0;
        let pesoMulta = 0;
        let algunMesMultado = false;
        for (const dp of dpFiltradaDemo) {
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
          exento = Math.round((refTotalDemo * (pesoMulta / (pesoGravado + pesoMulta))) * 100) / 100;
        }
      }
      if (exento === 0) {
        exento = rawSumaDpDemo;
      }
    }
    if (exento === 0 && multaEnMontosHistDemo > 0) {
      exento = multaEnMontosHistDemo;
    }
  }

  const fdTotalGuardado = parseFloat(String(det.factura_digital?.retencion?.total || det.factura_digital?.monto_total || 0)) || 0;
  const mFacGuardadoRaw = parseFloat(String(det.monto_factura || 0)) || 0;
  const mNetoGuardadoRaw = parseFloat(String(det.monto_neto_factura || 0)) || 0;
  const mFacGuardado = (!esRetencion && montoPagado > 0 && mFacGuardadoRaw > 0 && Math.abs(montoPagado - mFacGuardadoRaw) <= 0.05)
    ? montoPagado
    : mFacGuardadoRaw;
  const mNetoGuardado = (!esRetencion && montoPagado > 0 && mNetoGuardadoRaw > 0 && Math.abs(montoPagado - mNetoGuardadoRaw) <= 0.05)
    ? montoPagado
    : mNetoGuardadoRaw;
  const netFromRetEst = retGuardada > 0 ? Math.round((retGuardada * 26 / 3) * 100) / 100 : 0;

  if (pago?.totalManual && parseFloat(String(pago.totalManual)) > 0) {
    totalFactura = parseFloat(String(pago.totalManual));
  } else if (fdTotalGuardado > 0 && (!esRetencion || retGuardada === 0 || fdTotalGuardado >= (retGuardada * 29 / 3) - 25 || fdTotalGuardado > montoPagado + 1)) {
    totalFactura = fdTotalGuardado;
  } else if (mFacGuardado > 0) {
    const esMFacNeto = esRetencion && retGuardada > 0 && (
      (mNetoGuardado > 0 && Math.abs(mFacGuardado - mNetoGuardado) < 1) ||
      (Math.abs(mFacGuardado - montoPagado) < 1 && Math.abs(mFacGuardado - netFromRetEst) < 25) ||
      (rcTotal > mFacGuardado + 1 && Math.abs(rcTotal - (mFacGuardado + retGuardada)) < 2)
    );
    totalFactura = esMFacNeto ? parseFloat((mFacGuardado + retGuardada + saldoFavorUsado).toFixed(2)) : mFacGuardado;
  } else if (rcTotal > 0) {
    const esNeto = esRetencion && retGuardada > 0 && (
      (mNetoGuardado > 0 && Math.abs(rcTotal - mNetoGuardado) < 1) ||
      (det.montoTotal && Math.abs(rcTotal - parseFloat(String(det.montoTotal))) < 1 && Math.abs(rcTotal - netFromRetEst) < 25) ||
      (Math.abs(rcTotal - montoPagado) < 1 && Math.abs(rcTotal - netFromRetEst) < 25) ||
      (det.total_seleccionado && parseFloat(String(det.total_seleccionado)) > rcTotal + 1)
    );
    totalFactura = esNeto ? parseFloat((rcTotal + retGuardada).toFixed(2)) : rcTotal;
    if (!esNeto) {
      const remGravado = Math.max(0, rcTotal - exento);
      if (remGravado <= 0.01) {
        baseImponible = 0;
        iva = 0;
      } else {
        baseImponible = rcSubTotal > 0 && rcSubTotal !== rcTotal && Math.abs((rcSubTotal + (rcIva || parseFloat((rcSubTotal * 0.16).toFixed(2))) + exento) - rcTotal) <= 0.05
          ? rcSubTotal
          : parseFloat((remGravado / 1.16).toFixed(2));
        iva = rcIva > 0 ? rcIva : parseFloat((remGravado - baseImponible).toFixed(2));
      }
    }
    exento = exento > 0 ? exento : rcExento;
  } else if (esRetencion) {
    // Para pagos con retención de IVA:
    // El total fiscal de la factura es el monto BRUTO con IVA (antes de deducir la retención)
    const montoFacturaNeto = mNetoGuardado;
    const totalSel = parseFloat(String(det.total_seleccionado || 0));
    const deudaSis = parseFloat(String(det.deuda_total_sistema || 0));

    if (montoFacturaNeto > 0 && retGuardada > 0) {
      totalFactura = parseFloat((montoFacturaNeto + retGuardada).toFixed(2));
    } else if (totalSel > 0) {
      totalFactura = totalSel;
    } else if (deudaSis > 0) {
      totalFactura = deudaSis;
    } else if (retGuardada > 0) {
      const netoCobradoDeuda = Math.max(0, montoPagado - sFavorReal) + saldoFavorUsado;
      totalFactura = parseFloat((netoCobradoDeuda + retGuardada).toFixed(2));
    } else {
      const netoCobradoDeuda = Math.max(0, montoPagado - sFavorReal) + saldoFavorUsado;
      const baseEst = (netoCobradoDeuda - exento) / 1.04;
      totalFactura = parseFloat((baseEst * 1.16 + exento).toFixed(2));
    }
  } else if (mNetoGuardado > 0) {
    totalFactura = mNetoGuardado;
  } else if (det.total_seleccionado && parseFloat(String(det.total_seleccionado)) > 0) {
    totalFactura = parseFloat(String(det.total_seleccionado));
  } else {
    totalFactura = Math.max(0, (montoPagado - sFavorReal) + saldoFavorUsado);
  }

  if (sinMultaActiva && !pago?.totalManual && !pago?.facturaEmitida && esRetencion && retGuardada > 0 && det?.montos && typeof det.montos === 'object') {
    const entriesSinMulta = Object.entries(det.montos).filter(([k]) => k.toLowerCase() !== 'total' && !/^MULTA-/i.test(k));
    if (entriesSinMulta.length > 0) {
      const sumRecs = Math.round(entriesSinMulta.reduce((s, [, v]) => s + (parseFloat(String(v || 0)) || 0), 0) * 100) / 100;
      const porcDemo = Number(pago?.porcentajeRetencion || det?.porcentaje_retencion || det?.porcentaje_retencion_iva || 75) === 100 ? 100 : 75;
      const gravPorRet = Math.round(((retGuardada / (porcDemo / 100)) * (1.16 / 0.16)) * 100) / 100;
      if (sumRecs > 0 && Math.abs(sumRecs - gravPorRet) <= 1.50 && totalFactura > sumRecs + 1.00) {
        totalFactura = sumRecs;
      }
    }
  }

  // Desglose fiscal sobre el Total de la Factura (si no vino directo de recibo_caja):
  if (baseImponible === 0 && totalFactura > 0) {
    baseImponible = parseFloat(((totalFactura - exento) / 1.16).toFixed(2));
    iva = parseFloat((totalFactura - exento - baseImponible).toFixed(2));
  }

  const porcRetDemo = (
    Number(det.porcentaje_retencion_iva) === 100 ||
    Number(det.porcentaje_retencion) === 100 ||
    Number(det.factura_digital?.retencion?.porcentaje_retencion) === 100 ||
    (retGuardada > 0 && iva > 0 && Math.abs(retGuardada - iva) <= 1.0)
  ) ? 100 : 75;

  if (esRetencion) {
    retencionIva = retGuardada > 0 ? retGuardada : parseFloat((iva * (porcRetDemo / 100)).toFixed(2));
  } else {
    retencionIva = 0;
  }

  // Monto registrado en la conciliación del pago bancario
  const montoConciliado = parseFloat(String(det.monto_conciliado || pago?.monto || det.montoTotal || 0)) || 0;
  const saldoFavorGenerado = parseFloat(String(det.saldo_a_favor_nuevo || det.monto_sobrante || det.saldo_favor || 0)) || 0;

  const esPagoSoloSaldoFavor = String(pago?.tipo || det.tipo || '').toLowerCase().includes('saldo a favor') || String(pago?.tipo || det.tipo || '').toLowerCase().includes('nota de credito');
  const montoNetoCobrado = esRetencion ? parseFloat((totalFactura - retencionIva).toFixed(2)) : totalFactura;
  const montoCajaCancelado = esPagoSoloSaldoFavor 
    ? 0 
    : Math.max(0, parseFloat((montoNetoCobrado - saldoFavorUsado).toFixed(2)));
  const montoCompletoCaja = parseFloat((montoCajaCancelado + saldoFavorUsado).toFixed(2));

  const fechaActual = new Date().toLocaleDateString('es-VE', {
    day: '2-digit', month: '2-digit', year: 'numeric'
  });
  const horaActual = new Date().toLocaleTimeString('es-VE', {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true
  });

  const yaEmitidaVigente = Boolean(pago?.facturaEmitida && !pago?.facturaAnulada);
  const rawFechaEmision = fechaEditable || pago?.fechaEmisionOverride || det?.fecha_emision_override || (yaEmitidaVigente ? (pago?.fechaEmision || det?.factura_digital?.fecha_emision) : '');
  const fechaEmisionDoc = rawFechaEmision
    ? (() => {
        const s = String(rawFechaEmision).trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
          const [y, m, d] = s.split('-');
          return `${d}/${m}/${y}`;
        }
        return new Date(s).toLocaleDateString('es-VE', { timeZone: 'America/Caracas', day: '2-digit', month: '2-digit', year: 'numeric' });
      })()
    : (simulacionTFHKA?.Encabezado?.IdentificacionDocumento?.FechaEmision || fechaActual);
  const rawFechaAsignacion = yaEmitidaVigente
    ? (det?.factura_digital?.raw_response?.resultado?.fechaAsignacionNumeroControl || det?.factura_digital?.fecha_asignacion || det?.factura_digital?.raw_response?.resultado?.fechaAsignacion || '')
    : '';
  const fechaAsignacionDoc = rawFechaAsignacion
    ? (() => {
        const s = String(rawFechaAsignacion).trim();
        if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) return s;
        if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
          const [y, m, d] = s.split('-');
          return `${d}/${m}/${y}`;
        }
        return new Date(s).toLocaleDateString('es-VE', { timeZone: 'America/Caracas', day: '2-digit', month: '2-digit', year: 'numeric' });
      })()
    : fechaActual;
  const horaEmisionDoc = pago?.fechaEmision
    ? new Date(pago.fechaEmision).toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true })
    : horaActual;

  const numeroDoc = pago?.numeroDocumento || pago?.numeroFactura || det?.factura_digital?.numero_documento || det.numero_documento || '00000XXX';
  const numeroCtrl = pago?.numeroControl || det?.factura_digital?.numero_control || det.numero_control || '00-00000XXX';

  const condoModoDemo = String(det.condominio_modo || det.modalidad_cobro || '').toLowerCase();
  const esCondoGlobal = (
    det.modo === 'CONDOMINIO' ||
    ['total', 'abono', 'completo', 'abono_locales'].includes(condoModoDemo) ||
    (!det.modo && !condoModoDemo && (det.isCondominio || det.es_condominio) && !det.condominio_hijos_pagados?.length)
  );

  const rawCod = esCondoGlobal
    ? (det.condominio?.codigo || (det.codigo_inmueble && !String(det.codigo_inmueble).startsWith('CONDO-') ? det.codigo_inmueble : '') || (det.cod_inmueble && !String(det.cod_inmueble).startsWith('CONDO-') ? det.cod_inmueble : '') || (det.recibos && det.recibos[0]) || '')
    : (
        det.condominio?.lineas?.[0]?.inmueble ||
        det.lineas?.[0]?.inmueble ||
        det.condominio_hijos_pagados?.[0]?.inmueble ||
        det.inmueble ||
        (det.codigo_inmueble && !String(det.codigo_inmueble).startsWith('CONDO-') ? det.codigo_inmueble : '') ||
        (det.cod_inmueble && !String(det.cod_inmueble).startsWith('CONDO-') ? det.cod_inmueble : '') ||
        (det.condominio?.codigo ? det.condominio.codigo : '') ||
        (det.recibos && det.recibos[0]) ||
        (pago?.inmuebles && pago.inmuebles[0]?.inmueble) ||
        ''
      );
  const inmuebleCod = (() => {
    if (!rawCod) return '';
    if (rawCod.startsWith('RECIB-HIST-')) return rawCod.replace('RECIB-HIST-', '').split('-')[0];
    if (rawCod.startsWith('CONDO-')) return rawCod.split('-')[1] || '';
    if (rawCod.startsWith('MULTA-')) return rawCod.replace('MULTA-', '').split('-')[0];
    return rawCod;
  })();
  const mesAseo = periodoRecibo || det.mes_aseo || (pago?.mesesServicio && pago.mesesServicio[0]) || 'Mes en Curso';
  const nombreReceptor = pago?.contribuyente || det.contribuyente || det.contribuyente_nombre || 'Contribuyente';
  const rifReceptor = pago?.identidad || det.identidad || '';
  const cajero = det.cajero || det.analista || 'Administrador';
  const banco = pago?.banco && pago.banco !== 'N/A' ? pago.banco : (det.banco && det.banco !== 'N/A' ? det.banco : 'Banesco');
  const referencia = pago?.referencia && pago.referencia !== 'N/A' ? pago.referencia : (det.referencia || 'N/A');
  const tipoPago = pago?.tipo || det.tipo || 'Transferencia';
  const pagoIdCorto = String(pago?.id || det.pagoId || '').slice(0, 8).toUpperCase();

  // Inicializar fecha editable al abrir el modal
  useEffect(() => {
    if (!isOpen || !pago) return;
    const fTxP = String(det?.fecha_transaccion || '').slice(0, 10);
    const fBancoP = String(det?.fecha_banco || '').slice(0, 10);
    const fIngP = String(det?.fecha_ingreso_caja || pago?.created_at || '').slice(0, 10);
    const fTxPreferida = (fBancoP && fTxP && fBancoP < fTxP && fTxP === fIngP) ? fBancoP : (fTxP || fBancoP);
    const rawPago = pago?.fechaPagoOverride || det?.fecha_pago_override || fTxPreferida || det?.formasPago?.[0]?.fecha || pago?.fecha || pago?.created_at || '';

    const raw = pago?.fechaEmisionOverride || det?.fecha_emision_override || (yaEmitidaVigente ? (pago?.fechaEmision || det?.factura_digital?.fecha_emision) : '') || fTxPreferida || rawPago || '';
    const s = String(raw).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
      setFechaEditable(s.slice(0, 10));
    } else if (s) {
      try {
        setFechaEditable(new Date(s).toLocaleDateString('en-CA', { timeZone: 'America/Caracas' }));
      } catch {
        setFechaEditable(new Date().toLocaleDateString('en-CA', { timeZone: 'America/Caracas' }));
      }
    } else {
      setFechaEditable(new Date().toLocaleDateString('en-CA', { timeZone: 'America/Caracas' }));
    }
    const sp = String(rawPago).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(sp)) {
      setFechaPagoEditable(sp.slice(0, 10));
    } else if (sp) {
      try {
        setFechaPagoEditable(new Date(sp).toLocaleDateString('en-CA', { timeZone: 'America/Caracas' }));
      } catch {
        setFechaPagoEditable('');
      }
    } else {
      setFechaPagoEditable('');
    }
  }, [isOpen, pago]);

  const handleGuardarFechaEnFactura = async (nuevaFecha: string) => {
    setFechaEditable(nuevaFecha);
    if (!pago?.id || !/^\d{4}-\d{2}-\d{2}$/.test(nuevaFecha)) return;
    setGuardandoFecha(true);
    try {
      await fetch('/api/admin/factura-digital/editar-pago', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pagoId: pago.pagoId || pago.id,
          fechaEmision: nuevaFecha,
          usuario: 'Administrador'
        })
      });
    } catch (e) {
      console.warn('Error guardando fecha de emisión/asignación:', e);
    } finally {
      setGuardandoFecha(false);
    }
  };

  const handleGuardarFechaPagoEnFactura = async (nuevaFechaPago: string) => {
    setFechaPagoEditable(nuevaFechaPago);
    if (!pago?.id || !/^\d{4}-\d{2}-\d{2}$/.test(nuevaFechaPago)) return;
    setGuardandoFecha(true);
    try {
      await fetch('/api/admin/factura-digital/editar-pago', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pagoId: pago.pagoId || pago.id,
          fechaTransaccion: nuevaFechaPago,
          usuario: 'Administrador'
        })
      });
    } catch (e) {
      console.warn('Error guardando fecha de transacción:', e);
    } finally {
      setGuardandoFecha(false);
    }
  };

  // Obtener dirección y licencia de la base de datos si no viene en el pago
  useEffect(() => {
    if (!isOpen) return;
    let cancel = false;

    async function loadInmuebleInfo() {
      try {
        let inm: any = null;
        if (inmuebleCod) {
          const { data } = await supabase
            .from('inmuebles')
            .select('direccion, licencia')
            .eq('inmueble', inmuebleCod)
            .maybeSingle();
          inm = data;
        }

        // Si no se encontró por código directo pero hay identidad y condominio
        if ((!inm || !inm.direccion || inm.direccion.trim() === '0 0') && rifReceptor && det.condominio?.codigo) {
          const { data: list } = await supabase
            .from('inmuebles')
            .select('direccion, licencia, condominio_padre_id')
            .eq('identidad', rifReceptor)
            .eq('condominio_padre_id', det.condominio.codigo)
            .limit(1);
          if (list && list.length > 0) inm = list[0];
        }

        // Si es un servicio especial / extraordinario (referencia SRV-)
        const srvRefs = Array.isArray(det.servicios) ? det.servicios : [];
        const esSrv = srvRefs.length > 0 || String(pago?.referencia || '').startsWith('SRV-');
        if ((!inm || !inm.direccion || inm.direccion.trim() === '0 0') && esSrv) {
          const srvRef = srvRefs[0] || pago?.referencia;
          if (srvRef) {
            const cleanRef = String(srvRef).trim();
            const { data: srvData } = await supabase
              .from('servicios_especiales')
              .select('direccion_evento, descripcion')
              .eq('referencia', cleanRef)
              .maybeSingle();
            if (srvData?.direccion_evento) {
              if (!cancel) setInmuebleDireccion(srvData.direccion_evento);
              return;
            }
          }
        }

        const esPagoPorLocal = Boolean(
          (det.modo === 'CONTRIBUYENTE' || det.condominio?.modalidad === 'INDIVIDUAL' || det.condominio_hijos_pagados?.length) &&
          det.modo !== 'CONDOMINIO'
        );

        // Si no es condominio global y tenemos el inmueble específico con dirección válida,
        // priorizamos la dirección del inmueble/local específico para no asignarle la dirección de otro inmueble del mismo titular
        const isValidInmDir = inm?.direccion && inm.direccion.trim() !== '0 0' && inm.direccion.trim().length > 3;
        if (!esCondoGlobal && isValidInmDir) {
          if (!cancel) {
            setInmuebleDireccion(inm.direccion);
            if (inm.licencia) setInmuebleLicencia(inm.licencia);
          }
          return;
        }

        // Prioridad 1 SENIAT general: Domicilio fiscal del contribuyente
        if (rifReceptor) {
          const { data: contData } = await supabase
            .from('contribuyentes')
            .select('direccion')
            .eq('identidad', rifReceptor)
            .maybeSingle();
          if (contData?.direccion && contData.direccion.trim() !== '0 0' && contData.direccion.trim().length > 3) {
            if (!cancel) {
              setInmuebleDireccion(contData.direccion);
              if (inm?.licencia) setInmuebleLicencia(inm.licencia);
            }
            return;
          }
        }

        if (!cancel && inm) {
          if (inm.direccion && inm.direccion.trim() !== '0 0') setInmuebleDireccion(inm.direccion);
          if (inm.licencia) setInmuebleLicencia(inm.licencia);
        }
      } catch (e) {
        console.warn('No se pudo cargar info complementaria del inmueble:', e);
      }
    }

    loadInmuebleInfo();
    return () => { cancel = true; };
  }, [isOpen, inmuebleCod, rifReceptor, det.condominio?.codigo]);

  // Simulación oficial directa desde el backend de emisión The Factory HKA (dryRun)
  useEffect(() => {
    if (!isOpen || !pago?.id) {
      setSimulacionTFHKA(null);
      return;
    }
    let cancel = false;
    setCargandoSimulacion(true);

    async function fetchSimulacion() {
      try {
        const res = await fetch('/api/admin/factura-digital/emitir', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            pagoId: pago.id,
            dryRun: true,
            enviarCorreo: false,
            identidad: pago.identidad || det.identidad,
            contribuyente: pago.contribuyente || det.contribuyente,
            direccionOverride: det.direccion || pago.direccion,
            referencia: pago.referencia || det.referencia,
            modulo: pago.modulo || det.modulo,
            concepto: det.concepto || pago.concepto,
            conceptoMultaOverride: det.conceptoMultaOverride || pago.conceptoMultaOverride || resolverConceptoPeriodoMulta({ ...pago, detalles: det }),
            montoServicio: det.montoServicio || pago.montoServicio,
            montoMulta: det.montoMulta !== undefined ? det.montoMulta : (pago.montoMulta !== undefined ? pago.montoMulta : det.multa_bs),
            llevaMulta: pago.llevaMulta !== undefined ? pago.llevaMulta : (det.llevaMulta !== undefined ? det.llevaMulta : (exento > 0)),
            esRetencion: pago.esRetencion ?? det.es_retencion ?? det.conRetencion ?? esRetencion,
            bancoOverride: det.banco || pago.banco,
            formaPagoOverride: det.tipo || pago.tipo,
            fechaEmisionOverride: fechaEditable || pago.fechaEmisionOverride || det.fecha_emision_override,
            fechaPagoOverride: fechaPagoEditable || pago.fechaPagoOverride || det.fecha_pago_override || det.fecha_transaccion,
            montoTotal: totalFactura || pago.monto || det.monto_factura || pago.montoTotal || det.montoTotal
          })
        });
        const d = await res.json();
        if (!cancel && d?.payload?.documentoElectronico) {
          setSimulacionTFHKA(d.payload.documentoElectronico);
        }
      } catch (err) {
        console.warn('No se pudo obtener simulación exacta de TFHKA:', err);
      } finally {
        if (!cancel) setCargandoSimulacion(false);
      }
    }

    fetchSimulacion();
    return () => { cancel = true; };
  }, [isOpen, pago, fechaEditable, fechaPagoEditable]);

  if (!isOpen || !pago) return null;

  const uNumFinal = esCondoGlobal
    ? null
    : (det.condominio?.lineas?.[0]?.numero || det.condominio_hijos_pagados?.[0]?.numero || null);

  const direccionFinal = simulacionTFHKA?.Comprador?.Direccion || sanitizarDireccionFiscal(
    inmuebleDireccion || det.direccion || det.recibo_caja?.[0]?.domicilioFiscal,
    {
      unidadNumero: uNumFinal,
      nombreCondo: det.condominio?.nombre,
      parentDir: det.condominio?.direccion
    }
  );
  const nombreReceptorFinal = simulacionTFHKA?.Comprador?.RazonSocial || nombreReceptor;
  const licenciaFinal = inmuebleLicencia || det.licencia || 'ACTIVIDAD ECONÓMICA GENERAL';
  const conceptoGeneralFinal = resolverConceptoPeriodoPago(pago);

  // Totales sincronizados con la factura ya emitida (inmutable) o con la simulación real de The Factory HKA
  const simTot = simulacionTFHKA?.Encabezado?.Totales;
  const fdBaseEmitida = parseFloat(String(det.factura_digital?.retencion?.base || det.base_imponible || 0)) || 0;
  const fdIvaEmitido = parseFloat(String(det.factura_digital?.retencion?.iva || det.iva_monto || 0)) || 0;
  const baseImponibleFinal = (yaEmitidaVigente && fdTotalGuardado > 0)
    ? (fdBaseEmitida > 0 ? fdBaseEmitida : baseImponible)
    : (simTot?.MontoGravadoTotal ? parseFloat(simTot.MontoGravadoTotal) : baseImponible);
  const ivaFinal = (yaEmitidaVigente && fdTotalGuardado > 0)
    ? (fdIvaEmitido > 0 ? fdIvaEmitido : iva)
    : (simTot?.TotalIVA ? parseFloat(simTot.TotalIVA) : iva);
  const exentoFinal = (yaEmitidaVigente && fdTotalGuardado > 0)
    ? exento
    : (simTot?.MontoExentoTotal ? parseFloat(simTot.MontoExentoTotal) : exento);
  const totalFacturaFinal = (yaEmitidaVigente && fdTotalGuardado > 0)
    ? fdTotalGuardado
    : (simTot?.TotalAPagar ? parseFloat(simTot.TotalAPagar) : totalFactura);

  const handlePrint = () => {
    const prevTitle = document.title;
    document.title = `Factura_TheFactoryHKA_${rifReceptor}_${numeroDoc}`;
    window.print();
    setTimeout(() => { document.title = prevTitle; }, 1000);
  };

  return (
    <div className="fixed inset-0 z-[70] bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4 overflow-y-auto animate-in fade-in duration-150">
      <style>{`
        @media print {
          body * {
            visibility: hidden;
          }
          .the-factory-paper, .the-factory-paper * {
            visibility: visible;
          }
          .the-factory-paper {
            position: absolute !important;
            top: 0 !important;
            left: 0 !important;
            width: 100% !important;
            max-width: 100% !important;
            box-shadow: none !important;
            border: none !important;
            padding: 10mm !important;
            margin: 0 !important;
            background: white !important;
          }
          .no-print {
            display: none !important;
          }
        }
      `}</style>

      <div className="bg-white rounded-2xl shadow-2xl max-w-4xl w-full max-h-[94vh] flex flex-col overflow-hidden border border-slate-300">
        {/* Barra superior de control (no imprimible) */}
        <div className="no-print px-5 py-3 bg-[#0d2a4a] text-white flex items-center justify-between border-b border-slate-700">
          <div className="flex items-center gap-3">
            <span className="p-1.5 bg-[#EB5424]/20 text-[#EB5424] rounded-lg border border-[#EB5424]/40">
              <ShieldCheck className="w-5 h-5" />
            </span>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="font-extrabold text-sm sm:text-base tracking-wide text-white">
                  {pago?.facturaEmitida && !pago?.facturaAnulada
                    ? 'Formato Oficial de Factura Digital — The Factory HKA'
                    : 'Demo y Formato Oficial — The Factory HKA'}
                </h3>
                <span className="text-[10px] uppercase font-mono px-2 py-0.5 rounded-full bg-amber-400 text-slate-950 font-black">
                  Providencia SNAT
                </span>
              </div>
              <p className="text-[11px] text-slate-300 font-medium">
                Plantilla exacta generada por el proveedor autorizado The Factory HKA Venezuela
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <div className="flex items-center gap-1.5 bg-slate-800/80 border border-slate-600 rounded-lg px-2.5 py-1">
              <span className="text-[10px] font-bold text-emerald-300 uppercase whitespace-nowrap">
                📅 Fecha Emisión:
              </span>
              <input
                type="date"
                value={fechaEditable}
                onChange={e => handleGuardarFechaEnFactura(e.target.value)}
                className="bg-slate-900 text-white border border-slate-600 rounded px-1.5 py-0.5 text-xs font-mono font-bold focus:outline-none focus:ring-1 focus:ring-emerald-400"
                title="Editar Fecha de Emisión de la Factura"
              />
            </div>
            <div className="flex items-center gap-1.5 bg-slate-800/80 border border-slate-600 rounded-lg px-2.5 py-1">
              <span className="text-[10px] font-bold text-amber-300 uppercase whitespace-nowrap">
                💳 Fecha Transacción:
              </span>
              <input
                type="date"
                value={fechaPagoEditable}
                onChange={e => handleGuardarFechaPagoEnFactura(e.target.value)}
                className="bg-slate-900 text-white border border-slate-600 rounded px-1.5 py-0.5 text-xs font-mono font-bold focus:outline-none focus:ring-1 focus:ring-amber-400"
                title="Editar Fecha del Pago / Transacción en Caja"
              />
              {guardandoFecha && <span className="text-[10px] text-amber-300 animate-pulse">Guardando...</span>}
            </div>
            {(pago?.facturaUrl || det?.factura_digital?.url || det?.factura_digital?.raw_response?.resultado?.urlConsulta) && !det?.usar_formato_sistema_pdf && (
              <a
                href={pago?.facturaUrl || det?.factura_digital?.url || det?.factura_digital?.raw_response?.resultado?.urlConsulta}
                target="_blank"
                rel="noreferrer"
                className="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold rounded-lg flex items-center gap-1.5 transition-colors shadow-xs"
                title="Abrir Factura Digital Real en The Factory HKA"
              >
                <span>📄 Ver PDF Real (Factory HKA)</span>
              </a>
            )}
            <button
              onClick={handlePrint}
              className="px-3.5 py-1.5 bg-[#EB5424] hover:bg-[#d4481c] text-white text-xs font-bold rounded-lg flex items-center gap-1.5 transition-colors shadow-xs cursor-pointer"
              title="Descargar en PDF o imprimir la vista previa"
            >
              <Printer className="w-4 h-4 text-white" />
              <span className="hidden sm:inline">Imprimir / PDF</span>
            </button>
            <button
              onClick={onClose}
              className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-white/10 transition-colors cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Hoja de Factura Oficial The Factory HKA (Imprimible y visual) */}
        <div className="flex-1 overflow-y-auto p-3 sm:p-6 bg-slate-200/70 flex justify-center">
          <div
            ref={printAreaRef}
            className="the-factory-paper bg-white w-full max-w-[820px] rounded-lg shadow-xl border border-slate-300 p-6 sm:p-9 text-slate-800 text-xs font-sans relative"
          >
            {/* Marca de agua institucional en el centro idéntica a la factura de Factory */}
            <div className="absolute inset-0 pointer-events-none flex items-center justify-center opacity-[0.05] select-none">
              <img
                src="/logos/IAMEC.png"
                alt="IAMEC Watermark"
                className="w-[420px] max-w-full grayscale"
              />
            </div>

            {/* ══ 1. ENCABEZADO INSTITUCIONAL IAMEC + METADATOS TFHKA ══ */}
            <div className="flex flex-col sm:flex-row justify-between items-start gap-4 pb-3">
              {/* Logo y datos del emisor oficial (IAMEC) */}
              <div className="space-y-0.5 max-w-[480px]">
                <img
                  src="/logos/IAMEC.png"
                  alt="IAMEC"
                  className="h-14 sm:h-16 object-contain"
                />
                <h1 className="text-[12px] sm:text-[13px] font-black text-[#1E3A8A] uppercase tracking-tight pt-1">
                  INSTITUTO AUTONOMO MUNICIPAL DE ECOSOCIALISMO NAGUANAGUA
                </h1>
                <p className="text-[11px] font-bold text-slate-800">
                  G-20008614-9
                </p>
                <p className="text-[8.5px] leading-snug text-slate-600 uppercase font-medium">
                  CTRA NACIONAL VIA LA ENTRADA CC RIO SIL NIVEL 2 LOCAL 37 ZONA RURAL DE BARBULA NAGUANAGUA NAGUANAGUA CARABOBO ZONA POSTAL 2006
                </p>
              </div>

              {/* Título FACTURA y bloque derecho */}
              <div className="text-right sm:min-w-[220px] w-full sm:w-auto self-start">
                <h2 className="text-xl sm:text-2xl font-black text-[#1E3A8A] tracking-wider mb-1.5 uppercase text-right">
                  FACTURA
                </h2>
                <div className="text-[10px] sm:text-[10.5px] space-y-0.5 text-slate-700">
                  <div className="flex justify-between sm:justify-end gap-3">
                    <span className="text-slate-500 font-semibold">N° de Documento:</span>
                    <strong className="font-mono text-slate-900">{numeroDoc}</strong>
                  </div>
                  <div className="flex justify-between sm:justify-end gap-3">
                    <span className="text-slate-500 font-semibold">Fecha de Emisión:</span>
                    <strong className="text-slate-900">{fechaEmisionDoc}</strong>
                  </div>
                  <div className="flex justify-between sm:justify-end gap-3">
                    <span className="text-slate-500 font-semibold">Hora de Emisión:</span>
                    <strong className="text-slate-900">{horaEmisionDoc}</strong>
                  </div>
                  <div className="flex justify-between sm:justify-end gap-3">
                    <span className="text-[#D32F2F] font-bold">N° de Control:</span>
                    <strong className="font-mono text-[#D32F2F] font-black">{numeroCtrl}</strong>
                  </div>
                  <div className="flex justify-between sm:justify-end gap-3">
                    <span className="text-slate-500 font-semibold">Fecha de Asig.:</span>
                    <strong className="text-slate-900">{fechaAsignacionDoc}</strong>
                  </div>
                </div>
              </div>
            </div>

            {/* ══ 2. DATOS DEL CLIENTE (RECEPTOR) EN CUADRO CON BORDE ══ */}
            <div className="my-3 border border-slate-300 rounded-lg p-2.5 sm:p-3 text-[10px] sm:text-[10.5px] space-y-1 bg-white">
              <div className="font-black uppercase text-slate-900 text-[10.5px] tracking-wide pb-0.5">
                DATOS DEL CLIENTE
              </div>
              <div className="flex flex-wrap gap-x-2">
                <span className="font-bold text-slate-800">Cod. Cliente:</span>
                <span className="font-mono font-bold text-slate-900">{inmuebleCod}</span>
              </div>
              <div className="flex flex-wrap gap-x-2">
                <span className="font-bold text-slate-800">Razón Social / Nombre:</span>
                <span className="font-bold text-slate-900 uppercase">{nombreReceptorFinal}</span>
              </div>
              <div className="flex flex-wrap gap-x-2">
                <span className="font-bold text-slate-800">Dirección:</span>
                <span className="text-slate-700 uppercase font-medium">{direccionFinal}</span>
              </div>
              <div className="flex flex-wrap items-center gap-x-6 pt-0.5 text-slate-800">
                <div>
                  <span className="font-bold">RIF/C.I.:</span>{' '}
                  <span className="font-mono font-black text-slate-900">{rifReceptor}</span>
                </div>
                <div>
                  <span className="font-bold">Licencia de Actividades Económicas:</span>{' '}
                  <span className="text-slate-800 uppercase font-semibold">{licenciaFinal}</span>
                </div>
                <div>
                  <span className="font-bold">Caja:</span>{' '}
                  <span className="text-slate-800 font-mono font-bold">{cajero}</span>
                </div>
              </div>
            </div>

            {/* ══ 3. TABLA DE RENGLONES CON CABECERA NARANJA OFICIAL TFHKA ══ */}
            <div className="my-3 border border-slate-300 rounded-sm overflow-hidden">
              <table className="w-full text-left border-collapse text-[10px] sm:text-[10.5px]">
                <thead>
                  <tr className="bg-[#EB5424] text-white font-black text-[10px] sm:text-[10.5px] uppercase">
                    <th className="py-1.5 px-2 text-center w-12 border-r border-[#EB5424]/40">CANT.</th>
                    <th className="py-1.5 px-3">DESCRIPCIÓN</th>
                    <th className="py-1.5 px-3 text-right w-28 sm:w-32">PRECIO UNIT.(Bs.)</th>
                    <th className="py-1.5 px-2 text-center w-24">ALÍCUOTA IVA</th>
                    <th className="py-1.5 px-3 text-right w-28 sm:w-32">TOTAL (Bs.)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {(() => {
                    // Si la simulación TFHKA devolvió ítems, los usamos como base
                    const hasItemsSim = Array.isArray(simulacionTFHKA?.DetallesItems) && simulacionTFHKA.DetallesItems.length > 0;
                    if (hasItemsSim) {
                      const items = [...simulacionTFHKA.DetallesItems];
                      const tieneExentoEnSim = items.some((it: any) => it.CodigoImpuesto === 'E');
                      // Si hay multa / exento y no está presente en los ítems de la simulación, agregarlo siempre
                      if (exentoFinal > 0.05 && !tieneExentoEnSim) {
                        items.push({
                          Cantidad: '1',
                          Descripcion: conceptoGeneralFinal.toLowerCase().includes('multa')
                            ? conceptoGeneralFinal
                            : resolverConceptoPeriodoMulta({ ...pago, detalles: det }),
                          PrecioUnitario: exentoFinal.toFixed(2),
                          CodigoImpuesto: 'E',
                          ValorTotalItem: exentoFinal.toFixed(2)
                        });
                      }
                      return items.map((item: any, idx: number) => {
                        const esEx = item.CodigoImpuesto === 'E';
                        const pu = parseFloat(item.PrecioUnitario || '0') || 0;
                        const tot = parseFloat(item.ValorTotalItem || item.PrecioItem || '0') || 0;
                        return (
                          <tr key={idx} className={esEx ? 'align-top bg-slate-50/60' : 'align-top'}>
                            <td className="py-2.5 px-2 text-center font-mono font-bold text-slate-700">
                              {item.Cantidad || '1'}
                            </td>
                            <td className="py-2.5 px-3 text-slate-900 font-semibold leading-relaxed">
                              {item.Descripcion}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono font-bold text-slate-800">
                              {formatBs(pu)}
                            </td>
                            <td className="py-2.5 px-2 text-center font-mono font-black text-slate-800">
                              {esEx ? '(E)' : 'G'}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono font-black text-slate-900">
                              {formatBs(tot)}
                            </td>
                          </tr>
                        );
                      });
                    }

                    // Fallback directo de renglones gravado y exento
                    return (
                      <>
                        {baseImponibleFinal > 0 && (
                          <tr className="align-top">
                            <td className="py-2.5 px-2 text-center font-mono font-bold text-slate-700">1</td>
                            <td className="py-2.5 px-3 text-slate-900 font-semibold leading-relaxed">
                              {conceptoGeneralFinal}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono font-bold text-slate-800">
                              {formatBs(baseImponibleFinal)}
                            </td>
                            <td className="py-2.5 px-2 text-center font-mono font-black text-slate-800">
                              G
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono font-black text-slate-900">
                              {formatBs(baseImponibleFinal)}
                            </td>
                          </tr>
                        )}

                        {exentoFinal > 0 && (
                          <tr className="align-top bg-slate-50/60">
                            <td className="py-2.5 px-2 text-center font-mono font-bold text-slate-700">1</td>
                            <td className="py-2.5 px-3 text-slate-900 font-semibold leading-relaxed">
                              {baseImponibleFinal <= 0 && (det.concepto || pago?.concepto)
                                ? (det.concepto || pago?.concepto)
                                : conceptoGeneralFinal.toLowerCase().includes('multa')
                                  ? conceptoGeneralFinal
                                  : resolverConceptoPeriodoMulta({ ...pago, detalles: det })}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono font-bold text-slate-800">
                              {formatBs(exentoFinal)}
                            </td>
                            <td className="py-2.5 px-2 text-center font-mono font-black text-slate-800">
                              (E)
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono font-black text-slate-900">
                              {formatBs(exentoFinal)}
                            </td>
                          </tr>
                        )}
                      </>
                    );
                  })()}
                </tbody>
              </table>
            </div>

            {/* ══ 4. SECCIÓN INFERIOR: FORMAS DE PAGO (IZQ) Y TOTALES (DER) ══ */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 my-3 pt-1">
              {/* Columna Izquierda: NOTAS Y FORMAS DE PAGO */}
              <div className="space-y-2">
                <div>
                  <div className="font-black text-[10px] sm:text-[10.5px] uppercase text-slate-900 mb-1">
                    NOTAS Y COMENTARIOS
                  </div>
                  <div className="p-2 bg-slate-50 border border-slate-200 rounded text-[9.5px] space-y-1.5 text-slate-700 leading-snug">
                    <p className="font-bold text-slate-900">
                      Total Facturado y Cancelado: <span className="font-black text-emerald-800 font-mono text-[10.5px]">Bs. {formatBs(totalFactura)}</span>
                    </p>
                    {montoConciliado > 0 && (
                      <p>
                        • <strong>Monto Registrado en Conciliación:</strong> <span className="font-mono font-bold text-slate-900">Bs. {formatBs(montoConciliado)}</span> <span className="text-slate-500 font-mono">({tipoPago}{referencia && referencia !== 'N/A' ? ` Ref. ${referencia}` : ''}{banco && banco !== 'N/A' ? ` - ${banco}` : ''})</span>
                      </p>
                    )}
                    <p>
                      • <strong>Monto Neto Cobrado en Caja (Factura):</strong> <span className="font-mono font-bold text-emerald-800">Bs. {formatBs(montoNetoCobrado)}</span>
                    </p>
                    {saldoFavorGenerado > 0 && (
                      <p className="text-emerald-800 font-semibold bg-emerald-50/80 px-1 py-0.5 rounded border border-emerald-300">
                        • <strong>Nota de Crédito (Saldo a Favor Generado):</strong> Bs. {formatBs(saldoFavorGenerado)}
                      </p>
                    )}
                    {saldoFavorUsado > 0 && (
                      <p className="text-emerald-800 font-semibold bg-emerald-50/80 px-1 py-0.5 rounded border border-emerald-300">
                        • <strong>Nota de Crédito (Saldo a Favor Aplicado):</strong> Bs. {formatBs(saldoFavorUsado)}
                      </p>
                    )}
                    {esRetencion && retencionIva > 0 && (
                      <p className="text-amber-800 font-medium">
                        • <strong>Retención {porcRetDemo}% IVA (SENIAT):</strong> Bs. {formatBs(retencionIva)}
                      </p>
                    )}
                    <p className="font-mono text-[9px] text-slate-400 pt-0.5">
                      Pago ID: {pagoIdCorto} {referencia && referencia !== 'N/A' ? `| Ref. ${referencia}` : ''}
                    </p>
                  </div>
                  {esRetencion && (
                    <span className="inline-block mt-1 text-[9px] font-black uppercase px-2 py-0.5 rounded bg-amber-100 text-amber-900 border border-amber-300">
                      ★ Contribuyente Especial / Agente de Retención ({porcRetDemo}% IVA)
                    </span>
                  )}
                </div>

                {/* Caja de Formas de Pago */}
                <div className="border border-slate-300 rounded overflow-hidden max-w-[320px]">
                  <div className="bg-slate-100 border-b border-slate-300 py-1 px-2.5 text-[10px] font-black uppercase text-slate-800">
                    Formas de Pago
                  </div>
                  <div className="p-2.5 text-[10px] space-y-1.5 text-slate-700 bg-white">
                    {(() => {
                      const rawMulti = Array.isArray(det.formasPago) && det.formasPago.length > 1
                        ? det.formasPago
                        : (Array.isArray(det.pagos_agregados) && det.pagos_agregados.length > 1 ? det.pagos_agregados : null);
                      const bancariosMulti = rawMulti
                        ? rawMulti.filter((fp: any) => {
                            const txt = `${fp?.descripcion || ''} ${fp?.metodo || ''} ${fp?.tipo || ''} ${fp?.referencia || ''}`.toLowerCase();
                            return !txt.includes('saldo a favor') && !txt.includes('saldo favor') && !txt.includes('nota de credito') && !txt.includes('nc-saldo-favor');
                          })
                        : [];
                      if (bancariosMulti.length > 1) {
                        return (
                          <div className="space-y-1.5 divide-y divide-slate-200">
                            {bancariosMulti.map((fp: any, idx: number) => {
                              const fpForma = fp.descripcion || fp.metodo || fp.tipo || tipoPago;
                              const fpBanco = fp.banco || banco;
                              const fpRef = fp.referencia || '';
                              const fpFechaRaw = String(fp.fecha || fp.fechaTransaccion || fp.fecha_transaccion || '').slice(0, 10);
                              const fpMonto = parseFloat(String(fp.monto || 0)) || 0;
                              return (
                                <div key={idx} className={idx > 0 ? 'pt-1.5' : ''}>
                                  <div><strong>Forma:</strong> {fpForma}</div>
                                  {fpBanco && fpBanco !== 'N/A' && <div><strong>Banco:</strong> {fpBanco}</div>}
                                  {fpRef && <div><strong>Referencia:</strong> <span className="font-mono">{fpRef}</span></div>}
                                  {fpFechaRaw && /^\d{4}-\d{2}-\d{2}$/.test(fpFechaRaw) && (
                                    <div>
                                      <strong>Fecha:</strong>{' '}
                                      <span className="font-mono font-bold text-slate-900">
                                        {fpFechaRaw.split('-').reverse().join('/')}
                                      </span>
                                    </div>
                                  )}
                                  <div><strong>Monto:</strong> <span className="font-bold text-slate-900 font-mono">Bs. {formatBs(fpMonto)}</span></div>
                                </div>
                              );
                            })}
                            <div className="pt-1.5 flex items-center justify-between font-black text-slate-900 bg-slate-50 px-1.5 py-1 rounded">
                              <span>Total Cancelado Factura</span>
                              <span className="font-mono">Bs. {formatBs(totalFactura)}</span>
                            </div>
                          </div>
                        );
                      }
                      return (
                        <div>
                          <div><strong>Forma:</strong> {tipoPago}</div>
                          {banco && banco !== 'N/A' && <div><strong>Banco:</strong> {banco}</div>}
                          {referencia && referencia !== 'N/A' && <div><strong>Referencia:</strong> <span className="font-mono">{referencia}</span></div>}
                          {fechaPagoEditable && (
                            <div>
                              <strong>Fecha Transacción:</strong>{' '}
                              <span className="font-mono font-bold text-slate-900">
                                {fechaPagoEditable.split('-').reverse().join('/')}
                              </span>
                            </div>
                          )}
                          {montoConciliado > 0 ? (
                            <>
                              <div><strong>Monto:</strong> <span className="font-bold text-slate-900 font-mono">Bs. {formatBs(montoConciliado)}</span></div>
                              {Math.abs(montoConciliado - montoNetoCobrado) >= 0.05 && (
                                <div><strong>Aplicado a Factura:</strong> <span className="font-mono font-bold text-emerald-800">Bs. {formatBs(montoNetoCobrado)}</span></div>
                              )}
                            </>
                          ) : (
                            <div><strong>Monto:</strong> <span className="font-mono font-bold text-slate-900">Bs. {formatBs(montoNetoCobrado)}</span></div>
                          )}
                        </div>
                      );
                    })()}
                    {saldoFavorGenerado > 0 && (
                      <div className="pt-1 border-t border-slate-200 text-emerald-800">
                        <div><strong>Nota de Crédito / Saldo a Favor:</strong> <span className="font-bold">Bs. {formatBs(saldoFavorGenerado)}</span></div>
                        <div className="text-[9px] text-emerald-600 font-normal">(Monto sobrante acreditado al contribuyente)</div>
                      </div>
                    )}
                    {saldoFavorUsado > 0 && (
                      <div className="pt-1 border-t border-slate-200">
                        <div className="text-emerald-800 font-bold">
                          <strong>Forma:</strong> Compensación (Saldo a Favor)
                        </div>
                        <div>
                          <strong>Concepto:</strong> Nota de Crédito Aplicada
                        </div>
                        <div>
                          <strong>Monto:</strong> <span className="font-bold text-emerald-700">Bs. {formatBs(saldoFavorUsado)}</span>
                        </div>
                      </div>
                    )}
                    {esRetencion && retencionIva > 0 && (
                      <div className="text-amber-800 font-bold pt-1 border-t border-slate-200">
                        <strong>Retención {porcRetDemo}% IVA:</strong> Bs. {formatBs(retencionIva)}
                      </div>
                    )}
                    <div className="pt-1 border-t border-slate-300 font-bold text-slate-900 flex justify-between">
                      <span>Total Cancelado Factura:</span>
                      <span className="font-mono text-emerald-900">Bs. {formatBs(totalFacturaFinal)}</span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Columna Derecha: TOTALES DE FACTURA CON LÍNEA VERDE TFHKA */}
              <div className="text-right text-[10px] sm:text-[10.5px] font-mono space-y-1 self-start sm:pl-8">
                <div className="flex justify-between text-slate-700">
                  <span className="text-slate-600 font-sans font-medium">Subtotal</span>
                  <div className="space-x-3">
                    <span className="text-slate-400">BS.</span>
                    <span className="font-bold">{formatBs(baseImponibleFinal + exentoFinal)}</span>
                  </div>
                </div>

                <div className="flex justify-between text-slate-700">
                  <span className="text-slate-600 font-sans font-medium">Descuento</span>
                  <div className="space-x-3">
                    <span className="text-slate-400">BS.</span>
                    <span className="font-bold">0,00</span>
                  </div>
                </div>

                <div className="flex justify-between text-slate-700">
                  <span className="text-slate-600 font-sans font-medium">Exento</span>
                  <div className="space-x-3">
                    <span className="text-slate-400">BS.</span>
                    <span className="font-bold">{formatBs(exentoFinal)}</span>
                  </div>
                </div>

                <div className="flex justify-between text-slate-700">
                  <span className="text-slate-600 font-sans font-medium">Base Imponible (G)</span>
                  <div className="space-x-3">
                    <span className="text-slate-400">BS.</span>
                    <span className="font-bold">{formatBs(baseImponibleFinal)}</span>
                  </div>
                </div>

                <div className="flex justify-between text-slate-700">
                  <span className="text-slate-600 font-sans font-medium">Alícuota IVA (16.00%)</span>
                  <div className="space-x-3">
                    <span className="text-slate-400">BS.</span>
                    <span className="font-bold">{formatBs(ivaFinal)}</span>
                  </div>
                </div>

                <div className="flex justify-between text-slate-900 font-bold">
                  <span className="text-slate-700 font-sans font-bold">Total Documento</span>
                  <div className="space-x-3">
                    <span className="text-slate-500">BS.</span>
                    <span className="font-black">{formatBs(totalFacturaFinal)}</span>
                  </div>
                </div>

                <div className="flex justify-between text-slate-600 text-[9.5px]">
                  <span className="text-slate-500 font-sans">Base Imponible (IGTF)</span>
                  <div className="space-x-3">
                    <span className="text-slate-400">BS.</span>
                    <span>0,00</span>
                  </div>
                </div>

                <div className="flex justify-between text-slate-600 text-[9.5px]">
                  <span className="text-slate-500 font-sans">Alícuota IGTF (3.00%)</span>
                  <div className="space-x-3">
                    <span className="text-slate-400">BS.</span>
                    <span>0,00</span>
                  </div>
                </div>

                {/* Línea verde oscura característica de The Factory HKA */}
                <div className="border-b-2 border-[#2E7D32] my-1.5"></div>

                <div className="flex justify-between items-center text-slate-950 pt-0.5">
                  <span className="text-xs sm:text-sm font-black font-sans uppercase">Total a Pagar</span>
                  <div className="space-x-2 text-sm sm:text-base font-black">
                    <span className="text-slate-600 text-xs font-bold">BS.</span>
                    <span>{formatBs(totalFacturaFinal)}</span>
                  </div>
                </div>

                {/* Resumen especial para agente de retención */}
                {esRetencion && (
                  <div className="mt-2 p-2 bg-amber-50/90 border border-amber-300 rounded text-[9.5px] text-right font-sans space-y-1">
                    <div className="flex justify-between text-amber-900 font-semibold">
                      <span>(-) Retención {porcRetDemo}% IVA (SENIAT):</span>
                      <strong className="font-mono text-amber-950">- Bs. {formatBs(retencionIva)}</strong>
                    </div>
                    <div className="flex justify-between text-emerald-950 font-black text-xs border-t border-amber-200/80 pt-1">
                      <span>MONTO CANCELADO (NETO):</span>
                      <span className="font-mono font-black text-[#2E7D32]">Bs. {formatBs(montoNetoCobrado)}</span>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* ══ 5. NOTA LEGAL IGTF ══ */}
            <div className="mt-4 pt-2 border-t border-slate-200 text-[8px] leading-tight text-slate-500 text-justify">
              Este pago estará sujeto al cobro adicional del 3% del Impuesto a las Grandes Transacciones Financieras (IGTF), de conformidad con la Providencia Administrativa SNAT/2022/000013 publicada en la G.O N 42.339 del 17-03-2022, en caso de ser cancelado en divisas. No aplica en pago en Bs.
            </div>

            {/* ══ 6. PIE LEGAL Y CÓDIGO QR THE FACTORY HKA ══ */}
            <div className="mt-3 pt-3 border-t border-slate-300 flex items-center justify-between gap-4 text-[8px] sm:text-[8.5px] text-slate-500 leading-tight">
              <div className="w-14 h-14 bg-white border border-slate-300 p-0.5 flex items-center justify-center shrink-0">
                <QrCode className="w-12 h-12 text-slate-800" />
              </div>
              <div className="flex-1 text-center space-y-0.5 px-2">
                <p className="font-bold text-slate-800 uppercase tracking-tight">
                  DOCUMENTO EMITIDO CONFORME A LA PROVIDENCIA ADMINISTRATIVA SNAT/2024/000102
                </p>
                <p className="text-[7.5px] sm:text-[8px] text-slate-500 uppercase">
                  THE FACTORY HKA VENEZUELA, C.A J-402385358, AV DON DIEGO CISNEROS EDIF SIEMENS TORRE SUR PISO 2 OF S/N URB LOS RUICES CARACAS MIRANDA ZONA POSTAL 1071+58(212)202-0811. Imprenta Digital Autorizada mediante Providencia SENIAT/INTI/0000005 de fecha 09/09/2022 Nros de Control desde el N° 00-00000001 hasta el N° 00-00007000 generados digitalmente en fecha {fechaEmisionDoc} {horaEmisionDoc}.
                </p>
              </div>
            </div>
          </div>
        </div>

        {/* Barra inferior de acciones (no imprimible) */}
        <div className="no-print px-6 py-3.5 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs text-slate-600">
            {esRetencion ? (
              <span className="text-amber-900 font-semibold flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 text-amber-600" />
                Agente de Retención: Factura Fiscal <b>Bs {formatBs(totalFacturaFinal)}</b> | Cancelado por el cliente: <b>Bs {formatBs(montoNetoCobrado)}</b>
              </span>
            ) : (
              <span>Factura Fiscal Ordinaria por un total de <b>Bs {formatBs(totalFacturaFinal)}</b></span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={onClose}
              className="px-4 py-2 border border-slate-300 rounded-xl text-xs font-bold text-slate-600 hover:bg-slate-100 transition-colors cursor-pointer"
            >
              {pago?.facturaEmitida && !pago?.facturaAnulada ? 'Cerrar' : 'Cerrar Vista Previa'}
            </button>
            {onProcederEmitir && !(pago?.facturaEmitida && !pago?.facturaAnulada) && (
              <button
                onClick={() => {
                  const sumPaDemo = Array.isArray(det?.pagos_agregados) && det.pagos_agregados.length > 1
                    ? det.pagos_agregados
                        .filter((x: any) => !String(x?.metodo || x?.tipo || x?.descripcion || '').toLowerCase().includes('saldo a favor') && !String(x?.metodo || x?.tipo || x?.descripcion || '').toLowerCase().includes('nota de credito'))
                        .reduce((s: number, x: any) => s + (parseFloat(String(x?.monto || 0)) || 0), 0)
                    : 0;
                  const mBancarioDemo = Math.max(montoConciliado || montoPagado || 0, sumPaDemo);
                  const mCubiertoDemo = Math.round((mBancarioDemo + (esRetencion ? retencionIva : 0) + saldoFavorUsado + (sumPaDemo > (montoConciliado || montoPagado || 0) ? 0 : (parseFloat(String(det?.abono_previo_descontado || 0)) || 0))) * 100) / 100;
                  const difFaltanteDemo = Math.round((totalFacturaFinal - mCubiertoDemo) * 100) / 100;
                  if (mBancarioDemo > 0 && difFaltanteDemo > 1.00) {
                    alert(
                      `⚠️ BLOQUEADO: No se puede emitir factura fiscal porque el monto pagado/cubierto (Bs. ${formatBs(mCubiertoDemo)}) es menor al Total Documento (Bs. ${formatBs(totalFacturaFinal)}).\n\n` +
                      `Diferencia faltante por pagar: Bs. ${formatBs(difFaltanteDemo)}.\n` +
                      `El contribuyente debe cancelar la diferencia antes de poder facturar.`
                    );
                    return;
                  }
                  onClose();
                  onProcederEmitir({
                    ...pago,
                    fechaEmisionOverride: fechaEditable || pago?.fechaEmisionOverride,
                    fechaPagoOverride: fechaPagoEditable || pago?.fechaPagoOverride,
                    detalles: {
                      ...(pago?.detalles || {}),
                      ...(fechaEditable ? { fecha_emision_override: fechaEditable } : {}),
                      ...(fechaPagoEditable ? { fecha_pago_override: fechaPagoEditable, fecha_transaccion: fechaPagoEditable } : {})
                    }
                  }, totalFacturaFinal, totalFacturaFinal);
                }}
                className="px-5 py-2.5 bg-[#0d2a4a] hover:bg-[#153e6b] text-white rounded-xl text-xs font-extrabold flex items-center gap-2 shadow-md transition-colors cursor-pointer"
              >
                <Send className="w-3.5 h-3.5 text-[#EB5424]" />
                <span>Proceder a Emitir Factura</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
