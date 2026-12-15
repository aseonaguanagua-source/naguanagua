import ExcelJS from 'exceljs';
import { saveAs } from 'file-saver';
import { supabase } from '@/lib/supabase';
import { fetchAllPaginated } from '@/lib/supabasePaginate';
import { parseDet, montosPago, cargarInmMapPagos, codigosDePago, resolverCodigoPrincipalInm } from './LibroVentas';
import { obtenerNroReciboWeb } from './ReporteRecibosPagos';
import { clasificarBancoDestino } from '@/lib/cuentasBancarias';
import { logos } from '@/lib/logosBase64';
import { aplicarMontoReporte } from '../montoReporte';
import { cargarPagosReporteCompleto } from '@/lib/cargarPagosReporte';
import { esReemisionPosteriorFactura } from '@/lib/fechaEfectivaCuadre';

function insertarEncabezadoLogos(
  wb: any,
  ws: any,
  titulo: string,
  subtitulo: string,
  opts: {
    leftCol: number;
    rightCol: number;
    textColStart: number;
    textColEnd: number;
    logoW?: number;
    logoH?: number;
    rightLogoW?: number;
    rightLogoH?: number;
  }
) {
  for (let r = 1; r <= 4; r++) {
    ws.getRow(r).height = 18;
  }
  const addImg = (base64Str: string, colFrom: number, rowFrom: number, width: number, height: number) => {
    try {
      if (!base64Str) return;
      const base64Data = base64Str.split(',')[1] || base64Str;
      const imageId = wb.addImage({ base64: base64Data, extension: 'png' });
      ws.addImage(imageId, {
        tl: { col: colFrom, row: rowFrom },
        ext: { width, height },
      });
    } catch (e) {
      console.warn('No se pudo incrustar logo en ReportesCaja:', e);
    }
  };
  addImg((logos as any).instituto || logos.alcaldia, opts.leftCol, 0.15, opts.logoW || 135, opts.logoH || 45);
  addImg(logos.iamec, opts.rightCol, 0.18, opts.rightLogoW || 135, opts.rightLogoH || 42);

  const lines = [
    { txt: 'REPÚBLICA BOLIVARIANA DE VENEZUELA - ESTADO CARABOBO', size: 10, bold: true, color: 'FF000000' },
    { txt: 'INSTITUTO AUTÓNOMO MUNICIPAL DE ECOSOCIALISMO DE NAGUANAGUA (IAMEC)', size: 10.5, bold: true, color: 'FF000000' },
    { txt: titulo, size: 11, bold: true, color: 'FF1F4E78' },
    { txt: subtitulo, size: 9.5, bold: true, color: 'FF334155' },
  ];
  lines.forEach((l, idx) => {
    const rowNum = idx + 1;
    ws.mergeCells(rowNum, opts.textColStart, rowNum, opts.textColEnd);
    const cell = ws.getCell(rowNum, opts.textColStart);
    cell.value = l.txt;
    cell.font = { name: 'Arial', size: l.size, bold: l.bold, color: { argb: l.color } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
  });
}

const cleanId = (s: any) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function ubicacionDeCaja(caja: string, cajero: string): string {
  const cj = String(caja || '').toUpperCase().trim();
  const op = String(cajero || '').toUpperCase().trim();
  if (cj === 'CAJA R' || /DAMAR[IY]S|NANY|LOVERA|RIO\s*SIL/i.test(op)) return 'RIO SIL';
  if (cj === 'CAJA C' || /DANIELA|TAQUILLA\s*M[OÓ]VIL/i.test(op)) return 'TAQUILLA MOVIL';
  return 'C.C. PASEO LA GRANJA';
}

/**
 * Reportes de Caja con el formato del IAMEC (carpeta REPORTES):
 *  - TOTAL PUNTOS DE VENTA: hoja "TOTAL POR DIA" + una hoja por día con cada caja (cajero, activa, monto, usuarios).
 *  - CONCILIACIÓN DE TRANSFERENCIAS: "RESUMEN DEL MES", "CONCILIACION BANCARIA" (bloques por mes del pago)
 *    y "CONCILIACION DEL PUNTO DE VENTA" (total del sistema por caja y día; el cierre de lote lo llena el analista).
 */
const DIAS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
const MESES = ['ENERO', 'FEBRERO', 'MARZO', 'ABRIL', 'MAYO', 'JUNIO', 'JULIO', 'AGOSTO', 'SEPTIEMBRE', 'OCTUBRE', 'NOVIEMBRE', 'DICIEMBRE'];
const BORDE = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } } as any;
const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const fechaVE = (d: any) => { const x = new Date(d); return isNaN(x.getTime()) ? '' : new Date(x.getTime() - 4 * 3600 * 1000).toISOString().slice(0, 10); };
const dmy = (iso: string) => { const [y, m, d] = String(iso || '').slice(0, 10).split('-'); return d ? `${d}/${m}/${y}` : iso; };
const esAnulado = (p: any) => {
  if (['Anulado', 'Reversado', 'Condonado', 'Rechazado', 'Por Verificar', 'Pendiente'].includes(String(p.estado || ''))) return true;
  const det = parseDet(p);
  if (det?.es_subfactura_dividida === true) return true;
  const caj = String(det?.cajero || det?.analista || '').trim();
  if (/^(dz-)?dzara$|^c-dzara$/i.test(caj)) return true;
  if (det?.monto_reporte != null && Number(det.monto_reporte) <= 0 && (Number(p?.monto) || 0) <= 0) return true;
  if (String(p.estado || '') === 'Aprobado') return false;
  return false;
};
const esDebito = (p: any) => /^(d[eé]bito|cr[eé]dito|tmd|tvd)\b|punto|tarjeta/i.test(String(p.tipo || '').trim());
const esTransferencia = (p: any) => {
  if (!/transfer|m[oó]vil|pago m|dep[oó]sito/i.test(String(p.tipo || ''))) return false;
  const ref = String(p.referencia || '').trim();
  const det = parseDet(p);
  const tieneTransfAgregada = Array.isArray(det?.pagos_agregados) && det.pagos_agregados.some((pa: any) => /transfer|m[oó]vil|pago m/i.test(String(pa?.metodo || pa?.tipo || '')));
  if (/^desc\.?\s*saldo|^saldo[-_ ]?favor/i.test(ref) && !tieneTransfAgregada) return false;
  return true;
};
const esRetencion = (p: any) => /retenci/i.test(String(p.tipo || ''));

function limpiarRefVisible(p: any, det?: any): string {
  const d = det || parseDet(p);
  let s = String(p?.referencia || '').trim();
  if (/^RECH-/i.test(s)) {
    const orig = String(d?.referencia_original || d?.referencia || d?.formasPago?.[0]?.referencia || d?.recibo_caja?.[0]?.referencia || '').trim();
    s = (orig && !/^RECH-/i.test(orig)) ? orig : s.replace(/^RECH-([^-]+)-[a-f0-9]+$/i, '$1');
  }
  if (!s) {
    s = String(d?.referencia || d?.formasPago?.[0]?.referencia || d?.recibo_caja?.[0]?.referencia || '').trim();
  }
  if (/\(\+/.test(s)) {
    s = s.replace(/\s*\(\+[^)]*\)/g, '').trim();
  }
  s = s.replace(/^(\d{4,20})-[0-9a-zA-Z]{3,6}$/, '$1');
  return s.trim();
}

const CAJAS_OFICIALES_SISTEMA: { caja: string; cajero: string; alias: string[] }[] = [
  { caja: 'CAJA A', cajero: 'ARIANNY', alias: ['arianny', 'a-arianny', 'arianny seijas'] },
  { caja: 'CAJA B', cajero: 'MAIRA', alias: ['maira', 'b-maira', 'maira castellano'] },
  { caja: 'CAJA C', cajero: 'DANIELA', alias: ['daniela', 'c-daniela', 'daniela gonzalez'] },
  { caja: 'CAJA D', cajero: 'OTTO', alias: ['otto', 'd-otto', 'otto schram'] },
  { caja: 'CAJA E', cajero: 'LUIS', alias: ['luis', 'e-luis', 'luis vivas'] },
  { caja: 'CAJA F', cajero: 'OMAR', alias: ['omar', 'f-omar', 'omar lopez'] },
  { caja: 'CAJA H', cajero: 'MARIANNY', alias: ['marianny', 'h-marianny', 'marianny orta'] },
  { caja: 'CAJA J', cajero: 'NANY', alias: ['nany', 'j-nany', 'nany lovera'] },
  { caja: 'CAJA K', cajero: 'JOHANA', alias: ['johana', 'k-johana', 'johana peña', 'johana pena'] },
  { caja: 'CAJA M', cajero: 'VALENTINA', alias: ['valentina', 'm-valentina', 'valentina castellanos'] },
  { caja: 'CAJA N', cajero: 'PATRICIA', alias: ['patricia', 'n-patricia', 'patricia povis'] },
  { caja: 'CAJA O', cajero: 'CARLIETH', alias: ['carlieth', 'o-carlieth', 'carlieth palencia'] },
  { caja: 'CAJA P', cajero: 'MARIANGEL', alias: ['mariangel', 'p-mariangel', 'mariangel adarmes'] },
  { caja: 'CAJA R', cajero: 'DAMARY', alias: ['damary', 'damaris', 'r-damary', 'r-damaris', 'damary viña', 'damary vina'] },
];

async function cargarMapaCajasSistema(): Promise<Map<string, string>> {
  const mapa = new Map<string, string>();
  CAJAS_OFICIALES_SISTEMA.forEach(c => mapa.set(c.caja, c.cajero));
  try {
    const { data: trabs } = await supabase
      .from('trabajadores')
      .select('usuario, nombre, estado, letra');
    (trabs || []).forEach((t: any) => {
      const est = String(t?.estado || 'Activo').trim().toLowerCase();
      if (est === 'suspendido' || est === 'eliminado' || est === 'inactivo') return;
      const letra = String(t?.letra || '').trim().toUpperCase();
      if (!letra || letra === 'DZ' || letra === 'Z' || letra === 'X' || letra === 'Q') return;
      const cajaKey = `CAJA ${letra}`;
      if (!mapa.has(cajaKey)) {
        const nom = String(t?.nombre || t?.usuario || '').trim().split(/\s+/)[0].toUpperCase();
        mapa.set(cajaKey, nom || letra);
      }
    });
  } catch {}
  return mapa;
}

