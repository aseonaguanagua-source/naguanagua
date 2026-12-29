'use client';
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  CheckCheck, RefreshCw, Filter, Landmark, Eye, Download, X,
  Pencil, Mail, Building2, Receipt, FileText, CreditCard, BarChart3
} from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { useAppContext } from '@/store/AppContext';
import { logAudit } from '@/lib/audit';
import AdminRetenciones from '@/components/AdminRetenciones';
import ConciliacionDiariaPanel from '@/components/ConciliacionDiariaPanel';
import { LISTA_BANCOS, normalizarBancoOficial } from '@/lib/bancos';
import { calcularMensualidad, isResidencialInm, cleanClasificacionActividad, actualizarNotasPeriodosTrasPago , isTerrenoInm } from '@/lib/calculos';
import { desglosarPago } from '@/lib/desglosePago';
import { FILTROS_MODULO, FiltroModulo, OR_CONDOMINIOS, infoCondominioPago, pasaFiltroModulo, rifsCondominios, useCondominiosLigero } from '@/lib/condominios/pagosCondominio';
import { actualizarPago } from '@/lib/actualizarPago';
import { acreditarSaldoFavor, descontarSaldoFavor } from '@/lib/saldoFavor';
import { parseLocalFloat, formatLocalNumberInput, formatBs, getIdentidadVariantsExact } from '@/lib/formatters';
import { resolverPeriodoFactura } from '@/lib/facturaPeriodoHelper';
import { obtenerFechaEfectivaConciliacionYmd } from '@/lib/fechaEfectivaCuadre';

const normalizarFechaYMD = (raw: any): string => {
  const s = String(raw || '').trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const yr = parseInt(s.slice(0, 4), 10);
  if (yr < 2020 || yr > 2035) return `2026${s.slice(4)}`;
  return s;
};

/** Fecha Efectiva de Emisión (YYYY-MM-DD en hora de Caracas) unificada con Facturación, Cuadre de Caja y Reportes. */
const fechaEmisionEfectivaDe = (p: any, det: any, pagoPorId?: Map<string, any>): string =>
  obtenerFechaEfectivaConciliacionYmd(p, det, pagoPorId);

/** Fecha (YYYY-MM-DD) de la transacción tal como se registró en Caja / Caja de Condominios o se concilió en banco. */
const fechaTransaccionDe = (det: any, createdAt?: string, refPago?: string): string => {
  const refClean = String(refPago || det?.referencia || '').trim().replace(/^RECH-/, '').split('-')[0];
  const createdYmd = createdAt ? normalizarFechaYMD(createdAt) : '';

  const fTx = det?.fecha_transaccion ? normalizarFechaYMD(det.fecha_transaccion) : '';
  const fBanco = det?.fecha_banco ? normalizarFechaYMD(det.fecha_banco) : '';

  // 1) Buscar la fecha del abono/transferencia específico por referencia en pagos_agregados o formasPago
  const listaPa = Array.isArray(det?.pagos_agregados)
    ? det.pagos_agregados.filter((p: any) => (p?.fechaTransaccion || p?.fecha) && p?.metodo !== 'Saldo a Favor')
    : [];
  const matchPa = refClean
    ? listaPa.find((p: any) => String(p?.referencia || '').trim() === refClean)
    : undefined;
  const fPaMatch = (matchPa?.fechaTransaccion || matchPa?.fecha)
    ? normalizarFechaYMD(matchPa.fechaTransaccion || matchPa.fecha)
    : '';

  const listaFp = Array.isArray(det?.formasPago)
    ? det.formasPago.filter((p: any) => p?.fecha && p?.descripcion !== 'Saldo a Favor')
    : [];
  const matchFp = refClean
    ? listaFp.find((p: any) => String(p?.referencia || '').trim() === refClean)
    : undefined;
  const fFpMatch = matchFp?.fecha ? normalizarFechaYMD(matchFp.fecha) : '';

  // Si es un pago múltiple y encontramos una fecha específica distinta a la fecha de creación para esta referencia, priorizarla
  if (fPaMatch && (!fTx || (fTx === createdYmd && fPaMatch !== createdYmd))) return fPaMatch;
  if (fFpMatch && (!fTx || (fTx === createdYmd && fFpMatch !== createdYmd))) return fFpMatch;

  if (fTx) return fTx;
  if (fPaMatch) return fPaMatch;
  if (fFpMatch) return fFpMatch;
  if (fBanco) return fBanco;

  const fPa = listaPa[0];
  if (fPa?.fechaTransaccion || fPa?.fecha) return normalizarFechaYMD(fPa.fechaTransaccion || fPa.fecha);
  const fFp = listaFp[0];
  if (fFp?.fecha) return normalizarFechaYMD(fFp.fecha);
  return createdYmd;
};

type Pago = {
  id: string;
  identidad: string;
  cod_inmueble?: string;
  contribuyente?: string;
  referencia?: string;
  created_at?: string;
  fecha_transaccion?: string;
  tipo?: string;
  banco?: string;
  banco_destino?: string;
  estado?: string;
  monto?: string | number;
  detalles?: any;
  correo?: string;
  telefono?: string;
  grupo_pago?: any;
};

type Filtros = {
  desde: string;
  hasta: string;
  estatus: string;
  bancoDestino: string;
  formaPago: string;
  referencia: string;
  monto: string;
  modulo: FiltroModulo;
};

const BANCOS_DESTINO = [
  'Todos',
  'BANCAMIGA - 0172 - 0717',
  'BANESCO - 0134 - 8636',
  'BANCO DE VENEZUELA - 0102',
  'BANCO MERCANTIL - 0105',
  'BANCO PROVINCIAL - 0108',
];

const FORMAS_PAGO = ['Todos', 'Transferencia', 'Punto de Venta', 'Debito', 'TMD (Master)', 'TVD (Visa)', 'Efectivo', 'Saldo a Favor / Nota de Crédito'];
const ESTATUS_LIST = ['Todos', 'Pendiente', 'Por Verificar', 'Aprobado', 'Rechazado'];
const ESTATUS_CONCILIAR = ['Aprobado', 'Rechazado', 'Con Diferencia'];

function fmt(val: string | number | undefined) {
  return formatBs(val);
}

function fmtFecha(iso: string | undefined) {
  if (!iso) return '---';
  try {
    return new Date(iso).toLocaleDateString('es-VE', {
      day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit'
    });
  } catch { return iso; }
}

export function parseMontoBusqueda(val: string): number | null {
  if (!val) return null;
  const s = String(val).trim();
  if (!s) return null;
  // Has both dot and comma: e.g. 46.233,63 or 46,233.63
  if (s.includes('.') && s.includes(',')) {
    const lastDot = s.lastIndexOf('.');
    const lastComma = s.lastIndexOf(',');
    if (lastComma > lastDot) {
      // 46.233,63 -> comma is decimal
      const clean = s.replace(/\./g, '').replace(',', '.');
      const n = parseFloat(clean);
      return isNaN(n) ? null : n;
    } else {
      // 46,233.63 -> dot is decimal
      const clean = s.replace(/,/g, '');
      const n = parseFloat(clean);
      return isNaN(n) ? null : n;
    }
  }
  // Has only comma: e.g. 46233,63
  if (s.includes(',')) {
    const parts = s.split(',');
    if (parts.length > 2) {
      const n = parseFloat(s.replace(/,/g, ''));
      return isNaN(n) ? null : n;
    }
    const clean = s.replace(',', '.');
    const n = parseFloat(clean);
    return isNaN(n) ? null : n;
  }
  // Has only dot
  if (s.includes('.')) {
    const parts = s.split('.');
    if (parts.length > 2) {
      const n = parseFloat(s.replace(/\./g, ''));
      return isNaN(n) ? null : n;
    }
    if (/^\d{1,3}\.\d{3}$/.test(s)) {
      const n = parseFloat(s.replace('.', ''));
      return isNaN(n) ? null : n;
    }
    const n = parseFloat(s);
    return isNaN(n) ? null : n;
  }
  const n = parseFloat(s);
  return isNaN(n) ? null : n;
}

function parseDetalles(raw: any): any {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return {}; }
  }
  if (typeof raw === 'object' && !Array.isArray(raw) && raw['0'] === '{' && raw['1'] === '"') {
    try {
      const chars: string[] = [];
      let i = 0;
      while (raw[String(i)] !== undefined) {
        chars.push(raw[String(i)]);
        i++;
      }
      const parsed = JSON.parse(chars.join(''));
      const extra: Record<string, any> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (!/^\d+$/.test(k)) extra[k] = v;
      }
      return { ...parsed, ...extra };
    } catch {
      return raw;
    }
  }
  return raw;
}

// ─── EXTRACTOR UNIVERSAL DE COMPROBANTES ────────────────
export function extraerArchivosComprobante(pago: any): { name: string; url: string; tipo: 'Pago' | 'Retención' | 'Condominio' }[] {
  if (!pago) return [];
  const det = parseDetalles(pago.detalles);
  const urls: { name: string; url: string; tipo: 'Pago' | 'Retención' | 'Condominio' }[] = [];

  const add = (name: string, url: any, tipo: 'Pago' | 'Retención' | 'Condominio') => {
    if (!url || typeof url !== 'string' || !url.trim()) return;
    const cleanUrl = url.trim();
    if (!urls.some(u => u.url === cleanUrl)) {
      urls.push({ name: name || 'comprobante', url: cleanUrl, tipo });
    }
  };

  // 1. Directos en detalles del registro específico
  if (det.comprobante_url) add(det.comprobante_nombre || 'Comprobante de Pago', det.comprobante_url, 'Pago');
  if (det.comprobante_b64) add(det.comprobante_nombre || 'Comprobante de Pago (Base64)', det.comprobante_b64, 'Pago');
  if (det.soporte_url) add('Soporte de Pago', det.soporte_url, 'Pago');
  if (det.comprobante && typeof det.comprobante === 'string') add('Comprobante', det.comprobante, 'Pago');

  // 2. Retenciones de IVA (Comprobante SENIAT)
  if (det.comprobante_retencion_url) add(det.comprobante_retencion_nombre || 'Comprobante Retención IVA (SENIAT)', det.comprobante_retencion_url, 'Retención');
  if (det.comprobante_retencion_b64) add(det.comprobante_retencion_nombre || 'Comprobante Retención IVA (SENIAT)', det.comprobante_retencion_b64, 'Retención');
  if (det.planilla_url) add(det.comprobante_nombre || 'Planilla de Retención (SENIAT)', det.planilla_url, 'Retención');

  // 3. Raíz del objeto pago
  if (pago.comprobante_url) add('Comprobante de Pago', pago.comprobante_url, 'Pago');
  if (pago.comprobante_b64) add('Comprobante de Pago', pago.comprobante_b64, 'Pago');

  // 4. Pagos agregados (Caja de Condominios y pagos múltiples):
  // Si ya tenemos el comprobante propio específico de esta fila, NO agregamos los comprobantes de otros pagos.
  // Si no tenemos ninguno aún, buscamos EXCLUSIVAMENTE el pago agregado que coincida con la referencia o monto de esta conciliación.
  if (urls.length === 0 && Array.isArray(det.pagos_agregados) && det.pagos_agregados.length > 0) {
    const refPago = String(pago.referencia || det.referencia || '').trim().toLowerCase();
    const montoPago = Number(pago.monto || det.montoTotal || 0);

    const paExacto = det.pagos_agregados.find((pa: any) => {
      const paRef = String(pa?.referencia || '').trim().toLowerCase();
      if (refPago && paRef && (paRef === refPago || refPago.includes(paRef) || paRef.includes(refPago))) return true;
      if (montoPago > 0 && Math.abs(Number(pa?.monto) - montoPago) < 0.01) return true;
      return false;
    });

    if (paExacto) {
      if (paExacto.comprobante_url) add(paExacto.comprobante_nombre || paExacto.referencia || 'Comprobante Condominio', paExacto.comprobante_url, 'Condominio');
      if (paExacto.comprobante_b64) add(paExacto.comprobante_nombre || 'Comprobante Condominio (Base64)', paExacto.comprobante_b64, 'Condominio');
    } else if (det.pagos_agregados.length === 1) {
      const paUnico = det.pagos_agregados[0];
      if (paUnico?.comprobante_url) add(paUnico.comprobante_nombre || paUnico.referencia || 'Comprobante Condominio', paUnico.comprobante_url, 'Condominio');
      if (paUnico?.comprobante_b64) add(paUnico.comprobante_nombre || 'Comprobante Condominio (Base64)', paUnico.comprobante_b64, 'Condominio');
    }
  }

  // 5. Formas de pago (solo si aún no hay comprobante y coincide la referencia)
  if (urls.length === 0 && Array.isArray(det.formasPago)) {
    const refPago = String(pago.referencia || det.referencia || '').trim().toLowerCase();
    for (const fp of det.formasPago) {
      const fpRef = String(fp?.referencia || '').trim().toLowerCase();
      const coincide = !refPago || !fpRef || fpRef === refPago || refPago.includes(fpRef) || fpRef.includes(refPago);
      if (coincide) {
        if (fp?.comprobante_url) add(fp.comprobante_nombre || fp.referencia || 'Comprobante Forma Pago', fp.comprobante_url, 'Pago');
        if (fp?.comprobante_b64) add(fp.comprobante_nombre || 'Comprobante Forma Pago (Base64)', fp.comprobante_b64, 'Pago');
      }
    }
  }

  return urls;
}

