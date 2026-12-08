import { isResidencialInm } from './calculos';

/**
 * Clasificación del documento que corresponde a un pago de caja:
 *  - FACTURA fiscal (TFHKA): TODO pago de un inmueble COMERCIAL (servicio de aseo y/o multas),
 *    incluido el local de un condominio comercial que solo paga su multa.
 *  - RECIBO (correo, no fiscal): SOLO residenciales.
 */
export type TipoDocumentoPago = 'factura' | 'recibo';

export interface ClasificacionPago {
  documento: TipoDocumentoPago;
  /** Factura comercial (servicio) / Factura de multa comercial / Recibo residencial */
  subtipo: 'factura_comercial' | 'factura_multa_comercial' | 'recibo_residencial';
  /** Pago con inmuebles residenciales y comerciales a la vez (va a factura; la factura solo toma la porción comercial) */
  mixto: boolean;
  inmuebles: string[];
  mesesServicio: number;
  tieneMulta: boolean;
}

/** Extrae el código de inmueble de una referencia de recibo (RECIB-HIST-COD-M1, MULTA-COD, CM-COD-PERIODO). */
export function extraerCodigoInmueble(ref: string): string | null {
  const s = String(ref || '').trim().toUpperCase();
  let m = s.match(/^RECIB-HIST-(.+)-M\d+$/);
  if (m) return m[1];
  m = s.match(/^MULTA-(.+?)(?:-M\d+)?$/);
  if (m) return m[1];
  m = s.match(/^CM-(?:C-)?([A-Z]+\d+)-/);
  if (m) return m[1];
  m = s.match(/^CONDO-(.+?)(?:-\d+)?$/);
  if (m) return m[1];
  return null;
}

export function parseDetalles(det: any): any {
  if (!det) return {};
  if (typeof det === 'string') {
    try { return JSON.parse(det) || {}; } catch { return {}; }
  }
  if (typeof det === 'object' && !Array.isArray(det) && det['0'] === '{' && det['1'] === '"') {
    try {
      const chars: string[] = [];
      let i = 0;
      while (det[String(i)] !== undefined) {
        chars.push(det[String(i)]);
        i++;
      }
      const parsed = JSON.parse(chars.join(''));
      const extra: Record<string, any> = {};
      for (const [k, v] of Object.entries(det)) {
        if (!/^\d+$/.test(k)) extra[k] = v;
      }
      return { ...parsed, ...extra };
    } catch {
      return det;
    }
  }
  return det || {};
}

/**
 * @param recibos referencias pagadas (detalles.recibos)
 * @param inmMap  mapa código → inmueble (tipo, clasificacion, actividad_principal)
 * @param det     detalles del pago (para heurística de IVA cuando no hay código)
 */