/** "M-valentina" -> { caja: 'CAJA M', cajero: 'VALENTINA' } */
function cajaDe(det: any) {
  const raw = String(det?.cajero || det?.analista || det?.recibo_caja?.[0]?.caja || det?.usuario || '').trim();
  if (/dzara/i.test(raw)) return { caja: 'CAJA DZ', cajero: 'DZARA' };
  const rawLow = raw.toLowerCase();
  for (const c of CAJAS_OFICIALES_SISTEMA) {
    if (c.alias.includes(rawLow)) {
      return { caja: c.caja, cajero: c.cajero };
    }
  }
  const m = raw.match(/^([A-Za-z]{1,2})-(.+)$/);
  if (m) {
    const cajaKey = `CAJA ${m[1].toUpperCase()}`;
    const oficial = CAJAS_OFICIALES_SISTEMA.find(c => c.caja === cajaKey);
    return { caja: cajaKey, cajero: oficial ? oficial.cajero : m[2].toUpperCase() };
  }
  return { caja: raw ? raw.toUpperCase() : 'SIN CAJA', cajero: raw.toUpperCase() };
}

function cab(ws: any, fila: number, valores: string[], desde = 1) {
  const r = ws.getRow(fila);
  valores.forEach((v, i) => {
    const c = r.getCell(desde + i);
    c.value = v; c.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 9 };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E78' } };
    c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }; c.border = BORDE;
  });
  r.height = 28;
}