// ─── MODAL COMPROBANTE ──────────────────────────────────
function ModalComprobante({ pago, onClose }: { pago: Pago; onClose: () => void }) {
  const det = parseDetalles(pago.detalles);
  const [archivos, setArchivos] = useState<{ name: string; url: string; tipo: 'Pago' | 'Retención' | 'Condominio' }[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    (async () => {
      setLoading(true);
      const urls = extraerArchivosComprobante(pago);

      // Si pertenece a un grupo de pago (hermanos con comprobante) y no hallamos en el propio registro
      if (urls.length === 0 && (pago.grupo_pago || det.grupo_pago)) {
        try {
          const gId = pago.grupo_pago || (typeof det.grupo_pago === 'string' ? det.grupo_pago : det.grupo_pago?.id);
          if (gId) {
            const { data: hermanos } = await supabase
              .from('pagos_reportados')
              .select('detalles')
              .eq('grupo_pago', gId);
            for (const h of hermanos || []) {
              const hUrls = extraerArchivosComprobante(h);
              hUrls.forEach(u => {
                if (!urls.some(existing => existing.url === u.url)) urls.push(u);
              });
            }
          }
        } catch { /* ignorar */ }
      }

      // Si es una retención vinculada a un pago principal, traer el comprobante del pago vinculado
      if (urls.length === 0 && det.pago_vinculado) {
        try {
          const { data: vPago } = await supabase
            .from('pagos_reportados')
            .select('detalles')
            .eq('id', det.pago_vinculado)
            .maybeSingle();
          if (vPago) {
            const vUrls = extraerArchivosComprobante(vPago);
            vUrls.forEach(u => {
              if (!urls.some(existing => existing.url === u.url)) urls.push(u);
            });
          }
        } catch { /* ignorar */ }
      }

      setArchivos(urls);
      setLoading(false);
    })();
  }, [pago]);

  const label = (det.cod_inmueble || pago.cod_inmueble || '') + '-' + (pago.contribuyente || pago.identidad || '');

  const isImg = (url: string) => url.startsWith('data:image') || /\.(jpg|jpeg|png|gif|webp|bmp)(\?|$)/i.test(url);

  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 shrink-0">
          <h2 className="text-lg font-bold text-slate-800 uppercase tracking-wide">Detalles de la Conciliación</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600"><X size={20} /></button>
        </div>
        <div className="overflow-y-auto flex-1 p-6">
          <div className="grid grid-cols-2 gap-4 mb-4">
            <div className="bg-slate-50 p-4 rounded-lg border border-slate-200">
              <div className="flex items-center justify-between mb-1">
                <p className="text-xs font-bold text-slate-500 uppercase">Monto Reportado</p>
                {(() => {
                  const pagsBancarios = Array.isArray(det.pagos_agregados)
                    ? det.pagos_agregados.filter((x: any) => !/saldo a favor|nota de cr[eé]dito/i.test(String(x?.metodo || x?.tipo || x?.banco || '')))
                    : [];
                  const esMultiReal = Boolean(pago.grupo_pago || (!det.vinculado_a_referencia && (det.pago_principal_id || det.es_pago_adicional || det.es_abono_integrado)) || pagsBancarios.length > 1);
                  if (!esMultiReal) return null;
                  const esAnticipo = Boolean(det.tipo_registro_multi === 'ANTICIPO' || (det.es_abono && !(Number(det.abono_previo_descontado) > 0)));
                  const esDif = !esAnticipo && Boolean(det.tipo_registro_multi === 'DIFERENCIA' || Number(det.abono_previo_descontado) > 0 || (det.es_pago_adicional && (pago.grupo_pago || !det.vinculado_a_referencia)));
                  return (
                    <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${esDif ? 'bg-amber-100 text-amber-800 border border-amber-300' : 'bg-indigo-100 text-indigo-700'}`}>
                      {esDif ? 'Diferencia' : 'Anticipo'}
                    </span>
                  );
                })()}
              </div>
              <p className="text-lg font-black text-slate-800">
                Bs. {parseFloat(String(pago.monto || '0').replace(/[^0-9.]/g, '')).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </p>
              <p className="text-[11px] font-mono text-slate-500 mt-1">Ref: {pago.referencia || 'N/A'}</p>
            </div>
            <div className="bg-slate-50 p-4 rounded-lg border border-slate-200">
              <p className="text-xs font-bold text-slate-500 uppercase mb-1">Tasa Utilizada</p>
              <p className="text-lg font-black text-slate-800">
                {det.tasa_bcv ? 'Bs. ' + Number(det.tasa_bcv).toFixed(2) : '---'}
              </p>
              {det.total_seleccionado && Number(det.total_seleccionado) !== Number(pago.monto) && (
                <p className="text-[11px] text-slate-500 mt-1">Deuda total: Bs. {parseFloat(String(det.total_seleccionado)).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
              )}
            </div>
          </div>
          <h3 className="text-sm font-bold text-slate-800 uppercase mb-3">Archivos Adjuntos ({label})</h3>
          {loading ? (
            <div className="text-center py-8 text-slate-400">Cargando comprobantes...</div>
          ) : archivos.length === 0 ? (
            <div className="text-center py-10 text-slate-400 border-2 border-dashed border-slate-200 rounded-lg">
              <p className="mt-2">No hay comprobante adjunto para este pago.</p>
            </div>
          ) : (
            <div className="space-y-4">
              {archivos.map((arch, i) => (
                <div key={i} className="border border-slate-200 rounded-xl overflow-hidden">
                  <div className="flex items-center justify-between px-4 py-2 bg-slate-50 border-b border-slate-200">
                    <div className="flex items-center gap-2 truncate max-w-[280px]">
                      <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold shrink-0 ${arch.tipo === 'Retención' ? 'bg-purple-100 text-purple-800 border border-purple-200' : 'bg-blue-100 text-blue-800 border border-blue-200'}`}>
                        {arch.tipo}
                      </span>
                      <span className="text-xs font-mono font-semibold text-slate-700 truncate" title={arch.name}>{arch.name}</span>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <a href={arch.url} download target="_blank" rel="noopener noreferrer"
                        className="flex items-center gap-1 text-blue-600 hover:text-blue-800 text-xs font-semibold">
                        <Download size={14} /> Descargar
                      </a>
                      <a href={arch.url} target="_blank" rel="noopener noreferrer"
                        className="flex items-center gap-1 text-slate-500 hover:text-slate-700 text-xs font-semibold">
                        <Eye size={14} /> Nueva pestaña
                      </a>
                    </div>
                  </div>
                  {isImg(arch.url) ? (
                    <div className="bg-slate-900 flex items-center justify-center p-4 min-h-[200px]">
                      <img src={arch.url} alt="Comprobante" className="max-w-full max-h-[500px] object-contain rounded shadow-lg" />
                    </div>
                  ) : (
                    <div className="p-6 text-center text-slate-500">
                      <p className="text-sm mb-3">Archivo PDF u otro formato.</p>
                      <a href={arch.url} target="_blank" rel="noopener noreferrer"
                        className="inline-flex items-center gap-2 bg-blue-600 text-white px-4 py-2 rounded text-sm font-semibold hover:bg-blue-700">
                        <Eye size={14} /> Ver documento
                      </a>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="flex justify-end px-6 py-3 border-t border-slate-200 shrink-0">
          <button onClick={onClose} className="px-5 py-2 border border-red-400 text-red-600 hover:bg-red-50 rounded font-semibold text-sm flex items-center gap-2">
            <X size={14} /> Cerrar
          </button>
        </div>
      </div>
    </div>
  );
}

function esEstadoInmuebleInactivo(estado: any): boolean {
  return ['eliminado', 'inactivo', 'baja', 'desactivado'].includes(String(estado || '').trim().toLowerCase());
}

function extraerCodigoInmueblePago(pago: any, det: any, condoCod?: string | null): string {
  const d = det || {};
  const condoClean = String(condoCod || '').trim().toUpperCase();
  const limpiarPrimero = (raw: any): string => {
    const first = String(raw || '').split(',')[0].trim().toUpperCase();
    if (!first || (condoClean && first === condoClean)) return '';
    return first;
  };
  const directos = [
    d?.condominio?.lineas?.[0]?.inmueble,
    d?.deuda_previa?.[0]?.inmueble,
    d?.codigo_inmueble,
    d?.cod_inmueble,
    d?.inmueble,
    pago?.cod_inmueble,
    pago?.inmueble,
  ];
  for (const cand of directos) {
    const c = limpiarPrimero(cand);
    if (c) return c;
  }
  if (Array.isArray(d?.recibos)) {
    for (const r of d.recibos) {
      const m = String(r || '').trim().match(/^(?:RECIB-HIST|CM|MULTA)-([A-Za-z0-9]+?)(?:-M\d+|-\d{2}-\d{4}|-\d{4}-\d{2})?$/i);
      if (m && m[1]) {
        const c = m[1].toUpperCase();
        if (!condoClean || c !== condoClean) return c;
      }
    }
  }
  if (d?.montos && typeof d.montos === 'object') {
    for (const k of Object.keys(d.montos)) {
      const m = String(k || '').trim().match(/^(?:RECIB-HIST|CM|MULTA)-([A-Za-z0-9]+?)(?:-M\d+|-\d{2}-\d{4}|-\d{4}-\d{2})?$/i);
      if (m && m[1]) {
        const c = m[1].toUpperCase();
        if (!condoClean || c !== condoClean) return c;
      }
    }
  }
  return '';
}

// ─── MODAL ESTADO DE CUENTA ──────────────────────────────
function ModalEstadoCuenta({ pago, onClose }: { pago: Pago; onClose: () => void }) {
  const [recibos, setFacturas] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [inmueble, setInmueble] = useState<any>(null);
  const det = parseDetalles(pago.detalles);
  const mesesNombre = ['ENE', 'FEB', 'MAR', 'ABR', 'MAY', 'JUN', 'JUL', 'AGO', 'SEP', 'OCT', 'NOV', 'DIC'];

  useEffect(() => {
    (async () => {
      setLoading(true);
      try {
        const idLimpio = (pago.identidad || '').replace(/-/g, '').trim();
        const idConGuion = idLimpio.length > 1 ? idLimpio.charAt(0) + '-' + idLimpio.slice(1) : idLimpio;
        const codInmEsp = extraerCodigoInmueblePago(pago, det, det.condominio?.codigo || det.codigo_condominio);
        let orEdoFilter = `identidad.eq.${pago.identidad},identidad.eq.${idLimpio},identidad.eq.${idConGuion}`;
        if (codInmEsp) orEdoFilter += `,inmueble.eq.${codInmEsp}`;
        const { data: inms } = await supabase
          .from('inmuebles')
          .select('*')
          .or(orEdoFilter);

        if (inms && inms.length > 0) {
          const inmsOrd = [
            ...inms.filter((i: any) => !esEstadoInmuebleInactivo(i.estado)),
            ...inms.filter((i: any) => esEstadoInmuebleInactivo(i.estado)),
          ];
          // Calcular totales
          // DEUDA TOTAL CALCULADA DE RECIBOS EN LUGAR DE INMUEBLES
          let deudaTotal = 0;
          try {
            const { data: facs } = await supabase
              .from('facturas')
              .select('monto')
              .or(`identidad.eq.${pago.identidad},identidad.eq.${idLimpio}`)
              .in('estado', ['Pendiente', 'Por Verificar']);
            if (facs) {
              deudaTotal = facs.reduce((a, f) => a + (parseFloat(String(f.monto || '0').replace(/[^0-9.]/g, '')) || 0), 0);
            }
          } catch (e) { }
          const saldoFavor = inmsOrd.reduce((a: number, i: any) => a + (parseFloat(i.saldo_favor_bs || '0') || 0), 0);
          const codInmDet = String(codInmEsp || det.condominio?.codigo || det.codigo_condominio || '').trim().toUpperCase();
          const inmPrincipal = codInmDet
            ? (inmsOrd.find((i: any) =>
                String(i.inmueble || '').trim().toUpperCase() === codInmDet ||
                String(i.cod_cont || '').trim().toUpperCase() === codInmDet ||
                String(i.cod_cont || '').replace(/-/g, '').trim().toUpperCase() === codInmDet.replace(/-/g, '')
              ) || inmsOrd[0])
            : inmsOrd[0];
          setInmueble({ ...inmPrincipal, _deudaTotal: deudaTotal, _saldoFavor: saldoFavor, _todos: inmsOrd });
        }
        const { data: facs } = await supabase.from('facturas').select('*')
          .or(`identidad.eq.${pago.identidad},identidad.eq.${idLimpio}`)
          .order('emision', { ascending: true });
        setFacturas(facs || []);
      } catch (e) { console.error(e); }
      setLoading(false);
    })();
  }, [pago.identidad]);

  const pendientes = recibos.filter(f => f.estado === 'Pendiente');
  const pagadas = recibos.filter(f => f.estado === 'Pagado');
  const totalDoc = (det.monto_neto_factura && Number(det.monto_neto_factura) > 0)
    ? Number(det.monto_neto_factura)
    : (det.total_seleccionado && Number(det.total_seleccionado) > 0)
      ? Number(det.total_seleccionado)
      : parseLocalFloat(pago.monto);
  const totalPendiente = pendientes.reduce((a, f) => a + (parseFloat(String(f.monto || '0').replace(/[^0-9.]/g, '')) || 0), 0);
  const totalPagado = pagadas.reduce((a, f) => a + (parseFloat(String(f.monto || '0').replace(/[^0-9.]/g, '')) || 0), 0);

  // Desglose real del pago (misma fórmula de Caja): base, multa, IVA completo, IVA retenido y total a cancelar
  const desglose = (() => {
    try {
      const todos: any[] = inmueble?._todos || [];
      if (todos.length === 0) return null;
      const map = new Map<string, any>(todos.map((i: any) => [String(i.inmueble), i]));
      const d = desglosarPago(pago, map);
      return d.lineas.length > 0 ? d : null;
    } catch { return null; }
  })();
  const dBase = desglose ? desglose.lineas.reduce((s, l) => s + l.base, 0) : 0;
  const dMulta = desglose ? desglose.lineas.reduce((s, l) => s + l.multa, 0) : 0;
  const dIva = desglose ? desglose.lineas.reduce((s, l) => s + l.iva, 0) : 0;
  const dRet = desglose ? desglose.lineas.reduce((s, l) => s + l.retencion, 0) : 0;
  const dExento = desglose ? desglose.lineas.filter(l => l.esResidencial || l.tipo !== 'mes').reduce((s, l) => s + l.base, 0) : totalDoc;
  const dImponible = desglose ? desglose.lineas.filter(l => !l.esResidencial && l.tipo === 'mes').reduce((s, l) => s + l.base, 0) : 0;

  return (
    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4 overflow-y-auto" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-3xl my-4" onClick={e => e.stopPropagation()}>
        <div className="bg-slate-100 px-6 py-4 border-b border-slate-200 flex items-center justify-between rounded-t-xl">
          <div>
            <h1 className="text-xl font-bold text-slate-800">ESTADO DE CUENTA</h1>
            <p className="text-xs text-slate-500">Generado por: {det.analista || 'Administrador'}</p>
          </div>
          <div className="text-right">
            <p className="text-sm font-bold text-slate-600">Nro.: {String(pago.id || '').slice(-5).padStart(5, '0')}</p>
            <button onClick={onClose} className="text-slate-400 hover:text-slate-600 mt-1"><X size={18} /></button>
          </div>
        </div>
        <div className="p-6 space-y-4">
          {loading ? <div className="text-center py-12 text-slate-400">Cargando estado de cuenta...</div> : (
            <>
              {/* DATOS COMPLETOS DEL CONTRIBUYENTE */}
              <div className="border border-slate-200 rounded-lg overflow-hidden">
                <div className="bg-slate-800 px-4 py-2">
                  <p className="text-xs font-bold text-white uppercase tracking-wide">Datos del Contribuyente</p>
                </div>
                <div className="grid grid-cols-2 gap-0 text-sm">
                  <div className="border-b border-r border-slate-100 px-3 py-2">
                    <span className="text-[10px] font-bold text-slate-500 uppercase block">RIF / Cédula</span>
                    <span className="font-semibold text-slate-800">{pago.identidad || '---'}</span>
                  </div>
                  <div className="border-b border-slate-100 px-3 py-2">
                    <span className="text-[10px] font-bold text-slate-500 uppercase block">Código Inmueble</span>
                    <span className="font-semibold text-slate-800">{inmueble?.cod_cont || det.cod_inmueble || pago.cod_inmueble || '---'}</span>
                  </div>
                  <div className="border-b border-r border-slate-100 px-3 py-2 col-span-2">
                    <span className="text-[10px] font-bold text-slate-500 uppercase block">Nombre / Razón Social</span>
                    <span className="font-bold text-slate-900 text-base">{inmueble?.contribuyente || pago.contribuyente || '---'}</span>
                  </div>
                  <div className="border-b border-r border-slate-100 px-3 py-2 col-span-2">
                    <span className="text-[10px] font-bold text-slate-500 uppercase block">Actividad / Inmueble</span>
                    <span className="text-slate-700">{cleanClasificacionActividad(inmueble?.actividad_principal || inmueble?.clasificacion || '') || 'Servicio de Aseo Urbano'}</span>
                  </div>
                  <div className="border-b border-r border-slate-100 px-3 py-2">
                    <span className="text-[10px] font-bold text-slate-500 uppercase block">Teléfono</span>
                    <span className="text-slate-700">{inmueble?.telefono || '---'}</span>
                  </div>
                  <div className="border-b border-slate-100 px-3 py-2">
                    <span className="text-[10px] font-bold text-slate-500 uppercase block">Correo Electrónico</span>
                    <span className="text-slate-700 text-xs">{inmueble?.correo_electronico || inmueble?.correo || '---'}</span>
                  </div>
                  <div className="border-b border-slate-100 px-3 py-2 col-span-2">
                    <span className="text-[10px] font-bold text-slate-500 uppercase block">Dirección del Inmueble</span>
                    <span className="text-slate-700">{inmueble?.direccion || 'Naguanagua, Municipio Naguanagua, Edo. Carabobo'}</span>
                  </div>
                  <div className="border-r border-slate-100 px-3 py-2">
                    <span className="text-[10px] font-bold text-slate-500 uppercase block">Estado</span>
                    <span className={`font-bold ${inmueble?.estado === 'Activo' ? 'text-green-700' : 'text-red-600'}`}>{inmueble?.estado || 'Activo'}</span>
                  </div>
                  <div className="px-3 py-2">
                    <span className="text-[10px] font-bold text-slate-500 uppercase block">Área (Mt²)</span>
                    <span className="text-slate-700">{inmueble?.area_m2 ? inmueble.area_m2 + ' Mt²' : '---'}</span>
                  </div>
                </div>
                {/* Resumen financiero total del contribuyente */}
                <div className="grid grid-cols-3 gap-0 border-t border-slate-200">
                  <div className="bg-red-50 px-3 py-2 text-center border-r border-slate-200">
                    <p className="text-[9px] font-bold text-red-500 uppercase">Deuda Total en Sistema</p>
                    <p className="text-sm font-black text-red-700">Bs. {fmt(inmueble?._deudaTotal || 0)}</p>
                  </div>
                  <div className="bg-green-50 px-3 py-2 text-center border-r border-slate-200">
                    <p className="text-[9px] font-bold text-green-500 uppercase">Saldo a Favor</p>
                    <p className="text-sm font-black text-green-700">Bs. {fmt(inmueble?._saldoFavor || 0)}</p>
                  </div>
                  <div className="bg-blue-50 px-3 py-2 text-center">
                    <p className="text-[9px] font-bold text-blue-500 uppercase">Inmuebles Registrados</p>
                    <p className="text-sm font-black text-blue-700">{inmueble?._todos?.length || 1}</p>
                  </div>
                </div>
              </div>
              <div>
                <div className="bg-slate-200 px-3 py-1.5 font-bold text-sm text-slate-700 text-center uppercase mb-2 rounded">Estado de Cuenta Resumido</div>
                <div className="space-y-1 text-sm px-2">
                  <div className="flex justify-between">
                    <span className="text-blue-600 font-semibold">Periodos Calculados ({pendientes.length}):</span>
                    <span className="font-bold">{pendientes.map(f => { const p = (f.emision || '').split('-'); return p.length >= 2 ? mesesNombre[parseInt(p[1]) - 1] + '-' + p[0] : f.emision; }).join(', ') || '---'}</span>
                  </div>
                  <div className="flex justify-between"><span className="text-blue-600">Monto del Pago Reportado Bs.:</span><span className="font-bold">{fmt(totalDoc)}</span></div>
                  <div className="flex justify-between"><span className="text-slate-600">Total Recibos Pendientes:</span><span className="text-red-600 font-semibold">{fmt(totalPendiente)}</span></div>
                  <div className="flex justify-between"><span className="text-slate-600">Total Recibos Pagadas:</span><span className="text-green-600 font-semibold">{fmt(totalPagado)}</span></div>
                  <div className="flex justify-between"><span className="text-blue-600">Total Exento Bs.:</span><span>{fmt(dExento)}</span></div>
                  <div className="flex justify-between"><span>Base Imponible Bs.:</span><span>{fmt(dImponible)}</span></div>
                  {dMulta > 0 && <div className="flex justify-between"><span>Multas Bs.:</span><span>{fmt(dMulta)}</span></div>}
                  <div className="flex justify-between"><span>IVA completo (16.00%) Bs.:</span><span>{fmt(dIva)}</span></div>
                  {dRet > 0 && (
                    <>
                      <div className="flex justify-between text-amber-700"><span>IVA Retenido 75% (Agente de Retención) Bs.:</span><span className="font-semibold">- {fmt(dRet)}</span></div>
                      <div className="flex justify-between"><span>IVA a Cancelar (25%) Bs.:</span><span>{fmt(dIva - dRet)}</span></div>
                    </>
                  )}
                  <div className="flex justify-between border-t pt-1 mt-1"><span className="font-semibold">Total estado de cuenta Bs.:</span><span className="font-bold">{fmt(desglose ? dBase + dMulta + dIva : totalDoc)}</span></div>
                </div>
              </div>
              <div className="bg-slate-50 border border-slate-300 rounded-lg px-4 py-3 flex justify-between items-center">
                <span className="text-lg font-bold text-slate-800 uppercase">{dRet > 0 ? 'Total a Cancelar (con retención de IVA)' : 'Total a Pagar'}</span>
                <span className="text-xl font-bold text-slate-900">Bs. {fmt(totalDoc)}</span>
              </div>
              <div>
                <div className="bg-slate-200 px-3 py-1.5 font-bold text-sm text-slate-700 text-center uppercase mb-2 rounded">Estado de Cuenta Detallado</div>
                <table className="w-full text-xs border border-slate-200 rounded">
                  <thead className="bg-slate-100">
                    <tr>{['Periodo', 'Inmueble', 'Recoleccion', 'Multa', 'IVA 16%', 'IVA Retenido', 'A Cancelar'].map(h => <th key={h} className="px-3 py-2 text-left">{h}</th>)}</tr>
                  </thead>
                  <tbody>
                    {desglose ? desglose.lineas.map((l, i) => (
                      <tr key={i} className="border-t border-slate-100 hover:bg-slate-50">
                        <td className="px-3 py-2">{l.periodo}</td>
                        <td className="px-3 py-2 font-mono">{l.codigo}</td>
                        <td className="px-3 py-2 text-right">{fmt(l.base)}</td>
                        <td className="px-3 py-2 text-right">{fmt(l.multa)}</td>
                        <td className="px-3 py-2 text-right">{fmt(l.iva)}</td>
                        <td className="px-3 py-2 text-right text-amber-700">{l.retencion > 0 ? `- ${fmt(l.retencion)}` : '0,00'}</td>
                        <td className="px-3 py-2 text-right font-bold">{fmt(l.total)}</td>
                      </tr>
                    )) : pendientes.length > 0 ? pendientes.map((f, i) => {
                      const m = parseFloat(String(f.monto || '0').replace(/[^0-9.]/g, ''));
                      return (
                        <tr key={i} className="border-t border-slate-100 hover:bg-slate-50">
                          <td className="px-3 py-2">{f.emision || '---'}</td>
                          <td className="px-3 py-2">{cleanClasificacionActividad(inmueble?.actividad_principal || '') || 'Servicio de Aseo Urbano'}</td>
                          <td className="px-3 py-2 text-right">{fmt(m)}</td>
                          <td className="px-3 py-2 text-right">0,00</td><td className="px-3 py-2 text-right">0,00</td>
                          <td className="px-3 py-2 text-right">0,00</td><td className="px-3 py-2 text-right font-bold">{fmt(m)}</td>
                        </tr>
                      );
                    }) : <tr><td colSpan={7} className="px-3 py-4 text-center text-slate-400">Sin recibos pendientes</td></tr>}
                  </tbody>
                </table>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="bg-blue-50/70 border border-blue-200 rounded-lg p-3 text-slate-700">
                  <p className="font-bold text-blue-900 mb-1 uppercase text-[11px]">Cuenta Oficial Bancamiga</p>
                  <p><span className="font-semibold">Banco:</span> Bancamiga (0172)</p>
                  <p><span className="font-semibold">Tipo:</span> Cuenta Corriente</p>
                  <p><span className="font-semibold">Cta:</span> <span className="font-mono font-bold text-slate-900">01720110711101340717</span></p>
                  <p className="mt-1">Titular: <strong>IAMEC BANCAMIGA</strong></p>
                  <p className="text-[11px] text-slate-500">R.I.F.: <strong>G-200086149</strong></p>
                </div>
                <div className="bg-emerald-50/70 border border-emerald-200 rounded-lg p-3 text-slate-700">
                  <p className="font-bold text-emerald-900 mb-1 uppercase text-[11px]">Cuenta Oficial Banesco</p>
                  <p><span className="font-semibold">Banco:</span> Banesco (0134)</p>
                  <p><span className="font-semibold">Tipo:</span> Cuenta Corriente</p>
                  <p><span className="font-semibold">Cta:</span> <span className="font-mono font-bold text-slate-900">01341089590001008636</span></p>
                  <p className="mt-1">Titular: <strong>INST. SOC. MUN. PARA EL AMBIENTE</strong></p>
                  <p className="text-[11px] text-slate-500">R.I.F.: <strong>G-200086149</strong></p>
                </div>
              </div>
            </>
          )}
        </div>
        <div className="flex justify-end gap-3 px-6 pb-4">
          <button onClick={() => window.print()} className="px-5 py-2 bg-blue-600 text-white hover:bg-blue-700 rounded font-semibold text-sm">Imprimir</button>
          <button onClick={onClose} className="px-5 py-2 border border-red-400 text-red-600 hover:bg-red-50 rounded font-semibold text-sm flex items-center gap-2"><X size={14} /> Cerrar</button>
        </div>
      </div>
    </div>
  );
}

// ─── MODAL CONCILIACION ──────────────────────────────────
function ModalConciliacion({ pago, onClose, onSuccess }: { pago: Pago; onClose: () => void; onSuccess: (updatedPago?: Partial<Pago>) => void }) {
  const det = parseDetalles(pago.detalles);
  const desglose = (() => {
    try { return typeof det.desglose === 'string' ? JSON.parse(det.desglose) : det.desglose; } catch { return null; }
  })();
  const dRet = desglose ? desglose.lineas.reduce((s: any, l: any) => s + (l.retencion || 0), 0) : 0;

  // Información del contribuyente cargada desde Supabase (solo lectura)
  const [contribInfo, setContribInfo] = useState<any>(null);
  const [loadingContrib, setLoadingContrib] = useState(true);

  // Normalizar monto reportado (priorizar el monto real de la transferencia en pagos_agregados cuando exista)
  const paCoincidente = Array.isArray(det.pagos_agregados)
    ? det.pagos_agregados.find((pa: any) => String(pa?.referencia || '').trim() === String(pago.referencia || '').trim() && Number(pa?.monto) > 0)
    : null;
  const montoReportadoBase = typeof pago.monto === 'number'
    ? pago.monto
    : parseLocalFloat(pago.monto);
  const montoReportadoNum = (paCoincidente && (!Array.isArray(det.pagos_agregados) || det.pagos_agregados.length === 1) && Number(paCoincidente.monto) > montoReportadoBase)
    ? Math.round(Number(paCoincidente.monto) * 100) / 100
    : montoReportadoBase;

  const [estatus, setEstatus] = useState<string>(
    ['Aprobado', 'Rechazado', 'Con Diferencia'].includes(pago.estado || '')
      ? (pago.estado || 'Aprobado')
      : 'Aprobado'
  );
  // Monto conciliado: auto-fill segun estatus
  const montoConciliadoInicialNum = (() => {
    const mc = det.monto_conciliado ? parseLocalFloat(det.monto_conciliado) : 0;
    if (mc > 0 && mc >= montoReportadoNum) return mc;
    return montoReportadoNum;
  })();
  const [montoConciliado, setMontoConciliado] = useState<string>(
    formatLocalNumberInput(montoConciliadoInicialNum.toFixed(2).replace('.', ','))
  );
  const [tipoPagoEdit, setTipoPagoEdit] = useState(pago.tipo || 'Transferencia');
  const [bancoEmisor, setBancoEmisor] = useState(() =>
    normalizarBancoOficial(
      pago.banco ||
      det.banco_emisor ||
      det.banco ||
      det.pagos_agregados?.[0]?.banco ||
      det.formasPago?.[0]?.banco ||
      ''
    )
  );
  const [bancoReceptor, setBancoReceptor] = useState(pago.banco_destino || det.banco_destino || det.banco_receptor || '');
  const [referenciaOrigen, setReferenciaOrigen] = useState(pago.referencia || '');
  const [correoResponsable, setCorreoResponsable] = useState(det.correo || '');
  const [telefonoResponsable, setTelefonoResponsable] = useState(det.telefono || '');
  const hoyCaracasStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Caracas' }).format(new Date());
  const rawTxDet = det.fecha_transaccion ? normalizarFechaYMD(det.fecha_transaccion) : '';
  const rawBancoDet = det.fecha_banco ? normalizarFechaYMD(det.fecha_banco) : '';
  const rawIngresoCajaDet = det.fecha_ingreso_caja ? normalizarFechaYMD(det.fecha_ingreso_caja) : '';
  const createdYmdModal = pago.created_at ? normalizarFechaYMD(pago.created_at) : '';
  // Si el pago fue registrado en Caja sin fecha_banco explícita y puso la fecha del depósito (anterior) en fecha_transaccion
  // mientras fecha_ingreso_caja tiene la fecha de registro en Caja, mapear correctamente:
  // Fecha Transacción = fecha de ingreso a Caja / registro, y Fecha en Banco = fecha del depósito / comprobante bancario.
  const esInvertidoDeCaja = Boolean(
    !rawBancoDet &&
    rawIngresoCajaDet &&
    rawTxDet &&
    rawTxDet !== rawIngresoCajaDet
  );
  const fechaInicialTx = esInvertidoDeCaja
    ? rawIngresoCajaDet
    : (rawTxDet || rawIngresoCajaDet || createdYmdModal || hoyCaracasStr);
  const fechaInicialBanco = esInvertidoDeCaja
    ? rawTxDet
    : (rawBancoDet || fechaTransaccionDe(det, pago.created_at, pago.referencia) || hoyCaracasStr);
  const [fechaTransaccion, setFechaTransaccion] = useState(fechaInicialTx);
  const [fechaBanco, setFechaBanco] = useState(fechaInicialBanco);
  const [enviarCorreo, setEnviarCorreo] = useState(false);
  const [observaciones, setObservaciones] = useState(det.observaciones || '');
  const [cajeroOperador, setCajeroOperador] = useState(det.cajero || det.caja || det.usuario || '');
  const [isProcessing, setIsProcessing] = useState(false);
  const [showComp, setShowComp] = useState(false);
  const [showEdo, setShowEdo] = useState(false);
  // Tasa BCV (tasa actual por defecto; editable únicamente en convenios de pago)
  const esPagoConvenio = Boolean(
    (Array.isArray(det.conveniosIds) && det.conveniosIds.length > 0) ||
    (Array.isArray(det.cuotas) && det.cuotas.length > 0)
  );
  const tasaOriginal = Number(det.tasa_bcv_original || det.recibo_caja?.[0]?.tasaBcv || det.tasa_bcv_aplicada || det.tasa_bcv || 0) || 0;
  const [tasaCustom, setTasaCustom] = useState<string>(tasaOriginal ? tasaOriginal.toFixed(2) : '');
  useEffect(() => {
    if (tasaOriginal > 0) return;
    fetch('/api/bcv')
      .then(r => r.json())
      .then(d => {
        if (d?.tcmmv && !tasaOriginal) {
          setTasaCustom(Number(d.tcmmv).toFixed(2));
        }
      })
      .catch(() => { });
  }, [tasaOriginal]);
  const [facturasParaConciliar, setFacturasParaConciliar] = useState<any[]>([]);
  const [pagosVinculados, setPagosVinculados] = useState<any[]>([]);
  const [cargandoVinculados, setCargandoVinculados] = useState(false);
  const [conciliarTodoElGrupo, setConciliarTodoElGrupo] = useState(true);

  const bancosVenezuela = LISTA_BANCOS;

  // Cargar pagos vinculados / transferencias adicionales del mismo grupo o factura
  useEffect(() => {
    let cancel = false;
    (async () => {
      try {
        setCargandoVinculados(true);
        const esVinculoAutoFalso = Boolean(det.vinculado_a_referencia) && !pago.grupo_pago;
        const effectivePrincipalId = esVinculoAutoFalso ? null : det.pago_principal_id;
        const mainId = effectivePrincipalId || (pago.grupo_pago && typeof pago.grupo_pago === 'string' && pago.grupo_pago !== pago.id ? pago.grupo_pago : pago.id);
        if (!effectivePrincipalId && !pago.grupo_pago) {
          if (!cancel) setPagosVinculados([]);
          return;
        }
        const orParts = [
          `id.eq.${mainId}`,
          `grupo_pago.eq.${mainId}`,
          `detalles->>pago_principal_id.eq.${mainId}`
        ];
        if (pago.grupo_pago && typeof pago.grupo_pago === 'string') {
          orParts.push(`grupo_pago.eq.${pago.grupo_pago}`);
        }
        const { data, error } = await supabase
          .from('pagos_reportados')
          .select('*')
          .or(orParts.join(','));

        const filterValidLinked = (rows: any[]) => {
          const isCurrentRejected = ['Rechazado', 'Anulado', 'Reversado'].includes(String(pago.estado || ''));
          return (rows || []).filter((r: any) => {
            if (r.id === pago.id) return true;
            if (!isCurrentRejected && (['Rechazado', 'Anulado', 'Reversado'].includes(String(r.estado || '')) || String(r.referencia || '').startsWith('RECH-'))) {
              return false;
            }
            const rd = typeof r.detalles === 'string' ? (() => { try { return JSON.parse(r.detalles); } catch { return {}; } })() : (r.detalles || {});
            if (Boolean(rd.vinculado_a_referencia) && !r.grupo_pago) return false;
            return true;
          });
        };

        if (error) {
          console.warn('Error fetching pagos vinculados via OR:', error);
          // Fallback con consulta directa por grupo_pago
          if (pago.grupo_pago) {
            const { data: dFallback } = await supabase
              .from('pagos_reportados')
              .select('*')
              .eq('grupo_pago', pago.grupo_pago);
            const validFallback = filterValidLinked(dFallback || []);
            if (!cancel && validFallback.length > 1) {
              setPagosVinculados(validFallback);
              return;
            }
          }
        }

        const validData = filterValidLinked(data || []);
        if (!cancel && validData.length > 1) {
          setPagosVinculados(validData);
        } else if (!cancel) {
          setPagosVinculados([]);
        }
      } catch (e) {
        console.error('Error fetching pagos vinculados:', e);
      } finally {
        if (!cancel) setCargandoVinculados(false);
      }
    })();
    return () => { cancel = true; };
  }, [pago.id, det.pago_principal_id, pago.grupo_pago]);

  // Cargar TODA la info del contribuyente desde inmuebles
  useEffect(() => {
    (async () => {
      setLoadingContrib(true);
      try {
        const esCondo = det.modulo === 'condominios' || (pago as any).modulo === 'condominios' || !!det.es_condominio || !!det.condominio;
        const condoCod = det.condominio?.codigo || det.codigo_condominio || det.codigo_inmueble || det.cod_inmueble || pago.cod_inmueble;

        // Detectar si el pago corresponde a un local/unidad individual dentro del condominio o contribuyente
        const recibosCodesModal: string[] = [];
        if (Array.isArray(det.recibos)) {
          for (const r of det.recibos) {
            const m = String(r).match(/(?:RECIB-HIST|dummy-hist|CM|RECIB|MULTA)-([A-Z0-9_-]+)/i);
            if (m && m[1]) {
              const c = m[1].toUpperCase().split('-')[0];
              if (c && !recibosCodesModal.includes(c)) recibosCodesModal.push(c);
            }
          }
        }

        const unidadCod = det.condominio?.lineas?.[0]?.inmueble
          || (recibosCodesModal.length > 0 ? recibosCodesModal[0] : null)
          || (det.inmueble && det.inmueble !== condoCod ? det.inmueble : null)
          || (det.cod_inmueble && det.cod_inmueble !== condoCod ? det.cod_inmueble : null)
          || (det.codigo_inmueble && det.codigo_inmueble !== condoCod ? det.codigo_inmueble : null)
          || pago.cod_inmueble;

        const lineasCondo = Array.isArray(det.condominio?.lineas) ? det.condominio.lineas : [];
        const tieneMultiplesLineas = lineasCondo.length > 1;
        const esModoCondo = (det.modo === 'CONDOMINIO') || (!det.modo && (det.isCondominio === true || det.es_condominio === true) && !unidadCod);

        const idPagoLimpio = (pago.identidad || '').replace(/-/g, '').trim().toUpperCase();
        const idCondoLimpio = (det.condominio?.identidad || '').replace(/-/g, '').trim().toUpperCase();

        const esModoCondoExplicito = det.modo === 'CONDOMINIO' || ['completo', 'abono_locales', 'total', 'abono'].includes(String(det.modalidad_cobro || det.condominio_modo || '').toLowerCase());
        const esPagoUnidadIndividual = !esModoCondoExplicito && (
          det.modo === 'CONTRIBUYENTE' ||
          String(det.condominio_modo || '').toLowerCase() === 'local' ||
          String(det.condominio?.modalidad || '').toUpperCase() === 'INDIVIDUAL' ||
          (!tieneMultiplesLineas && !!unidadCod && unidadCod !== condoCod) ||
          (!!idCondoLimpio && !!idPagoLimpio && idPagoLimpio !== idCondoLimpio)
        );

        if (esCondo && condoCod && !esPagoUnidadIndividual) {
          let { data: condoRecord } = await supabase
            .from('condominios')
            .select('*')
            .eq('codigo', condoCod)
            .maybeSingle();

          // Si no está en la tabla `condominios`, buscar en `inmuebles` donde se gestionan los condominios
          if (!condoRecord) {
            const { data: condoInm } = await supabase
              .from('inmuebles')
              .select('*')
              .eq('inmueble', condoCod)
              .maybeSingle();
            if (condoInm) {
              condoRecord = {
                nombre: condoInm.contribuyente,
                codigo: condoInm.inmueble,
                identidad: condoInm.identidad,
                direccion: condoInm.direccion,
                telefono: condoInm.telefono,
                correo: condoInm.correo_electronico,
                tipo: condoInm.tipo || 'Comercial',
                estado: condoInm.estado || 'Activo',
                cant_declarada: condoInm.cant_inmuebles || 1,
              };
            }
          }

          const { data: inmsCondo } = await supabase
            .from('inmuebles')
            .select('saldo_favor_bs')
            .or(`inmueble.eq.${condoCod},identidad.eq.${condoRecord?.identidad || pago.identidad}`);

          const saldoFavorTotal = (inmsCondo || []).reduce((acc: number, i: any) => acc + (parseFloat(i.saldo_favor_bs || '0') || 0), 0);

          if (condoRecord) {
            setContribInfo({
              contribuyente: condoRecord.nombre,
              inmueble: condoRecord.codigo,
              cod_cont: condoRecord.codigo,
              identidad: condoRecord.identidad,
              direccion: condoRecord.direccion,
              telefono: condoRecord.telefono,
              correo_electronico: condoRecord.correo,
              actividad_principal: `Condominio ${condoRecord.tipo || 'Comercial'}`,
              estado: condoRecord.estado || 'Activo',
              _deudaTotal: 0,
              _saldoFavor: saldoFavorTotal,
              _totalInmuebles: condoRecord.cant_declarada || 1,
              _esCondominio: true,
            });
            if (condoRecord.correo) setCorreoResponsable(condoRecord.correo);
            if (condoRecord.telefono) setTelefonoResponsable(condoRecord.telefono);
            setLoadingContrib(false);
            return;
          }
        }

        const idLimpio = (pago.identidad || '').replace(/-/g, '').trim();
        const idConGuion = idLimpio.length > 1 ? idLimpio.charAt(0) + '-' + idLimpio.slice(1) : idLimpio;
        const detCod = extraerCodigoInmueblePago(pago, det, condoCod) || String(unidadCod || '').split(',')[0].trim().toUpperCase();

        let orFilter = `identidad.eq.${pago.identidad},identidad.eq.${idLimpio},identidad.eq.${idConGuion}`;
        if (detCod) orFilter += `,inmueble.eq.${detCod}`;

        const { data: inms } = await supabase
          .from('inmuebles')
          .select('*')
          .or(orFilter);

        // Buscar el inmueble que coincide con el cod_inmueble del pago priorizando activos sobre eliminados
        let inm = null;
        if (inms && inms.length > 0) {
          const inmsOrd = [
            ...inms.filter((i: any) => !esEstadoInmuebleInactivo(i.estado)),
            ...inms.filter((i: any) => esEstadoInmuebleInactivo(i.estado)),
          ];
          if (detCod) {
            inm = inmsOrd.find((i: any) =>
              String(i.inmueble || '').trim().toUpperCase() === detCod ||
              String(i.cod_cont || '').trim().toUpperCase() === detCod ||
              String(i.cod_cont || '').replace(/-/g, '').trim().toUpperCase() === detCod.replace(/-/g, '')
            ) || inmsOrd[0];
          } else {
            inm = inmsOrd[0];
          }
        }

        if (inm) {
          // Calcular deuda total de todos sus inmuebles
          // Sumar las recibos pendientes
          let deudaTotal = 0;
          try {
            const { data: facs } = await supabase
              .from('facturas')
              .select('monto')
              .or(`identidad.eq.${pago.identidad},identidad.eq.${idLimpio}`)
              .in('estado', ['Pendiente', 'Por Verificar']);
            if (facs) {
              deudaTotal = facs.reduce((a, f) => a + (parseFloat(String(f.monto || '0').replace(/[^0-9.]/g, '')) || 0), 0);
            }
          } catch (e) { }
          const saldoFavor = (inms || []).reduce((acc: number, i: any) => {
            return acc + (parseFloat(i.saldo_favor_bs || '0') || 0);
          }, 0);
          setContribInfo({
            ...inm,
            _deudaTotal: deudaTotal,
            _saldoFavor: saldoFavor,
            _totalInmuebles: (inms || []).length,
            _todosInmuebles: inms || [],
          });
          if (!correoResponsable && (inm.correo_electronico || inm.correo)) {
            setCorreoResponsable(inm.correo_electronico || inm.correo);
          }
          if (!telefonoResponsable && inm.telefono) setTelefonoResponsable(inm.telefono);
        } else {
          // Fallback: buscar recibo por identidad para obtener nombre
          const { data: fac } = await supabase
            .from('facturas')
            .select('contribuyente, identidad')
            .eq('identidad', pago.identidad)
            .limit(1)
            .maybeSingle();
          if (fac) {
            setContribInfo({ contribuyente: fac.contribuyente, identidad: fac.identidad, _fallback: true });
          } else if (det.contribuyente || det.recibo_caja?.[0]?.razonSocial) {
            setContribInfo({
              contribuyente: det.contribuyente || det.recibo_caja?.[0]?.razonSocial,
              inmueble: detCod || pago.cod_inmueble,
              identidad: pago.identidad,
              _fallback: true
            });
          }
        }
      } catch (e) { console.error('[Conciliacion] Error cargando contribuyente:', e); }
      setLoadingContrib(false);
    })();
  }, [pago.id, pago.identidad, det.condominio?.codigo]);

  // Cargar recibos de los recibos seleccionados para recalculo con nueva tasa
  const recibosParaCalc: string[] = det.recibos || [];
  useEffect(() => {
    if (recibosParaCalc.length === 0) return;
    (async () => {
      const { data: facs } = await supabase.from('facturas')
        .select('referencia, monto, emision, mmv_mes, cant_inmuebles')
        .in('referencia', recibosParaCalc);
      setFacturasParaConciliar(facs || []);
    })();
  }, []);

  // Recalcular deuda cuando cambia la tasa
  const tasaNum = parseFloat(tasaCustom) || 0;
  const tasaCambio = tasaOriginal > 0 && tasaNum > 0 ? tasaNum / tasaOriginal : 1;
  const deudaRecalculada = facturasParaConciliar.length > 0 && tasaNum > 0 && tasaOriginal > 0
    ? facturasParaConciliar.reduce((sum, f) => {
      const montoOriginal = parseFloat(f.monto || '0');
      return sum + parseFloat((montoOriginal * tasaCambio).toFixed(2));
    }, 0)
    : 0;
  const hayRecalculo = tasaNum > 0 && tasaOriginal > 0 && Math.abs(tasaNum - tasaOriginal) > 0.01;

  // Auto-fill monto conciliado cuando cambia estatus
  const handleEstatusChange = (val: string) => {
    setEstatus(val);
    if (val === 'Aprobado') {
      // Auto-llenar con el monto reportado
      setMontoConciliado(formatLocalNumberInput(montoReportadoNum.toFixed(2).replace('.', ',')));
    } else if (val === 'Rechazado') {
      setMontoConciliado('0,00');
    }
    // 'Con Diferencia' → el usuario ingresa manualmente el monto de diferencia
  };

  const recibos: string[] = det.recibos || [];
  const periodos = (() => {
    const detConFallback = (!Array.isArray(det.deuda_previa) || det.deuda_previa.length === 0) && contribInfo?.inmueble
      ? {
        ...det,
        deuda_previa_at: new Date().toISOString(),
        deuda_previa: [{
          inmueble: contribInfo.inmueble,
          meses_deuda: Number(contribInfo.meses_deuda) || recibos.filter((r: string) => /RECIB-HIST-|CM-/i.test(String(r))).length || 1,
          multa_bs: Number(contribInfo.multa_bs) || 0,
        }]
      }
      : det;
    const resuelto = resolverPeriodoFactura(pago, detConFallback);
    if (resuelto && resuelto !== 'Servicio de Aseo Urbano Comercial') return resuelto;
    return det.periodos || (recibos.length > 0 ? recibos.join(' | ') : '---');
  })();
  // Vars usadas tanto en handleConciliar como en el render
  const montoConciliadoNum = parseLocalFloat(montoConciliado);

  const montoRetencionDoc = parseFloat(String(det.monto_retencion_iva || det.retencion_iva || dRet || 0)) || 0;
  const tieneRetencion = Boolean(det.es_retencion || det.agente_retencion || det.es_agente_retencion || montoRetencionDoc > 0);

  // Si es un pago repartido (grupo_pago con partes > 1) y el monto en pantalla es el total del depósito grupal, usar monto_total del grupo
  const totalGrupoRepartido = (det.grupo_pago?.partes > 1 && Number(det.grupo_pago?.monto_total) > 0)
    ? Number(det.grupo_pago.monto_total)
    : 0;
  const usaTotalGrupoRepartido = totalGrupoRepartido > 0 && Math.max(montoReportadoNum, montoConciliadoNum) >= totalGrupoRepartido - 1;

  // Total Documento (monto bruto de la deuda/factura seleccionada en Caja)
  const totalDocumentoCalc = (() => {
    if (usaTotalGrupoRepartido) return totalGrupoRepartido;
    const targetRef = montoConciliadoNum > 0 ? montoConciliadoNum : montoReportadoNum;
    if (det.monto_factura && Number(det.monto_factura) > 0) {
      const mf = Number(det.monto_factura);
      if (!tieneRetencion && targetRef > 0 && Math.abs(targetRef - mf) <= 0.05) return targetRef;
      return mf;
    }
    if (det.total_seleccionado && Number(det.total_seleccionado) > 0) {
      const ts = Number(det.total_seleccionado);
      if (!tieneRetencion && targetRef > 0 && Math.abs(targetRef - ts) <= 0.05) return targetRef;
      return ts;
    }
    if (tieneRetencion && montoRetencionDoc > 0) return Math.round((montoReportadoNum + montoRetencionDoc) * 100) / 100;
    return targetRef || montoReportadoNum;
  })();

  // IVA Total de la operación
  const ivaTotalDoc = (() => {
    if (det.recibo_caja?.[0]?.iva !== undefined && Number(det.recibo_caja[0].iva) > 0) return Number(det.recibo_caja[0].iva);
    if (det.iva_total && Number(det.iva_total) > 0) return Number(det.iva_total);
    if (montoRetencionDoc > 0) return Math.round((montoRetencionDoc / 0.75) * 100) / 100;
    return 0;
  })();

  // Total a Pagar / Cobrado en Caja: exactamente igual a lo cobrado en Caja
  const esAbonoOCompletado = Boolean(
    det.es_abono ||
    det.abono_completado ||
    det.completado_con_pago_id ||
    (Number(det.monto_abonado) > 0 && Number(det.monto_abonado) < Number(det.monto_factura || det.total_seleccionado || 0)) ||
    Number(det.abono_previo_descontado) > 0
  );
  const totalAPagarCalc = (() => {
    if (usaTotalGrupoRepartido) return totalGrupoRepartido;
    const targetRef = montoConciliadoNum > 0 ? montoConciliadoNum : montoReportadoNum;
    if (esAbonoOCompletado) return montoReportadoNum;
    if (det.monto_factura && Number(det.monto_factura) > 0) {
      const mfNeto = Math.max(0, Math.round((Number(det.monto_factura) - montoRetencionDoc) * 100) / 100);
      if (targetRef > 0 && Math.abs(targetRef - mfNeto) <= 0.05) return targetRef;
      return mfNeto;
    }
    if (det.total_seleccionado && Number(det.total_seleccionado) > 0) {
      const tsNeto = Math.max(0, Math.round((Number(det.total_seleccionado) - montoRetencionDoc) * 100) / 100);
      if (targetRef > 0 && Math.abs(targetRef - tsNeto) <= 0.05) return targetRef;
      return tsNeto;
    }
    if (det.monto_neto_factura && Number(det.monto_neto_factura) > 0) {
      const mn = Number(det.monto_neto_factura);
      if (targetRef > 0 && Math.abs(targetRef - mn) <= 0.05) return targetRef;
      return mn;
    }
    return targetRef || montoReportadoNum;
  })();

  // Saldo a Favor / Nota de Crédito previa aplicada en la operación
  const saldoFavorUsado = (() => {
    let s = parseFloat(String(det.saldo_usado || det.saldo_favor_usado || det.descuentoSaldoFavor || det.saldo_aplicado || 0)) || 0;
    if (s <= 0 && Array.isArray(det.pagos_agregados)) {
      const pSF = det.pagos_agregados.find((pa: any) =>
        String(pa.metodo || pa.tipo || '').toLowerCase().includes('saldo') ||
        String(pa.referencia || '').toLowerCase().includes('saldo')
      );
      if (pSF && parseFloat(String(pSF.monto || 0)) > 0) {
        s = parseFloat(String(pSF.monto || 0));
      }
    }
    if (s <= 0 && Array.isArray(det.formasPago)) {
      const fSF = det.formasPago.find((fp: any) =>
        String(fp.descripcion || fp.metodo || '').toLowerCase().includes('saldo') ||
        String(fp.referencia || '').toLowerCase().includes('saldo')
      );
      if (fSF && parseFloat(String(fSF.monto || 0)) > 0) {
        s = parseFloat(String(fSF.monto || 0));
      }
    }
    return Math.round(s * 100) / 100;
  })();

  // Detectar si esta fila es parte de un pago múltiple / fraccionado
  const esMultiPago = Boolean(
    pagosVinculados.length > 1 ||
    pago.grupo_pago ||
    (!det.vinculado_a_referencia && (det.pago_principal_id || det.es_pago_adicional)) ||
    (Array.isArray(det.pagos_agregados) && det.pagos_agregados.length > 1)
  );

  // Total combinado de transferencias bancarias vinculadas
  const totalTransferenciasVinculadas = pagosVinculados.length > 1
    ? Math.round(pagosVinculados.reduce((acc, p) => acc + (parseFloat(String(p.monto || '0')) || 0), 0) * 100) / 100
    : (Array.isArray(det.pagos_agregados)
      ? Math.round(det.pagos_agregados.filter((pa: any) => !String(pa.metodo || pa.tipo || '').toLowerCase().includes('saldo')).reduce((acc: number, pa: any) => acc + (parseFloat(String(pa.monto || 0)) || 0), 0) * 100) / 100
      : montoReportadoNum);

  // Deuda neta que debe ser pagada mediante bancos (restando nota de crédito y retención)
  const totalBancosRequerido = Math.max(0, Math.round((totalAPagarCalc - saldoFavorUsado) * 100) / 100);

  // Validación de falta por pagar considerando si se concilia individualmente o en grupo
  const faltaPorPagarIndividual = Math.round((montoReportadoNum - montoConciliadoNum) * 100) / 100;
  const faltaPorPagarGrupo = Math.round((totalBancosRequerido - totalTransferenciasVinculadas) * 100) / 100;

  // Está insuficiente sólo si:
  // - En modo individual: el monto digitado es menor al de esta transferencia (faltaPorPagarIndividual > 0.05)
  // - O si no es multi-pago: el monto digitado no cubre la deuda neta bancaria (totalBancosRequerido - montoConciliadoNum > 0.05)
  // - O en conciliarTodoElGrupo: la suma de todas las transferencias no cubre la deuda neta bancaria (faltaPorPagarGrupo > 0.05)
  const esMontoInsuficiente = (() => {
    if (pago.estado === 'Aprobado' && montoConciliadoNum > 0) return false;
    if (esAbonoOCompletado) return faltaPorPagarIndividual > 0.05;
    if (esMultiPago) {
      if (conciliarTodoElGrupo && pagosVinculados.length > 1) {
        return faltaPorPagarGrupo > 0.05;
      }
      return faltaPorPagarIndividual > 0.05;
    }
    return (totalBancosRequerido - montoConciliadoNum) > 0.05;
  })();

  const deudaTotalContrib = (() => {
    const dContrib = contribInfo?._deudaTotal ? parseLocalFloat(contribInfo._deudaTotal) : 0;
    if (dContrib > 0) return Math.round((totalAPagarCalc + dContrib) * 100) / 100;
    return totalAPagarCalc;
  })();

  const handleConciliar = async () => {
    // Candado 1: Prohibir rechazar en Conciliación un pago que ya tenga una Factura Fiscal SENIAT activa sin Nota de Crédito
    if (estatus === 'Rechazado') {
      const fdCheck = det?.factura_digital;
      const tieneFacturaVigente = Boolean(
        fdCheck &&
        (fdCheck.emitida || fdCheck.numero_documento || fdCheck.numero_control) &&
        !fdCheck.anulada &&
        !fdCheck.nota_credito &&
        !det?.nota_credito_digital
      );
      if (tieneFacturaVigente) {
        alert(
          `⛔ OPERACIÓN BLOQUEADA POR SEGURIDAD FISCAL:\n\n` +
          `Este pago ya posee la Factura Fiscal SENIAT Nº ${fdCheck.numero_documento || fdCheck.numero_control} activa.\n` +
          `No se puede marcar como "Rechazado" un pago con factura fiscal vigente.`
        );
        return;
      }
      if (!observaciones || observaciones.trim().length < 4) {
        alert('⛔ Para rechazar un pago es obligatorio escribir el motivo exacto del rechazo en Observaciones.');
        return;
      }
    }

    // Candado 2: Exigir exactamente 8 dígitos numéricos (mínimo 8 y máximo 8, correspondientes a los últimos 8 dígitos del estado de cuenta)
    const tipoCheckRef = String(tipoPagoEdit || pago.tipo || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
    const esSaldoONotaConcil = tipoCheckRef.includes('SALDO') || tipoCheckRef.includes('NOTA DE CREDITO') || tipoCheckRef.includes('RETENCION');
    let refNormalizadaConcil = String((referenciaOrigen || '').trim() || pago.referencia || '').trim();
    if (estatus === 'Aprobado' && !esSaldoONotaConcil) {
      const sufijoMatch = refNormalizadaConcil.match(/(-\d+)(\s*\(\+[^)]*\))?$/);
      const plusOnlyMatch = !sufijoMatch ? refNormalizadaConcil.match(/(\s*\(\+[^)]*\))$/) : null;
      const baseSoloDig = refNormalizadaConcil
        .replace(/\s*\(\+[^)]*\)/g, '')
        .split('-')[0]
        .replace(/\D/g, '');
      const base8 = baseSoloDig.length > 8 ? baseSoloDig.slice(-8) : baseSoloDig;
      if (base8.length !== 8) {
        alert(
          `⛔ REFERENCIA INVÁLIDA:\n\n` +
          `La referencia bancaria debe tener exactamente 8 dígitos numéricos (mínimo 8 y máximo 8) y coincidir con los últimos 8 dígitos del estado de cuenta.\n` +
          `(Si en el banco tiene menos de 8 dígitos, complétela con ceros adelante: ej. 00229197).`
        );
        return;
      }
      refNormalizadaConcil = `${base8}${sufijoMatch ? `${sufijoMatch[1]}${sufijoMatch[2] || ''}` : (plusOnlyMatch ? plusOnlyMatch[1] : '')}`;
      if (refNormalizadaConcil !== referenciaOrigen) {
        setReferenciaOrigen(refNormalizadaConcil);
      }
    }

    // Validación estricta: No permitir conciliar como 'Aprobado' si falta monto por pagar
    if (estatus === 'Aprobado' && esMontoInsuficiente) {
      const faltaTexto = esMultiPago && (!conciliarTodoElGrupo || pagosVinculados.length <= 1)
        ? `Falta por pagar para esta transferencia: Bs. ${fmt(faltaPorPagarIndividual)}`
        : `Falta por cubrir de la deuda neta bancaria: Bs. ${fmt(Math.max(faltaPorPagarGrupo, totalBancosRequerido - montoConciliadoNum))}`;

      alert(
        `⛔ NO SE PUEDE CONCILIAR:\n\nEl monto conciliado (Bs. ${fmt(montoConciliadoNum)}) no cubre lo requerido.\n${faltaTexto}.\n\nPara aprobar un pago parcial, use el estatus "Con Diferencia" o regístrelo como abono formal.`
      );
      return;
    }

    setIsProcessing(true);
    try {
      const tasaParaGuardar = parseFloat(tasaCustom) || tasaOriginal || Number(det.tasa_bcv_aplicada) || 0;
      const cajeroStr = (typeof window !== 'undefined' ? localStorage.getItem('adminUser') : null) || 'Administrador';
      const letraStr = (typeof window !== 'undefined' ? localStorage.getItem('adminLetra') : null);
      const current_analista = letraStr && cajeroStr !== 'Administrador' ? `${letraStr}-${cajeroStr}` : cajeroStr;

      const updatedDet = {
        ...det,
        analista: det.analista || det.cajero || det.caja || cajeroOperador.trim() || current_analista,
        correo: correoResponsable,
        telefono: telefonoResponsable,
        fecha_transaccion: fechaTransaccion,
        fecha_banco: fechaBanco,
        monto_conciliado: montoConciliadoNum > 0 ? montoConciliadoNum.toFixed(2) : '0.00',
        observaciones,
        enviar_correo: enviarCorreo,
        cod_inmueble: det.cod_inmueble || pago.cod_inmueble || contribInfo?.codigo,
        cajero: cajeroOperador.trim() || det.cajero || undefined,
        caja: cajeroOperador.trim() || det.caja || undefined,
        banco_destino: bancoReceptor,
        tasa_bcv: tasaParaGuardar,
        tasa_bcv_conciliacion: tasaParaGuardar,
        tasa_bcv_original: tasaOriginal || undefined,
      };

      if (estatus === 'Rechazado') {
        // Rechazado: conservar metadatos si ya se emitió o anuló una factura fiscal SENIAT
        const existingFd = (updatedDet as any).factura_digital;
        const hasEmittedOrAnnulledInvoice = existingFd && (
          existingFd.emitida === true ||
          existingFd.anulada === true ||
          Boolean(existingFd.numero_control) ||
          Boolean(existingFd.numero_documento) ||
          Boolean(existingFd.nota_credito)
        );
        if (hasEmittedOrAnnulledInvoice) {
          (updatedDet as any).factura_digital = {
            ...existingFd,
            pendiente: false,
            rechazada: true,
            rechazada_at: new Date().toISOString()
          };
        } else {
          delete (updatedDet as any).factura_digital;
          (updatedDet as any).factura_digital = {
            emitida: false,
            pendiente: false,
            rechazada: true,
            rechazada_at: new Date().toISOString()
          };
        }
        // Limpiar saldo a favor en el detalle del pago rechazado
        (updatedDet as any).saldo_favor = 0;
        (updatedDet as any).saldo_favor_bs = 0;
        (updatedDet as any).monto_saldo_favor = 0;
        (updatedDet as any).saldo_a_favor_nuevo = 0;
        (updatedDet as any).monto_sobrante = 0;
        (updatedDet as any).saldo_favor_generado = 0;
        (updatedDet as any).saldo_favor_acreditado = false;
        (updatedDet as any).referencia_original = pago.referencia;
      }

      // Si la tasa cambió, actualizar montos de las recibos seleccionadas
      if (estatus === 'Aprobado' && hayRecalculo && facturasParaConciliar.length > 0) {
        const tasaCambioFinal = tasaParaGuardar / (tasaOriginal || tasaParaGuardar);
        for (const fac of facturasParaConciliar) {
          const montoOriginal = parseFloat(fac.monto || '0');
          const nuevoMonto = parseFloat((montoOriginal * tasaCambioFinal).toFixed(2));
          await supabase.from('facturas').update({ monto: nuevoMonto }).eq('referencia', fac.referencia);
        }
      }

      // Snapshot de deuda previa al aprobar para poder restaurar si el operador se equivoca y luego rechaza
      if (estatus === 'Aprobado' && (!updatedDet.deuda_previa || (Array.isArray(updatedDet.deuda_previa) && updatedDet.deuda_previa.length === 0))) {
        try {
          const propCodesSnap = new Set<string>();
          const addSplitCodesSnap = (val: any) => {
            if (!val) return;
            String(val).split(/[,;\s]+/).forEach(tok => {
              const clean = tok.replace(/[^A-Z0-9_-]/gi, '').trim().toUpperCase();
              if (clean && /^(?:URB|AURI|CONDO)/i.test(clean)) propCodesSnap.add(clean);
            });
          };
          recibos.forEach((r: string) => {
            const m = r.match(/(?:RECIB-HIST|dummy-hist|CM|RECIB|MULTA)-([A-Z0-9_-]+?)(?:-M\d+)?$/i);
            if (m && m[1]) propCodesSnap.add(m[1].toUpperCase());
            const mDir = r.match(/(URB\d+|AURI\d+)/i);
            if (mDir && mDir[1]) propCodesSnap.add(mDir[1].toUpperCase());
          });
          addSplitCodesSnap(updatedDet.cod_inmueble);
          addSplitCodesSnap(updatedDet.codigo_inmueble);
          addSplitCodesSnap(updatedDet.inmueble);
          const idVarsSnap = getIdentidadVariantsExact(pago.identidad);
          const orConditionsSnap = propCodesSnap.size > 0
            ? [
              ...Array.from(propCodesSnap).map(c => `inmueble.eq.${c}`),
              ...Array.from(propCodesSnap).map(c => `padre_id.eq.${c}`)
            ]
            : idVarsSnap.map(v => `identidad.eq.${v}`);
          if (orConditionsSnap.length > 0) {
            const { data: inmsFoto } = await supabase.from('inmuebles').select('id, inmueble, meses_deuda, deuda_mmv, multa_bs, deuda_congelada_bs, saldo_favor_bs').or(orConditionsSnap.join(','));
            if (inmsFoto && inmsFoto.length > 0) {
              updatedDet.deuda_previa = inmsFoto;
            }
          }
        } catch (e) { }
      }

      const refFinal = refNormalizadaConcil || (referenciaOrigen || '').trim() || pago.referencia;
      if (refFinal) {
        updatedDet.referencia = refFinal;
        updatedDet.referencia_origen = refFinal;
        if (pago.referencia && pago.referencia !== refFinal && !updatedDet.referencia_original) {
          updatedDet.referencia_original = pago.referencia;
        }
      }
      if (bancoReceptor) {
        updatedDet.banco_destino = bancoReceptor;
        updatedDet.banco_receptor = bancoReceptor;
      }
      const fTxNorm = normalizarFechaYMD(fechaTransaccion);
      const fBancoNorm = normalizarFechaYMD(fechaBanco);
      // Respetar cada fecha de forma independiente (Fecha Transacción y Fecha en Banco)
      const fechaTxConciliada = fTxNorm || fBancoNorm;
      const fechaBancoConciliada = fBancoNorm || fTxNorm;
      if (fechaTxConciliada) {
        updatedDet.fecha_transaccion = fechaTxConciliada;
        if (pago.estado === 'Aprobado' && estatus === 'Aprobado' && !updatedDet.factura_digital?.emitida) {
          updatedDet.fecha_emision_override = fechaTxConciliada;
          if (Array.isArray(updatedDet.correcciones_reporte) && updatedDet.correcciones_reporte.length > 0) {
            updatedDet.correcciones_reporte = updatedDet.correcciones_reporte.map((c: any) => ({
              ...c,
              fecha_nueva: fechaTxConciliada,
            }));
          }
        }
        if (Array.isArray(updatedDet.recibo_caja) && updatedDet.recibo_caja.length > 0 && (!updatedDet.factura_digital?.emitida || (pago.estado === 'Aprobado' && estatus === 'Aprobado'))) {
          updatedDet.recibo_caja = updatedDet.recibo_caja.map((rc: any) => ({
            ...rc,
            fechaEmision: fechaTxConciliada,
            fechaTransaccion: fechaTxConciliada,
          }));
        }
      }
      if (fechaBancoConciliada) {
        updatedDet.fecha_banco = fechaBancoConciliada;
      }

      if (Array.isArray(updatedDet.formasPago) && updatedDet.formasPago.length > 0) {
        const esDeb = /d[eé]bito|punto/i.test(String(tipoPagoEdit || ''));
        const fForma = fechaBancoConciliada || fechaTxConciliada;
        if (updatedDet.formasPago.length === 1) {
          updatedDet.formasPago = [{
            ...updatedDet.formasPago[0],
            ...(fForma ? { fecha: `${fForma}T12:00:00.000Z` } : {}),
            ...(bancoReceptor ? { bancoDestino: bancoReceptor } : {}),
            forma: esDeb ? '05' : '03',
            tipo: esDeb ? 'Debito' : 'Transferencia',
            metodo: esDeb ? 'Debito' : 'Transferencia',
            descripcion: esDeb ? 'TARJETA DE DÉBITO' : 'TRANSFERENCIA BANCARIA',
            banco: bancoEmisor || updatedDet.formasPago[0]?.banco || '',
            referencia: refFinal || updatedDet.formasPago[0]?.referencia || '',
          }];
        } else if (refFinal && fForma) {
          updatedDet.formasPago = updatedDet.formasPago.map((fp: any) =>
            String(fp?.referencia || '').trim() === refFinal
              ? { ...fp, fecha: `${fForma}T12:00:00.000Z`, ...(bancoReceptor ? { bancoDestino: bancoReceptor } : {}) }
              : fp
          );
        }
      }
      if (Array.isArray(updatedDet.pagos_agregados) && updatedDet.pagos_agregados.length > 0) {
        const fPa = fechaBancoConciliada || fechaTxConciliada;
        if (updatedDet.pagos_agregados.length === 1) {
          updatedDet.pagos_agregados = [{
            ...updatedDet.pagos_agregados[0],
            ...(fPa ? { fecha: fPa, fechaTransaccion: fPa } : {}),
            ...(bancoReceptor ? { bancoDestino: bancoReceptor } : {}),
          }];
        } else if (refFinal && fPa) {
          updatedDet.pagos_agregados = updatedDet.pagos_agregados.map((pa: any) =>
            String(pa?.referencia || '').trim() === refFinal
              ? { ...pa, fecha: fPa, fechaTransaccion: fPa, ...(bancoReceptor ? { bancoDestino: bancoReceptor } : {}) }
              : pa
          );
        }
      }

      // Si el pago ya estaba aprobado y se confirma en Aprobado, es una edición de datos / corrección de referencia o fechas
      if (pago.estado === 'Aprobado' && estatus === 'Aprobado') {
        const payloadEdicion: any = {
          tipo: tipoPagoEdit || pago.tipo,
          banco: bancoEmisor,
          referencia: refFinal,
          ...(montoConciliadoNum > 0 ? { monto: montoConciliadoNum } : {}),
          detalles: updatedDet
        };
        await actualizarPago(pago.id, payloadEdicion);
        await logAudit(
          `Pago Editado en Conciliación Bancaria`,
          {
            pago_id: pago.id,
            estatus,
            identidad: pago.identidad,
            contribuyente: contribInfo?.nombre || pago.contribuyente,
            monto_conciliado: montoConciliado,
            referencia_bancaria: refFinal,
            banco_emisor: bancoEmisor,
            banco_receptor: bancoReceptor,
            fecha_transaccion: fechaTxConciliada,
            fecha_banco: fechaBancoConciliada,
            observaciones
          },
          'CONCILIACION',
          'ALTA'
        );
        alert('¡Datos y referencia del pago actualizados exitosamente!');
        onSuccess({
          tipo: tipoPagoEdit || pago.tipo,
          banco: bancoEmisor,
          referencia: refFinal,
          ...(montoConciliadoNum > 0 ? { monto: montoConciliadoNum } : {}),
          detalles: updatedDet,
        });
        return;
      }

      if (estatus === 'Rechazado') {
        updatedDet.fecha_rechazo = new Date().toISOString();
      } else {
        updatedDet.fecha_conciliado = new Date().toISOString();
      }
      const payloadAct: any = {
        estado: estatus,
        banco: bancoEmisor,
        tipo: tipoPagoEdit || pago.tipo,
        referencia: refFinal,
        ...(montoConciliadoNum > 0 ? { monto: montoConciliadoNum } : {}),
        detalles: updatedDet,
        skipServerDebtSync: true,
      };
      if (estatus === 'Rechazado' && pago.referencia && !pago.referencia.startsWith('RECH-')) {
        payloadAct.referencia = `RECH-${pago.referencia}-${pago.id.slice(0, 6)}`;
      }
      await actualizarPago(pago.id, payloadAct, { soloSiEstado: pago.estado || 'Por Verificar' });
      try {
        const { clearAllIndexedDB } = await import('@/lib/indexedDbCache');
        await clearAllIndexedDB();
      } catch (_) { }

      // Si conciliarTodoElGrupo está activo y hay pagos vinculados, actualizar también los demás pagos del grupo SOLO AL APROBAR
      // Al rechazar un pago individual de un grupo/reparto, NO rechazar colateralmente los demás pagos válidos
      if (conciliarTodoElGrupo && estatus === 'Aprobado' && pagosVinculados.length > 1) {
        const otrosPagos = pagosVinculados.filter((p: any) => p.id !== pago.id && p.estado !== estatus);
        for (const op of otrosPagos) {
          const opDet = parseDetalles(op.detalles);
          const opTxFecha = fechaTransaccionDe(opDet, op.created_at, op.referencia) || fechaTxConciliada;
          const opBancoFecha = (opDet.fecha_banco ? normalizarFechaYMD(opDet.fecha_banco) : '') || opTxFecha;
          const opMontoNum = parseFloat(String(op.monto || 0)) || 0;
          const opUpdatedDet = {
            ...opDet,
            analista: opDet.analista || opDet.cajero || opDet.caja || updatedDet.analista,
            fecha_conciliado: new Date().toISOString(),
            ...(opTxFecha ? { fecha_transaccion: opTxFecha } : {}),
            ...(opBancoFecha ? { fecha_banco: opBancoFecha } : {}),
            ...(opMontoNum > 0 ? { monto_conciliado: opMontoNum.toFixed(2) } : {}),
            ...(!opDet.factura_digital?.emitida && !opDet.es_pago_adicional
              ? { factura_digital: opDet.factura_digital || { emitida: false, pendiente: true, preparada_at: new Date().toISOString() } }
              : {}),
            observaciones: observaciones ? `${opDet.observaciones || ''} [Conciliado en grupo con ${pago.referencia || pago.id}] ${observaciones}`.trim() : opDet.observaciones,
            tasa_bcv: tasaParaGuardar,
            tasa_bcv_conciliacion: tasaParaGuardar,
            ...(opTxFecha && Array.isArray(opDet.recibo_caja) && !opDet.factura_digital?.emitida
              ? { recibo_caja: opDet.recibo_caja.map((rc: any) => ({ ...rc, fechaEmision: opTxFecha, fechaTransaccion: opTxFecha })) }
              : {}),
          };
          const opPayload: any = {
            estado: estatus,
            detalles: opUpdatedDet
          };
          await actualizarPago(op.id, opPayload);
        }
      }

      // Auditoría: Registro de conciliación de pago
      await logAudit(
        `Pago ${estatus} en Conciliación Bancaria`,
        {
          pago_id: pago.id,
          estatus,
          identidad: pago.identidad,
          contribuyente: contribInfo?.nombre || pago.contribuyente,
          monto_conciliado: montoConciliado,
          referencia_bancaria: pago.referencia,
          banco_emisor: bancoEmisor,
          banco_receptor: bancoReceptor,
          recibos_afectados: recibos,
          tasa_aplicada: tasaParaGuardar,
          observaciones
        },
        'CONCILIACION',
        estatus === 'Aprobado' ? 'ALTA' : 'CRITICA'
      );

      // Aprobado: marcar recibos como Pagado o aplicar abono proporcional
      // Rechazado: devolver los recibos a Pendiente para que puedan pagarse en Caja
      if (estatus === 'Aprobado') {
        // Aprobar automáticamente cualquier comprobante de retención de IVA vinculado a este pago conciliado
        await supabase.from('pagos_reportados').update({ estado: 'Aprobado' }).filter('detalles->>pago_vinculado', 'eq', pago.id);
      } else if (estatus === 'Rechazado') {
        if (recibos.length > 0) {
          await supabase.from('facturas').update({ estado: 'Pendiente' }).in('referencia', recibos);
          if (det.cuotas && det.cuotas.length > 0) {
            await supabase.from('convenios_cuotas').update({ estado: 'Pendiente' }).in('id', det.cuotas.map((c: any) => typeof c === 'object' ? c.id : c));
          }
          if (det.servicios && det.servicios.length > 0) {
            await supabase.from('servicios_especiales').update({ estado: 'Pendiente' }).in('referencia', det.servicios.map((s: any) => typeof s === 'string' ? s : s.referencia));
          }
        }

        // Rechazar o anular comprobante de retención de IVA vinculado al pago rechazado
        await supabase.from('pagos_reportados').update({ estado: 'Rechazado' }).filter('detalles->>pago_vinculado', 'eq', pago.id);

        // NOTA: /api/admin/pagos/actualizar ya restaura deuda_previa, desbloquea recibos/convenios/servicios
        // y revierte únicamente las Notas de Crédito asociadas a este pago usando supabaseAdmin en el servidor.
        // Aquí solo aplicamos recuperación desde auditoría de condominios si no existía deuda_previa en detalles:
        const esCondoPago = det.es_condominio || det.isCondominio || det.modulo === 'condominios' || (pago as any).modulo === 'condominios';
        const teniaDeudaPrevia = Array.isArray(det.deuda_previa) && det.deuda_previa.length > 0;
        if (!teniaDeudaPrevia && esCondoPago) {
          try {
            const codCondo = det.condominio?.codigo || pago.identidad;
            const { data: auditRec } = await supabase
              .from('auditoria')
              .select('detalles')
              .filter('detalles->>codigo', 'eq', codCondo)
              .order('created_at', { ascending: false })
              .limit(5);
            const foundAudit = (auditRec || []).find((a: any) => Array.isArray(a.detalles?.deuda_previa) && a.detalles?.deuda_previa.length > 0);
            const prevLista: any[] = foundAudit ? foundAudit.detalles.deuda_previa : [];
            for (const prev of prevLista) {
              if (prev.unidad) {
                await supabase.from('condominio_unidades').update({
                  aseo_pendiente_desde: prev.aseo_pendiente_desde,
                  multa_meses: prev.multa_meses || 0,
                  multa_exonerada_hasta: prev.multa_exonerada_hasta || null,
                }).eq('id', prev.unidad);
              }
              if (prev.condominio) {
                await supabase.from('condominios').update({
                  aseo_pendiente_desde: prev.aseo_pendiente_desde,
                  multa_meses: prev.multa_meses || 0,
                }).eq('id', prev.condominio);
              }
              if (prev.id || (prev.inmueble && prev.meses_deuda !== undefined)) {
                const q = supabase.from('inmuebles').update({
                  meses_deuda: Math.max(0, parseInt(String(prev.meses_deuda ?? 0))),
                  deuda_mmv: parseFloat(String(prev.deuda_mmv || 0)),
                  multa_bs: parseFloat(String(prev.multa_bs || 0)),
                  deuda_congelada_bs: parseFloat(String(prev.deuda_congelada_bs || 0)),
                  saldo_favor_bs: parseFloat(String(prev.saldo_favor_bs || 0)),
                });
                if (prev.id) await q.eq('id', prev.id);
                else await q.eq('inmueble', prev.inmueble);
              }
            }
          } catch (e) {
            console.warn('No se pudo recuperar deuda_previa de auditoría para condominio:', e);
          }
        }
      }

      // Servicios especiales / extraordinarios incluidos en el pago: al aprobar quedan Pagados o con abono
      const allSrvRefs = [
        ...(det.servicios || []).map((s: any) => typeof s === 'string' ? s : s.referencia),
        ...(det.tala_poda || []).map((s: any) => typeof s === 'string' ? s : s.referencia)
      ].filter(Boolean);

      if (estatus === 'Aprobado' && allSrvRefs.length > 0) {
        const { data: srvRows } = await supabase.from('servicios_especiales').select('*').in('referencia', allSrvRefs);
        const srvTotalMonto = (srvRows || []).reduce((acc: number, s: any) => acc + (parseFloat(s.monto) || 0), 0);
        const srvTotalOriginal = (srvRows || []).reduce((acc: number, s: any) => acc + (parseFloat(s.monto_bs || s.monto) || 0), 0);
        const abonoPrevSrv = parseFloat(String(det.abono_previo_descontado || 0)) || 0;
        const cubiertoSrvInicial = montoConciliadoNum + abonoPrevSrv;
        const esAbonoSrv = (!!det.es_abono && cubiertoSrvInicial < srvTotalMonto - 1.00) || (montoConciliadoNum > 0 && srvTotalMonto > 0 && cubiertoSrvInicial < srvTotalMonto - 1.00);

        if (esAbonoSrv && montoConciliadoNum > 0) {
          let dineroDisponibleSrv = montoConciliadoNum;
          for (const srv of (srvRows || [])) {
            const mSrv = parseFloat(srv.monto || '0');
            if (dineroDisponibleSrv >= mSrv - 1.00) {
              dineroDisponibleSrv = Math.max(0, dineroDisponibleSrv - mSrv);
              const montoFinalSrv = parseFloat(srv.monto_bs || '0') > 0 ? parseFloat(srv.monto_bs) : mSrv;
              await supabase.from('servicios_especiales').update({ estado: 'Pagado', monto: montoFinalSrv }).eq('referencia', srv.referencia);
            } else if (dineroDisponibleSrv > 1.00) {
              const montoRestante = parseFloat((mSrv - dineroDisponibleSrv).toFixed(2));
              const fechaVE = new Intl.DateTimeFormat('es-VE', { dateStyle: 'short' }).format(new Date());
              const notaAbono = `${srv.notas || ''} [ABONO: Bs. ${dineroDisponibleSrv.toFixed(2)} conciliado el ${fechaVE}. Restante: Bs. ${montoRestante}]`;
              await supabase.from('servicios_especiales').update({ monto: montoRestante, estado: 'Pendiente', notas: notaAbono }).eq('referencia', srv.referencia);
              dineroDisponibleSrv = 0;
            }
          }
        } else {
          for (const srv of (srvRows || [])) {
            const montoFinalSrv = parseFloat(srv.monto_bs || '0') > 0 ? parseFloat(srv.monto_bs) : parseFloat(srv.monto || '0');
            await supabase.from('servicios_especiales').update({
              estado: 'Pagado',
              ...(montoFinalSrv > 0 ? { monto: montoFinalSrv } : {}),
              ...(srvTotalOriginal > 0 && cubiertoSrvInicial >= srvTotalOriginal - 1.00 ? { pago_id: pago.id } : {})
            }).eq('referencia', srv.referencia);
          }
        }
      }

      if ((estatus === 'Aprobado' || estatus === 'Con Diferencia') && (recibos.length > 0 || allSrvRefs.length > 0 || (Array.isArray(det.cuotas) && det.cuotas.length > 0))) {
        let facs: any[] | null = null;
        if (recibos.length > 0) {
          const { data: facsDb } = await supabase.from('facturas').select('*').in('referencia', recibos);
          facs = facsDb;
        }
        if (facs && facs.length > 0) {
          // Calcular deuda total de los recibos seleccionados
          const deudaTotal = facs.reduce((s, f) => s + parseFloat(f.monto || '0'), 0);
          const abonoPrevFac = parseFloat(String(det.abono_previo_descontado || 0)) || 0;
          const retFac = parseFloat(String(det.monto_retencion_iva || det.retencion_monto || det.retencion || 0)) || 0;
          const sfFac = parseFloat(String(det.saldo_usado || det.descuentoSaldoFavor || saldoFavorUsado || 0)) || 0;
          const cubiertoFac = montoConciliadoNum + abonoPrevFac + retFac + sfFac;
          const esAbonoParcial = det.es_abono || (montoConciliadoNum > 0 && cubiertoFac < deudaTotal - 1.00);

          if (esAbonoParcial && montoConciliadoNum > 0) {
            // Distribuir el monto entre recibos (mas antiguas primero)
            facs.sort((a, b) => new Date(a.emision || a.created_at || 0).getTime() - new Date(b.emision || b.created_at || 0).getTime());
            let dineroDisponible = montoConciliadoNum;

            for (const fac of facs) {
              const montoFac = parseFloat(fac.monto || '0');
              if (dineroDisponible >= montoFac - 1.00) {
                // Cubre la recibo completa
                dineroDisponible = Math.max(0, dineroDisponible - montoFac);
                await supabase.from('facturas').update({ estado: 'Pagado' }).eq('referencia', fac.referencia);
              } else if (dineroDisponible > 1.00) {
                // Abono parcial: actualizar monto restante
                const montoRestante = parseFloat((montoFac - dineroDisponible).toFixed(2));
                await supabase.from('facturas').update({ monto: montoRestante, estado: 'Abonado' }).eq('referencia', fac.referencia);
                dineroDisponible = 0;
              } else {
                // Sin dinero: dejar pendiente
                await supabase.from('facturas').update({ estado: 'Pendiente' }).eq('referencia', fac.referencia);
              }
            }

            // No generar notas de crédito automáticas por remanente al liquidar recibos en conciliación
          } else {
            // Pago completo: marcar todas como Pagado
            await supabase.from('facturas').update({ estado: 'Pagado' }).in('referencia', recibos);
          }
        }

        // ── LIMPIAR O REDUCIR DEUDA DEL INMUEBLE (RECIB-HIST-*, dummy-hist-*, MULTA-*, RECIB-DEUDA o Facturas) ──
        const histRefsConcil = recibos.filter((r: string) => r.startsWith('RECIB-HIST-') || r.startsWith('dummy-hist-'));
        const multaRefsConcil = recibos.filter((r: string) => r.startsWith('MULTA-') || r.startsWith('multa-'));
        const retencionIvaPago = parseFloat(String(det.monto_retencion_iva || det.retencion_monto || det.retencion || 0)) || 0;
        const saldoUsadoPago = parseFloat(String(det.saldo_usado || det.descuentoSaldoFavor || saldoFavorUsado || 0)) || 0;
        const abonoPrevioPago = parseFloat(String(det.abono_previo_descontado || 0)) || 0;
        const otrosPagosGrupoMonto = pagosVinculados.length > 1
          ? pagosVinculados
            .filter((p: any) => p.id !== pago.id && (p.estado === 'Aprobado' || conciliarTodoElGrupo))
            .reduce((acc: number, p: any) => acc + (parseFloat(String(p.monto || '0')) || 0), 0)
          : 0;
        // Recolectar códigos de inmuebles de referencias, detalles y del propio pago
        const propertyCodesFromRefs = new Set<string>();
        const addSplitCodesRef = (val: any) => {
          if (!val) return;
          String(val).split(/[,;\s]+/).forEach(tok => {
            const clean = tok.replace(/[^A-Z0-9_-]/gi, '').trim().toUpperCase();
            if (clean && /^(?:URB|AURI|CONDO)/i.test(clean)) propertyCodesFromRefs.add(clean);
          });
        };
        recibos.forEach((r: string) => {
          const mHist = r.match(/(?:RECIB-HIST|dummy-hist)-([A-Z0-9_-]+?)(?:-M?\d+)?$/i);
          if (mHist && mHist[1]) propertyCodesFromRefs.add(mHist[1].toUpperCase());
          const mMulta = r.match(/MULTA-([A-Z0-9_-]+?)(?:-M?\d+)?$/i);
          if (mMulta && mMulta[1]) propertyCodesFromRefs.add(mMulta[1].toUpperCase());
          const mDeuda = r.match(/^RECIB-DEUDA-(.+)$/i);
          if (mDeuda && mDeuda[1]) propertyCodesFromRefs.add(mDeuda[1].trim().toUpperCase());
        });
        addSplitCodesRef(det.cod_inmueble);
        addSplitCodesRef(det.codigo_inmueble);
        addSplitCodesRef(det.inmueble);
        addSplitCodesRef(pago.cod_inmueble);
        if (Array.isArray(det.inmuebles)) {
          det.inmuebles.forEach((ic: any) => {
            if (typeof ic === 'string') addSplitCodesRef(ic);
            else if (ic?.inmueble) addSplitCodesRef(ic.inmueble);
          });
        }
        if (facs && facs.length > 0) {
          facs.forEach((f: any) => {
            if (f.inmueble) addSplitCodesRef(f.inmueble);
          });
        }

        const idVariants = getIdentidadVariantsExact(pago.identidad);
        const orFilterInms = [
          ...idVariants.map(v => `identidad.eq.${v}`),
          ...Array.from(propertyCodesFromRefs).map(c => `inmueble.eq.${c}`)
        ];

        // Consultar abonos hermanos ya aprobados del mismo contribuyente/inmueble/recibos/servicios
        let sumaAbonosHermanos = 0;
        let sumaSaldoUsadoHermanos = 0;
        const abonosHermanosToMark: any[] = [];
        try {
          if (idVariants.length > 0 && (det.es_abono || abonoPrevioPago > 0 || recibos.length > 0 || allSrvRefs.length > 0)) {
            const { data: hermanosDb } = await supabase
              .from('pagos_reportados')
              .select('id, monto, created_at, detalles')
              .in('identidad', idVariants)
              .eq('estado', 'Aprobado')
              .neq('id', pago.id);
            const recsUpper = recibos.map((r: string) => String(r).toUpperCase());
            const srvRefsUpper = allSrvRefs.map((s: string) => String(s).toUpperCase());
            const extraerSrvRefsHerm = (arr: any): string[] =>
              Array.isArray(arr)
                ? arr.map((s: any) => String(typeof s === 'string' ? s : s?.referencia || '').trim().toUpperCase()).filter(Boolean)
                : [];
            for (const h of hermanosDb || []) {
              let dh: any = h.detalles || {};
              if (typeof dh === 'string') { try { dh = JSON.parse(dh); } catch { dh = {}; } }
              if (dh?.anulado || dh?.factura_digital?.anulada || dh?.factura_anulada) continue;
              const hRecs = Array.isArray(dh?.recibos) ? dh.recibos.map((r: any) => String(r).toUpperCase()) : [];
              const hSrvs = [...extraerSrvRefsHerm(dh?.servicios), ...extraerSrvRefsHerm(dh?.tala_poda)];
              const hCod = String(dh?.cod_inmueble || dh?.codigo_inmueble || '').toUpperCase();
              const comparteRec = recsUpper.length > 0 && hRecs.length > 0 && hRecs.some((r: string) => recsUpper.includes(r));
              const comparteSrv = srvRefsUpper.length > 0 && (
                (hSrvs.length > 0 && hSrvs.some((s: string) => srvRefsUpper.includes(s))) ||
                (hCod.startsWith('SRV-') && srvRefsUpper.includes(hCod))
              );
              const comparteCod = Boolean(hCod && propertyCodesFromRefs.has(hCod) && recsUpper.length === 0 && hRecs.length === 0);
              const esVinculadoExplicito = dh?.completado_con_pago_id === pago.id || det?.completado_con_pago_id === h.id || dh?.pago_principal_id === pago.id;
              const diffDias = Math.abs(new Date(h.created_at || 0).getTime() - new Date(pago.created_at || Date.now()).getTime()) / (86400 * 1000);
              const tieneFacturaEmitidaHermano = Boolean(dh?.factura_digital?.emitida || dh?.factura_digital?.numero_documento || dh?.factura_digital?.numero_control);
              const esHermanoAbonoAbierto = !tieneFacturaEmitidaHermano && !dh?.abono_completado && (dh?.es_abono === true || dh?.pago_parcial === true);
              if (esVinculadoExplicito || ((comparteRec || comparteSrv || comparteCod) && esHermanoAbonoAbierto && diffDias <= 25)) {
                sumaAbonosHermanos += parseFloat(String(h.monto || dh?.monto_abonado || 0)) || 0;
                const hSf = parseFloat(String(dh?.saldo_usado ?? dh?.descuentoSaldoFavor ?? dh?.descuento_saldo_favor ?? dh?.saldo_favor_usado ?? 0)) || 0;
                if (hSf > 0) sumaSaldoUsadoHermanos += hSf;
                abonosHermanosToMark.push({ id: h.id, detalles: dh, monto: h.monto });
              }
            }
          }
        } catch (eHerm) {
          console.warn('Error consultando abonos hermanos en conciliación:', eHerm);
        }

        const saldoEfectivoParaCobertura = saldoUsadoPago > 0 ? saldoUsadoPago : sumaSaldoUsadoHermanos;
        const montoObjetivoConcil = parseFloat(String(det.total_seleccionado || det.monto_factura || det.monto_neto_factura || 0)) || 0;
        const dineroTotalCubierto = montoConciliadoNum + retencionIvaPago + saldoEfectivoParaCobertura + Math.max(abonoPrevioPago, otrosPagosGrupoMonto, sumaAbonosHermanos);
        const abonoCompletadoConHermanos = montoObjetivoConcil > 0 && dineroTotalCubierto >= montoObjetivoConcil - 1.00;
        const esAbonoParcialConcil = !abonoCompletadoConHermanos && (!!det.es_abono || (montoConciliadoNum > 0 && montoObjetivoConcil > 0 && dineroTotalCubierto < montoObjetivoConcil - 1.00));

        if (abonoCompletadoConHermanos && (det.es_abono || abonosHermanosToMark.length > 0)) {
          try {
            const abonoPrevCalc = Math.round(Math.max(abonoPrevioPago, sumaAbonosHermanos) * 100) / 100;
            const hmPrinDesignado = det.completado_con_pago_id
              ? abonosHermanosToMark.find((hm: any) => String(hm.id) === String(det.completado_con_pago_id))
              : null;

            if (hmPrinDesignado) {
              // Caja ya designó a hmPrinDesignado como el pago consolidador posterior: preservar jerarquía sin crear ciclo
              const dPrin = { ...(hmPrinDesignado.detalles || {}) };
              delete dPrin.completado_con_pago_id;
              dPrin.es_abono = false;
              dPrin.abono_completado = true;
              const prinSfAct = parseFloat(String(dPrin.saldo_usado ?? dPrin.descuentoSaldoFavor ?? 0)) || 0;
              if (prinSfAct <= 0 && saldoEfectivoParaCobertura > 0) {
                dPrin.saldo_usado = saldoEfectivoParaCobertura;
              }
              const integradosPrin = Array.from(new Set([
                ...(Array.isArray(dPrin.pagos_integrados_ids) ? dPrin.pagos_integrados_ids : []),
                pago.id,
                ...abonosHermanosToMark.filter((hm: any) => hm.id !== hmPrinDesignado.id).map((hm: any) => hm.id),
              ]));
              if (integradosPrin.length > 0) dPrin.pagos_integrados_ids = integradosPrin;
              await supabase.from('pagos_reportados').update({ detalles: dPrin }).eq('id', hmPrinDesignado.id);

              det.es_abono = true;
              det.abono_completado = true;
              det.completado_con_pago_id = hmPrinDesignado.id;
              delete det.pagos_integrados_ids;
              updatedDet.es_abono = true;
              updatedDet.abono_completado = true;
              updatedDet.completado_con_pago_id = hmPrinDesignado.id;
              delete updatedDet.pagos_integrados_ids;
              const detUpd = { ...det };
              await supabase.from('pagos_reportados').update({ detalles: detUpd }).eq('id', pago.id);

              for (const hm of abonosHermanosToMark) {
                if (hm.id === hmPrinDesignado.id) continue;
                const dHm = { ...(hm.detalles || {}), es_abono: true, abono_completado: true, completado_con_pago_id: hmPrinDesignado.id };
                delete dHm.pagos_integrados_ids;
                await supabase.from('pagos_reportados').update({ detalles: dHm }).eq('id', hm.id);
              }
            } else {
              const integradosIds = Array.from(new Set([
                ...(Array.isArray(det.pagos_integrados_ids) ? det.pagos_integrados_ids : []),
                ...abonosHermanosToMark.map((hm: any) => hm.id)
              ]));
              det.es_abono = false;
              det.abono_completado = true;
              delete det.completado_con_pago_id;
              if (abonoPrevCalc > 0) det.abono_previo_descontado = abonoPrevCalc;
              if (integradosIds.length > 0) det.pagos_integrados_ids = integradosIds;
              if (saldoUsadoPago <= 0 && sumaSaldoUsadoHermanos > 0) det.saldo_usado = sumaSaldoUsadoHermanos;
              updatedDet.es_abono = false;
              updatedDet.abono_completado = true;
              delete updatedDet.completado_con_pago_id;
              if (abonoPrevCalc > 0) updatedDet.abono_previo_descontado = abonoPrevCalc;
              if (integradosIds.length > 0) updatedDet.pagos_integrados_ids = integradosIds;
              if (saldoUsadoPago <= 0 && sumaSaldoUsadoHermanos > 0) updatedDet.saldo_usado = sumaSaldoUsadoHermanos;
              const detUpd = { ...det, es_abono: false, abono_completado: true };
              await supabase.from('pagos_reportados').update({ detalles: detUpd }).eq('id', pago.id);
              for (const hm of abonosHermanosToMark) {
                const dHm = { ...(hm.detalles || {}), es_abono: true, abono_completado: true, completado_con_pago_id: pago.id };
                delete dHm.pagos_integrados_ids;
                await supabase.from('pagos_reportados').update({ detalles: dHm }).eq('id', hm.id);
              }
            }
            if (allSrvRefs.length > 0) {
              const { data: srvsComp } = await supabase.from('servicios_especiales').select('id, referencia, monto, monto_bs').in('referencia', allSrvRefs);
              for (const sComp of srvsComp || []) {
                const montoOrigSrv = parseFloat(String(sComp.monto_bs || 0)) > 0 ? parseFloat(String(sComp.monto_bs)) : parseFloat(String(sComp.monto || 0));
                await supabase.from('servicios_especiales').update({
                  estado: 'Pagado',
                  ...(montoOrigSrv > 0 ? { monto: montoOrigSrv } : {}),
                  pago_id: pago.id
                }).eq('id', sComp.id);
              }
            }
          } catch (eMark) {
            console.warn('Error marcando abono_completado en conciliación:', eMark);
          }
        }

        const hasAnyRecibDeudaConcil = recibos.some((r: string) => r === 'RECIB-DEUDA' || /^RECIB-DEUDA-/i.test(String(r || '')));
        if (hasAnyRecibDeudaConcil || histRefsConcil.length > 0 || multaRefsConcil.length > 0 || (facs && facs.length > 0)) {
          const { data: inmList2 } = await supabase
            .from('inmuebles')
            .select('*')
            .or(orFilterInms.join(','));

          if (inmList2 && inmList2.length > 0) {
            let dineroConcil = montoConciliadoNum;

            const inmsToProcess = inmList2.filter(inm => {
              const inmCod = String(inm.inmueble || inm.codigo || '').toUpperCase();
              const histRefsThisInm = histRefsConcil.filter((r: string) => r.toUpperCase().includes(`-${inmCod}-`));
              const multaRefsThisInm = multaRefsConcil.filter((r: string) => r.toUpperCase().includes(`MULTA-${inmCod}`));
              const facsThisInm = (facs || []).filter((f: any) => (f.inmueble && String(f.inmueble).toUpperCase() === inmCod));
              return histRefsThisInm.length > 0 || multaRefsThisInm.length > 0 || facsThisInm.length > 0 || recibos.includes('RECIB-DEUDA') || recibos.some((r: string) => String(r || '').toUpperCase() === `RECIB-DEUDA-${inmCod}`) || propertyCodesFromRefs.has(inmCod);
            });

            const listFinal = inmsToProcess.length > 0 ? inmsToProcess : inmList2;

            // Materializar deuda de contenedor N/A hacia sus actividades hijas si todas estaban en 0 en BD,
            // para que al conciliar un subconjunto de actividades no se pierda la deuda de las actividades no pagadas.
            if (!esAbonoParcialConcil) {
              const pCodesMatConcil = Array.from(new Set(listFinal.map((i: any) => i.padre_id || i.condominio_padre_id).filter(Boolean)));
              for (const pC of pCodesMatConcil) {
                const { data: pRow } = await supabase.from('inmuebles').select('id, meses_deuda').eq('inmueble', pC).maybeSingle();
                const mPad = Math.max(0, parseInt(String(pRow?.meses_deuda || 0), 10) || 0);
                if (mPad > 0) {
                  const { data: cRows } = await supabase
                    .from('inmuebles')
                    .select('id, inmueble, meses_deuda, mmv_mes, actividad_principal, tipo, clasificacion')
                    .or(`padre_id.eq.${pC},condominio_padre_id.eq.${pC}`)
                    .neq('estado', 'Eliminado');
                  const cActivos = (cRows || []).filter((c: any) => !isTerrenoInm(c) && (c.actividad_principal || '').trim().toUpperCase() !== 'N/A');
                  const todosEnCero = cActivos.length > 0 && cActivos.every((c: any) => (parseInt(String(c.meses_deuda || 0), 10) || 0) === 0);
                  if (todosEnCero) {
                    for (const ch of cActivos) {
                      const chMmv = parseFloat(String(ch.mmv_mes || 0)) || 0;
                      const chDeudaMmv = Math.round(chMmv * mPad * 1000000) / 1000000;
                      await supabase.from('inmuebles').update({ meses_deuda: mPad, deuda_mmv: chDeudaMmv }).eq('id', ch.id);
                      const inMem = listFinal.find((u: any) => u.id === ch.id);
                      if (inMem) {
                        inMem.meses_deuda = mPad;
                        inMem.deuda_mmv = chDeudaMmv;
                      }
                    }
                  }
                }
              }
            }

            for (let idx = 0; idx < listFinal.length; idx++) {
              const inm = listFinal[idx];
              const isLastInm = idx === listFinal.length - 1;
              const inmCod = String(inm.inmueble || inm.codigo || '').toUpperCase();

              const histRefsThisInm = histRefsConcil.filter((r: string) => r.toUpperCase().includes(`-${inmCod}-`));
              const multaRefsThisInm = multaRefsConcil.filter((r: string) => r.toUpperCase().includes(`MULTA-${inmCod}`));
              const facsThisInm = (facs || []).filter((f: any) => (f.inmueble && String(f.inmueble).toUpperCase() === inmCod));
              const numMesesInm = Math.max(0, parseInt(String(inm.meses_deuda || 0))) || (parseFloat(String(inm.deuda_mmv || 0)) > 0 ? 1 : 0);

              // Multas específicas liquidadas
              if (multaRefsThisInm.length > 0 && !esAbonoParcialConcil) {
                await supabase.from('inmuebles').update({ multa_bs: 0, deuda_congelada_bs: 0 }).eq('id', inm.id);
              }

              const hasRecibDeudaThisInmConcil = recibos.includes('RECIB-DEUDA') || Boolean(inmCod && recibos.some((r: string) => String(r || '').toUpperCase() === `RECIB-DEUDA-${inmCod}`));
              if (hasRecibDeudaThisInmConcil && !esAbonoParcialConcil) {
                const notasLimpiasConcil = actualizarNotasPeriodosTrasPago(inm.notas, inm, numMesesInm, 0);
                await supabase.from('inmuebles').update({
                  deuda_mmv: 0,
                  deuda_congelada_bs: 0,
                  multa_bs: 0,
                  meses_deuda: 0,
                  ...(notasLimpiasConcil !== undefined ? { notas: notasLimpiasConcil } : {}),
                }).eq('id', inm.id);
                if (inmCod) {
                  await supabase.from('condominio_unidades').update({ aseo_pendiente_desde: null, multa_meses: 0 }).ilike('inmueble', inmCod);
                  const { data: uRowSync } = await supabase.from('condominio_unidades').select('padre_unidad_id').ilike('inmueble', inmCod).maybeSingle();
                  if (uRowSync?.padre_unidad_id) {
                    const { data: sibs } = await supabase.from('condominio_unidades').select('aseo_pendiente_desde, multa_meses').eq('padre_unidad_id', uRowSync.padre_unidad_id).neq('estado', 'Eliminada');
                    const fechas = (sibs || []).map((s: any) => s.aseo_pendiente_desde).filter(Boolean).sort();
                    const minDesde = fechas.length > 0 ? fechas[0] : null;
                    const maxMulta = Math.max(0, ...(sibs || []).map((s: any) => parseInt(String(s.multa_meses || 0), 10) || 0));
                    await supabase.from('condominio_unidades').update({ aseo_pendiente_desde: minDesde, multa_meses: minDesde ? maxMulta : 0 }).eq('id', uRowSync.padre_unidad_id);
                  }
                }
                if (det?.pago_principal_id) {
                  try {
                    const { data: prinRow } = await supabase
                      .from('pagos_reportados')
                      .select('id, monto, detalles')
                      .eq('id', det.pago_principal_id)
                      .maybeSingle();
                    if (prinRow) {
                      const prinDet = parseDetalles(prinRow.detalles);
                      if (Array.isArray(prinDet.formasPago) && prinDet.formasPago.length === 1 && Number(prinDet.formasPago[0]?.monto || 0) > Number(prinRow.monto || 0) + 0.009) {
                        prinDet.formasPago = [{ ...prinDet.formasPago[0], monto: Number(prinRow.monto) }];
                      }
                      prinDet.abono_completado = true;
                      prinDet.completado_con_pago_id = pago.id;
                      await supabase.from('pagos_reportados').update({ detalles: prinDet }).eq('id', prinRow.id);
                    }
                  } catch (_) {}
                }
              } else if (!esAbonoParcialConcil && (histRefsThisInm.length > 0 || facsThisInm.length > 0)) {
                const mesesPagados = histRefsThisInm.length > 0 ? histRefsThisInm.length : facsThisInm.length;
                const prevSnap = Array.isArray(det.deuda_previa)
                  ? det.deuda_previa.find((dp: any) => String(dp?.inmueble || '').toUpperCase() === inmCod || dp?.id === inm.id)
                  : null;
                const prevMesesSnap = prevSnap && prevSnap.meses_deuda != null ? parseInt(String(prevSnap.meses_deuda), 10) : null;
                // Evitar descontar dos veces ÚNICAMENTE si un pago hermano (ej. Punto de Venta o multi-transferencia por el MISMO recibo M1)
                // ya redujo meses_deuda previamente. Si el contribuyente reportó pagos separados por recibos/períodos distintos
                // (ej. pago 1 por M1/Septiembre y pago 2 por M2/Octubre mientras el pago 1 seguía 'Por Verificar'), SÍ debe descontar este mes.
                const esMultiMismoReciboYaDescontado = Boolean(
                  det.es_abono ||
                  det.abono_completado ||
                  det.pago_vinculado ||
                  det.pago_principal_id ||
                  (pagosVinculados && pagosVinculados.length > 1)
                );
                if (esMultiMismoReciboYaDescontado && prevMesesSnap !== null && !isNaN(prevMesesSnap) && numMesesInm <= Math.max(0, prevMesesSnap - mesesPagados)) {
                  continue;
                }
                const nuevoMeses = Math.max(0, numMesesInm - mesesPagados);
                const d = parseFloat(String(inm.deuda_mmv || 0));
                const m = parseFloat(String(inm.multa_bs || 0));
                const nuevaDeudaMMV = nuevoMeses === 0 ? 0 : parseFloat(((d * nuevoMeses) / (numMesesInm || 1)).toFixed(6));
                const nuevaMultaBs = nuevoMeses === 0 ? 0 : parseFloat(((m * nuevoMeses) / (numMesesInm || 1)).toFixed(2));
                const notasRestConcil = actualizarNotasPeriodosTrasPago(inm.notas, inm, numMesesInm, nuevoMeses, histRefsThisInm);
                await supabase.from('inmuebles').update({
                  meses_deuda: nuevoMeses,
                  deuda_mmv: nuevaDeudaMMV,
                  multa_bs: nuevaMultaBs,
                  ...(nuevoMeses === 0 ? { deuda_congelada_bs: 0 } : {}),
                  ...(notasRestConcil !== undefined ? { notas: notasRestConcil } : {}),
                }).eq('id', inm.id);
                if (inmCod) {
                  const { pendienteDesdeParaMeses, avanzarPendiente, mesesPendientes } = await import('@/lib/condominios/motor');
                  const nuevoDesdeTarget = pendienteDesdeParaMeses(nuevoMeses);
                  await supabase.from('condominio_unidades').update({
                    aseo_pendiente_desde: nuevoDesdeTarget,
                    ...(nuevaMultaBs <= 0.01 ? { multa_meses: Math.max(0, nuevoMeses - 1) } : {})
                  }).ilike('inmueble', inmCod);
                  const { data: uRowSync2 } = await supabase.from('condominio_unidades').select('padre_unidad_id').ilike('inmueble', inmCod).maybeSingle();
                  if (uRowSync2?.padre_unidad_id) {
                    const { data: sibs2 } = await supabase.from('condominio_unidades').select('aseo_pendiente_desde, multa_meses').eq('padre_unidad_id', uRowSync2.padre_unidad_id).neq('estado', 'Eliminada');
                    const fechas2 = (sibs2 || []).map((s: any) => s.aseo_pendiente_desde).filter(Boolean).sort();
                    const minDesde2 = fechas2.length > 0 ? fechas2[0] : null;
                    const maxMulta2 = Math.max(0, ...(sibs2 || []).map((s: any) => parseInt(String(s.multa_meses || 0), 10) || 0));
                    await supabase.from('condominio_unidades').update({ aseo_pendiente_desde: minDesde2, multa_meses: minDesde2 ? maxMulta2 : 0 }).eq('id', uRowSync2.padre_unidad_id);
                  }

                  // Si inmCod es un Condominio Matriz (pagado desde Soy Contribuyente o Caja General), sincronizar condominios y sus unidades centralizadas
                  const { data: condoMat } = await supabase.from('condominios').select('id, codigo, tipo, modalidad, cobro_tarifa_por_unidad, aseo_pendiente_desde').eq('codigo', inmCod).neq('estado', 'Eliminado').maybeSingle();
                  if (condoMat) {
                    const nuevoDesdeCondo = condoMat.aseo_pendiente_desde ? avanzarPendiente(condoMat.aseo_pendiente_desde, mesesPagados) : nuevoDesdeTarget;
                    const mRestCondo = mesesPendientes(nuevoDesdeCondo);
                    const multasRestCondo = Math.max(0, mRestCondo - 1);
                    await supabase.from('condominios').update({
                      aseo_pendiente_desde: nuevoDesdeCondo,
                      multa_meses: multasRestCondo,
                    }).eq('id', condoMat.id);
                    const esPorAct = condoMat.modalidad === 'INDIVIDUAL' || !!condoMat.cobro_tarifa_por_unidad || condoMat.tipo !== 'RESIDENCIAL';
                    if (!esPorAct) {
                      await supabase.from('condominio_unidades').update({
                        aseo_pendiente_desde: nuevoDesdeCondo,
                        multa_meses: multasRestCondo,
                      }).eq('condominio_id', condoMat.id).neq('estado', 'Eliminada');
                    }
                  }
                }
              } else if (esAbonoParcialConcil && numMesesInm > 0 && dineroConcil > 0) {
                // PAGO MÚLTIPLE / ABONO PARCIAL:
                // No descontar actividades individuales ni acreditar el remanente como Nota de Crédito / Saldo a Favor.
                // El pago queda aprobado con es_abono: true y abono_completado: false para que Caja descuente
                // automáticamente este primer abono del monto total del recibo y cobre únicamente la diferencia restante.
              }
            }

            // Sincronizar contenedores padre N/A (ej: URB007364, URB033658) y sus hijos
            const parentCodesToSync = new Set<string>();
            inmList2.forEach((i: any) => {
              if (i.condominio_padre_id) parentCodesToSync.add(i.condominio_padre_id);
              if (i.padre_id) parentCodesToSync.add(i.padre_id);
              if ((i.actividad_principal || '').trim().toUpperCase() === 'N/A' && i.inmueble) {
                parentCodesToSync.add(i.inmueble);
              }
            });

            if (!esAbonoParcialConcil) {
              for (const pCode of Array.from(parentCodesToSync)) {
                const { data: parentInm } = await supabase.from('inmuebles').select('id, inmueble, meses_deuda, es_condominio').eq('inmueble', pCode).maybeSingle();
                if (parentInm && parentInm.es_condominio !== true) {
                  if (recibos.includes('RECIB-DEUDA')) {
                    await supabase.from('inmuebles').update({ deuda_mmv: 0, deuda_congelada_bs: 0, multa_bs: 0, meses_deuda: 0 })
                      .or(`condominio_padre_id.eq.${pCode},padre_id.eq.${pCode}`);
                    await supabase.from('inmuebles').update({ deuda_mmv: 0, deuda_congelada_bs: 0, multa_bs: 0, meses_deuda: 0 })
                      .eq('id', parentInm.id);
                  } else {
                    const { data: currentChildren } = await supabase
                      .from('inmuebles')
                      .select('meses_deuda, deuda_mmv')
                      .or(`condominio_padre_id.eq.${pCode},padre_id.eq.${pCode}`)
                      .neq('estado', 'Eliminado');
                    const maxChildMonths = Math.max(0, ...(currentChildren || []).map((c: any) => parseInt(String(c.meses_deuda || 0))));
                    const sumDeudaMmv = Math.round((currentChildren || []).reduce((s: number, c: any) => s + parseFloat(String(c.deuda_mmv || 0)), 0) * 10000) / 10000;
                    if (maxChildMonths === 0) {
                      await supabase.from('inmuebles').update({ deuda_mmv: 0, deuda_congelada_bs: 0, multa_bs: 0, meses_deuda: 0 }).eq('id', parentInm.id);
                    } else {
                      await supabase.from('inmuebles').update({ meses_deuda: maxChildMonths, deuda_mmv: sumDeudaMmv }).eq('id', parentInm.id);
                    }
                  }
                }
              }
            }

            // Si el contribuyente ya no tiene meses pendientes en ningún inmueble, marcar cualquier factura pendiente como Pagado
            if (recibos.some((r: string) => r.startsWith('RECIB-HIST-') || r.startsWith('dummy-hist-') || r === 'RECIB-DEUDA' || r.startsWith('RECIB-DEUDA-'))) {
              const { data: allUserInms } = await supabase
                .from('inmuebles')
                .select('meses_deuda, deuda_mmv')
                .or(idVariants.map(v => `identidad.eq.${v}`).join(','))
                .neq('estado', 'Eliminado');
              const hasRemainingDebt = (allUserInms || []).some((i: any) => parseInt(String(i.meses_deuda || 0)) > 0 || parseFloat(String(i.deuda_mmv || 0)) > 0.01);
              if (!hasRemainingDebt) {
                await supabase.from('facturas')
                  .update({ estado: 'Pagado', fecha_pago: new Date().toISOString().split('T')[0] })
                  .or(idVariants.map(v => `identidad.eq.${v}`).join(','))
                  .in('estado', ['Pendiente', 'Por Verificar']);
              }
            }
          }
        }

        // ── SINCRONIZAR DEUDA PARA PAGOS DE CONDOMINIO ──
        if (det.modulo === 'condominios' || (pago as any).modulo === 'condominios') {
          const condoData = det.condominio || {};
          const lineasCondo: any[] = Array.isArray(condoData.lineas) ? [...condoData.lineas] : [];
          if (conciliarTodoElGrupo && pagosVinculados.length > 1) {
            for (const op of pagosVinculados) {
              if (op.id === pago.id) continue;
              const opDet = parseDetalles(op.detalles);
              const opLineas = Array.isArray(opDet?.condominio?.lineas) ? opDet.condominio.lineas : [];
              for (const ol of opLineas) {
                if (ol?.inmueble && !lineasCondo.some(x => x.inmueble === ol.inmueble)) {
                  lineasCondo.push(ol);
                }
              }
            }
          }
          const { avanzarPendiente, mesesPendientes } = await import('@/lib/condominios/motor');
          for (const lc of lineasCondo) {
            if (lc.inmueble) {
              const periodosPagados: string[] = Array.isArray(lc.periodos) ? lc.periodos : [];
              const ultimoPeriodoPagado = periodosPagados.length > 0 ? [...periodosPagados].sort().pop()! : '';
              const { data: uRow } = await supabase.from('condominio_unidades').select('id, aseo_pendiente_desde, multa_meses').ilike('inmueble', lc.inmueble).maybeSingle();
              if (uRow) {
                const desdeAct = uRow.aseo_pendiente_desde ? String(uRow.aseo_pendiente_desde).slice(0, 7) : '';
                if (desdeAct && (!ultimoPeriodoPagado || desdeAct <= ultimoPeriodoPagado)) {
                  const nuevoDesde = ultimoPeriodoPagado
                    ? avanzarPendiente(`${ultimoPeriodoPagado}-01`, 1)
                    : null;
                  const mesesRest = mesesPendientes(nuevoDesde);
                  await supabase.from('condominio_unidades').update({
                    aseo_pendiente_desde: nuevoDesde,
                    multa_meses: Math.max(0, mesesRest - 1)
                  }).eq('id', uRow.id);
                  await supabase.from('inmuebles').update({
                    meses_deuda: mesesRest,
                    ...(mesesRest === 0 ? { deuda_mmv: 0, deuda_congelada_bs: 0, multa_bs: 0 } : { multa_bs: 0 })
                  }).ilike('inmueble', lc.inmueble);
                }
              }
            }
          }
        }

        // ── ACREDITAR SALDO A FAVOR / NOTA DE CRÉDITO AUTOMÁTICA POR EXCEDENTE REAL (>= Bs 1.00) ──
        // Reglas estrictas anti-fantasma y de separación Condominio vs Local:
        // 1. Nunca restar `saldo_usado` dos veces (`monto_neto_factura` en Caja ya tiene descontado `saldo_usado` y `retencion_iva`).
        // 2. Si el pago viene de Caja de Condominios y ya acreditó su excedente al registrarse (`saldo_favor_acreditado: true`), no volver a acreditarlo.
        // 3. Si es pago de Condominio (Pago Completo / Abono por Locales), la Nota de Crédito se asigna al Condominio (`ambito: 'CONDOMINIO'`, `codigo_inmueble: codigoCondo`).
        // 4. Si es pago de Local Individual o Multa (`modo === 'CONTRIBUYENTE'` o local específico), la Nota de Crédito se asigna a ese Local (`ambito: 'LOCAL'`, `codigo_inmueble: codigoLocal`).
        const retencionDocCalc = parseFloat(String(det.monto_retencion_iva || det.retencion_iva || det.retencion_monto || montoRetencionDoc || 0)) || 0;
        const sfUsadoDocCalc = parseFloat(String(det.saldo_usado || det.saldo_favor_usado || det.descuento_saldo_favor || saldoFavorUsado || 0)) || 0;
        const abonoPrevDocCalc = parseFloat(String(det.abono_previo_descontado || 0)) || 0;

        let deudaNetaBancaria = 0;
        const totalSelNum = usaTotalGrupoRepartido ? totalGrupoRepartido : (parseFloat(String(det.total_seleccionado || 0)) || 0);
        const montoNetoFacNum = usaTotalGrupoRepartido ? totalGrupoRepartido : (parseFloat(String(det.monto_neto_factura || 0)) || 0);
        const montoBrutoFacNum = usaTotalGrupoRepartido ? totalGrupoRepartido : (parseFloat(String(det.monto_factura || det.montoTotal || 0)) || 0);

        if (!usaTotalGrupoRepartido && det.modulo !== 'condominios' && montoNetoFacNum > 0) {
          // En Caja regular, monto_neto_factura (finalTotal) YA tiene la tasa de la fecha de transacción y descontados retención, abono previo y saldo_usado
          deudaNetaBancaria = Math.round(montoNetoFacNum * 100) / 100;
        } else if (!usaTotalGrupoRepartido && det.modulo !== 'condominios' && montoBrutoFacNum > 0) {
          // Si hay monto_factura / montoTotal a la tasa de la transacción, priorizarlo sobre total_seleccionado (que en cobros antiguos podía tener tasa del día)
          deudaNetaBancaria = Math.max(0, Math.round((montoBrutoFacNum - retencionDocCalc - sfUsadoDocCalc - abonoPrevDocCalc) * 100) / 100);
        } else if (totalSelNum > 0) {
          deudaNetaBancaria = Math.max(0, Math.round((totalSelNum - retencionDocCalc - sfUsadoDocCalc - abonoPrevDocCalc) * 100) / 100);
        } else if (montoBrutoFacNum > 0) {
          deudaNetaBancaria = Math.max(0, Math.round((montoBrutoFacNum - retencionDocCalc - sfUsadoDocCalc - abonoPrevDocCalc) * 100) / 100);
        }

        const yaAcreditadoEnCaja = det.saldo_favor_acreditado
          ? (parseFloat(String(det.saldo_favor || det.saldo_a_favor_nuevo || 0)) || 0)
          : 0;
        const esFilaRetencionPura = Boolean(det.pago_vinculado) || (pago as any).tipo === 'Retencion de IVA' || String(pago.referencia || '').startsWith('RET-');
        const diffBrutoConcil = (!esAbonoParcialConcil && !det.es_abono && !det.es_pago_adicional && !esFilaRetencionPura && deudaNetaBancaria > 0 && montoConciliadoNum >= deudaNetaBancaria + 5.00)
          ? Math.round((montoConciliadoNum - deudaNetaBancaria) * 100) / 100
          : 0;
        const excedenteBrutoConcil = diffBrutoConcil;
        const excedenteCaja = Math.max(0, Math.round((excedenteBrutoConcil - yaAcreditadoEnCaja) * 100) / 100);

        if (excedenteCaja >= 5.00 && !det.es_pago_adicional && !esFilaRetencionPura) {
          const esPagoModuloCondo = det.modulo === 'condominios' || (pago as any).modulo === 'condominios' || Boolean(det.condominio);
          const condoCodRef = String(det.condominio?.codigo || det.codigo_condominio || '').trim().toUpperCase();
          const lineasCondoArr = Array.isArray(det.condominio?.lineas) ? det.condominio.lineas : [];
          const esModoCondoGlobal = esPagoModuloCondo && det.modo === 'CONDOMINIO' && !det.soloMultas;

          const targetInmNC = esModoCondoGlobal
            ? condoCodRef
            : String(
              lineasCondoArr[0]?.inmueble ||
              det.codigo_inmueble ||
              det.cod_inmueble ||
              Array.from(propertyCodesFromRefs)[0] ||
              contribInfo?.inmueble ||
              ''
            ).trim().toUpperCase();

          const ambitoConcil = esModoCondoGlobal
            ? 'CONDOMINIO'
            : (esPagoModuloCondo || condoCodRef || contribInfo?.condominio_padre_id ? 'LOCAL' : 'CONTRIBUYENTE');

          const identNC = esModoCondoGlobal
            ? (det.condominio?.identidad || pago.identidad)
            : (lineasCondoArr[0]?.identidad || pago.identidad);

          const nombreNC = esModoCondoGlobal
            ? (det.condominio?.nombre || det.contribuyente || pago.identidad)
            : (lineasCondoArr[0]?.propietario || det.contribuyente || contribInfo?.contribuyente || contribInfo?.Contribuyente || pago.identidad);

          // Verificar cualquier Nota de Crédito previa (Vigente, Aplicada o Anulada) para esta referencia o pago_id,
          // evitando que al re-guardar o editar un pago se cree una segunda Nota de Crédito duplicada.
          const refKeyNC = String(refFinal || pago.referencia || '').trim();
          const orFilterNC = [
            `detalles.ilike.%${pago.id}%`,
            ...(refKeyNC ? [`detalles.ilike.%${refKeyNC}%`] : []),
          ].join(',');
          const { data: existingNC } = await supabase
            .from('documentos')
            .select('id, estado')
            .eq('tipo', 'Nota de Credito')
            .or(orFilterNC)
            .limit(1);

          if (!existingNC || existingNC.length === 0) {
            await acreditarSaldoFavor(identNC, excedenteCaja, targetInmNC || condoCodRef || undefined);
            await supabase.from('documentos').insert([{
              identidad: identNC,
              contribuyente: nombreNC,
              tipo: 'Nota de Credito',
              estado: 'Vigente',
              detalles: JSON.stringify({
                monto: excedenteCaja.toFixed(2),
                monto_bs: excedenteCaja,
                ambito: ambitoConcil,
                codigo_inmueble: targetInmNC || undefined,
                codigo_condominio: condoCodRef || contribInfo?.condominio_padre_id || undefined,
                origen_referencia: `Excedente conciliado (${ambitoConcil === 'CONDOMINIO' ? `Condominio ${condoCodRef}` : `Local ${targetInmNC || identNC}`}). Ref: ${refFinal || pago.referencia || pago.id}`,
                motivo: ambitoConcil === 'CONDOMINIO'
                  ? `Nota de crédito automática por excedente de pago del condominio ${condoCodRef}`
                  : `Nota de crédito automática por excedente de pago del local ${targetInmNC || identNC}`,
                fecha_emision: new Date().toISOString(),
                analista: updatedDet.analista,
                pago_id: pago.id,
              })
            }]);
          }
          updatedDet.saldo_favor_acreditado = true;
        }

        // ── FACTURACIÓN DIGITAL THE FACTORY HKA (EN COLA PARA REVISIÓN / EMISIÓN MANUAL) ──
        try {
          const { data: curPago } = await supabase.from('pagos_reportados').select('detalles').eq('id', pago.id).single();
          let curDetDb = curPago?.detalles || {};
          if (typeof curDetDb === 'string') {
            try { curDetDb = JSON.parse(curDetDb); } catch (e) { curDetDb = {}; }
          }
          // Fusionar primero la base de datos y encima updatedDet para garantizar que fecha_transaccion, fecha_banco y banco_destino NUNCA se pierdan
          let curDet: any = {
            ...curDetDb,
            ...updatedDet,
            ...(fechaTxConciliada ? { fecha_transaccion: fechaTxConciliada } : {}),
            ...(fechaBancoConciliada ? { fecha_banco: fechaBancoConciliada } : {}),
          };
          const esAbonoEnEspera = Boolean(esAbonoParcialConcil || ((curDet.es_abono || det.es_abono) && !abonoCompletadoConHermanos));
          if (!esAbonoEnEspera) {
            curDet.factura_digital = curDet.factura_digital || {
              emitida: false,
              pendiente: true,
              preparada_at: new Date().toISOString()
            };
          } else {
            curDet.es_abono = true;
            curDet.abono_completado = false;
            if (!curDet.factura_digital?.emitida && !curDet.factura_digital?.numero_documento && !curDet.factura_digital?.numero_control) {
              delete curDet.factura_digital;
            }
          }
          curDet.recibos = recibos;
          // Pagos de la Caja de Condominios o con saldo a favor: NO alterar montos originales de la factura
          const esCondo = curDet.modulo === 'condominios' || det.modulo === 'condominios' || curDet.es_condominio || det.es_condominio;
          const esModoCondoFac = curDet.modo === 'CONDOMINIO' || det.modo === 'CONDOMINIO' || ['completo', 'abono_locales', 'total', 'abono'].includes(String(curDet.modalidad_cobro || det.modalidad_cobro || curDet.condominio_modo || det.condominio_modo || '').toLowerCase());
          const esPagoUnidadFac = !esModoCondoFac && (
            curDet.modo === 'CONTRIBUYENTE' ||
            det.modo === 'CONTRIBUYENTE' ||
            String(curDet.condominio_modo || det.condominio_modo || '').toLowerCase() === 'local' ||
            String(curDet.condominio?.modalidad || det.condominio?.modalidad || '').toUpperCase() === 'INDIVIDUAL' ||
            (curDet.condominio?.lineas?.length === 1 && curDet.condominio?.lineas?.[0]?.inmueble && curDet.condominio?.lineas?.[0]?.inmueble !== (curDet.condominio?.codigo || det.condominio?.codigo))
          );

          const retDocConcil = parseFloat(String(curDet.monto_retencion_iva || curDet.retencion_iva || det.monto_retencion_iva || det.retencion_iva || montoRetencionDoc || 0)) || 0;
          const sfUsadoConcil = parseFloat(String(curDet.saldo_usado || curDet.saldo_favor_usado || curDet.descuento_saldo_favor || saldoFavorUsado || 0)) || 0;
          const abonoPrevConcil = parseFloat(String(curDet.abono_previo_descontado || det.abono_previo_descontado || 0)) || 0;
          const montoNetoSinExcedente = Math.max(0, Math.round((montoConciliadoNum - excedenteBrutoConcil) * 100) / 100);
          const montoBrutoConcil = Math.round((montoNetoSinExcedente + retDocConcil + sfUsadoConcil + abonoPrevConcil) * 100) / 100;
          if (excedenteBrutoConcil >= 0.01) {
            curDet.saldo_favor = excedenteBrutoConcil;
            curDet.saldo_favor_acreditado = true;
          } else {
            // Si la diferencia con monto_factura es solo redondeo de céntimos (<= 0.05), limpiar cualquier residuo de 0.01 y ajustar monto_factura
            if (Number(curDet.monto_sobrante || 0) <= 0.05) curDet.monto_sobrante = 0;
            if (Number(curDet.saldo_a_favor_nuevo || 0) <= 0.05) curDet.saldo_a_favor_nuevo = 0;
            if (Number(curDet.saldo_favor || 0) <= 0.05) curDet.saldo_favor = 0;
          }
          if (!esCondo && !esAbonoEnEspera) {
            if (!curDet.monto_factura || Math.abs(Number(curDet.monto_factura) - montoBrutoConcil) <= 0.05) {
              curDet.monto_factura = montoBrutoConcil;
            }
            if (!curDet.monto_neto_factura && retDocConcil > 0) {
              curDet.monto_neto_factura = Math.round((montoNetoSinExcedente + sfUsadoConcil + abonoPrevConcil) * 100) / 100;
            } else if (curDet.monto_neto_factura && retDocConcil === 0 && Math.abs(Number(curDet.monto_neto_factura) - montoNetoSinExcedente) <= 0.05) {
              curDet.monto_neto_factura = montoNetoSinExcedente;
            }
            if (curDet.total_seleccionado && Math.abs(Number(curDet.total_seleccionado) - montoBrutoConcil) <= 0.05) {
              curDet.total_seleccionado = montoBrutoConcil;
            }
          }
          if (!esCondo && !esAbonoEnEspera && excedenteBrutoConcil < 0.01) {
            const hasPerReceiptMontos = curDet.montos && typeof curDet.montos === 'object' && Object.keys(curDet.montos).some((k: string) => k !== 'total');
            if (!hasPerReceiptMontos) {
              curDet.montos = { total: montoBrutoConcil };
            }
            if (!curDet.montoTotal || Number(curDet.montoTotal) < montoBrutoConcil) {
              curDet.montoTotal = montoBrutoConcil;
            }
          }
          if (esCondo && !esPagoUnidadFac) {
            curDet.contribuyente = curDet.condominio?.nombre || det.condominio?.nombre || curDet.contribuyente || det.contribuyente || pago.identidad;
          } else {
            const nombreInmEspecifico = contribInfo?.contribuyente || contribInfo?.Contribuyente || contribInfo?.nombre || '';
            if (!curDet.historial_edicion_fiscal && nombreInmEspecifico) {
              curDet.contribuyente = nombreInmEspecifico;
              curDet.contribuyente_nombre = nombreInmEspecifico;
            } else {
              curDet.contribuyente = curDet.contribuyente || det.contribuyente || nombreInmEspecifico || det.recibo_caja?.[0]?.razonSocial || pago.contribuyente || pago.identidad;
            }
          }
          curDet.identidad = pago.identidad;
          if (fechaTxConciliada) curDet.fecha_transaccion = fechaTxConciliada;
          if (fechaBancoConciliada) curDet.fecha_banco = fechaBancoConciliada;
          const fechaFacturaFinal = fechaBancoConciliada || fechaTxConciliada;
          const tieneMultiFormasPago = (Array.isArray(curDet.formasPago) && curDet.formasPago.length > 1) || (Array.isArray(curDet.pagos_agregados) && curDet.pagos_agregados.length > 1);
          if (!tieneMultiFormasPago && (!esCondo || !Array.isArray(curDet.formasPago) || curDet.formasPago.length === 0)) {
            curDet.formasPago = [{
              descripcion: pago.tipo || 'Transferencia',
              fecha: fechaFacturaFinal ? new Date(`${fechaFacturaFinal}T12:00:00-04:00`).toISOString() : new Date().toISOString(),
              forma: '03',   // 03 = Transferencia bancaria
              monto: montoConciliadoNum
            }];
          }
          await actualizarPago(pago.id, { detalles: curDet });
        } catch (e) {
          console.error('Error guardando datos para factura digital conciliada:', e);
        }

      }
      // Con Diferencia: agregar monto de diferencia como saldo a favor
      if (estatus === 'Con Diferencia' && recibos.length > 0) {
        await supabase.from('facturas').update({ estado: 'Pagado' }).in('referencia', recibos);
      }

      alert('Conciliacion guardada exitosamente.');
      onSuccess({
        estado: estatus,
        tipo: tipoPagoEdit || pago.tipo,
        banco: bancoEmisor,
        referencia: refFinal,
        ...(montoConciliadoNum > 0 ? { monto: montoConciliadoNum } : {}),
        detalles: updatedDet,
      });
    } catch (e: any) { alert('Error al conciliar: ' + e.message); }
    setIsProcessing(false);
  };

  const ic = "w-full border border-slate-300 rounded px-3 py-1.5 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500";
  const icRO = "w-full border border-slate-200 rounded px-3 py-1.5 text-sm bg-slate-50 text-slate-700 cursor-not-allowed font-medium";
  const lc = "block text-xs font-semibold text-blue-600 mb-1";

  // Campos reales en la tabla inmuebles: contribuyente (min), cod_cont, direccion, clasificacion, etc.
  const esCondoModal = det.modulo === 'condominios' || (pago as any).modulo === 'condominios' || !!det.es_condominio || !!det.condominio;
  const condoCodModal = det.condominio?.codigo || det.codigo_condominio;
  const unidadCodModal = det.condominio?.lineas?.[0]?.inmueble
    || det.deuda_previa?.[0]?.inmueble
    || (det.inmueble && det.inmueble !== condoCodModal ? det.inmueble : null)
    || (det.cod_inmueble && det.cod_inmueble !== condoCodModal ? det.cod_inmueble : null)
    || (det.codigo_inmueble && det.codigo_inmueble !== condoCodModal ? det.codigo_inmueble : null);

  const idPagoLimpioModal = (pago.identidad || '').replace(/-/g, '').trim().toUpperCase();
  const idCondoLimpioModal = (det.condominio?.identidad || '').replace(/-/g, '').trim().toUpperCase();

  const lineasCondoModal = Array.isArray(det.condominio?.lineas) ? det.condominio.lineas : [];
  const tieneMultiplesLineasModal = lineasCondoModal.length > 1;
  const esModoCondoModal = (det.modo === 'CONDOMINIO') || (!det.modo && (det.isCondominio === true || det.es_condominio === true) && !unidadCodModal);

  const esModoCondoExplicitoModal = det.modo === 'CONDOMINIO' || ['completo', 'abono_locales', 'total', 'abono'].includes(String(det.modalidad_cobro || det.condominio_modo || '').toLowerCase());
  const esPagoUnidadIndividualModal = !esModoCondoExplicitoModal && (
    det.modo === 'CONTRIBUYENTE' ||
    String(det.condominio_modo || '').toLowerCase() === 'local' ||
    String(det.condominio?.modalidad || '').toUpperCase() === 'INDIVIDUAL' ||
    (!tieneMultiplesLineasModal && !!unidadCodModal && unidadCodModal !== condoCodModal) ||
    (!!idCondoLimpioModal && !!idPagoLimpioModal && idPagoLimpioModal !== idCondoLimpioModal)
  );

  const esCondoGlobal = esCondoModal && !esPagoUnidadIndividualModal;

  const nombreContrib = esCondoGlobal
    ? (det.condominio?.nombre || contribInfo?.contribuyente || det.contribuyente || '---')
    : (contribInfo?.contribuyente || contribInfo?.Contribuyente || det.contribuyente || det.recibo_caja?.[0]?.razonSocial || pago.contribuyente || '---');

  const codInmueble = esCondoGlobal
    ? (det.condominio?.codigo || contribInfo?.inmueble || det.cod_inmueble || '---')
    : (contribInfo?.inmueble || contribInfo?.cod_cont || unidadCodModal || det.cod_inmueble || det.codigo_inmueble || det.inmueble || pago.cod_inmueble || '---');

  const direccion = contribInfo?.direccion || contribInfo?.Direccion || det.recibo_caja?.[0]?.domicilioFiscal || '---';
  const clasificacion = contribInfo?.clasificacion || contribInfo?.Clasificacion || '---';
  const identidad = esCondoGlobal
    ? (det.condominio?.identidad || contribInfo?.identidad || pago.identidad || '---')
    : (contribInfo?.identidad || pago.identidad || det.identidad || det.recibo_caja?.[0]?.rifCi || '---');

  const telefono = contribInfo?.telefono || det.telefono || '---';
  const correo = contribInfo?.correo_electronico || contribInfo?.correo || det.correo || '---';

  const actividadPrincipal = esCondoGlobal
    ? `Condominio ${det.condominio?.tipo || 'Comercial'}`
    : (cleanClasificacionActividad(contribInfo?.actividad_principal || contribInfo?.Actividad || det.condominio?.lineas?.[0]?.actividad || det.actividad || '') || 'Servicio de Aseo Urbano');
  const saldoFavor = (contribInfo?._saldoFavor || 0).toFixed(2);
  const deudaTotal = (contribInfo?._deudaTotal || 0).toFixed(2);
  const totalInmuebles = contribInfo?._totalInmuebles || 1;
  const estadoCont = contribInfo?.estado || 'Activo';

  const estatusColor: Record<string, string> = {
    Aprobado: 'bg-green-100 border-green-400',
    Rechazado: 'bg-red-100 border-red-400',
    'Con Diferencia': 'bg-amber-100 border-amber-400',
  };

  return (
    <>
      <div className="fixed inset-0 bg-black/60 z-40 flex items-center justify-center p-4 overflow-y-auto" onClick={onClose}>
        <div className="bg-white rounded-xl shadow-2xl w-full max-w-4xl my-4" onClick={e => e.stopPropagation()}>
          <div className="text-center py-4 border-b border-slate-200 bg-slate-50 rounded-t-xl">
            <h2 className="text-xl font-bold text-slate-800 uppercase tracking-wider">Conciliacion de Pagos</h2>
          </div>
          <div className="p-6 space-y-4">

            {/* MULTI-TRANSFERENCIAS VINCULADAS */}
            {pagosVinculados.length > 1 && (
              <div className="bg-indigo-50 border border-indigo-200 rounded-xl p-4 shadow-sm">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-3">
                  <div className="flex items-center gap-2">
                    <span className="p-1.5 bg-indigo-600 text-white rounded text-xs font-black">🔗</span>
                    <div>
                      <h4 className="font-bold text-xs text-indigo-900 uppercase tracking-wide">
                        Operación con Múltiples Transferencias ({pagosVinculados.length} pagos vinculados)
                      </h4>
                      <p className="text-[11px] text-indigo-700">
                        Este pago forma parte de una liquidación dividida en varias transferencias bancarias.
                      </p>
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-xs font-bold text-slate-500 uppercase">Total Combinado</div>
                    <div className="text-sm font-black text-indigo-900">
                      Bs. {formatBs(pagosVinculados.reduce((s, p) => s + (parseFloat(String(p.monto || '0')) || 0), 0))}
                    </div>
                  </div>
                </div>

                <div className="space-y-1.5 mb-3">
                  {pagosVinculados.map((pv: any, pidx: number) => {
                    const isCurrent = pv.id === pago.id;
                    const pvMonto = parseFloat(String(pv.monto || '0')) || 0;
                    return (
                      <div
                        key={pv.id || pidx}
                        className={`flex items-center justify-between text-xs p-2 rounded-lg border transition-all ${isCurrent
                            ? 'bg-indigo-100/90 border-indigo-300 font-bold shadow-xs'
                            : 'bg-white border-indigo-100 hover:bg-indigo-50/50'
                          }`}
                      >
                        <div className="flex items-center gap-2">
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-200 text-indigo-900 font-mono font-bold">
                            #{pidx + 1}
                          </span>
                          <span className="font-mono text-slate-800">{pv.referencia || 'Sin Referencia'}</span>
                          <span className="text-slate-500 text-[11px]">({pv.banco || pv.tipo || 'Transferencia'})</span>
                          {isCurrent && (
                            <span className="text-[10px] bg-indigo-600 text-white px-1.5 py-0.5 rounded font-black tracking-wider uppercase">
                              Pago en Pantalla
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-3">
                          <span
                            className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${pv.estado === 'Aprobado'
                                ? 'bg-green-100 text-green-700'
                                : pv.estado === 'Rechazado'
                                  ? 'bg-red-100 text-red-700'
                                  : 'bg-amber-100 text-amber-700'
                              }`}
                          >
                            {pv.estado || 'Por Verificar'}
                          </span>
                          <span className="font-bold font-mono text-slate-900">
                            Bs. {formatBs(pvMonto)}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>

                <label className="flex items-center gap-2 cursor-pointer bg-white/80 p-2 rounded-lg border border-indigo-200 hover:bg-white transition-colors">
                  <input
                    type="checkbox"
                    checked={conciliarTodoElGrupo}
                    onChange={(e) => setConciliarTodoElGrupo(e.target.checked)}
                    className="w-4 h-4 text-indigo-600 rounded focus:ring-indigo-500"
                  />
                  <span className="text-xs text-indigo-900 font-bold">
                    Al Aprobar: aprobar simultáneamente todas las transferencias vinculadas de este grupo
                  </span>
                </label>
              </div>
            )}

            {/* INFO CONTRIBUYENTE — Solo lectura - TODOS los datos */}
            <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
              <div className="flex items-center justify-between mb-3">
                <p className="text-xs font-bold text-blue-700 uppercase tracking-wide flex items-center gap-2">
                  <Building2 size={14} /> Información del Contribuyente
                  {loadingContrib && <span className="text-[10px] text-blue-400 font-normal animate-pulse">(cargando...)</span>}
                </p>
                <div className="flex gap-2 text-[10px]">
                  <span className={`px-2 py-0.5 rounded-full font-bold ${estadoCont === 'Activo' ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'}`}>{estadoCont}</span>
                  <span className="px-2 py-0.5 rounded-full bg-blue-100 text-blue-700 font-bold">{totalInmuebles} inmueble{totalInmuebles !== 1 ? 's' : ''}</span>
                </div>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className={lc}>RIF / Cédula</label>
                  <input value={identidad} readOnly className={icRO} />
                </div>
                <div>
                  <label className={lc}>Nombre / Razón Social</label>
                  <input value={nombreContrib} readOnly className={icRO} />
                </div>
                <div>
                  <label className={lc}>Código Inmueble</label>
                  <input value={codInmueble} readOnly className={icRO} />
                </div>
                <div className="col-span-2">
                  <label className={lc}>Actividad / Inmueble</label>
                  <input value={actividadPrincipal} readOnly className={icRO} />
                </div>
                <div>
                  <label className={lc}>Estado</label>
                  <input value={estadoCont} readOnly className={`${icRO} ${estadoCont === 'Activo' ? 'text-green-700' : 'text-red-700'} font-bold`} />
                </div>
                <div className="col-span-2">
                  <label className={lc}>Dirección</label>
                  <input value={direccion} readOnly className={icRO} />
                </div>
                <div>
                  <label className={lc}>Teléfono</label>
                  <input value={telefono} readOnly className={icRO} />
                </div>
                <div className="col-span-2">
                  <label className={lc}>Correo Electrónico</label>
                  <input value={correo} readOnly className={icRO} />
                </div>
              </div>
              {/* Resumen financiero */}
              <div className="grid grid-cols-2 gap-3 mt-3 pt-3 border-t border-blue-200">
                <div className="bg-red-50 border border-red-200 rounded p-2 text-center">
                  <p className="text-[10px] text-red-500 font-bold uppercase">Deuda Total en Sistema</p>
                  <p className="text-sm font-black text-red-700">Bs. {fmt(parseFloat(deudaTotal))}</p>
                  {hayRecalculo && deudaRecalculada > 0 && (
                    <p className="text-[10px] font-bold text-amber-700 mt-0.5 border-t border-red-200 pt-0.5">
                      ? Con tasa {tasaNum.toFixed(2)}: Bs. {fmt(deudaRecalculada)}
                    </p>
                  )}
                </div>
                <div className="bg-green-50 border border-green-200 rounded p-2 text-center">
                  <p className="text-[10px] text-green-500 font-bold uppercase">Saldo a Favor</p>
                  <p className="text-sm font-black text-green-700">Bs. {fmt(parseFloat(saldoFavor))}</p>
                </div>
              </div>
            </div>

            {/* DATOS DEL PAGO */}
            <div className="grid grid-cols-4 gap-4">
              <div><label className={lc}>Forma de Pago</label>
                <select value={tipoPagoEdit} onChange={e => setTipoPagoEdit(e.target.value)} className={ic}>
                  {Array.from(new Set([pago.tipo || 'Transferencia', 'Transferencia', 'Transferencia (Web)', 'Debito', 'Pago Móvil', 'Saldo a Favor', 'Nota de Crédito'])).filter(Boolean).map(tp => (
                    <option key={tp} value={tp}>{tp}</option>
                  ))}
                </select>
              </div>
              <div><label className={lc}>Cajero / Operador</label>
                <input value={cajeroOperador} onChange={e => setCajeroOperador(e.target.value)} placeholder="Ej: O-carlieth" className={ic} />
              </div>
              <div><label className={lc}>Banco Emisor</label>
                <select value={bancoEmisor} onChange={e => setBancoEmisor(e.target.value)} className={ic}>
                  <option value="">-- Seleccionar --</option>
                  {bancosVenezuela.map(b => <option key={b}>{b}</option>)}
                </select>
              </div>
              <div><label className={lc}>Referencia Origen (Últimos 8 díg.)</label>
                <input
                  value={referenciaOrigen}
                  maxLength={String(tipoPagoEdit || pago.tipo || '').toUpperCase().includes('SALDO') || String(tipoPagoEdit || pago.tipo || '').toUpperCase().includes('NOTA') || referenciaOrigen.includes('-') || referenciaOrigen.includes('(+') ? 40 : 8}
                  onPaste={e => {
                    const esNcLocal = String(tipoPagoEdit || pago.tipo || '').toUpperCase().includes('SALDO') || String(tipoPagoEdit || pago.tipo || '').toUpperCase().includes('NOTA');
                    if (esNcLocal) return;
                    const pastedRaw = (e.clipboardData?.getData('text') || '').trim();
                    const soloDig = pastedRaw.replace(/\D/g, '');
                    if (soloDig.length > 0 && /^\d+$/.test(pastedRaw)) {
                      e.preventDefault();
                      setReferenciaOrigen(soloDig.length >= 8 ? soloDig.slice(-8) : soloDig.padStart(8, '0'));
                    }
                  }}
                  onChange={e => {
                    const raw = e.target.value;
                    const esNcLocal = String(tipoPagoEdit || pago.tipo || '').toUpperCase().includes('SALDO') || String(tipoPagoEdit || pago.tipo || '').toUpperCase().includes('NOTA');
                    if (esNcLocal || raw.includes('-') || raw.includes('(+')) {
                      setReferenciaOrigen(raw);
                    } else {
                      const d = raw.replace(/\D/g, '');
                      setReferenciaOrigen(d.length > 8 ? d.slice(-8) : d);
                    }
                  }}
                  placeholder="Exactamente 8 dígitos"
                  className={ic}
                />
              </div>
            </div>
            <div className="grid grid-cols-3 gap-4">
              <div><label className={lc}>Banco Receptor</label>
                <select value={bancoReceptor} onChange={e => setBancoReceptor(e.target.value)} className={ic}>
                  <option value="">-- Seleccionar Banco Receptor --</option>
                  {BANCOS_DESTINO.filter(b => b !== 'Todos').map(b => <option key={b} value={b}>{b}</option>)}
                </select>
              </div>
              <div><label className={lc}>Fecha Transacción</label>
                <input
                  type="date"
                  min="2020-01-01"
                  max="2030-12-31"
                  value={fechaTransaccion}
                  onChange={e => {
                    setFechaTransaccion(e.target.value);
                  }}
                  onBlur={e => {
                    const fixed = normalizarFechaYMD(e.target.value);
                    if (fixed && fixed !== e.target.value) setFechaTransaccion(fixed);
                  }}
                  className={ic}
                />
              </div>
              <div><label className={lc}>Fecha en Banco</label>
                <input
                  type="date"
                  min="2020-01-01"
                  max="2030-12-31"
                  value={fechaBanco}
                  onChange={e => {
                    setFechaBanco(e.target.value);
                  }}
                  onBlur={e => {
                    const fixed = normalizarFechaYMD(e.target.value);
                    if (fixed && fixed !== e.target.value) setFechaBanco(fixed);
                  }}
                  className={ic}
                />
              </div>
            </div>

            {/* VISTA PREVIA COMPROBANTE ADJUNTO (DIRECTA EN CONCILIACIÓN) */}
            {(() => {
              const compArchivos = extraerArchivosComprobante(pago);
              return (
                <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-bold text-slate-700 uppercase tracking-wide flex items-center gap-1.5">
                      <Eye size={14} className="text-blue-600" /> Comprobante(s) Adjunto(s) ({compArchivos.length})
                    </span>
                    {compArchivos.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowComp(true)}
                        className="text-xs font-bold text-blue-600 hover:text-blue-800 underline flex items-center gap-1 cursor-pointer"
                      >
                        Ver en pantalla completa
                      </button>
                    )}
                  </div>
                  {compArchivos.length === 0 ? (
                    <div className="text-center py-2 text-slate-400 text-xs italic">
                      No hay comprobante digital adjunto para este pago.
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                      {compArchivos.map((arch, i) => (
                        <div key={i} className="flex items-center justify-between p-2 bg-white border border-slate-200 rounded text-xs shadow-2xs">
                          <div className="flex items-center gap-2 truncate max-w-[70%]">
                            <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold shrink-0 ${arch.tipo === "Retención" ? "bg-purple-100 text-purple-800 border border-purple-200" : "bg-blue-100 text-blue-800 border border-blue-200"}`}>
                              {arch.tipo}
                            </span>
                            <span className="truncate font-mono text-[11px] text-slate-700 font-semibold" title={arch.name}>{arch.name}</span>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => setShowComp(true)}
                              className="px-2 py-0.5 bg-blue-50 text-blue-700 hover:bg-blue-100 rounded text-[11px] font-bold flex items-center gap-1 border border-blue-200 cursor-pointer"
                            >
                              <Eye size={12} /> Ver
                            </button>
                            <a
                              href={arch.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="px-2 py-0.5 bg-slate-100 text-slate-700 hover:bg-slate-200 rounded text-[11px] font-semibold border border-slate-200"
                            >
                              Abrir
                            </a>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}

            {/* CONCILIACIÓN */}
            <div className="grid grid-cols-4 gap-4">
              <div>
                <label className={lc}>Monto Reportado</label>
                <input value={fmt(montoReportadoNum)} readOnly className={icRO + ' font-bold text-slate-800'} />
              </div>
              <div>
                <label className={lc}>
                  {esPagoConvenio ? 'Tasa BCV (Convenio)' : 'Tasa BCV Actual'}
                  {esPagoConvenio && hayRecalculo && <span className="ml-1 text-amber-600 font-bold text-[10px]">? RECALCULANDO</span>}
                </label>
                <div className="relative">
                  <span className="absolute left-2 top-1/2 -translate-y-1/2 text-slate-400 text-xs font-bold">Bs.</span>
                  <input
                    value={tasaCustom}
                    onChange={e => { if (esPagoConvenio) setTasaCustom(e.target.value); }}
                    readOnly={!esPagoConvenio}
                    className={(esPagoConvenio ? ic : icRO) + ' pl-7 font-bold ' + (esPagoConvenio && hayRecalculo ? 'border-amber-400 bg-amber-50 text-amber-800' : 'text-slate-700')}
                    type="number"
                    step="0.01"
                    min="0"
                    placeholder={tasaOriginal ? tasaOriginal.toFixed(2) : 'Tasa BCV actual'}
                  />
                </div>
                {tasaOriginal > 0 && <p className="text-[10px] text-slate-400 mt-0.5">Tasa registrada: Bs. {tasaOriginal.toFixed(2)}</p>}
              </div>
              <div>
                <label className={lc}>Estatus de Conciliación</label>
                <select
                  value={estatus}
                  onChange={e => handleEstatusChange(e.target.value)}
                  className={`${ic} font-semibold ${estatus === 'Aprobado' ? 'text-green-700 bg-green-50 border-green-400' : estatus === 'Rechazado' ? 'text-red-700 bg-red-50 border-red-400' : 'text-amber-700 bg-amber-50 border-amber-400'}`}
                >
                  {ESTATUS_CONCILIAR.map(s => <option key={s}>{s}</option>)}
                </select>
                {estatus === 'Con Diferencia' && (
                  <p className="text-[10px] text-amber-600 mt-1 font-medium">
                    ⚠️ El monto ingresado se agregará como saldo a favor del contribuyente.
                  </p>
                )}
              </div>
              <div>
                <label className={lc}>
                  {estatus === 'Con Diferencia' ? 'Monto de Diferencia (→ Saldo a Favor)' : 'Monto Conciliado'}
                </label>
                <input
                  value={montoConciliado}
                  onChange={e => setMontoConciliado(formatLocalNumberInput(e.target.value))}
                  onBlur={e => {
                    const p = parseLocalFloat(e.target.value);
                    if (p > 0) setMontoConciliado(formatLocalNumberInput(p.toFixed(2).replace('.', ',')));
                  }}
                  className={`${ic} ${estatus === 'Aprobado' ? 'font-bold text-green-800' : ''} ${estatus === 'Con Diferencia' ? 'border-amber-400 bg-amber-50' : ''}`}
                  type="text"
                  inputMode="decimal"
                />
                {estatus === 'Aprobado' && montoConciliadoNum > totalAPagarCalc + 0.05 && (
                  <p className="text-[11px] text-emerald-600 mt-1 font-bold">
                    ✓ Excedente de Bs. {fmt(montoConciliadoNum - totalAPagarCalc)} se acreditará como Saldo a Favor con Nota de Crédito.
                  </p>
                )}
              </div>
            </div>

            {/* RESPONSABLE */}
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className={lc}>Correo Responsable</label>
                <div className="flex gap-1">
                  <input value={correoResponsable} onChange={e => setCorreoResponsable(e.target.value)} className={ic} />
                  <span className="text-blue-500 px-1 flex items-center"><Mail size={16} /></span>
                </div>
              </div>
              <div>
                <label className={lc}>Teléfono Responsable</label>
                <input value={telefonoResponsable} onChange={e => setTelefonoResponsable(e.target.value)} className={ic} />
              </div>
            </div>

            <div>
              <label className={lc}>Observaciones</label>
              <textarea value={observaciones} onChange={e => setObservaciones(e.target.value)} rows={2}
                placeholder="Observaciones de la conciliación"
                className="w-full border border-slate-300 rounded px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none" />
            </div>

            {/* RESUMEN */}
            <div className={`border rounded-lg p-4 ${estatusColor[estatus] || 'bg-slate-50 border-slate-200'}`}>
              <div className="flex justify-between items-center text-sm mb-1.5 bg-white/80 border border-slate-200 rounded px-2.5 py-1.5">
                <span className="text-slate-600 font-semibold">Período(s) a Cancelar</span>
                <span className="font-bold text-indigo-800 text-xs">{periodos}</span>
              </div>
              {((Array.isArray(det.servicios) && det.servicios.length > 0) || (Array.isArray(det.tala_poda) && det.tala_poda.length > 0)) && (
                <div className="flex justify-between items-center text-sm mb-1.5 bg-purple-50 border border-purple-200 rounded px-2.5 py-1.5">
                  <span className="text-purple-800 font-bold text-xs flex items-center gap-1">
                    🔧 Servicio Especial / Extraordinario Incluido:
                  </span>
                  <span className="font-bold text-purple-900 text-xs font-mono">
                    {[
                      ...(Array.isArray(det.servicios) ? det.servicios.map((s: any) => typeof s === 'string' ? s : s?.referencia) : []),
                      ...(Array.isArray(det.tala_poda) ? det.tala_poda.map((s: any) => typeof s === 'string' ? s : s?.referencia) : [])
                    ].filter(Boolean).join(', ')}
                  </span>
                </div>
              )}
              <div className="flex justify-between text-sm">
                <span className="text-blue-600 font-semibold">Total Documento</span>
                <span className="text-blue-600 font-bold">{fmt(totalDocumentoCalc)}</span>
              </div>
              {tieneRetencion ? (
                <>
                  <div className="flex justify-between text-xs text-slate-500 ml-4">
                    <span>IVA Total (16%)</span>
                    <span>{fmt(ivaTotalDoc)}</span>
                  </div>
                  <div className="flex justify-between text-sm ml-4">
                    <span className="text-amber-600 font-semibold">
                      Retención IVA ({Number(det.porcentaje_retencion_iva || det.porcentaje_retencion) === 100 ? '100%' : '75%'})
                    </span>
                    <span className="text-amber-600 font-bold">- {fmt(montoRetencionDoc)}</span>
                  </div>
                </>
              ) : (
                <div className="flex justify-between text-sm">
                  <span className="text-green-600 font-semibold">Total Retenciones</span>
                  <span className="text-green-600 font-bold">0,00</span>
                </div>
              )}
              <div className="flex justify-between text-sm border-t pt-1 mt-1">
                <span className="font-bold text-slate-800">Total Documento / Liquidado</span>
                <span className="font-bold text-slate-800">{fmt(totalAPagarCalc)}</span>
              </div>
              {saldoFavorUsado > 0 && (
                <div className="flex justify-between text-sm text-indigo-700 bg-indigo-50/70 p-1.5 rounded mt-1 font-semibold">
                  <span className="flex items-center gap-1">
                    <span>💳</span> Saldo a Favor / Nota de Crédito Aplicada
                  </span>
                  <span className="font-bold">- {fmt(saldoFavorUsado)}</span>
                </div>
              )}
              {saldoFavorUsado > 0 && (
                <div className="flex justify-between text-sm font-bold text-slate-900 border-t border-slate-200 pt-1 mt-1">
                  <span>Deuda Neta a Transferir por Bancos</span>
                  <span className="text-indigo-900 font-black">{fmt(totalBancosRequerido)}</span>
                </div>
              )}
              {esMultiPago && (
                <div className="flex justify-between text-xs text-indigo-800 bg-indigo-50/50 p-1.5 rounded mt-1">
                  <span>Transferencia Actual en Pantalla:</span>
                  <span className="font-bold font-mono">Bs. {fmt(montoReportadoNum)}</span>
                </div>
              )}
              {estatus === 'Aprobado' && montoConciliadoNum > totalAPagarCalc + 0.05 && (
                <div className="flex justify-between text-sm border-t pt-1 mt-1 text-emerald-700 font-bold bg-emerald-50/70 p-2 rounded">
                  <span>Saldo a Favor Generado (Nota de Crédito)</span>
                  <span>+ {fmt(montoConciliadoNum - totalAPagarCalc)}</span>
                </div>
              )}
              {/* Alerta de monto insuficiente */}
              {estatus === 'Aprobado' && !det.es_abono && esMontoInsuficiente && (
                <div className="border border-red-300 bg-red-50 text-red-800 rounded p-3 text-xs mt-2 font-medium">
                  <div className="flex items-center justify-between font-bold text-red-900 mb-1">
                    <span>⛔ MONTO INSUFICIENTE PARA APROBAR</span>
                    <span>
                      Falta: Bs. {fmt(esMultiPago && (!conciliarTodoElGrupo || pagosVinculados.length <= 1) ? faltaPorPagarIndividual : Math.max(faltaPorPagarGrupo, totalBancosRequerido - montoConciliadoNum))}
                    </span>
                  </div>
                  <p>
                    {esMultiPago && (!conciliarTodoElGrupo || pagosVinculados.length <= 1) ? (
                      <>
                        El monto ingresado (Bs. {fmt(montoConciliadoNum)}) no cubre el importe reportado para esta transferencia (Bs. {fmt(montoReportadoNum)}).
                      </>
                    ) : (
                      <>
                        El monto ingresado no cubre la totalidad de la deuda neta bancaria a pagar (Bs. {fmt(totalBancosRequerido)}).
                        Para admitir pagos parciales, seleccione el estatus <b>"Con Diferencia"</b> o regístrelo formalmente como abono en Caja.
                      </>
                    )}
                  </p>
                </div>
              )}

              {/* Diferencia pendiente cuando el pago es parcial o quedan otros inmuebles con deuda activa */}
              {(() => {
                const montoComplementosAprobados = pagosVinculados
                  .filter((pv: any) => pv.id !== pago.id && pv.estado === 'Aprobado' && !String(pv.tipo || '').toLowerCase().includes('retencion'))
                  .reduce((acc: number, pv: any) => acc + (parseFloat(String(pv.monto || '0')) || 0), 0);
                const totalCubiertoConComp = Math.max(montoConciliadoNum, montoReportadoNum) + saldoFavorUsado + montoComplementosAprobados;
                if (!(estatus === 'Aprobado' && montoConciliadoNum > 0 && totalCubiertoConComp < deudaTotalContrib - 0.05 && !esMultiPago)) return null;
                return (
                <div className="border-t pt-2 mt-1">
                  <div className="flex justify-between text-sm">
                    <span className="text-amber-700 font-bold">⚠️ Deuda Restante (Pendiente de Pago)</span>
                    <span className="text-amber-700 font-bold">- {fmt(deudaTotalContrib - totalCubiertoConComp)}</span>
                  </div>
                  {det.nota_cambio_tasa && (
                    <p className="text-xs text-amber-700 mt-1 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                      ⚠️ Ajuste por cambio de tasa BCV: {det.nota_cambio_tasa}. Tasa aplicada: {det.tasa_bcv_aplicada || det.tasa_bcv} Bs/$.
                    </p>
                  )}
                  <p className="text-xs text-slate-500 mt-1">El contribuyente tiene recibos adicionales o inmuebles pendientes no incluidos en este pago.</p>
                </div>
                );
              })()}
              {estatus === 'Aprobado' && det.nota_cambio_tasa && Math.max(montoConciliadoNum, montoReportadoNum) >= deudaTotalContrib - 0.05 && (
                <p className="text-xs text-amber-700 mt-2 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                  ⚠️ Ajuste por cambio de tasa BCV: {det.nota_cambio_tasa}. Tasa aplicada: {det.tasa_bcv_aplicada || det.tasa_bcv} Bs/$.
                </p>
              )}
              {estatus === 'Con Diferencia' && parseLocalFloat(montoConciliado) > 0 && (
                <div className="flex justify-between text-sm border-t pt-1 mt-1 text-amber-700 font-bold">
                  <span>Saldo a Favor a Acreditar</span>
                  <span>+ {fmt(parseLocalFloat(montoConciliado))}</span>
                </div>
              )}
            </div>
          </div>

          <div className="flex justify-between items-center px-6 pb-5">
            <div className="flex gap-2">
              <button onClick={() => setShowComp(true)} className="px-4 py-2 border border-red-500 text-red-600 hover:bg-red-50 rounded font-semibold text-sm">Ver Comprobante</button>
              <button onClick={() => setShowEdo(true)} className="px-4 py-2 border border-red-500 text-red-600 hover:bg-red-50 rounded font-semibold text-sm">Ver Estado de Cuenta</button>
            </div>
            <div className="flex gap-2">
              <button onClick={onClose} className="px-4 py-2 border border-slate-400 text-slate-600 hover:bg-slate-50 rounded font-semibold text-sm flex items-center gap-1"><X size={14} /> Cerrar</button>
              <button
                onClick={handleConciliar}
                disabled={isProcessing || (estatus === 'Aprobado' && esMontoInsuficiente)}
                className="px-5 py-2 bg-green-600 text-white hover:bg-green-700 disabled:opacity-40 disabled:cursor-not-allowed rounded font-bold text-sm flex items-center gap-2"
                title={estatus === 'Aprobado' && esMontoInsuficiente ? 'No puede conciliar porque el monto es insuficiente' : ''}
              >
                {isProcessing ? <RefreshCw size={14} className="animate-spin" /> : <CheckCheck size={14} />} {pago.estado === 'Aprobado' ? 'Guardar Cambios / Referencia' : 'Conciliar'}
              </button>
            </div>
          </div>
        </div>
      </div>
      {showComp && <ModalComprobante pago={pago} onClose={() => setShowComp(false)} />}
      {showEdo && <ModalEstadoCuenta pago={pago} onClose={() => setShowEdo(false)} />}
    </>
  );
}

// ─── PAGINA PRINCIPAL ────────────────────────────────────
export default function ConciliacionPage() {
  const { inmuebles, refreshUserData } = useAppContext();
  const [activeTab, setActiveTab] = useState<'pagos' | 'retenciones' | 'puntos_venta' | 'consolidado_diario'>('pagos');
  const [pagos, setPagos] = useState<Pago[]>([]);
  const [loading, setLoading] = useState(false);
  const condos = useCondominiosLigero();

  // Mapa de nombres por identidad O(1) priorizando inmuebles activos sobre eliminados + detección de RIFs con múltiples razones sociales
  const { nombresPorId, multiNombresPorId } = useMemo(() => {
    const m = new Map<string, string>();
    const activeSet = new Set<string>();
    const distinctByRif = new Map<string, Set<string>>();
    for (const i of inmuebles || []) {
      const k = (i.identidad || '').replace(/-/g, '').toUpperCase();
      const nom = String(i.contribuyente || i.nombre || '').trim();
      if (!k || !nom) continue;
      const isAct = !esEstadoInmuebleInactivo(i.estado);
      if (!m.has(k) || (!activeSet.has(k) && isAct)) {
        m.set(k, nom);
        if (isAct) activeSet.add(k);
      }
      if (!distinctByRif.has(k)) distinctByRif.set(k, new Set<string>());
      distinctByRif.get(k)!.add(nom.toUpperCase());
    }
    const multi = new Set<string>();
    distinctByRif.forEach((setNoms, rifK) => {
      if (setNoms.size > 1) multi.add(rifK);
    });
    return { nombresPorId: m, multiNombresPorId: multi };
  }, [inmuebles]);

  // Mapa de inmuebles por código O(1) priorizando activos sobre eliminados
  const inmueblesPorCodigo = useMemo(() => {
    const m = new Map<string, any>();
    for (const i of inmuebles || []) {
      if (!i.inmueble) continue;
      const codK = String(i.inmueble).trim().toUpperCase();
      const prev = m.get(codK);
      if (!prev || (esEstadoInmuebleInactivo(prev.estado) && !esEstadoInmuebleInactivo(i.estado))) {
        m.set(codK, i);
      }
    }
    return m;
  }, [inmuebles]);

  const resolverNombreNormalPago = useCallback((pago: any, det: any, condoCod?: string | null): string => {
    const d = det || {};
    if (d.historial_edicion_fiscal && d.contribuyente) {
      return String(d.contribuyente).trim();
    }
    const idKey = String(pago?.identidad || d?.identidad || '').replace(/-/g, '').toUpperCase();
    const codEsp = extraerCodigoInmueblePago(pago, d, condoCod);
    const inmEsp = codEsp ? inmueblesPorCodigo.get(codEsp) : null;
    const nombreInmEsp = String(inmEsp?.contribuyente || inmEsp?.nombre || '').trim();
    const emitidaFiscal = Boolean(d?.factura_digital?.emitida || d?.factura_digital?.numero_control);

    if (nombreInmEsp) {
      if ((!pago?.contribuyente && !d?.contribuyente) || (multiNombresPorId.has(idKey) && !emitidaFiscal)) {
        return nombreInmEsp;
      }
    }
    return (
      pago?.contribuyente ||
      d?.contribuyente ||
      nombreInmEsp ||
      d?.recibo_caja?.[0]?.razonSocial ||
      nombresPorId.get(idKey) ||
      '---'
    );
  }, [inmueblesPorCodigo, multiNombresPorId, nombresPorId]);

  const [filtros, setFiltros] = useState<Filtros>({
    desde: (() => {
      const d = new Date();
      d.setDate(d.getDate() - 30);
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Caracas' }).format(d);
    })(),
    hasta: new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Caracas' }).format(new Date()),
    estatus: 'Todos', bancoDestino: 'Todos', formaPago: 'Todos', referencia: '', monto: '', modulo: 'Todos',
  });
  const [busquedaInput, setBusquedaInput] = useState('');
  const [montoInput, setMontoInput] = useState('');
  const reqIdRef = useRef(0);
  const [pagoSel, setPagoSel] = useState<Pago | null>(null);
  const [mode, setMode] = useState<'conciliar' | 'comprobante' | 'edoCuenta' | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setFiltros(f => (f.referencia === busquedaInput ? f : { ...f, referencia: busquedaInput }));
    }, 350);
    return () => clearTimeout(timer);
  }, [busquedaInput]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setFiltros(f => (f.monto === montoInput ? f : { ...f, monto: montoInput }));
    }, 350);
    return () => clearTimeout(timer);
  }, [montoInput]);

  const fetchPagos = useCallback(async () => {
    const currentReqId = ++reqIdRef.current;
    setLoading(true);
    try {
      const tieneTermino = Boolean(filtros.referencia && filtros.referencia.trim());
      const soloVerificacion = filtros.estatus === 'Por Verificar';

      let extraMatchingIds: string[] = [];
      if (tieneTermino) {
        const term = filtros.referencia.trim();
        if (/^[A-Za-z0-9_-]{3,}$/.test(term)) {
          try {
            const { data: dbInms } = await supabase
              .from('inmuebles')
              .select('identidad')
              .or(`inmueble.ilike.%${term}%,cod_cont.ilike.%${term}%`)
              .limit(50);
            if (dbInms && dbInms.length > 0) {
              extraMatchingIds = dbInms.map((i: any) => i.identidad).filter(Boolean);
            }
          } catch (_) { }
        }
      }

      const armar = () => {
        const maxRows = (!tieneTermino && (filtros.desde || filtros.hasta)) ? 10000 : 1500;
        let q = supabase.from('pagos_reportados').select('*').neq('tipo', 'Retencion de IVA').order('created_at', { ascending: false }).limit(maxRows);
        // Si hay búsqueda por término o se busca 'Por Verificar', no limitar por fecha;
        // con rango de fecha, ampliar ventana de created_at (+/- 45 días) y filtrar exactamente por Fecha de Emisión.
        if (!tieneTermino && !soloVerificacion && filtros.desde) {
          const dIni = new Date(filtros.desde + 'T04:00:00.000Z');
          dIni.setDate(dIni.getDate() - 45);
          q = q.gte('created_at', dIni.toISOString());
        }
        if (!tieneTermino && !soloVerificacion && filtros.hasta) {
          const dFin = new Date(filtros.hasta + 'T04:00:00Z');
          dFin.setDate(dFin.getDate() + 46);
          q = q.lte('created_at', dFin.toISOString());
        }
        if (!tieneTermino && filtros.estatus !== 'Todos') q = q.eq('estado', filtros.estatus);
        if (filtros.formaPago !== 'Todos') {
          if (filtros.formaPago === 'Punto de Venta') {
            q = q.in('tipo', ['Debito', 'Débito', 'Credito', 'Crédito', 'Punto de Venta', 'Punto', 'TMD', 'TVD']);
          } else if (filtros.formaPago === 'TMD (Master)') {
            q = q.in('tipo', ['TMD', 'TMD (Master)']);
          } else if (filtros.formaPago === 'TVD (Visa)') {
            q = q.in('tipo', ['TVD', 'TVD (Visa)']);
          } else if (filtros.formaPago === 'Transferencia') {
            q = q.in('tipo', ['Transferencia', 'Transferencia (Web)']);
          } else if (filtros.formaPago === 'Saldo a Favor / Nota de Crédito') {
            q = q.in('tipo', ['Saldo a Favor', 'Nota de Crédito', 'Nota de Credito']);
          } else {
            q = q.eq('tipo', filtros.formaPago);
          }
        }
        if (tieneTermino) {
          const term = filtros.referencia.trim();
          const rifsMatching = Array.from(condos.values())
            .filter((c: any) => (c.nombre || '').toLowerCase().includes(term.toLowerCase()) ||
              (c.codigo || '').toLowerCase().includes(term.toLowerCase()) ||
              (c.identidad || '').toLowerCase().includes(term.toLowerCase()))
            .map((c: any) => c.identidad)
            .filter(Boolean);
          const termLower = term.toLowerCase();
          const inmsMatching = (inmuebles || [])
            .filter((i: any) => (i.inmueble || '').toLowerCase().includes(termLower) ||
              (i.cod_cont || '').toLowerCase().includes(termLower) ||
              (i.contribuyente || i.nombre || '').toLowerCase().includes(termLower))
            .map((i: any) => i.identidad)
            .filter(Boolean);
          const allMatchingIds = Array.from(new Set([...rifsMatching, ...inmsMatching, ...extraMatchingIds]));

          const termUlt8 = /^\d{9,}$/.test(term) ? term.slice(-8) : '';
          const orParts = [
            `referencia.ilike.%${term}%`,
            ...(termUlt8 ? [`referencia.ilike.%${termUlt8}%`] : []),
            `identidad.ilike.%${term}%`,
            `detalles->condominio->>nombre.ilike.%${term}%`,
            `detalles->condominio->>codigo.ilike.%${term}%`,
            `detalles->>condominio_nombre.ilike.%${term}%`,
            `detalles->>contribuyente.ilike.%${term}%`,
            `detalles->>contribuyente_nombre.ilike.%${term}%`,
            `detalles->>codigo_inmueble.ilike.%${term}%`,
            `detalles->>cod_inmueble.ilike.%${term}%`,
            `detalles->>inmueble.ilike.%${term}%`,
            `detalles->>recibos.ilike.%${term}%`,
            `detalles->factura_digital->>numero_control.ilike.%${term}%`,
            `detalles->factura_digital->>numero_documento.ilike.%${term}%`
          ];
          if (allMatchingIds.length > 0) {
            orParts.push(`identidad.in.(${allMatchingIds.slice(0, 50).join(',')})`);
          }
          q = q.or(orParts.join(','));
        }
        if (filtros.monto) {
          const montoNum = parseMontoBusqueda(filtros.monto);
          if (montoNum !== null) {
            const sRaw = String(filtros.monto).trim();
            const tieneDecimales = sRaw.includes(',') || (sRaw.includes('.') && !/^\d{1,3}\.\d{3}$/.test(sRaw));
            if (tieneDecimales) {
              q = q.gte('monto', Number((montoNum - 0.05).toFixed(2))).lte('monto', Number((montoNum + 0.05).toFixed(2)));
            } else {
              q = q.gte('monto', Number((montoNum - 0.05).toFixed(2))).lte('monto', Number((montoNum + 0.99).toFixed(2)));
            }
          }
        }
        return q;
      };
      let result: any[] = [];
      if (tieneTermino) {
        // Con término de búsqueda específica, se ejecuta una consulta ultrarrápida indexada
        let q = armar();
        if (filtros.modulo === 'Contribuyentes') q = q.neq('modulo', 'condominios');
        const { data } = await q;
        result = data || [];
        // Incluir todos los pagos hermanos del mismo contribuyente (ej. anticipo + diferencia + otros meses) para ver la trazabilidad completa de cada factura
        const matchedIdentidades = Array.from(new Set(result.map((r: any) => r.identidad).filter(Boolean)));
        if (matchedIdentidades.length > 0 && matchedIdentidades.length <= 25) {
          let qSiblings = supabase
            .from('pagos_reportados')
            .select('*')
            .neq('tipo', 'Retencion de IVA')
            .in('identidad', matchedIdentidades)
            .order('created_at', { ascending: false })
            .limit(200);
          if (filtros.modulo === 'Contribuyentes') qSiblings = qSiblings.neq('modulo', 'condominios');
          const { data: siblingRows } = await qSiblings;
          if (siblingRows && siblingRows.length > 0) {
            const byId = new Map<string, any>();
            result.forEach((r: any) => byId.set(r.id, r));
            siblingRows.forEach((r: any) => { if (!byId.has(r.id)) byId.set(r.id, r); });
            result = Array.from(byId.values()).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
          }
        }
      } else if (filtros.modulo.startsWith('Condominios')) {
        // Pagos generales de condominios: del módulo / marcados, y por RIF del condominio (en lotes)
        const lotes = [armar().or(OR_CONDOMINIOS)];
        const rifs = rifsCondominios(condos);
        for (let i = 0; i < rifs.length; i += 150) lotes.push(armar().in('identidad', rifs.slice(i, i + 150)));
        const res = await Promise.all(lotes);
        const porId = new Map<string, any>();
        res.forEach(r => (r.data || []).forEach((p: any) => porId.set(p.id, p)));
        result = [...porId.values()].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, (filtros.desde || filtros.hasta) ? 10000 : 1500);
      } else {
        let q = armar();
        if (filtros.modulo === 'Contribuyentes') q = q.neq('modulo', 'condominios');
        const { data } = await q;
        result = data || [];
      }
      // Filtrar estrictamente: solo pagos bancarios activos/conciliables en la vista general,
      // pero si el operador busca un código/referencia/RIF específico (tieneTermino) con Estatus=Todos,
      // permitir ver pagos cuya factura fue anulada para trazabilidad completa.
      const pagoPorIdFetch = new Map<string, any>(result.map((r: any) => [String(r.id), r]));
      result = result.filter((p: any) => {
        if (p.tipo === 'Retencion de IVA') return false;
        if (String(p.referencia || '').startsWith('RET-')) return false;
        const det = parseDetalles(p.detalles);
        if (det.es_subfactura_dividida === true) return false;
        if (det.pago_vinculado && p.banco === 'N/A') return false;
        if (!tieneTermino || filtros.estatus !== 'Todos') {
          const estNorm = String(p.estado || '').trim().toLowerCase();
          if (estNorm === 'anulado' || estNorm.startsWith('anulad')) return false;
          if (det.anulado || det.factura_digital?.anulada || det.factura_anulada) return false;
        }
        if (!tieneTermino && !soloVerificacion && (filtros.desde || filtros.hasta)) {
          const fEmYmd = fechaEmisionEfectivaDe(p, det, pagoPorIdFetch);
          if (filtros.desde && fEmYmd && fEmYmd < filtros.desde) return false;
          if (filtros.hasta && fEmYmd && fEmYmd > filtros.hasta) return false;
        }
        return pasaFiltroModulo(p, filtros.modulo, condos);
      });

      if (filtros.referencia && filtros.referencia.trim()) {
        const t = filtros.referencia.trim().toLowerCase();
        const tUlt8 = /^\d{9,}$/.test(t) ? t.slice(-8) : '';
        const coincideDirecto = (p: any) => {
          const ref = (p.referencia || '').toLowerCase();
          const iden = (p.identidad || '').toLowerCase();
          const det = parseDetalles(p.detalles);
          const condo = infoCondominioPago(p, condos);
          const condoNom = (condo?.nombre || det.condominio?.nombre || det.condominio_nombre || '').toLowerCase();
          const condoCod = [
            condo?.codigo,
            det.condominio?.codigo,
            det.codigo_inmueble,
            det.cod_inmueble,
            det.inmueble,
            det.factura_digital?.numero_control,
            det.factura_digital?.numero_documento,
          ].filter(Boolean).join(' ').toLowerCase();
          const cont = [
            det.contribuyente,
            det.contribuyente_nombre,
            p.contribuyente,
            resolverNombreNormalPago(p, det, condo?.codigo || det.condominio?.codigo),
          ].filter(Boolean).join(' ').toLowerCase();
          const recibosStr = Array.isArray(det.recibos) ? det.recibos.join(' ').toLowerCase() : '';
          const refsAgregadas = [
            ...(Array.isArray(det.pagos_agregados) ? det.pagos_agregados.map((x: any) => x?.referencia || '') : []),
            ...(Array.isArray(det.formasPago) ? det.formasPago.map((x: any) => x?.referencia || '') : []),
            det.referencias_integradas || '',
          ].join(' ').toLowerCase();
          const matchExtra = extraMatchingIds.some(emId => iden.includes(emId.toLowerCase()));
          const matchUlt8 = Boolean(tUlt8 && (ref.includes(tUlt8) || refsAgregadas.includes(tUlt8)));
          return ref.includes(t) || matchUlt8 || iden.includes(t) || condoNom.includes(t) || condoCod.includes(t) || cont.includes(t) || recibosStr.includes(t) || refsAgregadas.includes(t) || matchExtra;
        };
        const identidadesCoincidentes = new Set(
          result.filter(coincideDirecto).map((p: any) => String(p.identidad || '').trim().toUpperCase()).filter(Boolean)
        );
        result = result.filter((p: any) => coincideDirecto(p) || identidadesCoincidentes.has(String(p.identidad || '').trim().toUpperCase()));
      }
      if (filtros.bancoDestino !== 'Todos') {
        result = result.filter((p: any) => {
          const det = parseDetalles(p.detalles);
          return (p.banco_destino || det.banco_destino || '').includes(filtros.bancoDestino.split(' - ')[0]);
        });
      }
      if (filtros.monto) {
        const montoNum = parseMontoBusqueda(filtros.monto);
        if (montoNum !== null) {
          const sRaw = String(filtros.monto).trim();
          const tieneDecimales = sRaw.includes(',') || (sRaw.includes('.') && !/^\d{1,3}\.\d{3}$/.test(sRaw));
          result = result.filter((p: any) => {
            const det = parseDetalles(p.detalles);
            const mP = parseFloat(String(p.monto || 0).replace(',', '.')) || 0;
            const mC = parseFloat(String(det.monto_conciliado || 0).replace(',', '.')) || 0;
            const mT = parseFloat(String(det.montoTotal || 0).replace(',', '.')) || 0;
            const subMontos = (Array.isArray(det.pagos_agregados) ? det.pagos_agregados : [])
              .map((pa: any) => parseFloat(String(pa?.monto || 0)) || 0);
            const fpMontos = (Array.isArray(det.formasPago) ? det.formasPago : [])
              .map((fp: any) => parseFloat(String(fp?.monto || 0)) || 0);
            const todosMontos = [mP, mC, mT, ...subMontos, ...fpMontos].filter(x => x > 0);
            return todosMontos.some(val => Math.abs(val - montoNum) <= 0.05 || (!tieneDecimales && Math.floor(val) === Math.floor(montoNum)));
          });
        }
      }
      if (currentReqId !== reqIdRef.current) return;
      setPagos(result);
    } catch (e) {
      if (currentReqId !== reqIdRef.current) return;
      console.error(e);
    }
    if (currentReqId === reqIdRef.current) setLoading(false);
  }, [filtros, condos, inmuebles]);

  useEffect(() => { fetchPagos(); }, [fetchPagos]);

  const abrir = (pago: Pago, m: 'conciliar' | 'comprobante' | 'edoCuenta') => { setPagoSel(pago); setMode(m); };
  const cerrar = () => { setPagoSel(null); setMode(null); };
  const onSuccess = async (updatedPago?: Partial<Pago>) => {
    const idRefresh = pagoSel?.identidad;
    const targetId = pagoSel?.id;
    if (targetId && updatedPago) {
      setPagos(prev => prev.map(p => p.id === targetId ? { ...p, ...updatedPago } : p));
    }
    cerrar();
    if (idRefresh && refreshUserData) {
      await refreshUserData(idRefresh).catch(() => { });
    }
    fetchPagos();
  };

  const estatusCls = (e: string) => {
    if (e === 'Aprobado') return 'text-green-600 font-bold';
    if (e === 'Por Verificar' || e === 'Pendiente') return 'text-yellow-600 font-bold';
    if (e === 'Rechazado') return 'text-red-600 font-bold';
    return 'text-slate-600';
  };

  const filas: React.ReactNode[] = [];
  let totalCondo = 0, cantCondo = 0;
  pagos.forEach((pago, idx) => {
    const det = parseDetalles(pago.detalles);
    const condo = infoCondominioPago(pago, condos);
    const cajeroStr = det.cajero || det.caja || det.usuario || '';
    const cajeroInfo = cajeroStr ? ' Cajero => ' + cajeroStr : '';
    const subDocsStr = det.subfacturas_emitidas && typeof det.subfacturas_emitidas === 'object'
      ? Object.values(det.subfacturas_emitidas).map((sf: any) => sf?.numero_documento || sf?.numero_control).filter(Boolean).join(' / ')
      : '';
    const numDocReal = subDocsStr || det.factura_digital?.numero_documento || det.factura_digital?.numero_control || det.doc_nro || det.numero_factura || det.recibo_caja?.[0]?.reciboNo || det.recibo_caja?.[0]?.controlWeb || det.recibo_no || '';
    const docInfo = 'id pago => ' + pago.id + ' Documento Nro. => ' + (numDocReal || '---') + cajeroInfo + ' Responsable => ' + (det.responsable || '---') + ' Analista => ' + (det.analista || '---');
    const esPendiente = pago.estado === 'Por Verificar' || pago.estado === 'Pendiente';
    const esAprobado = pago.estado === 'Aprobado';
    const m = parseFloat(String(pago.monto || '0').replace(/[^0-9.]/g, ''));
    if (condo) { totalCondo += m || 0; cantCondo++; }
    const mismoGrupoQueAnterior = condo?.grupo && idx > 0 && infoCondominioPago(pagos[idx - 1], condos)?.grupo?.id === condo.grupo.id;
    const pagsBancariosReales = Array.isArray(det.pagos_agregados)
      ? det.pagos_agregados.filter((pa: any) => {
        const m = String(pa?.metodo || pa?.tipo || pa?.descripcion || pa?.referencia || '').toLowerCase();
        return !m.includes('saldo a favor') && !m.includes('saldo favor') && !m.includes('nota de credito') && !m.includes('desc. saldo');
      })
      : [];
    const esMultiTransfReal = Boolean(
      /transfer/i.test(String(pago.tipo || '')) &&
      ((pago.grupo_pago || (!det.vinculado_a_referencia && (det.pago_principal_id || det.es_pago_adicional))) || pagsBancariosReales.length > 1)
    );
    filas.push(
      <tr key={'doc' + idx} className={`${condo ? 'bg-emerald-50' : 'bg-slate-100'} border-t ${mismoGrupoQueAnterior ? 'border-dashed border-sky-300' : 'border-slate-200'}`}>
        <td colSpan={10} className="px-3 py-1 text-xs text-slate-600 font-mono truncate">
          {condo && (
            <span className="inline-flex items-center gap-1.5 mr-2 font-sans align-middle flex-wrap">
              <span className="px-1.5 py-0.5 rounded bg-emerald-600 text-white text-[10px] font-black">CONDOMINIO{condo.residencial === true ? ' · RESIDENCIAL' : condo.residencial === false ? ' · COMERCIAL' : ''}</span>
              <span className="text-[11px] font-bold text-emerald-900">{condo.nombre}{condo.codigo ? ` (${condo.codigo})` : ''}</span>
              <span className={`px-1.5 py-0.5 rounded text-[10px] font-black ${condo.facturaA === 'CONTRIBUYENTE' ? 'bg-sky-100 text-sky-800 border border-sky-300' : 'bg-white text-emerald-800 border border-emerald-300'}`}>
                Factura a: {condo.facturaA === 'CONTRIBUYENTE' ? 'el contribuyente' : 'el condominio'}
              </span>
              {condo.grupo && <span className="px-1.5 py-0.5 rounded bg-sky-600 text-white text-[10px] font-black">Pago repartido · parte {condo.grupo.parte} de {condo.grupo.partes} · total Bs {fmt(condo.grupo.montoTotal)}</span>}
              {esMultiTransfReal && (() => {
                const esAnticipo = Boolean(det.tipo_registro_multi === 'ANTICIPO' || (det.es_abono && !(Number(det.abono_previo_descontado) > 0)));
                const esDif = !esAnticipo && Boolean(det.tipo_registro_multi === 'DIFERENCIA' || Number(det.abono_previo_descontado) > 0 || (det.es_pago_adicional && (pago.grupo_pago || !det.vinculado_a_referencia)));
                return (
                  <span className="px-1.5 py-0.5 rounded bg-indigo-600 text-white text-[10px] font-black">
                    🔗 MULTI-TRANSFERENCIA {esDif ? '· DIFERENCIA' : '· ANTICIPO'}
                  </span>
                );
              })()}
            </span>
          )}
          {!condo && esMultiTransfReal && (() => {
            const esAnticipo = Boolean(det.tipo_registro_multi === 'ANTICIPO' || (det.es_abono && !(Number(det.abono_previo_descontado) > 0)));
            const esDif = !esAnticipo && Boolean(det.tipo_registro_multi === 'DIFERENCIA' || Number(det.abono_previo_descontado) > 0 || (det.es_pago_adicional && (pago.grupo_pago || !det.vinculado_a_referencia)));
            return (
              <span className="inline-flex items-center gap-1.5 mr-2 font-sans align-middle">
                <span className="px-1.5 py-0.5 rounded bg-indigo-600 text-white text-[10px] font-black">
                  🔗 MULTI-TRANSFERENCIA {esDif ? '· DIFERENCIA' : '· ANTICIPO'}
                </span>
                {esDif && (
                  <span className="px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-800 border border-indigo-300 text-[10px] font-bold">Transferencia Adicional</span>
                )}
              </span>
            );
          })()}
          {(() => {
            const pTexto = resolverPeriodoFactura(pago, det);
            if (!pTexto || pTexto === 'Servicio de Aseo Urbano Comercial') return null;
            return (
              <span className="inline-flex items-center gap-1 mr-2 px-1.5 py-0.5 rounded bg-blue-100 text-blue-900 border border-blue-300 font-sans text-[10px] font-bold align-middle">
                📅 Período: {pTexto}
              </span>
            );
          })()}
          {Array.isArray(det.servicios) && det.servicios.length > 0 && (
            <span className="inline-flex items-center gap-1 mr-2 px-1.5 py-0.5 rounded bg-purple-100 text-purple-900 border border-purple-300 font-sans text-[10px] font-bold align-middle">
              🔧 Servicio Especial: {det.servicios.map((s: any) => typeof s === 'string' ? s : s?.referencia).filter(Boolean).join(', ')}
            </span>
          )}
          {Array.isArray(det.tala_poda) && det.tala_poda.length > 0 && (
            <span className="inline-flex items-center gap-1 mr-2 px-1.5 py-0.5 rounded bg-green-100 text-green-900 border border-green-300 font-sans text-[10px] font-bold align-middle">
              🌲 Tala y Poda: {det.tala_poda.map((s: any) => typeof s === 'string' ? s : s?.referencia).filter(Boolean).join(', ')}
            </span>
          )}
          {det.factura_digital?.url && (
            <a
              href={det.factura_digital.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 mr-2 px-1.5 py-0.5 rounded bg-emerald-100 hover:bg-emerald-200 text-emerald-900 border border-emerald-300 font-sans text-[10px] font-bold align-middle transition-colors cursor-pointer"
              title="Ver Factura Digital Electrónica (SENIAT)"
            >
              <FileText size={11} className="text-emerald-700" />
              <span>Factura {det.factura_digital.numero_control || det.factura_digital.numero_documento || ''}</span>
            </a>
          )}
          {docInfo}
        </td>
      </tr>,
      <tr key={'d' + idx} className="hover:bg-blue-50/30 transition-colors border-b border-slate-100">
        <td className="px-3 py-2 text-xs font-mono text-slate-700">
          {(() => {
            const esCondo = Boolean(condo || det.modulo === 'condominios' || det.es_condominio || det.condominio);
            const condoNom = det.condominio?.nombre || condo?.nombre;
            const condoCod = det.condominio?.codigo || condo?.codigo;
            const condoRif = det.condominio?.identidad || (condo as any)?.identidad;
            const unidadCod = det.condominio?.lineas?.[0]?.inmueble
              || det.deuda_previa?.[0]?.inmueble
              || (det.inmueble && det.inmueble !== condoCod ? det.inmueble : null)
              || (det.cod_inmueble && det.cod_inmueble !== condoCod ? det.cod_inmueble : null)
              || (det.codigo_inmueble && det.codigo_inmueble !== condoCod ? det.codigo_inmueble : null);

            const idPagoLimpio = (pago.identidad || '').replace(/-/g, '').trim().toUpperCase();
            const idCondoLimpio = (condoRif || '').replace(/-/g, '').trim().toUpperCase();

            const lineasCondo = Array.isArray(det.condominio?.lineas) ? det.condominio.lineas : [];
            const tieneMultiplesLineas = lineasCondo.length > 1;

            const esModoCondoExplicito = det.modo === 'CONDOMINIO' || ['completo', 'abono_locales', 'total', 'abono'].includes(String(det.modalidad_cobro || det.condominio_modo || '').toLowerCase());
            const esPagoUnidadIndividual = !esModoCondoExplicito && (
              det.modo === 'CONTRIBUYENTE' ||
              String(det.condominio_modo || '').toLowerCase() === 'local' ||
              String(det.condominio?.modalidad || '').toUpperCase() === 'INDIVIDUAL' ||
              (!tieneMultiplesLineas && !!unidadCod && unidadCod !== condoCod) ||
              (!!idCondoLimpio && !!idPagoLimpio && idPagoLimpio !== idCondoLimpio)
            );

            const nombreNormal = resolverNombreNormalPago(pago, det, condoCod);

            if (esCondo && !esPagoUnidadIndividual) {
              return (
                <div>
                  <div className="font-bold font-sans text-[11px] truncate max-w-[170px]" title={condoNom || nombreNormal}>{condoNom || nombreNormal}</div>
                  <div className="text-[10px] text-slate-500">{condoRif || pago.identidad}</div>
                </div>
              );
            }

            // Pago individual / por local
            const subLocal = det.condominio?.lineas?.[0]?.numero ? `Local ${det.condominio.lineas[0].numero}` : (unidadCod || null);
            const subCondo = condoNom ? (subLocal ? `${condoNom} · ${subLocal}` : condoNom) : null;
            return (
              <div>
                <div className="font-bold font-sans text-[11px] truncate max-w-[170px]" title={nombreNormal}>{nombreNormal}</div>
                {subCondo && <div className="text-[10px] text-slate-600 truncate max-w-[170px]" title={subCondo}>{subCondo}</div>}
                <div className="text-[10px] text-slate-500">{pago.identidad || det.identidad}</div>
              </div>
            );
          })()}
        </td>
        <td className="px-3 py-2 text-xs text-slate-600">
          {(() => {
            const esCondo = Boolean(condo || det.modulo === 'condominios' || det.es_condominio || det.condominio);
            const condoCod = det.condominio?.codigo || condo?.codigo;
            const unidadCod = det.condominio?.lineas?.[0]?.inmueble
              || (det.inmueble && det.inmueble !== condoCod ? det.inmueble : null)
              || (det.cod_inmueble && det.cod_inmueble !== condoCod ? det.cod_inmueble : null)
              || (det.codigo_inmueble && det.codigo_inmueble !== condoCod ? det.codigo_inmueble : null)
              || pago.cod_inmueble;

            const idPagoLimpio = (pago.identidad || '').replace(/-/g, '').trim().toUpperCase();
            const idCondoLimpio = ((det.condominio?.identidad || (condo as any)?.identidad) || '').replace(/-/g, '').trim().toUpperCase();
            const lineasCondo = Array.isArray(det.condominio?.lineas) ? det.condominio.lineas : [];
            const tieneMultiplesLineas = lineasCondo.length > 1;

            const esModoCondoExplicito = det.modo === 'CONDOMINIO' || ['completo', 'abono_locales', 'total', 'abono'].includes(String(det.modalidad_cobro || det.condominio_modo || '').toLowerCase());
            const esPagoUnidadIndividual = !esModoCondoExplicito && (
              det.modo === 'CONTRIBUYENTE' ||
              String(det.condominio_modo || '').toLowerCase() === 'local' ||
              String(det.condominio?.modalidad || '').toUpperCase() === 'INDIVIDUAL' ||
              (!tieneMultiplesLineas && !!unidadCod && unidadCod !== condoCod) ||
              (!!idCondoLimpio && !!idPagoLimpio && idPagoLimpio !== idCondoLimpio)
            );

            if (esCondo && !esPagoUnidadIndividual && condoCod) {
              const lineasCod = condo?.lineas?.length ? condo.lineas.slice(0, 3).map(l => l.inmueble || l.numero).filter(Boolean).join(', ') + (condo.lineas.length > 3 ? ` +${condo.lineas.length - 3}` : '') : null;
              return (
                <div>
                  <div className="font-bold text-[11px] text-slate-800">{condoCod}</div>
                  {lineasCod && <div className="text-[10px] text-slate-500">{lineasCod}</div>}
                </div>
              );
            }

            // Pago individual / por unidad o local
            // Extraer primero los inmuebles asociados directamente a los recibos pagados
            const recibosCodigos: string[] = [];
            if (Array.isArray(det.recibos)) {
              for (const r of det.recibos) {
                const m = String(r).match(/(?:RECIB-HIST|dummy-hist|CM|RECIB|MULTA)-([A-Z0-9_-]+)/i);
                if (m && m[1]) {
                  const c = m[1].toUpperCase().split('-')[0];
                  if (c && !recibosCodigos.includes(c)) recibosCodigos.push(c);
                }
              }
            }

            // Mapear al código principal solo cuando el pago agrupa múltiples actividades del mismo padre_id unificado;
            // si el pago es de un local/inmueble individual específico (ej. URB010367), mostrar su propio código real.
            const codigosPrincipales = new Set<string>();
            const codigosATratar = recibosCodigos.length > 0
              ? recibosCodigos
              : (det.cod_inmueble || det.codigo_inmueble || det.inmueble || pago.cod_inmueble ? [det.cod_inmueble || det.codigo_inmueble || det.inmueble || pago.cod_inmueble] : []);

            const padresEnPago = new Map<string, number>();
            for (const cod of codigosATratar) {
              const inmObj = inmueblesPorCodigo.get(String(cod).toUpperCase());
              if (inmObj?.padre_id) {
                const pid = String(inmObj.padre_id).toUpperCase();
                padresEnPago.set(pid, (padresEnPago.get(pid) || 0) + 1);
              }
            }

            for (const cod of codigosATratar) {
              const inmObj = inmueblesPorCodigo.get(String(cod).toUpperCase());
              const pid = inmObj?.padre_id ? String(inmObj.padre_id).toUpperCase() : '';
              if (pid && (padresEnPago.get(pid) || 0) > 1) {
                codigosPrincipales.add(pid);
              } else if (cod) {
                codigosPrincipales.add(String(cod).toUpperCase());
              }
            }

            const codigosFinales = Array.from(codigosPrincipales);
            const codMostrar = codigosFinales.length > 0 ? codigosFinales.join(', ') : (unidadCod || '---');

            return (
              <div>
                <div className="font-bold text-[11px] text-slate-800">{codMostrar}</div>
                {condoCod && condoCod !== codMostrar && (
                  <div className="text-[10px] text-slate-500">{condoCod}</div>
                )}
              </div>
            );
          })()}
        </td>
        <td className="px-3 py-2 text-xs font-mono text-slate-600">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="font-bold text-slate-800">{pago.referencia || '---'}</span>
            {(() => {
              const pagsBancarios = Array.isArray(det.pagos_agregados)
                ? det.pagos_agregados.filter((x: any) => !/saldo a favor|nota de cr[eé]dito/i.test(String(x?.metodo || x?.tipo || x?.banco || '')))
                : [];
              const esMultiReal = Boolean(pago.grupo_pago || (!det.vinculado_a_referencia && (det.pago_principal_id || det.es_pago_adicional || det.es_abono_integrado)) || pagsBancarios.length > 1);
              if (!esMultiReal) return null;
              const esAnticipo = Boolean(det.tipo_registro_multi === 'ANTICIPO' || (det.es_abono && !(Number(det.abono_previo_descontado) > 0)));
              const esDif = !esAnticipo && Boolean(det.tipo_registro_multi === 'DIFERENCIA' || Number(det.abono_previo_descontado) > 0 || (det.es_pago_adicional && (pago.grupo_pago || !det.vinculado_a_referencia)));
              return (
                <span className={`px-1 py-0.2 rounded font-sans text-[9px] font-bold ${esDif ? 'bg-amber-100 text-amber-800 border border-amber-300' : 'bg-indigo-100 text-indigo-700'}`} title="Parte de un pago con múltiples transferencias">
                  {esDif ? 'Diferencia' : 'Anticipo'}
                </span>
              );
            })()}
          </div>
        </td>
        <td className="px-3 py-2 text-xs text-slate-500 whitespace-nowrap">{fmtFecha(pago.created_at)}</td>
        <td className="px-3 py-2 text-xs text-slate-500 whitespace-nowrap">
          <div>{fechaTransaccionDe(det, pago.created_at, pago.referencia) || '---'}</div>
          {det.fecha_banco && normalizarFechaYMD(det.fecha_banco) !== fechaTransaccionDe(det, pago.created_at, pago.referencia) && (
            <div className="text-[10px] font-bold text-blue-700" title="Fecha en Banco">
              Banco: {normalizarFechaYMD(det.fecha_banco)}
            </div>
          )}
        </td>
        <td className="px-3 py-2 text-xs text-slate-600">
          {pago.tipo === 'Retencion de IVA' ? (
            <span className="bg-purple-100 text-purple-800 text-[10px] font-black px-2 py-0.5 rounded border border-purple-200 inline-block">
              Retención IVA
            </span>
          ) : (pago.tipo === 'Saldo a Favor' || pago.tipo === 'Nota de Crédito' || pago.tipo === 'Nota de Credito' || det.es_nota_credito || det.es_saldo_a_favor) ? (
            <span className="bg-blue-100 text-blue-800 text-[10px] font-black px-2 py-0.5 rounded border border-blue-200 inline-block">
              Nota de Crédito / Saldo a Favor
            </span>
          ) : (
            pago.tipo || '---'
          )}
        </td>
        <td className="px-3 py-2 text-xs text-slate-600">{pago.banco || det.banco || '---'}</td>
        <td className="px-3 py-2 text-xs text-slate-600">{pago.banco_destino || det.banco_destino || det.banco_receptor || '---'}</td>
        <td className={'px-3 py-2 text-xs ' + estatusCls(pago.estado || '')}>{pago.estado || '---'}</td>
        <td className="px-3 py-2 text-sm font-bold text-right text-slate-800">
          {(() => {
            const compArchivos = extraerArchivosComprobante(pago);
            const hasComp = compArchivos.length > 0;
            return (
              <div className="flex items-center justify-end gap-2">
                <span>{fmt(m)}</span>
                {det.factura_digital?.url && (
                  <a
                    href={det.factura_digital.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={`Ver Factura Digital ${det.factura_digital.numero_control || det.factura_digital.numero_documento || ''}`}
                    className="inline-flex items-center gap-1 text-emerald-700 hover:text-emerald-900 bg-emerald-50 hover:bg-emerald-100 border border-emerald-300 px-2 py-0.5 rounded text-xs font-bold transition-colors cursor-pointer"
                  >
                    <FileText size={13} />
                    <span>Factura</span>
                  </a>
                )}
                {hasComp && (
                  <button
                    type="button"
                    onClick={() => abrir(pago, 'comprobante')}
                    title={`Ver comprobante (${compArchivos.length} archivo${compArchivos.length > 1 ? 's' : ''})`}
                    className="inline-flex items-center gap-1 text-blue-700 hover:text-blue-900 bg-blue-50 hover:bg-blue-100 border border-blue-300 px-2 py-0.5 rounded text-xs font-bold transition-colors cursor-pointer"
                  >
                    <Eye size={13} />
                    <span>Ver</span>
                  </button>
                )}
                {esPendiente && (
                  <button onClick={() => abrir(pago, 'conciliar')} title="Conciliar pago" className="text-slate-500 hover:text-blue-700 transition-colors cursor-pointer">
                    <Landmark size={18} />
                  </button>
                )}
                {esAprobado && (
                  <button onClick={() => abrir(pago, 'conciliar')} title="Editar" className="text-green-600 hover:text-green-800 transition-colors cursor-pointer">
                    <Pencil size={16} />
                  </button>
                )}
              </div>
            );
          })()}
        </td>
      </tr>
    );
  });

  return (
    <div className="space-y-4 max-w-[1600px] mx-auto p-4">
      <div className="flex items-center gap-3 border-b border-slate-200 pb-3">
        <CheckCheck className="w-7 h-7 text-slate-700" />
        <h1 className="text-2xl font-bold text-slate-800 uppercase tracking-wide">Conciliacion</h1>
      </div>

      {/* TABS */}
      <div className="flex flex-wrap gap-1 border-b border-slate-200 mb-4">
        <button onClick={() => setActiveTab('pagos')}
          className={`px-5 py-2.5 text-sm font-bold transition-all border-b-2 -mb-px cursor-pointer ${activeTab === 'pagos' ? 'border-cyan-500 text-cyan-700' : 'border-transparent text-slate-500 hover:text-slate-700'
            }`}>
          <span className="flex items-center gap-2"><Landmark size={15} /> Pagos Reportados</span>
        </button>
        <button onClick={() => setActiveTab('puntos_venta')}
          className={`px-5 py-2.5 text-sm font-bold transition-all border-b-2 -mb-px cursor-pointer ${activeTab === 'puntos_venta' ? 'border-blue-600 text-blue-700 bg-blue-50/40' : 'border-transparent text-slate-500 hover:text-slate-700'
            }`}>
          <span className="flex items-center gap-2"><CreditCard size={15} /> Cierre de Puntos de Venta</span>
        </button>
        <button onClick={() => setActiveTab('consolidado_diario')}
          className={`px-5 py-2.5 text-sm font-bold transition-all border-b-2 -mb-px cursor-pointer ${activeTab === 'consolidado_diario' ? 'border-emerald-600 text-emerald-700 bg-emerald-50/40' : 'border-transparent text-slate-500 hover:text-slate-700'
            }`}>
          <span className="flex items-center gap-2"><BarChart3 size={15} /> Consolidado Diario (Monto Diario Recaudado)</span>
        </button>
        <button onClick={() => setActiveTab('retenciones')}
          className={`px-5 py-2.5 text-sm font-bold transition-all border-b-2 -mb-px cursor-pointer ${activeTab === 'retenciones' ? 'border-purple-500 text-purple-700' : 'border-transparent text-slate-500 hover:text-slate-700'
            }`}>
          <span className="flex items-center gap-2"><Receipt size={15} /> Retenciones IVA</span>
        </button>
      </div>

      {activeTab === 'retenciones' && <AdminRetenciones />}
      {activeTab === 'puntos_venta' && <ConciliacionDiariaPanel mode="puntos_venta" />}
      {activeTab === 'consolidado_diario' && <ConciliacionDiariaPanel mode="consolidado_diario" />}
      {activeTab === 'pagos' && (
        <div className="space-y-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-sm">
            <div className="flex items-center justify-between px-5 py-3 border-b border-slate-200 bg-slate-50 rounded-t-xl">
              <span className="font-bold text-slate-700 text-sm uppercase tracking-wide flex items-center gap-2"><Filter size={15} /> Seleccione los Filtros</span>
              <button onClick={() => { setFiltros(f => ({ ...f, referencia: busquedaInput, monto: montoInput })); fetchPagos(); }} disabled={loading} className="flex items-center gap-2 bg-cyan-500 hover:bg-cyan-600 text-white px-4 py-2 rounded-lg font-semibold text-sm transition-colors disabled:opacity-50">
                <Filter size={14} /> {loading ? 'Cargando...' : 'Aplicar Filtros'}
              </button>
            </div>
            <div className="p-4 grid grid-cols-2 md:grid-cols-4 lg:grid-cols-8 gap-3 items-end">
              <div className="lg:col-span-2">
                <label className="block text-xs font-semibold text-slate-500 mb-1">Rango de Fechas</label>
                <div className="flex gap-1">
                  <input type="date" value={filtros.desde} onChange={e => setFiltros(f => ({ ...f, desde: e.target.value }))} className="w-full border border-slate-300 rounded px-2 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-cyan-400" />
                  <input type="date" value={filtros.hasta} onChange={e => setFiltros(f => ({ ...f, hasta: e.target.value }))} className="w-full border border-slate-300 rounded px-2 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-cyan-400" />
                </div>
              </div>
              <div><label className="block text-xs font-semibold text-slate-500 mb-1">Estatus</label><select value={filtros.estatus} onChange={e => setFiltros(f => ({ ...f, estatus: e.target.value }))} className="w-full border border-slate-300 rounded px-2 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-cyan-400">{ESTATUS_LIST.map(s => <option key={s}>{s}</option>)}</select></div>
              <div><label className="block text-xs font-semibold text-slate-500 mb-1">Banco Destino</label><select value={filtros.bancoDestino} onChange={e => setFiltros(f => ({ ...f, bancoDestino: e.target.value }))} className="w-full border border-slate-300 rounded px-2 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-cyan-400">{BANCOS_DESTINO.map(b => <option key={b}>{b}</option>)}</select></div>
              <div><label className="block text-xs font-semibold text-slate-500 mb-1">Forma de pago</label><select value={filtros.formaPago} onChange={e => setFiltros(f => ({ ...f, formaPago: e.target.value }))} className="w-full border border-slate-300 rounded px-2 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-cyan-400">{FORMAS_PAGO.map(fp => <option key={fp}>{fp}</option>)}</select></div>
              <div>
                <label className="block text-xs font-semibold text-slate-500 mb-1">Código / Ref / RIF / Nombre</label>
                <div className="relative">
                  <input
                    value={busquedaInput}
                    onChange={e => setBusquedaInput(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        setFiltros(f => ({ ...f, referencia: busquedaInput }));
                      }
                    }}
                    placeholder="Ej: URB016491, 16816427..."
                    className="w-full border border-slate-300 rounded px-2 py-1.5 text-xs pr-6 focus:outline-none focus:ring-1 focus:ring-cyan-400"
                  />
                  {busquedaInput && (
                    <button
                      type="button"
                      onClick={() => { setBusquedaInput(''); setFiltros(f => ({ ...f, referencia: '' })); }}
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 text-xs font-bold w-4 h-4 flex items-center justify-center rounded-full hover:bg-slate-200"
                      title="Limpiar búsqueda"
                    >
                      ×
                    </button>
                  )}
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-500 mb-1">Monto</label>
                <div className="relative">
                  <input
                    value={montoInput}
                    onChange={e => setMontoInput(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        setFiltros(f => ({ ...f, monto: montoInput }));
                      }
                    }}
                    placeholder="Ej: 46.233,63"
                    type="text"
                    inputMode="decimal"
                    className="w-full border border-slate-300 rounded px-2 py-1.5 text-xs pr-6 focus:outline-none focus:ring-1 focus:ring-cyan-400"
                  />
                  {montoInput && (
                    <button
                      type="button"
                      onClick={() => { setMontoInput(''); setFiltros(f => ({ ...f, monto: '' })); }}
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 text-xs font-bold w-4 h-4 flex items-center justify-center rounded-full hover:bg-slate-200"
                      title="Limpiar monto"
                    >
                      ×
                    </button>
                  )}
                </div>
              </div>
              <div><label className="block text-xs font-semibold text-emerald-700 mb-1">Módulo</label><select id="filtro-modulo-conciliacion" value={filtros.modulo} onChange={e => setFiltros(f => ({ ...f, modulo: e.target.value as FiltroModulo }))} className="w-full border border-emerald-300 bg-emerald-50/40 rounded px-2 py-1.5 text-xs font-semibold focus:outline-none focus:ring-1 focus:ring-emerald-400">{FILTROS_MODULO.map(x => <option key={x}>{x}</option>)}</select></div>
            </div>
          </div>
          <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
            {loading ? (
              <div className="flex items-center justify-center py-16 text-slate-400"><RefreshCw size={24} className="animate-spin mr-3" /> Cargando pagos...</div>
            ) : pagos.length === 0 ? (
              <div className="text-center py-16 text-slate-400"><Building2 size={40} className="mx-auto mb-3 opacity-30" /><p>No se encontraron pagos. Aplique filtros y haga clic en &quot;Aplicar Filtros&quot;.</p></div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left">
                  <thead className="bg-slate-100 border-b border-slate-300">
                    <tr>
                      {['Contribuyente', 'Inmueble', 'Referencia', 'Reportado', 'Transaccion', 'Tipo', 'Banco Orig', 'Banco Dest', 'Estatus'].map(h => (
                        <th key={h} className="px-3 py-2 text-[11px] font-bold text-slate-600 uppercase tracking-wide">{h}</th>
                      ))}
                      <th className="px-3 py-2 text-[11px] font-bold text-slate-600 uppercase tracking-wide text-right">Monto</th>
                    </tr>
                  </thead>
                  <tbody>{filas}</tbody>
                </table>
              </div>
            )}
            {!loading && pagos.length > 0 && (
              <div className="px-4 py-2 border-t border-slate-100 text-xs text-slate-400 bg-slate-50 flex flex-wrap justify-between gap-2">
                <span>{pagos.length} registro(s) encontrados</span>
                {cantCondo > 0 && <span className="text-emerald-700 font-bold">{cantCondo} de condominios · Bs {fmt(totalCondo)}</span>}
              </div>
            )}
          </div>
          {pagoSel && mode === 'conciliar' && <ModalConciliacion pago={pagoSel} onClose={cerrar} onSuccess={onSuccess} />}
          {pagoSel && mode === 'comprobante' && <ModalComprobante pago={pagoSel} onClose={cerrar} />}
          {pagoSel && mode === 'edoCuenta' && <ModalEstadoCuenta pago={pagoSel} onClose={cerrar} />}
        </div>
      )}
    </div>
  );
}








