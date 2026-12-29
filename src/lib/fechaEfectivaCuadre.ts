const parseDetSafe = (pOrDet: any): any => {
  if (!pOrDet) return {};
  if (typeof pOrDet === 'string') {
    try { return JSON.parse(pOrDet) || {}; } catch { return {}; }
  }
  return pOrDet;
};

const normalizarAnioYmd = (ymd: string): string => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ymd;
  const yr = parseInt(ymd.slice(0, 4), 10);
  if (yr < 2020 || yr > 2035) return `2026${ymd.slice(4)}`;
  return ymd;
};

export const parseFechaCaracas = (raw: any): Date | null => {
  if (!raw) return null;
  const str = String(raw).trim();
  if (!str) return null;
  const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (dmyMatch) {
    const ymd = normalizarAnioYmd(`${dmyMatch[3]}-${dmyMatch[2].padStart(2, '0')}-${dmyMatch[1].padStart(2, '0')}`);
    const d = new Date(`${ymd}T12:00:00-04:00`);
    return isNaN(d.getTime()) ? null : d;
  }
  if (/^\d{4}-\d{2}-\d{2}(T00:00:00(\.000)?(Z|\+00:00)?)?$/i.test(str)) {
    const ymd = normalizarAnioYmd(str.slice(0, 10));
    const d = new Date(`${ymd}T12:00:00-04:00`);
    return isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(str);
  return isNaN(d.getTime()) ? null : d;
};

export const toYmdCaracas = (raw: any): string => {
  if (!raw) return '';
  const str = String(raw).trim();
  if (!str) return '';
  const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (dmyMatch) {
    return normalizarAnioYmd(`${dmyMatch[3]}-${dmyMatch[2].padStart(2, '0')}-${dmyMatch[1].padStart(2, '0')}`);
  }
  if (/^\d{4}-\d{2}-\d{2}(T00:00:00(\.000)?(Z|\+00:00)?)?$/i.test(str)) {
    return normalizarAnioYmd(str.slice(0, 10));
  }
  const d = new Date(str);
  if (isNaN(d.getTime())) return '';
  try {
    return normalizarAnioYmd(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Caracas' }).format(d));
  } catch {
    return normalizarAnioYmd(new Date(d.getTime() - 4 * 3600 * 1000).toISOString().slice(0, 10));
  }
};

export const esPreviaFiscalValida = (prev: any): boolean => {
  if (!prev || typeof prev !== 'object') return false;
  if (prev.simulated === true) return false;
  if (String(prev.url || '').includes('democonsulta.thefactoryhka.com.ve')) return false;
  if (prev.nota_descarte || String(prev?.raw_response?.codigo || '') === '201') return false;
  const docPrev = String(prev.numero_documento || prev.tfhka_seq || '').trim();
  const ctrlPrev = String(prev.numero_control || '').trim();
  if (!docPrev && !ctrlPrev) return false;
  if (!docPrev && /^00-[0-9A-F]{8}$/i.test(ctrlPrev)) return false;
  return Boolean(prev.emitida || docPrev || ctrlPrev || prev.anulada || prev.nota_credito);
};

const esTarjetaPosPago = (p: any, det?: any): boolean => {
  const normTxt = (v: any) =>
    String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim();
  const t = normTxt(p?.tipo);
  if (t.includes('SALDO') || t.includes('NOTA DE CREDITO')) return false;
  if (!t) {
    const d = det || parseDetSafe(p?.detalles);
    const detTipo = normTxt(d?.tipo);
    if (detTipo.includes('SALDO') || detTipo.includes('NOTA DE CREDITO') || d?.es_saldo_a_favor || d?.es_nota_credito) {
      return false;
    }
  }
  return (
    (t.includes('DEBITO') || t === 'REC' || t === 'PUNTO DE VENTA' || t.includes('PUNTO') ||
      t.includes('CREDITO') || t.includes('TMD') || t.includes('TVD')) &&
    !t.includes('NOTA')
  );
};

const obtenerPreviasValidas = (det: any, detPadre?: any): any[] => {
  const p1 = Array.isArray(det?.facturas_digitales_previas) ? det.facturas_digitales_previas : [];
  const p2 = Array.isArray(detPadre?.facturas_digitales_previas) ? detPadre.facturas_digitales_previas : [];
  return [...p1, ...p2].filter(esPreviaFiscalValida);
};

const obtenerFechaPreviaMinimaYmd = (previas: any[]): string => {
  const fechas = previas
    .map((pv: any) => toYmdCaracas(pv?.fecha_emision || pv?.raw_response?.resultado?.fechaEmision))
    .filter(Boolean)
    .sort();
  return fechas[0] || '';
};

export const esEmisionPosteriorAConciliacionSinPrevia = (p: any, detArg?: any, detPadreArg?: any): boolean => {
  const det = detArg ? parseDetSafe(detArg) : parseDetSafe(p?.detalles);
  const detPadre = detPadreArg ? parseDetSafe(detPadreArg) : null;
  const fd = det?.factura_digital || {};
  const fdPadre = detPadre?.factura_digital || {};
  const tieneFdPropia = Boolean(fd.emitida || fd.numero_documento || fd.numero_control);
  const tieneFdPadre = Boolean(fdPadre?.emitida || fdPadre?.numero_documento || fdPadre?.numero_control);
  if (!tieneFdPropia && !tieneFdPadre) return false;

  const fEmisionActual = [
    tieneFdPropia ? det?.fecha_emision_override : '',
    tieneFdPropia ? (fd.fecha_emision || fd.raw_response?.resultado?.fechaEmision) : '',
    tieneFdPadre ? detPadre?.fecha_emision_override : '',
    tieneFdPadre ? (fdPadre.fecha_emision || fdPadre.raw_response?.resultado?.fechaEmision) : '',
  ].map(toYmdCaracas).find(Boolean) || '';
  if (!fEmisionActual || fEmisionActual < '2026-12-01') return false;

  const rc0 = Array.isArray(det?.recibo_caja) ? det.recibo_caja[0] : det?.recibo_caja;
  const rcPadre0 = Array.isArray(detPadre?.recibo_caja) ? detPadre.recibo_caja[0] : detPadre?.recibo_caja;

  const fConc =
    toYmdCaracas(det?.fecha_conciliado) ||
    toYmdCaracas(detPadre?.fecha_conciliado) ||
    toYmdCaracas(det?.deuda_previa_at) ||
    toYmdCaracas(detPadre?.deuda_previa_at);

  const fOpPreFactura = [
    rc0?.fechaEmision,
    rcPadre0?.fechaEmision,
    rc0?.fechaIngresoCaja,
    rcPadre0?.fechaIngresoCaja,
    det?.fecha_ingreso_caja,
    det?.fecha_transaccion,
    p?.created_at,
  ].map(toYmdCaracas).find(Boolean) || '';

  const refConcil = fConc || fOpPreFactura;
  if (!refConcil) return false;

  return fEmisionActual > refConcil;
};

export const esReemisionPosteriorFactura = (p: any, detArg?: any, detPadreArg?: any): boolean => {
  const det = detArg ? parseDetSafe(detArg) : parseDetSafe(p?.detalles);
  const detPadre = detPadreArg ? parseDetSafe(detPadreArg) : null;
  const previas = obtenerPreviasValidas(det, detPadre);
  if (previas.length === 0) return esEmisionPosteriorAConciliacionSinPrevia(p, det, detPadre);

  const fPreviaMin = obtenerFechaPreviaMinimaYmd(previas);
  const rc0 = Array.isArray(det?.recibo_caja) ? det.recibo_caja[0] : det?.recibo_caja;
  const rcPadre0 = Array.isArray(detPadre?.recibo_caja) ? detPadre.recibo_caja[0] : detPadre?.recibo_caja;

  const fechasOperacionOriginal = [
    fPreviaMin,
    toYmdCaracas(rc0?.fechaEmision),
    toYmdCaracas(rcPadre0?.fechaEmision),
    toYmdCaracas(det?.fecha_conciliado),
    toYmdCaracas(det?.fecha_ingreso_caja),
    toYmdCaracas(det?.fecha_transaccion),
    toYmdCaracas(p?.created_at),
  ].filter(Boolean);

  if (fechasOperacionOriginal.length === 0) return false;
  const maxFechaOriginal = fechasOperacionOriginal.reduce((max, f) => (f > max ? f : max), '');

  const fd = det?.factura_digital || {};
  const fdPadre = detPadre?.factura_digital || {};
  const fEmisionActual = [
    det?.fecha_emision_override,
    (fd.emitida || fd.numero_documento || fd.numero_control) ? (fd.fecha_emision || fd.raw_response?.resultado?.fechaEmision) : '',
    detPadre?.fecha_emision_override,
    (fdPadre?.emitida || fdPadre?.numero_documento || fdPadre?.numero_control) ? (fdPadre.fecha_emision || fdPadre.raw_response?.resultado?.fechaEmision) : '',
  ].map(toYmdCaracas).find(Boolean) || '';

  if (fEmisionActual && fEmisionActual >= '2026-12-01') {
    const fConc =
      toYmdCaracas(det?.fecha_conciliado) ||
      toYmdCaracas(detPadre?.fecha_conciliado) ||
      toYmdCaracas(det?.deuda_previa_at) ||
      toYmdCaracas(detPadre?.deuda_previa_at);
    if (fConc && fEmisionActual > fConc) return true;
  }

  return Boolean(fEmisionActual && maxFechaOriginal && fEmisionActual > maxFechaOriginal);
};

export const obtenerFechaEfectivaCuadre = (
  p: any,
  detArg?: any,
  pagoPorIdOrDetPadre?: Map<string, any> | any
): Date => {
  const det = detArg ? parseDetSafe(detArg) : parseDetSafe(p?.detalles);
  const corrList = Array.isArray(det?.correcciones_reporte) ? det.correcciones_reporte : [];
  const lastCorr = corrList.length > 0 ? corrList[corrList.length - 1] : null;
  const corrTieneFecha = Boolean(
    lastCorr?.fecha_nueva &&
    String(lastCorr.fecha_anterior || '').slice(0, 10) !== String(lastCorr.fecha_nueva).slice(0, 10)
  );
  if (corrTieneFecha && lastCorr?.fecha_nueva) {
    const dCorr = parseFechaCaracas(lastCorr.fecha_nueva);
    if (dCorr) return dCorr;
  }

  if (!esTarjetaPosPago(p, det)) {
    let detPadre: any = null;
    if (pagoPorIdOrDetPadre instanceof Map) {
      const pagoPadre = det?.pago_principal_id ? pagoPorIdOrDetPadre.get(String(det.pago_principal_id)) : null;
      detPadre = pagoPadre ? parseDetSafe(pagoPadre.detalles) : null;
    } else if (pagoPorIdOrDetPadre && typeof pagoPorIdOrDetPadre === 'object') {
      detPadre = parseDetSafe(pagoPorIdOrDetPadre);
    }

    const fd = det?.factura_digital || {};
    const fdPadre = detPadre?.factura_digital || {};
    const rc0 = Array.isArray(det?.recibo_caja) ? det.recibo_caja[0] : det?.recibo_caja;
    const rcPadre0 = Array.isArray(detPadre?.recibo_caja) ? detPadre.recibo_caja[0] : detPadre?.recibo_caja;

    const previasValidas = obtenerPreviasValidas(det, detPadre);
    const esReemisionConPrevia = previasValidas.length > 0 && esReemisionPosteriorFactura(p, det, detPadre);
    const esEmisionPosteriorSinPrevia = previasValidas.length === 0 && esEmisionPosteriorAConciliacionSinPrevia(p, det, detPadre);
    const fPreviaMin = esReemisionConPrevia ? obtenerFechaPreviaMinimaYmd(previasValidas) : '';

    const candidatos = esReemisionConPrevia
      ? [
          rc0?.fechaEmision,
          rcPadre0?.fechaEmision,
          det?.fecha_conciliado ? toYmdCaracas(det.fecha_conciliado) : '',
          fPreviaMin,
          det?.fecha_transaccion,
          rc0?.fechaIngresoCaja,
          rcPadre0?.fechaIngresoCaja,
          det?.fecha_ingreso_caja,
        ]
      : esEmisionPosteriorSinPrevia
      ? [
          rc0?.fechaEmision,
          rcPadre0?.fechaEmision,
          det?.fecha_conciliado ? toYmdCaracas(det.fecha_conciliado) : '',
          detPadre?.fecha_conciliado ? toYmdCaracas(detPadre.fecha_conciliado) : '',
          det?.deuda_previa_at ? toYmdCaracas(det.deuda_previa_at) : '',
          detPadre?.deuda_previa_at ? toYmdCaracas(detPadre.deuda_previa_at) : '',
          det?.fecha_transaccion,
          rc0?.fechaIngresoCaja,
          rcPadre0?.fechaIngresoCaja,
          det?.fecha_ingreso_caja,
        ]
      : [
          det?.fecha_emision_override,
          (fd.emitida || fd.numero_documento || fd.numero_control) ? (fd.fecha_emision || fd.raw_response?.resultado?.fechaEmision) : '',
          detPadre?.fecha_emision_override,
          (fdPadre?.emitida || fdPadre?.numero_documento || fdPadre?.numero_control) ? (fdPadre.fecha_emision || fdPadre.raw_response?.resultado?.fechaEmision) : '',
          rc0?.fechaEmision,
          rcPadre0?.fechaEmision,
          det?.fecha_transaccion,
          rc0?.fechaIngresoCaja,
          rcPadre0?.fechaIngresoCaja,
          det?.fecha_ingreso_caja,
        ];

    for (let ci = 0; ci < candidatos.length; ci++) {
      const dCand = parseFechaCaracas(candidatos[ci]);
      if (dCand) return dCand;
    }
    const createdStr = String(p?.created_at || '');
    if (createdStr.includes('T16:00:00') && det?.recibo_caja_at) {
      const dReal = new Date(det.recibo_caja_at);
      if (!isNaN(dReal.getTime())) return dReal;
    }
  }

  return new Date(p?.created_at);
};

export const obtenerFechaEfectivaCuadreYmd = (
  p: any,
  detArg?: any,
  pagoPorIdOrDetPadre?: Map<string, any> | any
): string => {
  const d = obtenerFechaEfectivaCuadre(p, detArg, pagoPorIdOrDetPadre);
  if (!isNaN(d.getTime())) {
    try {
      return normalizarAnioYmd(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Caracas' }).format(d));
    } catch {
      return normalizarAnioYmd(d.toISOString().slice(0, 10));
    }
  }
  return toYmdCaracas(p?.created_at);
};

export const obtenerFechaEfectivaConciliacion = (
  p: any,
  detArg?: any,
  pagoPorIdOrDetPadre?: Map<string, any> | any
): Date => {
  const det = detArg ? parseDetSafe(detArg) : parseDetSafe(p?.detalles);
  const corrList = Array.isArray(det?.correcciones_reporte) ? det.correcciones_reporte : [];
  const lastCorr = corrList.length > 0 ? corrList[corrList.length - 1] : null;
  const corrTieneFecha = Boolean(
    lastCorr?.fecha_nueva &&
    String(lastCorr.fecha_anterior || '').slice(0, 10) !== String(lastCorr.fecha_nueva).slice(0, 10)
  );
  if (corrTieneFecha && lastCorr?.fecha_nueva) {
    const dCorr = parseFechaCaracas(lastCorr.fecha_nueva);
    if (dCorr) return dCorr;
  }

  if (!esTarjetaPosPago(p, det)) {
    let detPadre: any = null;
    if (pagoPorIdOrDetPadre instanceof Map) {
      const pagoPadre = det?.pago_principal_id ? pagoPorIdOrDetPadre.get(String(det.pago_principal_id)) : null;
      detPadre = pagoPadre ? parseDetSafe(pagoPadre.detalles) : null;
    } else if (pagoPorIdOrDetPadre && typeof pagoPorIdOrDetPadre === 'object') {
      detPadre = parseDetSafe(pagoPorIdOrDetPadre);
    }

    const fd = det?.factura_digital || {};
    const fdPadre = detPadre?.factura_digital || {};
    const rc0 = Array.isArray(det?.recibo_caja) ? det.recibo_caja[0] : det?.recibo_caja;
    const rcPadre0 = Array.isArray(detPadre?.recibo_caja) ? detPadre.recibo_caja[0] : detPadre?.recibo_caja;

    const previasValidas = obtenerPreviasValidas(det, detPadre);
    const esReemisionConPrevia = previasValidas.length > 0 && esReemisionPosteriorFactura(p, det, detPadre);
    const esEmisionPosteriorSinPrevia = previasValidas.length === 0 && esEmisionPosteriorAConciliacionSinPrevia(p, det, detPadre);
    const fPreviaMin = esReemisionConPrevia ? obtenerFechaPreviaMinimaYmd(previasValidas) : '';

    // 1) Preservar 100% los cierres históricos de Septiembre-Noviembre sin mover ningún pago de Oct/Nov
    const candidatosLegacy = (esReemisionConPrevia || esEmisionPosteriorSinPrevia)
      ? [
          rc0?.fechaEmision,
          rcPadre0?.fechaEmision,
          det?.fecha_conciliado ? toYmdCaracas(det.fecha_conciliado) : '',
          detPadre?.fecha_conciliado ? toYmdCaracas(detPadre.fecha_conciliado) : '',
          fPreviaMin,
          det?.fecha_transaccion,
          rc0?.fechaIngresoCaja,
          rcPadre0?.fechaIngresoCaja,
          det?.fecha_ingreso_caja,
        ]
      : [
          det?.fecha_emision_override,
          (fd.emitida || fd.numero_documento || fd.numero_control) ? (fd.fecha_emision || fd.raw_response?.resultado?.fechaEmision) : '',
          detPadre?.fecha_emision_override,
          (fdPadre?.emitida || fdPadre?.numero_documento || fdPadre?.numero_control) ? (fdPadre.fecha_emision || fdPadre.raw_response?.resultado?.fechaEmision) : '',
          rc0?.fechaEmision,
          rcPadre0?.fechaEmision,
          det?.fecha_transaccion,
          rc0?.fechaIngresoCaja,
          rcPadre0?.fechaIngresoCaja,
          det?.fecha_ingreso_caja,
        ];

    let legacyYmd = '';
    for (let ci = 0; ci < candidatosLegacy.length; ci++) {
      const y = toYmdCaracas(candidatosLegacy[ci]);
      if (y) {
        legacyYmd = y;
        break;
      }
    }
    if (!legacyYmd) {
      const createdStr = String(p?.created_at || '');
      if (createdStr.includes('T16:00:00') && det?.recibo_caja_at) {
        legacyYmd = toYmdCaracas(det.recibo_caja_at);
      } else {
        legacyYmd = toYmdCaracas(p?.created_at);
      }
    }

    if (legacyYmd >= '2026-09-01' && legacyYmd <= '2026-11-30') {
      const dHist = parseFechaCaracas(legacyYmd);
      if (dHist) return dHist;
    }

    // 2) Operaciones de Diciembre (>= 2026-12-01): la fecha de conciliación es invariable ante la emisión o asignación de factura
    const fConcDic =
      toYmdCaracas(det?.fecha_conciliado) ||
      toYmdCaracas(detPadre?.fecha_conciliado) ||
      toYmdCaracas(det?.deuda_previa_at) ||
      toYmdCaracas(detPadre?.deuda_previa_at);

    const candidatosDic = [
      fConcDic,
      rc0?.fechaEmision,
      rcPadre0?.fechaEmision,
      ...(esReemisionConPrevia && fPreviaMin >= '2026-12-01' ? [fPreviaMin] : []),
      rc0?.fechaIngresoCaja,
      rcPadre0?.fechaIngresoCaja,
      det?.fecha_ingreso_caja,
      det?.fecha_transaccion,
      p?.created_at,
    ];

    const ymdDic = candidatosDic.map(toYmdCaracas).find(d => Boolean(d && d >= '2026-12-01')) || '';
    if (ymdDic) {
      const dDic = parseFechaCaracas(ymdDic);
      if (dDic) return dDic;
    }

    if (legacyYmd) {
      const dLeg = parseFechaCaracas(legacyYmd);
      if (dLeg) return dLeg;
    }
  }

  return new Date(p?.created_at);
};

export const obtenerFechaEfectivaConciliacionYmd = (
  p: any,
  detArg?: any,
  pagoPorIdOrDetPadre?: Map<string, any> | any
): string => {
  const d = obtenerFechaEfectivaConciliacion(p, detArg, pagoPorIdOrDetPadre);
  if (!isNaN(d.getTime())) {
    try {
      return normalizarAnioYmd(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Caracas' }).format(d));
    } catch {
      return normalizarAnioYmd(d.toISOString().slice(0, 10));
    }
  }
  return toYmdCaracas(p?.created_at);
};
