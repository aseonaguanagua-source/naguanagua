'use client';
import React, { useState, useEffect, useCallback } from 'react';
import { DataTable } from '@/components/DataTable';
import {
  AlertTriangle,
  Eye,
  CheckCircle,
  XCircle,
  RefreshCw,
  Bot,
  MessageSquare,
  Send,
  Clock,
} from 'lucide-react';

interface DenunciaItem {
  dbId: string;
  id: string;
  fecha: string;
  identidad: string;
  usuario: string;
  telefono?: string;
  correo?: string;
  tipo: string;
  origen: string;
  sector: string;
  descripcion: string;
  respuesta_ia?: string;
  respuesta_admin?: string;
  atendido_por?: string;
  fecha_resolucion?: string;
  estado: 'Abierto' | 'En Revisión' | 'Resuelto' | 'Cerrado' | string;
}

export default function DenunciasPage() {
  const [denuncias, setDenuncias] = useState<DenunciaItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [filtroOrigen, setFiltroOrigen] = useState<'TODOS' | 'IA' | 'PORTAL'>('TODOS');
  const [filtroEstado, setFiltroEstado] = useState<'TODOS' | 'Abierto' | 'En Revisión' | 'Resuelto'>('TODOS');
  const [selectedDenuncia, setSelectedDenuncia] = useState<DenunciaItem | null>(null);
  const [respuestaTexto, setRespuestaTexto] = useState('');
  const [nuevoEstadoModal, setNuevoEstadoModal] = useState('Resuelto');
  const [guardando, setGuardando] = useState(false);

  const cargarDenuncias = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/denuncias', { cache: 'no-store' });
      const data = await res.json();
      if (data.success && Array.isArray(data.denuncias)) {
        setDenuncias(data.denuncias);
      }
    } catch (e) {
      console.error('Error cargando denuncias ciudadanas:', e);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    cargarDenuncias();
  }, [cargarDenuncias]);

  const abrirDetalle = (row: DenunciaItem) => {
    setSelectedDenuncia(row);
    setRespuestaTexto(row.respuesta_admin || '');
    setNuevoEstadoModal(row.estado === 'Abierto' ? 'Resuelto' : row.estado);
  };

  const actualizarDenuncia = async (dbId: string, estado: string, respuestaAdmin?: string) => {
    setGuardando(true);
    try {
      const operador =
        (typeof window !== 'undefined' && (localStorage.getItem('adminNombre') || localStorage.getItem('adminUser'))) ||
        'Administrador';
      const res = await fetch('/api/denuncias', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dbId,
          estado,
          ...(respuestaAdmin !== undefined ? { respuesta_admin: respuestaAdmin } : {}),
          atendido_por: operador,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Error al actualizar');
      await cargarDenuncias();
      setSelectedDenuncia(null);
    } catch (e: any) {
      alert(e.message || 'Error al guardar actualización');
    } finally {
      setGuardando(false);
    }
  };

  const filtradas = denuncias.filter((d) => {
    const esIa = String(d.origen || '').toLowerCase().includes('ia');
    if (filtroOrigen === 'IA' && !esIa) return false;
    if (filtroOrigen === 'PORTAL' && esIa) return false;
    if (filtroEstado !== 'TODOS') {
      if (filtroEstado === 'Resuelto') {
        if (d.estado !== 'Resuelto' && d.estado !== 'Cerrado') return false;
      } else if (d.estado !== filtroEstado) {
        return false;
      }
    }
    return true;
  });

  const abiertasCount = denuncias.filter((d) => d.estado === 'Abierto').length;
  const iaCount = denuncias.filter((d) => String(d.origen || '').toLowerCase().includes('ia')).length;

  const columns = [
    {
      key: 'id',
      header: 'Ticket',
      render: (row: DenunciaItem) => (
        <span className="font-mono font-bold text-xs text-slate-800">{row.id}</span>
      ),
    },
    {
      key: 'origen',
      header: 'Canal / Origen',
      render: (row: DenunciaItem) => {
        const esIa = String(row.origen || '').toLowerCase().includes('ia');
        return esIa ? (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-200">
            <Bot className="w-3 h-3" /> Asistente IA
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
            <MessageSquare className="w-3 h-3" /> Portal Web
          </span>
        );
      },
    },
    { key: 'fecha', header: 'Fecha' },
    {
      key: 'usuario',
      header: 'Reportado por',
      render: (row: DenunciaItem) => (
        <div>
          <div className="font-semibold text-slate-800 text-xs">{row.usuario}</div>
          {row.identidad && <div className="font-mono text-[11px] text-slate-500">{row.identidad}</div>}
        </div>
      ),
    },
    { key: 'tipo', header: 'Motivo / Tipo' },
    {
      key: 'descripcion',
      header: 'Mensaje / Detalle',
      render: (row: DenunciaItem) => (
        <div className="max-w-xs truncate text-xs text-slate-600" title={row.descripcion}>
          {row.descripcion || '—'}
        </div>
      ),
    },
    {
      key: 'estado',
      header: 'Estado',
      render: (row: DenunciaItem) => (
        <span
          className={`px-2 py-1 rounded text-xs font-semibold ${
            row.estado === 'Abierto'
              ? 'bg-red-100 text-red-700'
              : row.estado === 'En Revisión'
              ? 'bg-yellow-100 text-yellow-700'
              : 'bg-emerald-100 text-emerald-700'
          }`}
        >
          {row.estado}
        </span>
      ),
    },
    {
      key: 'acciones',
      header: 'Atención',
      render: (row: DenunciaItem) => (
        <div className="flex gap-2">
          <button
            onClick={() => abrirDetalle(row)}
            className="bg-blue-50 text-blue-600 hover:bg-blue-100 p-1.5 rounded transition-colors cursor-pointer"
            title="Ver Detalles / Responder"
          >
            <Eye className="w-4 h-4" />
          </button>
          {row.estado !== 'Resuelto' && row.estado !== 'Cerrado' && (
            <button
              onClick={() => actualizarDenuncia(row.dbId, 'Resuelto', row.respuesta_admin || 'Caso revisado y atendido por el equipo IAMEC.')}
              className="bg-emerald-50 text-emerald-600 hover:bg-emerald-100 p-1.5 rounded transition-colors cursor-pointer"
              title="Marcar como Resuelto"
            >
              <CheckCircle className="w-4 h-4" />
            </button>
          )}
        </div>
      ),
    },
  ];

  return (
    <div className="space-y-6 max-w-[1600px] mx-auto p-6 relative">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-200">
        <div>
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-5 h-5 text-amber-600" />
            <h1 className="text-lg font-bold text-slate-800 uppercase tracking-wide">
              Gestión de Denuncias Ciudadanas y Notificaciones IA
            </h1>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            Recibe en tiempo real los reportes enviados desde <b>Denuncias del Portal</b> y las notificaciones registradas a través del <b>Asistente IA (Global)</b>.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-2 text-xs font-bold bg-red-50 text-red-700 border border-red-200 px-3 py-1.5 rounded-lg">
            <Clock className="w-3.5 h-3.5" /> Abiertas: {abiertasCount}
          </div>
          <div className="flex items-center gap-2 text-xs font-bold bg-indigo-50 text-indigo-700 border border-indigo-200 px-3 py-1.5 rounded-lg">
            <Bot className="w-3.5 h-3.5" /> Vía IA: {iaCount}
          </div>
          <button
            onClick={cargarDenuncias}
            disabled={loading}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Actualizar
          </button>
        </div>
      </div>

      {/* Filtros rápidos */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-lg text-xs font-bold">
          {(['TODOS', 'IA', 'PORTAL'] as const).map((op) => (
            <button
              key={op}
              onClick={() => setFiltroOrigen(op)}
              className={`px-3 py-1 rounded-md transition-colors cursor-pointer ${
                filtroOrigen === op ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              {op === 'TODOS' ? 'Todos los Canales' : op === 'IA' ? '🤖 Asistente IA' : '📝 Portal Denuncias'}
            </button>
          ))}
        </div>

        <select
          value={filtroEstado}
          onChange={(e) => setFiltroEstado(e.target.value as any)}
          className="border border-slate-300 rounded-lg px-3 py-1.5 text-xs font-semibold bg-white text-slate-700"
        >
          <option value="TODOS">Todos los estados</option>
          <option value="Abierto">Abierto</option>
          <option value="En Revisión">En Revisión</option>
          <option value="Resuelto">Resuelto</option>
        </select>
      </div>

      {loading ? (
        <div className="py-16 text-center text-slate-400 text-sm flex items-center justify-center gap-2">
          <RefreshCw className="w-5 h-5 animate-spin" /> Cargando denuncias y notificaciones...
        </div>
      ) : filtradas.length === 0 ? (
        <div className="bg-white rounded-xl border border-slate-200 p-12 text-center text-slate-400">
          <MessageSquare className="w-10 h-10 mx-auto mb-2 opacity-30" />
          <p className="text-sm font-semibold text-slate-600">No hay denuncias ni notificaciones con los filtros seleccionados.</p>
          <p className="text-xs mt-1">Cada vez que un contribuyente escriba una notificación a la IA o envíe una denuncia en el portal, aparecerá aquí automáticamente.</p>
        </div>
      ) : (
        <DataTable data={filtradas} columns={columns} itemsPerPage={15} />
      )}

      {selectedDenuncia && (
        <div className="fixed inset-0 bg-slate-900/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-xl p-6 max-h-[90vh] overflow-y-auto">
            <div className="flex justify-between items-center mb-4 border-b pb-3">
              <div>
                <h3 className="font-bold text-slate-800">
                  Ticket {selectedDenuncia.id} — {selectedDenuncia.origen}
                </h3>
                <p className="text-xs text-slate-500">{selectedDenuncia.fecha}</p>
              </div>
              <button onClick={() => setSelectedDenuncia(null)} className="text-slate-400 hover:text-slate-600 cursor-pointer">
                <XCircle className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-3 text-sm">
              <div className="grid grid-cols-2 gap-3 bg-slate-50 p-3 rounded-lg border border-slate-200 text-xs">
                <div>
                  <span className="text-slate-500 font-semibold block">Contribuyente</span>
                  <span className="font-bold text-slate-800">{selectedDenuncia.usuario}</span>
                </div>
                <div>
                  <span className="text-slate-500 font-semibold block">RIF / Cédula</span>
                  <span className="font-mono font-bold text-slate-800">{selectedDenuncia.identidad || 'No indicado'}</span>
                </div>
                <div>
                  <span className="text-slate-500 font-semibold block">Motivo / Tipo</span>
                  <span className="font-semibold text-slate-800">{selectedDenuncia.tipo}</span>
                </div>
                <div>
                  <span className="text-slate-500 font-semibold block">Sector / Dirección</span>
                  <span className="text-slate-700">{selectedDenuncia.sector}</span>
                </div>
              </div>

              <div className="p-3 bg-amber-50/70 rounded-lg border border-amber-200">
                <p className="text-xs font-bold text-amber-900 uppercase mb-1">Mensaje / Descripción del Ciudadano:</p>
                <p className="text-xs text-slate-800 whitespace-pre-wrap leading-relaxed">
                  {selectedDenuncia.descripcion || 'Sin descripción.'}
                </p>
              </div>

              <div className="space-y-2 pt-2 border-t border-slate-200">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-bold text-slate-700 uppercase">Estado de Atención</label>
                  <select
                    value={nuevoEstadoModal}
                    onChange={(e) => setNuevoEstadoModal(e.target.value)}
                    className="border border-slate-300 rounded-lg px-2.5 py-1 text-xs font-bold bg-white"
                  >
                    <option value="Abierto">Abierto</option>
                    <option value="En Revisión">En Revisión</option>
                    <option value="Resuelto">Resuelto</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                    Respuesta / Nota de Seguimiento (visible para el contribuyente)
                  </label>
                  <textarea
                    rows={3}
                    value={respuestaTexto}
                    onChange={(e) => setRespuestaTexto(e.target.value)}
                    placeholder="Escriba la respuesta o gestión realizada para este caso..."
                    className="w-full border border-slate-300 rounded-lg px-3 py-2 text-xs focus:ring-2 focus:ring-blue-500 outline-none"
                  />
                </div>
              </div>
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button
                onClick={() => setSelectedDenuncia(null)}
                className="bg-slate-200 hover:bg-slate-300 text-slate-800 px-4 py-2 rounded-lg text-xs font-bold cursor-pointer"
              >
                Cerrar
              </button>
              <button
                disabled={guardando}
                onClick={() => actualizarDenuncia(selectedDenuncia.dbId, nuevoEstadoModal, respuestaTexto)}
                className="bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-2 rounded-lg text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Send className="w-3.5 h-3.5" />
                {guardando ? 'Guardando...' : 'Guardar Gestión'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