// ─────────────────────────── TOTAL PUNTOS DE VENTA ───────────────────────────
export async function generarTotalPuntosVenta(pagos: any[], fechaInicio: string, fechaFin: string, contribuyentes: any[] = []) {
  let sourcePagos = pagos;
  try {
    const fresh = await cargarPagosReporteCompleto();
    if (fresh.length > 0) {
      sourcePagos = fresh.map(aplicarMontoReporte);
    }
  } catch (eFresh: any) {
    alert(`⚠️ Error cargando los pagos completos desde el servidor para Total Puntos de Venta.\n\n${eFresh?.message || 'Error de conexión'}\n\nPor seguridad no se generó un Excel incompleto. Intente nuevamente.`);
    return;
  }

  const fIni = String(fechaInicio || '').slice(0, 10);
  const fFin = String(fechaFin || '').slice(0, 10);
  const deb = sourcePagos.filter(p => {
    if (esAnulado(p) || !esDebito(p) || esRetencion(p)) return false;
    if (/saldo a favor|nota de cr[eé]dito/i.test(String(p.tipo || ''))) return false;
    const dia = fechaVE(p.created_at);
    if ((fIni && dia < fIni) || (fFin && dia > fFin)) return false;
    return true;
  });
  if (!deb.length) { alert('No hay pagos por punto de venta en el rango.'); return; }
  const inmMap = await cargarInmMapPagos(deb);
  const nombreDe = (id: string, det: any, p: any, cod?: string) => {
    const codClean = String(cod || '').trim().toUpperCase();
    const inm = codClean ? inmMap.get(codClean) : null;
    const detNombre =
      (det?.contribuyente_nombre && det.contribuyente_nombre !== id ? det.contribuyente_nombre : '') ||
      (det?.contribuyente && det.contribuyente !== id ? det.contribuyente : '');
    const raw =
      (det?.historial_edicion_fiscal && detNombre ? detNombre : '') ||
      inm?.contribuyente ||
      detNombre ||
      det?.recibo_caja?.[0]?.razonSocial ||
      p?.contribuyente ||
      contribuyentes.find((x: any) => cleanId(x.Identidad || x.identidad) === cleanId(id))?.Contribuyente ||
      id;
    return String(raw || '').replace(/^\d+\s*-\s*(?=[A-Za-z])/, '').trim();
  };

  const porDia = new Map<string, Map<string, { cajero: string; monto: number; usuarios: number }>>();
  const todasCajas = await cargarMapaCajasSistema();
  deb.forEach(p => {
    const det = parseDet(p);
    const dia = fechaVE(p.created_at);
    if (!dia) return;
    const { caja, cajero } = cajaDe(det);
    if (!todasCajas.has(caja)) todasCajas.set(caja, cajero);
    if (!porDia.has(dia)) porDia.set(dia, new Map());
    const m = porDia.get(dia)!;
    if (!m.has(caja)) m.set(caja, { cajero: todasCajas.get(caja) || cajero, monto: 0, usuarios: 0 });
    const c = m.get(caja)!;
    c.monto += Number(p.monto) || 0;
    c.usuarios += 1;
  });
  const cajasOrden = [...todasCajas.keys()].sort();
  const wb = new ExcelJS.Workbook();

  // Hoja 1: DETALLE DEBITOS (TODAS LAS CAJAS) - similar al reporte detallado de transferencias
  const wsDet = wb.addWorksheet('DETALLE PUNTOS DE VENTA');
  const colsDet = [
    'Fecha Pago', 'Caja', 'Cajero / Operador', 'Banco / Punto', 'Referencia / Recibo',
    'Aprobación', 'Lote', 'Forma de Pago', 'Monto Pagado (Bs.)', 'Nro Factura / Control',
    'Código Inmueble', 'RIF / Cédula', 'Razón Social / Contribuyente',
    'Aseo Urbano', '% IVA', 'Monto IVA', 'Exento'
  ];
  [12, 12, 18, 18, 16, 14, 12, 14, 16, 16, 15, 15, 34, 15, 8, 13, 13].forEach((w, i) => {
    wsDet.getColumn(i + 1).width = w;
  });
  insertarEncabezadoLogos(
    wb,
    wsDet,
    'REPORTE DETALLADO DE COBROS POR PUNTO DE VENTA (DÉBITO) — TODAS LAS CAJAS',
    `RIF: G-20008614-9   |   Período: ${dmy(fechaInicio)} al ${dmy(fechaFin)}`,
    { leftCol: 0.15, rightCol: 15.05, textColStart: 3, textColEnd: 15 }
  );
  cab(wsDet, 6, colsDet, 1);

  const esCreditoPunto = (p: any, det: any): boolean => {
    const raw = `${p?.tipo || ''} ${p?.banco || ''} ${det?.tipo_tarjeta || ''} ${det?.forma_pago || ''}`;
    return /cr[eé]dito|tdc|tmd|tvd|master|visa/i.test(raw);
  };

  const limpiarBancoPunto = (p: any, det: any): string => {
    const raw = String(p?.banco || det?.banco_destino || '').trim();
    if (!raw || /^(d[eé]bito|cr[eé]dito|punto\s*cr[eé]dito|punto\s*d[eé]bito|punto\s*de\s*venta|tdd|tdc)$/i.test(raw)) {
      return String(det?.banco_destino || det?.banco_receptor || 'Punto de Venta').trim();
    }
    return raw;
  };

  const porCajaItems = new Map<string, any[]>();
  deb.slice().sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()).forEach(p => {
    const det = parseDet(p);
    const { caja } = cajaDe(det);
    if (!porCajaItems.has(caja)) porCajaItems.set(caja, []);
    porCajaItems.get(caja)!.push({ p, det });
  });

  let fdRow = 7;
  let granTotalDeb = 0;
  let granSoloDebito = 0, granSoloCredito = 0;
  let granBase = 0, granIva = 0, granExento = 0;

  [...porCajaItems.keys()].sort().forEach(caja => {
    const itemsCaja = porCajaItems.get(caja)!;
    const cajeroNom = todasCajas.get(caja) || '';
    const rSec = wsDet.getRow(fdRow++);
    rSec.getCell(1).value = `💳 ${caja}${cajeroNom ? ` — CAJERO: ${cajeroNom}` : ''} (${itemsCaja.length} operaciones)`;
    rSec.getCell(1).font = { bold: true, size: 10, color: { argb: 'FF1F4E78' } };
    rSec.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE0F2FE' } };
    wsDet.mergeCells(fdRow - 1, 1, fdRow - 1, colsDet.length);

    let subCaja = 0, subCajaDeb = 0, subCajaCred = 0, subBase = 0, subIva = 0, subExento = 0;

    // Agrupar las operaciones de esta caja por día
    const porDiaCaja = new Map<string, any[]>();
    itemsCaja.forEach(item => {
      const fPago = fechaVE(item.p.created_at) || fechaInicio.slice(0, 10);
      if (!porDiaCaja.has(fPago)) porDiaCaja.set(fPago, []);
      porDiaCaja.get(fPago)!.push(item);
    });

    [...porDiaCaja.keys()].sort().forEach(dia => {
      // Ordenar dentro del día: primero Débito, luego Crédito
      const itemsDia = porDiaCaja.get(dia)!.slice().sort((a, b) => {
        const cA = esCreditoPunto(a.p, a.det) ? 1 : 0;
        const cB = esCreditoPunto(b.p, b.det) ? 1 : 0;
        if (cA !== cB) return cA - cB;
        return new Date(a.p.created_at).getTime() - new Date(b.p.created_at).getTime();
      });

      let subDia = 0, subDiaDeb = 0, subDiaCred = 0, cntDiaDeb = 0, cntDiaCred = 0;
      let subDiaBase = 0, subDiaIva = 0, subDiaExento = 0;

      itemsDia.forEach(({ p, det }) => {
        const fPago = fechaVE(p.created_at) || dia;
        const { cajero } = cajaDe(det);
        const mt = montosPago(p, det, inmMap, 0);
        const fd = det.factura_digital || {};
        const recs = Array.isArray(det.recibos) ? det.recibos : [];
        const rawDoc = fd.numero_documento || det.recibo_caja?.[0]?.controlWeb || det.recibo_caja?.[0]?.reciboNo || det.recibo_no || '';
        const esClaveInternaDoc = (s: any) => !s || /^(CONDO-|RECIB-|RC-|MULTA-|CM-|RECH-|SER-|SRV-|TP-|DUMMY)/i.test(String(s).trim()) || String(s).includes('M');
        const nroDoc = !esClaveInternaDoc(rawDoc) ? String(rawDoc).trim() : obtenerNroReciboWeb(p, det);
        const aseoCondoLineas = Array.isArray(det?.condominio?.lineas)
          ? r2(det.condominio.lineas.reduce((acc: number, l: any) => acc + (Number(l?.aseoBs) || 0), 0))
          : 0;
        const esSoloMulta = Boolean(det?.solo_multas || det?.soloMultas || det?.condominio?.solo_multas);
        const montoAseo = mt.base > 0
          ? mt.base
          : (esSoloMulta ? 0 : (aseoCondoLineas > 0 ? Math.min(mt.exento || Number(p.monto) || 0, aseoCondoLineas) : mt.exento));
        const codigosList = codigosDePago(det, p);
        const codPrincipalRaw = codigosList[0] || det.codigo_inmueble || det.cod_inmueble || p.inmueble || '';
        const codigosPrincipalesUnicos = Array.from(
          new Set(
            codigosList
              .map((c: string) => resolverCodigoPrincipalInm(c, inmMap))
              .filter(Boolean)
          )
        );
        const codPrincipalLookup = codigosPrincipalesUnicos[0] || resolverCodigoPrincipalInm(codPrincipalRaw, inmMap);
        const codPrincipal = codigosPrincipalesUnicos.length > 0
          ? codigosPrincipalesUnicos.join(', ')
          : codPrincipalLookup;
        const mPagado = r2(Number(p.monto) || 0);
        const isCred = esCreditoPunto(p, det);
        const formaPagoLim = isCred ? 'Crédito' : 'Débito';

        const row = wsDet.getRow(fdRow++);
        const vals: any[] = [
          dmy(fPago),
          caja,
          cajero || det.cajero || '',
          limpiarBancoPunto(p, det),
          limpiarRefVisible(p, det) || (!esClaveInternaDoc(recs[0]) ? recs[0] : '') || '',
          det.aprobacion || '',
          det.lote || '',
          formaPagoLim,
          mPagado,
          nroDoc,
          codPrincipal,
          p.identidad || '',
          nombreDe(p.identidad, det, p, codPrincipalLookup || codPrincipalRaw),
          montoAseo,
          mt.iva > 0 ? 16 : 0,
          mt.iva,
          mt.exento
        ];
        vals.forEach((v, i) => {
          const c = row.getCell(i + 1);
          c.value = v;
          c.border = BORDE;
          c.font = { size: 9 };
          if ([8, 13, 15, 16].includes(i)) c.numFmt = '"Bs. "#,##0.00';
        });

        subDia += mPagado;
        if (isCred) {
          subDiaCred += mPagado;
          cntDiaCred++;
          subCajaCred += mPagado;
          granSoloCredito += mPagado;
        } else {
          subDiaDeb += mPagado;
          cntDiaDeb++;
          subCajaDeb += mPagado;
          granSoloDebito += mPagado;
        }
        subDiaBase += montoAseo;
        subDiaIva += mt.iva;
        subDiaExento += mt.exento;

        subCaja += mPagado;
        subBase += montoAseo;
        subIva += mt.iva;
        subExento += mt.exento;
      });

      // Bloque de totalización diaria resaltado en anaranjado (según formato requerido)
      const ORANGE_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF4B084' } } as any;
      const startOrangeRow = fdRow;
      const rDia1 = wsDet.getRow(fdRow++);
      const rDia2 = wsDet.getRow(fdRow++);
      const rDia3 = wsDet.getRow(fdRow++);

      wsDet.mergeCells(startOrangeRow, 1, startOrangeRow + 2, 1);
      const cFechaDia = rDia1.getCell(1);
      cFechaDia.value = dmy(dia);
      cFechaDia.font = { bold: true, size: 9 };
      cFechaDia.alignment = { horizontal: 'center', vertical: 'middle' };

      rDia1.getCell(8).value = 'TOTAL EMITIDO POR EL SISTEMA';
      rDia1.getCell(8).font = { bold: true, size: 9 };
      rDia1.getCell(9).value = r2(subDia);
      rDia1.getCell(9).numFmt = '"Bs. "#,##0.00';
      rDia1.getCell(9).font = { bold: true, size: 9 };
      rDia1.getCell(14).value = r2(subDiaBase);
      rDia1.getCell(14).numFmt = '"Bs. "#,##0.00';
      rDia1.getCell(14).font = { bold: true, size: 9 };
      rDia1.getCell(16).value = r2(subDiaIva);
      rDia1.getCell(16).numFmt = '"Bs. "#,##0.00';
      rDia1.getCell(16).font = { bold: true, size: 9 };
      rDia1.getCell(17).value = r2(subDiaExento);
      rDia1.getCell(17).numFmt = '"Bs. "#,##0.00';
      rDia1.getCell(17).font = { bold: true, size: 9 };

      // Fila intermedia del bloque naranja: desglose Débito vs Crédito del día
      rDia2.getCell(8).value = `Débito (${cntDiaDeb}): Bs. ${r2(subDiaDeb).toLocaleString('es-VE', { minimumFractionDigits: 2 })} | Crédito (${cntDiaCred}): Bs. ${r2(subDiaCred).toLocaleString('es-VE', { minimumFractionDigits: 2 })}`;
      rDia2.getCell(8).font = { bold: true, size: 8 };

      rDia3.getCell(8).value = 'ATENDIDAS';
      rDia3.getCell(8).font = { bold: true, size: 9 };
      rDia3.getCell(9).value = itemsDia.length;
      rDia3.getCell(9).font = { bold: true, size: 9 };
      rDia3.getCell(9).alignment = { horizontal: 'right' };

      [rDia1, rDia2, rDia3].forEach(rOr => {
        for (let colIdx = 1; colIdx <= 9; colIdx++) {
          const cell = rOr.getCell(colIdx);
          cell.fill = ORANGE_FILL;
          cell.border = BORDE;
        }
      });
      [14, 16, 17].forEach(colIdx => {
        const cell = rDia1.getCell(colIdx);
        cell.fill = ORANGE_FILL;
        cell.border = BORDE;
      });
    });

    if (subCajaDeb > 0 || subCajaCred > 0) {
      const rSubDeb = wsDet.getRow(fdRow++);
      rSubDeb.getCell(8).value = `SUBTOTAL DÉBITO ${caja}`;
      rSubDeb.getCell(9).value = r2(subCajaDeb);
      [8, 9].forEach(colIdx => {
        const cell = rSubDeb.getCell(colIdx);
        cell.font = { bold: true, size: 9 };
        cell.border = BORDE;
        if (colIdx === 9) cell.numFmt = '"Bs. "#,##0.00';
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      });

      const rSubCred = wsDet.getRow(fdRow++);
      rSubCred.getCell(8).value = `SUBTOTAL CRÉDITO ${caja}`;
      rSubCred.getCell(9).value = r2(subCajaCred);
      [8, 9].forEach(colIdx => {
        const cell = rSubCred.getCell(colIdx);
        cell.font = { bold: true, size: 9 };
        cell.border = BORDE;
        if (colIdx === 9) cell.numFmt = '"Bs. "#,##0.00';
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      });
    }

    const rSub = wsDet.getRow(fdRow++);
    rSub.getCell(8).value = `SUBTOTAL ${caja}`;
    rSub.getCell(9).value = r2(subCaja);
    rSub.getCell(14).value = r2(subBase);
    rSub.getCell(16).value = r2(subIva);
    rSub.getCell(17).value = r2(subExento);
    [8, 9, 14, 16, 17].forEach(colIdx => {
      const cell = rSub.getCell(colIdx);
      cell.font = { bold: true, size: 9 };
      cell.border = BORDE;
      if (colIdx !== 8) cell.numFmt = '"Bs. "#,##0.00';
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
    });
    fdRow++;

    granTotalDeb += subCaja;
    granBase += subBase;
    granIva += subIva;
    granExento += subExento;
  });

  const rGranDeb = wsDet.getRow(fdRow++);
  rGranDeb.getCell(8).value = 'TOTAL GENERAL DÉBITO';
  rGranDeb.getCell(9).value = r2(granSoloDebito);
  [8, 9].forEach(colIdx => {
    const cell = rGranDeb.getCell(colIdx);
    cell.font = { bold: true, size: 9, color: { argb: 'FF1F4E78' } };
    cell.border = BORDE;
    if (colIdx === 9) cell.numFmt = '"Bs. "#,##0.00';
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
  });

  const rGranCred = wsDet.getRow(fdRow++);
  rGranCred.getCell(8).value = 'TOTAL GENERAL CRÉDITO';
  rGranCred.getCell(9).value = r2(granSoloCredito);
  [8, 9].forEach(colIdx => {
    const cell = rGranCred.getCell(colIdx);
    cell.font = { bold: true, size: 9, color: { argb: 'FF1F4E78' } };
    cell.border = BORDE;
    if (colIdx === 9) cell.numFmt = '"Bs. "#,##0.00';
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
  });

  const rGran = wsDet.getRow(fdRow++);
  rGran.getCell(8).value = 'TOTAL GENERAL PUNTOS DE VENTA';
  rGran.getCell(9).value = r2(granTotalDeb);
  rGran.getCell(14).value = r2(granBase);
  rGran.getCell(16).value = r2(granIva);
  rGran.getCell(17).value = r2(granExento);
  [8, 9, 14, 16, 17].forEach(colIdx => {
    const cell = rGran.getCell(colIdx);
    cell.font = { bold: true, size: 10, color: { argb: 'FFFFFFFF' } };
    cell.border = BORDE;
    if (colIdx !== 8) cell.numFmt = '"Bs. "#,##0.00';
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E78' } };
  });

  // Hoja 2: RESUMEN POR DIA (Total_MES + Total_semana lado a lado)
  const res = wb.addWorksheet('RESUMEN');
  res.columns = [
    { width: 12 }, // A: Dia sem
    { width: 10 }, // B: DIA
    { width: 22 }, // C: MONTO (Bs.)
    { width: 14 }, // D: USUARIOS
    { width: 14 }, // E: ACTIVAS
    { width: 6 },  // F: separador
    { width: 16 }, // G: SEMANA
    { width: 22 }, // H: MONTO
    { width: 14 }, // I: USUARIOS
    { width: 14 }, // J: CAJAS ACT
  ] as any;
  insertarEncabezadoLogos(
    wb,
    res,
    'TOTAL PUNTOS DE VENTA — RESUMEN DIARIO Y SEMANAL',
    `RIF: G-20008614-9   |   Período: ${dmy(fechaInicio)} al ${dmy(fechaFin)}`,
    { leftCol: 0.08, rightCol: 8.08, textColStart: 3, textColEnd: 8, logoW: 135, logoH: 45, rightLogoW: 135, rightLogoH: 42 }
  );

  const cabCyan = (wsTarget: any, fila: number, valores: string[], desde = 1) => {
    const r = wsTarget.getRow(fila);
    valores.forEach((v, i) => {
      const c = r.getCell(desde + i);
      c.value = v;
      c.font = { bold: true, color: { argb: 'FF000000' }, size: 9 };
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF00FFFF' } };
      c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      c.border = BORDE;
    });
    r.height = 24;
  };

  cabCyan(res, 6, ['Dia sem', 'DIA', 'MONTO (Bs.)', 'USUARIOS', 'ACTIVAS'], 1);
  cabCyan(res, 6, ['SEMANA', 'MONTO', 'USUARIOS', 'CAJAS ACT'], 7);

  // Construir calendario completo del mes (o rango seleccionado) para Total_MES y agrupar por semana para Total_semana
  const startDt = new Date(`${fechaInicio.slice(0, 10)}T12:00:00`);
  const endDt = new Date(`${fechaFin.slice(0, 10)}T12:00:00`);
  const diasCalendario: string[] = [];
  if (!isNaN(startDt.getTime()) && !isNaN(endDt.getTime()) && startDt <= endDt) {
    const cur = new Date(startDt);
    while (cur <= endDt) {
      diasCalendario.push(cur.toISOString().slice(0, 10));
      cur.setDate(cur.getDate() + 1);
    }
  } else {
    diasCalendario.push(...[...porDia.keys()].sort());
  }

  let f = 7;
  let tM = 0, tU = 0;
  const semanasResumen: { label: string; monto: number; usuarios: number; cajasAct: number }[] = [];
  let semIdx = 1;
  let curSem = { label: `SEMANA ${semIdx}`, monto: 0, usuarios: 0, cajasAct: 0, hasDays: false };

  diasCalendario.forEach((dia, idx) => {
    const m = porDia.get(dia);
    const monto = m ? [...m.values()].reduce((s, c) => s + c.monto, 0) : 0;
    const usuarios = m ? [...m.values()].reduce((s, c) => s + c.usuarios, 0) : 0;
    const activas = m ? m.size : 0;
    const d = new Date(`${dia}T12:00:00`);
    const dow = d.getDay(); // 0=dom, 6=sáb
    const esFinDeSemana = dow === 0 || dow === 6;

    const row = res.getRow(f++);
    const valsMes: any[] = [
      DIAS[dow],
      d.getDate(),
      r2(monto),
      usuarios > 0 ? usuarios : null,
      activas > 0 ? activas : null,
    ];
    valsMes.forEach((v, i) => {
      const c = row.getCell(i + 1);
      c.value = v;
      c.border = BORDE;
      c.font = { size: 9 };
      if (i === 0 || i === 1 || i === 3 || i === 4) c.alignment = { horizontal: 'center' };
      if (i === 2) {
        c.numFmt = '"Bs. "#,##0.00;("Bs. "#,##0.00);"-"';
      }
      if (esFinDeSemana && monto === 0) {
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFAEAAAA' } };
      }
    });

    tM += monto;
    tU += usuarios;

    curSem.monto += monto;
    curSem.usuarios += usuarios;
    curSem.cajasAct += activas;
    curSem.hasDays = true;

    // Si el mes comienza en domingo o fin de semana sin recaudación (días 1 o 2), no cerrar una semana vacía de 1 día
    const esInicioMesSinMonto = d.getDate() <= 2 && dow === 0 && curSem.monto === 0;
    if ((dow === 0 && !esInicioMesSinMonto) || idx === diasCalendario.length - 1) {
      semanasResumen.push({ ...curSem });
      semIdx++;
      curSem = { label: `SEMANA ${semIdx}`, monto: 0, usuarios: 0, cajasAct: 0, hasDays: false };
    }
  });

  const tr = res.getRow(f);
  ['TOTAL', '', r2(tM), tU, ''].forEach((v, i) => {
    const c = tr.getCell(i + 1);
    c.value = v;
    c.font = { bold: true, size: 9 };
    c.border = BORDE;
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF92D050' } };
    if (i === 2) {
      c.numFmt = '"Bs. "#,##0.00;("Bs. "#,##0.00);"-"';
    }
  });

  // Llenar tabla derecha Total_semana (columnas G..J)
  let fSem = 7;
  semanasResumen.forEach(sem => {
    const row = res.getRow(fSem++);
    [sem.label, r2(sem.monto), sem.usuarios, sem.cajasAct].forEach((v, i) => {
      const c = row.getCell(7 + i);
      c.value = v as any;
      c.border = BORDE;
      c.font = { size: 9, bold: i === 0 };
      if (i === 0 || i === 2 || i === 3) c.alignment = { horizontal: 'center' };
      if (i === 1) c.numFmt = '"Bs. "#,##0.00;("Bs. "#,##0.00);"-"';
    });
  });
  const trSem = res.getRow(fSem);
  ['TOTAL', r2(tM), tU, ''].forEach((v, i) => {
    const c = trSem.getCell(7 + i);
    c.value = v as any;
    c.font = { bold: true, size: 9 };
    c.border = BORDE;
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF92D050' } };
    if (i === 1) c.numFmt = '"Bs. "#,##0.00;("Bs. "#,##0.00);"-"';
  });

  [...porDia.keys()].sort().forEach(dia => {
    const [, mm, dd] = dia.split('-');
    const ws = wb.addWorksheet(`${dd}-${mm}`);
    ws.columns = [{ width: 22 }, { width: 24 }, { width: 14 }, { width: 32 }, { width: 24 }, { width: 22 }] as any;
    insertarEncabezadoLogos(
      wb,
      ws,
      `PUNTOS DE VENTA DEL DÍA ${dmy(dia)}`,
      'RIF: G-20008614-9',
      { leftCol: 0.08, rightCol: 5.08, textColStart: 2, textColEnd: 5, logoW: 135, logoH: 45, rightLogoW: 135, rightLogoH: 42 }
    );
    cabCyan(ws, 6, ['CAJAS', 'CAJERO', 'ACTIVA', 'UBICACION', 'MONTO (Bs.)', 'USUARIOS'], 1);
    const m = porDia.get(dia)!;
    let r = 7; let sm = 0, su = 0;
    cajasOrden.forEach(caja => {
      const c = m.get(caja);
      const nomCajero = c?.cajero || todasCajas.get(caja) || '';
      const ubic = ubicacionDeCaja(caja, nomCajero);
      const row = ws.getRow(r++);
      [caja, nomCajero, c ? '✔️' : '❌', ubic, c ? r2(c.monto) : 0, c ? c.usuarios : null]
        .forEach((v, i) => {
          const cell = row.getCell(i + 1);
          cell.value = v as any;
          cell.border = BORDE;
          cell.font = { size: 9 };
          if (i === 0 || i === 2 || i === 3 || i === 5) cell.alignment = { horizontal: 'center' };
          if (i === 4) cell.numFmt = '"Bs. "#,##0.00;("Bs. "#,##0.00);"-"';
        });
      if (c) { sm += c.monto; su += c.usuarios; }
    });
    const t = ws.getRow(r);
    ['TOTAL', '', m.size, '', r2(sm), su].forEach((v, i) => {
      const cell = t.getCell(i + 1);
      cell.value = v;
      cell.font = { bold: true, size: 9 };
      cell.border = BORDE;
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF92D050' } };
      if (i === 4) cell.numFmt = '"Bs. "#,##0.00;("Bs. "#,##0.00);"-"';
    });
  });

  const buf = await wb.xlsx.writeBuffer();
  saveAs(new Blob([buf]), `Total_Puntos_Venta_${fechaInicio.slice(0, 10)}_${fechaFin.slice(0, 10)}.xlsx`);
}

