import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { logos } from '@/lib/logosBase64';
import { clasificarBancoDestino } from '@/lib/cuentasBancarias';

// Helper para descarga confiable de PDF en todos los navegadores y Android WebView (APK)
export function descargarPdfBlob(doc: jsPDF, filename: string) {
  const safeName = filename.endsWith('.pdf') ? filename : `${filename}.pdf`;
  try {
    const w = typeof window !== 'undefined' ? (window as any) : null;
    if (w?.AndroidBridge && typeof w.AndroidBridge.saveBase64File === 'function') {
      const dataUri = doc.output('datauristring');
      w.AndroidBridge.saveBase64File(dataUri, safeName, 'application/pdf');
      return;
    }
  } catch (eBridge) {
    console.warn('Fallback descarga estándar tras puente Android:', eBridge);
  }
  try {
    const blob = doc.output('blob');
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = safeName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  } catch (err) {
    try {
      doc.save(safeName);
    } catch (e2) {
      console.error('Error al descargar PDF:', e2);
      window.open(doc.output('bloburl'), '_blank');
    }
  }
}

// Helper de formato de moneda
const formatBs = (num: number) => {
  return 'Bs. ' + (num || 0).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

const safeDT = (raw: any) => {
  if (!raw) return 'N/A';
  const dt = new Date(raw);
  if (isNaN(dt.getTime())) return String(raw);
  return dt.toLocaleString('es-VE', { hour12: false, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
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

export const generarCorteCajaPDF = (
  pagosFiltradosRaw: any[], 
  contribuyentes: any[] = [], 
  fechaInicio: string = '',
  fechaFin: string = '',
  tasaEuro: number = 0,
  cajeroNombre: string = 'Todos'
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
    if (det?.es_subfactura_dividida === true) return false;
    const caj = String(det?.cajero || det?.analista || '').trim();
    if (/^(dz-)?dzara$|^c-dzara$/i.test(caj)) return false;
    if (det?.monto_reporte != null && Number(det.monto_reporte) <= 0 && (Number(p?.monto) || 0) <= 0) return false;
    return true;
  });
  if (!pagosFiltrados || pagosFiltrados.length === 0) {
    alert("No hay pagos conciliados en el rango de fechas o cajero seleccionado.");
    return;
  }

  const doc = new jsPDF('p', 'pt', 'letter');
  const pageWidth = doc.internal.pageSize.width;
  const pageHeight = doc.internal.pageSize.height;
  
  // ==============================
  // HEADER
  // ==============================
  try {
    const logoIzq = (logos as any)?.instituto || logos?.alcaldia;
    if (logoIzq) {
      doc.addImage(logoIzq, 'PNG', 40, 18, 115, 39);
    }
    if (logos && logos.iamec) {
      doc.addImage(logos.iamec, 'PNG', pageWidth - 150, 20, 110, 34);
    }
  } catch (e) {
    console.warn("Logo no pudo cargarse en el PDF:", e);
  }
  
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.text("CORTE DE CAJA", pageWidth / 2, 40, { align: 'center' });
  
  doc.setFontSize(10);
  doc.setFont('helvetica', 'normal');
  doc.text("Reporte Detallado de Transacciones", pageWidth / 2, 55, { align: 'center' });

  // Divider 1
  doc.setLineWidth(1.5);
  doc.line(40, 70, pageWidth - 40, 70);

  // ==============================
  // METADATA
  // ==============================
  const dFromStr = fechaInicio ? String(fechaInicio).split('T')[0] : '';
  const dToStr = fechaFin ? String(fechaFin).split('T')[0] : '';
  const startDate = dFromStr ? new Date(dFromStr + 'T00:00:00').toLocaleString('es-VE', {hour12: true, day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit'}) : new Date().toLocaleString('es-VE');
  const endDate = dToStr ? new Date(dToStr + 'T23:59:59').toLocaleString('es-VE', {hour12: true, day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit'}) : new Date().toLocaleString('es-VE');
  
  doc.setFontSize(9);
  doc.text(`Periodo: Desde ${startDate}`, 40, 85);
  doc.text(`Hasta ${endDate}`, pageWidth - 40, 85, { align: 'right' });
  doc.text(`Registros: ${pagosFiltrados.length}`, 40, 100);
  doc.text(`Cajero: ${cajeroNombre}`, pageWidth - 40, 100, { align: 'right' });

  // Divider 2
  doc.setLineWidth(0.5);
  doc.line(40, 105, pageWidth - 40, 105);

  // ==============================
  // RESUMEN DE OPERACIONES
  // ==============================
  const isSaldoPago = (p: any) => {
    const t = String(p.tipo || '').toUpperCase().trim();
    let det: any = {};
    try { det = (typeof p.detalles === 'string' ? JSON.parse(p.detalles) : p.detalles) || {}; } catch(e) {}
    if (t && !t.includes('SALDO') && !t.includes('NOTA DE CREDITO') && !t.includes('NOTA DE CRÉDITO')) {
      return false;
    }
    const paList = Array.isArray(det.pagos_agregados) ? det.pagos_agregados : [];
    if (paList.some((x: any) => x?.metodo && !String(x.metodo).toUpperCase().includes('SALDO'))) {
      return false;
    }
    const detTipo = String(det.tipo || '').toUpperCase();
    return t.includes('SALDO') || t.includes('NOTA DE CREDITO') || t.includes('NOTA DE CRÉDITO') ||
           detTipo.includes('SALDO') || detTipo.includes('NOTA DE CREDITO') || detTipo.includes('NOTA DE CRÉDITO') ||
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

  const totalDebito = debitos.reduce((acc: number, p: any) => acc + parseFloat(p.monto || '0'), 0);
  const totalCredito = creditos.reduce((acc: number, p: any) => acc + parseFloat(p.monto || '0'), 0);
  const totalTransf = transferencias.reduce((acc: number, p: any) => acc + obtenerMontoTransf(p), 0);
  const totalTransfBanesco = transfBanesco.reduce((acc: number, p: any) => acc + obtenerMontoTransf(p), 0);
  const totalTransfBancamiga = transfBancamiga.reduce((acc: number, p: any) => acc + obtenerMontoTransf(p), 0);
  const totalTransfOtros = transfOtros.reduce((acc: number, p: any) => acc + obtenerMontoTransf(p), 0);
  const totalSaldo = saldosAFavor.reduce((acc: number, p: any) => acc + parseFloat(p.monto || '0'), 0);
  const totalRetenciones = retenciones.reduce((acc: number, p: any) => acc + parseFloat(p.monto || '0'), 0);
  const totalGeneral = totalDebito + totalCredito + totalTransf;

  const totalPorPunto = debitos.length + creditos.length;
  const totalPorTransf = transferencias.length;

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
  doc.text(`TRANSFERENCIAS REGISTRADAS POR EL CAJERO (${transferencias.length} reg.)`, 40, curResY);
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

  // Divider for total
  doc.setLineWidth(1);
  doc.line(40, curResY, pageWidth - 40, curResY);
  curResY += 12;
  
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.text("TOTAL GENERAL", 40, curResY);
  doc.text(formatBs(totalGeneral), pageWidth - 40, curResY, { align: 'right' });
  curResY += 8;

  doc.setLineWidth(1.5);
  doc.line(40, curResY, pageWidth - 40, curResY);
  curResY += 20;

  // ==============================
  // DETALLE DE TRANSACCIONES
  // ==============================
  doc.setFontSize(12);
  doc.text("DETALLE DE TRANSACCIONES", pageWidth / 2, curResY, { align: 'center' });

  let startY = curResY + 20;

  // Helper function to draw sub-tables
  const drawSubTable = (title: string, dataItems: any[], columns: string[], rowMapper: (p: any, cInfo: any) => any[], footerTotal: number, footerLabel: string) => {
    if (!dataItems || dataItems.length === 0) return;
    
    // Check if we need a new page for the title
    if (startY > pageHeight - 100) {
      doc.addPage();
      startY = 40;
    }

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.text(title, pageWidth / 2, startY, { align: 'center' });
    
    const body = dataItems.map(p => {
      const cInfo = (contribuyentes || []).find(c => c.Identidad === p.identidad || c.identidad === p.identidad) || {};
      return rowMapper(p, cInfo);
    });

    autoTable(doc, {
      startY: startY + 10,
      head: [columns],
      body: body,
      theme: 'plain',
      styles: { fontSize: 7, cellPadding: 2, textColor: [0, 0, 0] },
      headStyles: { fontStyle: 'bold', lineWidth: { top: 0.5, bottom: 0.5 }, lineColor: [0, 0, 0] },
      columnStyles: { [columns.length - 1]: { halign: 'right' } }, // El monto siempre a la derecha
    });

    let currentY = ((doc as any).lastAutoTable?.finalY || (startY + 50)) + 10;
    
    // Draw footer total
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.text(footerLabel, pageWidth - 100, currentY, { align: 'right' });
    doc.text(formatBs(footerTotal).replace('Bs. ', ''), pageWidth - 40, currentY, { align: 'right' });
    
    currentY += 5;
    doc.setLineWidth(1);
    doc.line(40, currentY, pageWidth - 40, currentY);

    startY = currentY + 30;
  };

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
  const getNombre = (p: any, c: any, det?: any): string => {
    const d = det || getDet(p);
    const rc0 = Array.isArray(d?.recibo_caja) ? d.recibo_caja[0] : d?.recibo_caja;
    return String(
      c?.Contribuyente ||
      c?.contribuyente ||
      p?.contribuyente ||
      d?.contribuyente ||
      d?.contribuyente_nombre ||
      rc0?.razonSocial ||
      d?.factura_digital?.razon_social ||
      d?.condominio?.nombre ||
      p?.identidad ||
      'N/A'
    );
  };

  // 1. Débito
  drawSubTable(
    "TRANSACCIONES CON TARJETA DE DEBITO", 
    debitos, 
    ["FECHA/HORA", "TIPO", "CONTRIBUYENTE", "RECIBO", "BANCO", "APROBACION", "LOTE", "MONTO"],
    (p, c) => {
      const det = getDet(p);
      return [
        safeDT(p.created_at),
        String(p.tipo || 'DEB').substring(0,3).toUpperCase(),
        getNombre(p, c, det).substring(0,35),
        getNumeroRecibo(p, det),
        String(p.banco_origen || p.banco || 'N/A'),
        getAprobacion(p, det),
        getLote(p, det),
        (parseFloat(p.monto || '0') || 0).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      ];
    },
    totalDebito,
    "Total Debito:"
  );

  // 2. Crédito (TMD / TVD)
  drawSubTable(
    "TRANSACCIONES CON TARJETA DE CREDITO (TMD / TVD)", 
    creditos, 
    ["FECHA/HORA", "TIPO", "CONTRIBUYENTE", "RECIBO", "BANCO", "APROBACION", "LOTE", "MONTO"],
    (p, c) => {
      const det = getDet(p);
      return [
        safeDT(p.created_at),
        String(p.tipo || 'TMD').substring(0,3).toUpperCase(),
        getNombre(p, c, det).substring(0,35),
        getNumeroRecibo(p, det),
        String(p.banco_origen || p.banco || 'N/A'),
        getAprobacion(p, det),
        getLote(p, det),
        (parseFloat(p.monto || '0') || 0).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      ];
    },
    totalCredito,
    "Total Credito:"
  );

  // 3. Transferencias Banesco, Bancamiga y Otras
  const mapperTransfPdf = (p: any, c: any) => {
    let det: any = {};
    try { det = (typeof p.detalles === 'string' ? JSON.parse(p.detalles) : p.detalles) || {}; } catch(e) {}
    const bancoOrigen = String(p.banco || det.banco_origen || det.banco_emisor || 'N/A').substring(0,22);
    const bClass = clasificarBancoDestino(p);
    const bancoDestino = bClass === 'Banesco' ? 'BANESCO' : bClass === 'Bancamiga' ? 'BANCAMIGA' : String(det.banco_destino || det.banco_receptor || 'N/A').substring(0,22);
    const montoNum = obtenerMontoTransf(p);
    const tasaPagoEuro = det.tasa_euro || det.tasa_bcv_conciliacion || tasaEuro || 0;
    const montoEur = tasaPagoEuro > 0 ? (montoNum / tasaPagoEuro).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : 'N/A';
    const fEfectiva = det.fecha_emision_override
      ? `${String(det.fecha_emision_override).slice(0, 10)}T12:00:00-04:00`
      : (det.factura_digital?.fecha_emision || (det.fecha_transaccion ? `${String(det.fecha_transaccion).slice(0, 10)}T12:00:00-04:00` : p.created_at));
    return [
      safeDT(fEfectiva || p.created_at),
      bancoOrigen,
      bancoDestino,
      String(limpiarRef(p, det) || 'N/A'),
      montoNum.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
      montoEur
    ];
  };

  const colsTransfPdf = ["FECHA/HORA", "BANCO ORIGEN", "BANCO DESTINO", "REFERENCIA", "MONTO Bs.", "MONTO EUR"];

  if (transfBanesco.length > 0) {
    drawSubTable(
      "TRANSFERENCIAS BANESCO",
      transfBanesco,
      colsTransfPdf,
      mapperTransfPdf,
      totalTransfBanesco,
      "Subtotal Banesco:"
    );
  }

  if (transfBancamiga.length > 0) {
    drawSubTable(
      "TRANSFERENCIAS BANCAMIGA",
      transfBancamiga,
      colsTransfPdf,
      mapperTransfPdf,
      totalTransfBancamiga,
      "Subtotal Bancamiga:"
    );
  }

  if (transfOtros.length > 0) {
    drawSubTable(
      "OTRAS TRANSFERENCIAS",
      transfOtros,
      colsTransfPdf,
      mapperTransfPdf,
      totalTransfOtros,
      "Subtotal Otras:"
    );
  }

  if (transferencias.length > 0) {
    if (startY > pageHeight - 85) {
      doc.addPage();
      startY = 40;
    }
    doc.setFillColor(245, 247, 250);
    doc.rect(40, startY, pageWidth - 80, 36, 'F');
    doc.setDrawColor(200, 205, 215);
    doc.rect(40, startY, pageWidth - 80, 36, 'S');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.setTextColor(30, 41, 59);
    doc.text(`TOTAL SUMATORIA DE TRANSFERENCIAS (${transferencias.length} registros)`, 50, startY + 13);
    doc.text(`TOTAL GENERAL: ${formatBs(totalTransf)}`, pageWidth - 50, startY + 13, { align: 'right' });
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(51, 65, 85);
    const sumText = `Banesco: ${formatBs(totalTransfBanesco)}   |   Bancamiga: ${formatBs(totalTransfBancamiga)}${transfOtros.length > 0 ? `   |   Otros: ${formatBs(totalTransfOtros)}` : ''}`;
    doc.text(sumText, 50, startY + 27);
    doc.setTextColor(0, 0, 0);
    startY += 46;
  }

  // 3. Saldo a Favor
  drawSubTable(
    "SALDO A FAVOR APLICADO", 
    saldosAFavor, 
    ["FECHA/HORA", "TIPO", "CAJERO", "CONTRIBUYENTE", "APLICADO A NUMERO", "MONTO"],
    (p, c) => [
      safeDT(p.created_at),
      String(p.tipo || 'SAL').substring(0,3).toUpperCase(),
      cajeroNombre,
      String(c.Contribuyente || c.contribuyente || p.contribuyente || p.identidad || 'N/A'),
      String(p.factura_ref || p.referencia || 'N/A'),
      (parseFloat(p.monto || '0') || 0).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    ],
    totalSaldo,
    "Total Saldo a Favor:"
  );

  // ==============================
  // FOOTER APLICADO A TODAS LAS PÁGINAS
  // ==============================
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
    doc.text(`Cajero: ${cajeroNombre}`, pageWidth - 40, pageHeight - 15, { align: 'right' });
  }

  descargarPdfBlob(doc, `Corte_Caja_${new Date().getTime()}.pdf`);
};

// ============================================
// INGRESO BANCARIO (SIN ALTERAR, SOLO ACTUALIZAR EXPORTS)
// ============================================

export const generarIngresoBancarioPDF = (
  pagosFiltrados: any[], 
  contribuyentes: any[], 
  tipo: 'Diario' | 'Semanal' | 'Mensual',
  fechaInicio: string,
  fechaFin: string
) => {
  if (pagosFiltrados.length === 0) {
    alert("No hay pagos en el rango de fechas seleccionado.");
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
    if (logos.iamec) {
      doc.addImage(logos.iamec, 'PNG', pageWidth - 150, 20, 110, 34);
    }
  } catch (e) {
    console.warn("Logo no pudo cargarse en IngresoBancario:", e);
  }
  
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.text("INGRESOS", pageWidth / 2, 40, { align: 'center' });
  
  doc.setFontSize(10);
  doc.setFont('helvetica', 'normal');
  doc.text("Banco: TODOS", pageWidth / 2, 55, { align: 'center' }); // O el banco filtrado

  doc.setLineWidth(1.5);
  doc.line(40, 70, pageWidth - 40, 70);

  const dFromStr = fechaInicio ? String(fechaInicio).split('T')[0] : '';
  const dToStr = fechaFin ? String(fechaFin).split('T')[0] : '';
  const startDate = dFromStr ? new Date(dFromStr + 'T00:00:00').toLocaleString('es-VE', {hour12: true, day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit'}) : new Date().toLocaleString('es-VE');
  const endDate = dToStr ? new Date(dToStr + 'T23:59:59').toLocaleString('es-VE', {hour12: true, day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit'}) : new Date().toLocaleString('es-VE');
  
  doc.setFontSize(9);
  doc.text(`Periodo: Desde ${startDate}`, 40, 85);
  doc.text(`Hasta ${endDate}`, pageWidth - 40, 85, { align: 'right' });
  doc.text(`Registros: ${pagosFiltrados.length}`, 40, 100);
  doc.text(`Banco: TODOS`, pageWidth - 40, 100, { align: 'right' });

  doc.setLineWidth(0.5);
  doc.line(40, 105, pageWidth - 40, 105);

  const isDebitoPago = (p: any) => {
    const t = String(p.tipo || '').toUpperCase().trim();
    return (t.includes('DEBITO') || t.includes('DÉBITO') || t === 'REC' || t === 'PUNTO DE VENTA') && !t.includes('CREDITO') && !t.includes('CRÉDITO') && !t.includes('TMD') && !t.includes('TVD');
  };

  const isCreditoPago = (p: any) => {
    const t = String(p.tipo || '').toUpperCase().trim();
    return t.includes('CREDITO') || t.includes('CRÉDITO') || t.includes('TMD') || t.includes('TVD');
  };

  const isRetencionPago = (p: any) => {
    const t = String(p.tipo || '').toUpperCase().trim();
    return t.includes('RETENCION') || t.includes('RETENCIÓN');
  };

  const isTransfPago = (p: any) => {
    return !isDebitoPago(p) && !isCreditoPago(p) && !isRetencionPago(p);
  };

  const debitos = pagosFiltrados.filter(p => isDebitoPago(p));
  const creditos = pagosFiltrados.filter(p => isCreditoPago(p));
  const transferencias = pagosFiltrados.filter(p => isTransfPago(p));
  const retenciones = pagosFiltrados.filter(p => isRetencionPago(p));

  const totalDebito = debitos.reduce((acc: number, p: any) => acc + parseFloat(p.monto || '0'), 0);
  const totalCredito = creditos.reduce((acc: number, p: any) => acc + parseFloat(p.monto || '0'), 0);
  const totalTransf = transferencias.reduce((acc: number, p: any) => acc + parseFloat(p.monto || '0'), 0);
  const totalRetenciones = retenciones.reduce((acc: number, p: any) => acc + parseFloat(p.monto || '0'), 0);
  const totalGeneral = totalDebito + totalCredito + totalTransf;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.text("RESUMEN DE INGRESOS", pageWidth / 2, 130, { align: 'center' });

  let curResY = 150;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.text("Tarjeta de Débito (POS)", 40, curResY);
  doc.text(formatBs(totalDebito), pageWidth - 40, curResY, { align: 'right' });
  curResY += 15;

  doc.text("Tarjeta de Crédito (POS - TMD / TVD)", 40, curResY);
  doc.text(formatBs(totalCredito), pageWidth - 40, curResY, { align: 'right' });
  curResY += 15;

  doc.text("Transferencias Bancarias", 40, curResY);
  doc.text(formatBs(totalTransf), pageWidth - 40, curResY, { align: 'right' });
  curResY += 15;

  if (totalRetenciones > 0 || retenciones.length > 0) {
    doc.text("Retenciones de IVA (Informativo - No suma)", 40, curResY);
    doc.text(formatBs(totalRetenciones), pageWidth - 40, curResY, { align: 'right' });
    curResY += 15;
  }

  doc.setLineWidth(1);
  doc.line(40, curResY, pageWidth - 40, curResY);
  curResY += 12;
  
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.text("TOTAL INGRESOS", 40, curResY);
  doc.text(formatBs(totalGeneral), pageWidth - 40, curResY, { align: 'right' });
  curResY += 8;

  doc.setLineWidth(1.5);
  doc.line(40, curResY, pageWidth - 40, curResY);
  curResY += 20;

  doc.setFontSize(12);
  doc.text("DETALLE DE INGRESOS", pageWidth / 2, curResY, { align: 'center' });

  let startY = curResY + 20;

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
      const cInfo = contribuyentes.find(c => c.Identidad === p.identidad) || {};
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
    doc.text(parseFloat(footerTotal.toString()).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), pageWidth - 40, currentY, { align: 'right' });
    
    currentY += 5;
    doc.setLineWidth(1);
    doc.line(40, currentY, pageWidth - 40, currentY);

    startY = currentY + 30;
  };

  const getDetCorte = (p: any): any => {
    if (!p?.detalles) return {};
    if (typeof p.detalles === 'object') return p.detalles;
    try { return JSON.parse(p.detalles); } catch { return {}; }
  };
  const esTokenInternoReciboCorte = (val: any): boolean => {
    const s = String(val || '').trim();
    if (!s) return true;
    return /^(RECIB-HIST|RECIB-DEUDA|DUMMY|CONDO-|MULTA-|CM-|RECH-|SER-|TP-)/i.test(s) || /RECIB-HIST/i.test(s);
  };
  const limpiarRefCorte = (p: any, det?: any): string => {
    const d = det || getDetCorte(p);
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
  const getNumeroReciboCorte = (p: any, det?: any): string => {
    const d = det || getDetCorte(p);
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
      if (s && !esTokenInternoReciboCorte(s)) return s;
    }
    const refLimpia = limpiarRefCorte(p, d);
    if (refLimpia && !esTokenInternoReciboCorte(refLimpia)) return refLimpia;
    return 'N/A';
  };
  const getAprobacionCorte = (p: any, det?: any): string => {
    const d = det || getDetCorte(p);
    const rc0 = Array.isArray(d?.recibo_caja) ? d.recibo_caja[0] : d?.recibo_caja;
    return String(limpiarRefCorte(p, d) || d?.aprobacion || rc0?.referencia || 'N/A').trim() || 'N/A';
  };
  const getLoteCorte = (p: any, det?: any): string => {
    const d = det || getDetCorte(p);
    return String(d?.lote || '0390').trim() || '0390';
  };
  const getNombreCorte = (p: any, c: any, det?: any): string => {
    const d = det || getDetCorte(p);
    const rc0 = Array.isArray(d?.recibo_caja) ? d.recibo_caja[0] : d?.recibo_caja;
    return String(
      c?.Contribuyente ||
      c?.contribuyente ||
      p?.contribuyente ||
      d?.contribuyente ||
      d?.contribuyente_nombre ||
      rc0?.razonSocial ||
      d?.factura_digital?.razon_social ||
      d?.condominio?.nombre ||
      p?.identidad ||
      'N/A'
    );
  };

  drawSubTable(
    "TRANSACCIONES CON TARJETA DE DEBITO", 
    debitos, 
    ["FECHA/HORA", "TIPO", "CONTRIBUYENTE", "RECIBO", "BANCO", "APROBACION", "LOTE", "MONTO"],
    (p, c) => {
      const det = getDetCorte(p);
      return [
        safeDT(p.created_at),
        String(p.tipo || 'DEB').substring(0,3).toUpperCase(),
        getNombreCorte(p, c, det).substring(0,40),
        getNumeroReciboCorte(p, det),
        p.banco_origen || p.banco || 'BANESCO - 0134',
        getAprobacionCorte(p, det),
        getLoteCorte(p, det),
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
      const det = getDetCorte(p);
      return [
        safeDT(p.created_at),
        String(p.tipo || 'TMD').substring(0,3).toUpperCase(),
        getNombreCorte(p, c, det).substring(0,40),
        getNumeroReciboCorte(p, det),
        p.banco_origen || p.banco || 'BANESCO - 0134',
        getAprobacionCorte(p, det),
        getLoteCorte(p, det),
        (parseFloat(p.monto) || 0).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      ];
    },
    totalCredito,
    "Total Credito:"
  );

  drawSubTable(
    "TRANSFERENCIAS", 
    transferencias, 
    ["FECHA/HORA", "TIPO", "CONTRIBUYENTE", "RECIBO", "BANCO ORIGEN", "REFERENCIA", "MONTO"],
    (p, c) => {
      const det = getDetCorte(p);
      return [
        safeDT(p.created_at),
        String(p.tipo || 'TRF').substring(0,3).toUpperCase(),
        getNombreCorte(p, c, det).substring(0,40),
        getNumeroReciboCorte(p, det),
        String(p.banco_origen || p.banco || 'N/A').substring(0,20),
        limpiarRefCorte(p, det) || 'N/A',
        (parseFloat(p.monto) || 0).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      ];
    },
    totalTransf,
    "Total Transferencias:"
  );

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
    doc.text(`Cajero: N/A`, pageWidth - 40, pageHeight - 15, { align: 'right' });
  }

  descargarPdfBlob(doc, `Ingreso_Bancario_${tipo}_${new Date().getTime()}.pdf`);
};


