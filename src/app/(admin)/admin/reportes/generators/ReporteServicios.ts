import ExcelJS from 'exceljs';
import { saveAs } from 'file-saver';
import { supabase } from '@/lib/supabase';
import { logos } from '@/lib/logosBase64';

const BORDE: Partial<ExcelJS.Borders> = {
  top: { style: 'thin' },
  left: { style: 'thin' },
  bottom: { style: 'thin' },
  right: { style: 'thin' },
};

const cleanId = (s: any) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

const fechaVE = (d: any): string => {
  if (!d) return '';
  const s = String(d).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const mDmy = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (mDmy) return `${mDmy[3]}-${mDmy[2]}-${mDmy[1]}`;
  const x = new Date(s);
  return isNaN(x.getTime()) ? '' : new Date(x.getTime() - 4 * 3600 * 1000).toISOString().slice(0, 10);
};

const dmy = (iso: string): string => {
  const [y, m, d] = String(iso || '').slice(0, 10).split('-');
  return d && m && y ? `${d}/${m}/${y}` : iso;
};

const TIPO_LABEL: Record<string, string> = {
  especial: 'Servicio Especial',
  extraordinario: 'Servicio Extraordinario',
  inspeccion: 'Inspección',
  visto_bueno: 'Visto Bueno Ambiental',
  tala_poda: 'Permisos (Tala/Poda)',
};

export interface GenerarReporteServiciosOptions {
  servicios?: any[];
  pagos?: any[];
  contribuyentes?: any[];
  fechaInicio?: string;
  fechaFin?: string;
  tipoFiltro?: string; // 'Todos' | 'esp_ext' | 'especial' | 'extraordinario' | 'inspeccion' | 'visto_bueno' | 'tala_poda'
  estadoFiltro?: string; // 'Todos' | 'Pagado' | 'Pendiente' | 'Por Verificar'
}

