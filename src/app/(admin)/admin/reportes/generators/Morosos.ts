import ExcelJS from 'exceljs';
import { saveAs } from 'file-saver';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { descargarPdfBlob } from './PdfReports';
import { supabase } from '@/lib/supabase';
import { logos } from '@/lib/logosBase64';
import {
  isResidencialInm,
  isTerrenoInm,
  isCondominioPagoIndividual,
  calcularMensualidad,
  isExoneradoTotalMultas,
  getMesesExoneradosCount,
} from '@/lib/calculos';

const MESES = ['ENE', 'FEB', 'MAR', 'ABR', 'MAY', 'JUN', 'JUL', 'AGO', 'SEP', 'OCT', 'NOV', 'DIC'];
const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

export function generarPeriodosPorMeses(mesesDeuda: number): string {
  const m = Math.max(1, Math.floor(Number(mesesDeuda) || 1));
  const now = new Date();
  // El último mes facturado al corte actual (noviembre 2026) es octubre 2026 (mes anterior al mes en curso)
  const baseDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const curYear = baseDate.getFullYear();
  const curMonth = baseDate.getMonth(); // 0-11 (9 = OCT)

  const getLabel = (offsetBack: number) => {
    const d = new Date(curYear, curMonth - offsetBack, 1);
    return `${MESES[d.getMonth()]}-${d.getFullYear()}`;
  };

  if (m <= 4) {
    const list: string[] = [];
    for (let i = m - 1; i >= 0; i--) {
      list.push(getLabel(i));
    }
    return list.join(', ');
  }
  return `${getLabel(m - 1)} a ${getLabel(0)} (${m} meses)`;
}

