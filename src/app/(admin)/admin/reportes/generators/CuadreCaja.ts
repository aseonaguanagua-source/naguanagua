import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { logos } from '@/lib/logosBase64';
import { descargarPdfBlob } from './PdfReports';
import { clasificarBancoDestino } from '@/lib/cuentasBancarias';

const formatBs = (num: number) => {
  return 'Bs. ' + (num || 0).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

const safeDT = (raw: any) => {
  if (!raw) return 'N/A';
  const s = String(raw).trim();
  const dt = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T12:00:00-04:00`) : new Date(s);
  if (isNaN(dt.getTime())) return s;
  return dt.toLocaleString('es-VE', { timeZone: 'America/Caracas', hour12: false, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};

const safeD = (raw: any) => {
  if (!raw) return 'N/A';
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}(T00:00:00(\.000)?(Z|\+00:00)?)?$/i.test(s)) {
    const [y, m, d] = s.slice(0, 10).split('-');
    return `${d}/${m}/${y}`;
  }
  const dt = new Date(s);
  if (isNaN(dt.getTime())) return s;
  return dt.toLocaleDateString('es-VE', { timeZone: 'America/Caracas', day: '2-digit', month: '2-digit', year: 'numeric' });
};

const parseMontoNumero = (v: any): number => {
  if (typeof v === 'number') return isNaN(v) ? 0 : v;
  if (!v) return 0;
  const s = String(v).trim();
  if (s.includes(',') && s.includes('.')) {
    return Number(s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '')) || 0;
  }
  if (s.includes(',')) return Number(s.replace(',', '.')) || 0;
  return Number(s) || 0;
};

export const generarCuadreCajaPDF = (
  pagosFiltradosRaw: any[], 
  fechaInicio: string,
  fechaFin: string,
  cajeroNombre: string = 'Todos',
  contribuyentes: any[] = []
) => {
  const pagosFiltrados = (pagosFiltradosRaw || []).filter(p => {
    if (
      p.estado === 'Por Verificar' ||
      p.estado === 'Pendiente' ||
      p.estado === 'Anulado' ||
      p.estado === 'Reversado' ||
      p.estado === 'Condonado' ||
      p.estado === 'Rechazado'
    ) {
      return false;
    }
    let det: any = {};
    try { det = (typeof p.detalles === 'string' ? JSON.parse(p.detalles) : p.detalles) || {}; } catch {}
    const caj = String(det?.cajero || det?.analista || '').trim();
    if (/^(dz-)?dzara$|^c-dzara$/i.test(caj)) return false;
    if (det?.monto_reporte != null && Number(det.monto_reporte) <= 0 && (Number(p?.monto) || 0) <= 0) return false;
    return true;
  });
  if (!pagosFiltrados || pagosFiltrados.length === 0) {
    alert("No hay pagos conciliados en el rango de fechas seleccionado.");
    return;
  }

  const doc = new jsPDF('p', 'pt', 'letter');
  const pageWidth = doc.internal.pageSize.width;
  const pageHeight = doc.internal.pageSize.height;
  
  try {
    const logoIzq = (logos as any)?.instituto || logos?.alcaldia;
    if (logoIzq) {
      doc.addImage(logoIzq, 'PNG', 40, 18, 115, 39);
    }
    if (logos && logos.iamec) {
      doc.addImage(logos.iamec, 'PNG', pageWidth - 150, 20, 110, 34);
    }
  } catch (e) {
    console.warn("Logo no pudo cargarse en CuadreCaja:", e);
  }
  
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.text("CUADRE DE CAJA", pageWidth / 2, 40, { align: 'center' });
  
  doc.setFontSize(10);
  doc.setFont('helvetica', 'normal');
  doc.text("Reporte Detallado de Transacciones", pageWidth / 2, 55, { align: 'center' });

  doc.setLineWidth(1.5);
  doc.line(40, 70, pageWidth - 40, 70);

  const dFromStr = fechaInicio ? String(fechaInicio).split('T')[0] : '';
  const dToStr = fechaFin ? String(fechaFin).split('T')[0] : '';
  const startDate = dFromStr ? new Date(dFromStr + 'T00:00:00').toLocaleString('es-VE', {hour12: true, day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit'}) : new Date().toLocaleString('es-VE');
  const endDate = dToStr ? new Date(dToStr + 'T23:59:59').toLocaleString('es-VE', {hour12: true, day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit'}) : new Date().toLocaleString('es-VE');
  
  doc.setFontSize(9);
  doc.text(`Periodo: Desde ${startDate}`, 40, 85);
  doc.text(`Hasta ${endDate}`, pageWidth - 40, 85, { align: 'right' });
  doc.text(`Cajero: ${cajeroNombre}`, 40, 100);
  doc.text(`Registros: ${pagosFiltrados.length}`, pageWidth - 40, 100, { align: 'right' });

  doc.setLineWidth(0.5);
  doc.line(40, 105, pageWidth - 40, 105);

  const isSaldoPago = (p: any) => {
    const normTxt = (v: any) =>
      String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim();
    const t = normTxt(p.tipo);
    let det: any = {};
    try { det = (typeof p.detalles === 'string' ? JSON.parse(p.detalles) : p.detalles) || {}; } catch(e) {}
    if (t.includes('SALDO') || t.includes('NOTA DE CREDITO')) {
      return true;
    }
    if (t) {
      return false;
    }
    const paList = Array.isArray(det.pagos_agregados) ? det.pagos_agregados : [];
    if (paList.some((x: any) => x?.metodo && !normTxt(x.metodo).includes('SALDO') && !normTxt(x.metodo).includes('NOTA DE CREDITO'))) {
      return false;
    }
    const detTipo = normTxt(det.tipo);
    return detTipo.includes('SALDO') || detTipo.includes('NOTA DE CREDITO') ||
           Boolean(det.es_saldo_a_favor || det.es_nota_credito);
  };

  const isDebitoPago = (p: any) => {
    if (isSaldoPago(p)) return false;
    const t = String(p.tipo || '').toUpperCase().trim();
    return (t.includes('DEBITO') || t.includes('DÉBITO') || t === 'REC' || t === 'PUNTO DE VENTA') && !t.includes('CREDITO') && !t.includes('CRÉDITO') && !t.includes('TMD') && !t.includes('TVD');
  };

  const isCreditoPago = (p: any) => {
    if (isSaldoPago(p)) return false;
    const t = String(p.tipo || '').toUpperCase().trim();
    return (t.includes('CREDITO') || t.includes('CRÉDITO') || t.includes('TMD') || t.includes('TVD')) && !t.includes('NOTA');
  };

  const isDepositoPago = (p: any) => {
    const t = String(p.tipo || '').toUpperCase().trim();
    return !isCreditoPago(p) && !isDebitoPago(p) && (t.includes('DEPOSITO') || t.includes('DEPÓSITO'));
  };

  const isRetencionPago = (p: any) => {
    const t = String(p.tipo || '').toUpperCase().trim();
    return t.includes('RETENCION') || t.includes('RETENCIÓN');
  };

  const isTransfPago = (p: any) => {
    return !isDebitoPago(p) && !isCreditoPago(p) && !isDepositoPago(p) && !isSaldoPago(p) && !isRetencionPago(p);
  };

  const debitos = pagosFiltrados.filter(p => isDebitoPago(p));
  const creditos = pagosFiltrados.filter(p => isCreditoPago(p));
  const transferencias = pagosFiltrados.filter(p => isTransfPago(p));
  const depositos = pagosFiltrados.filter(p => isDepositoPago(p));
  const saldosAFavor = pagosFiltrados.filter(p => isSaldoPago(p));
  const retenciones = pagosFiltrados.filter(p => isRetencionPago(p));

  const transfBanesco = transferencias.filter(p => clasificarBancoDestino(p) === 'Banesco');
  const transfBancamiga = transferencias.filter(p => clasificarBancoDestino(p) === 'Bancamiga');
  const transfOtros = transferencias.filter(p => {
    const b = clasificarBancoDestino(p);
    return b !== 'Banesco' && b !== 'Bancamiga';
  });

  const obtenerMontoTransf = (p: any): number => {
    let d: any = {};
    try { d = (typeof p.detalles === 'string' ? JSON.parse(p.detalles) : p.detalles) || {}; } catch {}
    if (d?.monto_reporte != null) return parseMontoNumero(d.monto_reporte);
    const mBase = parseMontoNumero(p?.monto);
    const tUpper = String(p.tipo || '').toUpperCase().trim();
    if (tUpper.includes('DEPOSITO') || tUpper.includes('DEPÓSITO')) return mBase;
    const mConc = parseMontoNumero(d?.monto_conciliado);
    const esMultiple = Boolean(
      d?.es_pago_adicional ||
      d?.abono_completado ||
      (Array.isArray(d?.pagos_agregados) && d.pagos_agregados.filter((x: any) => !/saldo\s*a\s*favor|nota\s*de\s*cr[eé]dito/i.test(String(x?.metodo || x?.tipo || x?.referencia || ''))).length > 1) ||
      (Array.isArray(d?.formasPago) && d.formasPago.filter((x: any) => !/saldo\s*a\s*favor|nota\s*de\s*cr[eé]dito/i.test(String(x?.metodo || x?.tipo || x?.referencia || ''))).length > 1)
    );
    if (esMultiple && mBase > 0 && mConc > mBase + 1) return mBase;
    if (mConc > 0 && (!Array.isArray(d?.pagos_agregados) || !d.pagos_agregados.some((x: any) => /saldo\s*a\s*favor/i.test(String(x?.referencia || x?.metodo || ''))))) return mConc;
    return mBase || mConc;
  };

  const totalDebito = debitos.reduce((acc: number, p: any) => acc + (parseFloat(p.monto) || 0), 0);
  const totalCredito = creditos.reduce((acc: number, p: any) => acc + (parseFloat(p.monto) || 0), 0);
  const totalTransf = transferencias.reduce((acc: number, p: any) => acc + obtenerMontoTransf(p), 0);
  const totalTransfBanesco = transfBanesco.reduce((acc: number, p: any) => acc + obtenerMontoTransf(p), 0);
  const totalTransfBancamiga = transfBancamiga.reduce((acc: number, p: any) => acc + obtenerMontoTransf(p), 0);
  const totalTransfOtros = transfOtros.reduce((acc: number, p: any) => acc + obtenerMontoTransf(p), 0);
  const totalDeposito = depositos.reduce((acc: number, p: any) => acc + (parseFloat(p.monto) || 0), 0);
  const totalSaldo = saldosAFavor.reduce((acc: number, p: any) => acc + (parseFloat(p.monto) || 0), 0);
  const totalRetenciones = retenciones.reduce((acc: number, p: any) => acc + (parseFloat(p.monto) || 0), 0);
  const totalGeneral = totalDebito + totalCredito + totalTransf + totalDeposito;

  const totalPorPunto = debitos.length + creditos.length;
  const totalPorTransf = transferencias.length + depositos.length;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.text(
    `Registros por Punto: ${totalPorPunto}   |   Registros por Transferencia: ${totalPorTransf}${saldosAFavor.length > 0 ? `   |   Saldo a Favor: ${saldosAFavor.length}` : ''}${retenciones.length > 0 ? `   |   Retenciones: ${retenciones.length}` : ''}`,
    pageWidth - 40,
    116,
    { align: 'right' }
  );

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.text("RESUMEN DE OPERACIONES", pageWidth / 2, 134, { align: 'center' });

  let curResY = 152;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.text(`Tarjeta de Débito (POS) (${debitos.length} reg.)`, 40, curResY);
  doc.text(formatBs(totalDebito), pageWidth - 40, curResY, { align: 'right' });
  curResY += 14;

  doc.text(`Tarjeta de Crédito (POS - TMD / TVD) (${creditos.length} reg.)`, 40, curResY);
  doc.text(formatBs(totalCredito), pageWidth - 40, curResY, { align: 'right' });
  curResY += 14;

  doc.setFont('helvetica', 'bold');
  doc.text(`Transferencias Conciliadas (${transferencias.length} reg.)`, 40, curResY);
  doc.text(formatBs(totalTransf), pageWidth - 40, curResY, { align: 'right' });
  curResY += 12;

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(4, 120, 87);
  doc.text(`   • Banesco (${transfBanesco.length})`, 48, curResY);
  doc.text(formatBs(totalTransfBanesco), pageWidth - 40, curResY, { align: 'right' });
  curResY += 12;

  doc.setTextColor(2, 132, 199);
  doc.text(`   • Bancamiga (${transfBancamiga.length})`, 48, curResY);
  doc.text(formatBs(totalTransfBancamiga), pageWidth - 40, curResY, { align: 'right' });
  curResY += 12;

  if (transfOtros.length > 0) {
    doc.setTextColor(100, 116, 139);
    doc.text(`   • Otros Bancos (${transfOtros.length})`, 48, curResY);
    doc.text(formatBs(totalTransfOtros), pageWidth - 40, curResY, { align: 'right' });
    curResY += 12;
  }
  doc.setTextColor(0, 0, 0);
  doc.setFontSize(9);

  if (totalDeposito > 0 || depositos.length > 0) {
    doc.text("Depósitos Bancarios", 40, curResY);
    doc.text(formatBs(totalDeposito), pageWidth - 40, curResY, { align: 'right' });
    curResY += 15;
  }

  if (totalSaldo > 0 || saldosAFavor.length > 0) {
    doc.text("Saldo a Favor", 40, curResY);
    doc.text(formatBs(totalSaldo), pageWidth - 40, curResY, { align: 'right' });
    curResY += 15;
  }

  if (totalRetenciones > 0 || retenciones.length > 0) {
    doc.text("Retenciones de IVA (Informativo - No suma)", 40, curResY);
    doc.text(formatBs(totalRetenciones), pageWidth - 40, curResY, { align: 'right' });
    curResY += 15;
  }

  doc.setLineWidth(1);
  doc.line(40, curResY, pageWidth - 40, curResY);
  curResY += 15;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.text("TOTAL GENERAL", 40, curResY);
  doc.text(formatBs(totalGeneral), pageWidth - 40, curResY, { align: 'right' });
  curResY += 10;

  doc.setLineWidth(1.5);
  doc.line(40, curResY, pageWidth - 40, curResY);
  curResY += 25;

  doc.setFontSize(12);
  doc.text("DETALLE DE TRANSACCIONES", pageWidth / 2, curResY, { align: 'center' });

  let startY = curResY + 20;

  const cMap = new Map<string, any>();
  const cByCodeMap = new Map<string, any>();
  contribuyentes.forEach(c => {
    const raw = c.Identidad || c.identidad;
    const isElim = ['eliminado', 'inactivo', 'baja', 'desactivado'].includes(String(c.Estado || c.estado || '').trim().toLowerCase());
    if (raw) {
      const kId = String(raw).toUpperCase().replace(/[-.\s]/g, '');
      const prev = cMap.get(kId);
      const prevElim = prev && ['eliminado', 'inactivo', 'baja', 'desactivado'].includes(String(prev.Estado || prev.estado || '').trim().toLowerCase());
      if (!prev || (prevElim && !isElim)) cMap.set(kId, c);
    }
    const rawCod = String(c.CodCont || c.cod_cont || c.inmueble || '').trim();
    if (rawCod) {
      rawCod.split(',').forEach((part: string) => {
        const ck = part.trim().toUpperCase();
        if (ck && (!cByCodeMap.has(ck) || !isElim)) cByCodeMap.set(ck, c);
      });
    }
  });

  const getDet = (p: any): any => {
    if (!p?.detalles) return {};
    if (typeof p.detalles === 'object') return p.detalles;
    try { return JSON.parse(p.detalles); } catch { return {}; }
  };

  const esTokenInternoRecibo = (val: any): boolean => {
    const s = String(val || '').trim();
    if (!s) return true;
    return /^(RECIB-HIST|RECIB-DEUDA|DUMMY|CONDO-|MULTA-|CM-|RECH-|SER-|TP-)/i.test(s) || /RECIB-HIST/i.test(s);
  };

  const limpiarRef = (p: any, det?: any): string => {
    const d = det || getDet(p);
    let rawRef = String(p?.referencia || '').trim();
    if (/^RECH-/i.test(rawRef)) {
      const orig = String(d?.referencia_original || d?.referencia || d?.formasPago?.[0]?.referencia || d?.recibo_caja?.[0]?.referencia || '').trim();
      rawRef = (orig && !/^RECH-/i.test(orig)) ? orig : rawRef.replace(/^RECH-([^-]+)-[a-f0-9]+$/i, '$1');
    }
    if (!rawRef) {
      rawRef = String(d?.referencia || d?.formasPago?.[0]?.referencia || d?.recibo_caja?.[0]?.referencia || '').trim();
    }
    if (/\(\+/.test(rawRef)) {
      rawRef = rawRef.replace(/\s*\(\+[^)]*\)/g, '').trim();
    }
    return rawRef.replace(/^(\d{4,20})-[0-9a-zA-Z]{3,6}$/, '$1').trim();
  };

  const getNumeroRecibo = (p: any, det?: any): string => {
    const d = det || getDet(p);
    const rc0 = Array.isArray(d?.recibo_caja) ? d.recibo_caja[0] : d?.recibo_caja;
    const candidatos = [
      rc0?.reciboNo,
      d?.recibo_no,
      d?.numero_recibo,
      d?.nro_recibo,
      p?.numero_recibo,
      d?.factura_digital?.numero_documento,
      p?.factura_ref,
      rc0?.controlWeb,
      ...(Array.isArray(d?.recibos) ? d.recibos : []),
      d?.recibo_digital?.numero,
    ];
    for (const c of candidatos) {
      const s = String(c || '').trim();
      if (s && !esTokenInternoRecibo(s)) return s;
    }
    const refLimpia = limpiarRef(p, d);
    if (refLimpia && !esTokenInternoRecibo(refLimpia)) return refLimpia;
    return 'N/A';
  };

  const getAprobacion = (p: any, det?: any): string => {
    const d = det || getDet(p);
    const rc0 = Array.isArray(d?.recibo_caja) ? d.recibo_caja[0] : d?.recibo_caja;
    return String(limpiarRef(p, d) || d?.aprobacion || rc0?.referencia || 'N/A').trim() || 'N/A';
  };

  const getLote = (p: any, det?: any): string => {
    const d = det || getDet(p);
    return String(d?.lote || '0390').trim() || '0390';
  };

  const getCodigoPagoCuadre = (p: any, d: any): string => {
    const cand = [
      d?.condominio?.lineas?.[0]?.inmueble,
      d?.codigo_inmueble,
      d?.cod_inmueble,
      d?.inmueble,
      p?.cod_inmueble,
      p?.inmueble,
    ];
    for (const raw of cand) {
      const first = String(raw || '').split(',')[0].trim().toUpperCase();
      if (first) return first;
    }
    if (Array.isArray(d?.recibos)) {
      for (const r of d.recibos) {
        const m = String(r || '').match(/^(?:RECIB-HIST|CM|MULTA)-([A-Za-z0-9]+?)(?:-M\d+|-\d{2}-\d{4}|-\d{4}-\d{2})?$/i);
        if (m && m[1]) return m[1].toUpperCase();
      }
    }
    return '';
  };

  const getNombreContribuyente = (p: any, c: any) => {
    const d = getDet(p);
    const rc0 = Array.isArray(d?.recibo_caja) ? d.recibo_caja[0] : d?.recibo_caja;
    const codEsp = getCodigoPagoCuadre(p, d);
    const cEsp = codEsp ? cByCodeMap.get(codEsp) : null;
    return (
      cEsp?.Contribuyente ||
      cEsp?.contribuyente ||
      p?.contribuyente ||
      d?.contribuyente ||
      d?.contribuyente_nombre ||
      rc0?.razonSocial ||
      d?.factura_digital?.razon_social ||
      c?.Contribuyente ||
      c?.contribuyente ||
      d?.condominio?.nombre ||
      p?.identidad ||
      'N/A'
    );
  };

  const drawSubTable = (title: string, dataItems: any[], columns: string[], rowMapper: (p: any, cInfo: any) => any[], footerTotal: number, footerLabel: string) => {
    if (dataItems.length === 0) return;
    
    if (startY > pageHeight - 100) {
      doc.addPage();
      startY = 40;
    }

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.text(title, pageWidth / 2, startY, { align: 'center' });
    
    const body = dataItems.map(p => {
      const d = getDet(p);
      const codEsp = getCodigoPagoCuadre(p, d);
      const idClean = String(p.identidad || '').toUpperCase().replace(/[-.\s]/g, '');
      const cInfo = (codEsp ? cByCodeMap.get(codEsp) : null) || cMap.get(idClean) || {};
      return rowMapper(p, cInfo);
    });

    autoTable(doc, {
      startY: startY + 10,
      head: [columns],
      body: body,
      theme: 'plain',
      styles: { fontSize: 7, cellPadding: 2, textColor: [0, 0, 0] },
      headStyles: { fontStyle: 'bold', lineWidth: { top: 0.5, bottom: 0.5 }, lineColor: [0, 0, 0] },
      columnStyles: { [columns.length - 1]: { halign: 'right' } }
    });

    let currentY = ((doc as any).lastAutoTable?.finalY || startY + 50) + 10;
    
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.text(footerLabel, pageWidth - 100, currentY, { align: 'right' });
    doc.text((footerTotal || 0).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), pageWidth - 40, currentY, { align: 'right' }); 
    
    currentY += 5;
    doc.setLineWidth(1);
    doc.line(40, currentY, pageWidth - 40, currentY);

    startY = currentY + 30;
  };

  drawSubTable(
    "TRANSACCIONES CON TARJETA DE DEBITO", 
    debitos, 
    ["FECHA/HORA", "TIPO", "CONTRIBUYENTE", "RECIBO", "BANCO", "APROBACION", "LOTE", "MONTO"],
    (p, c) => {
      const det = getDet(p);
      return [
        safeDT(p.created_at),
        String(p.tipo || 'REC').substring(0,3).toUpperCase(),
        String(getNombreContribuyente(p, c)).substring(0,35),
        getNumeroRecibo(p, det), 
        p.banco || p.banco_origen || 'N/A',
        getAprobacion(p, det),
        getLote(p, det),
        (parseFloat(p.monto) || 0).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      ];
    },
    totalDebito,
    "Total Debito:"
  );

  drawSubTable(
    "TRANSACCIONES CON TARJETA DE CREDITO (TMD / TVD)", 
    creditos, 
    ["FECHA/HORA", "TIPO", "CONTRIBUYENTE", "RECIBO", "BANCO", "APROBACION", "LOTE", "MONTO"],
    (p, c) => {
      const det = getDet(p);
      return [
        safeDT(p.created_at),
        String(p.tipo || 'TMD').substring(0,3).toUpperCase(),
        String(getNombreContribuyente(p, c)).substring(0,35),
        getNumeroRecibo(p, det), 
        p.banco || p.banco_origen || 'N/A',
        getAprobacion(p, det),
        getLote(p, det),
        (parseFloat(p.monto) || 0).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      ];
    },
    totalCredito,
    "Total Credito:"
  );

  const mapperTransf = (p: any, c: any) => {
    const bClass = clasificarBancoDestino(p);
    const det = getDet(p);
    const bDestRaw = det.banco_destino || det.banco_receptor || p.banco_destino || 'N/A';
    const bDestLabel = bClass === 'Banesco' ? 'BANESCO' : bClass === 'Bancamiga' ? 'BANCAMIGA' : String(bDestRaw).substring(0, 15);
    const rc0 = Array.isArray(det.recibo_caja) ? det.recibo_caja[0] : det.recibo_caja;
    const rawEmis = det.fecha_emision_override || det.factura_digital?.fecha_emision || rc0?.fechaEmision || det.fecha_transaccion || det.fecha_banco || p.created_at;
    const fEmision = rawEmis
      ? (/^\d{4}-\d{2}-\d{2}$/.test(String(rawEmis).trim()) ? `${String(rawEmis).trim()}T12:00:00-04:00` : String(rawEmis))
      : p.created_at;
    const fechaLibroLabel = safeD(rawEmis || p.created_at);
    return [
      safeDT(fEmision || p.created_at),
      safeD(det.fecha_banco || det.fecha_transaccion || p.fecha_pago || p.created_at),
      String(p.tipo || 'TRF').substring(0,3).toUpperCase(),
      fechaLibroLabel,
      getNumeroRecibo(p, det),
      String(p.banco_origen || p.banco || 'N/A').substring(0,15),
      limpiarRef(p, det) || 'N/A',
      bDestLabel,
      limpiarRef(p, det) || 'N/A',
      obtenerMontoTransf(p).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    ];
  };

  const colsTransf = ["FECHA/HORA", "FECHA BCO", "TIPO", "FECHA LIBRO", "DOCUMENTO", "BANCO ORIGEN", "REFERENCIA", "BANCO DESTINO", "REF. DESTINO", "MONTO"];

  // Transferencias Banesco
  if (transfBanesco.length > 0) {
    drawSubTable(
      "TRANSFERENCIAS BANESCO",
      transfBanesco,
      colsTransf,
      mapperTransf,
      totalTransfBanesco,
      "Subtotal Banesco:"
    );
  }

  // Transferencias Bancamiga
  if (transfBancamiga.length > 0) {
    drawSubTable(
      "TRANSFERENCIAS BANCAMIGA",
      transfBancamiga,
      colsTransf,
      mapperTransf,
      totalTransfBancamiga,
      "Subtotal Bancamiga:"
    );
  }

  // Otras Transferencias si existen
  if (transfOtros.length > 0) {
    drawSubTable(
      "OTRAS TRANSFERENCIAS",
      transfOtros,
      colsTransf,
      mapperTransf,
      totalTransfOtros,
      "Subtotal Otras Transferencias:"
    );
  }

  // Tarjeta / Fila de Sumatoria Total de Transferencias en PDF
  if (transferencias.length > 0) {
    if (startY > pageHeight - 60) {
      doc.addPage();
      startY = 40;
    }
    doc.setFillColor(245, 247, 250);
    doc.rect(40, startY, pageWidth - 80, 24, 'F');
    doc.setDrawColor(200, 205, 215);
    doc.rect(40, startY, pageWidth - 80, 24, 'S');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.setTextColor(30, 41, 59);
    doc.text(`TOTAL SUMATORIA DE TRANSFERENCIAS (${transferencias.length} registros)`, 50, startY + 15);
    doc.setFontSize(8);
    const sumText = `Banesco: ${formatBs(totalTransfBanesco)}   |   Bancamiga: ${formatBs(totalTransfBancamiga)}   |   TOTAL: ${formatBs(totalTransf)}`;
    doc.text(sumText, pageWidth - 50, startY + 15, { align: 'right' });
    startY += 36;
  }

  drawSubTable(
    "DEPÓSITOS BANCARIOS", 
    depositos, 
    ["FECHA/HORA", "FECHA BCO", "TIPO", "CONTRIBUYENTE", "BANCO ORIGEN", "REFERENCIA", "BANCO DESTINO", "MONTO"],
    (p, c) => [
      safeDT(p.created_at),
      safeD(p.fecha_pago || p.created_at),
      'DEP',
      String(getNombreContribuyente(p, c)).substring(0,35),
      String(p.banco_origen || 'N/A').substring(0,15),
      limpiarRef(p) || 'N/A',
      String(p.banco_destino || 'N/A').substring(0,15),
      (parseFloat(p.monto) || 0).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    ],
    totalDeposito,
    "Total Depósitos:"
  );

  drawSubTable(
    "SALDO A FAVOR APLICADO", 
    saldosAFavor, 
    ["FECHA/HORA", "TIPO", "CAJERO", "CONTRIBUYENTE", "APLICADO A NUMERO", "MONTO"],
    (p, c) => [
      safeDT(p.created_at),
      String(p.tipo || 'SAL').substring(0,3).toUpperCase(),
      cajeroNombre,
      String(getNombreContribuyente(p, c)).substring(0,35),
      getNumeroRecibo(p),
      (parseFloat(p.monto) || 0).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    ],
    totalSaldo,
    "Total Saldo a Favor:"
  );

  if (retenciones.length > 0) {
    drawSubTable(
      "RETENCIONES DE IVA (COMPROBANTES - INFORMATIVO)", 
      retenciones, 
      ["FECHA/HORA", "TIPO", "CAJERO", "CONTRIBUYENTE", "COMPROBANTE", "MONTO"],
      (p, c) => [
        safeDT(p.created_at),
        String(p.tipo || 'RET').substring(0,3).toUpperCase(),
        cajeroNombre,
        String(getNombreContribuyente(p, c)).substring(0,35),
        p.referencia || 'N/A',
        (parseFloat(p.monto) || 0).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      ],
      totalRetenciones,
      "Total Retenciones (No suma a caja):"
    );
  }

  const pageCount = (doc as any).internal.getNumberOfPages();
  const emisionStr = new Date().toLocaleString('es-VE', {hour12: true, day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit', second:'2-digit'});
  
  for (let i = 1; i <= pageCount; i++) {
    doc.setPage(i);
    doc.setLineWidth(0.5);
    doc.line(40, pageHeight - 40, pageWidth - 40, pageHeight - 40);
    
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.text(`Sistema de Gestion - ${new Date().getFullYear()}`, 40, pageHeight - 25);
    doc.text(`Emitido: ${emisionStr}`, 40, pageHeight - 15);

    doc.text(`Pagina ${i} de ${pageCount}`, pageWidth - 40, pageHeight - 25, { align: 'right' });
    doc.text(`Usuario: ${cajeroNombre}`, pageWidth - 40, pageHeight - 15, { align: 'right' });
  }

  descargarPdfBlob(doc, `Cuadre_Caja_${new Date().getTime()}.pdf`);
};