export function clasificarPago(recibos: string[], inmMap: Map<string, any>, det: any = {}): ClasificacionPago {
  const esSoloMultas = Boolean(det?.soloMultas || det?.solo_multas || det?.condominio?.solo_multas);
  const sinMultaFlag = !esSoloMultas && Boolean(
    det?.llevaMulta === false ||
    det?.sin_multas === true ||
    det?.solo_aseo === true ||
    det?.incluir_multas === false ||
    (det?.montoMulta !== undefined && det?.montoMulta !== null && String(det.montoMulta).trim() !== '' && parseFloat(String(det.montoMulta)) <= 0)
  );
  // Caja de Condominios: se clasifica por los renglones guardados en el pago (cada local / actividad)
  const lineasCondo: any[] | null = det?.modulo === 'condominios' && Array.isArray(det?.condominio?.lineas) ? det.condominio.lineas : null;
  if (lineasCondo) {
    const com = lineasCondo.filter(l => {
      if (!l.residencial) return true;
      const codL = String(l?.inmueble || '').trim().toUpperCase();
      const inmL = codL ? inmMap.get(codL) : null;
      return Boolean(inmL && !isResidencialInm(inmL));
    });
    const servicio = com.some(l => (Number(l.aseoBs) || 0) > 0);
    const pagoExclusivoMultaCondo = com.length > 0 && !servicio && com.some(l => (Number(l.multaBs) || 0) > 0);
    const multa = (!sinMultaFlag || pagoExclusivoMultaCondo) && com.some(l => (Number(l.multaBs) || 0) > 0);
    const comercial = servicio || multa;
    return {
      documento: comercial ? 'factura' : 'recibo',
      subtipo: servicio ? 'factura_comercial' : multa ? 'factura_multa_comercial' : 'recibo_residencial',
      mixto: comercial && lineasCondo.some(l => l.residencial && !com.includes(l)),
      inmuebles: [...new Set(lineasCondo.map(l => l.inmueble).filter(Boolean))] as string[],
      mesesServicio: Math.max(0, ...lineasCondo.map(l => Number(l.meses) || 0)),
      tieneMulta: (!sinMultaFlag || pagoExclusivoMultaCondo) && lineasCondo.some(l => (Number(l.multaBs) || 0) > 0),
    };
  }
  let servicioComercial = false;
  let multaComercial = false;
  let residencial = false;
  let desconocido = false;
  let mesesServicio = 0;
  let tieneMulta = false;
  const inmuebles = new Set<string>();
  const mesesPorInmueble: Record<string, number> = {};

  for (const r of recibos || []) {
    const ref = String(r || '');
    const esMulta = /^MULTA-/i.test(ref);
    if (esMulta && !sinMultaFlag) tieneMulta = true;

    const mMatch = ref.match(/^(?:RECIB-HIST|CM)-([A-Za-z0-9]+)-M(\d+)$/i);
    if (mMatch) {
      const c = mMatch[1].toUpperCase();
      const idx = parseInt(mMatch[2], 10) || 1;
      mesesPorInmueble[c] = Math.max(mesesPorInmueble[c] || 0, idx);
    } else if (/^(RECIB-HIST|CM)-/i.test(ref)) {
      const c = extraerCodigoInmueble(ref) || 'GEN';
      mesesPorInmueble[c] = (mesesPorInmueble[c] || 0) + 1;
    }

    const cod = extraerCodigoInmueble(ref);
    if (cod) inmuebles.add(cod);
    const inm = cod ? inmMap.get(cod) : null;
    if (!inm) { desconocido = true; continue; }

    if (isResidencialInm(inm)) residencial = true;
    else if (esMulta) multaComercial = true;
    else servicioComercial = true;
  }

  if (!sinMultaFlag) {
    if (
      (parseFloat(String(det?.multa_bs || det?.monto_multa || det?.montoMulta || 0)) || 0) > 0.05 ||
      (Array.isArray(det?.deuda_previa) && det.deuda_previa.some((dp: any) => (parseFloat(String(dp?.multa_bs || 0)) || 0) > 0.05)) ||
      (Array.isArray(det?.condominio?.lineas) && det.condominio.lineas.some((l: any) => (parseFloat(String(l?.multaBs || 0)) || 0) > 0.05))
    ) {
      tieneMulta = true;
    }
  }

  // Fallback cuando `recibos` viene vacío (ej. pago de cuota de Convenio o cargo directo con codigo_inmueble / deuda_previa):
  // IMPORTANTE: si el pago sin `recibos` ya fue emitido como Recibo Digital (ej. servicios especiales de octubre WEB-0472419)
  // y NO tiene factura fiscal emitida, conservar su clasificación como 'recibo' para no alterar el Reporte de Recibos de Octubre ni pasarlo a facturas pendientes.
  const yaEmitidoComoReciboSinFactura =
    (!Array.isArray(recibos) || recibos.length === 0) &&
    Boolean(det?.recibo_digital?.enviado || det?.recibo_digital?.numero) &&
    !Boolean(det?.factura_digital?.emitida || det?.factura_digital?.numero_control || det?.factura_digital?.numero_documento || det?.factura_digital?.url);

  if (inmuebles.size === 0) {
    const codsDirectos = new Set<string>();
    const addCodDir = (v: any) => {
      const c = String(v || '').trim().toUpperCase();
      if (c && /^(?:URB|AURI|CONDO)/i.test(c)) codsDirectos.add(c);
    };
    addCodDir(det?.codigo_inmueble);
    addCodDir(det?.cod_inmueble);
    addCodDir(det?.inmueble);
    if (Array.isArray(det?.deuda_previa)) {
      det.deuda_previa.forEach((dp: any) => addCodDir(dp?.inmueble));
    }
    for (const cod of codsDirectos) {
      inmuebles.add(cod);
      if (yaEmitidoComoReciboSinFactura) {
        residencial = true;
        continue;
      }
      const inm = inmMap.get(cod);
      if (!inm) { desconocido = true; continue; }
      if (isResidencialInm(inm)) residencial = true;
      else if (esSoloMultas) multaComercial = true;
      else servicioComercial = true;
    }
  }

  const valoresMeses = Object.values(mesesPorInmueble);
  if (valoresMeses.length > 0) {
    mesesServicio = Math.max(...valoresMeses);
  }

  // Referencias sin inmueble identificable: si caja cobró IVA, es servicio comercial (salvo que ya haya sido emitido y cerrado como recibo digital sin factura).
  if (!yaEmitidoComoReciboSinFactura && !servicioComercial && desconocido && (parseFloat(String(det?.iva_percent || 0)) || 0) > 0) {
    servicioComercial = true;
  }

  const comercial = servicioComercial || multaComercial;
  const documento: TipoDocumentoPago = comercial ? 'factura' : 'recibo';
  const subtipo = servicioComercial
    ? 'factura_comercial'
    : (multaComercial ? 'factura_multa_comercial' : 'recibo_residencial');

  return {
    documento,
    subtipo,
    mixto: comercial && residencial,
    inmuebles: [...inmuebles],
    mesesServicio,
    tieneMulta,
  };
}

/** Rango UTC de un día calendario en hora de Venezuela (UTC-4). */
export function rangoDiaCaracas(fecha: string): { desde: string; hasta: string } {
  const inicio = new Date(`${fecha}T00:00:00-04:00`);
  const fin = new Date(inicio.getTime() + 24 * 60 * 60 * 1000);
  return { desde: inicio.toISOString(), hasta: fin.toISOString() };
}