// ─────────────────────────── CONCILIACIÓN DE TRANSFERENCIAS ───────────────────────────
export async function generarConciliacionTransferencias(pagos: any[], contribuyentes: any[], fechaInicio: string, fechaFin: string) {
  // Recargar pagos_reportados en vivo de forma íntegra y determinística (paginación por clave primaria + reintentos + validación de conteo exacto)
  let sourcePagos = pagos;
  try {
    const fresh = await cargarPagosReporteCompleto();
    if (fresh.length > 0) {
      sourcePagos = fresh.map(aplicarMontoReporte);
    }
  } catch (eFresh: any) {
    console.error('Error cargando pagos completos para Conciliación de Transferencias:', eFresh);
    alert(`⚠️ No se pudo descargar la totalidad de los pagos desde el servidor.\n\n${eFresh?.message || 'Error de red'}\n\nPor seguridad NO se generó el Excel para evitar montos incompletos. Por favor intente descargar nuevamente.`);
    return;
  }

  const vivos = sourcePagos.filter(p => !esAnulado(p));
  const transf = vivos.filter(p => esTransferencia(p) && String(p.estado) === 'Aprobado');
  const deb = vivos.filter(p => esDebito(p));
  if (!transf.length && !deb.length) { alert('No hay pagos en el rango.'); return; }

  const retPorPago = new Map<string, number>();
  vivos.filter(esRetencion).forEach(p => { const d = parseDet(p); if (d.pago_vinculado) retPorPago.set(String(d.pago_vinculado), Number(p.monto) || 0); });
  const inmMap = await cargarInmMapPagos(transf);

  // Mapas adicionales de condominios, inmuebles por RIF y retenciones_iva para completar códigos y números de factura
  const condoByIdentidad = new Map<string, any>();
  const inmByIdentidad = new Map<string, any>();
  const docByControlFromRet = new Map<string, string>();
  const mapaDocsAudit = new Map<string, string>();

  try {
    const [auditRows, condos, retRows] = await Promise.all([
      fetchAllPaginated(
        (from, to) => supabase.from('auditoria').select('id, accion, detalles, created_at').or('accion.ilike.%factura%,accion.ilike.%comprobante%').order('id', { ascending: true }).range(from, to),
        { maxPages: 10 }
      ),
      fetchAllPaginated(
        (from, to) => supabase.from('condominios').select('codigo, identidad, nombre, tipo').order('codigo', { ascending: true }).range(from, to),
        { maxPages: 5 }
      ),
      fetchAllPaginated(
        (from, to) => supabase.from('retenciones_iva').select('id, factura_control, codigo_retencion').order('id', { ascending: true }).range(from, to),
        { maxPages: 10 }
      ),
    ]);

    (condos || []).forEach((c: any) => {
      if (c.identidad) condoByIdentidad.set(cleanId(c.identidad), c);
    });

    (retRows || []).forEach((r: any) => {
      const ctrl = String(r.factura_control || '').trim();
      const cod = String(r.codigo_retencion || '').trim();
      if (ctrl && /^FAC-\d+/i.test(cod)) {
        docByControlFromRet.set(ctrl, cod.replace(/^FAC-/i, '').trim());
      }
    });

    if (Array.isArray(auditRows)) {
      auditRows.forEach((a: any) => {
        const d = typeof a.detalles === 'string' ? JSON.parse(a.detalles || '{}') : (a.detalles || {});
        const pid = d.pago_id || d.pagoId;
        const fac = d.factura || d.numero_factura || d.numeroFactura || d.numero_documento;
        if (pid && fac && !mapaDocsAudit.has(String(pid))) {
          mapaDocsAudit.set(String(pid), String(fac).trim());
        }
      });
    }

    const idsSinCodigo = [...new Set(
      transf
        .filter(p => codigosDePago(parseDet(p), p).length === 0)
        .map(p => String(p.identidad || '').trim())
        .filter(Boolean)
    )];
    if (idsSinCodigo.length > 0) {
      for (let i = 0; i < idsSinCodigo.length; i += 200) {
        const { data: inmsExtra } = await supabase
          .from('inmuebles')
          .select('inmueble, identidad, contribuyente, padre_id')
          .in('identidad', idsSinCodigo.slice(i, i + 200));
        (inmsExtra || []).forEach((r: any) => {
          const cid = cleanId(r.identidad);
          if (cid && (!inmByIdentidad.has(cid) || !r.padre_id)) {
            inmByIdentidad.set(cid, r);
          }
        });
      }
    }
  } catch (errAudit) {
    console.warn('No se pudo cargar datos auxiliares en conciliación:', errAudit);
  }

  const nombreDe = (id: string, det: any, cod?: string) => {
    const cid = cleanId(id);
    const c = contribuyentes.find((x: any) => cleanId(x.Identidad || x.identidad) === cid);
    const cnd = condoByIdentidad.get(cid);
    const inm = (cod ? inmMap.get(String(cod).trim().toUpperCase()) : null) || inmByIdentidad.get(cid);
    const detNombre =
      (det.contribuyente_nombre && det.contribuyente_nombre !== id ? det.contribuyente_nombre : '') ||
      (det.contribuyente && det.contribuyente !== id ? det.contribuyente : '');
    const raw =
      inm?.contribuyente ||
      detNombre ||
      c?.Contribuyente ||
      cnd?.nombre ||
      det.condominio?.nombre ||
      det.recibo_caja?.[0]?.razonSocial ||
      id;
    return String(raw || '').replace(/^\d+\s*-\s*(?=[A-Za-z])/, '').trim();
  };

  // Mapas de referencia cruzada (para pagos combinados o abonos que liquidaron un recibo con factura/recibo final)
  const docMapPorRef = new Map<string, string>();
  const docMapPorRecibo = new Map<string, string>();
  vivos.forEach(p => {
    const d = parseDet(p);
    const fd = d.factura_digital || {};
    const doc = fd.numero_documento ||
                d.recibo_caja?.[0]?.controlWeb ||
                d.recibo_caja?.[0]?.reciboNo ||
                d.recibo_no ||
                mapaDocsAudit.get(String(p.id)) ||
                d.recibo_digital?.numero ||
                '';
    if (doc) {
      if (p.referencia) {
        const partes = String(p.referencia).split(/[\s,()\/+]+/).map(x => x.trim()).filter(Boolean);
        partes.forEach(pt => {
          if (!docMapPorRef.has(pt)) docMapPorRef.set(pt, doc);
        });
      }
      if (Array.isArray(d.recibos)) {
        d.recibos.forEach((r: any) => {
          const rStr = String(r || '').trim();
          // Ignorar identificadores genéricos por inmueble (ej. RECIB-HIST-URB002445-M1) que se repiten cada mes
          if (rStr && !/^(RECIB-HIST-|dummy-hist-)/i.test(rStr) && !docMapPorRecibo.has(rStr)) {
            docMapPorRecibo.set(rStr, doc);
          }
        });
      }
    }
  });

  // Mapa rápido por ID para resolver factura_digital del pago padre en pagos adicionales
  const pagoPorId = new Map<string, any>();
  transf.forEach(p => {
    if (p?.id) pagoPorId.set(String(p.id), p);
  });

  const normalizarFechaYMD = (raw: any): string => {
    if (!raw) return '';
    const str = String(raw).trim();
    if (/^\d{4}-\d{2}-\d{2}T(?!00:00:00)/i.test(str)) {
      const ve = fechaVE(str);
      if (ve) return ve;
    }
    const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
    const s = dmyMatch
      ? `${dmyMatch[3]}-${dmyMatch[2].padStart(2, '0')}-${dmyMatch[1].padStart(2, '0')}`
      : str.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return '';
    const yr = parseInt(s.slice(0, 4), 10);
    if (yr < 2020 || yr > 2035) return `2026${s.slice(4)}`;
    return s;
  };

  const fIni = normalizarFechaYMD(fechaInicio);
  const fFin = normalizarFechaYMD(fechaFin);

  // Mes del PAGO (fecha de la transferencia), no del registro
  const porMes = new Map<string, any[]>();
  transf.forEach(p => {
    const det = parseDet(p);
    const fRegistro = normalizarFechaYMD(fechaVE(det.created_at_original || p.created_at));
    // Si la lista de pagos ya contiene las filas individuales de cada pago adicional,
    // NO debemos re-expandir pagos_agregados en el padre porque duplicaría las filas y sumaría varias veces el mismo pago.
    // Además, NUNCA incluir pagos de Punto de Venta (Tarjeta de débito / crédito) dentro de la Conciliación de Transferencias.
    const pagsAgregados = Array.isArray(det.pagos_agregados) && det.pagos_agregados.length > 1
      ? det.pagos_agregados.filter((pa: any) => {
          if (!pa || !(Number(pa.monto) > 0)) return false;
          const m = String(pa.metodo || pa.tipo || pa.descripcion || '').trim();
          const refPa = String(pa.referencia || '').trim();
          if (/saldo\s*a\s*favor|nota\s*de\s*cr[eé]dito|desc\.?\s*saldo/i.test(`${m} ${refPa}`)) return false;
          if (/^(d[eé]bito|cr[eé]dito|tmd|tvd)\b|punto|tarjeta/i.test(m)) return false;
          return true;
        })
      : null;

    // Solo se expande si ninguna de las referencias de pagos_agregados existe ya como otra fila en vivos (ni es un abono integrado)
    const yaExistenComoFilasSeparadas = Boolean(
      det.es_pago_adicional ||
      det.abono_completado ||
      (Array.isArray(det.pagos_integrados_ids) && det.pagos_integrados_ids.length > 0) ||
      (Array.isArray(det.pagos_agregados) && det.pagos_agregados.length > 1 && det.pagos_agregados.some((pa: any) => {
        const paRef = String(pa?.referencia || '').trim().toLowerCase();
        const pRef = String(p?.referencia || '').trim().toLowerCase();
        return paRef && paRef !== pRef && vivos.some((otro: any) => String(otro?.referencia || '').trim().toLowerCase() === paRef);
      }))
    );

    const fd = det.factura_digital || {};
    const pagoPadre = det.pago_principal_id ? pagoPorId.get(String(det.pago_principal_id)) : null;
    const detPadre = pagoPadre ? parseDet(pagoPadre) : null;
    const fdPadre = detPadre?.factura_digital || {};
    const rc0 = Array.isArray(det.recibo_caja) ? det.recibo_caja[0] : det.recibo_caja;
    const rcPadre0 = Array.isArray(detPadre?.recibo_caja) ? detPadre.recibo_caja[0] : detPadre?.recibo_caja;
    const fRc = normalizarFechaYMD(rc0?.fechaEmision);
    const fRcPadre = normalizarFechaYMD(rcPadre0?.fechaEmision);
    const fConciliadoRaw = normalizarFechaYMD(det.fecha_conciliado ? fechaVE(det.fecha_conciliado) : '');
    const fTxDirecta = normalizarFechaYMD(det.fecha_transaccion);

    // Usar exactamente la misma jerarquía de Fecha Efectiva (Fecha Factura / Recibo / Cuadre) que CuadreCaja.tsx, CajaIngresosMain.tsx y MontoDiarioRecaudado.ts
    const corrList = Array.isArray(det.correcciones_reporte) ? det.correcciones_reporte : [];
    const lastCorr = corrList.length > 0 ? corrList[corrList.length - 1] : null;
    const fCorr = (
      lastCorr?.fecha_nueva &&
      String(lastCorr.fecha_anterior || '').slice(0, 10) !== String(lastCorr.fecha_nueva).slice(0, 10)
    ) ? normalizarFechaYMD(lastCorr.fecha_nueva) : '';

    const esReemisionPost = esReemisionPosteriorFactura(p, det, detPadre);
    const fEmisionExplicita = esReemisionPost
      ? (fCorr || '')
      : ([
          fCorr,
          det.fecha_emision_override,
          (fd.emitida || fd.numero_documento || fd.numero_control) ? fd.fecha_emision : '',
          detPadre?.fecha_emision_override,
          (fdPadre?.emitida || fdPadre?.numero_documento || fdPadre?.numero_control) ? fdPadre.fecha_emision : '',
        ].map(normalizarFechaYMD).find(Boolean) || '');

    const candidatosCuadre = [
      fEmisionExplicita,
      rc0?.fechaEmision,
      rcPadre0?.fechaEmision,
      det.fecha_transaccion,
      rc0?.fechaIngresoCaja,
      rcPadre0?.fechaIngresoCaja,
      det.fecha_ingreso_caja,
    ];
    let fFacturaRaw = '';
    for (const c of candidatosCuadre) {
      const ymd = normalizarFechaYMD(c);
      if (ymd) {
        fFacturaRaw = ymd;
        break;
      }
    }
    if (!fFacturaRaw) {
      const createdStr = String(p.created_at || '');
      if (createdStr.includes('T16:00:00') && det.recibo_caja_at) {
        fFacturaRaw = normalizarFechaYMD(fechaVE(det.recibo_caja_at));
      }
    }
    if (!fFacturaRaw) {
      fFacturaRaw = fRegistro;
    }
    // Criterio unificado: guiarse siempre por la Fecha de Emisión del documento (Factura o Recibo), independiente de la Fecha de Asignación o conciliación.
    const fEmisionFactura = esReemisionPost
      ? ''
      : (normalizarFechaYMD(det.fecha_emision_override) ||
        ((fd.emitida || fd.numero_documento || fd.numero_control) ? normalizarFechaYMD(fd.fecha_emision) : ''));
    const fFactura = fFacturaRaw || fRegistro;
    const fConciliado = fConciliadoRaw || fFactura || fRegistro;

    const fpExacto = (Array.isArray(det.formasPago) ? det.formasPago : []).find((f: any) => String(f?.referencia || '').trim() === String(p.referencia || '').trim());
    const paExacto = (Array.isArray(det.pagos_agregados) ? det.pagos_agregados : []).find((a: any) => String(a?.referencia || '').trim() === String(p.referencia || '').trim());
    const fPagoPropia = normalizarFechaYMD(fpExacto?.fecha || paExacto?.fecha || paExacto?.fechaTransaccion);
    const fOverrideRaw = normalizarFechaYMD(det.fecha_pago_override);
    const fBancoDirecta = normalizarFechaYMD(det.fecha_banco);
    // Si fecha_pago_override fue rellenada automáticamente al emitir factura con la fecha de conciliación/transacción, no debe pisar la fecha real de banco del pago
    const fOverrideDirecta = (
      fOverrideRaw &&
      fBancoDirecta &&
      fBancoDirecta < fOverrideRaw &&
      (fOverrideRaw === fTxDirecta || fOverrideRaw === fConciliadoRaw || fOverrideRaw === fEmisionFactura)
    ) ? '' : fOverrideRaw;
    const esPagoUnico = Boolean(yaExistenComoFilasSeparadas) || ((!Array.isArray(det.formasPago) || det.formasPago.length <= 1) && (!Array.isArray(det.pagos_agregados) || det.pagos_agregados.length <= 1));
    // Si fecha_banco quedó igual a la fecha de registro/conciliación pero fecha_transaccion tiene la fecha real anterior del comprobante (o viceversa), priorizar la fecha real del comprobante
    const fBancoOTxPreferida = (() => {
      if (fBancoDirecta && fTxDirecta) {
        if ((fBancoDirecta === fRegistro || fBancoDirecta === fConciliado) && fTxDirecta < fBancoDirecta) return fTxDirecta;
        if ((fTxDirecta === fRegistro || fTxDirecta === fConciliado) && fBancoDirecta < fTxDirecta) return fBancoDirecta;
        return fBancoDirecta;
      }
      return fBancoDirecta || fTxDirecta;
    })();
    const fEditadaPreferida = fOverrideDirecta || (esPagoUnico && fBancoOTxPreferida ? fBancoOTxPreferida : '');
    const fPagoBancaria = fBancoOTxPreferida || (Array.isArray(det.formasPago) && det.formasPago[0]?.fecha ? normalizarFechaYMD(det.formasPago[0].fecha) : '');
    let fPago = fEditadaPreferida || fPagoPropia || fPagoBancaria || fTxDirecta || fFactura || fRegistro;
    if (fPago > '2026-12-31' && (fFactura || fRegistro)) {
      const limiteFecha = fFactura && fFactura < fRegistro ? fFactura : fRegistro;
      if (limiteFecha) fPago = limiteFecha;
    }

    // Filtrar y agrupar por la misma Fecha Efectiva (fFactura) que Cuadre de Caja y Monto Diario Recaudado,
    // garantizando que día por día y mes por mes coincidan 100% los registros y totales.
    const dentroDeRangoConciliacion = (!fIni || fFactura >= fIni) && (!fFin || fFactura <= fFin);
    if (!dentroDeRangoConciliacion) return;

    if (pagsAgregados && pagsAgregados.length > 1 && !yaExistenComoFilasSeparadas) {
      const totalBase = pagsAgregados.reduce((acc: number, x: any) => acc + (Number(x.monto) || 0), 0) || Number(p.monto) || 1;
      pagsAgregados.forEach((pa: any) => {
        let fPagoSub = normalizarFechaYMD(pa.fecha || pa.fechaTransaccion || det.fecha_transaccion || det.fecha_banco || fFactura || fRegistro);
        if (fFactura && fPagoSub > fFactura) {
          fPagoSub = fTxDirecta && fTxDirecta <= fFactura ? fTxDirecta : fFactura;
        } else if (fPagoSub > '2026-12-31' && (fFactura || fRegistro)) {
          const limiteFecha = fFactura && fFactura < fRegistro ? fFactura : fRegistro;
          if (limiteFecha) fPagoSub = limiteFecha;
        }
        const keySub = (fFactura || fPagoSub).slice(0, 7);
        if (!porMes.has(keySub)) porMes.set(keySub, []);
        const subDet = pa.bancoDestino && !det.banco_receptor
          ? { ...det, banco_destino: pa.bancoDestino }
          : det;
        porMes.get(keySub)!.push({
          p: {
            ...p,
            monto: Number(pa.monto) || 0,
            banco: pa.banco || p.banco,
            referencia: pa.referencia || p.referencia,
            tipo: pa.metodo || p.tipo,
            detalles: subDet,
          },
          det: subDet,
          fPago: fPagoSub,
          fFactura,
          esSubPago: true,
          montoTotalReportado: totalBase,
        });
      });
    } else {
      const key = (fFactura || fPago).slice(0, 7);
      if (!porMes.has(key)) porMes.set(key, []);
      porMes.get(key)!.push({ p, det, fPago, fPagoDisplay: det.fecha_pago_excel || fPago, fFactura, esSubPago: false, montoTotalReportado: Number(p.monto) || 1, yaExistenComoFilasSeparadas: !!yaExistenComoFilasSeparadas });
    }
  });

  const wb = new ExcelJS.Workbook();
  const wsRes = wb.addWorksheet('RESUMEN DEL MES');
  const wsBan = wb.addWorksheet('CONCILIACION BANCARIA');
  const wsPto = wb.addWorksheet('CONCILIACION DEL PUNTO DE VENTA');

  // Conciliación bancaria
  const cols = ['Fecha Pago', 'Banco Emisor', 'Banco Destino', 'Referencia', 'Forma de Pago', 'Monto Pagado', 'Fecha Factura', 'Nro Serie', 'Código Cliente', 'Razón Social', 'Cajero / Operador', 'Aseo Urbano', '% IVA', 'Monto IVA', 'Retención IVA', 'Nota de Crédito', 'Exento'];
  [12, 18, 15, 14, 14, 15, 12, 12, 14, 34, 20, 15, 7, 13, 13, 13, 13].forEach((w, i) => { wsBan.getColumn(i + 2).width = w; });
  wsBan.getColumn(1).width = 3;
  insertarEncabezadoLogos(
    wb,
    wsBan,
    'CONCILIACIÓN BANCARIA DE TRANSFERENCIAS Y DEPÓSITOS',
    `RIF: G-20008614-9   |   Período: ${dmy(fIni || fechaInicio)} al ${dmy(fFin || fechaFin)}`,
    { leftCol: 1.15, rightCol: 16.05, textColStart: 4, textColEnd: 16 }
  );
  let f = 6;
  const totalesMes: [string, number, number, number][] = [];
  [...porMes.keys()].sort().forEach(key => {
    const [y, m] = key.split('-');
    wsBan.mergeCells(f, 2, f, 18);
    wsBan.getCell(f, 2).value = `CONCILIACION BANCARIA DE PAGOS (TRANSFERENCIAS) REPORTADAS LUEGO DEL CIERRE DE MES: MES ${MESES[parseInt(m) - 1]} ${y}`;
    wsBan.getCell(f, 2).font = { bold: true }; wsBan.getCell(f, 2).alignment = { horizontal: 'center' };
    f++;
    cab(wsBan, f++, cols, 2);
    // Requisito 1: El sistema debe separar en la columna banco destino (todo lo que es Banesco separado de lo de Bancamiga)
    const itemsBanesco: any[] = [];
    const itemsBancamiga: any[] = [];
    const itemsOtros: any[] = [];

    porMes.get(key)!.sort((a, b) => a.fPago.localeCompare(b.fPago)).forEach(item => {
      const bClass = clasificarBancoDestino(item.p);
      if (bClass === 'Banesco') itemsBanesco.push(item);
      else if (bClass === 'Bancamiga') itemsBancamiga.push(item);
      else itemsOtros.push(item);
    });

    const grupos = [
      { titulo: 'BANESCO BANCO UNIVERSAL', items: itemsBanesco, color: 'FF047857', bg: 'FFE6F4EA' },
      { titulo: 'BANCAMIGA BANCO UNIVERSAL', items: itemsBancamiga, color: 'FF0284C7', bg: 'FFE0F2FE' },
      { titulo: 'OTROS BANCOS / POR DEFINIR', items: itemsOtros, color: 'FF475569', bg: 'FFF1F5F9' },
    ].filter(g => g.items.length > 0);

    let subMes = 0;
    let subBanesco = 0;
    let subBancamiga = 0;

    grupos.forEach(g => {
      // Cabecera de sección de banco
      const rSec = wsBan.getRow(f++);
      rSec.getCell(2).value = `🏦 ${g.titulo}`;
      rSec.getCell(2).font = { bold: true, size: 10, color: { argb: g.color } };
      rSec.getCell(2).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: g.bg } };
      wsBan.mergeCells(f - 1, 2, f - 1, 18);

      let subGrupo = 0;
      g.items.forEach(({ p, det, fPago, fPagoDisplay, fFactura, esSubPago, montoTotalReportado, yaExistenComoFilasSeparadas }: any) => {
        const fpMatch = (Array.isArray(det.formasPago) ? det.formasPago : []).find(
          (fp: any) => String(fp?.referencia || '').trim() === String(p.referencia || '').trim()
        );
        const paMatch = (Array.isArray(det.pagos_agregados) ? det.pagos_agregados : []).find(
          (pa: any) => String(pa?.referencia || '').trim() === String(p.referencia || '').trim()
        );
        const parseNum = (v: any): number => {
          if (typeof v === 'number') return isNaN(v) ? 0 : v;
          if (!v) return 0;
          const s = String(v).trim();
          if (s.includes(',') && s.includes('.')) {
            return Number(s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '')) || 0;
          }
          if (s.includes(',')) return Number(s.replace(',', '.')) || 0;
          return Number(s) || 0;
        };
        let mPagado = r2(
          esSubPago
            ? (parseNum(paMatch?.monto) || parseNum(fpMatch?.monto) || parseNum(p.monto))
            : (() => {
                const mBase = parseNum(p.monto);
                const mConc = parseNum(det.monto_conciliado);
                const esMult = Boolean(
                  det.es_pago_adicional ||
                  det.abono_completado ||
                  (Array.isArray(det.pagos_agregados) && det.pagos_agregados.filter((x: any) => !/saldo\s*a\s*favor|nota\s*de\s*cr[eé]dito|desc\.?\s*saldo/i.test(String(x?.metodo || x?.tipo || x?.referencia || ''))).length > 1) ||
                  (Array.isArray(det.formasPago) && det.formasPago.filter((x: any) => !/saldo\s*a\s*favor|nota\s*de\s*cr[eé]dito|desc\.?\s*saldo/i.test(String(x?.metodo || x?.tipo || x?.referencia || ''))).length > 1)
                );
                if (esMult && mBase > 0 && mConc > mBase + 1) return mBase;
                if (mConc > 0 && (!Array.isArray(det.pagos_agregados) || !det.pagos_agregados.some((x: any) => /saldo\s*a\s*favor/i.test(String(x?.referencia || x?.metodo || ''))))) return mConc;
                return mBase || mConc;
              })()
        );

        const ret = retPorPago.get(String(p.id)) ?? Number(det.monto_retencion_iva || 0);
        const mtTotal = montosPago(p, det, inmMap, ret);
        const esPagoMultipleSeparado = Boolean(esSubPago || det.es_pago_adicional || yaExistenComoFilasSeparadas || (mtTotal.total > mPagado + 1 && mtTotal.ret === 0));
        const baseDenom = esSubPago && montoTotalReportado > 0 ? montoTotalReportado : (mtTotal.total > 0 ? mtTotal.total : 1);
        const factor = esPagoMultipleSeparado && baseDenom > 0 ? mPagado / baseDenom : 1;
        const mt = esPagoMultipleSeparado ? {
          base: r2(mtTotal.base * factor),
          iva: r2(mtTotal.iva * factor),
          ret: r2(mtTotal.ret * factor),
          exento: r2(mtTotal.exento * factor)
        } : mtTotal;
        const fd = det.factura_digital || {};
        const ncRaw = Number(det.descuento_saldo_favor || det.saldo_favor_usado || det.saldo_usado || det.saldo_favor || 0);
        const ncTotal = ncRaw > 0 ? ncRaw : 0;
        const nc = esPagoMultipleSeparado ? r2(ncTotal * factor) : ncTotal;
        const cajero = det.analista || det.cajero || det.caja || det.responsable || det.usuario || p.usuario || '';
        const bClass = clasificarBancoDestino(p);
        const bDestLabel = bClass === 'Banesco' ? 'Banesco' : bClass === 'Bancamiga' ? 'Bancamiga' : (det.banco_destino || det.banco_receptor || 'Otro');
        
        let refTexto = limpiarRefVisible(p, det);
        if (!esSubPago && !yaExistenComoFilasSeparadas && Array.isArray(det.pagos_agregados) && det.pagos_agregados.length > 1) {
          const todasRefs = [
            ...new Set(
              det.pagos_agregados
                .filter((pa: any) => !/saldo\s*a\s*favor|nota\s*de\s*cr[eé]dito/i.test(String(pa?.metodo || pa?.tipo || pa?.referencia || '')))
                .map((pa: any) => String(pa.referencia || '').replace(/\s*\(\+[^)]*\)/g, '').trim().replace(/^(\d{4,20})-[0-9a-zA-Z]{3,6}$/, '$1'))
                .filter(Boolean)
            )
          ];
          if (todasRefs.length >= 1) {
            refTexto = todasRefs.join(' / ');
          }
        }
        // Limpiar referencias rechazadas erróneamente concatenadas (ej. '77015, RECH-34...' -> '77015')
        if (/rech/i.test(refTexto)) {
          const partes = refTexto.split(/[,;\/]/).map(x => x.trim()).filter(Boolean);
          const buenas = partes.filter(x => !/rech/i.test(x));
          if (buenas.length > 0) {
            refTexto = buenas.join(' / ');
          }
        }

        const row = wsBan.getRow(f++);

        // Requisito 2: Para usuarios con recibo o factura, sale el número de factura o recibo asociado
        const ctrlStr = String(fd.numero_control || '').trim();
        const subDocsStr = det.subfacturas_emitidas && typeof det.subfacturas_emitidas === 'object'
          ? Object.values(det.subfacturas_emitidas).map((sf: any) => sf?.numero_documento || sf?.numero_control).filter(Boolean).join(' / ')
          : '';
        let nroDoc = subDocsStr || fd.numero_documento || 
                     (ctrlStr ? docByControlFromRet.get(ctrlStr) : '') ||
                     mapaDocsAudit.get(String(p.id)) ||
                     mapaDocsAudit.get(String(det.pago_principal_id || '')) ||
                     det.recibo_caja?.[0]?.controlWeb || 
                     det.recibo_caja?.[0]?.reciboNo || 
                     det.recibo_no || 
                     det.recibo_digital?.numero ||
                     '';

        if (nroDoc && (String(nroDoc).includes('M') || /^(CONDO-|RECIB-|RC-|MULTA-|CM-|RECH-|SER-|SRV-|TP-|DUMMY)/i.test(String(nroDoc).trim()))) {
          nroDoc = '';
        }

        // Si no tiene nroDoc directo (ej. pago combinado o abono parcial), buscar por referencia bancaria o recibos asociados
        if (!nroDoc && p.referencia) {
          const partes = String(p.referencia).split(/[\s,()\/+]+/).map(x => x.trim()).filter(Boolean);
          for (const pt of partes) {
            const candidate = docMapPorRef.get(pt);
            if (candidate && !candidate.includes('M') && !candidate.startsWith('RC-')) {
              nroDoc = candidate;
              break;
            }
          }
        }
        if (!nroDoc && Array.isArray(det.recibos)) {
          for (const rec of det.recibos) {
            const rStr = String(rec || '').trim();
            const candidate = rStr ? docMapPorRecibo.get(rStr) : '';
            if (candidate && !candidate.includes('M') && !candidate.startsWith('RC-')) {
              nroDoc = candidate;
              break;
            }
          }
        }
        if (!nroDoc) {
          nroDoc = ctrlStr || obtenerNroReciboWeb(p, det);
        }

        // Requisito 3: En condominios residenciales sale el código principal; en locales hijos su código propio (y si es actividad hija de un N/A individual, sale el código principal N/A)
        const codigosList = codigosDePago(det, p);
        const cid = cleanId(p.identidad);
        const codPrincipalRaw =
          codigosList[0] ||
          det.codigo_inmueble ||
          det.cod_inmueble ||
          p.inmueble ||
          condoByIdentidad.get(cid)?.codigo ||
          contribuyentes.find((x: any) => cleanId(x.Identidad || x.identidad) === cid)?.CodCont ||
          inmByIdentidad.get(cid)?.inmueble ||
          '';
        const codigosPrincipalesUnicos = Array.from(
          new Set(
            codigosList
              .map((c: string) => resolverCodigoPrincipalInm(c, inmMap))
              .filter(Boolean)
          )
        );
        const codPrincipalLookup = codigosPrincipalesUnicos[0] || resolverCodigoPrincipalInm(codPrincipalRaw, inmMap);
        const codPrincipal = codigosPrincipalesUnicos.length > 0
          ? codigosPrincipalesUnicos.join(', ')
          : codPrincipalLookup;

        const aseoCondoLineas = Array.isArray(det?.condominio?.lineas)
          ? r2(det.condominio.lineas.reduce((acc: number, l: any) => acc + (Number(l?.aseoBs) || 0), 0))
          : 0;
        const esSoloMulta = Boolean(det?.solo_multas || det?.soloMultas || det?.condominio?.solo_multas);
        const montoAseoBan = mt.base > 0
          ? mt.base
          : (esSoloMulta ? 0 : (aseoCondoLineas > 0 ? Math.min(mt.exento || mPagado, aseoCondoLineas) : mt.exento));
        const bancoEmisor = paMatch?.banco || fpMatch?.banco || det.banco || p.banco || '';
        const vals: any[] = [
          dmy(fPagoDisplay || fPago), bancoEmisor, bDestLabel, refTexto, p.tipo || 'Transferencia', mPagado, dmy(fFactura || fechaVE(p.created_at)),
          nroDoc, codPrincipal, nombreDe(p.identidad, det, codPrincipalLookup || codPrincipalRaw),
          cajero,
          montoAseoBan, mt.iva > 0 ? 16 : 0, mt.iva, mt.ret, r2(nc), mt.exento,
        ];
        vals.forEach((v, i) => { const c = row.getCell(i + 2); c.value = v; c.border = BORDE; c.font = { size: 9 }; if ([5, 11, 13, 14, 15, 16].includes(i)) c.numFmt = '#,##0.00'; });
        subGrupo += mPagado;
        subMes += mPagado;
        if (bClass === 'Banesco') subBanesco += mPagado;
        else if (bClass === 'Bancamiga') subBancamiga += mPagado;
      });

      // Subtotal por banco
      const rSub = wsBan.getRow(f++);
      rSub.getCell(6).value = `SUBTOTAL ${g.titulo}`;
      rSub.getCell(7).value = r2(subGrupo);
      rSub.getCell(7).numFmt = '#,##0.00';
      rSub.getCell(6).font = { bold: true, size: 9 };
      rSub.getCell(7).font = { bold: true, size: 9 };
      f++;
    });

    // Total general del mes
    const t = wsBan.getRow(f++);
    t.getCell(6).value = `TOTAL MES ${MESES[parseInt(m) - 1]} ${y}`;
    t.getCell(7).value = r2(subMes);
    t.getCell(7).numFmt = '#,##0.00';
    t.getCell(6).font = { bold: true, size: 10 };
    t.getCell(7).font = { bold: true, size: 10 };
    t.getCell(6).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
    t.getCell(7).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
    f += 2;
    totalesMes.push([`${MESES[parseInt(m) - 1]} ${y}`, subMes, subBanesco, subBancamiga]);
  });

  // Conciliación del punto: total del sistema por caja y día (cierre de lote, nro de lote y comisión los completa el analista)
  wsPto.columns = [
    { width: 18 },
    { width: 14 },
    { width: 28 },
    { width: 20 },
    { width: 18 },
    { width: 24 },
    { width: 18 },
    { width: 14 },
  ] as any;
  insertarEncabezadoLogos(
    wb,
    wsPto,
    'CONCILIACIÓN DE PUNTOS DE VENTA (DÉBITO / CRÉDITO)',
    `RIF: G-20008614-9   |   Período: ${dmy(fIni || fechaInicio)} al ${dmy(fFin || fechaFin)}`,
    { leftCol: 0.12, rightCol: 6.08, textColStart: 3, textColEnd: 6 }
  );
  const mapaCajasSistema = await cargarMapaCajasSistema();
  let cierresPosGuardados: Record<string, { cierrePunto?: number | null; nroLote?: string; comisionPunto?: number | null; diferencia?: number | null }> = {};
  try {
    const { data: cfgPos } = await supabase.from('sistema_config').select('valor').eq('id', 'conciliacion_puntos_venta_diaria').maybeSingle();
    if (cfgPos?.valor) {
      cierresPosGuardados = typeof cfgPos.valor === 'string' ? JSON.parse(cfgPos.valor) : cfgPos.valor;
    }
  } catch {}
  const pto = new Map<string, Map<string, { monto: number; usuarios: number; lotes: Set<string> }>>();
  mapaCajasSistema.forEach((_cajero, cajaKey) => {
    pto.set(cajaKey, new Map());
  });
  deb.forEach(p => {
    const det = parseDet(p);
    const dia = normalizarFechaYMD(fechaVE(p.created_at));
    if ((fIni && dia < fIni) || (fFin && dia > fFin)) return;
    const { caja } = cajaDe(det);
    if (!pto.has(caja)) pto.set(caja, new Map());
    const m = pto.get(caja)!;
    if (!m.has(dia)) m.set(dia, { monto: 0, usuarios: 0, lotes: new Set() });
    const x = m.get(dia)!; x.monto += Number(p.monto) || 0; x.usuarios += 1;
    if (det?.lote) x.lotes.add(String(det.lote).trim());
  });
  let fp = 6; let totalPunto = 0;
  [...pto.keys()].sort().forEach(caja => {
    const cajeroNom = mapaCajasSistema.get(caja) || '';
    const labelCajaHeader = cajeroNom ? `${caja} (${cajeroNom})` : caja;
    cab(wsPto, fp++, [
      labelCajaHeader,
      'FECHA',
      'TOTAL EMITIDO POR EL SISTEMA',
      'CIERRE DE PUNTO',
      'NRO DE LOTE',
      'COMISION DEL PUNTO',
      'DIFERENCIA',
      'PERSONAS',
    ]);
    const m = pto.get(caja)!;
    let totalCaja = 0;
    let totalPersonasCaja = 0;

    const filaIniCaja = fp;
    if (m.size === 0) {
      const row = wsPto.getRow(fp);
      ['', `${dmy(fIni || fechaInicio)} al ${dmy(fFin || fechaFin)}`, 0, null, null, null, null, 0].forEach((v, i) => {
        const c = row.getCell(i + 1);
        c.value = v as any;
        c.border = BORDE;
        if (i === 2 || i === 3 || i === 5 || i === 6) c.numFmt = '#,##0.00';
      });
      row.getCell(6).value = { formula: `IF(D${fp}="","",C${fp}-D${fp})` } as any;
      row.getCell(7).value = { formula: `IF(D${fp}="","",ABS((D${fp}+F${fp})-C${fp}))` } as any;
      fp++;
    } else {
      [...m.keys()].sort().forEach(dia => {
        const x = m.get(dia)!;
        const savedKey = `${caja}|${dia}`;
        const savedRow = cierresPosGuardados[savedKey] || {};
        const hasCierreSaved = savedRow.cierrePunto !== undefined && savedRow.cierrePunto !== null && String(savedRow.cierrePunto) !== '';
        const cierreVal = hasCierreSaved ? r2(Number(savedRow.cierrePunto)) : null;
        const loteVal = (savedRow.nroLote && String(savedRow.nroLote).trim())
          ? String(savedRow.nroLote).trim()
          : (x.lotes.size > 0 ? Array.from(x.lotes).join('-') : null);
        const row = wsPto.getRow(fp);
        ['', dmy(dia), r2(x.monto), cierreVal, loteVal, null, null, x.usuarios].forEach((v, i) => {
          const c = row.getCell(i + 1);
          c.value = v as any;
          c.border = BORDE;
          if (i === 2 || i === 3 || i === 5 || i === 6) c.numFmt = '#,##0.00';
        });
        if (savedRow.comisionPunto !== undefined && savedRow.comisionPunto !== null && String(savedRow.comisionPunto) !== '') {
          row.getCell(6).value = r2(Number(savedRow.comisionPunto));
        } else {
          row.getCell(6).value = { formula: `IF(D${fp}="","",C${fp}-D${fp})` } as any;
        }
        if (savedRow.diferencia !== undefined && savedRow.diferencia !== null && String(savedRow.diferencia) !== '') {
          row.getCell(7).value = r2(Number(savedRow.diferencia));
        } else {
          row.getCell(7).value = { formula: `IF(D${fp}="","",ABS((D${fp}+F${fp})-C${fp}))` } as any;
        }
        totalCaja += x.monto;
        totalPersonasCaja += x.usuarios;
        fp++;
      });
    }
    const filaFinCaja = fp - 1;

    // Requisito: AGREGAR EL TOTAL GENERAL POR CADA CAJA
    const rTotCaja = wsPto.getRow(fp++);
    rTotCaja.getCell(1).value = `TOTAL ${caja.toUpperCase()}`;
    rTotCaja.getCell(1).font = { bold: true, size: 9 };
    rTotCaja.getCell(3).value = r2(totalCaja);
    rTotCaja.getCell(3).numFmt = '#,##0.00';
    rTotCaja.getCell(3).font = { bold: true, size: 9 };
    rTotCaja.getCell(4).value = { formula: `SUM(D${filaIniCaja}:D${filaFinCaja})` } as any;
    rTotCaja.getCell(4).numFmt = '#,##0.00';
    rTotCaja.getCell(4).font = { bold: true, size: 9 };
    rTotCaja.getCell(6).value = { formula: `SUM(F${filaIniCaja}:F${filaFinCaja})` } as any;
    rTotCaja.getCell(6).numFmt = '#,##0.00';
    rTotCaja.getCell(6).font = { bold: true, size: 9 };
    rTotCaja.getCell(7).value = { formula: `SUM(G${filaIniCaja}:G${filaFinCaja})` } as any;
    rTotCaja.getCell(7).numFmt = '#,##0.00';
    rTotCaja.getCell(7).font = { bold: true, size: 9 };
    rTotCaja.getCell(8).value = totalPersonasCaja;
    rTotCaja.getCell(8).font = { bold: true, size: 9 };
    for (let colIdx = 1; colIdx <= 8; colIdx++) {
      rTotCaja.getCell(colIdx).border = BORDE;
    }
    rTotCaja.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
    rTotCaja.getCell(3).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
    rTotCaja.getCell(4).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
    rTotCaja.getCell(6).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
    rTotCaja.getCell(7).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };

    totalPunto += totalCaja;
    fp++;
  });

  // Requisito: Y EL TOTAL FINAL DE TODAS LAS CAJAS
  const rTotFinal = wsPto.getRow(fp++);
  rTotFinal.getCell(1).value = 'TOTAL FINAL DE TODAS LAS CAJAS';
  rTotFinal.getCell(1).font = { bold: true, size: 10, color: { argb: 'FF1F4E78' } };
  rTotFinal.getCell(3).value = r2(totalPunto);
  rTotFinal.getCell(3).numFmt = '#,##0.00';
  rTotFinal.getCell(3).font = { bold: true, size: 10, color: { argb: 'FF1F4E78' } };
  for (let colIdx = 1; colIdx <= 8; colIdx++) {
    rTotFinal.getCell(colIdx).border = BORDE;
  }
  rTotFinal.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFCBD5E1' } };
  rTotFinal.getCell(3).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFCBD5E1' } };
  fp++;

  // Resumen
  wsRes.columns = [
    { width: 22 },
    { width: 56 },
    { width: 38 },
    { width: 22 },
  ] as any;
  insertarEncabezadoLogos(
    wb,
    wsRes,
    'RESUMEN GENERAL DE CONCILIACIONES BANCARIAS Y PUNTOS DE VENTA',
    `RIF: G-20008614-9   |   Período de registro: ${dmy(fIni || fechaInicio)} al ${dmy(fFin || fechaFin)}`,
    { leftCol: 0.08, rightCol: 3.08, textColStart: 2, textColEnd: 3 }
  );
  cab(wsRes, 6, ['CONCEPTO / MES DE RECAUDACIÓN', 'MONTO CONCILIADO (Bs.)'], 2);
  let fr = 7; let totalMes = 0;
  totalesMes.forEach(([k, v, vBan, vBga]) => {
    wsRes.getCell(fr, 2).value = k;
    wsRes.getCell(fr, 2).border = BORDE;
    wsRes.getCell(fr, 3).value = r2(v);
    wsRes.getCell(fr, 3).numFmt = '#,##0.00';
    wsRes.getCell(fr, 3).border = BORDE;
    fr++;
    if (vBan > 0 || vBga > 0) {
      wsRes.getCell(fr, 2).value = `   • Banesco`;
      wsRes.getCell(fr, 2).border = BORDE;
      wsRes.getCell(fr, 3).value = r2(vBan || 0);
      wsRes.getCell(fr, 3).numFmt = '#,##0.00';
      wsRes.getCell(fr, 3).border = BORDE;
      wsRes.getCell(fr, 2).font = { italic: true, size: 9, color: { argb: 'FF047857' } };
      wsRes.getCell(fr, 3).font = { size: 9, color: { argb: 'FF047857' } };
      fr++;
      wsRes.getCell(fr, 2).value = `   • Bancamiga`;
      wsRes.getCell(fr, 2).border = BORDE;
      wsRes.getCell(fr, 3).value = r2(vBga || 0);
      wsRes.getCell(fr, 3).numFmt = '#,##0.00';
      wsRes.getCell(fr, 3).border = BORDE;
      wsRes.getCell(fr, 2).font = { italic: true, size: 9, color: { argb: 'FF0284C7' } };
      wsRes.getCell(fr, 3).font = { size: 9, color: { argb: 'FF0284C7' } };
      fr++;
    }
    totalMes += v;
  });
  wsRes.getCell(fr, 2).value = 'VENTAS POR PUNTO';
  wsRes.getCell(fr, 2).border = BORDE;
  wsRes.getCell(fr, 3).value = r2(totalPunto);
  wsRes.getCell(fr, 3).numFmt = '#,##0.00';
  wsRes.getCell(fr, 3).border = BORDE;
  fr++;
  wsRes.getCell(fr, 2).value = 'TOTAL DEL MES';
  wsRes.getCell(fr, 2).border = BORDE;
  wsRes.getCell(fr, 2).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
  wsRes.getCell(fr, 3).value = r2(totalMes + totalPunto);
  wsRes.getCell(fr, 3).numFmt = '#,##0.00';
  wsRes.getCell(fr, 3).border = BORDE;
  wsRes.getCell(fr, 3).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
  wsRes.getCell(fr, 2).font = { bold: true };
  wsRes.getCell(fr, 3).font = { bold: true };

  const buf = await wb.xlsx.writeBuffer();
  saveAs(new Blob([buf]), `Conciliacion_Transferencias_${fechaInicio.slice(0, 10)}_${fechaFin.slice(0, 10)}.xlsx`);
}
