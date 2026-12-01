'use client';
import { MessageSquare, Camera, Send, History, CheckCircle2, AlertCircle } from 'lucide-react';
import { useState, useEffect } from 'react';

interface Denuncia {
  id: string;
  fecha: string;
  tipo: string;
  direccion: string;
  descripcion: string;
  estado: string;
  origen?: string;
  respuesta_admin?: string;
}

export default function DenunciasPage() {
  const [activeTab, setActiveTab] = useState<'nueva' | 'historial'>('nueva');
  const [denuncias, setDenuncias] = useState<Denuncia[]>([]);
  const [tipo, setTipo] = useState('');
  const [direccion, setDireccion] = useState('');
  const [descripcion, setDescripcion] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [enviadoMsg, setEnviadoMsg] = useState<string | null>(null);

  const cargarHistorial = async () => {
    const doc = localStorage.getItem('portal_doc') || '';
    if (!doc) return;
    try {
      const res = await fetch(`/api/denuncias?identidad=${encodeURIComponent(doc)}`, { cache: 'no-store' });
      const data = await res.json();
      if (data.success && Array.isArray(data.denuncias)) {
        const mapped: Denuncia[] = data.denuncias.map((d: any) => ({
          id: d.id,
          fecha: d.fecha,
          tipo: d.tipo,
          direccion: d.sector || d.direccion || '',
          descripcion: d.descripcion || '',
          estado: d.estado || 'Abierto',
          origen: d.origen || 'Portal Ciudadano',
          respuesta_admin: d.respuesta_admin || '',
        }));
        setDenuncias(mapped);
        return;
      }
    } catch {}
    try {
      const guardadas = JSON.parse(localStorage.getItem(`portal_denuncias_${doc}`) || '[]');
      setDenuncias(Array.isArray(guardadas) ? guardadas : []);
    } catch {
      setDenuncias([]);
    }
  };

  useEffect(() => {
    cargarHistorial();
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const doc = localStorage.getItem('portal_doc') || '';
    const nombre = localStorage.getItem('portal_nombre') || localStorage.getItem('portal_name') || doc || 'Contribuyente';
    setEnviando(true);
    try {
      const res = await fetch('/api/denuncias', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identidad: doc,
          contribuyente: nombre,
          tipo,
          sector: direccion,
          descripcion,
          origen: 'Portal Ciudadano',
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'No se pudo registrar su reporte');
      }

      const nuevoTicket: Denuncia = {
        id: data.ticket,
        fecha: data.fecha || new Date().toLocaleDateString('es-VE'),
        tipo,
        direccion,
        descripcion,
        estado: 'Abierto',
        origen: 'Portal Ciudadano',
      };

      const actualizadas = [nuevoTicket, ...denuncias];
      setDenuncias(actualizadas);
      try {
        if (doc) localStorage.setItem(`portal_denuncias_${doc}`, JSON.stringify(actualizadas));
      } catch {}

      setEnviadoMsg(`Su reporte fue registrado con éxito bajo el Nro. de Ticket: ${nuevoTicket.id}. Ya está visible en el panel de Denuncias Ciudadanas del IAMEC para su atención.`);
      setTipo('');
      setDireccion('');
      setDescripcion('');
    } catch (err: any) {
      alert(err.message || 'Error al registrar reporte. Intente nuevamente.');
    } finally {
      setEnviando(false);
    }
  };

  return (
    <div className="space-y-6 max-w-4xl mx-auto pb-16">
      <div className="flex items-center justify-between pb-4 border-b border-slate-200">
        <div>
          <h1 className="text-xl font-black text-slate-800 flex items-center gap-2">
            <MessageSquare className="w-5 h-5 text-emerald-600" />
            Atención al Ciudadano y Reportes de Servicio
          </h1>
          <p className="text-xs text-slate-500 mt-1">
            Reporte incidencias en recolección, botes en vía pública o solicitudes de atención directa.
          </p>
        </div>
      </div>

      <div className="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-hidden">
        <div className="flex border-b border-slate-200 bg-slate-50">
          <button 
            onClick={() => { setActiveTab('nueva'); setEnviadoMsg(null); }}
            className={`px-6 py-3.5 text-xs font-bold border-b-2 transition-colors flex items-center gap-2 ${activeTab === 'nueva' ? 'border-emerald-600 text-emerald-800 bg-white' : 'border-transparent text-slate-500 hover:text-slate-900 hover:bg-slate-100'}`}
          >
            <MessageSquare className="w-4 h-4" /> Nuevo Reporte
          </button>
          <button 
            onClick={() => setActiveTab('historial')}
            className={`px-6 py-3.5 text-xs font-bold border-b-2 transition-colors flex items-center gap-2 ${activeTab === 'historial' ? 'border-emerald-600 text-emerald-800 bg-white' : 'border-transparent text-slate-500 hover:text-slate-900 hover:bg-slate-100'}`}
          >
            <History className="w-4 h-4" /> Mis Reportes Registrados ({denuncias.length})
          </button>
        </div>

        <div className="p-6">
          {activeTab === 'nueva' && (
            <div className="max-w-xl mx-auto">
              {enviadoMsg ? (
                <div className="p-5 bg-emerald-50 border border-emerald-200 rounded-xl text-center space-y-3">
                  <CheckCircle2 className="w-10 h-10 text-emerald-600 mx-auto" />
                  <h3 className="font-bold text-emerald-900 text-sm">¡Reporte Enviado Correctamente!</h3>
                  <p className="text-xs text-emerald-800 leading-relaxed">{enviadoMsg}</p>
                  <button
                    onClick={() => setEnviadoMsg(null)}
                    className="mt-2 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 px-4 py-2 rounded-lg transition-colors"
                  >
                    Crear Otro Reporte
                  </button>
                </div>
              ) : (
                <form className="space-y-4" onSubmit={handleSubmit}>
                  <div>
                    <label className="block text-[11px] font-bold text-slate-700 uppercase mb-1">Tipo de Incidencia / Reporte</label>
                    <select 
                      required 
                      value={tipo}
                      onChange={e => setTipo(e.target.value)}
                      className="w-full border border-slate-300 rounded-xl px-3 py-2 text-xs outline-none focus:ring-2 focus:ring-emerald-500 bg-slate-50"
                    >
                      <option value="">Seleccione el tipo de motivo...</option>
                      <option value="Falla de Recolección">Falla de Recolección (El camión no pasó por la ruta)</option>
                      <option value="Bote Ilegal">Bote de Desechos en Vía Pública</option>
                      <option value="Contenedor Desbordado">Contenedor Comunitario Desbordado</option>
                      <option value="Aclaratoria de Recibo">Aclaratoria de Recibo / Deuda</option>
                      <option value="Otro Motivo">Otro Motivo</option>
                    </select>
                  </div>
                  
                  <div>
                    <label className="block text-[11px] font-bold text-slate-700 uppercase mb-1">Sector o Dirección Exacta</label>
                    <input 
                      required 
                      type="text" 
                      value={direccion}
                      onChange={e => setDireccion(e.target.value)}
                      placeholder="Calle, avenida, urbanización o punto de referencia" 
                      className="w-full border border-slate-300 rounded-xl px-3 py-2 text-xs outline-none focus:ring-2 focus:ring-emerald-500 bg-slate-50" 
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-bold text-slate-700 uppercase mb-1">Descripción del Caso</label>
                    <textarea 
                      required 
                      rows={4} 
                      value={descripcion}
                      onChange={e => setDescripcion(e.target.value)}
                      placeholder="Explique detalladamente la situación para que la cuadrilla o inspector pueda atenderla..." 
                      className="w-full border border-slate-300 rounded-xl px-3 py-2 text-xs outline-none focus:ring-2 focus:ring-emerald-500 bg-slate-50"
                    />
                  </div>

                  <div className="pt-2">
                    <button 
                      type="submit"
                      disabled={enviando}
                      className="bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-bold py-2.5 px-6 rounded-xl w-full transition-colors flex items-center justify-center gap-2 text-xs shadow-sm"
                    >
                      <Send className="w-4 h-4" /> {enviando ? 'Enviando...' : 'Registrar Reporte'}
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}

          {activeTab === 'historial' && (
            <div className="space-y-4">
              {denuncias.length === 0 ? (
                <div className="text-center py-12 text-slate-400">
                  <MessageSquare className="w-10 h-10 mx-auto mb-2 text-slate-300" />
                  <p className="font-semibold text-slate-600 text-xs">No tiene reportes ni reclamos activos.</p>
                  <p className="text-[11px] text-slate-400 mt-1">Cualquier reporte ingresado se reflejará aquí con su estado de atención.</p>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left border border-slate-200 rounded-xl overflow-hidden">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-bold uppercase text-[10px]">
                      <tr>
                        <th className="px-4 py-3">Ticket</th>
                        <th className="px-4 py-3">Fecha</th>
                        <th className="px-4 py-3">Tipo</th>
                        <th className="px-4 py-3">Dirección</th>
                        <th className="px-4 py-3 text-center">Estado</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {denuncias.map((denuncia) => (
                        <tr key={denuncia.id} className="hover:bg-slate-50">
                          <td className="px-4 py-3 font-mono font-bold text-slate-700">
                            <div>{denuncia.id}</div>
                            {denuncia.origen && (
                              <div className="text-[10px] font-sans font-semibold text-slate-400">{denuncia.origen}</div>
                            )}
                          </td>
                          <td className="px-4 py-3 text-slate-600">{denuncia.fecha}</td>
                          <td className="px-4 py-3 font-medium text-slate-800">{denuncia.tipo}</td>
                          <td className="px-4 py-3 text-slate-500 max-w-xs">
                            <div className="truncate" title={denuncia.descripcion || denuncia.direccion}>
                              {denuncia.descripcion || denuncia.direccion}
                            </div>
                            {denuncia.respuesta_admin && (
                              <div className="mt-1 text-[11px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-2 py-1">
                                <b>Respuesta IAMEC:</b> {denuncia.respuesta_admin}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3 text-center">
                            <span className={`px-2.5 py-0.5 border rounded-full text-[10px] font-bold ${
                              denuncia.estado === 'Abierto'
                                ? 'bg-red-50 text-red-700 border-red-200'
                                : denuncia.estado === 'En Revisión'
                                ? 'bg-amber-50 text-amber-700 border-amber-200'
                                : 'bg-emerald-100 text-emerald-800 border-emerald-200'
                            }`}>
                              {denuncia.estado}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