export async function generarReporteServiciosExcel(opts: GenerarReporteServiciosOptions = {}) {
  const {
    contribuyentes = [],
    fechaInicio = '',
    fechaFin = '',
    tipoFiltro = 'Todos',
    estadoFiltro = 'Todos',
  } = opts;

  // 1. Obtener registros frescos de servicios_especiales desde Supabase si no se pasaron
  let listaServicios: any[] = Array.isArray(opts.servicios) && opts.servicios.length > 0 ? opts.servicios : [];
  if (listaServicios.length === 0) {
    const { data, error } = await supabase
      .from('servicios_especiales')
      .select('*')
      .order('created_at', { ascending: true });
    if (error) {
      alert('Error al consultar los servicios en base de datos: ' + error.message);
      return;
    }
    listaServicios = data || [];
  }

  // 2. Cargar pagos vinculados (filtrando directamente por identidades de los servicios para no truncar pagos con el límite general)
  // para determinar fecha(s) de transacción bancaria exacta(s), fecha de emisión de factura y monto total pagado/facturado
  const pagoFechasListPorRef = new Map<string, string[]>();
  const pagoFechaUltimaPorRef = new Map<string, string>();
  const pagoFechaPorId = new Map<string, string>();
  const pagoFechaEmisionPorRef = new Map<string, string>();
  const pagoFechaEmisionPorId = new Map<string, string>();
  const pagoMontoPorRef = new Map<string, number>();
  const pagoMontoFacturaPorRef = new Map<string, number>();
  const pagoMontoPorId = new Map<string, number>();
  try {
    let pagosFuente = Array.isArray(opts.pagos) && opts.pagos.length > 0 ? opts.pagos : [];
    if (pagosFuente.length === 0) {
      const identsSet = new Set<string>();
      listaServicios.forEach((s: any) => {
        const rawId = String(s.identidad || '').trim().toUpperCase();
        if (rawId) {
          identsSet.add(rawId);
          const noH = rawId.replace(/-/g, '');
          identsSet.add(noH);
          if (/^[VEJPG]\d+$/.test(noH)) identsSet.add(`${noH[0]}-${noH.slice(1)}`);
        }
      });
      const idArr = Array.from(identsSet);
      const fetchedPagos: any[] = [];
      for (let i = 0; i < idArr.length; i += 100) {
        const chunk = idArr.slice(i, i + 100);
        const { data: pChunk } = await supabase
          .from('pagos_reportados')
          .select('id, identidad, referencia, monto, estado, created_at, detalles')
          .not('estado', 'in', '(Rechazado,Reversado,Condonado,Anulado)')
          .in('identidad', chunk);
        if (pChunk) fetchedPagos.push(...pChunk);
      }
      // Si por algún motivo un servicio fue pagado bajo otra identidad, complementar con los pagos recientes que tengan servicios
      const seenIds = new Set(fetchedPagos.map((p: any) => p.id));
      const { data: pRecent } = await supabase
        .from('pagos_reportados')
        .select('id, identidad, referencia, monto, estado, created_at, detalles')
        .not('estado', 'in', '(Rechazado,Reversado,Condonado,Anulado)')
        .order('created_at', { ascending: false })
        .limit(1500);
      (pRecent || []).forEach((p: any) => {
        if (!seenIds.has(p.id)) {
          seenIds.add(p.id);
          fetchedPagos.push(p);
        }
      });
      pagosFuente = fetchedPagos;
    }

    // Ordenar cronológicamente ascendente para que en multi-transferencia las fechas queden en orden (ej. 16/11/2026, 19/11/2026)
    const pagosOrdenados = [...pagosFuente].sort((a: any, b: any) =>
      String(a.created_at || '').localeCompare(String(b.created_at || ''))
    );

    pagosOrdenados.forEach((p: any) => {
      if (['Rechazado', 'Reversado', 'Condonado', 'Anulado'].includes(String(p.estado || ''))) return;
      let det: any = {};
      try {
        det = typeof p.detalles === 'string' ? JSON.parse(p.detalles) : (p.detalles || {});
      } catch {}
      // Consultar directamente la fecha de transacción bancaria (TRANSACCION) exactamente igual que en Conciliación
      const refClean = String(p.referencia || det?.referencia || '').trim().replace(/^RECH-/, '').split('-')[0];
      const createdYmd = p.created_at ? fechaVE(p.created_at) : '';
      const fTx = det?.fecha_transaccion ? fechaVE(det.fecha_transaccion) : '';
      const fBanco = det?.fecha_banco ? fechaVE(det.fecha_banco) : '';

      const listaPa = Array.isArray(det?.pagos_agregados)
        ? det.pagos_agregados.filter((pa: any) => (pa?.fechaTransaccion || pa?.fecha) && pa?.metodo !== 'Saldo a Favor')
        : [];
      const matchPa = refClean
        ? listaPa.find((pa: any) => String(pa?.referencia || '').trim() === refClean)
        : undefined;
      const fPaMatch = (matchPa?.fechaTransaccion || matchPa?.fecha)
        ? fechaVE(matchPa.fechaTransaccion || matchPa.fecha)
        : '';

      const listaFp = Array.isArray(det?.formasPago)
        ? det.formasPago.filter((fp: any) => fp?.fecha && fp?.descripcion !== 'Saldo a Favor')
        : [];
      const matchFp = refClean
        ? listaFp.find((fp: any) => String(fp?.referencia || '').trim() === refClean)
        : undefined;
      const fFpMatch = matchFp?.fecha ? fechaVE(matchFp.fecha) : '';

      const tipoPagoNorm = String(p.tipo || det?.tipo || '').trim();
      const esPosPago = /^(d[eé]bito|cr[eé]dito|tmd|tvd)\b|punto|tarjeta/i.test(tipoPagoNorm);
      const fOverride = fechaVE(det?.fecha_pago_override || det?.fecha_cuadre_override);

      let fTrans = '';
      if (esPosPago) {
        // Para pagos por Punto de Venta (Débito/Crédito/TMD/TVD), la transacción ocurre el mismo día que se pasa la tarjeta en Caja
        // (no debe sobrescribirse con un fecha_banco antiguo heredado de la fecha de solicitud del servicio).
        fTrans = fOverride || fTx || createdYmd || fPaMatch || fFpMatch || fBanco || fechaVE(det.fecha_ingreso_caja || p.created_at);
      } else if (fPaMatch && (!fTx || (fTx === createdYmd && fPaMatch !== createdYmd))) fTrans = fPaMatch;
      else if (fFpMatch && (!fTx || (fTx === createdYmd && fFpMatch !== createdYmd))) fTrans = fFpMatch;
      else if (fBanco && fTx === createdYmd && fBanco !== createdYmd) fTrans = fBanco;
      else fTrans = fTx || fPaMatch || fFpMatch || fBanco || fechaVE(det.fecha_ingreso_caja || p.created_at);

      // Fecha real de emisión de la factura o recibo oficial emitido al conciliar/cobrar el servicio
      const rc0 = Array.isArray(det?.recibo_caja) ? det.recibo_caja[0] : det?.recibo_caja;
      const fd = det?.factura_digital || {};
      const createdNonPlaceholder = (p.created_at && !String(p.created_at).includes('T16:00:00'))
        ? fechaVE(p.created_at)
        : '';
      const fEmisionFactura =
        fechaVE(det?.fecha_emision_override) ||
        ((fd?.emitida || fd?.numero_documento || fd?.numero_control)
          ? (fechaVE(fd?.fecha_emision) || fechaVE(fd?.raw_response?.resultado?.fechaEmision))
          : '') ||
        fechaVE(rc0?.fechaEmision) ||
        fechaVE(det?.fecha_conciliado) ||
        createdNonPlaceholder ||
        fechaVE(det?.recibo_digital?.fecha) ||
        '';

      const montoPagoRaw = Number(p.monto ?? det.monto_conciliado ?? det.monto_factura ?? det.total_seleccionado ?? 0) || 0;
      const montoFacturaOficial = Number(det.factura_digital?.monto_total ?? det.monto_neto_factura ?? det.monto_factura ?? det.total_seleccionado ?? 0) || 0;

      if (p.id && fTrans) pagoFechaPorId.set(String(p.id), fTrans);
      if (p.id && fEmisionFactura) pagoFechaEmisionPorId.set(String(p.id), fEmisionFactura);
      if (p.id && montoPagoRaw > 0) pagoMontoPorId.set(String(p.id), r2(montoPagoRaw));

      const servsEnPago = [
        ...(Array.isArray(det.servicios) ? det.servicios : []),
        ...(Array.isArray(det.tala_poda) ? det.tala_poda : []),
        ...(Array.isArray(det.recibos) ? det.recibos : []),
      ];
      const refsSet = new Set(
        servsEnPago
          .map((item: any) => String(typeof item === 'string' ? item : (item?.referencia || item?.id || '')).trim().toUpperCase())
          .filter(Boolean)
      );
      // También detectar referencias SRV-... / TALA-... / INSP-... / VB-... dentro del JSON de detalles
      const detStr = JSON.stringify(det).toUpperCase();
      const matchedTokens = detStr.match(/SRV-[A-Z0-9-]+|TALA-[A-Z0-9-]+|INSP-[A-Z0-9-]+|VB-[A-Z0-9-]+/g);
      if (matchedTokens) matchedTokens.forEach((tk: string) => refsSet.add(tk));

      // Extraer también fechas de formasPago en caso de multi-transferencia consolidada en un solo registro
      const fechasTransPago: string[] = [];
      if (fTrans) fechasTransPago.push(fTrans);
      if (Array.isArray(det.formasPago) && det.formasPago.length > 1) {
        det.formasPago.forEach((fp: any) => {
          const fFp = fechaVE(fp?.fecha);
          if (fFp && !fechasTransPago.includes(fFp)) fechasTransPago.push(fFp);
        });
      }
      fechasTransPago.sort();

      const uniqueServs = Array.from(refsSet);
      uniqueServs.forEach((refS: string) => {
        if (fEmisionFactura) {
          pagoFechaEmisionPorRef.set(refS, fEmisionFactura);
        }
        if (fechasTransPago.length > 0) {
          const prevList = pagoFechasListPorRef.get(refS) || [];
          fechasTransPago.forEach(ft => {
            if (!prevList.includes(ft)) prevList.push(ft);
          });
          prevList.sort();
          pagoFechasListPorRef.set(refS, prevList);
          pagoFechaUltimaPorRef.set(refS, prevList[prevList.length - 1]);
        }
        if (uniqueServs.length === 1) {
          if (montoFacturaOficial > 0 && (det.pagos_agregados || det.es_abono_integrado || det.abono_completado || (Array.isArray(det.formasPago) && det.formasPago.length > 1))) {
            pagoMontoFacturaPorRef.set(refS, r2(montoFacturaOficial));
          }
          if (montoPagoRaw > 0) {
            pagoMontoPorRef.set(refS, r2((pagoMontoPorRef.get(refS) || 0) + montoPagoRaw));
          }
        }
      });
    });
  } catch (e) {
    console.warn('No se pudo cruzar pagos para ReporteServicios:', e);
  }

  // 3. Si ya vienen servicios pre-filtrados desde la pantalla (ej. filtro de mes actual), respetarlos directamente;
  // si se filtra por rango de fechas, considerar la fecha de transacción bancaria (si ya está Pagado) para que cada servicio
  // salga en el mes en que realmente fue pagado.
  const filtrados = (Array.isArray(opts.servicios) && opts.servicios.length > 0)
    ? [...opts.servicios]
    : listaServicios.filter((s: any) => {
    const refUpper = String(s.referencia || '').trim().toUpperCase();
    const fPagoDet =
      s.fecha_pago ||
      (s.pago_id ? pagoFechaPorId.get(String(s.pago_id)) : '') ||
      (refUpper ? pagoFechaUltimaPorRef.get(refUpper) : '');
    const fCreacion = s.created_at ? fechaVE(s.created_at) : '';
    const fBase = (String(s.estado || '') === 'Pagado' && fPagoDet)
      ? fPagoDet
      : ((s.fecha && s.fecha_evento && s.fecha === s.fecha_evento && fCreacion)
          ? fCreacion
          : (fechaVE(s.fecha) || fCreacion));

    if (fechaInicio && fBase && fBase < fechaInicio) return false;
    if (fechaFin && fBase && fBase > fechaFin) return false;

    const t = String(s.tipo || '').toLowerCase();
    if (tipoFiltro === 'esp_ext') {
      if (t !== 'especial' && t !== 'extraordinario') return false;
    } else if (tipoFiltro && tipoFiltro !== 'Todos') {
      if (t !== tipoFiltro) return false;
    }

    if (estadoFiltro && estadoFiltro !== 'Todos') {
      const est = String(s.estado || 'Pendiente');
      if (estadoFiltro === 'Por Verificar') {
        if (est !== 'Por Verificar' && est !== 'En Revisión') return false;
      } else if (est !== estadoFiltro) {
        return false;
      }
    }

    return true;
  });

  if (filtrados.length === 0) {
    alert('No hay servicios registrados con los filtros seleccionados.');
    return;
  }

  // Ordenar cronológicamente por fecha efectiva (transacción bancaria o creación)
  filtrados.sort((a: any, b: any) => {
    const refA = String(a.referencia || '').trim().toUpperCase();
    const refB = String(b.referencia || '').trim().toUpperCase();
    const fa = a.fecha_pago || (refA ? pagoFechaUltimaPorRef.get(refA) : '') || a.created_at || a.fecha || '';
    const fb = b.fecha_pago || (refB ? pagoFechaUltimaPorRef.get(refB) : '') || b.created_at || b.fecha || '';
    return String(fa).localeCompare(String(fb));
  });

  // 4. Cargar mapa de inmuebles por identidad para resolver código URB y dirección cuando no estén en el servicio
  const inmByIdentidad = new Map<string, { codigo: string; direccion: string }>();
  try {
    const idents = Array.from(
      new Set(
        filtrados
          .filter((s: any) => !s.inmueble && s.identidad)
          .map((s: any) => String(s.identidad).trim().toUpperCase())
          .filter(Boolean)
      )
    );
    if (idents.length > 0) {
      const { data: inms } = await supabase
        .from('inmuebles')
        .select('inmueble, identidad, direccion, padre_id')
        .in('identidad', idents);
      (inms || []).forEach((r: any) => {
        const cid = cleanId(r.identidad);
        if (cid && (!inmByIdentidad.has(cid) || !r.padre_id)) {
          inmByIdentidad.set(cid, {
            codigo: String(r.inmueble || '').trim().toUpperCase(),
            direccion: String(r.direccion || '').trim(),
          });
        }
      });
    }
  } catch (e) {
    console.warn('No se pudo cargar mapa de inmuebles para ReporteServicios:', e);
  }

  // 5. Construir libro de Excel con el formato exacto de "Reporte de Servicios Especiales y Extraordinarios.xlsx"
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Reporte Servicios Esp-Ext', {
    views: [{ showGridLines: true }],
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });

  ws.columns = [
    { key: 'tipo', width: 20 },
    { key: 'fecha', width: 18 },
    { key: 'codigo', width: 15 },
    { key: 'nombre', width: 52 },
    { key: 'direccion', width: 42 },
    { key: 'fecha_realizar', width: 22 },
    { key: 'monto', width: 16 },
    { key: 'pagado', width: 24 },
  ];

  const addLogo = (base64Str: string, colFrom: number, rowFrom: number, width: number, height: number) => {
    try {
      if (!base64Str) return;
      const base64Data = base64Str.split(',')[1] || base64Str;
      const imageId = wb.addImage({ base64: base64Data, extension: 'png' });
      ws.addImage(imageId, {
        tl: { col: colFrom, row: rowFrom } as any,
        ext: { width, height },
      });
    } catch (e) {
      console.warn('No se pudo incrustar logo en ReporteServicios:', e);
    }
  };

  // Filas 1 a 5 de encabezado institucional con altura explícita
  for (let r = 1; r <= 4; r++) {
    const hRow = ws.addRow([]);
    hRow.height = 20;
  }
  const sepRow = ws.addRow([]);
  sepRow.height = 10;

  // Logos superiores bien proporcionados y visibles (Instituto a la izquierda, IAMEC a la derecha)
  addLogo((logos as any).instituto || logos.alcaldia, 0.2, 0.15, 195, 66);
  addLogo(logos.iamec, 6.05, 0.2, 195, 60);

  const headerLines = [
    { txt: 'REPÚBLICA BOLIVARIANA DE VENEZUELA - ESTADO CARABOBO', size: 10, color: 'FF000000' },
    { txt: 'INSTITUTO AUTÓNOMO MUNICIPAL DE ECOSOCIALISMO DE NAGUANAGUA (IAMEC)', size: 11.5, color: 'FF000000' },
    { txt: 'GESTIÓN INTEGRAL DE RESIDUOS Y SERVICIOS ESPECIALES', size: 10.5, color: 'FF166534' },
    {
      txt: fechaInicio && fechaFin
        ? `RIF: G-20008614-9   |   Período: ${dmy(fechaInicio)} al ${dmy(fechaFin)}`
        : 'RIF: G-20008614-9',
      size: 9.5,
      color: 'FF334155',
    },
  ];
  headerLines.forEach((l, idx) => {
    const rNum = idx + 1;
    ws.mergeCells(`D${rNum}:E${rNum}`);
    const c = ws.getCell(`D${rNum}`);
    c.value = l.txt;
    c.font = { name: 'Calibri', size: l.size, bold: true, color: { argb: l.color } };
    c.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  // Fila 6: Cinta verde "SERVICIOS ESPECIALES Y EXTRAORDINARIOS"
  const tituloCinta =
    tipoFiltro && tipoFiltro !== 'Todos' && tipoFiltro !== 'esp_ext' && TIPO_LABEL[tipoFiltro]
      ? `REPORTE DE ${TIPO_LABEL[tipoFiltro].toUpperCase()}`
      : 'SERVICIOS ESPECIALES Y EXTRAORDINARIOS';

  const row6 = ws.getRow(6);
  row6.height = 22;
  ws.mergeCells('A6:H6');
  for (let c = 1; c <= 8; c++) {
    const cell = row6.getCell(c);
    cell.value = tituloCinta;
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF92D050' } };
    cell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF000000' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    cell.border = BORDE;
  }

  // Fila 7: Encabezados de tabla
  const headers = [
    'Tipo de Servicio',
    'Fecha de emisión de factura',
    'Código',
    'Nombre',
    'Dirección',
    'Fecha a realizar el servicio',
    'Monto a Pagar',
    'Fecha de transacción bancaria',
  ];
  const row7 = ws.getRow(7);
  row7.height = 30.75;
  headers.forEach((h, idx) => {
    const cell = row7.getCell(idx + 1);
    cell.value = h;
    cell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF000000' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    cell.border = BORDE;
  });

  // Filas de datos (desde fila 8)
  const startDataRow = 8;
  let sumaMonto = 0;

  filtrados.forEach((s: any) => {
    const tipoKey = String(s.tipo || '').toLowerCase();
    const tipoLabel = TIPO_LABEL[tipoKey] || String(s.tipo || 'Servicio Especial');

    // Fecha de emisión de factura (prioriza la fecha real de emisión de factura digital / recibo de caja del pago; si aún está pendiente, la fecha de solicitud)
    const refUpperEmision = String(s.referencia || '').trim().toUpperCase();
    const fEmisionDetectada =
      (refUpperEmision ? pagoFechaEmisionPorRef.get(refUpperEmision) : '') ||
      (s.pago_id ? pagoFechaEmisionPorId.get(String(s.pago_id)) : '') ||
      (s.fecha_emision_factura ? fechaVE(s.fecha_emision_factura) : '');
    const fCreacion = s.created_at ? fechaVE(s.created_at) : '';
    const fSolicitudISO = (s.fecha && s.fecha_evento && s.fecha === s.fecha_evento && fCreacion)
      ? fCreacion
      : (fechaVE(s.fecha) || fCreacion);
    const fEmisionISO = fEmisionDetectada || fSolicitudISO;
    const fechaEmisionTexto = fEmisionISO ? dmy(fEmisionISO) : '';

    // Código (URB... si existe, o referencia del servicio)
    const cid = cleanId(s.identidad);
    const inmInfo = cid ? inmByIdentidad.get(cid) : undefined;
    const cnt = cid ? contribuyentes.find((x: any) => cleanId(x.Identidad || x.identidad) === cid) : undefined;
    const codContrib = String(cnt?.CodCont || cnt?.cod_cont || '').split(/\s+/).filter(Boolean)[0] || '';
    const codigoFinal = String(s.inmueble || inmInfo?.codigo || codContrib || s.referencia || 'S/C').trim().toUpperCase();

    // Nombre (Contribuyente; y únicamente si es Servicio Especial con nombre_evento corto, agregarlo entre paréntesis)
    const contribNombre = String(s.contribuyente || cnt?.Contribuyente || s.identidad || '').trim();
    const eventoRaw = tipoKey === 'especial' ? String(s.nombre_evento || '').trim() : '';
    const esDescGenerica = /^(Servicio Especial|Servicio Extraordinario|Inspecci[oó]n|Visto Bueno|Permiso|Tala|Poda|Verificaci[oó]n|Material)/i.test(eventoRaw);
    const mostrarEvento =
      eventoRaw &&
      eventoRaw.length <= 50 &&
      !esDescGenerica &&
      eventoRaw.toUpperCase() !== contribNombre.toUpperCase() &&
      !contribNombre.toUpperCase().includes(eventoRaw.toUpperCase());
    const nombreFinal = mostrarEvento ? `${contribNombre} (${eventoRaw})` : contribNombre;

    // Dirección
    let direccionRaw = String(
      s.direccion_evento ||
      s.lugar ||
      s.direccion ||
      inmInfo?.direccion ||
      cnt?.Direccion ||
      ''
    ).trim();
    if (!direccionRaw && s.descripcion) {
      const mDir = String(s.descripcion).match(/Dir:\s*([^(]+)/i);
      if (mDir && mDir[1]) direccionRaw = mDir[1].trim();
    }
    const direccionFinal = direccionRaw;

    // Fecha a Realizar
    const fDesde = fechaVE(s.fecha_evento || s.fecha || '');
    const fHasta = fechaVE(
      s.fecha_evento_hasta ||
      String(s.notas || '').match(/\[FECHA_HASTA:([^\]]*)\]/)?.[1] ||
      ''
    );
    let fechaRealizarTexto = fDesde ? dmy(fDesde) : '';
    if (fDesde && fHasta && fDesde !== fHasta) {
      const [y1, m1, d1] = fDesde.split('-');
      const [y2, m2, d2] = fHasta.split('-');
      if (y1 === y2 && m1 === m2) {
        fechaRealizarTexto = `${d1}-${d2}/${m1}/${y1}`;
      } else if (y1 === y2) {
        fechaRealizarTexto = `${d1}/${m1} al ${d2}/${m2}/${y2}`;
      } else {
        fechaRealizarTexto = `${d1}/${m1}/${y1} al ${d2}/${m2}/${y2}`;
      }
    }

    // Fecha(s) de transacción bancaria (registrada(s) en Conciliación) y Monto real consolidado
    const refUpper = String(s.referencia || '').trim().toUpperCase();
    const listaFechasTrans =
      (refUpper && pagoFechasListPorRef.get(refUpper)?.length)
        ? pagoFechasListPorRef.get(refUpper)!
        : (Array.isArray(s.fechas_transaccion) && s.fechas_transaccion.length > 0
            ? s.fechas_transaccion
            : []);
    const fPagoDetectada =
      listaFechasTrans.length > 0
        ? listaFechasTrans[listaFechasTrans.length - 1]
        : ((s.pago_id ? pagoFechaPorId.get(String(s.pago_id)) : '') ||
           (refUpper ? pagoFechaUltimaPorRef.get(refUpper) : '') ||
           (s.fecha_pago ? fechaVE(s.fecha_pago) : ''));

    const montoPagadoDetectado =
      (refUpper ? pagoMontoFacturaPorRef.get(refUpper) : undefined) ??
      (s.pago_id ? pagoMontoPorId.get(String(s.pago_id)) : undefined) ??
      (refUpper ? pagoMontoPorRef.get(refUpper) : undefined) ??
      (s.monto_pagado ? Number(s.monto_pagado) : undefined);

    const montoNum = r2(
      (String(s.estado || '') === 'Pagado' || fPagoDetectada) && montoPagadoDetectado && montoPagadoDetectado > 0
        ? montoPagadoDetectado
        : Number(s.monto ?? s.monto_bs ?? 0)
    );
    sumaMonto = r2(sumaMonto + montoNum);

    let pagadoTexto = '';
    if (String(s.estado || '') === 'Pagado' || fPagoDetectada) {
      if (listaFechasTrans.length > 1) {
        pagadoTexto = listaFechasTrans.map((f: string) => dmy(f)).join(', ');
      } else {
        const fPagISO = fPagoDetectada || fEmisionISO || fechaVE(s.fecha);
        pagadoTexto = fPagISO ? dmy(fPagISO) : 'Pagado';
      }
    } else if (String(s.estado || '') === 'Por Verificar' || String(s.estado || '') === 'En Revisión') {
      pagadoTexto = 'Por Verificar';
    } else {
      pagadoTexto = 'Pendiente';
    }

    const r = ws.addRow([
      tipoLabel,
      fechaEmisionTexto,
      codigoFinal,
      nombreFinal,
      direccionFinal,
      fechaRealizarTexto,
      montoNum,
      pagadoTexto,
    ]);

    // Calcular altura explícita de la fila considerando texto en mayúsculas (Nombre ancho 52, Dirección ancho 42)
    // para que los visores de Excel/Numbers/QuickLook posicionen los logos inferiores siempre debajo del TOTAL.
    const linesNombre = Math.max(1, Math.ceil(nombreFinal.length / 36));
    const linesDir = Math.max(1, Math.ceil(direccionFinal.length / 28));
    const maxLines = Math.max(linesNombre, linesDir);
    r.height = maxLines === 1 ? 22 : maxLines === 2 ? 36 : maxLines * 17 + 6;

    r.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      cell.border = BORDE;
      cell.font = {
        name: 'Calibri',
        size: 11,
        bold: colNumber === 7,
        color: { argb: 'FF000000' },
      };
      if (colNumber === 4) {
        cell.alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
      } else {
        cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      }
      if (colNumber === 7) {
        cell.numFmt = '"Bs. "#,##0.00';
      }
    });
  });

  const endDataRow = ws.rowCount;

  // Fila de TOTAL (amarilla en columnas F y G)
  const totalRow = ws.addRow(['', '', '', '', '', 'TOTAL', { formula: `SUM(G${startDataRow}:G${endDataRow})`, result: sumaMonto }, '']);
  totalRow.height = 22;
  const cellTotalLabel = totalRow.getCell(6);
  cellTotalLabel.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF00' } };
  cellTotalLabel.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF000000' } };
  cellTotalLabel.alignment = { horizontal: 'center', vertical: 'middle' };
  cellTotalLabel.border = BORDE;

  const cellTotalVal = totalRow.getCell(7);
  cellTotalVal.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF00' } };
  cellTotalVal.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF000000' } };
  cellTotalVal.numFmt = '"Bs. "#,##0.00';
  cellTotalVal.alignment = { horizontal: 'center', vertical: 'middle' };
  cellTotalVal.border = BORDE;

  // Filas inferiores explícitas e incrustación de los 3 logos institucionales debajo de la tabla
  for (let i = 0; i < 4; i++) {
    const fr = ws.addRow([]);
    fr.height = 20;
  }
  const footerStartRow = totalRow.number + 1;
  addLogo((logos as any).naguanaguaTeQuiero, 0.4, footerStartRow + 0.1, 145, 58);
  addLogo((logos as any).lacava, 3.4, footerStartRow + 0.45, 140, 36);
  addLogo((logos as any).elizabeth, 5.9, footerStartRow + 0.5, 165, 31);

  const buffer = await wb.xlsx.writeBuffer();
  const rangoNombre = fechaInicio && fechaFin ? `_${fechaInicio}_al_${fechaFin}` : '';
  saveAs(
    new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
    `Reporte_de_Servicios_Especiales_y_Extraordinarios${rangoNombre}.xlsx`
  );
}
