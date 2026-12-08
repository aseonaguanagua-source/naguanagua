'use client';
import { useState, useMemo } from 'react';
import { Printer, ArrowLeft, ChevronDown, Wrench } from 'lucide-react';
import DevPagosCajaModal from './DevPagosCajaModal';

import { clasificarBancoDestino } from '@/lib/cuentasBancarias';

interface Props {
  pagos: any[];
  cajeros: string[];
  isAdmin: boolean;
  currentUser: string;
  onBack: () => void;
  onExportPDF?: () => void;
}

const fmtBs = (n: number) => (Number(n) || 0).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtDateTime = (d: string) => {
  if (!d) return '-';
  try {
    const dt = new Date(d);
    if (isNaN(dt.getTime())) return String(d);
    return dt.toLocaleDateString('es-VE') + ' - ' + dt.toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch { return String(d || '-'); }
};
const fmtDate = (d: string) => {
  if (!d) return '-';
  const s = String(d).trim();
  if (/^\d{4}-\d{2}-\d{2}(T00:00:00(\.000)?(Z|\+00:00)?)?$/i.test(s)) {
    const [y, m, day] = s.slice(0, 10).split('-');
    return `${day}/${m}/${y}`;
  }
  try {
    const dt = new Date(s);
    if (isNaN(dt.getTime())) return s;
    return dt.toLocaleDateString('es-VE', { timeZone: 'America/Caracas' });
  } catch { return s || '-'; }
};

function parseDet(p: any): any {
  if (!p.detalles) return {};
  if (typeof p.detalles === 'object') return p.detalles;
  try { return JSON.parse(p.detalles); } catch { return {}; }
}

function esTokenInternoRecibo(val: any): boolean {
  const s = String(val || '').trim();
  if (!s) return true;
  return /^(RECIB-HIST|RECIB-DEUDA|DUMMY|CONDO-|MULTA-|CM-|RECH-|SER-|TP-)/i.test(s) || /RECIB-HIST/i.test(s);
}

function limpiarReferenciaPago(p: any, det?: any): string {
  const d = det || parseDet(p);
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
}

function getNumeroRecibo(p: any, det?: any): string {
  const d = det || parseDet(p);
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
  const refLimpia = limpiarReferenciaPago(p, d);
  if (refLimpia && !esTokenInternoRecibo(refLimpia)) return refLimpia;
  return '-';
}

function getAprobacion(p: any, det?: any): string {
  const d = det || parseDet(p);
  const rc0 = Array.isArray(d?.recibo_caja) ? d.recibo_caja[0] : d?.recibo_caja;
  return String(limpiarReferenciaPago(p, d) || d?.aprobacion || rc0?.referencia || '-').trim() || '-';
}

function getLote(p: any, det?: any): string {
  const d = det || parseDet(p);
  return String(d?.lote || '0390').trim() || '0390';
}

function formatContribuyente(p: any, det?: any): string {
  const d = det || parseDet(p);
  const rc0 = Array.isArray(d?.recibo_caja) ? d.recibo_caja[0] : d?.recibo_caja;
  const id = String(p?.identidad || '').trim();
  const nom = String(
    p?.contribuyente ||
    d?.contribuyente ||
    d?.contribuyente_nombre ||
    rc0?.razonSocial ||
    d?.factura_digital?.razon_social ||
    d?.condominio?.nombre ||
    ''
  ).trim();
  if (id && nom && nom.toUpperCase() !== id.toUpperCase()) return `${id} - ${nom}`;
  return id || nom || '-';
}

function isSaldo(p: any) {
  const t = String(p.tipo || '').toUpperCase().trim();
  const det = parseDet(p);
  const detTipo = String(det.tipo || '').toUpperCase();
  return t.includes('SALDO') || t.includes('NOTA DE CREDITO') || t.includes('NOTA DE CRÉDITO') ||
         detTipo.includes('SALDO') || detTipo.includes('NOTA DE CREDITO') || detTipo.includes('NOTA DE CRÉDITO') ||
         Boolean(det.es_saldo_a_favor || det.es_nota_credito);
}

function isDebito(p: any) {
  if (isSaldo(p)) return false;
  const t = String(p.tipo || '').toUpperCase().trim();
  return t === 'DEBITO' || t === 'DÉBITO' || t === 'CREDITO' || t === 'CRÉDITO' || t === 'TMD' || t === 'TVD' || t === 'REC' || t === 'PUNTO DE VENTA';
}

export default function CorteCaja({ pagos, cajeros, isAdmin, currentUser, onBack, onExportPDF }: Props) {
  const today = new Date();
  const todayStr = today.toISOString().slice(0, 10);
  const [selectedCajas, setSelectedCajas] = useState<string[]>(isAdmin ? [] : [currentUser]);
  const [fechaInicio, setFechaInicio] = useState(todayStr + 'T00:00');
  const [fechaFin, setFechaFin] = useState(todayStr + 'T23:59');
  const [showReport, setShowReport] = useState(false);
  const [showDropdown, setShowDropdown] = useState(false);
  const [showDevModal, setShowDevModal] = useState(false);

  const toggleCaja = (caja: string) => {
    if (caja === '__todos__') { setSelectedCajas([]); return; }
    setSelectedCajas(prev => prev.includes(caja) ? prev.filter(c => c !== caja) : [...prev, caja]);
  };

  const pagoPorId = useMemo(() => {
    const m = new Map<string, any>();
    for (const p of (pagos || [])) {
      if (p?.id) m.set(String(p.id), p);
    }
    return m;
  }, [pagos]);

  const parseFechaCaracas = (raw: any): Date | null => {
    if (!raw) return null;
    const str = String(raw).trim();
    const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
    if (dmyMatch) {
      const ymd = `${dmyMatch[3]}-${dmyMatch[2].padStart(2, '0')}-${dmyMatch[1].padStart(2, '0')}`;
      const d = new Date(`${ymd}T12:00:00-04:00`);
      return isNaN(d.getTime()) ? null : d;
    }
    if (/^\d{4}-\d{2}-\d{2}(T00:00:00(\.000)?(Z|\+00:00)?)?$/i.test(str)) {
      const d = new Date(`${str.slice(0, 10)}T12:00:00-04:00`);
      return isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(str);
    return isNaN(d.getTime()) ? null : d;
  };

  const obtenerFechaEfectivaCorte = (p: any, det: any) => {
    const corrList = Array.isArray(det.correcciones_reporte) ? det.correcciones_reporte : [];
    const lastCorr = corrList.length > 0 ? corrList[corrList.length - 1] : null;
    const corrTieneFecha = Boolean(
      lastCorr?.fecha_nueva &&
      String(lastCorr.fecha_anterior || '').slice(0, 10) !== String(lastCorr.fecha_nueva).slice(0, 10)
    );
    if (corrTieneFecha && lastCorr?.fecha_nueva) {
      const dCorr = parseFechaCaracas(lastCorr.fecha_nueva);
      if (dCorr) return dCorr;
    }
    if (!isDebito(p)) {
      const fd = det.factura_digital || {};
      const pagoPadre = det.pago_principal_id ? pagoPorId.get(String(det.pago_principal_id)) : null;
      const detPadre = pagoPadre ? parseDet(pagoPadre) : null;
      const fdPadre = detPadre?.factura_digital || {};
      const rc0 = Array.isArray(det.recibo_caja) ? det.recibo_caja[0] : det.recibo_caja;
      const rcPadre0 = Array.isArray(detPadre?.recibo_caja) ? detPadre.recibo_caja[0] : detPadre?.recibo_caja;
      const candidatos = [
        det.fecha_emision_override,
        (fd.emitida || fd.numero_documento || fd.numero_control) ? fd.fecha_emision : '',
        detPadre?.fecha_emision_override,
        (fdPadre?.emitida || fdPadre?.numero_documento || fdPadre?.numero_control) ? fdPadre.fecha_emision : '',
        rc0?.fechaEmision,
        rcPadre0?.fechaEmision,
        det.fecha_transaccion,
        rc0?.fechaIngresoCaja,
        rcPadre0?.fechaIngresoCaja,
        det.fecha_ingreso_caja,
      ];
      for (let ci = 0; ci < candidatos.length; ci++) {
        const dCand = parseFechaCaracas(candidatos[ci]);
        if (dCand) {
          if (ci >= 4) {
            const rawProc = det.fecha_conciliado || det.created_at_original || p.created_at;
            const dProc = rawProc ? new Date(rawProc) : null;
            if (dProc && !isNaN(dProc.getTime())) {
              const ymdProc = new Date(dProc.getTime() - 4 * 3600 * 1000).toISOString().slice(0, 10);
              const ymdCand = new Date(dCand.getTime() - 4 * 3600 * 1000).toISOString().slice(0, 10);
              if (ymdProc >= '2026-12-01' && ymdCand.slice(0, 7) < ymdProc.slice(0, 7)) return dProc;
            }
          }
          return dCand;
        }
      }
      const createdStr = String(p.created_at || '');
      if (createdStr.includes('T16:00:00') && det.recibo_caja_at) {
        const dReal = new Date(det.recibo_caja_at);
        if (!isNaN(dReal.getTime())) return dReal;
      }
    }
    return new Date(p.created_at);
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

  const obtenerMontoTransf = (p: any): number => {
    const d = parseDet(p);
    if (d?.monto_reporte != null) return parseMontoNumero(d.monto_reporte);
    const mBase = parseMontoNumero(p?.monto);
    const tUpper = String(p.tipo || '').toUpperCase().trim();
    if (tUpper.includes('DEPOSITO') || tUpper.includes('DEPÓSITO')) return mBase;
    const mConc = parseMontoNumero(d?.monto_conciliado);
    const esMultiple = Boolean(
      d?.es_pago_adicional ||
      d?.abono_completado ||
      (Array.isArray(d?.pagos_agregados) && d.pagos_agregados.filter((x: any) => !/saldo\s*a\s*favor|nota\s*de\s*cr[eé]dito|desc\.?\s*saldo/i.test(String(x?.metodo || x?.tipo || x?.referencia || ''))).length > 1) ||
      (Array.isArray(d?.formasPago) && d.formasPago.filter((x: any) => !/saldo\s*a\s*favor|nota\s*de\s*cr[eé]dito|desc\.?\s*saldo/i.test(String(x?.metodo || x?.tipo || x?.referencia || ''))).length > 1)
    );
    if (esMultiple && mBase > 0 && mConc > mBase + 1) return mBase;
    if (mConc > 0 && (!Array.isArray(d?.pagos_agregados) || !d.pagos_agregados.some((x: any) => /saldo\s*a\s*favor/i.test(String(x?.referencia || x?.metodo || ''))))) return mConc;
    return mBase || mConc;
  };

  const pagosFiltrados = useMemo(() => {
    if (!showReport) return [];
    const start = new Date(fechaInicio);
    const end = new Date(fechaFin);
    const sYmd = String(fechaInicio || '').slice(0, 10);
    const eYmd = String(fechaFin || '').slice(0, 10);
    return pagos.filter(p => {
      if (['Anulado', 'Reversado', 'Condonado', 'Rechazado', 'Por Verificar', 'Pendiente'].includes(p.estado)) return false;
      const det = parseDet(p);
      const cajTest = String(det?.cajero || det?.analista || '').trim();
      if (/^(dz-)?dzara$|^c-dzara$/i.test(cajTest)) return false;
      if (det?.monto_reporte != null && Number(det.monto_reporte) <= 0 && (Number(p?.monto) || 0) <= 0) return false;
      const d = obtenerFechaEfectivaCorte(p, det);
      let dYmd = '';
      try {
        dYmd = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Caracas' }).format(d);
      } catch {
        dYmd = !isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : String(p.created_at || '').slice(0, 10);
      }
      const enRango = (sYmd && eYmd) ? (dYmd >= sYmd && dYmd <= eYmd) : (d >= start && d <= end);
      if (!enRango) return false;
      const cajero = det.cajero || det.analista || '';
      if (!isAdmin) {
        const myName = currentUser.toLowerCase();
        const pCajLower = cajero.toLowerCase();
        const matches = pCajLower === myName ||
                        pCajLower.endsWith(`-${myName}`) ||
                        (selectedCajas.length > 0 && selectedCajas.some(sc => sc.toLowerCase() === pCajLower));
        if (!matches) return false;
      }
      if (isAdmin && selectedCajas.length > 0 && !selectedCajas.includes(cajero)) return false;
      // Corte de caja: solo pagos conciliados, debito o saldo a favor / nota de credito
      if (isDebito(p) || isSaldo(p)) return true;
      return p.estado === 'Aprobado' || p.estado === 'Con Diferencia';
    });
  }, [showReport, pagos, fechaInicio, fechaFin, selectedCajas, isAdmin, currentUser]);

  const isRetencion = (p: any) => {
    const t = String(p.tipo || '').toUpperCase().trim();
    return t.includes('RETENCION') || t.includes('RETENCIÓN');
  };

  const debitos = pagosFiltrados.filter(p => isDebito(p) && !isSaldo(p));
  const saldosAFavor = pagosFiltrados.filter(p => isSaldo(p));
  const transferencias = pagosFiltrados.filter(p => !isDebito(p) && !isRetencion(p) && !isSaldo(p));
  const transfBanesco = transferencias.filter(p => clasificarBancoDestino(p) === 'Banesco');
  const transfBancamiga = transferencias.filter(p => clasificarBancoDestino(p) === 'Bancamiga');
  const transfOtros = transferencias.filter(p => clasificarBancoDestino(p) === 'Otros');

  const retenciones = pagosFiltrados.filter(p => isRetencion(p));
  const totalDebito = debitos.reduce((s, p) => s + (parseFloat(p.monto) || 0), 0);
  const totalTransf = transferencias.reduce((s, p) => s + obtenerMontoTransf(p), 0);
  const totalTransfBanesco = transfBanesco.reduce((s, p) => s + obtenerMontoTransf(p), 0);
  const totalTransfBancamiga = transfBancamiga.reduce((s, p) => s + obtenerMontoTransf(p), 0);
  const totalTransfOtros = transfOtros.reduce((s, p) => s + obtenerMontoTransf(p), 0);

  const totalRetenciones = retenciones.reduce((s, p) => s + (parseFloat(p.monto) || 0), 0);
  const totalSaldoAFavor = saldosAFavor.reduce((s, p) => s + (parseFloat(p.monto) || 0), 0);
  const totalCaja = totalDebito + totalTransf;
  const cajeroLabel = !isAdmin ? currentUser : selectedCajas.length === 0 ? 'Todos' : selectedCajas.join(', ');

  const thCls = 'px-2 py-2 text-left text-[11px] font-semibold text-slate-600 border border-slate-200 bg-slate-100 whitespace-nowrap';
  const tdCls = 'px-2 py-1.5 text-[11px] border border-slate-100 whitespace-nowrap';

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <button onClick={onBack} className="flex items-center gap-1 text-sm text-blue-600 hover:text-blue-800 font-medium transition-colors">
            <ArrowLeft className="w-4 h-4" /> Regresar
          </button>
          <span className="text-slate-300">|</span>
          <h1 className="text-lg font-bold text-slate-800">Corte de Caja</h1>
        </div>
        <button
          onClick={() => setShowDevModal(true)}
          className="flex items-center gap-1.5 px-3 py-1.5 bg-amber-500 hover:bg-amber-600 text-white font-bold text-xs rounded-lg transition-colors shadow-xs"
          title="Modo Dev: Registrar o eliminar pagos en corte/reporte de cualquier cajero"
        >
          <Wrench className="w-3.5 h-3.5" /> Modo Dev (Pagos de Caja)
        </button>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-sm">
        <div className="text-xs font-bold text-slate-400 uppercase mb-3 tracking-wide">Corte de Caja</div>
        <div className="flex flex-wrap gap-3 items-end">
          <div className="flex flex-col">
            <label className="text-xs text-slate-500 mb-1">Recaudacion</label>
            <select className="border border-slate-200 rounded-lg px-3 py-2 text-sm bg-slate-50" disabled>
              <option>Corte de Caja</option>
            </select>
          </div>
          <div className="flex flex-col relative">
            <label className="text-xs text-slate-500 mb-1">Caja</label>
            <button onClick={() => isAdmin && setShowDropdown(!showDropdown)}
              className={`border border-slate-200 rounded-lg px-3 py-2 text-sm bg-white flex items-center gap-2 min-w-[200px] ${isAdmin ? 'cursor-pointer hover:border-blue-400' : 'cursor-default bg-slate-50'}`}>
              <span className="truncate text-slate-700">
                {!isAdmin ? currentUser : selectedCajas.length === 0 ? 'Todos' : `${selectedCajas.length} seleccionada(s)`}
              </span>
              {isAdmin && <ChevronDown className="w-4 h-4 ml-auto text-slate-400" />}
            </button>
            {showDropdown && isAdmin && (
              <div className="absolute top-full left-0 z-20 mt-1 bg-white border border-slate-200 rounded-xl shadow-xl min-w-[220px] max-h-60 overflow-y-auto">
                <label className="flex items-center gap-2 px-3 py-2.5 hover:bg-blue-50 cursor-pointer border-b border-slate-100">
                  <input type="checkbox" checked={selectedCajas.length === 0} onChange={() => toggleCaja('__todos__')} className="accent-blue-600" />
                  <span className="text-sm font-semibold text-blue-600">Todos</span>
                </label>
                {cajeros.map(c => (
                  <label key={c} className="flex items-center gap-2 px-3 py-2 hover:bg-slate-50 cursor-pointer">
                    <input type="checkbox" checked={selectedCajas.includes(c)} onChange={() => toggleCaja(c)} className="accent-blue-600" />
                    <span className="text-sm text-slate-700">{c}</span>
                  </label>
                ))}
              </div>
            )}
          </div>
          <div className="flex flex-col">
            <label className="text-xs text-slate-500 mb-1">Rango de Fechas</label>
            <div className="flex items-center gap-2">
              <input type="datetime-local" value={fechaInicio} onChange={e => setFechaInicio(e.target.value)} className="border border-slate-200 rounded-lg px-3 py-2 text-sm" />
              <span className="text-slate-400 text-xs">-</span>
              <input type="datetime-local" value={fechaFin} onChange={e => setFechaFin(e.target.value)} className="border border-slate-200 rounded-lg px-3 py-2 text-sm" />
            </div>
          </div>
          <button onClick={() => { setShowReport(true); setShowDropdown(false); }}
            className="px-6 py-2 bg-emerald-600 text-white rounded-lg text-sm font-bold hover:bg-emerald-700 transition-colors shadow-sm">
            Generar Reporte
          </button>
        </div>
      </div>

      {showReport && (
        <div className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
          <div className="p-4 border-b border-slate-200 bg-slate-50">
            <div className="flex items-start justify-between gap-4 flex-wrap">
              <div className="space-y-1.5 text-sm">
                <div><span className="text-slate-500">Debito Bs.:</span> <span className="font-bold">{fmtBs(totalDebito)}</span></div>
                <div><span className="text-slate-500">Transferencias Total Bs.:</span> <span className="font-bold">{fmtBs(totalTransf)}</span></div>
                <div className="pl-2 border-l-2 border-slate-300 space-y-0.5 text-xs text-slate-600">
                  <div>
                    <span className="inline-block w-2 h-2 rounded-full bg-emerald-600 mr-1.5 align-middle"></span>
                    <span className="font-semibold text-emerald-800">Banesco:</span> <span className="font-bold">Bs. {fmtBs(totalTransfBanesco)}</span> <span className="text-[10px] text-slate-400 font-medium">({transfBanesco.length})</span>
                  </div>
                  <div>
                    <span className="inline-block w-2 h-2 rounded-full bg-sky-600 mr-1.5 align-middle"></span>
                    <span className="font-semibold text-sky-800">Bancamiga:</span> <span className="font-bold">Bs. {fmtBs(totalTransfBancamiga)}</span> <span className="text-[10px] text-slate-400 font-medium">({transfBancamiga.length})</span>
                  </div>
                  {totalTransfOtros > 0 && (
                    <div>
                      <span className="inline-block w-2 h-2 rounded-full bg-slate-400 mr-1.5 align-middle"></span>
                      <span className="font-semibold text-slate-700">Otros:</span> <span className="font-bold">Bs. {fmtBs(totalTransfOtros)}</span> <span className="text-[10px] text-slate-400 font-medium">({transfOtros.length})</span>
                    </div>
                  )}
                </div>
                {totalSaldoAFavor > 0 && (
                  <div className="pt-1 text-purple-700 text-xs">
                    <span className="font-semibold">Saldo a Favor / Nota de Crédito (Informativo):</span> <span className="font-bold">Bs. {fmtBs(totalSaldoAFavor)}</span>
                  </div>
                )}
                {totalRetenciones > 0 && (
                  <div className="pt-0.5 text-slate-500 text-xs">
                    <span className="font-semibold">Retención IVA (Informativo):</span> <span className="font-bold">Bs. {fmtBs(totalRetenciones)}</span>
                  </div>
                )}
              </div>
              <div className="flex-1 text-center px-4">
                <div className="text-xs text-slate-500 font-semibold uppercase tracking-wide mb-1">Total Caja:</div>
                <div className="text-3xl font-black text-slate-800">Bs. {fmtBs(totalCaja)}</div>
              </div>
              <div className="text-right space-y-1 text-xs text-slate-500">
                <div>Desde {new Date(fechaInicio).toLocaleString('es-VE')} hasta {new Date(fechaFin).toLocaleString('es-VE')}</div>
                <div>Cajero: <span className="font-semibold text-slate-700">{cajeroLabel}</span></div>
                <div>Total Registros: <span className="font-bold text-slate-800">{pagosFiltrados.length}</span></div>
                <div className="flex gap-2 justify-end mt-1">
                  {onExportPDF && <button onClick={onExportPDF} className="p-1.5 hover:bg-slate-200 rounded" title="PDF"><Printer className="w-4 h-4 text-slate-600" /></button>}
                </div>
              </div>
            </div>
          </div>

          {/* Transferencias Banesco */}
          {transfBanesco.length > 0 && (
            <div className="p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-emerald-200 bg-emerald-50/60 p-2.5 rounded-t-lg">
                <h3 className="font-extrabold text-sm text-emerald-900 uppercase tracking-wide flex items-center gap-2">
                  🏦 Transferencias Banesco
                </h3>
                <span className="text-xs font-bold text-emerald-800">
                  {transfBanesco.length} registro(s) · Subtotal: Bs. {fmtBs(totalTransfBanesco)}
                </span>
              </div>
              <div className="overflow-x-auto border border-emerald-100 rounded-b-lg">
                <table className="w-full text-[11px] border-collapse">
                  <thead><tr>{['#','Fecha/Hora','Fecha Bco','Tipo','Fecha Libro','Cajero','Contribuyente','Recibo','Banco Emisor','Referencia','Banco Destino','Monto'].map(h => <th key={h} className={thCls}>{h}</th>)}</tr></thead>
                  <tbody>
                    {transfBanesco.map((p, i) => {
                      const det = parseDet(p);
                      const monto = obtenerMontoTransf(p);
                      return (
                        <tr key={p.id} className="hover:bg-emerald-50/30">
                          <td className={tdCls}>{i+1}</td>
                          <td className={tdCls}>{fmtDateTime(p.created_at)}</td>
                          <td className={tdCls}>{fmtDate(det.fecha_banco || det.fecha_transaccion || p.created_at)}</td>
                          <td className={`${tdCls} font-semibold`}>{p.tipo}</td>
                          <td className={tdCls}>{fmtDate(det.fecha_emision_override || det.factura_digital?.fecha_emision || det.recibo_caja?.[0]?.fechaEmision || det.fecha_transaccion || det.fecha_banco || p.created_at)}</td>
                          <td className={tdCls}>{det.cajero || det.analista || det.caja || '-'}</td>
                          <td className={tdCls}>{formatContribuyente(p, det)}</td>
                          <td className={tdCls}>{getNumeroRecibo(p, det)}</td>
                          <td className={tdCls}>{p.banco || '-'}</td>
                          <td className={tdCls}>{limpiarReferenciaPago(p, det) || '-'}</td>
                          <td className={tdCls}>
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
                              BANESCO
                            </span>
                          </td>
                          <td className={`${tdCls} text-right font-semibold text-emerald-900`}>Bs. {fmtBs(monto)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr className="bg-emerald-50 font-bold">
                      <td colSpan={11} className={`${tdCls} text-emerald-900`}>Subtotal Transferencias Banesco ({transfBanesco.length} items)</td>
                      <td className={`${tdCls} text-right font-black text-emerald-900`}>Bs. {fmtBs(totalTransfBanesco)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          )}

          {/* Transferencias Bancamiga */}
          {transfBancamiga.length > 0 && (
            <div className="p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-sky-200 bg-sky-50/60 p-2.5 rounded-t-lg">
                <h3 className="font-extrabold text-sm text-sky-900 uppercase tracking-wide flex items-center gap-2">
                  🏦 Transferencias Bancamiga
                </h3>
                <span className="text-xs font-bold text-sky-800">
                  {transfBancamiga.length} registro(s) · Subtotal: Bs. {fmtBs(totalTransfBancamiga)}
                </span>
              </div>
              <div className="overflow-x-auto border border-sky-100 rounded-b-lg">
                <table className="w-full text-[11px] border-collapse">
                  <thead><tr>{['#','Fecha/Hora','Fecha Bco','Tipo','Fecha Libro','Cajero','Contribuyente','Recibo','Banco Emisor','Referencia','Banco Destino','Monto'].map(h => <th key={h} className={thCls}>{h}</th>)}</tr></thead>
                  <tbody>
                    {transfBancamiga.map((p, i) => {
                      const det = parseDet(p);
                      const monto = obtenerMontoTransf(p);
                      return (
                        <tr key={p.id} className="hover:bg-sky-50/30">
                          <td className={tdCls}>{i+1}</td>
                          <td className={tdCls}>{fmtDateTime(p.created_at)}</td>
                          <td className={tdCls}>{fmtDate(det.fecha_banco || det.fecha_transaccion || p.created_at)}</td>
                          <td className={`${tdCls} font-semibold`}>{p.tipo}</td>
                          <td className={tdCls}>{fmtDate(det.fecha_emision_override || det.factura_digital?.fecha_emision || det.recibo_caja?.[0]?.fechaEmision || det.fecha_transaccion || det.fecha_banco || p.created_at)}</td>
                          <td className={tdCls}>{det.cajero || det.analista || det.caja || '-'}</td>
                          <td className={tdCls}>{formatContribuyente(p, det)}</td>
                          <td className={tdCls}>{getNumeroRecibo(p, det)}</td>
                          <td className={tdCls}>{p.banco || '-'}</td>
                          <td className={tdCls}>{limpiarReferenciaPago(p, det) || '-'}</td>
                          <td className={tdCls}>
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-sky-50 text-sky-800 border border-sky-200">
                              BANCAMIGA
                            </span>
                          </td>
                          <td className={`${tdCls} text-right font-semibold text-sky-900`}>Bs. {fmtBs(monto)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr className="bg-sky-50 font-bold">
                      <td colSpan={11} className={`${tdCls} text-sky-900`}>Subtotal Transferencias Bancamiga ({transfBancamiga.length} items)</td>
                      <td className={`${tdCls} text-right font-black text-sky-900`}>Bs. {fmtBs(totalTransfBancamiga)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          )}

          {/* Otras Transferencias */}
          {transfOtros.length > 0 && (
            <div className="p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 p-2.5 rounded-t-lg">
                <h3 className="font-extrabold text-sm text-slate-700 uppercase tracking-wide">
                  Otras Transferencias
                </h3>
                <span className="text-xs font-bold text-slate-600">
                  {transfOtros.length} registro(s) · Subtotal: Bs. {fmtBs(totalTransfOtros)}
                </span>
              </div>
              <div className="overflow-x-auto border border-slate-200 rounded-b-lg">
                <table className="w-full text-[11px] border-collapse">
                  <thead><tr>{['#','Fecha/Hora','Fecha Bco','Tipo','Fecha Libro','Cajero','Contribuyente','Recibo','Banco Emisor','Referencia','Banco Destino','Monto'].map(h => <th key={h} className={thCls}>{h}</th>)}</tr></thead>
                  <tbody>
                    {transfOtros.map((p, i) => {
                      const det = parseDet(p);
                      const monto = obtenerMontoTransf(p);
                      return (
                        <tr key={p.id} className="hover:bg-slate-50">
                          <td className={tdCls}>{i+1}</td>
                          <td className={tdCls}>{fmtDateTime(p.created_at)}</td>
                          <td className={tdCls}>{fmtDate(det.fecha_banco || det.fecha_transaccion || p.created_at)}</td>
                          <td className={`${tdCls} font-semibold`}>{p.tipo}</td>
                          <td className={tdCls}>{fmtDate(det.fecha_emision_override || det.factura_digital?.fecha_emision || det.recibo_caja?.[0]?.fechaEmision || det.fecha_transaccion || det.fecha_banco || p.created_at)}</td>
                          <td className={tdCls}>{det.cajero || det.analista || det.caja || '-'}</td>
                          <td className={tdCls}>{formatContribuyente(p, det)}</td>
                          <td className={tdCls}>{getNumeroRecibo(p, det)}</td>
                          <td className={tdCls}>{p.banco || '-'}</td>
                          <td className={tdCls}>{limpiarReferenciaPago(p, det) || '-'}</td>
                          <td className={tdCls}>{det.banco_destino || det.banco_receptor || '-'}</td>
                          <td className={`${tdCls} text-right font-semibold`}>Bs. {fmtBs(monto)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr className="bg-slate-100 font-bold">
                      <td colSpan={11} className={tdCls}>Subtotal Otras Transferencias ({transfOtros.length} items)</td>
                      <td className={`${tdCls} text-right font-black`}>Bs. {fmtBs(totalTransfOtros)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          )}

          {/* Tarjeta de Sumatoria Total de Transferencias */}
          {transferencias.length > 0 && (
            <div className="mx-4 mb-4 p-3.5 bg-slate-50 border border-slate-200 rounded-xl flex flex-wrap items-center justify-between gap-3 shadow-xs">
              <div className="font-extrabold text-sm text-slate-800 flex items-center gap-2">
                📊 Sumatoria Total de Transferencias ({transferencias.length} registros)
              </div>
              <div className="flex flex-wrap items-center gap-4 text-xs">
                <div className="text-emerald-800 font-bold">
                  Banesco ({transfBanesco.length}): <span className="font-black text-sm">Bs. {fmtBs(totalTransfBanesco)}</span>
                </div>
                <div className="text-sky-800 font-bold">
                  Bancamiga ({transfBancamiga.length}): <span className="font-black text-sm">Bs. {fmtBs(totalTransfBancamiga)}</span>
                </div>
                {transfOtros.length > 0 && (
                  <div className="text-slate-600 font-bold">
                    Otras ({transfOtros.length}): <span className="font-black text-sm">Bs. {fmtBs(totalTransfOtros)}</span>
                  </div>
                )}
                <div className="px-3 py-1 bg-slate-900 text-white rounded-lg font-black text-sm shadow-xs">
                  Total General: Bs. {fmtBs(totalTransf)}
                </div>
              </div>
            </div>
          )}

          {debitos.length > 0 && (
            <div className="p-4 border-t border-slate-100">
              <h3 className="font-bold text-sm text-slate-700 mb-3 uppercase tracking-wide border-b pb-1">Debito</h3>
              <div className="overflow-x-auto">
                <table className="w-full text-[11px] border-collapse">
                  <thead><tr>{['#','Fecha/Hora','Tipo','Cajero','Contribuyente','Recibo','Banco','Aprobacion','Lote','Monto'].map(h => <th key={h} className={thCls}>{h}</th>)}</tr></thead>
                  <tbody>
                    {debitos.map((p, i) => {
                      const det = parseDet(p);
                      return (
                        <tr key={p.id} className="hover:bg-slate-50">
                          <td className={tdCls}>{i+1}</td>
                          <td className={tdCls}>{fmtDateTime(p.created_at)}</td>
                          <td className={`${tdCls} font-semibold`}>{p.tipo}</td>
                          <td className={tdCls}>{det.cajero || det.analista || det.caja || '-'}</td>
                          <td className={tdCls}>{formatContribuyente(p, det)}</td>
                          <td className={tdCls}>{getNumeroRecibo(p, det)}</td>
                          <td className={tdCls}>{p.banco || '-'}</td>
                          <td className={tdCls}>{getAprobacion(p, det)}</td>
                          <td className={tdCls}>{getLote(p, det)}</td>
                          <td className={`${tdCls} text-right font-semibold`}>Bs. {fmtBs(parseFloat(p.monto)||0)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot><tr className="bg-slate-100 font-bold"><td colSpan={9} className={`${tdCls} text-right`}>Total Debito: {debitos.length} items</td><td className={`${tdCls} text-right`}>Bs. {fmtBs(totalDebito)}</td></tr></tfoot>
                </table>
              </div>
            </div>
          )}

          {saldosAFavor.length > 0 && (
            <div className="p-4 border-t border-purple-100 bg-purple-50/20">
              <h3 className="font-bold text-sm text-purple-900 mb-3 uppercase tracking-wide border-b border-purple-200 pb-1 flex items-center justify-between">
                <span>Saldo a Favor / Nota de Crédito (Informativo - No suma en caja)</span>
                <span className="text-xs font-semibold text-purple-700">Total: Bs. {fmtBs(totalSaldoAFavor)}</span>
              </h3>
              <div className="overflow-x-auto">
                <table className="w-full text-[11px] border-collapse">
                  <thead><tr>{['#','Fecha/Hora','Tipo','Cajero','Contribuyente','Recibo','Referencia / Comprobante','Monto'].map(h => <th key={h} className={thCls}>{h}</th>)}</tr></thead>
                  <tbody>
                    {saldosAFavor.map((p, i) => {
                      const det = parseDet(p);
                      return (
                        <tr key={p.id} className="hover:bg-purple-50/50">
                          <td className={tdCls}>{i+1}</td>
                          <td className={tdCls}>{fmtDateTime(p.created_at)}</td>
                          <td className={`${tdCls} font-bold text-purple-800`}>{p.tipo}</td>
                          <td className={tdCls}>{det.cajero || det.analista || det.caja || '-'}</td>
                          <td className={tdCls}>{formatContribuyente(p, det)}</td>
                          <td className={tdCls}>{getNumeroRecibo(p, det)}</td>
                          <td className={tdCls}>{limpiarReferenciaPago(p, det) || '-'}</td>
                          <td className={`${tdCls} text-right font-bold text-purple-900`}>Bs. {fmtBs(parseFloat(p.monto)||0)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot><tr className="bg-purple-100/60 font-bold"><td colSpan={7} className={`${tdCls} text-right text-purple-900`}>Total Saldo a Favor / Nota de Crédito ({saldosAFavor.length} items):</td><td className={`${tdCls} text-right text-purple-900 font-black`}>Bs. {fmtBs(totalSaldoAFavor)}</td></tr></tfoot>
                </table>
              </div>
            </div>
          )}

          {pagosFiltrados.length === 0 && (
            <div className="p-10 text-center text-slate-400 text-sm">No se encontraron pagos conciliados para el periodo seleccionado.</div>
          )}
        </div>
      )}
      <DevPagosCajaModal
        isOpen={showDevModal}
        onClose={() => setShowDevModal(false)}
        cajerosDisponibles={cajeros}
        onPagoModificado={() => {
          // Si hay handler de refresco
        }}
      />
    </div>
  );
}
