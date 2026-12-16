'use client';
import { useState, useEffect, useMemo } from 'react';
import { Building2, Search, MapPin, Store, AlertCircle, CheckCircle2, ChevronRight, ChevronDown, ChevronUp, Layers } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { getIdentidadVariantsExact } from '@/lib/formatters';
import { isResidencialInm, cleanClasificacionActividad, isCondominioPagoIndividual } from '@/lib/calculos';
import { mesesPendientes } from '@/lib/condominios/motor';
import { groupInmueblesByLocal, InmuebleClusterGroup, InmuebleBasic } from '@/lib/cajaHelpers';
import { isCondominioInm } from '@/lib/recibosContribuyente';
import DeudaCondominiosPortal from '@/components/DeudaCondominiosPortal';

export default function InmueblesPage() {
  const [inmuebles, setInmuebles] = useState<InmuebleBasic[]>([]);
  const [condoNames, setCondoNames] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterUso, setFilterUso] = useState('Todos');
  const [expandedClusters, setExpandedClusters] = useState<Record<string, boolean>>({});

  const toggleCluster = (localId: string) => {
    setExpandedClusters(prev => ({ ...prev, [localId]: !prev[localId] }));
  };

  useEffect(() => {
    const fetchInmuebles = async () => {
      setLoading(true);
      try {
        const portalDoc = localStorage.getItem('portal_doc') || '';
        if (!portalDoc) {
          setLoading(false);
          return;
        }

        // Búsqueda por coincidencia exacta de prefijo (V, J, G, etc.)
        const rawUpper = String(portalDoc).trim().toUpperCase();
        const isCodeSearch = /^(URB|AURI)\d+$/i.test(rawUpper);
        const variants = getIdentidadVariantsExact(portalDoc);
        const orFilter = isCodeSearch
          ? `inmueble.eq.${rawUpper},cod_cont.eq.${rawUpper}`
          : variants.map(v => `identidad.eq.${v}`).join(',');

        const orCondoTbl = isCodeSearch
          ? `codigo.eq.${rawUpper}`
          : [...variants.map(v => `identidad.eq.${v}`), `codigo.eq.${rawUpper}`].join(',');
        const { data: ownCondoRows } = await supabase
          .from('condominios')
          .select('id, codigo, nombre, identidad, direccion, tipo, modalidad, tarifa_mmv, aseo_pendiente_desde')
          .or(orCondoTbl)
          .neq('estado', 'Eliminado');
        const ownCondoCodes = (ownCondoRows || []).map((c: any) => String(c.codigo || '').trim().toUpperCase()).filter(Boolean);

        let { data: inmsDB } = await supabase
          .from('inmuebles')
          .select('id,identidad,inmueble,contribuyente,cant_inmuebles,mmv_mes,deuda_mmv,deuda_congelada_bs,clasificacion,tipo,direccion,actividad_principal,agente_retencion,multa_bs,meses_deuda,es_condominio,condominio_padre_id,padre_id,estado')
          .or(orFilter)
          .neq('estado', 'Eliminado');

        const codigoExclusivo = typeof window !== 'undefined' ? (localStorage.getItem('portal_codigo_exclusivo') || '').trim().toUpperCase() : '';
        // Consultar también unidades de condominios asociadas a esta identidad
        const { data: condoUnits } = codigoExclusivo
          ? { data: [] as any[] }
          : await supabase.from('condominio_unidades').select('inmueble, condominios!inner(codigo)').neq('estado', 'Eliminada').or(orFilter);
        let allInmsRaw = [...(inmsDB || [])];
        if (condoUnits && condoUnits.length > 0) {
          const condoCodes = condoUnits.map((u: any) => u.inmueble).filter(Boolean);
          const condoParentMap = new Map<string, string>();
          condoUnits.forEach((u: any) => {
            const c = String(u.inmueble || '').trim().toUpperCase();
            const pCod = String(u.condominios?.codigo || '').trim().toUpperCase();
            if (c && pCod) condoParentMap.set(c, pCod);
          });
          const missingCodes = condoCodes.filter((c: string) => !allInmsRaw.some(i => i.inmueble === c));
          if (missingCodes.length > 0) {
            const { data: extraInms } = await supabase
              .from('inmuebles')
              .select('id,identidad,inmueble,contribuyente,cant_inmuebles,mmv_mes,deuda_mmv,deuda_congelada_bs,clasificacion,tipo,direccion,actividad_principal,agente_retencion,multa_bs,meses_deuda,es_condominio,condominio_padre_id,padre_id,estado')
              .in('inmueble', missingCodes)
              .neq('estado', 'Eliminado');
            if (extraInms) allInmsRaw.push(...extraInms);
          }
          allInmsRaw = allInmsRaw.map(i => {
            const codUp = String(i.inmueble || '').trim().toUpperCase();
            const pCod = condoParentMap.get(codUp);
            if (pCod && !i.condominio_padre_id && codUp !== pCod) {
              return { ...i, condominio_padre_id: pCod };
            }
            return i;
          });
        }

        const isActivo = (i: any) => {
          const est = (i.estado || 'Activo').trim().toLowerCase();
          return est !== 'eliminado' && est !== 'inactivo' && est !== 'desactivado';
        };

        let inmsFinal: InmuebleBasic[] = allInmsRaw.filter(isActivo);
        if (codigoExclusivo) {
          inmsFinal = inmsFinal.filter((i: any) => {
            const c = String(i.inmueble || '').trim().toUpperCase();
            const p = String(i.padre_id || '').trim().toUpperCase();
            return c === codigoExclusivo || p === codigoExclusivo;
          });
        }

        // Si es condominio, traer únicamente el condominio activo de la sesión (si hay varios con el mismo RIF) y sus unidades filiales
        const portalCodigo = typeof window !== 'undefined' ? (localStorage.getItem('portal_codigo') || '').trim().toUpperCase() : '';
        const isCondo = ownCondoCodes.length > 0 || inmsFinal.some(i => i.es_condominio === true || ((i.actividad_principal || '').toLowerCase().includes('condominio') && !(i.actividad_principal || '').toLowerCase().includes('oficina')));
        if (isCondo) {
          const allCondoCodes = Array.from(new Set([...ownCondoCodes, ...inmsFinal.filter(i => i.es_condominio).map(i => String(i.inmueble || '').toUpperCase()).filter(Boolean)]));
          const activeCondoCode = (portalCodigo && allCondoCodes.includes(portalCodigo)) ? portalCodigo : allCondoCodes[0];
          const condoCodes = activeCondoCode ? [activeCondoCode] : allCondoCodes;
          if (activeCondoCode && allCondoCodes.length > 1) {
            inmsFinal = inmsFinal.filter(i => {
              const iCod = String(i.inmueble || '').toUpperCase();
              const pCod = String((i as any).condominio_padre_id || '').toUpperCase();
              if (i.es_condominio && iCod !== activeCondoCode) return false;
              if (pCod && allCondoCodes.includes(pCod) && pCod !== activeCondoCode) return false;
              return true;
            });
          }
          if (condoCodes.length > 0) {
            const { data: hijos } = await supabase
              .from('inmuebles')
              .select('id,identidad,inmueble,contribuyente,cant_inmuebles,mmv_mes,deuda_mmv,deuda_congelada_bs,clasificacion,tipo,direccion,actividad_principal,agente_retencion,multa_bs,meses_deuda,es_condominio,condominio_padre_id,padre_id,estado')
              .in('condominio_padre_id', condoCodes);
            if (hijos && hijos.length > 0) {
              const ids = new Set(inmsFinal.map(x => x.id));
              hijos.filter(isActivo).forEach(h => {
                if (!ids.has(h.id)) inmsFinal.push(h);
              });
            }

            // Cargar también la totalidad de unidades activas desde `condominio_unidades` del condominio matriz,
            // ya que muchos apartamentos/locales de condominios residenciales viven en `condominio_unidades` sin fila individual en `inmuebles`.
            const activeCondoRow = (ownCondoRows || []).find((c: any) => String(c.codigo || '').trim().toUpperCase() === activeCondoCode) || (ownCondoRows || [])[0];
            if (activeCondoRow?.id) {
              const { data: cuMatriz } = await supabase
                .from('condominio_unidades')
                .select('id, inmueble, numero, identidad, propietario, actividad, tarifa_mmv, estado, aseo_pendiente_desde, padre_unidad_id, es_grupo')
                .eq('condominio_id', activeCondoRow.id)
                .neq('estado', 'Eliminada');

              if (cuMatriz && cuMatriz.length > 0) {
                const padresUnidadSet = new Set(cuMatriz.filter((u: any) => u.padre_unidad_id).map((u: any) => u.padre_unidad_id));
                const unidadesEfectivas = cuMatriz.filter((u: any) => !padresUnidadSet.has(u.id) && !u.es_grupo);

                if (unidadesEfectivas.length > 0) {
                  const pCodUpper = String(activeCondoRow.codigo || activeCondoCode || '').trim().toUpperCase();
                  // Excluir la fila contenedora matriz del condominio para mostrar exactamente sus N unidades reales (sin sumar N + 1)
                  inmsFinal = inmsFinal.filter(i => String(i.inmueble || '').trim().toUpperCase() !== pCodUpper);

                  const existingCodes = new Set(inmsFinal.map(i => String(i.inmueble || '').trim().toUpperCase()).filter(Boolean));
                  const missingUnitCods = unidadesEfectivas
                    .map((u: any) => String(u.inmueble || '').trim().toUpperCase())
                    .filter((c: string) => c && !existingCodes.has(c));

                  if (missingUnitCods.length > 0) {
                    const { data: extraUnitInms } = await supabase
                      .from('inmuebles')
                      .select('id,identidad,inmueble,contribuyente,cant_inmuebles,mmv_mes,deuda_mmv,deuda_congelada_bs,clasificacion,tipo,direccion,actividad_principal,agente_retencion,multa_bs,meses_deuda,es_condominio,condominio_padre_id,padre_id,estado')
                      .in('inmueble', missingUnitCods)
                      .neq('estado', 'Eliminado');
                    if (extraUnitInms && extraUnitInms.length > 0) {
                      const idsNow = new Set(inmsFinal.map(x => x.id));
                      extraUnitInms.filter(isActivo).forEach(eu => {
                        const euCod = String(eu.inmueble || '').trim().toUpperCase();
                        if (!idsNow.has(eu.id) && !existingCodes.has(euCod)) {
                          inmsFinal.push({ ...eu, condominio_padre_id: eu.condominio_padre_id || pCodUpper });
                          existingCodes.add(euCod);
                        }
                      });
                    }
                  }

                  unidadesEfectivas.forEach((u: any, idx: number) => {
                    const uCod = String(u.inmueble || '').trim().toUpperCase() || `${pCodUpper}-U${idx + 1}`;
                    if (existingCodes.has(uCod)) return;
                    existingCodes.add(uCod);
                    const esResU = String(activeCondoRow.tipo || '').toUpperCase() === 'RESIDENCIAL' ||
                      (String(activeCondoRow.tipo || '').toUpperCase() !== 'COMERCIAL' && isResidencialInm({ actividad_principal: u.actividad || '' }));
                    const mPendU = mesesPendientes(u.aseo_pendiente_desde ?? activeCondoRow.aseo_pendiente_desde);
                    const numLabel = u.numero ? `Unidad ${u.numero}` : uCod;
                    const propLabel = u.propietario ? ` · ${u.propietario}` : '';
                    inmsFinal.push({
                      id: u.id,
                      identidad: u.identidad || activeCondoRow.identidad || portalDoc,
                      inmueble: uCod,
                      contribuyente: u.propietario || activeCondoRow.nombre || pCodUpper,
                      cant_inmuebles: 1,
                      mmv_mes: Number(u.tarifa_mmv) || Number(activeCondoRow.tarifa_mmv) || (esResU ? 0.8 : 1.98),
                      deuda_mmv: 0,
                      deuda_congelada_bs: 0,
                      clasificacion: 'Condominio',
                      tipo: esResU ? 'RESIDENCIAL' : 'COMERCIAL',
                      direccion: `${activeCondoRow.nombre || pCodUpper} — ${numLabel}${propLabel}${activeCondoRow.direccion ? ` (${activeCondoRow.direccion})` : ''}`,
                      actividad_principal: u.actividad || (esResU ? 'APARTAMENTO' : 'LOCAL COMERCIAL'),
                      agente_retencion: false,
                      multa_bs: 0,
                      meses_deuda: mPendU,
                      es_condominio: false,
                      condominio_padre_id: pCodUpper,
                      padre_id: undefined,
                      estado: u.estado === 'Desocupada' ? 'Activo' : 'Activo',
                    });
                  });
                }
              }
            }
          }
        } else {
          // Usuario normal: mostrar únicamente inmuebles por fuera del condominio
          inmsFinal = inmsFinal.filter((i: any) => !isCondominioInm(i, inmsFinal));
        }

        // Si hay locales contenedores o inmuebles padre, traer sus actividades hijas vinculadas por padre_id
        const parentCodes = inmsFinal.map(i => i.inmueble).filter(Boolean);
        if (parentCodes.length > 0) {
          const { data: hijosPadre } = await supabase
            .from('inmuebles')
            .select('id,identidad,inmueble,contribuyente,cant_inmuebles,mmv_mes,deuda_mmv,deuda_congelada_bs,clasificacion,tipo,direccion,actividad_principal,agente_retencion,multa_bs,meses_deuda,es_condominio,condominio_padre_id,padre_id,estado')
            .in('padre_id', parentCodes);
          if (hijosPadre && hijosPadre.length > 0) {
            const ids = new Set(inmsFinal.map(x => x.id));
            hijosPadre.filter(isActivo).forEach(h => {
              if (!ids.has(h.id)) inmsFinal.push(h);
            });
          }
        }

        // Cargar nombres oficiales de los condominios asociados
        const condoPadres = Array.from(new Set(
          inmsFinal.map(i => (i as any).condominio_padre_id).filter(Boolean)
        ));
        if (condoPadres.length > 0) {
          const { data: condoRows } = await supabase
            .from('condominios')
            .select('codigo, nombre')
            .in('codigo', condoPadres);
          if (condoRows) {
            const map: Record<string, string> = {};
            condoRows.forEach(c => { if (c.codigo && c.nombre) map[c.codigo] = c.nombre; });
            setCondoNames(map);
          }
        }

        setInmuebles(inmsFinal);
      } catch (err) {
        console.error('Error fetching inmuebles portal:', err);
      } finally {
        setLoading(false);
      }
    };

    fetchInmuebles();
  }, []);

  // Agrupar por Inmueble / Local Físico (idéntico a Caja)
  const clusters = useMemo(() => {
    return groupInmueblesByLocal(inmuebles);
  }, [inmuebles]);

  const filteredClusters = useMemo(() => {
    return clusters.filter(cl => {
      const q = searchQuery.toLowerCase().trim();
      const matchQ = !q ||
        cl.localId.toLowerCase().includes(q) ||
        cl.direccion.toLowerCase().includes(q) ||
        cl.inms.some(i => (i.inmueble || '').toLowerCase().includes(q) || (i.actividad_principal || '').toLowerCase().includes(q));

      const matchUso = filterUso === 'Todos' ||
        (filterUso === 'Residencial' && cl.tipo === 'RESIDENCIAL') ||
        (filterUso === 'Comercial' && cl.tipo === 'COMERCIAL');

      return matchQ && matchUso;
    });
  }, [clusters, searchQuery, filterUso]);

  const countRes = useMemo(() => clusters.filter(c => c.tipo === 'RESIDENCIAL').length, [clusters]);
  const countCom = useMemo(() => clusters.filter(c => c.tipo === 'COMERCIAL').length, [clusters]);
  const portalDoc = typeof window !== 'undefined' ? (localStorage.getItem('portal_doc') || '') : '';

  return (
    <div className="space-y-6">
      {portalDoc && <DeudaCondominiosPortal identidad={portalDoc} />}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 bg-white p-4 rounded-xl shadow-sm border border-slate-200">
        <div className="relative w-full sm:w-96">
          <Search className="w-5 h-5 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Buscar por código, dirección o actividad..."
            className="w-full pl-10 pr-4 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500"
          />
        </div>
        <div className="flex items-center gap-2 w-full sm:w-auto">
          {[
            { id: 'Todos', label: `Todos (${clusters.length})` },
            { id: 'Comercial', label: `Comercial (${countCom})` },
            { id: 'Residencial', label: `Residencial (${countRes})` },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilterUso(tab.id)}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                filterUso === tab.id
                  ? 'bg-emerald-600 text-white shadow-sm ring-2 ring-emerald-500/20'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-4">
        <div className="bg-slate-50 px-5 py-3 rounded-xl border border-slate-200 flex items-center justify-between">
          <h2 className="font-bold text-slate-700 uppercase flex items-center gap-2 text-sm tracking-wide">
            <Building2 className="w-4 h-4 text-emerald-600" />
            Mis Inmuebles Registrados ({filteredClusters.length} {filteredClusters.length === 1 ? 'Inmueble / Local' : 'Inmuebles / Locales'})
          </h2>
          <span className="text-xs text-slate-500 hidden sm:inline">
            Agrupado por inmueble y local físico (igual que en Caja)
          </span>
        </div>

        {loading ? (
          <div className="bg-white p-12 text-center text-slate-400 rounded-xl border border-slate-200 shadow-sm">
            <div className="flex items-center justify-center gap-2">
              <div className="w-5 h-5 border-2 border-emerald-500 border-t-transparent rounded-full animate-spin" />
              <span>Cargando sus inmuebles registrados...</span>
            </div>
          </div>
        ) : filteredClusters.length === 0 ? (
          <div className="bg-white p-10 text-center text-slate-500 rounded-xl border border-slate-200 shadow-sm">
            No posee inmuebles registrados bajo este criterio de búsqueda.
          </div>
        ) : (
          filteredClusters.map((cluster) => {
            const hasMultiple = cluster.count > 1;
            const isExpanded = expandedClusters[cluster.localId] ?? false;

            return (
              <div key={cluster.localId} className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden hover:border-slate-300 transition-all">
                {/* Cabecera del Inmueble / Local */}
                <div className="bg-slate-50/80 px-4 py-3.5 border-b border-slate-200 flex flex-col md:flex-row md:items-center justify-between gap-3">
                  <div className="flex items-start sm:items-center gap-2.5 flex-wrap">
                    <span className="font-mono font-bold text-emerald-900 bg-emerald-100 border border-emerald-300 px-2.5 py-1 rounded-md text-xs">
                      {cluster.localId}
                    </span>
                    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold ${
                      cluster.tipo === 'RESIDENCIAL'
                        ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                        : 'bg-blue-50 text-blue-700 border border-blue-200'
                    }`}>
                      {cluster.tipo === 'RESIDENCIAL' ? 'Residencial' : 'Comercial'}
                    </span>
                    {hasMultiple && (
                      <button
                        type="button"
                        onClick={() => toggleCluster(cluster.localId)}
                        className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-purple-100 hover:bg-purple-200 text-purple-800 border border-purple-200 transition-colors cursor-pointer"
                        title={isExpanded ? 'Ocultar actividades' : 'Ver actividades'}
                      >
                        <Layers className="w-3 h-3 text-purple-600" />
                        <span>{cluster.count} Actividades Consolidadas</span>
                        {isExpanded ? (
                          <ChevronUp className="w-3.5 h-3.5 text-purple-700" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5 text-purple-700" />
                        )}
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-2.5 flex-wrap">
                    <span className="text-xs text-slate-500 font-medium">
                      Tarifa Local: <b>{cluster.totalMmv.toFixed(2)} MMV</b>
                    </span>
                    {cluster.esCondominio ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-purple-100 text-purple-800 border border-purple-200">
                        <Building2 className="w-3.5 h-3.5" />
                        Cancela por Condominio
                      </span>
                    ) : cluster.tieneDeuda ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-amber-100 text-amber-800 border border-amber-200">
                        <AlertCircle className="w-3.5 h-3.5" />
                        {cluster.mesesDeudaMax > 0 ? `${cluster.mesesDeudaMax} mes(es) pendientes` : 'Con Deuda'}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        Al Día
                      </span>
                    )}

                    {hasMultiple && (
                      <button
                        type="button"
                        onClick={() => toggleCluster(cluster.localId)}
                        className="flex items-center gap-1 text-xs bg-purple-50 hover:bg-purple-100 text-purple-700 border border-purple-200 font-bold py-1 px-2.5 rounded-lg transition-colors cursor-pointer"
                        title={isExpanded ? 'Ocultar actividades' : 'Desplegar actividades'}
                      >
                        <span>{isExpanded ? 'Ocultar' : 'Ver'} ({cluster.count})</span>
                        {isExpanded ? (
                          <ChevronUp className="w-3.5 h-3.5 text-purple-700" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5 text-purple-700" />
                        )}
                      </button>
                    )}
                  </div>
                </div>

        {/* Banner de Condominio Informativo (para condominios por abono/individual y todos sus hijos) */}
                {(cluster.esCondominio || cluster.inms.some((i: any) => i.condominio_padre_id || isCondominioPagoIndividual(i))) && (
                  <div className="px-4 py-3 bg-amber-50/90 border-b border-amber-200 text-xs text-amber-950 flex items-start gap-2.5">
                    <Building2 className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                    <div className="space-y-1.5 flex-1">
                      <div>
                        <strong className="text-amber-900">Inmueble / Local dentro de Condominio:</strong> Este inmueble pertenece a{' '}
                        <span className="font-bold text-amber-900 underline">{condoNames[cluster.condominioPadreId || (cluster.inms.find((i: any) => i.condominio_padre_id) as any)?.condominio_padre_id || ''] || cluster.condominioPadreId || (cluster.inms.find((i: any) => i.condominio_padre_id) as any)?.condominio_padre_id || 'su Condominio'}</span>.
                      </div>
                      <p className="text-[11px] text-amber-900/90 leading-relaxed">
                        Para <strong>verificar posibles multas, consultar su estado de cuenta o realizar cualquier pago pendiente</strong> correspondiente a esta unidad, comuníquese directamente con nuestro <strong>Call Center de Atención al Contribuyente vía WhatsApp al +58 424-4282365</strong>.
                      </p>
                      <div>
                        <a
                          href={`https://wa.me/584244282365?text=${encodeURIComponent(`Hola, deseo verificar multas o pagos pendientes de mi unidad ${cluster.localId} en ${condoNames[cluster.condominioPadreId || (cluster.inms.find((i: any) => i.condominio_padre_id) as any)?.condominio_padre_id || ''] || cluster.condominioPadreId || (cluster.inms.find((i: any) => i.condominio_padre_id) as any)?.condominio_padre_id || 'condominio'}.`)}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold px-3 py-1.5 rounded-lg text-[11px] shadow-2xs transition-colors"
                        >
                          <span>💬 Verificar Multa / Pago en Call Center (+58 424-4282365)</span>
                        </a>
                      </div>
                    </div>
                  </div>
                )}

                {/* Dirección del Inmueble */}
                <div className="px-4 py-2 bg-slate-50/40 border-b border-slate-100 text-xs text-slate-600 flex items-start gap-1.5">
                  <MapPin className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-0.5" />
                  <span>{cluster.direccion || 'Sin dirección registrada'}</span>
                </div>

                {/* Contenido: Si tiene múltiples actividades y está colapsado, mostrar barra interactiva */}
                {hasMultiple && !isExpanded ? (
                  <div
                    onClick={() => toggleCluster(cluster.localId)}
                    className="px-4 py-3 bg-slate-50/60 hover:bg-purple-50/60 cursor-pointer flex items-center justify-between transition-colors group"
                  >
                    <div className="flex items-center gap-2 text-xs text-slate-600">
                      <Layers className="w-4 h-4 text-purple-600 shrink-0" />
                      <span>
                        Este local consolida <b>{cluster.count} actividades comerciales</b> ({cluster.totalMmv.toFixed(2)} MMV total). Haga clic para ver el desglose individual.
                      </span>
                    </div>
                    <span className="text-xs font-bold text-purple-700 group-hover:text-purple-900 flex items-center gap-1 shrink-0 ml-2">
                      <span>Desplegar actividades ({cluster.count})</span>
                      <ChevronDown className="w-4 h-4 transition-transform group-hover:translate-y-0.5" />
                    </span>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="bg-white text-slate-400 text-[11px] uppercase tracking-wider border-b border-slate-100">
                          <th className="px-4 py-2.5 font-bold">Código Actividad</th>
                          <th className="px-4 py-2.5 font-bold">Actividad Económica / Ramo</th>
                          <th className="px-4 py-2.5 font-bold text-center">Factor MMV</th>
                          <th className="px-4 py-2.5 font-bold text-center">Unidades</th>
                          <th className="px-4 py-2.5 font-bold text-center">Estatus</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {cluster.inms.map((inm) => {
                          const cant = parseInt(String(inm.cant_inmuebles || '1'), 10) || 1;
                          const mmv = parseFloat(String(inm.mmv_mes || '0')) || 0;

                          return (
                            <tr key={inm.id || inm.inmueble} className="hover:bg-slate-50/60 transition-colors">
                              <td className="px-4 py-3 font-mono font-bold text-slate-700">
                                {inm.inmueble}
                              </td>
                              <td className="px-4 py-3 font-medium text-slate-800">
                                {cleanClasificacionActividad(inm.actividad_principal) || 'Servicio de Aseo Urbano'}
                              </td>
                              <td className="px-4 py-3 text-center font-bold text-slate-700">
                                {mmv.toFixed(2)}
                              </td>
                              <td className="px-4 py-3 text-center text-slate-500">
                                {cant}
                              </td>
                              <td className="px-4 py-3 text-center">
                                {cluster.esCondominio ? (
                                  <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-purple-100 text-purple-800 border border-purple-200">
                                    Cancela por Condominio
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800">
                                    Activo
                                  </span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                    {hasMultiple && (
                      <div className="px-4 py-2 bg-slate-50/80 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
                        <span>Mostrando las <b>{cluster.count}</b> actividades consolidadas de este local.</span>
                        <button
                          type="button"
                          onClick={() => toggleCluster(cluster.localId)}
                          className="text-xs font-bold text-purple-700 hover:text-purple-900 flex items-center gap-1 cursor-pointer"
                        >
                          <span>Ocultar actividades</span>
                          <ChevronUp className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