export function construirListaMorosos(
  facturasOrMorosos: any[],
  contribuyentes: any[],
  tcmmv: number,
  includeZeroMonths = false
): any[] {
  // Caso 1: Ya viene la lista procesada desde MorososView
  if (
    Array.isArray(facturasOrMorosos) &&
    facturasOrMorosos.length > 0 &&
    typeof facturasOrMorosos[0]?.mesesPendientes === 'number' &&
    typeof facturasOrMorosos[0]?.totalDeudaBs === 'number'
  ) {
    return facturasOrMorosos;
  }

  // Caso 2: Viene de la lista de contribuyentes en memoria (fuente canónica de deuda)
  if (Array.isArray(contribuyentes) && contribuyentes.length > 0) {
    const rowsFromContrib = contribuyentes
      .filter((c: any) => {
        const estado = String(c.Estado || c.estado || 'Activo').trim().toLowerCase();
        if (['eliminado', 'inactivo', 'desactivado'].includes(estado)) return false;
        if (c.isChildNormal || c.padre_id) return false;
        if (
          isTerrenoInm({
            tipo: c.Clasificacion || c.clasificacion || c.tipo,
            clasificacion: c.Clasificacion || c.clasificacion,
            actividad_principal:
              c.ActividadComercial || c.Actividad || c.actividad_principal || c.TipoResidencia,
          })
        ) {
          return false;
        }
        if (c.condominio_padre_id && !c.isCondominio && !c.es_condominio && !isCondominioPagoIndividual(c)) {
          return false;
        }
        const meses = Math.max(0, parseInt(String(c.MesesDeuda ?? c.meses_deuda ?? 0), 10) || 0);
        const deudaBs =
          typeof c.DeudaBs === 'number'
            ? c.DeudaBs
            : parseFloat(String(c.DeudaCongelada || 0)) +
              parseFloat(String(c.MultaBs || 0)) +
              parseFloat(String(c.DeudaMMV || 0)) * 57 * 0.128 * (tcmmv || 1);
        if (includeZeroMonths && meses === 0 && deudaBs <= 0.01) return true;
        return meses > 0 && deudaBs > 0.01;
      })
      .map((c: any) => {
        const meses = Math.max(0, parseInt(String(c.MesesDeuda ?? c.meses_deuda ?? 0), 10) || 0);
        const totalDeudaBs =
          meses === 0
            ? 0
            : typeof c.DeudaBs === 'number' && c.DeudaBs > 0
            ? c.DeudaBs
            : Math.round(
                (parseFloat(String(c.DeudaCongelada || 0)) +
                  parseFloat(String(c.MultaBs || 0)) +
                  parseFloat(String(c.DeudaMMV || 0)) * 57 * 0.128 * (tcmmv || 1)) *
                  100
              ) / 100;
        const esCondo = Boolean(
          c.isCondominio ||
            c.es_condominio ||
            /condominio/i.test(String(c.Clasificacion || c.clasificacion || ''))
        );
        const esRes = isResidencialInm({
          tipo: c.Clasificacion || c.clasificacion || c.tipo,
          clasificacion: c.Clasificacion || c.clasificacion,
          actividad_principal:
            c.ActividadComercial || c.Actividad || c.actividad_principal || c.TipoResidencia,
          contribuyente: c.Contribuyente || c.contribuyente,
        });
        const clasificacion = esCondo
          ? 'Condominio'
          : esRes
          ? 'Individual'
          : 'Comercial';
        return {
          id: c.id || c.CodCont || c.Identidad || '—',
          cod_cont: c.CodCont || c.cod_cont || c.inmueble || '—',
          contribuyente: c.Contribuyente || c.contribuyente || '—',
          identidad: c.Identidad || c.identidad || '—',
          clasificacion,
          uso: clasificacion,
          tipoInm: esRes ? 'Residencial' : 'Comercial',
          telefono: c.Telefono || c.telefono || '—',
          mesesPendientes: meses,
          periodos: meses > 0 ? generarPeriodosPorMeses(meses) : 'AL DÍA (SOLVENTE)',
          totalDeudaBs,
        };
      })
      .sort((a, b) => b.mesesPendientes - a.mesesPendientes || b.totalDeudaBs - a.totalDeudaBs);

    if (rowsFromContrib.length > 0) return rowsFromContrib;
  }

  // Caso 3: Fallback a recibos/facturas pendientes si existen
  const grouped: Record<string, { recibos: any[]; contrib: any }> = {};
  for (const f of facturasOrMorosos || []) {
    const id = (f.identidad || '').replace(/-/g, '').toUpperCase();
    if (!id) continue;
    if (!grouped[id]) {
      const contrib = (contribuyentes || []).find(
        (c: any) => (c.Identidad || '').replace(/-/g, '').toUpperCase() === id
      );
      grouped[id] = { recibos: [], contrib };
    }
    grouped[id].recibos.push(f);
  }
  const getMes = (d: string) => {
    const p = d?.split('-');
    return p?.length >= 2 ? `${MESES[parseInt(p[1]) - 1]}-${p[0]}` : d || '—';
  };
  return Object.values(grouped)
    .filter((g) => g.recibos.length > 0)
    .map((g) => {
      const { recibos, contrib } = g;
      let totalDeudaBs = 0;
      for (const f of recibos)
        totalDeudaBs += parseFloat(String(f.monto || '0').replace(/[^\d.]/g, '')) || 0;
      const periodos = recibos
        .sort((a: any, b: any) => new Date(a.emision).getTime() - new Date(b.emision).getTime())
        .map((f: any) => getMes(f.emision))
        .join(', ');
      return {
        cod_cont: contrib?.CodCont || contrib?.cod_cont || '—',
        contribuyente: contrib?.Contribuyente || recibos[0]?.contribuyente || '—',
        identidad: contrib?.Identidad || recibos[0]?.identidad || '—',
        clasificacion: contrib?.Clasificacion || '—',
        telefono: contrib?.Telefono || contrib?.telefono || '—',
        mesesPendientes: recibos.length,
        periodos,
        totalDeudaBs,
      };
    })
    .sort((a, b) => b.mesesPendientes - a.mesesPendientes || b.totalDeudaBs - a.totalDeudaBs);
}

