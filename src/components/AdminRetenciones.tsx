'use client';
import { useState, useEffect, useCallback, useMemo } from 'react';
import { parseMontoVE } from '@/lib/parseMontoVE';
import { supabase } from '@/lib/supabase';
import { fetchAllPaginated } from '@/lib/supabasePaginate';
import { cargarPagosReporteCompleto } from '@/lib/cargarPagosReporte';
import {
  FileText, CheckCircle2, XCircle, Clock, Eye, Send,
  ChevronLeft, AlertCircle, User2, Calendar, Hash, DollarSign,
  Search, Upload, Loader2, AlertTriangle
} from 'lucide-react';

interface Retencion {
  id: string;
  created_at: string;
  identidad: string;
  contribuyente: string;
  codigo_inmueble?: string;
  numero_planilla: string;
  periodo: string;
  fecha_planilla?: string;
  monto_base: number;
  monto_iva: number;
  monto_retenido: number;
  codigo_retencion: string;
  planilla_url?: string;
  estado: string;
  motivo_rechazo?: string;
  aprobado_por?: string;
  aprobado_at?: string;
  factura_url?: string;
  factura_control?: string;
  factura_emitida: boolean;
}

const fmt = (n: number) =>
  (n || 0).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const estadoBadge = (e: string) => {
  if (e === 'Aprobado') return 'bg-emerald-100 text-emerald-800 border-emerald-300';
  if (e === 'Rechazado') return 'bg-red-100 text-red-800 border-red-300';
  if (e === 'Anulada') return 'bg-slate-100 text-slate-600 border-slate-300';
  return 'bg-amber-100 text-amber-800 border-amber-300';
};

