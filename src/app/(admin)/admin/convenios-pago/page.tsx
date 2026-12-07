'use client';
import React, { useState, useEffect } from 'react';
import { parseMontoVE } from '@/lib/parseMontoVE';
import { DataTable } from '@/components/DataTable';
import { Handshake, FileEdit, Plus, X, Search, Upload, Ban } from 'lucide-react';
import { useAppContext } from '@/store/AppContext';
import { supabase } from '@/lib/supabase';
import { logAudit } from '@/lib/audit';
import { calcularMensualidad, getFAR, isExoneradoTotalMultas, isTerrenoInm, isCondominioPagoIndividual } from '@/lib/calculos';
import { calcularDeudaInmueble, mesesHistoricos, codigosContenedoresNA, reglaCobroInmueble } from '@/lib/deudaMensual';

export default function ConveniosPagoPage() {
  const { convenios, inmuebles, recibos, tcmmv, refreshData, refreshUserData } = useAppContext();
  const [dbConveniosList, setDbConveniosList] = useState<any[]>([]);
  const [loadingConv, setLoadingConv] = useState(false);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [viewCuotasModal, setViewCuotasModal] = useState<{isOpen: boolean, convenio: any}>({isOpen: false, convenio: null});
  const [isEditingPeriodos, setIsEditingPeriodos] = useState(false);
  const [editedPeriodos, setEditedPeriodos] = useState<Record<number, string>>({});
  const [editedMontos, setEditedMontos] = useState<Record<number, string>>({});
  const [savingPeriodos, setSavingPeriodos] = useState(false);
  const [searchDoc, setSearchDoc] = useState('');
  const [foundUser, setFoundUser] = useState<any>(null);
  const [isSearching, setIsSearching] = useState(false);

  const handleDesactivarConvenio = async (conv: any) => {
    if (!conv) return;
    const confirmacion = confirm(
      `¿Está seguro de DESACTIVAR / ANULAR el convenio ${conv.numero}?\n\nContribuyente: ${conv.contribuyente || conv.identidad}\nDeuda: Bs. ${conv.monto_total}\n\nAl desactivarlo, las cuotas pendientes quedarán canceladas y la deuda congelada del contribuyente volverá a su estado normal.`
    );
    if (!confirmacion) return;

    try {
      const res = await fetch(`/api/admin/convenios?id=${encodeURIComponent(conv.id || '')}&numero=${encodeURIComponent(conv.numero || '')}`, {
        method: 'DELETE'
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        alert('Error al desactivar el convenio: ' + (data.error || 'Error en servidor'));
        return;
      }
      alert(data.message || 'Convenio desactivado exitosamente.');
      setViewCuotasModal({ isOpen: false, convenio: null });
      await fetchFreshConvenios();
      if (typeof refreshData === 'function') await refreshData();
    } catch (e: any) {
      alert('Error al desactivar convenio: ' + e.message);
    }
  };

  const handleCloseModal = () => {
    setIsModalOpen(false);
    setFoundUser(null);
    setSearchDoc('');
    setListaCuotas([]);
    setCuotas(1);
    setDocumento(null);
    setTasaInput('');
    setFechaTasa('');
    setNotaTasaFecha('');
    setIsProcessing(false);
  };

  const handleOpenModal = () => {
    setFoundUser(null);
    setSearchDoc('');
    setListaCuotas([]);
    setCuotas(1);
    setDocumento(null);
    setTasaInput('');
    setFechaTasa('');
    setNotaTasaFecha('');
    setIsProcessing(false);
    setIsModalOpen(true);
  };

  const fetchFreshConvenios = async () => {
    setLoadingConv(true);
    try {
      const res = await fetch('/api/admin/convenios');
      const j = await res.json();
      if (j.ok && Array.isArray(j.data)) {
        const formatted = j.data.map((c: any) => {
          const inmMatch = (inmuebles || []).find((i: any) => {
            if (c.codigo_inmueble && String(i.inmueble || '').toUpperCase() === String(c.codigo_inmueble || '').toUpperCase()) return true;
            if (c.numero && String(i.notas || '').includes(c.numero)) return true;
            return false;
          }) || (inmuebles || []).find((i: any) => {
            const cIdClean = String(c.identidad || '').replace(/\D/g, '');
            const iIdClean = String(i.identidad || i.Identidad || '').replace(/\D/g, '');
            return cIdClean && iIdClean && cIdClean === iIdClean;
          });
          const sortedCuotas = [...(Array.isArray(c.convenios_cuotas) ? c.convenios_cuotas : [])].sort((a: any, b: any) =>
            String(a?.fecha || '').localeCompare(String(b?.fecha || ''))
          );
          return {
            ...c,
            convenios_cuotas: sortedCuotas,
            contribuyente: c.contribuyente_nombre || inmMatch?.contribuyente || inmMatch?.Contribuyente || c.identidad,
            codigo_inmueble: c.codigo_inmueble || inmMatch?.inmueble || '',
            monto_total_num: typeof c.monto_total === 'number' ? c.monto_total : (parseFloat(String(c.monto_total || 0)) || 0),
            monto_total: typeof c.monto_total === 'number' ? `${c.monto_total.toFixed(2)} Bs` : (c.monto_total || '0.00 Bs'),
            inicio: sortedCuotas[0]?.fecha || (c.created_at ? c.created_at.slice(0, 10) : ''),
            detalle_cuotas: JSON.stringify(sortedCuotas)
          };
        });
        setDbConveniosList(formatted);
      }
    } catch (e) {
      console.warn('Error cargando convenios_pago frescos:', e);
    } finally {
      setLoadingConv(false);
    }
  };

  useEffect(() => {
    fetchFreshConvenios();
  }, [inmuebles]);
  
  const [cuotas, setCuotas] = useState(1);
  const [frecuencia, setFrecuencia] = useState('Mensual');
  const [fechaInicio, setFechaInicio] = useState(new Date().toISOString().split('T')[0]);
  const [mantenerDia, setMantenerDia] = useState(true);
  const [documento, setDocumento] = useState<File | null>(null);
  const [listaCuotas, setListaCuotas] = useState<any[]>([]);
  const [tasaInput, setTasaInput] = useState<string>('');
  const [fechaTasa, setFechaTasa] = useState<string>('');
  const [cargandoTasaFecha, setCargandoTasaFecha] = useState(false);
  const [notaTasaFecha, setNotaTasaFecha] = useState<string>('');
  
  const [isProcessing, setIsProcessing] = useState(false);

  // En convenios de pago, cuando el inmueble refinancia varios meses en mora (> 1 mes),
  // todos los meses refinanciados llevan su multa correspondiente (igual que al cobrar meses vencidos en Caja),
  // respetando exoneraciones totales o por mes específico.
  const calcularDeudaConvenioInmueble = (inmConMeses: any, tasa: number) => {
    const meses = parseInt(inmConMeses?.meses_deuda || '0') || 0;
    const hist = mesesHistoricos(inmConMeses);
    if (meses > 1) {
      const now = new Date();
      const fechaRefConvenio = new Date(now.getFullYear(), now.getMonth() + 1, 15);
      return calcularDeudaInmueble(
        inmConMeses,
        tasa,
        hist.map((m) => ({ ...m, esUltimo: false })),
        fechaRefConvenio
      );
    }
    return calcularDeudaInmueble(inmConMeses, tasa, hist);
  };

  // Recalcular montos del convenio en vivo al cambiar la tasa BCV (manual o por fecha histórica)
  const aplicarNuevaTasaConvenio = (nuevaTasa: number, userBase?: any) => {
    const u = userBase || foundUser;
    if (!u || !(nuevaTasa > 0)) return;

    const userInmuebles = u.inmuebles || [];
    const userCondoUnidades = u.condoUnidades || [];
    const totalFacturasBs = Number(u.totalFacturasBs) || 0;
    const identidad = u.identidad;

    const naCodes = codigosContenedoresNA(userInmuebles);
    const inmsActivos = userInmuebles.filter((curr: any) => {
      const est = String(curr.estado || 'Activo').trim().toLowerCase();
      if (est === 'eliminado' || est === 'inactivo' || est === 'desactivado') return false;
      if (naCodes.includes(curr.inmueble)) return false;
      if (isTerrenoInm(curr)) return false;
      return true;
    });

    let totalBaseInmueblesBs = 0;
    let totalIvaInmueblesBs = 0;
    let totalMultasInmueblesBs = 0;

    const totalOrdenanzaInmueblesBs = inmsActivos.reduce((acc: number, curr: any) => {
      const congelada = parseFloat(curr.deuda_congelada_bs) || parseFloat(curr.DeudaCongelada) || 0;
      if (congelada > 0) {
        totalBaseInmueblesBs += congelada;
        return acc + congelada;
      }
      const regla = reglaCobroInmueble(curr, naCodes, identidad);
      const multaFija = isExoneradoTotalMultas(curr) ? 0 : (parseFloat(curr.multa_bs || '0') || 0);
      if (regla === 'solo_multa') {
        totalMultasInmueblesBs += multaFija;
        return acc + multaFija;
      }
      const meses = parseInt(curr.meses_deuda || '0') || 0;
      if (meses <= 0) return acc;
      const inmConMeses = { ...curr, meses_deuda: meses };
      const d = calcularDeudaConvenioInmueble(inmConMeses, nuevaTasa);
      const multaFinal = isExoneradoTotalMultas(curr)
        ? 0
        : (isCondominioPagoIndividual(curr) ? multaFija : d.multa);
      totalBaseInmueblesBs += d.base;
      totalIvaInmueblesBs += d.iva;
      totalMultasInmueblesBs += multaFinal;
      return acc + d.base + d.iva + multaFinal;
    }, 0);

    const totalCondoBs = userCondoUnidades.reduce((acc: number, curr: any) => {
      const meses = parseInt(curr.multa_meses || '0') || 0;
      if (meses <= 0) return acc;
      const mmv = parseFloat(curr.tarifa_mmv || '0') || 0;
      const act = String(curr.actividad || curr.clasificacion || '');
      const esRes = act.toLowerCase().includes('residencial');
      const far = esRes ? getFAR(act) : 0.128;
      const bMes = mmv * 57 * far * nuevaTasa;
      const base = Math.round(meses * bMes * 100) / 100;
      const iva = esRes ? 0 : Math.round(base * 0.16 * 100) / 100;
      const mesesConMora = meses > 1 ? meses : 0;
      const tasaMora = esRes ? 0.10 : 0.12;
      const multaFinal = Math.round(mesesConMora * bMes * tasaMora * 100) / 100;
      totalBaseInmueblesBs += base;
      totalIvaInmueblesBs += iva;
      totalMultasInmueblesBs += multaFinal;
      return acc + base + iva + multaFinal;
    }, 0);

    const montoACongelarNum = Math.round((totalOrdenanzaInmueblesBs + totalCondoBs + totalFacturasBs) * 100) / 100;
    const totalMeses = Math.max(1, parseInt(String(u.totalMesesDeuda || 1)));
    const valorMesBs = totalMeses > 0 ? (montoACongelarNum / totalMeses) : montoACongelarNum;

    setFoundUser((prev: any) => {
      if (!prev) return prev;
      return {
        ...prev,
        tasaEfectiva: nuevaTasa,
        totalBaseBs: Math.round(totalBaseInmueblesBs * 100) / 100,
        totalIvaBs: Math.round(totalIvaInmueblesBs * 100) / 100,
        totalMultasBs: Math.round(totalMultasInmueblesBs * 100) / 100,
        valorMesBs: Math.round(valorMesBs * 100) / 100,
        montoACongelar: montoACongelarNum > 0 ? montoACongelarNum.toFixed(2) : prev.montoACongelar,
      };
    });
  };

  const handleSeleccionarFechaTasa = async (fechaIso: string) => {
    setFechaTasa(fechaIso);
    if (!fechaIso || !/^\d{4}-\d{2}-\d{2}$/.test(fechaIso)) {
      setNotaTasaFecha('');
      return;
    }
    setCargandoTasaFecha(true);
    setNotaTasaFecha('');
    try {
      const res = await fetch(`/api/bcv/historico?fecha=${encodeURIComponent(fechaIso)}`, { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok || !data.success || !(Number(data.euro_redondeado || data.euro) > 0)) {
        setNotaTasaFecha(data.error || 'No se encontró tasa BCV para esa fecha.');
        return;
      }
      const tasaDia = Number(data.euro_redondeado || data.euro);
      setTasaInput(tasaDia.toFixed(2));
      setNotaTasaFecha(`Tasa BCV oficial del ${data.fecha_valor}: Bs. ${tasaDia.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
      aplicarNuevaTasaConvenio(tasaDia);
    } catch {
      setNotaTasaFecha('Error consultando la tasa histórica del BCV.');
    } finally {
      setCargandoTasaFecha(false);
    }
  };

  // Generar cuotas cuando cambian cuotas, frecuencia, fechaInicio, usuario o meses totales
  useEffect(() => {
    if (!foundUser) {
      setListaCuotas([]);
      return;
    }
    
    const totalBs = parseFloat(foundUser.montoACongelar);
    if (isNaN(totalBs) || totalBs <= 0) return;
    
    const totalMesesDeuda = Math.max(1, parseInt(String(foundUser.totalMesesDeuda || 1)));
    const valorMesBs = totalMesesDeuda > 0 ? (totalBs / totalMesesDeuda) : totalBs;
    const numCuotas = Math.max(1, cuotas);

    const [yearStr, monthStr, dayStr] = fechaInicio.split('-');
    const baseYear = parseInt(yearStr);
    const baseMonth = parseInt(monthStr) - 1; // 0-indexed
    const baseDay = parseInt(dayStr);
    
    // Distribuir meses equitativamente por defecto
    const baseMesesPorCuota = Math.max(1, Math.floor(totalMesesDeuda / numCuotas));
    let mesesAsignados = 0;

    const nuevasCuotas: any[] = [];
    for (let i = 0; i < numCuotas; i++) {
      let currentDate = new Date(baseYear, baseMonth, baseDay);
      let calcMonth = baseMonth;

      if (frecuencia === 'Quincenal') {
        currentDate = new Date(baseYear, baseMonth, baseDay + (i * 15));
      } else {
        if (frecuencia === 'Mensual') {
          calcMonth = baseMonth + i;
        } else if (frecuencia === 'Bimestral') {
          calcMonth = baseMonth + (i * 2);
        }

        if (mantenerDia) {
          currentDate = new Date(baseYear, calcMonth, baseDay);
          if (currentDate.getMonth() !== (calcMonth % 12 + 12) % 12) {
            currentDate = new Date(baseYear, calcMonth + 1, 0); 
          }
        } else {
          currentDate = new Date(baseYear, baseMonth, baseDay);
          if (frecuencia === 'Mensual') currentDate.setMonth(currentDate.getMonth() + i);
          else if (frecuencia === 'Bimestral') currentDate.setMonth(currentDate.getMonth() + (i * 2));
        }
      }

      const y = currentDate.getFullYear();
      const m = String(currentDate.getMonth() + 1).padStart(2, '0');
      const d = String(currentDate.getDate()).padStart(2, '0');

      let mCuota = baseMesesPorCuota;
      if (i === numCuotas - 1) {
        // La última cuota absorbe el remanente de meses si hay más meses que cuotas
        mCuota = Math.max(1, totalMesesDeuda - mesesAsignados);
      } else {
        mesesAsignados += mCuota;
      }

      nuevasCuotas.push({
        id: i,
        fecha: `${y}-${m}-${d}`,
        meses_cubiertos: mCuota,
        monto: (mCuota * valorMesBs).toFixed(2),
        estado: 'Pendiente'
      });
    }

    // Ajustar última cuota para cuadrar con el total exacto de Bs
    const sumaParcial = nuevasCuotas.slice(0, numCuotas - 1).reduce((acc, c) => acc + (parseFloat(c.monto) || 0), 0);
    const montoUltima = Math.max(0, Math.round((totalBs - sumaParcial) * 100) / 100);
    if (nuevasCuotas.length > 0) {
      nuevasCuotas[nuevasCuotas.length - 1].monto = montoUltima.toFixed(2);
    }

    setListaCuotas(nuevasCuotas);
  }, [cuotas, frecuencia, fechaInicio, foundUser?.identidad, foundUser?.montoACongelar, foundUser?.totalMesesDeuda, mantenerDia]);

  // Manejar cambio individual de meses en una cuota
  const handleCuotaMesesChange = (index: number, nuevosMeses: number) => {
    if (!foundUser) return;
    const totalBs = parseFloat(foundUser.montoACongelar) || 0;
    const totalMesesDeuda = Math.max(1, parseInt(String(foundUser.totalMesesDeuda || 1)));
    const valorMesBs = totalMesesDeuda > 0 ? (totalBs / totalMesesDeuda) : totalBs;

    const updated = [...listaCuotas];
    const val = Math.max(1, nuevosMeses);
    updated[index].meses_cubiertos = val;
    updated[index].monto = (val * valorMesBs).toFixed(2);

    // Si es la última cuota, se puede ajustar para cerrar el total de Bs
    const sumaExceptoUltima = updated.slice(0, updated.length - 1).reduce((acc, c) => acc + (parseFloat(c.monto) || 0), 0);
    if (index !== updated.length - 1 && updated.length > 1) {
      const restBs = Math.max(0, Math.round((totalBs - sumaExceptoUltima) * 100) / 100);
      updated[updated.length - 1].monto = restBs.toFixed(2);
    }

    setListaCuotas(updated);
  };

  const columns = [
    { key: 'numero', header: 'Nro. Convenio' },
    { key: 'contribuyente', header: 'Contribuyente' },
    { key: 'monto_total', header: 'Deuda Refinanciada' },
    { key: 'cuotas', header: 'Cuotas Acordadas' },
    { key: 'inicio', header: 'Fecha de Inicio' },
    { key: 'estado', header: 'Estado del Acuerdo', render: (row: any) => (
      <span className={`px-2 py-1 rounded text-xs font-semibold ${
        row.estado === 'Al Día' ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700'
      }`}>{row.estado}</span>
    ) },
    { key: 'actions', header: 'Gestión', render: (row: any) => (
      <div className="flex items-center gap-2">
        <button 
          onClick={() => setViewCuotasModal({isOpen: true, convenio: row})}
          className="text-slate-600 hover:text-slate-900 text-xs flex items-center gap-1 cursor-pointer font-semibold"
        >
          <FileEdit size={14} /> Cuotas
        </button>
        {row.documento_url && (
          <a href={row.documento_url} target="_blank" rel="noreferrer" className="text-blue-600 hover:text-blue-800 text-xs flex items-center gap-1">
            <Handshake size={14} /> PDF
          </a>
        )}
        {row.estado !== 'Anulado' && (
          <button
            onClick={() => handleDesactivarConvenio(row)}
            title="Desactivar / Anular Convenio"
            className="text-red-500 hover:text-red-700 text-xs flex items-center gap-1 cursor-pointer ml-1"
          >
            <Ban size={13} /> Anular
          </button>
        )}
      </div>
    ) }
  ];

  const handleSearch = async () => {
    const raw = (searchDoc || '').trim();
    if (!raw) return;

    setIsSearching(true);
    setFoundUser(null);

    try {
      // 1. Normalizar término de búsqueda
      const cleanSearchDoc = raw.replace(/[\s-]/g, '').toUpperCase();
      const esCodigoInmueble = /^(URB|AURI|IND|COM|RES|CONDO)/i.test(cleanSearchDoc);
      const soloNum = esCodigoInmueble ? '' : cleanSearchDoc.replace(/\D/g, '');
      const prefix = cleanSearchDoc.match(/^[VEJPG]/)?.[0] || 'V';
      const idFmt = (!esCodigoInmueble && soloNum && soloNum.length >= 4) ? `${prefix}-${soloNum}` : '';

      // 2. Buscar en Supabase para obtener datos frescos y completos
      let userInmuebles: any[] = [];
      if (esCodigoInmueble) {
        const { data: exactInms } = await supabase
          .from('inmuebles')
          .select('*')
          .ilike('inmueble', cleanSearchDoc);
        if (exactInms && exactInms.length > 0) {
          userInmuebles = exactInms;
        } else {
          const { data: partialInms } = await supabase
            .from('inmuebles')
            .select('*')
            .ilike('inmueble', `%${cleanSearchDoc}%`);
          userInmuebles = partialInms || [];
        }
      } else {
        const ors: string[] = [
          `identidad.ilike.%${cleanSearchDoc}%`,
          `inmueble.ilike.%${raw.toUpperCase()}%`,
        ];
        if (idFmt) ors.push(`identidad.eq.${idFmt}`);
        if (soloNum && soloNum.length >= 4) ors.push(`identidad.ilike.%${soloNum}%`);

        const { data: dbInms } = await supabase
          .from('inmuebles')
          .select('*')
          .or(ors.join(','));
        if (dbInms && dbInms.length > 0) {
          // Si alguno coincide exactamente por identidad limpia, priorizar solo los de esa identidad exacta
          const exactIdMatches = dbInms.filter((i: any) => {
            const iClean = String(i.identidad || '').replace(/[\s-]/g, '').toUpperCase();
            const iNum = iClean.replace(/\D/g, '');
            return iClean === cleanSearchDoc || (soloNum && iNum === soloNum);
          });
          userInmuebles = exactIdMatches.length > 0 ? exactIdMatches : dbInms;
        }
      }

      if (userInmuebles.length === 0 && Array.isArray(inmuebles) && inmuebles.length > 0) {
        userInmuebles = inmuebles.filter((i: any) => {
          const iId = String(i.identidad || '').replace(/[\s-]/g, '').toUpperCase();
          const iCod = String(i.inmueble || i.cod_inmueble || i.cod_cont || '').toUpperCase();
          if (esCodigoInmueble) return iCod === cleanSearchDoc;
          return iId === cleanSearchDoc || (soloNum && iId.replace(/\D/g, '') === soloNum) || iCod === raw.toUpperCase();
        });
      }

      // Buscar facturas pendientes asociadas (por identidad del inmueble encontrado o término buscado)
      const targetIdentidadBusqueda = userInmuebles[0]?.identidad
        ? String(userInmuebles[0].identidad).trim()
        : (idFmt || (!esCodigoInmueble ? cleanSearchDoc : ''));
      const factOrs: string[] = [];
      if (targetIdentidadBusqueda) {
        factOrs.push(`identidad.eq.${targetIdentidadBusqueda}`);
        const tClean = targetIdentidadBusqueda.replace(/[\s-]/g, '').toUpperCase();
        if (tClean) factOrs.push(`identidad.ilike.%${tClean}%`);
      }
      if (!esCodigoInmueble && soloNum && soloNum.length >= 4) {
        factOrs.push(`identidad.ilike.%${soloNum}%`);
      }

      let dbFacturas: any[] = [];
      if (factOrs.length > 0) {
        const { data: fData } = await supabase
          .from('facturas')
          .select('*')
          .eq('estado', 'Pendiente')
          .or(factOrs.join(','));
        dbFacturas = fData || [];
      }

      let userFacturas = dbFacturas || [];
      if (!userFacturas.length && Array.isArray(recibos)) {
        userFacturas = recibos.filter(f => {
          const idCleanFactura = (f.identidad || '').replace(/[\s-]/g, '').toUpperCase();
          const targetClean = targetIdentidadBusqueda.replace(/[\s-]/g, '').toUpperCase();
          const belongsToUser = (targetClean && idCleanFactura === targetClean) || (userInmuebles.length > 0 && f.contribuyente === userInmuebles[0].contribuyente);
          return belongsToUser && f.estado === 'Pendiente';
        });
      }

      // Buscar también si pertenece a una unidad de condominio individual con meses pendientes
      const inmsCodes = userInmuebles.map((i: any) => i.inmueble).filter(Boolean);
      let userCondoUnidades: any[] = [];
      if (inmsCodes.length > 0) {
        const { data: cUnidades } = await supabase
          .from('condominio_unidades')
          .select('*')
          .in('inmueble', inmsCodes);
        userCondoUnidades = cUnidades || [];
      } else if (esCodigoInmueble) {
        const { data: cUnidades } = await supabase
          .from('condominio_unidades')
          .select('*')
          .ilike('inmueble', cleanSearchDoc);
        userCondoUnidades = cUnidades || [];
      }
      // Si el inmueble ya está en userInmuebles con su propia deuda calculada, no duplicar la deuda desde userCondoUnidades
      if (userInmuebles.length > 0 && userCondoUnidades.length > 0) {
        const codsConDeudaEnInmuebles = new Set(
          userInmuebles
            .filter((i: any) => (parseInt(i.meses_deuda || '0') || 0) > 0 || (parseFloat(i.deuda_mmv || '0') || 0) > 0 || (parseFloat(i.deuda_congelada_bs || '0') || 0) > 0)
            .map((i: any) => String(i.inmueble || '').toUpperCase())
        );
        userCondoUnidades = userCondoUnidades.filter((u: any) => !codsConDeudaEnInmuebles.has(String(u.inmueble || '').toUpperCase()));
      }

      // Obtener tasa efectiva si tcmmv está en 0
      let tasaEfectiva = tcmmv;
      if (!tasaEfectiva || tasaEfectiva <= 0) {
        const { data: cfg } = await supabase
          .from('sistema_config')
          .select('id, valor')
          .in('id', ['tasa_bcv_manual', 'tasa_bcv_semanal', 'tasa_bcv_diaria']);
        const v = (id: string) => parseFloat(String(cfg?.find((c: any) => c.id === id)?.valor || 0)) || 0;
        tasaEfectiva = v('tasa_bcv_manual') || v('tasa_bcv_semanal') || v('tasa_bcv_diaria') || 993.18;
      }

      if (userInmuebles.length > 0 || userFacturas.length > 0 || userCondoUnidades.length > 0) {
        const identidad = userInmuebles.length > 0 ? userInmuebles[0].identidad : (userFacturas[0]?.identidad || userCondoUnidades[0]?.identidad);
        const contribuyente = userInmuebles.length > 0 ? userInmuebles[0].contribuyente : (userFacturas[0]?.contribuyente || userCondoUnidades[0]?.propietario);

        // Calcular deuda MMV (directa o por meses_deuda * mmv_mes)
        const totalMMV = userInmuebles.reduce((acc, curr) => {
          const mmvDirecto = parseFloat(curr.deuda_mmv) || parseFloat(curr.DeudaMMV) || 0;
          if (mmvDirecto > 0) return acc + mmvDirecto;
          const meses = parseInt(curr.meses_deuda || '0') || 0;
          const mmvMes = parseFloat(curr.mmv_mes || '0') || 0;
          return acc + (meses * mmvMes);
        }, 0);

        const totalCongelada = userInmuebles.reduce((acc, curr) => acc + (parseFloat(curr.deuda_congelada_bs) || parseFloat(curr.DeudaCongelada) || 0), 0);
        const totalFacturasBs = userFacturas.reduce((acc, curr) => acc + (parseFloat(curr.monto) || 0), 0);
        
        // Deuda de condominio unidades (si aplica)
        const totalCondoMMV = userCondoUnidades.reduce((acc, curr) => {
          const meses = parseInt(curr.multa_meses || '0') || 0;
          const mmv = parseFloat(curr.tarifa_mmv || '0') || 0;
          return acc + (meses * mmv);
        }, 0);

        const naCodes = codigosContenedoresNA(userInmuebles);
        const inmsActivos = userInmuebles.filter((curr: any) => {
          const est = String(curr.estado || 'Activo').trim().toLowerCase();
          if (est === 'eliminado' || est === 'inactivo' || est === 'desactivado') return false;
          if (naCodes.includes(curr.inmueble)) return false;
          if (isTerrenoInm(curr)) return false;
          return true;
        });

        let totalBaseInmueblesBs = 0;
        let totalIvaInmueblesBs = 0;
        let totalMultasInmueblesBs = 0;

        const totalOrdenanzaInmueblesBs = inmsActivos.reduce((acc, curr) => {
          const congelada = parseFloat(curr.deuda_congelada_bs) || parseFloat(curr.DeudaCongelada) || 0;
          if (congelada > 0) {
            totalBaseInmueblesBs += congelada;
            return acc + congelada;
          }
          const regla = reglaCobroInmueble(curr, naCodes, identidad);
          const multaFija = isExoneradoTotalMultas(curr) ? 0 : (parseFloat(curr.multa_bs || '0') || 0);
          if (regla === 'solo_multa') {
            totalMultasInmueblesBs += multaFija;
            return acc + multaFija;
          }
          const meses = parseInt(curr.meses_deuda || '0') || 0;
          if (meses <= 0) return acc;
          const inmConMeses = { ...curr, meses_deuda: meses };
          const d = calcularDeudaConvenioInmueble(inmConMeses, tasaEfectiva);
          const multaFinal = isExoneradoTotalMultas(curr)
            ? 0
            : (isCondominioPagoIndividual(curr) ? multaFija : d.multa);
          totalBaseInmueblesBs += d.base;
          totalIvaInmueblesBs += d.iva;
          totalMultasInmueblesBs += multaFinal;
          return acc + d.base + d.iva + multaFinal;
        }, 0);

        const totalCondoBs = userCondoUnidades.reduce((acc, curr) => {
          const meses = parseInt(curr.multa_meses || '0') || 0;
          if (meses <= 0) return acc;
          const mmv = parseFloat(curr.tarifa_mmv || '0') || 0;
          const act = String(curr.actividad || curr.clasificacion || '');
          const esRes = act.toLowerCase().includes('residencial');
          const far = esRes ? getFAR(act) : 0.128;
          const bMes = mmv * 57 * far * tasaEfectiva;
          const base = Math.round(meses * bMes * 100) / 100;
          const iva = esRes ? 0 : Math.round(base * 0.16 * 100) / 100;
          const mesesConMora = meses > 1 ? meses : 0;
          const tasaMora = esRes ? 0.10 : 0.12;
          const multaFinal = Math.round(mesesConMora * bMes * tasaMora * 100) / 100;
          totalBaseInmueblesBs += base;
          totalIvaInmueblesBs += iva;
          totalMultasInmueblesBs += multaFinal;
          return acc + base + iva + multaFinal;
        }, 0);

        let montoACongelarNum = Math.round((totalOrdenanzaInmueblesBs + totalCondoBs + totalFacturasBs) * 100) / 100;

        // Si la nota del inmueble contiene un monto previo de refinanciamiento (ej. Bs. 567.781,16)
        if (montoACongelarNum <= 0.01) {
          for (const inm of userInmuebles) {
            const m = String(inm.notas || '').match(/refinanciar[^\d]*([\d.,]+)/i);
            if (m && m[1]) {
              const parsedNotaMonto = parseFloat(m[1].replace(/\./g, '').replace(',', '.'));
              if (parsedNotaMonto > 0) {
                montoACongelarNum = parsedNotaMonto;
                break;
              }
            }
          }
        }

        const { data: convActivo } = await supabase
          .from('convenios_pago')
          .select('id, numero, monto_total, cuotas, estado')
          .eq('identidad', identidad)
          .neq('estado', 'Anulado')
          .limit(1);

        let convExistenteId: string | null = null;
        let convExistenteNumero: string | null = null;

        if (convActivo && convActivo.length > 0) {
          const renegociar = confirm(
            `El contribuyente ${contribuyente} (${identidad}) ya tiene un Convenio de Pago registrado (${convActivo[0].numero}) por Bs. ${convActivo[0].monto_total} (${convActivo[0].cuotas} cuotas, Estado: ${convActivo[0].estado}).\n\n¿Desea renegociar o actualizar este convenio con nuevos montos o cuotas?`
          );
          if (!renegociar) {
            setFoundUser(null);
            return;
          }
          convExistenteId = convActivo[0].id;
          convExistenteNumero = convActivo[0].numero;
        } else if (montoACongelarNum <= 0.01) {
          alert(`El contribuyente ${contribuyente} (${identidad}) no presenta deuda pendiente que refinanciar.`);
          setFoundUser(null);
          return;
        }

        // Calcular meses de deuda totales
        let totalMesesDeuda = userInmuebles.reduce((acc, curr) => {
          const m = parseInt(curr.meses_deuda || '0') || 0;
          return Math.max(acc, m);
        }, 0);
        if (totalMesesDeuda <= 0 && userCondoUnidades.length > 0) {
          totalMesesDeuda = userCondoUnidades.reduce((acc, curr) => Math.max(acc, parseInt(curr.multa_meses || '0') || 0), 0);
        }
        if (totalMesesDeuda <= 0) {
          totalMesesDeuda = userFacturas.length > 0 ? userFacturas.length : 1;
        }

        const montoBase = montoACongelarNum > 0 ? montoACongelarNum : (convActivo?.[0]?.monto_total || 0);
        const valorMesBs = totalMesesDeuda > 0 ? (Number(montoBase) / totalMesesDeuda) : Number(montoBase);

        setFoundUser({
          identidad,
          contribuyente,
          inmuebles: userInmuebles,
          condoUnidades: userCondoUnidades,
          recibos: userFacturas,
          totalMMV: Math.round((totalMMV + totalCondoMMV) * 100) / 100,
          totalCongelada,
          totalFacturasBs,
          totalBaseBs: Math.round(totalBaseInmueblesBs * 100) / 100,
          totalIvaBs: Math.round(totalIvaInmueblesBs * 100) / 100,
          totalMultasBs: Math.round(totalMultasInmueblesBs * 100) / 100,
          totalMesesDeuda,
          valorMesBs: Math.round(valorMesBs * 100) / 100,
          tasaEfectiva,
          tasaOriginal: tasaEfectiva,
          montoACongelar: Number(montoBase).toFixed(2),
          convExistenteId,
          convExistenteNumero
        });
        setTasaInput(Number(tasaEfectiva).toFixed(2));
        setFechaTasa('');
        setNotaTasaFecha('');
      } else {
        setFoundUser(null);
        alert('Contribuyente no encontrado. Verifique la cédula, RIF o código de inmueble.');
      }
    } catch (err: any) {
      console.error('Error buscando contribuyente para convenio:', err);
      alert('Error en la búsqueda: ' + (err.message || 'Error desconocido'));
    } finally {
      setIsSearching(false);
    }
  };

  const handleCuotaChange = (index: number, field: string, value: string) => {
    const newCuotas = [...listaCuotas];
    newCuotas[index][field] = value;
    setListaCuotas(newCuotas);
  };

  const handleCrearConvenio = async () => {
    if (!foundUser) return;
    
    // Validate that sum of quotas matches total debt
    const sumaCuotas = listaCuotas.reduce((acc, curr) => acc + (parseFloat(curr.monto) || 0), 0);
    const totalFijado = parseFloat(foundUser.montoACongelar);
    
    if (Math.abs(sumaCuotas - totalFijado) > 1.0) {
      if (!confirm(`La suma de las cuotas (${sumaCuotas.toFixed(2)}) no coincide exactamente con la deuda a congelar (${totalFijado.toFixed(2)}). ¿Deseas continuar de todos modos?`)) {
        return;
      }
    }

    setIsProcessing(true);
    
    try {
      if (totalFijado <= 0) {
        alert('El contribuyente no tiene deuda fluctuante que congelar.');
        setIsProcessing(false);
        return;
      }

      let docUrl = null;
      if (documento) {
        const fileExt = documento.name.split('.').pop() || 'pdf';
        const fileName = `convenio_${foundUser.identidad}_${Date.now()}.${fileExt}`;
        const uploadData = new FormData();
        uploadData.append('file', documento);
        uploadData.append('bucket', 'convenios');
        uploadData.append('path', fileName);

        const res = await fetch('/api/upload', {
          method: 'POST',
          body: uploadData,
        });
        const resData = await res.json();
        if (!res.ok || !resData.success) {
          console.error('Error subiendo documento:', resData.error);
          alert('Hubo un error subiendo el documento adjunto: ' + (resData.error || 'Error desconocido'));
        } else {
          docUrl = resData.publicUrl;
        }
      }

      // 1. Preparar datos de inmuebles a congelar
      const tasaAplicada = foundUser.tasaEfectiva || tcmmv || 993.18;
      const inmueblesUpdates = [];
      const naCodesCreate = codigosContenedoresNA(foundUser.inmuebles || []);
      const inmsActivosCreate = (foundUser.inmuebles || []).filter((inm: any) => {
        const est = String(inm.estado || 'Activo').trim().toLowerCase();
        if (est === 'eliminado' || est === 'inactivo' || est === 'desactivado') return false;
        if (naCodesCreate.includes(inm.inmueble)) return false;
        if (isTerrenoInm(inm)) return false;
        return true;
      });
      const totalInmsCalc = inmsActivosCreate.reduce((acc: number, inm: any) => {
        const mmv = parseFloat(inm.DeudaMMV || inm.deuda_mmv || '0') || ((parseInt(inm.meses_deuda || '0') || 0) * (parseFloat(inm.mmv_mes || '0') || 0));
        const currentFrozen = parseFloat(inm.deuda_congelada_bs || inm.DeudaCongelada || '0');
        const regla = reglaCobroInmueble(inm, naCodesCreate, foundUser.identidad);
        const multaFija = isExoneradoTotalMultas(inm) ? 0 : (parseFloat(inm.multa_bs || '0') || 0);
        if (regla === 'solo_multa') return acc + multaFija;
        if (mmv <= 0 && currentFrozen <= 0) return acc;
        if (currentFrozen > 0) return acc + currentFrozen;
        const meses = parseInt(inm.meses_deuda || '0') || 0;
        if (meses <= 0) return acc;
        const inmConMeses = { ...inm, meses_deuda: meses };
        const d = calcularDeudaConvenioInmueble(inmConMeses, tasaAplicada);
        const multaFinal = isExoneradoTotalMultas(inm)
          ? 0
          : (isCondominioPagoIndividual(inm) ? multaFija : d.multa);
        return acc + Math.round((d.base + d.iva + multaFinal) * 100) / 100;
      }, 0);

      for (const inm of inmsActivosCreate) {
        const mmv = parseFloat(inm.DeudaMMV || inm.deuda_mmv || '0') || ((parseInt(inm.meses_deuda || '0') || 0) * (parseFloat(inm.mmv_mes || '0') || 0));
        const currentFrozen = parseFloat(inm.deuda_congelada_bs || inm.DeudaCongelada || '0');
        const regla = reglaCobroInmueble(inm, naCodesCreate, foundUser.identidad);
        const multaFija = isExoneradoTotalMultas(inm) ? 0 : (parseFloat(inm.multa_bs || '0') || 0);
        const meses = parseInt(inm.meses_deuda || '0') || 0;
        if (mmv > 0 || currentFrozen > 0 || (regla === 'solo_multa' && multaFija > 0)) {
          let calcBs = 0;
          if (regla === 'solo_multa') {
            calcBs = multaFija;
          } else if (meses > 0) {
            const inmConMeses = { ...inm, meses_deuda: meses };
            const d = calcularDeudaConvenioInmueble(inmConMeses, tasaAplicada);
            const multaFinal = isExoneradoTotalMultas(inm)
              ? 0
              : (isCondominioPagoIndividual(inm) ? multaFija : d.multa);
            calcBs = Math.round((d.base + d.iva + multaFinal) * 100) / 100;
          }
          const rawBs = currentFrozen > 0 ? currentFrozen : (calcBs > 0 ? calcBs : mmv * tasaAplicada);
          // Si solo hay 1 inmueble con deuda, o el usuario ajustó manualmente el monto a congelar, sincronizar con totalFijado
          const bsToFreeze = inmsActivosCreate.length === 1
            ? totalFijado
            : (totalInmsCalc > 0 ? Math.round((rawBs / totalInmsCalc) * totalFijado * 100) / 100 : rawBs);
          inmueblesUpdates.push({
            id: inm.id,
            deuda_congelada_bs: bsToFreeze
          });
        }
      }

      const facturasReferencias = (foundUser.recibos || []).map((f: any) => f.referencia).filter(Boolean);
      const nroConvenio = foundUser.convExistenteNumero || `CONV-${Date.now().toString().slice(-6)}`;
      const convId = foundUser.convExistenteId || crypto.randomUUID();

      // 2. Llamada a API del servidor (bypassa RLS con supabaseAdmin)
      const resConv = await fetch('/api/admin/convenios', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          convId,
          nroConvenio,
          identidad: foundUser.identidad,
          contribuyente: foundUser.contribuyente,
          montoTotal: totalFijado,
          cuotas: listaCuotas.length > 0 ? listaCuotas.length : cuotas,
          docUrl,
          listaCuotas,
          inmueblesUpdates,
          facturasReferencias,
          tasaAplicada
        })
      });

      const resJson = await resConv.json();
      if (!resConv.ok || !resJson.ok) {
        alert('No se pudo registrar el convenio (' + (resJson.error || 'Error en servidor') + '). La deuda NO fue modificada.');
        setIsProcessing(false);
        return;
      }

      alert('Convenio creado exitosamente. La deuda ha sido congelada.');
      handleCloseModal();
      // Refrescar datos sin recargar toda la pagina
      await fetchFreshConvenios();
      if (typeof refreshData === 'function') await refreshData();
      if (typeof refreshUserData === 'function' && foundUser?.identidad) await refreshUserData(foundUser.identidad);
      
    } catch (error) {
      console.error(error);
      alert('Error al crear el convenio');
    }
    setIsProcessing(false);
  };

  return (
    <div className="space-y-6 max-w-[1600px] mx-auto p-6 relative">
      <div className="flex items-center justify-between pb-4 border-b border-slate-200">
        <div className="flex items-center gap-2">
          <Handshake className="w-5 h-5 text-slate-700" />
          <h1 className="text-lg font-semibold text-slate-800 uppercase tracking-wide">
            Convenios de Pago (Refinanciamiento)
          </h1>
        </div>
        <button 
          onClick={handleOpenModal}
          className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-md text-sm font-medium flex items-center gap-2 transition-colors cursor-pointer"
        >
          <Plus size={16} /> Crear Convenio
        </button>
      </div>

      <DataTable data={dbConveniosList.length > 0 ? dbConveniosList : convenios} columns={columns} itemsPerPage={10} />

      {isModalOpen && (
        <div className="fixed inset-0 bg-slate-900/50 flex items-center justify-center z-50 p-4 overflow-y-auto">
          <div className="bg-white rounded-lg shadow-xl w-full max-w-2xl my-8">
            <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50 sticky top-0 z-10">
              <h3 className="font-semibold text-slate-800 uppercase text-sm flex items-center gap-2">
                <Handshake size={16} /> Nuevo Convenio de Pago
              </h3>
              <button onClick={handleCloseModal} className="text-slate-400 hover:text-slate-600 cursor-pointer">
                <X size={20} />
              </button>
            </div>
            
            <div className="p-6 space-y-6">
              {/* Buscador */}
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Buscar Contribuyente (Cédula/RIF o Código)
                </label>
                <div className="flex gap-2">
                  <input 
                    type="text" 
                    value={searchDoc}
                    onChange={(e) => setSearchDoc(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleSearch(); } }}
                    placeholder="V-12345678, 12345678 o AURI001"
                    className="flex-1 border border-slate-200 rounded px-3 py-2 text-sm focus:outline-none focus:border-blue-500 font-mono"
                  />
                  <button 
                    type="button"
                    onClick={handleSearch} 
                    disabled={isSearching}
                    className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded text-sm font-semibold cursor-pointer disabled:opacity-50 flex items-center justify-center min-w-[44px] transition-colors"
                    title="Buscar contribuyente"
                  >
                    <Search size={16} className={isSearching ? 'animate-spin' : ''} />
                  </button>
                </div>
              </div>

              {foundUser && (
                <div className="bg-blue-50 p-4 rounded-md border border-blue-100 text-sm space-y-2">
                  <div className="flex items-center justify-between pb-2 border-b border-blue-200/60">
                    <span className="font-bold text-xs uppercase tracking-wide text-blue-900">Contribuyente Seleccionado</span>
                    <button 
                      type="button"
                      onClick={() => { setFoundUser(null); setSearchDoc(''); setListaCuotas([]); }}
                      className="text-xs text-blue-700 hover:text-blue-900 font-semibold underline cursor-pointer"
                    >
                      Cambiar contribuyente
                    </button>
                  </div>
                  <p><span className="font-semibold text-slate-800">Contribuyente:</span> {foundUser.contribuyente}</p>
                  <p><span className="font-semibold text-slate-800">Cédula / RIF:</span> {foundUser.identidad}</p>
                  <p className="text-xs text-slate-600">
                    <span className="font-semibold">Inmueble(s):</span> {foundUser.inmuebles.map((i: any) => i.inmueble).filter(Boolean).join(', ') || 'N/A'}
                  </p>
                  <div className="pt-2 mt-2 border-t border-blue-200/50">
                    <div className="bg-white/80 border border-blue-200 rounded-md p-2.5 mb-2 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-700">Tasa BCV (UCD) Aplicada:</span>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <div className="flex items-center border border-blue-300 bg-white rounded px-2 py-1 focus-within:ring-1 focus-within:ring-blue-500">
                            <span className="text-[11px] font-bold text-slate-500 mr-1">Bs.</span>
                            <input
                              type="text"
                              inputMode="decimal"
                              value={tasaInput}
                              onChange={(e) => {
                                const raw = e.target.value;
                                setTasaInput(raw);
                                setNotaTasaFecha('');
                                const parsed = parseMontoVE(raw);
                                if (!isNaN(parsed) && parsed > 10) {
                                  aplicarNuevaTasaConvenio(parsed);
                                }
                              }}
                              className="w-24 text-right font-mono text-xs font-bold text-slate-900 focus:outline-none"
                              placeholder="1012.51"
                            />
                          </div>
                          <input
                            type="date"
                            value={fechaTasa}
                            onChange={(e) => handleSeleccionarFechaTasa(e.target.value)}
                            title="Seleccionar fecha para cargar la tasa BCV oficial de ese día"
                            className="border border-blue-300 bg-white rounded px-2 py-1 text-[11px] font-semibold text-slate-700 focus:outline-none focus:ring-1 focus:ring-blue-500"
                          />
                          <button
                            type="button"
                            onClick={() => {
                              const tHoy = Number(foundUser.tasaOriginal || tcmmv || 1012.51);
                              setFechaTasa('');
                              setNotaTasaFecha('');
                              setTasaInput(tHoy.toFixed(2));
                              aplicarNuevaTasaConvenio(tHoy);
                            }}
                            className="text-[11px] font-bold text-blue-700 hover:text-blue-900 bg-blue-100 hover:bg-blue-200 px-2 py-1 rounded transition-colors cursor-pointer"
                            title="Volver a la tasa BCV vigente de hoy"
                          >
                            Hoy
                          </button>
                        </div>
                      </div>
                      {cargandoTasaFecha && (
                        <p className="text-[11px] text-blue-600 font-medium">Consultando tasa BCV oficial...</p>
                      )}
                      {notaTasaFecha && !cargandoTasaFecha && (
                        <p className="text-[11px] text-emerald-700 font-semibold">{notaTasaFecha}</p>
                      )}
                    </div>
                    <p className="flex justify-between items-center text-red-600 font-medium">
                      <span>Deuda Fluctuante a Congelar (UCD):</span>
                      <span>{foundUser.totalMMV} UCD</span>
                    </p>
                    {foundUser.totalBaseBs > 0 && (
                      <p className="flex justify-between items-center text-slate-700 text-xs mt-1">
                        <span>Subtotal Servicio de Aseo Urbano ({foundUser.totalMesesDeuda} meses):</span>
                        <span className="font-semibold">Bs. {Number(foundUser.totalBaseBs).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                      </p>
                    )}
                    {foundUser.totalIvaBs > 0 && (
                      <p className="flex justify-between items-center text-slate-700 text-xs mt-0.5">
                        <span>IVA (16% Comercial):</span>
                        <span className="font-semibold">Bs. {Number(foundUser.totalIvaBs).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                      </p>
                    )}
                    {foundUser.totalMultasBs > 0 && (
                      <p className="flex justify-between items-center text-amber-800 text-xs font-semibold mt-0.5">
                        <span>Multas por Mora Incluidas:</span>
                        <span>+ Bs. {Number(foundUser.totalMultasBs).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                      </p>
                    )}
                    {foundUser.totalFacturasBs > 0 && (
                      <p className="flex justify-between items-center text-slate-600 font-medium mt-1">
                        <span>Deuda por Facturas / Recibos:</span>
                        <span>Bs. {Number(foundUser.totalFacturasBs).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                      </p>
                    )}
                    <div className="flex justify-between items-center text-emerald-700 font-bold text-base mt-1 pt-1 border-t border-blue-200/50">
                      <span>Monto Final de la Deuda a Congelar (Bs):</span>
                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          step="0.01"
                          value={foundUser.montoACongelar}
                          onChange={(e) => {
                            const val = e.target.value;
                            setFoundUser((prev: any) => ({ ...prev, montoACongelar: val }));
                          }}
                          className="w-36 border border-emerald-400 bg-white rounded px-2 py-1 text-right text-emerald-800 font-bold text-sm focus:outline-none focus:ring-1 focus:ring-emerald-500"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            const sum = listaCuotas.reduce((acc, curr) => acc + (parseFloat(curr.monto) || 0), 0);
                            if (sum > 0) setFoundUser((prev: any) => ({ ...prev, montoACongelar: sum.toFixed(2) }));
                          }}
                          className="text-[11px] text-blue-600 hover:text-blue-800 underline font-semibold cursor-pointer"
                          title="Igualar a la suma de las cuotas"
                        >
                          Auto-sumar
                        </button>
                      </div>
                    </div>

                    <div className="flex justify-between items-center text-slate-700 font-semibold text-xs mt-1 pt-1 border-t border-blue-200/40">
                      <span>Meses de Deuda a Refinanciar:</span>
                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          min="1"
                          max="120"
                          value={foundUser.totalMesesDeuda || 1}
                          onChange={(e) => {
                            const val = Math.max(1, parseInt(e.target.value) || 1);
                            setFoundUser((prev: any) => ({ ...prev, totalMesesDeuda: val }));
                          }}
                          className="w-20 border border-blue-400 bg-white rounded px-2 py-1 text-right text-blue-900 font-bold text-xs focus:outline-none focus:ring-1 focus:ring-blue-500"
                        />
                        <span className="text-[11px] text-slate-500">meses</span>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {foundUser && (
                <div className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">Número de Cuotas</label>
                      <select 
                        value={cuotas} 
                        onChange={(e) => {
                          const n = parseInt(e.target.value);
                          setCuotas(n);
                        }} 
                        className="w-full border border-slate-200 rounded px-3 py-2 text-sm focus:outline-none focus:border-blue-500 font-semibold"
                      >
                        {[1,2,3,4,5,6,8,10,12,18,24].map(n => <option key={n} value={n}>{n} {n===1?'cuota':'cuotas'}</option>)}
                      </select>
                      <span className="text-[10px] text-slate-500 block mt-0.5">
                        Define la cantidad de cuotas a programar
                      </span>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">Frecuencia (Tiempo)</label>
                      <select value={frecuencia} onChange={(e) => setFrecuencia(e.target.value)} className="w-full border border-slate-200 rounded px-3 py-2 text-sm focus:outline-none focus:border-blue-500 font-semibold">
                        <option value="Quincenal">Quincenal (Cada 15 días)</option>
                        <option value="Mensual">Mensual (Cada 1 mes)</option>
                        <option value="Bimestral">Bimestral (Cada 2 meses)</option>
                      </select>
                      <span className="text-[10px] text-slate-500 block mt-0.5">
                        Intervalo de calendario entre pagos
                      </span>
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">Fecha de Inicio de Pago</label>
                    <input type="date" value={fechaInicio} onChange={(e) => setFechaInicio(e.target.value)} className="w-full border border-slate-200 rounded px-3 py-2 text-sm focus:outline-none focus:border-blue-500"/>
                    <label className="flex items-center gap-2 mt-2 cursor-pointer">
                      <input type="checkbox" checked={mantenerDia} onChange={(e) => setMantenerDia(e.target.checked)} className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500" />
                      <span className="text-xs text-slate-600">Mantener el mismo día para las cuotas siguientes</span>
                    </label>
                  </div>
                  
                  {/* Carga de documento */}
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">Documento de Respaldo Firmado (Opcional)</label>
                    <div className="flex items-center gap-3">
                      <label className="cursor-pointer bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-700 px-4 py-2 rounded text-sm font-medium flex items-center gap-2">
                        <Upload size={16} /> Subir Archivo
                        <input type="file" className="hidden" accept=".pdf,image/*" onChange={(e) => {
                          if (e.target.files && e.target.files[0]) {
                            setDocumento(e.target.files[0]);
                          }
                        }} />
                      </label>
                      <span className="text-sm text-slate-500 truncate max-w-[200px]">
                        {documento ? documento.name : 'Ningún archivo seleccionado'}
                      </span>
                    </div>
                  </div>

                  {/* Tabla de cuotas editable con selector de meses por cuota y resta dinámica */}
                  <div className="mt-6 pt-6 border-t border-slate-200">
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                      <div>
                        <h4 className="text-sm font-semibold text-slate-800">Programación de Cuotas a Pagar</h4>
                        <p className="text-[11px] text-slate-500">
                          Asigna cuántos meses de deuda cubre cada cuota individualmente.
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        {(() => {
                          const totalMeses = Math.max(1, parseInt(String(foundUser.totalMesesDeuda || 1)));
                          const asignados = listaCuotas.reduce((acc, c) => acc + (parseInt(c.meses_cubiertos) || 0), 0);
                          const pendientes = totalMeses - asignados;
                          return (
                            <div className={`px-2.5 py-1 rounded text-xs font-bold border flex items-center gap-1.5 ${
                              pendientes === 0
                                ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                                : pendientes > 0
                                  ? 'bg-amber-50 text-amber-800 border-amber-300'
                                  : 'bg-red-50 text-red-800 border-red-300'
                            }`}>
                              <span>Meses Deuda: <b>{totalMeses}</b></span>
                              <span>•</span>
                              <span>Cubiertos: <b>{asignados}</b></span>
                              <span>•</span>
                              <span>
                                {pendientes === 0
                                  ? '✓ Todos cubiertos'
                                  : pendientes > 0
                                    ? `Restan por asignar: ${pendientes} ${pendientes === 1 ? 'mes' : 'meses'}`
                                    : `Exceso de: ${Math.abs(pendientes)} ${Math.abs(pendientes) === 1 ? 'mes' : 'meses'}`}
                              </span>
                            </div>
                          );
                        })()}
                      </div>
                    </div>

                    <div className="bg-slate-50 border border-slate-200 rounded overflow-hidden">
                      <table className="w-full text-sm text-left">
                        <thead className="bg-slate-100 text-slate-600 text-xs">
                          <tr>
                            <th className="px-3 py-2 w-12 text-center">Nro</th>
                            <th className="px-3 py-2">Fecha de Pago</th>
                            <th className="px-3 py-2 text-center w-36">Meses que Cubre</th>
                            <th className="px-3 py-2 text-right">Monto (Bs)</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200">
                          {listaCuotas.map((c, i) => {
                            const totalMeses = Math.max(1, parseInt(String(foundUser.totalMesesDeuda || 1)));
                            const maxOptions = Math.max(60, totalMeses, parseInt(c.meses_cubiertos) || 1);
                            return (
                              <tr key={i} className="hover:bg-blue-50/20">
                                <td className="px-3 py-2 text-center font-bold text-slate-500 text-xs">{i + 1}</td>
                                <td className="px-3 py-2">
                                  <input 
                                    type="date" 
                                    value={c.fecha}
                                    onChange={(e) => handleCuotaChange(i, 'fecha', e.target.value)}
                                    className="w-full border border-slate-200 bg-white focus:ring-1 focus:ring-blue-500 px-2 py-1 rounded text-xs"
                                  />
                                </td>
                                <td className="px-3 py-2 text-center">
                                  <div className="flex items-center justify-center gap-1">
                                    <select
                                      value={c.meses_cubiertos || 1}
                                      onChange={(e) => handleCuotaMesesChange(i, parseInt(e.target.value) || 1)}
                                      className="border border-blue-300 bg-white font-bold text-blue-900 text-xs rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-blue-500"
                                    >
                                      {Array.from({ length: maxOptions }, (_, mIdx) => mIdx + 1).map((m) => (
                                        <option key={m} value={m}>
                                          {m} {m === 1 ? 'mes' : 'meses'}
                                        </option>
                                      ))}
                                    </select>
                                  </div>
                                </td>
                                <td className="px-3 py-2">
                                  <div className="flex items-center gap-1 justify-end">
                                    <input 
                                      type="number" 
                                      step="0.01"
                                      value={c.monto}
                                      onChange={(e) => handleCuotaChange(i, 'monto', e.target.value)}
                                      className="w-28 border border-slate-200 focus:border-blue-500 focus:ring-1 focus:ring-blue-500 px-2 py-1 rounded text-right font-semibold text-slate-800 text-xs"
                                    />
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                        <tfoot className="bg-slate-100 border-t border-slate-300 font-medium text-xs">
                          <tr>
                            <td colSpan={2} className="px-3 py-2 text-right text-slate-700 font-bold">
                              Totales:
                            </td>
                            <td className="px-3 py-2 text-center font-bold text-slate-800">
                              {listaCuotas.reduce((acc, c) => acc + (parseInt(c.meses_cubiertos) || 0), 0)} meses
                            </td>
                            <td className={`px-3 py-2 text-right font-bold ${
                              Math.abs(listaCuotas.reduce((a, b) => a + (parseFloat(b.monto) || 0), 0) - (parseFloat(foundUser.montoACongelar) || 0)) > 1
                              ? 'text-red-600' : 'text-emerald-700'
                            }`}>
                              {listaCuotas.reduce((a, b) => a + (parseFloat(b.monto) || 0), 0).toFixed(2)} Bs
                            </td>
                          </tr>
                        </tfoot>
                      </table>
                    </div>
                  </div>

                </div>
              )}
            </div>

            <div className="px-6 py-4 bg-slate-50 border-t border-slate-100 flex justify-end gap-3 sticky bottom-0 z-10">
              <button 
                onClick={handleCloseModal}
                className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800 cursor-pointer"
              >
                Cancelar
              </button>
              <button 
                onClick={handleCrearConvenio}
                disabled={!foundUser || isProcessing}
                className="bg-blue-600 hover:bg-blue-700 text-white px-6 py-2 rounded text-sm font-medium disabled:opacity-50 transition-colors"
              >
                {isProcessing ? 'Procesando...' : 'Guardar y Congelar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {viewCuotasModal.isOpen && viewCuotasModal.convenio && (
        <div className="fixed inset-0 bg-slate-900/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-lg shadow-xl w-full max-w-2xl max-h-[90vh] flex flex-col">
            <div className="p-6 border-b border-slate-200 flex justify-between items-center bg-slate-50 rounded-t-lg">
              <div>
                <h3 className="text-lg font-bold text-slate-800">Detalles del Convenio</h3>
                <p className="text-sm text-slate-500 mt-1">{viewCuotasModal.convenio.numero}</p>
              </div>
              <button 
                onClick={() => setViewCuotasModal({isOpen: false, convenio: null})}
                className="p-2 hover:bg-slate-200 rounded-full transition-colors"
              >
                <X size={20} className="text-slate-500" />
              </button>
            </div>
            
            <div className="p-6 overflow-y-auto">
              {(() => {
                const conv = viewCuotasModal.convenio;
                let arrCuotas: any[] = [];
                try {
                  const raw = conv.convenios_cuotas || conv.detalle_cuotas;
                  const parsed = Array.isArray(raw) ? raw : JSON.parse(raw || '[]');
                  arrCuotas = Array.isArray(parsed)
                    ? [...parsed].sort((a: any, b: any) => String(a?.fecha || '').localeCompare(String(b?.fecha || '')))
                    : [];
                } catch {
                  arrCuotas = [];
                }
                const totalPagado = arrCuotas
                  .filter((c: any) => String(c?.estado || '').toLowerCase().includes('pag'))
                  .reduce((s: number, c: any) => s + (parseFloat(String(c?.monto || 0)) || 0), 0);
                const montoTotalNum = conv.monto_total_num || parseFloat(String(conv.monto_total || 0).replace(/[^\d.-]/g, '')) || 0;
                const saldoPendiente = Math.max(0, Math.round((montoTotalNum - totalPagado) * 100) / 100);
                const cuotasPagadasCount = arrCuotas.filter((c: any) => String(c?.estado || '').toLowerCase().includes('pag')).length;

                return (
                  <>
                    <div className="mb-5 grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs bg-slate-50 p-4 rounded-xl border border-slate-200">
                      <div>
                        <span className="block text-slate-500 mb-0.5">Contribuyente</span>
                        <span className="font-bold text-slate-800">{conv.contribuyente}</span>
                        {conv.identidad && <span className="block text-[11px] text-slate-500 font-mono">{conv.identidad}{conv.codigo_inmueble ? ` · ${conv.codigo_inmueble}` : ''}</span>}
                      </div>
                      <div>
                        <span className="block text-slate-500 mb-0.5">Períodos Refinanciados</span>
                        <span className="font-bold text-blue-900">{conv.periodo_general || `${conv.meses_refinanciados || arrCuotas.length} meses`}</span>
                      </div>
                      <div>
                        <span className="block text-slate-500 mb-0.5">Total Refinanciado</span>
                        <span className="font-black text-slate-900 text-sm">{conv.monto_total}</span>
                      </div>
                      <div>
                        <span className="block text-slate-500 mb-0.5">Total Pagado ({cuotasPagadasCount}/{arrCuotas.length} cuotas)</span>
                        <span className="font-bold text-emerald-700">{totalPagado.toFixed(2)} Bs</span>
                      </div>
                      <div>
                        <span className="block text-slate-500 mb-0.5">Saldo Pendiente por Pagar</span>
                        <span className="font-bold text-amber-700">{saldoPendiente.toFixed(2)} Bs</span>
                      </div>
                      <div>
                        <span className="block text-slate-500 mb-0.5">Estado del Convenio</span>
                        <span className="font-bold text-slate-800">{conv.estado || 'Al Día'}</span>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 mb-3">
                      <h4 className="text-sm font-semibold text-slate-800">Cronograma de Fechas y Períodos a Pagar</h4>
                      {arrCuotas.length > 0 && conv.estado !== 'Anulado' && (
                        !isEditingPeriodos ? (
                          <button
                            type="button"
                            onClick={() => {
                              const initMap: Record<number, string> = {};
                              const initMontos: Record<number, string> = {};
                              arrCuotas.forEach((c: any, idx: number) => {
                                const numC = c.numero_cuota || (idx + 1);
                                initMap[numC] = c.periodo_cubierto || (c.meses_cubiertos ? `${c.meses_cubiertos} meses` : '');
                                initMontos[numC] = Number(c.monto || 0).toFixed(2);
                              });
                              setEditedPeriodos(initMap);
                              setEditedMontos(initMontos);
                              setIsEditingPeriodos(true);
                            }}
                            className="px-2.5 py-1 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded flex items-center gap-1 cursor-pointer transition-colors"
                          >
                            <FileEdit size={13} /> Editar Períodos
                          </button>
                        ) : (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={savingPeriodos}
                              onClick={async () => {
                                setSavingPeriodos(true);
                                try {
                                  const res = await fetch('/api/admin/convenios', {
                                    method: 'PATCH',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({
                                      convId: conv.id,
                                      customPeriodos: editedPeriodos,
                                      customMontos: editedMontos,
                                    }),
                                  });
                                  const j = await res.json();
                                  if (!res.ok || !j.ok) {
                                    alert('Error guardando períodos: ' + (j.error || 'Error en servidor'));
                                    setSavingPeriodos(false);
                                    return;
                                  }
                                  setIsEditingPeriodos(false);
                                  const resGet = await fetch('/api/admin/convenios');
                                  const jGet = await resGet.json();
                                  if (jGet.ok && Array.isArray(jGet.data)) {
                                    const updatedConv = jGet.data.find((x: any) => x.id === conv.id);
                                    if (updatedConv) {
                                      setViewCuotasModal(prev => ({
                                        ...prev,
                                        convenio: {
                                          ...prev.convenio,
                                          ...updatedConv,
                                          monto_total_num: typeof updatedConv.monto_total === 'number' ? updatedConv.monto_total : (parseFloat(String(updatedConv.monto_total || 0)) || 0),
                                          monto_total: typeof updatedConv.monto_total === 'number' ? `${updatedConv.monto_total.toFixed(2)} Bs` : updatedConv.monto_total,
                                          detalle_cuotas: JSON.stringify(updatedConv.convenios_cuotas || []),
                                        },
                                      }));
                                    }
                                  }
                                  await fetchFreshConvenios();
                                  if (typeof refreshData === 'function') await refreshData();
                                  if (typeof refreshUserData === 'function' && conv?.identidad) await refreshUserData(conv.identidad);
                                } catch (e: any) {
                                  alert('Error guardando períodos: ' + e.message);
                                } finally {
                                  setSavingPeriodos(false);
                                }
                              }}
                              className="px-2.5 py-1 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 rounded cursor-pointer disabled:opacity-50"
                            >
                              {savingPeriodos ? 'Guardando...' : 'Guardar Períodos'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setIsEditingPeriodos(false)}
                              className="px-2.5 py-1 text-xs font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 rounded cursor-pointer"
                            >
                              Cancelar
                            </button>
                          </div>
                        )
                      )}
                    </div>

                    {arrCuotas.length === 0 ? (
                      <div className="bg-orange-50 border border-orange-200 rounded-lg p-6 text-center text-orange-700">
                        <p className="font-medium">Convenio Histórico Consolidado</p>
                        <p className="text-sm mt-2 opacity-80">Este acuerdo proviene de la base de datos histórica. No posee un desglose de cuotas detallado en el sistema.</p>
                      </div>
                    ) : (
                      <div className="border border-slate-200 rounded-lg overflow-hidden">
                        <table className="w-full text-sm text-left">
                          <thead className="bg-slate-50 text-slate-600 text-xs">
                            <tr>
                              <th className="px-3 py-3 font-semibold">N° Cuota</th>
                              <th className="px-3 py-3 font-semibold">Fecha Vencimiento</th>
                              <th className="px-3 py-3 font-semibold">Períodos que Cubre</th>
                              <th className="px-3 py-3 font-semibold text-right">Monto (Bs)</th>
                              <th className="px-3 py-3 font-semibold text-center">Estado</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-200">
                            {arrCuotas.map((c: any, i: number) => {
                              const numC = c.numero_cuota || (i + 1);
                              return (
                              <tr key={c.id || i} className="hover:bg-slate-50 text-xs">
                                <td className="px-3 py-3 font-bold text-slate-700">Cuota {numC}</td>
                                <td className="px-3 py-3 font-mono text-slate-700">{c.fecha}</td>
                                <td className="px-3 py-3 font-medium text-blue-900">
                                  {isEditingPeriodos ? (
                                    <input
                                      type="text"
                                      value={editedPeriodos[numC] ?? ''}
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        setEditedPeriodos(prev => ({ ...prev, [numC]: val }));
                                      }}
                                      className="w-full border border-blue-400 rounded px-2 py-1 text-xs font-medium text-blue-950 focus:outline-none focus:ring-1 focus:ring-blue-500"
                                      placeholder="Ej: Octubre 2025 a Julio 2026 (10 meses)"
                                    />
                                  ) : (
                                    c.periodo_cubierto || (c.meses_cubiertos ? `${c.meses_cubiertos} ${c.meses_cubiertos === 1 ? 'mes' : 'meses'}` : '—')
                                  )}
                                </td>
                                <td className="px-3 py-3 font-bold text-slate-900 text-right">
                                  {isEditingPeriodos && !String(c.estado || '').toLowerCase().includes('pag') ? (
                                    <input
                                      type="number"
                                      step="0.01"
                                      value={editedMontos[numC] ?? Number(c.monto || 0).toFixed(2)}
                                      onChange={(e) => setEditedMontos(prev => ({ ...prev, [numC]: e.target.value }))}
                                      className="w-28 border border-blue-400 rounded px-2 py-1 text-xs font-bold text-right text-slate-900 focus:outline-none focus:ring-1 focus:ring-blue-500"
                                    />
                                  ) : (
                                    `${Number(c.monto || 0).toFixed(2)} Bs`
                                  )}
                                </td>
                                <td className="px-3 py-3 text-center">
                                  <span className={`px-2 py-1 rounded text-xs font-semibold ${
                                    String(c.estado || '').toLowerCase().includes('pag') ? 'bg-emerald-100 text-emerald-700' :
                                    c.estado === 'Vencido' ? 'bg-red-100 text-red-700' :
                                    'bg-amber-100 text-amber-700'
                                  }`}>
                                    {c.estado || 'Pendiente'}
                                  </span>
                                </td>
                              </tr>
                            );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
            
            <div className="p-4 border-t border-slate-200 bg-slate-50 rounded-b-lg flex justify-between items-center gap-3 flex-wrap">
              {viewCuotasModal.convenio?.estado !== 'Anulado' ? (
                <button
                  type="button"
                  onClick={() => handleDesactivarConvenio(viewCuotasModal.convenio)}
                  className="px-4 py-2 text-xs font-bold text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 rounded flex items-center gap-1.5 cursor-pointer transition-colors"
                >
                  <Ban size={14} /> Desactivar Convenio
                </button>
              ) : (
                <span className="text-xs font-bold text-red-600 bg-red-50 px-2.5 py-1 rounded border border-red-200">
                  Convenio Anulado
                </span>
              )}
              <div className="flex items-center gap-2.5">
                {viewCuotasModal.convenio?.estado !== 'Anulado' && (
                  <a
                    href={`/admin/caja?codigo=${encodeURIComponent(viewCuotasModal.convenio?.codigo_inmueble || viewCuotasModal.convenio?.identidad || '')}`}
                    className="px-4 py-2 text-sm font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded shadow-sm transition-colors inline-flex items-center gap-1.5"
                  >
                    💳 Cobrar Cuota en Caja
                  </a>
                )}
                <button 
                  onClick={() => setViewCuotasModal({isOpen: false, convenio: null})}
                  className="px-6 py-2 text-sm font-medium text-slate-600 bg-white border border-slate-300 hover:bg-slate-50 rounded shadow-sm cursor-pointer"
                >
                  Cerrar
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