export async function generarMorososExcel(
  facturasPendientesOrMorosos: any[],
  contribuyentes: any[],
  tcmmv: number
): Promise<void> {
  let rawRows = construirListaMorosos(facturasPendientesOrMorosos, contribuyentes, tcmmv);
  const tasa = tcmmv > 0 ? tcmmv : 1;

  // Si rawRows no proviene ya fusionado con el Módulo de Condominios, sincronizar todos los condominios en vivo
  let allCondosFromApi: any[] = [];
  try {
    const resCondos = await fetch('/api/admin/condominios', { cache: 'no-store' });
    const jCondos = await resCondos.json();
    if (Array.isArray(jCondos?.filas)) {
      allCondosFromApi = jCondos.filas.filter(
        (c: any) =>
          !['eliminado', 'inactivo', 'desactivado', 'baja'].includes(String(c.estado || '').trim().toLowerCase()) &&
          String(c.modalidad || '').toUpperCase() !== 'INDIVIDUAL' &&
          !isCondominioPagoIndividual({ inmueble: c.codigo })
      );
    }
  } catch (_) {}

  if (!rawRows.some((r: any) => r?._fromCondosModulo) && allCondosFromApi.length > 0) {
    const condoCodSet = new Set(
      allCondosFromApi.map((c: any) => String(c.codigo || '').trim().toUpperCase()).filter(Boolean)
    );
    const nonCondoRows = rawRows.filter((r: any) => {
      const primaryCod = String(r.cod_cont || '').split(/\s+/)[0]?.trim().toUpperCase();
      return !(primaryCod && condoCodSet.has(primaryCod));
    });
    const condoRows = allCondosFromApi
      .map((c: any) => {
        const meses = Math.max(0, Number(c.meses || 0));
        const totalDeudaBs = meses > 0 ? r2(Number(c.deudaBs || 0)) : 0;
        const multaTotalBs = meses > 0 ? r2(Number(c.multaBs || 0)) : 0;
        const deudaSinMultaBs = Math.max(0, r2(totalDeudaBs - multaTotalBs));
        const esRes = String(c.tipo || '').toUpperCase() === 'RESIDENCIAL';
        return {
          id: c.codigo,
          cod_cont: c.codigo,
          contribuyente: c.nombre || c.codigo,
          identidad: c.identidad || '—',
          clasificacion: 'Condominio',
          uso: 'Condominio',
          tipoInm: esRes ? 'Residencial' : 'Comercial',
          actividad: c.actividad && c.actividad !== 'N/A' ? c.actividad : (esRes ? 'CONDOMINIO RESIDENCIAL' : 'CONDOMINIO COMERCIAL'),
          direccion: c.direccion || 'NAGUANAGUA',
          telefono: c.telefono || 'Sin Telefono',
          agenteRetencion: Boolean(c.agente_retencion),
          mesesPendientes: meses,
          periodos: meses > 0 ? generarPeriodosPorMeses(meses) : 'AL DÍA (SOLVENTE)',
          montoMes: r2(Number(c.mensualBs || 0)),
          deudaSinMultaBs,
          multaTotalBs,
          totalDeudaBs,
          _fromCondosModulo: true,
        };
      });
    rawRows = [...nonCondoRows, ...condoRows].sort(
      (a, b) => b.mesesPendientes - a.mesesPendientes || b.totalDeudaBs - a.totalDeudaBs
    );
  } else if (allCondosFromApi.length > 0 && rawRows.some((r: any) => r?._fromCondosModulo) && !rawRows.some((r: any) => Number(r.mesesPendientes) === 0)) {
    // Si la vista envió solo los morosos (sin filtrar un mes específico), anexar los condominios en 0 meses para que en el Excel puedan filtrar por 0 meses
    const existingCods = new Set(rawRows.map((r: any) => String(r.cod_cont || '').split(/\s+/)[0]?.trim().toUpperCase()));
    const solventCondos = allCondosFromApi
      .filter((c: any) => Number(c.meses || 0) === 0 && !existingCods.has(String(c.codigo || '').trim().toUpperCase()))
      .map((c: any) => {
        const esRes = String(c.tipo || '').toUpperCase() === 'RESIDENCIAL';
        return {
          id: c.codigo,
          cod_cont: c.codigo,
          contribuyente: c.nombre || c.codigo,
          identidad: c.identidad || '—',
          clasificacion: 'Condominio',
          uso: 'Condominio',
          tipoInm: esRes ? 'Residencial' : 'Comercial',
          actividad: c.actividad && c.actividad !== 'N/A' ? c.actividad : (esRes ? 'CONDOMINIO RESIDENCIAL' : 'CONDOMINIO COMERCIAL'),
          direccion: c.direccion || 'NAGUANAGUA',
          telefono: c.telefono || 'Sin Telefono',
          agenteRetencion: Boolean(c.agente_retencion),
          mesesPendientes: 0,
          periodos: 'AL DÍA (SOLVENTE)',
          montoMes: r2(Number(c.mensualBs || 0)),
          deudaSinMultaBs: 0,
          multaTotalBs: 0,
          totalDeudaBs: 0,
          _fromCondosModulo: true,
        };
      });
    rawRows = [...rawRows, ...solventCondos];
  }

  // Enriquecer con datos en vivo de la tabla inmuebles y excluir los que ya estén solventes en la BD
  const inmByCode = new Map<string, any>();
  const childActByParent = new Map<string, { act: string; maxMeses: number }>();
  for (const r of rawRows as any[]) {
    if (r?._rawInm && r._rawInm.inmueble) {
      const c = String(r._rawInm.inmueble).trim();
      if (c) inmByCode.set(c, r._rawInm);
      if (r._childAct) {
        childActByParent.set(c, { act: r._childAct, maxMeses: Number(r.mesesPendientes || 0) });
      }
    }
  }
  const codigos = [
    ...new Set(
      rawRows
        .filter((r: any) => !r?._fromCondosModulo)
        .map((r: any) => String(r.cod_cont || '').split(/\s+/)[0]?.trim())
        .filter((c: string) => Boolean(c) && !inmByCode.has(c))
    ),
  ];
  if (codigos.length > 0) {
    const slices: string[][] = [];
    for (let i = 0; i < codigos.length; i += 250) {
      slices.push(codigos.slice(i, i + 250));
    }
    for (let sIdx = 0; sIdx < slices.length; sIdx += 6) {
      const group = slices.slice(sIdx, sIdx + 6);
      await Promise.all(
        group.map(async (slice) => {
          const [{ data: chunk }, { data: childrenChunk }] = await Promise.all([
            supabase
              .from('inmuebles')
              .select(
                'id,inmueble,identidad,contribuyente,direccion,telefono,actividad_principal,clasificacion,tipo,agente_retencion,meses_deuda,mmv_mes,cant_inmuebles,deuda_mmv,deuda_congelada_bs,multa_bs,saldo_favor_bs,es_condominio,condominio_padre_id,padre_id,estado,notas'
              )
              .in('inmueble', slice),
            supabase
              .from('inmuebles')
              .select('padre_id,actividad_principal,meses_deuda,deuda_mmv,multa_bs,estado')
              .neq('estado', 'Eliminado')
              .neq('estado', 'Inactivo')
              .in('padre_id', slice),
          ]);
          (chunk || []).forEach((inm: any) => {
            if (inm.inmueble) inmByCode.set(String(inm.inmueble).trim(), inm);
          });
          (childrenChunk || []).forEach((ch: any) => {
            const p = String(ch.padre_id || '').trim();
            if (!p) return;
            const m = Math.max(0, parseInt(String(ch.meses_deuda || 0), 10) || 0, (parseFloat(String(ch.deuda_mmv || 0)) || 0) > 0 ? 1 : 0);
            const actCh = String(ch.actividad_principal || '').trim();
            const validAct = actCh && !/^(N\/?A|NA|Sin Actividad.*)$/i.test(actCh) ? actCh : '';
            const prev = childActByParent.get(p);
            childActByParent.set(p, {
              act: prev?.act || validAct,
              maxMeses: Math.max(prev?.maxMeses || 0, m),
            });
          });
        })
      );
    }
  }

  const rows = rawRows.filter((r: any) => {
    if (r._fromCondosModulo) return Number(r.mesesPendientes ?? 0) >= 0;
    if (Number(r.mesesPendientes) === 0) return true;
    const cod = String(r.cod_cont || '').split(/\s+/)[0]?.trim();
    const inm = inmByCode.get(cod);
    if (!inm) return true;
    const st = String(inm.estado || '').trim().toLowerCase();
    if (['eliminado', 'inactivo', 'desactivado'].includes(st)) return false;
    const chInfo = childActByParent.get(cod);
    const hasChildren = childActByParent.has(cod);
    const inmMeses = parseInt(String(inm.meses_deuda || 0), 10) || 0;
    const inmDeudaMmv = parseFloat(String(inm.deuda_mmv || 0)) || 0;
    const inmMulta = parseFloat(String(inm.multa_bs || 0)) || 0;
    const inmCong = parseFloat(String(inm.deuda_congelada_bs || 0)) || 0;
    const hasChildDebt = (chInfo?.maxMeses || 0) > 0;
    // Si es un contenedor matriz con hijos activos y sus hijos están todos solventes (maxMeses === 0) y el contenedor no tiene deuda_mmv/multa/congelada propia, está solvente
    const hasOwnDebt = hasChildren
      ? (inmDeudaMmv > 0 || inmMulta > 0 || inmCong > 0)
      : (inmMeses > 0 || inmDeudaMmv > 0 || inmMulta > 0 || inmCong > 0);
    if (!hasOwnDebt && !hasChildDebt) return false;
    return true;
  });

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Record de deudas');

  const headers = [
    'id',
    'Código',
    'Documento',
    'Nombre / Razón Social',
    'Dir. fiscal',
    'Telefono',
    'Actividad',
    'Uso',
    'Tipo',
    'Agente de retencion',
    'Meses pendientes',
    'Monto x mes',
    'Deuda total Ves',
    'Multa total Ves',
    'Total Ves',
  ];

  ws.columns = headers.map(() => ({ width: 30 }));

  for (let r = 1; r <= 4; r++) {
    ws.getRow(r).height = 18;
  }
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
      console.warn('No se pudo incrustar logo en Morosos Excel:', e);
    }
  };
  addLogo((logos as any).instituto || logos.alcaldia, 0.15, 0.15, 165, 56);
  addLogo(logos.iamec, 13.8, 0.2, 160, 50);

  const todayDisplay = new Date().toLocaleDateString('es-VE');
  const headerTitles = [
    { txt: 'REPÚBLICA BOLIVARIANA DE VENEZUELA - ESTADO CARABOBO', size: 10, color: 'FF000000' },
    { txt: 'INSTITUTO AUTÓNOMO MUNICIPAL DE ECOSOCIALISMO DE NAGUANAGUA (IAMEC)', size: 11, color: 'FF000000' },
    { txt: 'RÉCORD DE MOROSOS / LISTA DE COBRANZAS', size: 13, color: 'FF1F4E78' },
    { txt: `RIF: G-20008614-9   |   Fecha de corte: ${todayDisplay}   |   Total registros: ${rows.length}`, size: 9.5, color: 'FF334155' },
  ];
  headerTitles.forEach((ht, i) => {
    const rNum = i + 1;
    ws.mergeCells(rNum, 2, rNum, 14);
    const c = ws.getCell(rNum, 2);
    c.value = ht.txt;
    c.font = { name: 'Calibri', size: ht.size, bold: true, color: { argb: ht.color } };
    c.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  const hRow = ws.getRow(6);
  hRow.height = 22;
  headers.forEach((h, idx) => {
    const cell = hRow.getCell(idx + 1);
    cell.value = h;
    cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E78' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  let sumMontoMes = 0;
  let sumDeudaSinMulta = 0;
  let sumMulta = 0;
  let sumTotal = 0;

  rows.forEach((r: any, idx: number) => {
    const cod = String(r.cod_cont || '').split(/\s+/)[0]?.trim() || '';
    const inm = inmByCode.get(cod) || r._rawInm || {};
    const esRes = inm.inmueble ? isResidencialInm(inm) : String(r.clasificacion || '').toLowerCase() !== 'comercial';
    const rawMesesVal = r.mesesPendientes !== undefined && r.mesesPendientes !== null ? Number(r.mesesPendientes) : Number(inm.meses_deuda ?? 1);
    const meses = Math.max(0, isNaN(rawMesesVal) ? 1 : Math.floor(rawMesesVal));

    // Calcular Monto x mes, Deuda total Ves (sin multa), Multa total Ves y Total Ves
    let montoMes = Number(r.montoMes || 0);
    let deudaSinMulta = meses === 0 ? 0 : Number(r.deudaSinMultaBs || 0);
    let multaVes = meses === 0 ? 0 : Number(r.multaTotalBs ?? -1);
    let totalVes = meses === 0 ? 0 : r2(Number(r.totalDeudaBs || 0));

    if (meses === 0) {
      if (!(montoMes > 0) && inm.inmueble) {
        const bMesRaw = calcularMensualidad(inm, tasa);
        const baseMes = r2(bMesRaw);
        const ivaMes = esRes ? 0 : r2(baseMes * 0.16);
        const retMes = !esRes && inm.agente_retencion === true ? r2(ivaMes * 0.75) : 0;
        montoMes = r2(baseMes + ivaMes - retMes);
      }
      deudaSinMulta = 0;
      multaVes = 0;
      totalVes = 0;
    } else if (!montoMes || multaVes < 0) {
      const bMesRaw = inm.inmueble ? calcularMensualidad(inm, tasa) : 0;
      const baseMes = r2(bMesRaw);
      const ivaMes = esRes ? 0 : r2(baseMes * 0.16);
      const retMes = !esRes && inm.agente_retencion === true ? r2(ivaMes * 0.75) : 0;
      const netoMes = r2(baseMes + ivaMes - retMes);

      const exoneradoTotal = isExoneradoTotalMultas(inm.notas);
      const exoneradosCount = getMesesExoneradosCount(inm.notas);
      const mesesConMora = exoneradoTotal ? 0 : Math.max(0, meses - 1 - exoneradosCount);
      const tasaMora = esRes ? 0.1 : 0.12;
      const multaMes = r2(baseMes * tasaMora);
      const rowMultaBs = parseFloat(String(inm.multa_bs || 0)) || 0;
      const multaCalc = exoneradoTotal
        ? 0
        : (meses > 0 ? r2(multaMes * mesesConMora) : rowMultaBs);

      const baseTotal = r2(baseMes * meses);
      const ivaTotal = r2(ivaMes * meses);
      const retTotal = !esRes && inm.agente_retencion === true ? r2(ivaTotal * 0.75) : 0;
      const congTotal = parseFloat(String(inm.deuda_congelada_bs || 0)) || 0;
      const saldoFavor = parseFloat(String(inm.saldo_favor_bs || 0)) || 0;
      if (baseMes > 0) {
        totalVes = r2(Math.max(0, baseTotal + ivaTotal + multaCalc + congTotal - retTotal - saldoFavor));
      }

      montoMes = netoMes > 0 ? netoMes : r2(totalVes / meses);
      multaVes = Math.min(totalVes, Math.max(0, multaCalc));
      deudaSinMulta = r2(Math.max(0, totalVes - multaVes));
    }

    const esCondoRow = Boolean(
      r._fromCondosModulo ||
        inm.es_condominio === true ||
        /condominio/i.test(String(r.uso || r.clasificacion || inm.clasificacion || ''))
    );
    const uso: 'Individual' | 'Comercial' | 'Condominio' = esCondoRow
      ? 'Condominio'
      : esRes
      ? 'Individual'
      : 'Comercial';
    const tipoInm: 'Residencial' | 'Comercial' = esRes ? 'Residencial' : 'Comercial';
    const dirFiscal = r.direccion || inm.direccion || 'NAGUANAGUA';
    const rawAct = String(r.actividad || inm.actividad_principal || '').trim();
    const actividad = (!rawAct || /^(N\/?A|NA|Sin Actividad.*)$/i.test(rawAct))
      ? (childActByParent.get(cod)?.act || (esRes ? 'RESIDENCIAL' : 'COMERCIAL'))
      : rawAct;
    const agenteRet = Boolean(r.agenteRetencion ?? inm.agente_retencion ?? false);
    const idNum = typeof inm.id === 'number' ? inm.id : typeof r.id === 'number' ? r.id : idx + 1;
    const cleanNombre = String(r.contribuyente || inm.contribuyente || '—')
      .replace(/^\d+\s*-\s*(?=[A-Za-z])/, '')
      .trim();

    const row = ws.getRow(idx + 7);
    row.height = 15;
    const vals = [
      idNum,
      cod || '—',
      r.identidad || inm.identidad || '—',
      cleanNombre,
      dirFiscal,
      r.telefono && r.telefono !== '—' ? r.telefono : inm.telefono || 'Sin Telefono',
      actividad,
      uso,
      tipoInm,
      agenteRet,
      meses,
      r2(montoMes),
      r2(deudaSinMulta),
      r2(multaVes),
      r2(totalVes),
    ];

    vals.forEach((v, cIdx) => {
      const cell = row.getCell(cIdx + 1);
      cell.value = v as any;
      if (cIdx >= 11) {
        cell.font = { name: 'Calibri', size: 11, bold: true };
        cell.numFmt = '"Bs." #,##0.00';
      } else {
        cell.font = { name: 'Calibri', size: 10 };
      }
    });

    sumMontoMes += r2(montoMes);
    sumDeudaSinMulta += r2(deudaSinMulta);
    sumMulta += r2(multaVes);
    sumTotal += r2(totalVes);
  });

  // Activar autofiltro en la fila 6 para que en Excel puedan filtrar directamente por Meses pendientes (0, 1, 2, 3...), Uso, Tipo, etc.
  ws.autoFilter = {
    from: { row: 6, column: 1 },
    to: { row: Math.max(6, rows.length + 6), column: headers.length },
  };

  // Dejar una fila en blanco (rows.length + 7) antes de la fila de totales para que Excel no extienda el autofiltro a la fila de totales ni muestre "(Vacías)"
  const totRow = ws.getRow(rows.length + 8);
  totRow.height = 18;
  totRow.getCell(10).value = 'TOTAL GENERAL:';
  totRow.getCell(10).font = { name: 'Calibri', size: 11, bold: true };
  totRow.getCell(11).value = rows.length;
  totRow.getCell(11).font = { name: 'Calibri', size: 11, bold: true };

  const totalsCols: [number, number][] = [
    [12, r2(sumMontoMes)],
    [13, r2(sumDeudaSinMulta)],
    [14, r2(sumMulta)],
    [15, r2(sumTotal)],
  ];
  totalsCols.forEach(([colIdx, val]) => {
    const cell = totRow.getCell(colIdx);
    cell.value = val;
    cell.font = { name: 'Calibri', size: 11, bold: true };
    cell.numFmt = '"Bs." #,##0.00';
  });

  const today = new Date().toLocaleDateString('es-VE').replace(/\//g, '-');
  const buf = await wb.xlsx.writeBuffer();
  saveAs(new Blob([buf]), `Record_de_Morosos_${today}.xlsx`);
}

export async function generarMorososPDF(
  facturasPendientesOrMorosos: any[],
  contribuyentes: any[],
  tcmmv: number
): Promise<void> {
  const rows = construirListaMorosos(facturasPendientesOrMorosos, contribuyentes, tcmmv);

  const todayStr = new Date().toLocaleDateString('es-VE', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
  const totalDeuda = rows.reduce((s, r) => s + (Number(r.totalDeudaBs) || 0), 0);

  const doc = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait' });
  const pageW = 210;

  // Header con logos institucionales (izquierda y derecha)
  try {
    const logoIzq = (logos as any).instituto || logos.alcaldia;
    if (logoIzq) {
      doc.addImage(logoIzq, 'PNG', 12, 6, 38, 13, undefined, 'FAST');
    }
    if (logos.iamec) {
      doc.addImage(logos.iamec, 'PNG', pageW - 50, 6.5, 38, 12, undefined, 'FAST');
    }
  } catch (e) {
    console.warn('No se pudo cargar logo en Morosos PDF:', e);
  }

  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.text('LISTA DE COBRANZAS / REPORTE DE MOROSOS', pageW / 2, 12, { align: 'center' });
  doc.setFontSize(8);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(71, 85, 105);
  doc.text('IAMEC Naguanagua - Municipio Naguanagua (RIF: G-20008614-9)', pageW / 2, 17, { align: 'center' });

  doc.setDrawColor(15, 23, 42);
  doc.setLineWidth(0.4);
  doc.line(14, 22, pageW - 14, 22);
  doc.setLineWidth(0.2);

  doc.setTextColor(0, 0, 0);
  doc.setFontSize(8);
  doc.text('Fecha: ' + todayStr, 14, 27);
  doc.text('Total morosos: ' + rows.length.toLocaleString('es-VE'), pageW / 2, 27, { align: 'center' });
  doc.text(
    'Deuda total: Bs. ' + totalDeuda.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
    pageW - 14,
    27,
    { align: 'right' }
  );
  doc.setDrawColor(200, 200, 200);
  doc.line(14, 30, pageW - 14, 30);

  autoTable(doc, {
    startY: 33,
    margin: { left: 10, right: 10 },
    head: [['N°', 'CÓDIGO', 'CONTRIBUYENTE / RAZÓN SOCIAL', 'IDENTIDAD', 'TELÉFONO', 'MESES', 'DEUDA (Bs)']],
    body: rows.map((r, i) => [
      i + 1,
      r.cod_cont || '—',
      String(r.contribuyente || 'N/D').replace(/^\d+\s*-\s*(?=[A-Za-z])/, '').trim(),
      r.identidad || 'N/D',
      r.telefono || 'N/D',
      r.mesesPendientes,
      'Bs. ' + Number(r.totalDeudaBs || 0).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
    ]),
    theme: 'striped',
    headStyles: {
      fillColor: [15, 23, 42],
      textColor: [255, 255, 255],
      fontStyle: 'bold',
      fontSize: 7.5,
      halign: 'center',
    },
    styles: { fontSize: 6.8, cellPadding: 1.6 },
    columnStyles: {
      0: { cellWidth: 10, halign: 'center' },
      1: { cellWidth: 20, halign: 'center' },
      2: { cellWidth: 64 },
      3: { cellWidth: 25 },
      4: { cellWidth: 25 },
      5: { cellWidth: 14, halign: 'center', fontStyle: 'bold' },
      6: { cellWidth: 32, halign: 'right', fontStyle: 'bold' },
    },
    foot: [
      [
        '',
        '',
        '',
        '',
        '',
        {
          content: rows.length.toLocaleString('es-VE') + ' morosos',
          styles: { fontStyle: 'bold', halign: 'right', textColor: [15, 23, 42] },
        },
        {
          content: 'Bs. ' + totalDeuda.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
          styles: { fontStyle: 'bold', halign: 'right', textColor: [185, 28, 28] },
        },
      ],
    ],
    footStyles: { fillColor: [240, 240, 240], fontStyle: 'bold', fontSize: 7.5 },
    didParseCell: (data) => {
      if (data.section === 'body' && data.row.index < rows.length) {
        const r = rows[data.row.index];
        if (r && r.mesesPendientes >= 3) {
          data.cell.styles.textColor = [185, 28, 28];
          data.cell.styles.fontStyle = 'bold';
        }
      }
    },
  });

  const finalY = (doc as any).lastAutoTable.finalY + 5;
  doc.setFontSize(6.5);
  doc.setFont('helvetica', 'italic');
  doc.setTextColor(130, 130, 130);
  doc.text('* En rojo: 3 o más meses pendientes.', 14, finalY);
  doc.text('Sistema IAMEC Naguanagua  |  ' + todayStr, pageW - 14, finalY, { align: 'right' });
  descargarPdfBlob(doc, 'CobranzasMorosos_' + todayStr.replace(/\//g, '-') + '.pdf');
}