export default function AdminRetenciones() {
  const [retenciones, setRetenciones] = useState<Retencion[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<Retencion | null>(null);
  const [filtroEstado, setFiltroEstado] = useState('Todos');
  const [searchTerm, setSearchTerm] = useState('');
  const [motivo, setMotivo] = useState('');
  const [processing, setProcessing] = useState(false);
  const [uploadingPlanilla, setUploadingPlanilla] = useState(false);
  const [msg, setMsg] = useState('');
  const [currentUser, setCurrentUser] = useState('');
  const [editMode, setEditMode] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editForm, setEditForm] = useState({
    numero_planilla: '',
    periodo: '',
    fecha_planilla: '',
    monto_base: '',
    monto_iva: '',
    monto_retenido: '',
  });

  useEffect(() => {
    if (typeof window !== 'undefined') {
      let u = sessionStorage.getItem('admin_user') || localStorage.getItem('adminUser') || localStorage.getItem('admin_user') || '';
      try {
        const ud = JSON.parse(localStorage.getItem('admin_user_data') || '{}');
        if (ud?.usuario) u = ud.usuario;
        else if (ud?.nombre) u = ud.nombre;
      } catch {}
      setCurrentUser(String(u || '').trim());
    }
  }, []);

  const puedeEditarPlanilla = useMemo(() => {
    const u = (currentUser || '').toLowerCase().trim();
    if (!u) return false;
    return (
      u.includes('raquel') ||
      u.includes('isamar') ||
      u === 'isa' ||
      u.includes('isa ') ||
      u.includes('dzara') ||
      u.includes('david')
    );
  }, [currentUser]);

  const abrirEdicion = (r: Retencion) => {
    setEditForm({
      numero_planilla: r.numero_planilla || '',
      periodo: r.periodo || '',
      fecha_planilla: r.fecha_planilla || '',
      monto_base: String(r.monto_base ?? 0),
      monto_iva: String(r.monto_iva ?? 0),
      monto_retenido: String(r.monto_retenido ?? 0),
    });
    setEditMode(true);
  };

  const guardarEdicionPlanilla = async () => {
    if (!selected) return;
    if (!editForm.numero_planilla.trim()) {
      setMsg('El número de planilla no puede estar vacío.');
      return;
    }
    setSavingEdit(true);
    setMsg('Guardando cambios de la planilla de retención...');
    try {
      const res = await fetch('/api/admin/retenciones/editar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          retencionId: selected.id,
          numero_planilla: editForm.numero_planilla.trim(),
          periodo: editForm.periodo.trim(),
          fecha_planilla: editForm.fecha_planilla.trim(),
          monto_base: parseMontoVE(editForm.monto_base) || 0,
          monto_iva: parseMontoVE(editForm.monto_iva) || 0,
          monto_retenido: parseMontoVE(editForm.monto_retenido) || 0,
          factura_control: selected.factura_control,
          codigo_retencion: selected.codigo_retencion,
          identidad: selected.identidad,
          usuario: currentUser,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'No se pudo actualizar la planilla');
      }
      setSelected(prev => prev ? {
        ...prev,
        numero_planilla: data.numero_planilla,
        periodo: data.periodo || prev.periodo,
        fecha_planilla: data.fecha_planilla || prev.fecha_planilla,
        monto_base: data.monto_base || prev.monto_base,
        monto_iva: data.monto_iva || prev.monto_iva,
        monto_retenido: data.monto_retenido || prev.monto_retenido,
      } : null);
      setEditMode(false);
      setMsg('✅ Datos de la planilla de retención actualizados (sincronizados con el Libro de Ventas).');
      await load();
    } catch (e: any) {
      setMsg('Error al guardar: ' + (e?.message || 'Error'));
    } finally {
      setSavingEdit(false);
    }
  };

  const load = useCallback(async () => {
    setLoading(true);
    const arr = await fetchAllPaginated((from, to) => {
      let q = supabase.from('retenciones_iva').select('*').order('created_at', { ascending: false }).order('id', { ascending: true });
      if (filtroEstado !== 'Todos') q = q.eq('estado', filtroEstado);
      return q.range(from, to);
    });

    // Cargar también las retenciones cobradas directamente en Caja (íntegro y ligero vía endpoint servidor)
    const pagos = await cargarPagosReporteCompleto().catch(() => [] as any[]);
    
    // Auto-vincular retenciones_iva que no tengan factura_url o factura_control con su pago emitido ACTIVO
    if (pagos) {
      const activePagos = pagos.filter((p: any) => {
        if (['Rechazado', 'Anulado', 'Reversado', 'Condonado'].includes(String(p?.estado || ''))) return false;
        const det = typeof p.detalles === 'string' ? (() => { try { return JSON.parse(p.detalles); } catch { return {}; } })() : (p.detalles || {});
        const fd = det?.factura_digital;
        if (fd?.anulada === true || fd?.nota_credito?.emitida === true || fd?.retencion?.estado === 'anulada') return false;
        return true;
      });

      for (const item of arr) {
        if (!item.factura_url || !item.factura_control) {
          const itemDoc = item.codigo_retencion?.startsWith('FAC-') ? item.codigo_retencion.slice(4).trim() : '';
          const itemCtrl = String(item.factura_control || '').trim();
          const itemRetMonto = Number(item.monto_retenido || 0) || 0;
          const matchPago = activePagos.find((p: any) => {
            const det = typeof p.detalles === 'string' ? (() => { try { return JSON.parse(p.detalles); } catch { return {}; } })() : (p.detalles || {});
            const fd = det?.factura_digital;
            if (!fd?.emitida && !fd?.url && !fd?.raw_response?.resultado?.urlConsulta) return false;
            if (itemCtrl && fd?.numero_control === itemCtrl) return true;
            if (itemDoc && fd?.numero_documento === itemDoc) return true;
            if (fd?.retencion?.retencion_id === item.id) return true;
            return false;
          }) || activePagos.find((p: any) => {
            const id1 = String(p.identidad || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
            const id2 = String(item.identidad || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
            if (!id1 || id1 !== id2) return false;
            const det = typeof p.detalles === 'string' ? (() => { try { return JSON.parse(p.detalles); } catch { return {}; } })() : (p.detalles || {});
            const fd = det?.factura_digital;
            if (!fd?.emitida || (!fd?.url && !fd?.raw_response?.resultado?.urlConsulta)) return false;
            const pRetMonto = parseFloat(String(det?.monto_retencion_iva || det?.retencion_iva || fd?.retencion?.retenido || 0)) || 0;
            if (pRetMonto <= 0 || itemRetMonto <= 0) return false;
            return Math.abs(pRetMonto - itemRetMonto) <= 1.00;
          });
          if (matchPago) {
            const det = typeof matchPago.detalles === 'string' ? (() => { try { return JSON.parse(matchPago.detalles); } catch { return {}; } })() : (matchPago.detalles || {});
            item.factura_url = item.factura_url || det.factura_digital?.url || det.factura_digital?.raw_response?.resultado?.urlConsulta;
            item.factura_control = item.factura_control || det.factura_digital?.numero_control;
            item.factura_emitida = true;
            if (!item.codigo_retencion || item.codigo_retencion === 'FAC-') {
              item.codigo_retencion = `FAC-${det.factura_digital?.numero_documento || ''}`;
            }
          }
        }
      }

      for (const p of activePagos) {
        const det = typeof p.detalles === 'string' ? (() => { try { return JSON.parse(p.detalles); } catch { return {}; } })() : (p.detalles || {});
        const m = parseFloat(String(det?.monto_retencion_iva || 0));
        if (m > 0) {
          // Si ya existe en retenciones_iva (porque el contribuyente subió la planilla), omitimos
          if (det.factura_digital?.retencion?.retencion_id) continue;
          
          // Si hay filtro de estado, y la retención de caja es 'Aprobado', lo respetamos
          if (filtroEstado !== 'Todos' && filtroEstado !== 'Aprobado') continue;

          // Estimamos la base e iva a partir del monto retenido asumiendo 75%
          const baseIVA = m / 0.75;
          const baseImponible = baseIVA / (det.iva_percent || 0.16);

          arr.push({
            id: p.id,
            created_at: p.created_at,
            identidad: p.identidad,
            contribuyente: det.contribuyente || det.recibo_caja?.[0]?.razonSocial || p.identidad,
            codigo_inmueble: det.recibo_caja?.[0]?.codContribuyente || det.recibos?.[0]?.split('-')[2] || '',
            numero_planilla: 'CAJA',
            periodo: det.recibo_caja?.[0]?.periodo || '—',
            fecha_planilla: p.created_at.split('T')[0],
            monto_base: baseImponible,
            monto_iva: baseIVA,
            monto_retenido: m,
            codigo_retencion: 'COBRO CAJA',
            estado: 'Aprobado',
            factura_emitida: det.factura_digital?.emitida || false,
            factura_url: det.factura_digital?.url,
            factura_control: det.factura_digital?.numero_control,
            planilla_url: det.factura_digital?.retencion?.planilla_url || undefined
          } as Retencion);
        }
      }
    }

    // Ordenar combinados por fecha descendente
    arr.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    
    setRetenciones(arr);
    setLoading(false);
  }, [filtroEstado]);

  useEffect(() => { load(); }, [load]);

  const filteredRetenciones = useMemo(() => {
    if (!searchTerm.trim()) return retenciones;
    const s = searchTerm.trim().toLowerCase();
    return retenciones.filter(r =>
      (r.contribuyente || '').toLowerCase().includes(s) ||
      (r.identidad || '').toLowerCase().includes(s) ||
      (r.numero_planilla || '').toLowerCase().includes(s) ||
      (r.periodo || '').toLowerCase().includes(s) ||
      (r.codigo_inmueble || '').toLowerCase().includes(s) ||
      (r.codigo_retencion || '').toLowerCase().includes(s)
    );
  }, [retenciones, searchTerm]);

  const handleUploadPlanilla = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !selected) return;

    setUploadingPlanilla(true);
    setMsg('Subiendo planilla física de retención...');
    try {
      const uploadPath = `retenciones/${Date.now()}_${selected.identidad}_${file.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
      let publicUrl = '';
      const signR = await fetch(`/api/upload?bucket=documentos&path=${encodeURIComponent(uploadPath)}`);
      const signJ = await signR.json().catch(() => ({}));
      if (signR.ok && signJ.success && signJ.signedUrl) {
        const putR = await fetch(signJ.signedUrl, {
          method: 'PUT',
          headers: { 'Content-Type': file.type || 'application/pdf' },
          body: file,
        });
        if (!putR.ok) throw new Error(`No se pudo subir el archivo (${putR.status})`);
        publicUrl = signJ.publicUrl || '';
      } else {
        const fd = new FormData();
        fd.append('file', file);
        fd.append('bucket', 'documentos');
        fd.append('path', uploadPath);
        const res = await fetch('/api/upload', { method: 'POST', body: fd });
        const data = await res.json();
        if (!res.ok || !data.success || !data.publicUrl) {
          throw new Error(data.error || 'No se pudo subir el archivo');
        }
        publicUrl = data.publicUrl;
      }

      // 1. Actualizar o insertar en retenciones_iva
      const { data: existingRet } = await supabase.from('retenciones_iva').select('id').eq('id', selected.id).maybeSingle();
      if (existingRet) {
        await supabase.from('retenciones_iva').update({ planilla_url: publicUrl }).eq('id', selected.id);
      } else {
        await supabase.from('retenciones_iva').insert([{
          id: selected.id,
          identidad: selected.identidad,
          contribuyente: selected.contribuyente,
          codigo_inmueble: selected.codigo_inmueble || null,
          numero_planilla: selected.numero_planilla || 'CONSIGNADA EN TAQUILLA',
          periodo: selected.periodo || '—',
          fecha_planilla: selected.fecha_planilla || new Date().toISOString().split('T')[0],
          monto_base: selected.monto_base || 0,
          monto_iva: selected.monto_iva || 0,
          monto_retenido: selected.monto_retenido || 0,
          codigo_retencion: selected.codigo_retencion || 'COBRO CAJA',
          planilla_url: publicUrl,
          estado: selected.estado || 'Aprobado',
          factura_emitida: selected.factura_emitida || false,
          factura_url: selected.factura_url || null,
          factura_control: selected.factura_control || null
        }]);
      }

      // 2. Si proviene de pagos_reportados, actualizar detalles
      const { data: pData } = await supabase.from('pagos_reportados').select('detalles').eq('id', selected.id).maybeSingle();
      if (pData) {
        const det = typeof pData.detalles === 'string' ? JSON.parse(pData.detalles) : (pData.detalles || {});
        det.factura_digital = det.factura_digital || {};
        det.factura_digital.retencion = det.factura_digital.retencion || {};
        det.factura_digital.retencion.planilla_url = publicUrl;
        await supabase.from('pagos_reportados').update({ detalles: det }).eq('id', selected.id);
      }

      setSelected(prev => prev ? { ...prev, planilla_url: publicUrl } : null);
      setMsg('✅ Planilla de retención física consignada y subida exitosamente.');
      await load();
    } catch (err: any) {
      setMsg('Error subiendo planilla: ' + (err.message || 'Error'));
    } finally {
      setUploadingPlanilla(false);
      e.target.value = '';
    }
  };

  const revisar = async (accion: 'aprobar' | 'rechazar') => {
    if (!selected) return;
    if (accion === 'rechazar' && !motivo.trim()) { setMsg('Ingrese el motivo de rechazo.'); return; }
    setProcessing(true);
    setMsg(accion === 'aprobar' ? 'Aprobando y enviando la factura…' : 'Rechazando…');
    try {
      const usuario = typeof window !== 'undefined' ? (sessionStorage.getItem('admin_user') || localStorage.getItem('admin_user') || 'Administración') : 'Administración';
      const res = await fetch('/api/admin/retenciones/revisar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ retencionId: selected.id, pagoId: (selected as any).pago_id || selected.id, accion, motivo: motivo.trim(), usuario }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || 'Error');
      if (accion === 'aprobar') {
        setMsg(j.facturaEnviada
          ? `✅ Aprobado. Factura enviada a ${j.correo}.`
          : `✅ Aprobado. ⚠️ La factura NO se envió: ${j.error || 'sin correo'}`);
      } else {
        setMsg(`❌ Comprobante rechazado.${j.avisado ? ` Se avisó a ${j.correo}.` : ' (El contribuyente no tiene correo: avísele por otra vía.)'}`);
      }
    } catch (e: any) {
      setMsg('Error: ' + e.message);
    }
    await load();
    const { data: fresh } = await supabase.from('retenciones_iva').select('*').eq('id', selected.id).maybeSingle();
    if (fresh) {
      setSelected(fresh);
    } else {
      setSelected(prev => prev ? {
        ...prev,
        estado: accion === 'aprobar' ? 'Aprobado' : 'Rechazado',
        motivo_rechazo: accion === 'rechazar' ? motivo.trim() : undefined,
      } : null);
    }
    setProcessing(false);
  };
  const aprobar = () => revisar('aprobar');
  const rechazar = () => revisar('rechazar');

  if (selected) {
    return (
      <div className="max-w-2xl mx-auto space-y-5">
        <button onClick={() => { setSelected(null); setMsg(''); setMotivo(''); }}
          className="flex items-center gap-2 text-slate-500 hover:text-slate-800 font-bold transition-colors">
          <ChevronLeft className="w-5 h-5" /> Volver a Retenciones
        </button>

        {/* Header card */}
        <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-6">
          <div className="flex items-start justify-between mb-4">
            <div>
              <span className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold border ${estadoBadge(selected.estado)} mb-2`}>
                {selected.estado === 'Aprobado' ? <CheckCircle2 className="w-3.5 h-3.5" /> :
                  selected.estado === 'Rechazado' ? <XCircle className="w-3.5 h-3.5" /> :
                    <Clock className="w-3.5 h-3.5" />}
                {selected.estado}
              </span>
              <h2 className="text-xl font-black text-slate-800">{selected.contribuyente || selected.identidad}</h2>
              <p className="text-slate-500 text-sm">{selected.identidad} {selected.codigo_inmueble ? `· ${selected.codigo_inmueble}` : ''}</p>
            </div>
            {puedeEditarPlanilla && !editMode && (
              <button
                type="button"
                onClick={() => abrirEdicion(selected)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 transition-colors cursor-pointer"
              >
                ✏️ Editar Datos de Planilla
              </button>
            )}
          </div>

          {puedeEditarPlanilla && editMode ? (
            <div className="bg-indigo-50/60 border border-indigo-200 rounded-2xl p-4 mb-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-extrabold text-indigo-900 uppercase tracking-wide">
                  Edición Autorizada de Planilla de Retención (Se refleja en Libro de Ventas)
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 mb-1">Nro. Planilla / Comprobante</label>
                  <input
                    type="text"
                    value={editForm.numero_planilla}
                    onChange={e => setEditForm(f => ({ ...f, numero_planilla: e.target.value }))}
                    className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm font-mono bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    placeholder="Ej. 20261000000405"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 mb-1">Período</label>
                  <input
                    type="text"
                    value={editForm.periodo}
                    onChange={e => setEditForm(f => ({ ...f, periodo: e.target.value }))}
                    className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    placeholder="Ej. 10/2026"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 mb-1">Fecha Planilla</label>
                  <input
                    type="date"
                    value={editForm.fecha_planilla}
                    onChange={e => setEditForm(f => ({ ...f, fecha_planilla: e.target.value }))}
                    className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 mb-1">Base Imponible (Bs.)</label>
                  <input
                    type="number"
                    step="0.01"
                    value={editForm.monto_base}
                    onChange={e => setEditForm(f => ({ ...f, monto_base: e.target.value }))}
                    className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 mb-1">IVA Total 16% (Bs.)</label>
                  <input
                    type="number"
                    step="0.01"
                    value={editForm.monto_iva}
                    onChange={e => setEditForm(f => ({ ...f, monto_iva: e.target.value }))}
                    className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 mb-1">IVA Retenido 75% (Bs.)</label>
                  <input
                    type="number"
                    step="0.01"
                    value={editForm.monto_retenido}
                    onChange={e => setEditForm(f => ({ ...f, monto_retenido: e.target.value }))}
                    className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setEditMode(false)}
                  disabled={savingEdit}
                  className="px-4 py-2 rounded-lg text-xs font-bold bg-white border border-slate-300 text-slate-600 hover:bg-slate-50 cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  onClick={guardarEdicionPlanilla}
                  disabled={savingEdit}
                  className="px-4 py-2 rounded-lg text-xs font-bold bg-indigo-600 hover:bg-indigo-700 text-white shadow-xs cursor-pointer disabled:bg-slate-300"
                >
                  {savingEdit ? 'Guardando...' : '💾 Guardar Cambios'}
                </button>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-4 mb-4">
              <div className="bg-slate-50 rounded-xl p-4">
                <div className="flex items-center gap-2 text-slate-400 text-xs mb-1"><Hash className="w-3.5 h-3.5" /> Nro. Planilla</div>
                <div className="font-bold text-slate-700 text-sm">{selected.numero_planilla}</div>
              </div>
              <div className="bg-slate-50 rounded-xl p-4">
                <div className="flex items-center gap-2 text-slate-400 text-xs mb-1"><Calendar className="w-3.5 h-3.5" /> Período</div>
                <div className="font-bold text-slate-700 text-sm">{selected.periodo}</div>
              </div>
              <div className="bg-slate-50 rounded-xl p-4">
                <div className="flex items-center gap-2 text-slate-400 text-xs mb-1"><Hash className="w-3.5 h-3.5" /> {selected.codigo_retencion?.startsWith('FAC-') ? 'Factura' : 'Cód. Retención'}</div>
                <div className="font-bold text-slate-700 text-sm">{selected.codigo_retencion?.startsWith('FAC-') ? `N° ${selected.codigo_retencion.slice(4)}${selected.factura_control ? ` · Control ${selected.factura_control}` : ''}` : selected.codigo_retencion}</div>
              </div>
              <div className="bg-slate-50 rounded-xl p-4">
                <div className="flex items-center gap-2 text-slate-400 text-xs mb-1"><Calendar className="w-3.5 h-3.5" /> Fecha Planilla</div>
                <div className="font-bold text-slate-700 text-sm">{selected.fecha_planilla || '—'}</div>
              </div>
            </div>
          )}

          <div className="bg-slate-800 rounded-2xl p-5 text-white">
            <div className="flex justify-between items-center mb-3">
              <span className="text-slate-400 text-sm">Base Imponible</span>
              <span className="font-bold">Bs. {fmt(selected.monto_base)}</span>
            </div>
            <div className="flex justify-between items-center mb-3">
              <span className="text-slate-400 text-sm">IVA Total (16%)</span>
              <span className="font-bold">Bs. {fmt(selected.monto_iva)}</span>
            </div>
            <div className="flex justify-between items-center pt-3 border-t border-slate-700">
              <span className="text-emerald-400 font-black">IVA Retenido (75%)</span>
              <span className="text-emerald-400 font-black text-xl">Bs. {fmt(selected.monto_retenido)}</span>
            </div>
          </div>
        </div>

        {/* PDF Viewer y Carga de Planilla Física en Taquilla */}
        <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="font-bold text-slate-700 flex items-center gap-2">
              <FileText className="w-4 h-4 text-emerald-600" /> Planilla de Retención (IVA)
            </h3>
            {selected.planilla_url && selected.estado !== 'Rechazado' && selected.estado !== 'rechazada' && (
              <span className="text-xs bg-emerald-100 text-emerald-800 font-bold px-2.5 py-1 rounded-full border border-emerald-200 flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5" /> Planilla Adjunta
              </span>
            )}
            {(selected.estado === 'Rechazado' || selected.estado === 'rechazada') && (
              <span className="text-xs bg-red-100 text-red-800 font-bold px-2.5 py-1 rounded-full border border-red-200 flex items-center gap-1">
                <XCircle className="w-3.5 h-3.5" /> Comprobante Rechazado
              </span>
            )}
          </div>

          {selected.planilla_url ? (
            <div className="flex flex-wrap items-center gap-3">
              <a href={selected.planilla_url} target="_blank" rel="noopener noreferrer"
                className="inline-flex items-center gap-2 bg-blue-600 hover:bg-blue-700 text-white font-bold px-5 py-2.5 rounded-xl text-sm transition-all shadow-sm">
                <Eye className="w-4 h-4" /> Ver / Descargar Planilla
              </a>
              <label className="inline-flex items-center gap-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold px-4 py-2.5 rounded-xl text-sm transition-all cursor-pointer border border-slate-300">
                {uploadingPlanilla ? <Loader2 className="w-4 h-4 animate-spin text-emerald-600" /> : <Upload className="w-4 h-4 text-slate-600" />}
                {uploadingPlanilla ? 'Subiendo...' : 'Actualizar / Reemplazar Comprobante Físico'}
                <input type="file" accept=".pdf,image/*" onChange={handleUploadPlanilla} className="hidden" disabled={uploadingPlanilla} />
              </label>
            </div>
          ) : (
            <div className="bg-slate-50 rounded-xl border-2 border-dashed border-slate-300 p-6 text-center space-y-3">
              <FileText className="w-10 h-10 text-slate-400 mx-auto" />
              <div>
                <p className="text-sm font-bold text-slate-700">El contribuyente no adjuntó planilla digital</p>
                <p className="text-xs text-slate-500 mt-0.5">Si el contribuyente trajo la planilla o comprobante en físico personalmente, el funcionario puede subirla a continuación.</p>
              </div>
              <div>
                <label className="inline-flex items-center gap-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold px-5 py-2.5 rounded-xl text-sm transition-all shadow-md cursor-pointer">
                  {uploadingPlanilla ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />}
                  {uploadingPlanilla ? 'Cargando comprobante...' : 'Subir Planilla Física Traída en Persona (PDF o Imagen)'}
                  <input type="file" accept=".pdf,image/*" onChange={handleUploadPlanilla} className="hidden" disabled={uploadingPlanilla} />
                </label>
              </div>
            </div>
          )}
        </div>

        {/* Factura Fiscal Digital */}
        {selected.factura_url ? (
          <div className="bg-gradient-to-r from-emerald-50 to-teal-50 rounded-2xl border border-emerald-300 p-5 shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="font-extrabold text-emerald-900 text-sm flex items-center gap-2">
                  <FileText className="w-4 h-4 text-emerald-600" /> Factura Fiscal Digital Emitida
                </h3>
                <p className="text-xs text-emerald-800 mt-1">
                  <strong>Control:</strong> {selected.factura_control || 'Asignado'} {selected.codigo_retencion?.startsWith('FAC-') ? ` · Documento N° ${selected.codigo_retencion.slice(4)}` : ''}
                </p>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Consulte la factura original de The Factory HKA para verificar que la Base Imponible, IVA y 75% retenido coincidan exactamente con la planilla.
                </p>
              </div>
              <a href={selected.factura_url} target="_blank" rel="noopener noreferrer"
                className="inline-flex items-center gap-2 bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold px-5 py-2.5 rounded-xl text-xs transition-all shadow-md">
                <Eye className="w-4 h-4" /> Ver / Descargar Factura Fiscal
              </a>
            </div>
          </div>
        ) : (
          <div className="bg-amber-50 rounded-2xl border border-amber-200 p-4 text-xs text-amber-800 flex items-center justify-between">
            <span className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600" />
              Factura Digital aún no emitida en Facturación Electrónica para este pago.
            </span>
            <a href="/admin/facturacion-electronica" target="_blank" className="font-bold text-amber-900 hover:underline">
              Ir a Facturación Electrónica →
            </a>
          </div>
        )}

        {/* Acciones */}
        {selected.estado === 'Pendiente' && (
          <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-6 space-y-4">
            <h3 className="font-black text-slate-800">Revisión del Comprobante de Retención</h3>
            <p className="text-xs text-slate-500 -mt-2">Verifique que el comprobante coincida con la factura (RIF del emisor, N° de factura y control, base, IVA y 75% retenido). Al aprobar, la factura se envía por correo al contribuyente; al rechazar, se le avisa el motivo para que suba uno nuevo.</p>
            {msg && (
              <div className={`rounded-xl px-4 py-3 text-sm font-medium ${msg.includes('✅') ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'}`}>
                {msg}
              </div>
            )}
            <div className="flex gap-3">
              <button onClick={aprobar} disabled={processing}
                className="flex-1 flex items-center justify-center gap-2 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 text-white font-bold py-3 rounded-xl transition-all cursor-pointer">
                <CheckCircle2 className="w-5 h-5" /> Aprobar y Enviar Factura por Correo
              </button>
            </div>
            <div className="space-y-2">
              <textarea value={motivo} onChange={e => setMotivo(e.target.value)}
                placeholder="Motivo de rechazo (requerido para rechazar)..."
                className="w-full border border-slate-300 rounded-xl px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-red-400 resize-none" rows={3} />
              <button onClick={rechazar} disabled={processing || !motivo.trim()}
                className="w-full flex items-center justify-center gap-2 bg-red-600 hover:bg-red-700 disabled:bg-slate-200 disabled:text-slate-400 text-white font-bold py-3 rounded-xl transition-all cursor-pointer disabled:cursor-not-allowed">
                <XCircle className="w-5 h-5" /> Rechazar Planilla
              </button>
            </div>
          </div>
        )}

        {/* En caso de que el comprobante o planilla adjunta esté errada */}
        {selected.estado === 'Aprobado' && (
          <div className="bg-white rounded-2xl shadow-sm border border-amber-200 p-6 space-y-3">
            <h3 className="font-bold text-slate-800 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 text-amber-600" /> ¿La planilla de retención está errada o incorrecta?
            </h3>
            <p className="text-xs text-slate-500">
              Si al revisar el archivo nota que el comprobante no coincide, tiene montos o fechas incorrectas, o está incompleto, puede rechazarlo indicando el motivo. El contribuyente podrá subir una nueva planilla corregida desde su portal.
            </p>
            {msg && (
              <div className={`rounded-xl px-4 py-3 text-sm font-medium ${msg.includes('✅') ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'}`}>
                {msg}
              </div>
            )}
            <div className="space-y-2 pt-1">
              <textarea
                value={motivo}
                onChange={e => setMotivo(e.target.value)}
                placeholder="Indique detalladamente el motivo de rechazo (requerido para rechazar)..."
                className="w-full border border-slate-300 rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-red-400 resize-none bg-slate-50 focus:bg-white"
                rows={2}
              />
              <button
                onClick={rechazar}
                disabled={processing || !motivo.trim()}
                className="flex items-center justify-center gap-2 bg-red-600 hover:bg-red-700 disabled:bg-slate-200 disabled:text-slate-400 text-white font-bold py-2.5 px-5 rounded-xl text-xs transition-all cursor-pointer disabled:cursor-not-allowed shadow-xs"
              >
                <XCircle className="w-4 h-4" /> Rechazar Comprobante de Retención
              </button>
            </div>
          </div>
        )}

        {/* Si está rechazada, mostrar motivo y opción de re-aprobar */}
        {selected.estado === 'Rechazado' && (
          <div className="bg-red-50 rounded-2xl border border-red-200 p-6 space-y-3">
            <div className="flex items-center gap-2 text-red-800 font-bold text-sm">
              <XCircle className="w-5 h-5 text-red-600" /> Comprobante Rechazado
            </div>
            {selected.motivo_rechazo && (
              <p className="text-xs text-red-700 bg-white/90 p-3 rounded-xl border border-red-200">
                <b>Motivo notificado al contribuyente:</b> {selected.motivo_rechazo}
              </p>
            )}
            {msg && (
              <div className={`rounded-xl px-4 py-3 text-sm font-medium ${msg.includes('✅') ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'}`}>
                {msg}
              </div>
            )}
            <p className="text-xs text-slate-600">
              El contribuyente ha sido notificado para cargar un nuevo comprobante corregido en el portal. Si desea reabrirlo o aprobarlo:
            </p>
            <button
              onClick={aprobar}
              disabled={processing}
              className="inline-flex items-center gap-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-2.5 px-4 rounded-xl text-xs transition-all shadow-xs cursor-pointer"
            >
              <CheckCircle2 className="w-4 h-4" /> Aprobar y Reenviar Factura
            </button>
          </div>
        )}

        {selected.estado !== 'Pendiente' && selected.estado !== 'Aprobado' && selected.estado !== 'Rechazado' && msg && (
          <div className={`rounded-xl px-4 py-3 text-sm font-medium ${msg.includes('✅') ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'}`}>
            {msg}
          </div>
        )}

        {selected.motivo_rechazo && selected.estado !== 'Rechazado' && (
          <div className="bg-red-50 rounded-2xl border border-red-200 p-4 text-sm text-red-700">
            <strong>Motivo de rechazo:</strong> {selected.motivo_rechazo}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Header + buscador + filtros */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-black text-slate-800">Retenciones de IVA</h2>
          <p className="text-slate-500 text-sm mt-0.5">Comprobantes de retención enviados por los agentes o consignados en físico. La factura se despacha al aprobar.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {['Todos', 'Pendiente', 'Aprobado', 'Rechazado', 'Anulada'].map(e => (
            <button key={e} onClick={() => setFiltroEstado(e)}
              className={`px-4 py-2 rounded-xl text-sm font-bold border transition-all ${filtroEstado === e ? 'bg-slate-800 text-white border-slate-800 shadow-sm' : 'bg-white text-slate-600 border-slate-200 hover:border-slate-400'}`}>
              {e}
            </button>
          ))}
        </div>
      </div>

      {/* Barra de búsqueda interactiva */}
      <div className="bg-white p-3.5 rounded-2xl border border-slate-200 shadow-sm flex flex-col sm:flex-row items-center justify-between gap-3">
        <div className="relative w-full sm:max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Buscar por contribuyente, RIF, N° planilla, período o inmueble..."
            className="w-full pl-10 pr-9 py-2 text-sm border border-slate-200 rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500 transition-all"
          />
          {searchTerm && (
            <button
              onClick={() => setSearchTerm('')}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 font-bold text-xs"
              title="Limpiar búsqueda"
            >
              ✕
            </button>
          )}
        </div>
        <div className="text-xs font-semibold text-slate-500 self-end sm:self-center">
          Mostrando <span className="text-slate-800 font-bold">{filteredRetenciones.length}</span> {filteredRetenciones.length === 1 ? 'retención' : 'retenciones'}
          {searchTerm && <span className="text-emerald-700 ml-1">(filtradas)</span>}
        </div>
      </div>

      {loading ? (
        <div className="flex justify-center py-16">
          <div className="w-8 h-8 border-4 border-emerald-500 border-t-transparent rounded-full animate-spin" />
        </div>
      ) : filteredRetenciones.length === 0 ? (
        <div className="bg-white rounded-2xl border border-slate-200 p-12 text-center">
          <FileText className="w-12 h-12 text-slate-300 mx-auto mb-3" />
          <p className="text-slate-600 font-bold mb-1">No se encontraron retenciones</p>
          <p className="text-slate-400 text-sm">
            {searchTerm
              ? `No hay coincidencias para "${searchTerm}". Intente con otro término o limpie el buscador.`
              : `No hay retenciones ${filtroEstado !== 'Todos' ? `en estado "${filtroEstado}"` : 'registradas'}.`}
          </p>
          {searchTerm && (
            <button
              onClick={() => setSearchTerm('')}
              className="mt-3 px-4 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-lg transition-colors"
            >
              Limpiar búsqueda
            </button>
          )}
        </div>
      ) : (
        <div className="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 border-b border-slate-200">
              <tr>
                <th className="text-left px-5 py-3 font-bold text-slate-600">Contribuyente / RIF</th>
                <th className="text-left px-4 py-3 font-bold text-slate-600">Nro. Planilla</th>
                <th className="text-left px-4 py-3 font-bold text-slate-600">Período</th>
                <th className="text-right px-4 py-3 font-bold text-slate-600">Monto Retenido</th>
                <th className="text-center px-4 py-3 font-bold text-slate-600">Estado</th>
                <th className="text-center px-4 py-3 font-bold text-slate-600">Fecha</th>
                <th className="w-10" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredRetenciones.map(r => (
                <tr key={r.id} className="hover:bg-slate-50 cursor-pointer transition-colors" onClick={() => setSelected(r)}>
                  <td className="px-5 py-3.5">
                    <div className="font-bold text-slate-800 truncate max-w-[180px]">{r.contribuyente || '—'}</div>
                    <div className="text-slate-400 text-xs">{r.identidad} {r.codigo_inmueble ? `· ${r.codigo_inmueble}` : ''}</div>
                  </td>
                  <td className="px-4 py-3.5 font-mono text-slate-600">{r.numero_planilla}</td>
                  <td className="px-4 py-3.5 text-slate-600">{r.periodo}</td>
                  <td className="px-4 py-3.5 text-right font-black text-slate-800">Bs. {fmt(r.monto_retenido)}</td>
                  <td className="px-4 py-3.5 text-center">
                    <span className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold border ${estadoBadge(r.estado)}`}>
                      {r.estado === 'Pendiente' && <Clock className="w-3 h-3" />}
                      {r.estado === 'Aprobado' && <CheckCircle2 className="w-3 h-3" />}
                      {r.estado === 'Rechazado' && <XCircle className="w-3 h-3" />}
                      {r.estado}
                    </span>
                  </td>
                  <td className="px-4 py-3.5 text-slate-400 text-xs text-center">
                    {new Date(r.created_at).toLocaleDateString('es-VE')}
                  </td>
                  <td className="px-3 py-3.5">
                    <Eye className="w-4 h-4 text-slate-400" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
