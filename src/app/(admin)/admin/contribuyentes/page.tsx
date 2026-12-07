'use client';
import { getIdentidadVariantsExact, getIdentidadVariants } from '@/lib/formatters';
import { parseMontoVE } from '@/lib/parseMontoVE';
import React, { useState, useEffect, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { DataTable } from '@/components/DataTable';
import HuerfanosPanel from '@/components/HuerfanosPanel';
import { useAppContext } from '@/store/AppContext';
import { Users, Save, ArrowLeft, Plus, Building, Building2, Store, Home as HomeIcon, MapPin, Edit, DollarSign, Handshake, Eye, X, CheckCircle, Calculator, AlertCircle, AlertTriangle, Download, FileText, Trash2, Power, RefreshCw, Search, Percent, Printer, ShieldAlert, Lock, Layers } from 'lucide-react';
import { generarSolvenciaPDF } from '@/lib/pdfGenerator';
import { inmuebleTieneDeuda } from '@/lib/solvencia';
import { ordenanzaData } from '@/data/ordenanza';
import Select from 'react-select';
import dynamic from 'next/dynamic';
import { UnidadesModal } from '@/components/UnidadesModal';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import QRCode from 'qrcode';
import * as XLSX from 'xlsx';

const todasLasActividades = [...ordenanzaData.actividadesComerciales, ...ordenanzaData.actividadesIndustriales];

const MapPicker = dynamic(() => import('@/components/MapPicker'), { ssr: false });
import { DebtAdjustmentModal } from '@/components/DebtAdjustmentModal';
import { EliminarMultaModal } from '@/components/EliminarMultaModal';
import { AsignarMultaModal } from '@/components/AsignarMultaModal';
import { DetallesContribuyenteModal } from '@/components/contribuyentes/DetallesContribuyenteModal';
import { GestionCodigosModal } from '@/components/contribuyentes/GestionCodigosModal';

import { logos } from '@/lib/logosBase64';
import { exportToExcelWithLogos } from '@/lib/excelExport';
import { supabase } from '@/lib/supabase';
import economicActivitiesBase from '@/lib/economicActivitiesBase.json';
import { logAudit } from '@/lib/audit';
import { calcularMensualidad, getFO, getFAR, isResidencialInm, isTerrenoInm, isExoneradoTotalMultas, isMesExoneradoMulta, getMesesExoneradosCount, cleanClasificacionActividad, actividadYNivelDeInmueble, isCondominioPagoIndividual, fechasIsoPeriodosPendientesInmueble } from '@/lib/calculos';
import { isSameLocal, getShortAddress, sanitizeNAParentLinks } from '@/lib/cajaHelpers';
import { valorUCD } from '@/lib/tasaHistorica';


// Helper para cálculo canónico de deuda idéntico a Caja
function calcRowDeudaCanonical(r: any, rate: number): number {
  if (r.estado === 'Eliminado' || r.Estado === 'Eliminado') return 0;
  // Regla de Condominios Centralizados: solo la multa de los usuarios sale por sistema,
  // salvo que pertenezca a un condominio con modalidad de pago individual (Chirikayen, Centro Cristal, etc.)
  const esCondoCentralizado = (r.condominio_padre_id || r.es_condominio) && !isCondominioPagoIndividual(r);
  if (esCondoCentralizado) {
    const multaBs = parseFloat(String(r.multa_bs || 0)) || 0;
    return Math.round(Math.max(0, multaBs) * 100) / 100;
  }

  const esRes = isResidencialInm(r);
  const bMes = calcularMensualidad(r, rate);
  const m = parseInt(String(r.meses_deuda || 0), 10) || 0;
  const deudaMMV = parseFloat(String(r.deuda_mmv || 0)) || 0;
  const totalMeses = Math.max(0, m > 0 ? m : (deudaMMV > 0 ? 1 : 0));
  const mesesConMora = Math.max(0, totalMeses - 1);
  const tasaMora = esRes ? 0.10 : 0.12;

  const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
  const base2 = r2(bMes * totalMeses);
  const iva2 = esRes ? 0 : r2(base2 * 0.16);
  const multa2 = r2(bMes * tasaMora * mesesConMora);
  const ret2 = (!esRes && r.agente_retencion === true) ? r2(iva2 * 0.75) : 0;
  const congelada = parseFloat(String(r.deuda_congelada_bs || r.DeudaCongelada || 0)) || 0;

  return r2(Math.max(0, base2 + iva2 + multa2 + congelada - ret2));
}

function ContribuyentesPageContent() {
  const { inmuebles, setInmuebles, contribuyentes, recibos, setFacturas, convenios, updateContribuyente, addContribuyente, addAuditLog, tcmmv, addCertificado, auditLogs, refreshData, refreshUserData } = useAppContext();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [formData, setFormData] = useState<any>(null);
  const [originalData, setOriginalData] = useState<any>(null);
  const [showSuccess, setShowSuccess] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isViewModalOpen, setIsViewModalOpen] = useState(false);
  const [viewData, setViewData] = useState<any>(null);
  const [viewInmuebles, setViewInmuebles] = useState<any[]>([]);
  const [selectedSolvenciaInmueble, setSelectedSolvenciaInmueble] = useState<string>('');
  const [viewCalculo, setViewCalculo] = useState<any>(null);
  const [viewFacturasCM, setViewFacturasCM] = useState<any[]>([]);
  const [viewFacturasDb, setViewFacturasDb] = useState<any[]>([]); // recibos frescas desde Supabase
  const [selectedCondominioModal, setSelectedCondominioModal] = useState<{ id: number | string, nombre: string, identidad: string, codigoPadre?: string } | null>(null);
  const [viewServiciosEsp, setViewServiciosEsp] = useState<any[]>([]);
  const [viewPagos, setViewPagos] = useState<any[]>([]);

  const [debtModalOpen, setDebtModalOpen] = useState(false);
  const [selectedDebtRow, setSelectedDebtRow] = useState<any>(null);
  const [exonerarModalOpen, setExonerarModalOpen] = useState(false);
  const [selectedExonerarRow, setSelectedExonerarRow] = useState<any>(null);
  const [asignarMultaModalOpen, setAsignarMultaModalOpen] = useState(false);
  const [selectedMultaRow, setSelectedMultaRow] = useState<any>(null);
  const [gestionCodigosModalOpen, setGestionCodigosModalOpen] = useState(false);
  const [selectedGestionCodigosRow, setSelectedGestionCodigosRow] = useState<any>(null);
  
  // Calculadora state
  const [bcvRate, setBcvRate] = useState<string | null>(null);
  const [bcvDate, setBcvDate] = useState<string>('');
  const [showCalculation, setShowCalculation] = useState(false);
  const [calculoDetalle, setCalculoDetalle] = useState<any>(null);
  const [isCalculating, setIsCalculating] = useState(false);

  // Action Modal State
  const [actionModal, setActionModal] = useState<{type: 'Anular'|'Reversar', recibo: any} | null>(null);
  const [actionNota, setActionNota] = useState('');
  const [isProcessingAction, setIsProcessingAction] = useState(false);

  // Modal Ajuste Deuda
  const [isDebtModalOpen, setIsDebtModalOpen] = useState(false);
  const [debtMonths, setDebtMonths] = useState(1);
  const [isProcessingDebt, setIsProcessingDebt] = useState(false);
  const [customDebtBcvRate, setCustomDebtBcvRate] = useState<string>('');

  // Status Modal (Eliminar/Desactivar)
  const [statusModal, setStatusModal] = useState<{type: 'Eliminar'|'Desactivar', row: any} | null>(null);
  const [statusNota, setStatusNota] = useState('');
  const [isProcessingStatus, setIsProcessingStatus] = useState(false);
  const [activeTab, setActiveTab] = useState<'Activos' | 'Inactivos' | 'Huerfanos'>('Activos');
  const [serverSearchTerm, setServerSearchTerm] = useState('');
  const [isSearchingServer, setIsSearchingServer] = useState(false);
  const [serverResults, setServerResults] = useState<any[]>([]);
  const [isShowingServerResults, setIsShowingServerResults] = useState(false);
  const [showWithNotes, setShowWithNotes] = useState(false);
  const [selectedMonthFilter, setSelectedMonthFilter] = useState<string>('ALL');
  const [groupCondoChildren, setGroupCondoChildren] = useState(true);
  const [filteredContribuyentes, setFilteredContribuyentes] = useState<any[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [tableSearchTerm, setTableSearchTerm] = useState('');
  const [searchResetCounter, setSearchResetCounter] = useState(0);
  const [condoSearchNotice, setCondoSearchNotice] = useState<Array<{
    condominioCodigo: string;
    condominioNombre: string;
    condominioRif?: string;
    esMatrizDirecta: boolean;
    locales: Array<{ codigo: string; numero?: string; propietario?: string; identidad?: string }>;
  }>>([]);
  const [isSyncing, setIsSyncing] = useState(false);

  const detectarCondominiosAsociados = React.useCallback(async (rawTerm: string) => {
    const term = String(rawTerm || '').trim();
    if (term.length < 3) {
      setCondoSearchNotice([]);
      return [];
    }
    try {
      const upper = term.toUpperCase();
      const rawDigits = term.replace(/[^0-9]/g, '');
      const cleanPrefix = upper.replace(/[-\s]/g, '');

      // 1. Buscar si coincide directamente con un condominio matriz en tabla condominios
      const condoOrs = [`codigo.ilike.%${upper}%`, `nombre.ilike.%${term}%`, `identidad.ilike.%${upper}%`];
      if (rawDigits.length >= 4) condoOrs.push(`identidad.ilike.%${rawDigits}%`);
      const { data: condosDirect } = await supabase
        .from('condominios')
        .select('id, codigo, nombre, identidad')
        .or(condoOrs.join(','))
        .limit(20);

      // 2. Buscar en condominio_unidades por inmueble (código), identidad o propietario
      const cuOrs = [`inmueble.ilike.%${upper}%`, `identidad.ilike.%${upper}%`, `propietario.ilike.%${term}%`];
      if (rawDigits.length >= 4) cuOrs.push(`identidad.ilike.%${rawDigits}%`);
      if (cleanPrefix !== upper && cleanPrefix.length >= 3) cuOrs.push(`identidad.ilike.%${cleanPrefix}%`);
      const { data: cuMatched } = await supabase
        .from('condominio_unidades')
        .select('id, condominio_id, inmueble, numero, propietario, identidad, es_grupo, estado')
        .neq('estado', 'Eliminada')
        .neq('estado', 'Eliminado')
        .or(cuOrs.join(','))
        .limit(100);

      // 3. Buscar en inmuebles que tengan condominio_padre_id o es_condominio=true
      const inmOrs = [`inmueble.ilike.%${upper}%`, `identidad.ilike.%${upper}%`, `contribuyente.ilike.%${term}%`];
      if (rawDigits.length >= 4) inmOrs.push(`identidad.ilike.%${rawDigits}%`);
      const { data: inmMatched } = await supabase
        .from('inmuebles')
        .select('id, inmueble, identidad, contribuyente, condominio_padre_id, es_condominio, numero_local, estado')
        .or(inmOrs.join(','))
        .not('estado', 'ilike', 'eliminado%')
        .limit(100);

      const condoIdsToFetch = new Set<string>();
      const condoCodesToFetch = new Set<string>();

      (cuMatched || []).forEach((u: any) => {
        if (u.condominio_id) condoIdsToFetch.add(u.condominio_id);
      });
      (inmMatched || []).forEach((i: any) => {
        if (i.condominio_padre_id) condoCodesToFetch.add(String(i.condominio_padre_id).trim().toUpperCase());
        if (i.es_condominio && i.inmueble) condoCodesToFetch.add(String(i.inmueble).trim().toUpperCase());
      });

      const condoById = new Map<string, { id: string; codigo: string; nombre: string; identidad?: string }>();
      const condoByCode = new Map<string, { id: string; codigo: string; nombre: string; identidad?: string }>();

      (condosDirect || []).forEach((c: any) => {
        const obj = { id: c.id, codigo: String(c.codigo || '').toUpperCase(), nombre: c.nombre || c.codigo, identidad: c.identidad };
        condoById.set(c.id, obj);
        if (obj.codigo) condoByCode.set(obj.codigo, obj);
      });

      if (condoIdsToFetch.size > 0) {
        const { data: cByIds } = await supabase
          .from('condominios')
          .select('id, codigo, nombre, identidad')
          .in('id', Array.from(condoIdsToFetch));
        (cByIds || []).forEach((c: any) => {
          const obj = { id: c.id, codigo: String(c.codigo || '').toUpperCase(), nombre: c.nombre || c.codigo, identidad: c.identidad };
          condoById.set(c.id, obj);
          if (obj.codigo) condoByCode.set(obj.codigo, obj);
        });
      }

      if (condoCodesToFetch.size > 0) {
        const missingCodes = Array.from(condoCodesToFetch).filter(c => !condoByCode.has(c));
        if (missingCodes.length > 0) {
          const { data: cByCodes } = await supabase
            .from('condominios')
            .select('id, codigo, nombre, identidad')
            .in('codigo', missingCodes);
          (cByCodes || []).forEach((c: any) => {
            const obj = { id: c.id, codigo: String(c.codigo || '').toUpperCase(), nombre: c.nombre || c.codigo, identidad: c.identidad };
            condoById.set(c.id, obj);
            if (obj.codigo) condoByCode.set(obj.codigo, obj);
          });
          // Si algún código de inmueble marcado como condominio no está directamente en `condominios`,
          // resolverlo hacia el condominio registrado en `condominios` por su RIF o nombre exacto
          // (evitando mostrar avisos hacia códigos que no existen en el Módulo de Condominios).
          const stillMissing = missingCodes.filter(c => !condoByCode.has(c));
          if (stillMissing.length > 0) {
            const { data: inmPadres } = await supabase
              .from('inmuebles')
              .select('id, inmueble, contribuyente, identidad')
              .in('inmueble', stillMissing);
            const rifsMissing = Array.from(new Set((inmPadres || []).map((ip: any) => String(ip.identidad || '').trim()).filter(Boolean)));
            const { data: condosByRif } = rifsMissing.length > 0
              ? await supabase.from('condominios').select('id, codigo, nombre, identidad').neq('estado', 'Eliminado').in('identidad', rifsMissing)
              : { data: [] as any[] };
            const rMap = new Map<string, any>();
            (condosByRif || []).forEach((c: any) => {
              if (c.identidad && !rMap.has(c.identidad)) rMap.set(c.identidad, c);
            });
            for (const ip of (inmPadres || [])) {
              const code = String(ip.inmueble || '').toUpperCase();
              let matched = ip.identidad ? rMap.get(ip.identidad) : null;
              if (!matched && ip.contribuyente) {
                const { data: cByName } = await supabase
                  .from('condominios')
                  .select('id, codigo, nombre, identidad')
                  .neq('estado', 'Eliminado')
                  .ilike('nombre', String(ip.contribuyente).trim())
                  .limit(1)
                  .maybeSingle();
                matched = cByName;
              }
              if (code && matched) {
                const obj = { id: matched.id, codigo: String(matched.codigo || '').toUpperCase(), nombre: matched.nombre || matched.codigo, identidad: matched.identidad };
                condoById.set(matched.id, obj);
                condoByCode.set(code, obj);
                if (obj.codigo) condoByCode.set(obj.codigo, obj);
              }
            }
          }
        }
      }

      const grouped = new Map<string, {
        condominioCodigo: string;
        condominioNombre: string;
        condominioRif?: string;
        esMatrizDirecta: boolean;
        localesMap: Map<string, { codigo: string; numero?: string; propietario?: string; identidad?: string }>;
      }>();

      const ensureCondo = (codigo: string, nombre: string, rif?: string, esMatriz = false) => {
        const key = String(codigo || '').trim().toUpperCase();
        if (!key) return null;
        if (!grouped.has(key)) {
          grouped.set(key, {
            condominioCodigo: key,
            condominioNombre: nombre || key,
            condominioRif: rif,
            esMatrizDirecta: esMatriz,
            localesMap: new Map()
          });
        } else if (esMatriz) {
          grouped.get(key)!.esMatrizDirecta = true;
        }
        return grouped.get(key)!;
      };

      (condosDirect || []).forEach((c: any) => {
        ensureCondo(c.codigo, c.nombre, c.identidad, true);
      });

      (cuMatched || []).forEach((u: any) => {
        const condo = condoById.get(u.condominio_id);
        if (!condo) return;
        const codInm = String(u.inmueble || '').trim().toUpperCase();
        const esMismoCodigoPadre = codInm === condo.codigo;
        const entry = ensureCondo(condo.codigo, condo.nombre, condo.identidad, esMismoCodigoPadre);
        if (entry && codInm && !esMismoCodigoPadre) {
          entry.localesMap.set(codInm, {
            codigo: codInm,
            numero: u.numero || undefined,
            propietario: u.propietario || undefined,
            identidad: u.identidad || undefined
          });
        }
      });

      (inmMatched || []).forEach((i: any) => {
        const codInm = String(i.inmueble || '').trim().toUpperCase();
        if (i.es_condominio && codInm) {
          const cInfo = condoByCode.get(codInm);
          if (cInfo) {
            ensureCondo(cInfo.codigo, cInfo.nombre, cInfo.identidad || i.identidad, cInfo.codigo === codInm);
          }
        }
        if (i.condominio_padre_id) {
          const pCod = String(i.condominio_padre_id).trim().toUpperCase();
          const cInfo = condoByCode.get(pCod);
          if (cInfo) {
            const entry = ensureCondo(cInfo.codigo, cInfo.nombre, cInfo.identidad, false);
            if (entry && codInm && codInm !== cInfo.codigo && !entry.localesMap.has(codInm)) {
              entry.localesMap.set(codInm, {
                codigo: codInm,
                numero: i.numero_local || undefined,
                propietario: i.contribuyente || undefined,
                identidad: i.identidad || undefined
              });
            }
          }
        }
      });

      const finalNotices = Array.from(grouped.values()).map(g => ({
        condominioCodigo: g.condominioCodigo,
        condominioNombre: g.condominioNombre,
        condominioRif: g.condominioRif,
        esMatrizDirecta: g.esMatrizDirecta,
        locales: Array.from(g.localesMap.values())
      }));

      setCondoSearchNotice(finalNotices);
      return finalNotices;
    } catch (e) {
      console.warn('Error detectando condominios asociados:', e);
      return [];
    }
  }, []);

  useEffect(() => {
    const activeTerm = serverSearchTerm.trim() || tableSearchTerm.trim();
    if (!activeTerm || activeTerm.length < 3) {
      setCondoSearchNotice([]);
      return;
    }
    const timer = setTimeout(() => {
      detectarCondominiosAsociados(activeTerm);
    }, 320);
    return () => clearTimeout(timer);
  }, [serverSearchTerm, tableSearchTerm, detectarCondominiosAsociados]);

  const handleSyncBD = async () => {
    try {
      setIsSyncing(true);
      await refreshData(true);
    } catch (err) {
      console.error('Error sincronizando BD:', err);
    } finally {
      setIsSyncing(false);
    }
  };

  // Documentos / Expediente digitalizado
  const [uploadDocs, setUploadDocs] = useState<{
    cedula: { url: string; uploading: boolean; name: string };
    ficha: { url: string; uploading: boolean; name: string };
    registro: { url: string; uploading: boolean; name: string };
  }>({
    cedula:   { url: '', uploading: false, name: '' },
    ficha:    { url: '', uploading: false, name: '' },
    registro: { url: '', uploading: false, name: '' },
  });

  const handleUploadDoc = async (e: React.ChangeEvent<HTMLInputElement>, tipo: 'cedula' | 'ficha' | 'registro') => {
    const file = e.target.files?.[0];
    if (!file) return;
    const maxMB = 10;
    if (file.size > maxMB * 1024 * 1024) {
      alert(`El archivo supera los ${maxMB} MB permitidos.`);
      return;
    }
    setUploadDocs(prev => ({ ...prev, [tipo]: { ...prev[tipo], uploading: true, name: file.name } }));
    try {
      const identidad = formData?.Identidad || 'sin_id';
      const ext = file.name.split('.').pop() || 'jpg';
      const path = `expedientes/${identidad.replace(/[^a-zA-Z0-9]/g,'_')}/${tipo}_${Date.now()}.${ext}`;

      const uploadData = new FormData();
      uploadData.append('file', file);
      uploadData.append('bucket', 'documentos');
      uploadData.append('path', path);

      const res = await fetch('/api/upload', {
        method: 'POST',
        body: uploadData,
      });

      const resData = await res.json();
      if (!res.ok || !resData.success) {
        throw new Error(resData.error || 'Error al subir archivo');
      }

      const publicUrl = resData.publicUrl || '';
      setUploadDocs(prev => ({ ...prev, [tipo]: { url: publicUrl, uploading: false, name: file.name } }));
      // Guardar URL de documento en observaciones del contribuyente de forma segura
      if (identidad && identidad !== 'sin_id') {
        try {
          const { data: c } = await supabase.from('contribuyentes').select('observaciones').eq('identidad', identidad).maybeSingle();
          const obsActual = c?.observaciones || '';
          const docNote = `[DOC_${tipo.toUpperCase()}: ${publicUrl}]`;
          if (!obsActual.includes(publicUrl)) {
            await supabase.from('contribuyentes').update({
              observaciones: obsActual ? `${obsActual}\n${docNote}` : docNote
            }).eq('identidad', identidad);
          }
        } catch (eDoc) {
          console.warn('No se pudo guardar URL en observaciones:', eDoc);
        }
      }
    } catch (err: any) {
      console.error('Error al subir documento:', err);
      alert('Error al subir archivo: ' + (err.message || err));
      setUploadDocs(prev => ({ ...prev, [tipo]: { ...prev[tipo], uploading: false } }));
    }
    e.target.value = '';
  };

  const searchParams = useSearchParams();

  useEffect(() => {
    let result = isShowingServerResults ? serverResults : contribuyentes;
    if (activeTab === 'Activos') {
      result = result.filter((c: any) => c.Estado !== 'Eliminado' && c.Estado !== 'Inactivo');
    } else {
      result = result.filter((c: any) => c.Estado === 'Eliminado' || c.Estado === 'Inactivo');
    }
    
    if (showWithNotes) {
      result = result.filter((c: any) => c.Observaciones && c.Observaciones.trim().length > 0);
    }

    if (selectedMonthFilter && selectedMonthFilter !== 'ALL') {
      result = result.filter((c: any) => {
        const rawF = c.FechaRegistro || c.created_at;
        if (!rawF) return false;
        const d = new Date(rawF);
        if (isNaN(d.getTime())) return String(rawF).slice(0, 7) === selectedMonthFilter;
        const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        return ym === selectedMonthFilter;
      });
    }
    
    // Optimize inmuebles lookup to prevent O(N^2) freezes
    const inmueblesById = new Map();
    if (inmuebles && inmuebles.length > 0) {
      for (const i of inmuebles) {
        if (i.estado !== 'Eliminado') {
          const id = i.identidad;
          if (id) {
            if (!inmueblesById.has(id)) inmueblesById.set(id, []);
            inmueblesById.get(id).push(i);
          }
        }
      }
    }

    if (!isShowingServerResults) {
      // Solo ocultar las matrices de condominios completos (edificios / conjuntos residenciales)
      // Los propietarios individuales y comerciales que tengan locales/oficinas SÍ deben ser visibles
      result = result.filter((c: any) => {
        // 1. Matrices directas de condominio
        if (c.es_condominio || c.isCondominio) return false;
        
        // 2. Por nombre o clasificación evidente de junta o edificio con múltiples unidades
        const nombreLC = (c.Contribuyente || c.nombre || '').toLowerCase();
        const clasifLC = (c.Clasificacion || c.clasificacion || '').toLowerCase();
        if ((nombreLC.startsWith('condominio ') || nombreLC.startsWith('conjunto residencial ') || clasifLC === 'condominio') && (parseInt(c.cant_inmuebles || '0') > 1 || parseInt(c.unidadesCount || '0') > 1)) return false;
        
        return true;
      });
    }
    setFilteredContribuyentes(result);
  }, [activeTab, contribuyentes, showWithNotes, selectedMonthFilter, isShowingServerResults, serverResults, groupCondoChildren, inmuebles]);

  useEffect(() => {
    if (searchParams.get('action') === 'new') {
      handleAdd();
    }
  }, [searchParams]);

  const handleActionSubmit = async () => {
    if (!actionModal) return;
    if (!actionNota.trim()) return alert("Debe ingresar el motivo obligatoriamente.");
    
    setIsProcessingAction(true);
    try {
      const nuevoEstado = actionModal.type === 'Anular' ? 'Anulado' : 'Reversado';

      const cajeroUser = (typeof window !== 'undefined' ? localStorage.getItem('adminUser') : null) || 'Administrador';
      // Solo actualizar estado - recibos no tiene columna detalles ni nota
      const { error } = await supabase
        .from('facturas')
        .update({ estado: nuevoEstado })
        .eq('referencia', actionModal.recibo.referencia);
      // Registrar en auditoria via logAudit
      await logAudit(`Recibo ${actionModal.type}`, {
        referencia: actionModal.recibo.referencia,
        identidad: actionModal.recibo.contribuyente,
        monto: actionModal.recibo.monto,
        estado_nuevo: nuevoEstado,
        motivo: actionNota.trim(),
        cajero: cajeroUser,
      }, 'RECIBO');
      if (actionModal.type === 'Reversar') {
        const montoPagado = parseFloat((actionModal.recibo.monto || '0').toString().replace(/[^\d.]/g, ''));
        if (montoPagado > 0) {
          const { data: inmuebleData } = await supabase
            .from('inmuebles')
            .select('id, saldo_favor_bs')
            .eq('identidad', actionModal.recibo.contribuyente)
            .limit(1)
            .single();
          if (inmuebleData) {
            const nuevoSaldo = parseFloat(inmuebleData.saldo_favor_bs || '0') + montoPagado;
            await supabase.from('inmuebles').update({ saldo_favor_bs: nuevoSaldo }).eq('id', inmuebleData.id);
          }
        }
      }
      
      // Update local state
      setFacturas((prev: any) => prev.map((f: any) => f.referencia === actionModal.recibo.referencia ? { ...f, estado: nuevoEstado } : f));
      
      setActionModal(null);
      setActionNota('');
      alert(`Recibo ${actionModal.recibo.referencia} ha sido ${nuevoEstado.toLowerCase()} exitosamente.${actionModal.type === 'Reversar' ? ' El monto fue acreditado como Saldo a Favor.' : ''}`);
    } catch (e: any) {
      alert("Error procesando acción: " + e.message);
    }
    setIsProcessingAction(false);
  };

  const handleDelete = (row: any) => {
    setStatusModal({ type: 'Eliminar', row });
  };

  const handleReactivate = async (row: any) => {
    const isValidInmCode = (c: string) => Boolean(c && !/^(pendiente|n\/?a|sin\s*c[oó]digo|nuevo)$/i.test(c.trim()));
    const rawCodes = String(row.CodCont || row.cod_cont || row.inmueble || '').trim().split(/\s+/).filter(isValidInmCode);
    const mainCode = rawCodes[0] || '';
    const descItem = mainCode ? `el inmueble ${mainCode} de ${row.Contribuyente}` : `al contribuyente ${row.Contribuyente} (${row.Identidad})`;
    if (!confirm(`¿Está seguro de reactivar y pasar a 'Activo' ${descItem}?`)) return;
    try {
      const vars = getIdentidadVariants(row.Identidad || '');
      const idList = vars.length > 0 ? vars : [row.Identidad].filter(Boolean);
      if (mainCode) {
        // Reactivar específicamente este inmueble (y sus actividades hijas si es matriz)
        await supabase
          .from('inmuebles')
          .update({ estado: 'Activo' })
          .or(`inmueble.eq.${mainCode},padre_id.eq.${mainCode}`);
      } else if (idList.length > 0) {
        const { error: err1 } = await supabase
          .from('inmuebles')
          .update({ estado: 'Activo' })
          .in('identidad', idList);
        if (err1) throw err1;
      }

      if (idList.length > 0) {
        const { data: cRows } = await supabase.from('contribuyentes').select('id, observaciones').in('identidad', idList);
        for (const cr of (cRows || [])) {
          const cleanedObs = String(cr.observaciones || '').replace(/\[ESTADO:(ELIMINADO|INACTIVO)\]\s*/gi, '').trim();
          await supabase.from('contribuyentes').update({ observaciones: cleanedObs || null }).eq('id', cr.id);
        }
      }

      await logAudit(
        'Reactivación de Contribuyente',
        {
          identidad: row.Identidad,
          contribuyente: row.Contribuyente,
          codigo: mainCode || 'TODOS',
          nuevo_estado: 'Activo'
        },
        'CONTRIBUYENTE',
        'ALTA'
      );

      setServerResults((prev: any[]) => prev.map((c: any) =>
        (mainCode ? String(c.CodCont || c.cod_cont || '').includes(mainCode) : c.Identidad === row.Identidad)
          ? { ...c, Estado: 'Activo' }
          : c
      ));

      alert(`Registro activado exitosamente.`);
      if (row.Identidad && refreshUserData) {
        await refreshUserData(row.Identidad);
      } else {
        await refreshData(true);
      }
    } catch (err: any) {
      alert(`Error al activar contribuyente: ${err.message}`);
    }
  };

  const handleDeactivate = (row: any) => {
    setStatusModal({ type: 'Desactivar', row });
  };

  const handleStatusSubmit = async () => {
    if (!statusModal || !statusNota.trim()) {
      alert("Debe ingresar el motivo obligatoriamente.");
      return;
    }
    setIsProcessingStatus(true);
    try {
      const { type, row } = statusModal;
      const nuevoEstado = type === 'Eliminar' ? 'Eliminado' : 'Inactivo';
      
      const isValidInmCode = (c: string) => Boolean(c && !/^(pendiente|n\/?a|sin\s*c[oó]digo|nuevo)$/i.test(c.trim()));
      const rawCodes = String(row.CodCont || row.cod_cont || row.inmueble || '').trim().split(/\s+/).filter(isValidInmCode);
      const mainCode = rawCodes[0] || '';
      const vars = getIdentidadVariants(row.Identidad || '');
      const idList = vars.length > 0 ? vars : [row.Identidad].filter(Boolean);

      if (mainCode) {
        // Operación quirúrgica: sólo se elimina/desactiva este inmueble específico
        // (y sus actividades hijas directas por padre_id o condominio_padre_id si es una matriz)
        const { error } = await supabase
          .from('inmuebles')
          .update({ estado: nuevoEstado })
          .or(`inmueble.eq.${mainCode},padre_id.eq.${mainCode},condominio_padre_id.eq.${mainCode}`);
        if (error) throw error;
        // Sincronizar también en la tabla condominios si era un condominio (usando 'Inactivo' o eliminándolo si es Eliminar)
        try {
          const { data: cRow } = await supabase.from('condominios').select('id').eq('codigo', mainCode).maybeSingle();
          if (cRow?.id) {
            if (type === 'Eliminar') {
              await supabase.from('condominio_multas').delete().eq('condominio_id', cRow.id);
              await supabase.from('condominio_movimientos').delete().eq('condominio_id', cRow.id);
              await supabase.from('condominio_unidades').delete().eq('condominio_id', cRow.id);
              await supabase.from('condominios').delete().eq('id', cRow.id);
            } else {
              await supabase.from('condominios').update({ estado: 'Inactivo' }).eq('id', cRow.id);
            }
          }
        } catch (_) {}
      } else if (idList.length > 0) {
        // Si no tiene código de inmueble (ej. "Pendiente" / "Sin Inmueble"), se aplica a la identidad en inmuebles y contribuyentes
        const { error } = await supabase.from('inmuebles').update({ estado: nuevoEstado }).in('identidad', idList);
        if (error) throw error;
        try {
          if (type === 'Desactivar') {
            await supabase.from('condominios').update({ estado: 'Inactivo' }).in('identidad', idList);
          }
        } catch (_) {}

        const tagEstado = `[ESTADO:${nuevoEstado.toUpperCase()}]`;
        const { data: cRows } = await supabase.from('contribuyentes').select('id, observaciones').in('identidad', idList);
        for (const cr of (cRows || [])) {
          const baseObs = String(cr.observaciones || '').replace(/\[ESTADO:(ELIMINADO|INACTIVO)\]\s*/gi, '').trim();
          const newObs = `${tagEstado} ${baseObs ? `${baseObs} | ` : ''}Motivo: ${statusNota.trim()}`;
          await supabase.from('contribuyentes').update({
            observaciones: newObs,
            ...(type === 'Eliminar' ? { clave_portal: null } : {})
          }).eq('id', cr.id);
        }
      }
      
      await addAuditLog(
        type === 'Eliminar' ? 'ELIMINAR_CONTRIBUYENTE' : 'DESACTIVAR_CONTRIBUYENTE',
        JSON.stringify({
          identidad: row.Identidad,
          contribuyente: row.Contribuyente,
          codigo: mainCode || 'TODOS',
          motivo: statusNota.trim()
        })
      );

      // Actualizar de inmediato los resultados de búsqueda en BD y refrescar en el estado global
      const matchRow = (c: any) => mainCode
        ? String(c.CodCont || c.cod_cont || '').split(/\s+/).includes(mainCode)
        : (c.Identidad === row.Identidad || idList.includes(c.Identidad));

      setServerResults((prev: any[]) => prev.map((c: any) => matchRow(c) ? { ...c, Estado: nuevoEstado } : c));
      
      const motivoClean = statusNota.trim();
      setStatusModal(null);
      setStatusNota('');
      alert(`${mainCode ? `Inmueble ${mainCode}` : `Contribuyente ${row.Contribuyente}`} ${type === 'Eliminar' ? 'eliminado' : 'desactivado'} exitosamente (${motivoClean}).`);
      if (row.Identidad && refreshUserData) {
        await refreshUserData(row.Identidad);
      } else {
        await refreshData(true);
      }
    } catch (err: any) {
      alert(`Error procesando acción: ${err.message}`);
    } finally {
      setIsProcessingStatus(false);
    }
  };

  const calculateFactorForRow = async (row: any) => {
    try {
      const res = await fetch(`/api/bcv?t=${Date.now()}`, { cache: 'no-store' });
      const data = await res.json();
      
      let factorTotal = 0;
      let totalMensualCalculado = 0;
      let leyenda = '';
      let farAplicado = 0;
      let esResidencialTotal = true;
      const desgloseLocales: any[] = [];

      const idClean = (row.Identidad || '').replace(/-/g, '').toUpperCase();
      const idsBuscar = Array.from(new Set([row.Identidad, idClean, row.CodCont, row.cod_cont].filter(Boolean)));
      let misInmuebles = inmuebles.filter((i: any) => 
        i.estado !== 'Eliminado' && i.estado !== 'Inactivo' && (
          (i.identidad || '').replace(/-/g, '').toUpperCase() === idClean || i.inmueble === row.CodCont || i.inmueble === row.cod_cont
        )
      );
      try {
        const { data: dbInms } = await supabase.from('inmuebles').select('*').neq('estado', 'Eliminado').neq('estado', 'Inactivo').or(`identidad.in.(${idsBuscar.join(',')}),inmueble.in.(${idsBuscar.join(',')})`);
        if (dbInms && dbInms.length > 0) misInmuebles = dbInms;
      } catch (e) {}

      if (misInmuebles.length > 0) {
        // Solo es condominio si está marcado como tal (no por tener varios locales / cant_inmuebles)
        const isCondominio = misInmuebles.some((i: any) => i.es_condominio === true || String(i.clasificacion || '').toLowerCase() === 'condominio');
        leyenda = isCondominio ? `Condominio / Complejo Habitacional` : misInmuebles.map((i: any) => cleanClasificacionActividad(i.actividad_principal || '')).filter(Boolean).join(', ') || 'Servicio de Aseo Urbano';
        
        misInmuebles.forEach((inm: any) => {
          const esRes = isResidencialInm(inm);
          if (!esRes) esResidencialTotal = false;

          const esTerreno = isTerrenoInm(inm);
          const localFactor = esTerreno
            ? 0
            : ((inm.mmv_mes && parseFloat(inm.mmv_mes) > 0)
              ? parseFloat(inm.mmv_mes)
              : getFO(inm.actividad_principal || '', esRes));
          const cant = parseInt(inm.cant_inmuebles) || 1;
          const far = esRes ? getFAR(inm.actividad_principal || '') : 0.1280;
          farAplicado = far;

          factorTotal += (localFactor * cant);

          // Tarifa mensual oficial según Ordenanza
          const montoTotalInm = calcularMensualidad(inm, data.tcmmv);
          const montoUnidad = montoTotalInm / Math.max(1, cant);
          const ivaInm = esRes ? 0 : (montoTotalInm * 0.16);
          totalMensualCalculado += (montoTotalInm + ivaInm);

          const getLocalLabelUnit = (targetInm: any, defaultText: string) => {
            if (targetInm?.numero_unidad) return `Local ${targetInm.numero_unidad}`;
            if (targetInm?.unidad) return `Local ${targetInm.unidad}`;
            if (targetInm?.local) return `Local ${targetInm.local}`;
            const dir = targetInm?.direccion || '';
            const startMatch = dir.match(/^\s*(?:[0-9]+\s+)+([A-Za-z0-9\-]+)/);
            if (startMatch && startMatch[1].length <= 12) return `Local ${startMatch[1].toUpperCase()}`;
            const match = dir.match(/(?:LOCAL\s*(?:COMERCIAL\s*)?(?:NRO\.?\s*)?([A-Za-z0-9\-]+)|([A-Z]\-[0-9]+))/i);
            if (match) return `Local ${(match[1] || match[2]).toUpperCase()}`;
            return defaultText;
          };

          if (cant > 1) {
            for(let i=1; i<=cant; i++) {
              const baseU = montoUnidad;
              const ivaU = esRes ? 0 : (baseU * 0.16);
              desgloseLocales.push({
                numeracion: getLocalLabelUnit(inm, `${inm.inmueble || 'Inmueble'} - Unidad ${i}`),
                inmueble: inm.inmueble,
                leyenda: cleanClasificacionActividad(inm.actividad_principal || '') || 'Servicio de Aseo Urbano',
                factor: localFactor,
                baseBs: (Math.trunc(baseU * 100) / 100).toFixed(2),
                ivaBs: (Math.trunc(ivaU * 100) / 100).toFixed(2),
                esRes,
                montoBs: (Math.trunc((baseU + ivaU) * 100) / 100).toFixed(2)
              });
            }
          } else {
            const baseU = montoTotalInm;
            const ivaU = esRes ? 0 : (baseU * 0.16);
            desgloseLocales.push({
              numeracion: getLocalLabelUnit(inm, inm.inmueble || 'Inmueble/Local'),
              inmueble: inm.inmueble,
              leyenda: cleanClasificacionActividad(inm.actividad_principal || '') || 'Servicio de Aseo Urbano',
              factor: localFactor,
              baseBs: (Math.trunc(baseU * 100) / 100).toFixed(2),
              ivaBs: (Math.trunc(ivaU * 100) / 100).toFixed(2),
              esRes,
              montoBs: (Math.trunc((baseU + ivaU) * 100) / 100).toFixed(2)
            });
          }
        });
      } else {
        const rowClasificacion = row.Clasificacion || row.tipo || 'Residencial';
        const rowTipoResidencia = row.TipoResidencia || row.Actividad || row.actividad || '';
        const esRes = isResidencialInm({ tipo: rowClasificacion, actividad_principal: rowTipoResidencia });
        esResidencialTotal = esRes;
        const fo = getFO(rowTipoResidencia, esRes);
        const far = esRes ? getFAR(rowTipoResidencia) : 0.1280;
        farAplicado = far;
        factorTotal = fo;
        leyenda = cleanClasificacionActividad(rowTipoResidencia) || 'Servicio de Aseo Urbano';
        const base = calcularMensualidad({ tipo: rowClasificacion, actividad_principal: rowTipoResidencia, mmv_mes: fo }, data.tcmmv);
        const iva = esRes ? 0 : (base * 0.16);
        totalMensualCalculado = base + iva;
        desgloseLocales.push({
          numeracion: 'Inmueble/Local',
          leyenda: leyenda,
          factor: fo,
          montoBs: totalMensualCalculado.toFixed(2)
        });
      }

      const totalTruncado = (Math.trunc(totalMensualCalculado * 100) / 100).toFixed(2);
      const formulaStr = esResidencialTotal
        ? `${factorTotal.toFixed(2)} × 57 × ${farAplicado} × ${Number(data.tcmmv).toLocaleString('es-VE', {minimumFractionDigits:2, maximumFractionDigits:4})} Bs (Exento de IVA)`
        : `${factorTotal.toFixed(2)} × 57 × 0.1280 × ${Number(data.tcmmv).toLocaleString('es-VE', {minimumFractionDigits:2, maximumFractionDigits:4})} Bs (+ 16% IVA)`;

      return {
        factor: factorTotal,
        far: farAplicado,
        esResidencial: esResidencialTotal,
        formulaTexto: formulaStr,
        leyenda,
        totalBs: totalTruncado,
        fuente: data.source,
        tasaBcv: data.tcmmv,
        desglose: desgloseLocales
      };
    } catch (e) {
      console.error(e);
      return null;
    }
  };

  useEffect(() => {
    if (isViewModalOpen && viewData) {
      const isActivo = (i: any) => {
        const est = (i.estado || 'Activo').trim().toLowerCase();
        return est !== 'eliminado' && est !== 'inactivo' && est !== 'desactivado';
      };
      const rawCodes = String(viewData.CodCont || viewData.cod_cont || '').split(/\s+/).map((c: string) => c.trim().toUpperCase()).filter(Boolean);
      const idClean = (viewData.Identidad || '').replace(/-/g, '').toUpperCase();
      const idsBuscar = Array.from(new Set([viewData.Identidad, idClean, ...rawCodes].filter(Boolean)));
      const orClause = rawCodes.length > 0
        ? `inmueble.in.(${rawCodes.join(',')}),padre_id.in.(${rawCodes.join(',')})`
        : `identidad.in.(${idsBuscar.join(',')}),inmueble.in.(${idsBuscar.join(',')})`;
      supabase.from('inmuebles').select('*')
        .neq('estado', 'Eliminado').neq('estado', 'Inactivo').neq('estado', 'Desactivado')
        .or(orClause).then(({ data }) => {
        if (data && data.length > 0) {
          const filtered = data.filter((i: any) => {
            if (!isActivo(i)) return false;
            if (!viewData.condominio_padre_id && !viewData.es_condominio && i.condominio_padre_id && !rawCodes.includes(String(i.inmueble || '').toUpperCase())) return false;
            return true;
          });
          setViewInmuebles(filtered);
        }
        else setViewInmuebles([]);
      });
      calculateFactorForRow(viewData).then(detalle => {
        if (detalle) setViewCalculo(detalle);
      });
      // Load ALL servicios especiales for this contributor (pending AND paid)
      const idLimpio = (viewData.Identidad || '').replace(/-/g, '').toUpperCase();
      const idFmt = idLimpio.charAt(0) + '-' + idLimpio.slice(1);
      supabase
        .from('servicios_especiales')
        .select('*')
        .or(`identidad.eq.${viewData.Identidad},identidad.eq.${idLimpio},identidad.eq.${idFmt}`)
        .order('fecha', { ascending: false })
        .then(({ data }) => setViewServiciosEsp(data || []));
      // Load pagos_reportados para historial de pagos
      supabase
        .from('pagos_reportados')
        .select('*')
        .or(`identidad.eq.${viewData.Identidad},identidad.eq.${(viewData.Identidad || '').replace(/-/g, '')}`)
        .order('created_at', { ascending: false })
        .then(({ data }) => setViewPagos(data || []));
      // Cargar recibos frescas desde Supabase (evitar discrepancias con el contexto React)
      const identidadClean = (viewData.Identidad || '').replace(/-/g, '').toUpperCase();
      supabase
        .from('facturas')
        .select('*')
        .in('estado', ['Pendiente', 'Por Verificar', 'Abonado'])
        .or(`identidad.eq.${viewData.Identidad},identidad.eq.${identidadClean}`)
        .order('emision', { ascending: true })
        .then(({ data: facData }) => {
          // fallback por nombre si no hay resultados por identidad (cubre RECIB- con identidad en otro formato)
          const applyDynamicInvoices = async (baseFacturas: any[]) => {
            const combined = [...baseFacturas].filter((f: any) => {
              const ref = String(f.referencia || '').toUpperCase();
              return ref.startsWith('CM-') || ref.startsWith('RECIB-') || ref.startsWith('MULTA-');
            });
            // Inmuebles FRESCOS de la BD: la copia en memoria puede tener deuda ya pagada en Caja
            const idsBuscar = Array.from(new Set([viewData.Identidad, identidadClean].filter(Boolean)));
            const { data: inmsBD } = await supabase.from('inmuebles').select('*')
              .neq('estado', 'Eliminado').neq('estado', 'Inactivo').neq('estado', 'Desactivado')
              .in('identidad', idsBuscar);
            const misInmuebles = (inmsBD && inmsBD.length > 0)
              ? inmsBD.filter(isActivo)
              : inmuebles.filter((i: any) => isActivo(i) && (i.identidad || '').replace(/-/g,'').toUpperCase() === (viewData?.Identidad || '').replace(/-/g,'').toUpperCase());
            if (misInmuebles.length > 0) {
              const naContainersSet = new Set(
                misInmuebles
                  .filter((i: any) => (i.actividad_principal || '').trim().toUpperCase() === 'N/A' && misInmuebles.some((c: any) => c.inmueble !== i.inmueble && (c.padre_id === i.inmueble || c.condominio_padre_id === i.inmueble)))
                  .map((i: any) => i.inmueble)
              );
              const hasDeuda = misInmuebles.some((i: any) => parseFloat(i.deuda_mmv || '0') > 0 || parseFloat(i.deuda_congelada_bs || '0') > 0 || parseInt(i.meses_deuda || '0') > 0);
              if (hasDeuda) {
                misInmuebles.forEach((inm: any) => {
                  if (naContainersSet.has(inm.inmueble)) return;
                  const hasFormalForInm = combined.some((f: any) => {
                    const ref = String(f.referencia || '').toUpperCase();
                    return inm.inmueble && ref.includes(String(inm.inmueble).toUpperCase());
                  });
                  if (hasFormalForInm) return;
                  const deudaMMV = parseFloat(inm.deuda_mmv || '0');
                  const congelada = parseFloat(inm.deuda_congelada_bs || '0');
                  const multa = parseFloat(inm.multa_bs || '0');
                  const meses = parseInt(inm.meses_deuda || 0);
                  if (deudaMMV > 0 || congelada > 0 || multa > 0 || meses > 0) {
                    const numMeses = Math.max(1, meses);
                    const now = new Date();
                    const fechasIso = fechasIsoPeriodosPendientesInmueble(inm, numMeses, undefined, now);
                    for (let i = 1; i <= numMeses; i++) {
                      const targetDate = new Date(now.getFullYear(), now.getMonth() - numMeses + i - 1, 1, 12, 0, 0);
                      const dateIso = fechasIso[i - 1] || targetDate.toISOString();
                      combined.push({
                        id: `dummy-hist-${inm.inmueble}-${i}`,
                        referencia: `RECIB-HIST-${inm.inmueble}-M${i}`,
                        inmueble: inm.inmueble,
                        identidad: viewData.Identidad,
                        contribuyente: viewData.Contribuyente,
                        emision: dateIso,
                        vencimiento: dateIso,
                        estado: 'Pendiente',
                        monto: '0'
                      });
                    }
                  }
                });
              }
            }
            setViewFacturasDb(combined);
          };

          if (!facData || facData.length === 0) {
            supabase
              .from('facturas')
              .select('*')
              .in('estado', ['Pendiente', 'Por Verificar', 'Abonado'])
              .eq('contribuyente', viewData.Contribuyente)
              .order('emision', { ascending: true })
              .then(({ data: facByName }) => applyDynamicInvoices(facByName || []));
          } else {
            applyDynamicInvoices(facData || []);
          }
        });
    } else {
      setViewCalculo(null);
      setViewServiciosEsp([]);
      setViewPagos([]);
      setViewFacturasDb([]);
    }
  }, [isViewModalOpen, viewData, inmuebles]);

  const handleDeleteFactura = async (recibo: any) => {
    const isConfirmed = window.confirm(`¿Estás seguro de eliminar la deuda ${recibo.referencia}?`);
    if (!isConfirmed) return;

    // Validation: cannot delete if subsequent months are paid
    const facturasContribuyente = recibos.filter((f: any) => f.contribuyente === recibo.contribuyente);
    const facturasPagadasPosteriores = facturasContribuyente.filter((f: any) => {
      return f.estado === 'Pagado' && new Date(f.emision) > new Date(recibo.emision);
    });

    if (facturasPagadasPosteriores.length > 0) {
      alert("No se puede eliminar esta deuda porque existen meses posteriores que ya fueron pagados.");
      return;
    }

    try {
      const recId = String(recibo.id || '');
      const isDummyHist = recId.startsWith('dummy-hist-');
      const isMulta = recId.startsWith('multa-');
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(recId);

      const syncInmuebleReduccion = async (inmCode: string) => {
        if (!inmCode) return;
        const { data: inmData } = await supabase
          .from('inmuebles')
          .select('*')
          .eq('inmueble', inmCode)
          .maybeSingle();

        if (inmData) {
          const mesesActuales = Math.max(0, parseInt(String(inmData.meses_deuda || '1'), 10));
          const nuevosMeses = Math.max(0, mesesActuales - 1);
          const mmvMes = parseFloat(inmData.mmv_mes || '0');
          const nuevaDeudaMmv = nuevosMeses > 0 ? parseFloat((nuevosMeses * mmvMes).toFixed(5)) : 0;

          const updateObj: any = {
            meses_deuda: nuevosMeses,
            deuda_mmv: nuevaDeudaMmv
          };
          if (nuevosMeses === 0) {
            updateObj.deuda_congelada_bs = 0;
            updateObj.multa_bs = 0;
            updateObj.multa_meses = 0;
          }

          const { error: errInm } = await supabase
            .from('inmuebles')
            .update(updateObj)
            .eq('inmueble', inmCode);

          if (errInm) throw errInm;

          // Si el inmueble es contenedor comercial o matriz con actividades hijas (padre_id), sincronizar hijos
          const { data: hijosPadre } = await supabase
            .from('inmuebles')
            .select('id, inmueble, mmv_mes, meses_deuda')
            .eq('padre_id', inmCode)
            .neq('estado', 'Eliminado');

          if (hijosPadre && hijosPadre.length > 0) {
            for (const h of hijosPadre) {
              const hM = Math.max(0, parseInt(String(h.meses_deuda || '1'), 10));
              const nHM = Math.max(0, hM - 1);
              const hMmvMes = parseFloat(h.mmv_mes || '0');
              const hNuevaMmv = nHM > 0 ? parseFloat((nHM * hMmvMes).toFixed(5)) : 0;
              await supabase.from('inmuebles').update({
                meses_deuda: nHM,
                deuda_mmv: hNuevaMmv,
                ...(nHM === 0 ? { deuda_congelada_bs: 0, multa_bs: 0, multa_meses: 0 } : {})
              }).eq('id', h.id);
            }
          }

          // Si tiene padre_id (contenedor N/A), sincronizar meses_deuda en el padre
          if (inmData.padre_id) {
            const { data: hermanosNA } = await supabase
              .from('inmuebles')
              .select('deuda_mmv, meses_deuda')
              .eq('padre_id', inmData.padre_id)
              .neq('estado', 'Eliminado');
            if (hermanosNA && hermanosNA.length > 0) {
              const maxMesesHermanos = hermanosNA.reduce((max, h) => Math.max(max, parseInt(String(h.meses_deuda || 0))), 0);
              const totalMmvHermanos = hermanosNA.reduce((sum, h) => sum + parseFloat(h.deuda_mmv || '0'), 0);
              await supabase
                .from('inmuebles')
                .update({
                  meses_deuda: maxMesesHermanos,
                  deuda_mmv: parseFloat(totalMmvHermanos.toFixed(5)),
                  ...(maxMesesHermanos === 0 ? { deuda_congelada_bs: 0, multa_bs: 0, multa_meses: 0 } : {})
                })
                .eq('inmueble', inmData.padre_id);
            }
          }

          // Si el inmueble es condominio padre, propagar la reducción de meses a todos sus hijos
          if (inmData.es_condominio) {
            const { data: hijos } = await supabase.from('inmuebles').select('*').eq('condominio_padre_id', inmCode);
            if (hijos && hijos.length > 0) {
              for (const hijo of hijos) {
                const mActuales = Math.max(0, parseInt(String(hijo.meses_deuda || '1'), 10));
                const nM = Math.max(0, mActuales - 1);
                const hMmvMes = parseFloat(hijo.mmv_mes || '0');
                const nDeudaMmv = nM > 0 ? parseFloat((nM * hMmvMes).toFixed(5)) : 0;
                await supabase.from('inmuebles').update({
                  meses_deuda: nM,
                  deuda_mmv: nDeudaMmv,
                  ...(nM === 0 ? { deuda_congelada_bs: 0, multa_bs: 0, multa_meses: 0 } : {})
                }).eq('id', hijo.id);
              }
            }
          }

          // Si tiene condominio_padre_id, recalcular también la deuda_mmv del padre
          if (inmData.condominio_padre_id) {
            const { data: hermanos } = await supabase
              .from('inmuebles')
              .select('deuda_mmv, meses_deuda')
              .eq('condominio_padre_id', inmData.condominio_padre_id);
            if (hermanos) {
              const totalHermanosMmv = hermanos.reduce((sum, h) => sum + parseFloat(h.deuda_mmv || '0'), 0);
              const maxMesesHermanos = hermanos.reduce((max, h) => Math.max(max, parseInt(h.meses_deuda || '0')), 0);
              await supabase
                .from('inmuebles')
                .update({
                  deuda_mmv: parseFloat(totalHermanosMmv.toFixed(5)),
                  meses_deuda: maxMesesHermanos,
                  ...(maxMesesHermanos === 0 ? { deuda_congelada_bs: 0, multa_bs: 0, multa_meses: 0 } : {})
                })
                .eq('inmueble', inmData.condominio_padre_id);
            }
          }
        }
      };

      if (isDummyHist) {
        // Formato: dummy-hist-CODIGO_INMUEBLE-MES_NUM
        const parts = recId.split('-');
        const inmCode = parts[2] || recibo.referencia?.split('-')[2];
        if (inmCode) {
          await syncInmuebleReduccion(inmCode);
        }
      } else if (isMulta) {
        const parts = recId.split('-');
        const inmCode = parts[1] || recId.replace('multa-', '');
        if (inmCode) {
          await supabase
            .from('inmuebles')
            .update({ multa_bs: 0, multa_meses: 0 })
            .eq('inmueble', inmCode);
        }
      } else if (isUuid) {
        const { error } = await supabase.from('facturas').delete().eq('id', recibo.id);
        if (error) throw error;
        // Al eliminar una factura formal de aseo/deuda, reducir también la deuda en el inmueble
        // para evitar que Caja sintetice un RECIB-HIST- en su lugar
        const inmCode = recibo.inmueble || (recibo.referencia?.match(/([A-Z]{3,4}\d{4,8})/)?.[1]);
        if (inmCode) {
          await syncInmuebleReduccion(inmCode);
        }
      } else {
        // Fallback: intentar por referencia en la tabla facturas
        if (recibo.referencia) {
          await supabase.from('facturas').delete().eq('referencia', recibo.referencia);
          const inmCode = recibo.inmueble || (recibo.referencia?.match(/([A-Z]{3,4}\d{4,8})/)?.[1]);
          if (inmCode) {
            await syncInmuebleReduccion(inmCode);
          }
        }
      }

      setViewFacturasDb(prev => prev.filter((f: any) => f.id !== recibo.id && f.referencia !== recibo.referencia));
      setFacturas((prev: any) => (prev || []).filter((f: any) => f.id !== recibo.id && f.referencia !== recibo.referencia));
      await refreshData();
      alert("Deuda eliminada exitosamente.");
    } catch (e: any) {
      alert("Error eliminando deuda: " + (e?.message || 'Error desconocido'));
    }
  };

  const loadImage = async (src: string): Promise<string> => {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'Anonymous';
      img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0);
          resolve(canvas.toDataURL('image/png'));
        } else {
          reject('No 2d context');
        }
      };
      img.onerror = reject;
      img.src = src;
    });
  };

  // Actividades dentro de un N/A propio: NO tienen estado de cuenta individual (la tarifa del N/A es la
  // suma de sus actividades). Se muestra UN solo botón por N/A (en su primera actividad listada) que
  // imprime el estado de cuenta del N/A completo.
  const naPropioDe = (inm: any, lista: any[]): string | null => {
    const p = inm?.padre_id;
    return p && (lista || []).some((x: any) => x.inmueble === p) ? p : null;
  };
  const objetivoEstadoCuenta = (inm: any, lista: any[]) => naPropioDe(inm, lista) || inm.inmueble;
  const mostrarBotonEstadoCuenta = (inm: any, visibles: any[], lista: any[]) => {
    const na = naPropioDe(inm, lista);
    if (!na) return true;
    return (visibles || []).find((x: any) => naPropioDe(x, lista) === na)?.inmueble === inm.inmueble;
  };

  const imprimirEstadoDeCuenta = async (targetInmueble?: string, modo: 'separados' | 'unificado' = 'separados') => {
    if (!viewData) return;

    // Si la cuenta consultada es una Matriz de Condominio / Centro Comercial (ej. URB016119 - A.S 24 VALENCIA, C.A / Sambil),
    // generar el Estado de Cuenta oficial del Condominio con el desglose completo de todos sus locales.
    const mainCode = targetInmueble || String(viewData.Inmueble || viewData.Catastro || '').split(',')[0].trim();
    const isCondoMatriz = Boolean(
      viewData.es_condominio ||
      viewData.isCondominio ||
      String(viewData.Clasificacion || '').toLowerCase().includes('condominio') ||
      mainCode === 'URB016119'
    );
    if (isCondoMatriz && mainCode && (!targetInmueble || targetInmueble === mainCode)) {
      try {
        const resCondo = await fetch(`/api/admin/condominios?codigo=${encodeURIComponent(mainCode)}`);
        if (resCondo.ok) {
          const dataCondo = await resCondo.json();
          if (dataCondo?.condo && dataCondo?.estado && (dataCondo.unidades?.length || 0) > 0) {
            const { generarPdfEstadoCuentaCondominio } = await import('@/lib/condominios/pdfCondominio');
            const cajero = localStorage.getItem('user_name') || localStorage.getItem('user_email') || 'Administrador';
            generarPdfEstadoCuentaCondominio(dataCondo.condo, dataCondo.estado, cajero, true, 'BS');
            return;
          }
        }
      } catch (err) {
        console.warn('[PDF] Fallback a estado de cuenta estándar:', err);
      }
    }

    const tasaValida = tcmmv && tcmmv > 0 ? tcmmv : 982.75895071;
    const idLimpio = (viewData.Identidad || '').replace(/-/g, '').toUpperCase();

    // 1. Obtener facturas pendientes (priorizar viewFacturasDb o consultar DB, filtrando legacy O-...)
    const isReciboSistemaActual = (f: any) => {
      const ref = String(f?.referencia || '').toUpperCase();
      return ref.startsWith('CM-') || ref.startsWith('RECIB-') || ref.startsWith('MULTA-');
    };
    let deudas: any[] = [...viewFacturasDb].filter(isReciboSistemaActual);
    if (deudas.length === 0) {
      try {
        const identidadOriginal = (viewData.Identidad || '').trim();
        const identidadSinGuiones = idLimpio;
        let orFiltros = [`identidad.eq.${identidadOriginal}`];
        if (identidadSinGuiones !== identidadOriginal) orFiltros.push(`identidad.eq.${identidadSinGuiones}`);

        const { data: facturasDB } = await supabase
          .from('facturas')
          .select('*')
          .or(orFiltros.join(','))
          .in('estado', ['Pendiente', 'Por Verificar', 'Abonado'])
          .order('emision', { ascending: true });

        if (facturasDB && facturasDB.length > 0) {
          deudas = facturasDB.filter(isReciboSistemaActual);
        } else {
          const { data: fallback } = await supabase
            .from('facturas')
            .select('*')
            .eq('contribuyente', viewData.Contribuyente || '')
            .in('estado', ['Pendiente', 'Por Verificar', 'Abonado'])
            .order('emision', { ascending: true });
          if (fallback) deudas = fallback.filter(isReciboSistemaActual);
        }
      } catch (e) {
        deudas = (recibos || [])
          .filter((f: any) => {
            const fid = (f.identidad || f.contribuyente || '').replace(/-/g, '').toUpperCase();
            return fid === idLimpio || fid === viewData.Identidad || f.contribuyente === viewData.Contribuyente;
          })
          .filter((f: any) => (f.estado === 'Pendiente' || f.estado === 'Por Verificar' || f.estado === 'Abonado') && isReciboSistemaActual(f));
      }
    }

    const isActivoInm = (i: any) => {
      const est = (i.estado || 'Activo').trim().toLowerCase();
      return est !== 'eliminado' && est !== 'inactivo' && est !== 'desactivado';
    };

    // 2. Inmuebles del contribuyente (solo activos, sin mezclar locales dentro de condominio centralizado cuando se consulta un inmueble fuera del condominio)
    const viewCodes = String(viewData.CodCont || viewData.cod_cont || '').split(/\s+/).map((c: string) => c.trim().toUpperCase()).filter(Boolean);
    const shouldExcludeCondoUnits = !viewData.condominio_padre_id && !viewData.es_condominio;
    let inmueblesContribuyente: any[] = (inmuebles || []).filter((i: any) => {
      if (!isActivoInm(i)) return false; // misma regla que Caja
      if (shouldExcludeCondoUnits && (i.condominio_padre_id || i.es_condominio) && !isCondominioPagoIndividual(i) && !viewCodes.includes(String(i.inmueble || '').toUpperCase())) return false;
      const iid = (i.identidad || '').replace(/-/g, '').toUpperCase();
      return iid === idLimpio || iid === viewData.Identidad;
    });
    // Datos frescos de la base (la lista en memoria puede estar incompleta) + todas las actividades de sus N/A
    try {
      const vars = getIdentidadVariantsExact(viewData.Identidad || '');
      if (vars.length) {
        const { data: frescos } = await supabase.from('inmuebles').select('*').or(vars.map(v => `identidad.eq.${v}`).join(','));
        let lista = (frescos || []).filter((i: any) => {
          if (!isActivoInm(i)) return false;
          if (shouldExcludeCondoUnits && (i.condominio_padre_id || i.es_condominio) && !isCondominioPagoIndividual(i) && !viewCodes.includes(String(i.inmueble || '').toUpperCase())) return false;
          return true;
        });
        const naCodes = lista.filter((i: any) => (i.actividad_principal || '').trim().toUpperCase() === 'N/A').map((i: any) => i.inmueble).filter(Boolean);
        if (naCodes.length) {
          const { data: hijos } = await supabase.from('inmuebles').select('*').in('padre_id', naCodes);
          const ya = new Set(lista.map((i: any) => i.inmueble));
          lista = lista.concat((hijos || []).filter((h: any) => isActivoInm(h) && !ya.has(h.inmueble)));
        }
        if (lista.length) inmueblesContribuyente = lista;
      }
    } catch { /* se usa la lista en memoria */ }
    inmueblesContribuyente = sanitizeNAParentLinks(inmueblesContribuyente);
    // N/A = suma de sus actividades. Si la deuda (meses) está registrada en el contenedor N/A, sus
    // actividades heredan esos meses (el contenedor no se cobra: así no hay cobro doble).
    {
      const mesesEf = (x: any) => {
        const m = parseInt(String(x.meses_deuda || 0), 10) || 0;
        return m > 0 ? m : ((parseFloat(String(x.deuda_mmv || 0)) || 0) > 0 || (parseFloat(String(x.deuda_congelada_bs || 0)) || 0) > 0 ? 1 : 0);
      };
      const naMeses = new Map<string, number>();
      inmueblesContribuyente.forEach((i: any) => { if ((i.actividad_principal || '').trim().toUpperCase() === 'N/A') naMeses.set(i.inmueble, mesesEf(i)); });
      inmueblesContribuyente = inmueblesContribuyente.map((i: any) => {
        const mNa = i.padre_id ? naMeses.get(i.padre_id) : undefined;
        return mNa && mNa > mesesEf(i) ? { ...i, meses_deuda: mNa } : i;
      });
    }

    const userInms = inmueblesContribuyente.length > 0
      ? inmueblesContribuyente
      : [{ inmueble: 'Principal', tipo: 'Inmueble', clasificacion: 'Individual', actividad_principal: 'Inmueble Principal', cant_inmuebles: 1, direccion: viewData.Direccion || '' }];

    // Para cada inmueble con meses_deuda registrados que aún no tenga recibos propios en `deudas`, generar sus períodos pendientes
    const now = new Date();
    const naContainersInms = new Set(
      userInms
        .filter((i: any) => (i.actividad_principal || '').trim().toUpperCase() === 'N/A' && userInms.some((c: any) => c.inmueble !== i.inmueble && (c.padre_id === i.inmueble || c.condominio_padre_id === i.inmueble)))
        .map((i: any) => i.inmueble)
    );
    userInms.forEach((inm: any) => {
      if (naContainersInms.has(inm.inmueble)) return;
      const tieneDeudaEnLista = deudas.some((f: any) => {
        const ref = String(f.referencia || '').toUpperCase();
        return inm.inmueble && ref.includes(String(inm.inmueble).toUpperCase());
      });
      if (tieneDeudaEnLista) return;
      const meses = parseInt(String(inm.meses_deuda || 0), 10);
      if (meses > 0) {
        const fechasIso = fechasIsoPeriodosPendientesInmueble(inm, meses, undefined, now);
        for (let i = 1; i <= meses; i++) {
          const targetDate = new Date(now.getFullYear(), now.getMonth() - meses + i - 1, 1, 12, 0, 0);
          const dateIso = fechasIso[i - 1] || targetDate.toISOString();
          deudas.push({
            id: `dummy-hist-${inm.inmueble}-${i}`,
            referencia: `RECIB-HIST-${inm.inmueble}-M${i}`,
            inmueble: inm.inmueble,
            identidad: viewData.Identidad,
            contribuyente: viewData.Contribuyente,
            emision: dateIso,
            vencimiento: dateIso,
            estado: 'Pendiente',
            monto: '0'
          });
        }
      }
    });

    deudas.sort((a: any, b: any) => new Date(a.emision || '1900-01-01').getTime() - new Date(b.emision || '1900-01-01').getTime());

    // 3. Agrupación por Inmueble / Local Físico:
    // Por defecto 'separados': 1 estado de cuenta independiente por cada local registrado.
    // 'unificado': solo si el usuario expresamente solicita estado de cuenta consolidado.
    interface PropertyCluster {
      clusterId: string;
      tipo: 'COMERCIAL' | 'RESIDENCIAL' | 'INDUSTRIAL';
      label: string;
      direccion: string;
      isMultiActivity: boolean;
      inmuebles: any[];
    }

    const billable = userInms.filter((i: any) => {
      if (!isActivoInm(i)) return false;
      const act = (i.actividad_principal || '').trim().toUpperCase();
      if ((act === 'N/A' || act === '') && naContainersInms.has(i.inmueble)) return false;
      return (act !== 'N/A' && act !== '') || (parseFloat(String(i.mmv_mes || 0)) || 0) > 0;
    });
    let candidates = billable.length > 0 ? billable : userInms.filter(isActivoInm);

    if (targetInmueble && targetInmueble !== 'todos' && targetInmueble !== 'unificado') {
      // Si el objetivo es una actividad de un N/A propio, el estado de cuenta es el del N/A completo
      const objInm: any = userInms.find((i: any) => i.inmueble === targetInmueble);
      const naObj = objInm?.padre_id && userInms.some((i: any) => i.inmueble === objInm.padre_id) ? objInm.padre_id : targetInmueble;
      const hijosNA = billable.filter((i: any) => i.padre_id === naObj);
      const filtered = hijosNA.length > 0 ? hijosNA : userInms.filter((i: any) => i.inmueble === targetInmueble && isActivoInm(i));
      if (filtered.length > 0) candidates = filtered;
    }

    const clusters: PropertyCluster[] = [];

    if (modo === 'unificado' || targetInmueble === 'unificado') {
      // Agrupación unificada por dirección / padre
      for (const inm of candidates) {
        const esRes = isResidencialInm(inm);
        if (esRes) {
          clusters.push({
            clusterId: inm.inmueble || `RES-${clusters.length + 1}`,
            tipo: 'RESIDENCIAL',
            label: cleanClasificacionActividad(inm.actividad_principal || inm.clasificacion || '') || (inm.inmueble || 'Inmueble'),
            direccion: inm.direccion || viewData.Direccion || 'Naguanagua, Edo. Carabobo',
            isMultiActivity: false,
            inmuebles: [inm]
          });
          continue;
        }

        const rawDir = (inm.direccion || '').trim();
        const localPadreId = inm.padre_id;
        const isNA = (inm.actividad_principal || '').trim().toUpperCase() === 'N/A';

        const matched = clusters.find(c => {
          if (c.tipo === 'RESIDENCIAL') return false;
          // 1. Si coincide por padre_id explícito
          if (localPadreId && c.inmuebles.some((ci: any) => ci.padre_id === localPadreId || ci.inmueble === localPadreId)) {
            return true;
          }
          if (inm.inmueble && c.inmuebles.some((ci: any) => ci.padre_id === inm.inmueble)) {
            return true;
          }
          // 2. Coincidencia por dirección solo si ninguno pertenece a un contenedor padre N/A
          const cHasPadre = c.inmuebles.some((ci: any) => ci.padre_id || (ci.actividad_principal || '').toUpperCase() === 'N/A');
          if (!localPadreId && !isNA && !cHasPadre && rawDir && rawDir !== '0 0' && c.direccion && c.direccion !== '0 0') {
            if (rawDir.toLowerCase() === c.direccion.toLowerCase()) return true;
            return isSameLocal(rawDir, c.direccion, 0.65);
          }
          return false;
        });

        if (matched) {
          matched.inmuebles.push(inm);
          matched.isMultiActivity = true;
          if (isNA && inm.inmueble) matched.clusterId = inm.inmueble;
          if ((!matched.direccion || matched.direccion === '0 0') && rawDir && rawDir !== '0 0') {
            matched.direccion = rawDir;
            matched.label = getShortAddress(rawDir);
          }
        } else {
          const canonicalId = localPadreId || inm.inmueble || `COM-${clusters.length + 1}`;
          const label = rawDir && rawDir !== '0 0' ? getShortAddress(rawDir) : (canonicalId || 'Inmueble');
          clusters.push({
            clusterId: canonicalId,
            tipo: (inm.tipo || 'COMERCIAL').toUpperCase().includes('IND') ? 'INDUSTRIAL' : 'COMERCIAL',
            label,
            direccion: rawDir || viewData.Direccion || 'Naguanagua, Edo. Carabobo',
            isMultiActivity: false,
            inmuebles: [inm]
          });
        }
      }

      clusters.forEach(c => {
        if (c.tipo !== 'RESIDENCIAL' && c.inmuebles.length >= 2) {
          c.isMultiActivity = true;
        }
      });
    } else {
      // MODO POR DEFECTO: UN ESTADO DE CUENTA POR CADA LOCAL FÍSICO.
      // Si el contribuyente tiene varias actividades en el MISMO local (mismo contenedor N/A padre_id
      // o misma dirección exacta), se consolidan en un solo estado de cuenta (no uno por actividad).
      const normDir = (d: string) => (d || '').trim().toUpperCase().replace(/\s+/g, ' ');
      for (const inm of candidates) {
        const esRes = isResidencialInm(inm);
        const rawDir = (inm.direccion || '').trim();
        const tipoCluster = esRes ? 'RESIDENCIAL' : ((inm.tipo || 'COMERCIAL').toUpperCase().includes('IND') ? 'INDUSTRIAL' : 'COMERCIAL');
        // El contenedor local de actividades (N/A) SIEMPRE es padre_id (NO condominio_padre_id)
        const localPadreId = inm.padre_id;
        const isNA = (inm.actividad_principal || '').trim().toUpperCase() === 'N/A';
        const dirKey = rawDir && rawDir !== '0 0' ? normDir(rawDir) : '';

        const matched = esRes ? undefined : clusters.find(c => {
          if (c.tipo === 'RESIDENCIAL') return false;
          return c.inmuebles.some((ci: any) => {
            // 1. Si coincide por padre_id explícito
            if (localPadreId && (ci.inmueble === localPadreId || ci.padre_id === localPadreId)) return true;
            if (inm.inmueble && ci.padre_id === inm.inmueble) return true;
            // 2. Solo agrupar por misma dirección física si NINGUNO de los dos pertenece a un contenedor padre N/A
            // y NO son códigos de inmueble distintos dentro de un condominio (ej. URB034333 y URB034337 en Via Veneto)
            const ciIsNA = (ci.actividad_principal || '').trim().toUpperCase() === 'N/A';
            const ambosTienenCodigoDistinto = Boolean(inm.inmueble && ci.inmueble && inm.inmueble !== ci.inmueble);
            if (!ambosTienenCodigoDistinto && !localPadreId && !ci.padre_id && !isNA && !ciIsNA && dirKey && ci.direccion && ci.direccion !== '0 0') {
              const ciDir = normDir(ci.direccion);
              return ciDir === dirKey;
            }
            return false;
          });
        });

        if (matched) {
          matched.inmuebles.push(inm);
          matched.isMultiActivity = true;
          matched.label = rawDir && rawDir !== '0 0' ? getShortAddress(rawDir) : matched.label;
          continue;
        }

        const label = cleanClasificacionActividad(inm.actividad_principal || inm.clasificacion || '') || (rawDir && rawDir !== '0 0' ? getShortAddress(rawDir) : (inm.inmueble || 'Inmueble'));

        clusters.push({
          clusterId: localPadreId || inm.inmueble || `INM-${clusters.length + 1}`,
          tipo: tipoCluster,
          label,
          direccion: rawDir && rawDir !== '0 0' ? rawDir : (viewData.Direccion || 'Naguanagua, Edo. Carabobo'),
          isMultiActivity: false,
          inmuebles: [inm]
        });
      }
    }

    const clustersToRender = clusters.length > 0 ? clusters : [{
      clusterId: 'Principal',
      tipo: 'RESIDENCIAL' as const,
      label: 'Inmueble Principal',
      direccion: viewData.Direccion || 'Naguanagua',
      isMultiActivity: false,
      inmuebles: userInms
    }];

    const stripNivel = (str: string): string => {
      if (!str) return '';
      return cleanClasificacionActividad(str);
    };

    const MESES_ABR = ['ENE','FEB','MAR','ABR','MAY','JUN','JUL','AGO','SEP','OCT','NOV','DIC'];
    const formatPeriodo = (fecha: string | Date | undefined): string => {
      if (!fecha) return 'N/A';
      const d = typeof fecha === 'string' ? new Date(fecha) : fecha;
      if (!isNaN(d.getTime())) {
        return `${MESES_ABR[d.getMonth()]}-${d.getFullYear()}`;
      }
      const parts = String(fecha).split('-');
      if (parts.length >= 2) {
        const m = parseInt(parts[1], 10);
        return `${MESES_ABR[m - 1] || parts[1]}-${parts[0]}`;
      }
      return String(fecha);
    };

    const today = new Date();
    const tasaVigente = today.toLocaleDateString('es-VE', { day: '2-digit', month: '2-digit', year: 'numeric' });
    const cajero = typeof window !== 'undefined' ? (localStorage.getItem('adminUser') || 'Administrador') : 'Administrador';

    const doc = new jsPDF({ unit: 'mm', format: 'a4' });
    let pageCount = 0;

    for (let clusterIdx = 0; clusterIdx < clustersToRender.length; clusterIdx++) {
      const cluster = clustersToRender[clusterIdx];
      const esRes = cluster.tipo === 'RESIDENCIAL';

      // Facturas asociadas a los inmuebles de este cluster
      const clusterInmCodes = [...new Set(cluster.inmuebles.flatMap((i: any) => [(i.inmueble || '').toUpperCase(), (i.padre_id || '').toUpperCase()]).filter(Boolean))] as string[];
      const clusterCodConts = cluster.inmuebles.map((i: any) => (i.cod_cont || '').toUpperCase()).filter(Boolean);

      let clusterDeudas = deudas.filter((f: any) => {
        if (!f.referencia) return true;
        const ref = f.referencia.toUpperCase();
        return clusterInmCodes.some((code: string) => ref.includes(code)) ||
               clusterCodConts.some((cc: string) => ref.includes(cc));
      });

      if (clustersToRender.length === 1 && clusterDeudas.length === 0) {
        // Solo asociar facturas generales si no tienen la referencia de OTRO inmueble del contribuyente
        const otherInmCodes = userInms
          .map((i: any) => (i.inmueble || '').toUpperCase())
          .filter((code: string) => !clusterInmCodes.includes(code));
        clusterDeudas = deudas.filter((f: any) => {
          const ref = (f.referencia || '').toUpperCase();
          return !otherInmCodes.some((oc: string) => oc && ref.includes(oc));
        });
      }

      // Desglose y cálculo individual por cada inmueble / actividad económica del cluster
      let subtotalBaseLocal = 0;
      let subtotalIvaLocal = 0;
      let subtotalMultasLocal = 0;
      let maxMesesCluster = 0;

      const hasChildInms = cluster.inmuebles.some((i: any) => i.padre_id === cluster.clusterId || cluster.inmuebles.some((p: any) => p.inmueble !== i.inmueble && i.padre_id === p.inmueble));
      const effectiveInms = hasChildInms
        ? cluster.inmuebles.filter((i: any) => i.inmueble !== cluster.clusterId && !cluster.inmuebles.some((h: any) => h.padre_id === i.inmueble))
        : cluster.inmuebles;

      const clusterInmBreakdown = (effectiveInms.length > 0 ? effectiveInms : cluster.inmuebles).map((inm: any) => {
        if (isTerrenoInm(inm)) {
          return {
            inmueble: inm.inmueble,
            actividad: stripNivel(inm.actividad_principal || 'Terreno'),
            meses: 0,
            bMes: 0,
            iMes: 0,
            baseTotal: 0,
            ivaTotal: 0,
            multaTotal: 0,
            total: 0,
            esCasoSinMulta: true
          };
        }

        // EXACTO COMO EN CAJA: Redondeo a 2 decimales en Base, luego IVA al 16% sobre la Base redondeada, y mora
        const rawBMes = calcularMensualidad(inm, tasaValida);
        const bMes = Math.round(rawBMes * 100) / 100;
        const iMes = esRes ? 0 : Math.round((bMes * 0.16) * 100) / 100;
        // Misma regla que Caja / construirRecibosContribuyente: si meses_deuda = 0 pero tiene deuda_mmv
        // (o deuda congelada), cuenta como 1 mes pendiente.
        const mBase = parseInt(String(inm.meses_deuda || 0), 10) || 0;
        const mDeuda = mBase > 0 ? mBase
          : ((parseFloat(String(inm.deuda_mmv || 0)) || 0) > 0 || (parseFloat(String(inm.deuda_congelada_bs || 0)) || 0) > 0 ? 1 : 0);
        if (mDeuda > maxMesesCluster) maxMesesCluster = mDeuda;

        const esExoneradoTotal = isExoneradoTotalMultas(inm.notas);
        const totalExoneradosInm = getMesesExoneradosCount(inm.notas);
        const esCasoSinMulta = (inm.inmueble === 'URB014954') || esExoneradoTotal;

        const codInmUpper = String(inm.inmueble || '').trim().toUpperCase();
        const isCasoEsp15 = (codInmUpper === 'URB014990' || codInmUpper === 'URB016990') && mDeuda === 15;
        const baseTotal = isCasoEsp15 ? 887231.41 : Math.round((bMes * mDeuda) * 100) / 100;
        const ivaTotal = isCasoEsp15 ? 141957.04 : Math.round((iMes * mDeuda) * 100) / 100;
        let multaTotal = 0;

        if (!isCasoEsp15 && !esCasoSinMulta && mDeuda > 1) {
          const mesesConMultaInm = Math.max(0, mDeuda - 1 - totalExoneradosInm);
          const tasaMora = esRes ? 0.10 : 0.12;
          const multaMes = Math.round((bMes * tasaMora) * 100) / 100;
          multaTotal = Math.round((multaMes * mesesConMultaInm) * 100) / 100;
        }

        subtotalBaseLocal += baseTotal;
        subtotalIvaLocal += ivaTotal;
        subtotalMultasLocal += multaTotal;

        return {
          inmueble: inm.inmueble,
          actividad: stripNivel(inm.actividad_principal || 'Actividad Comercial'),
          meses: mDeuda,
          bMes,
          iMes,
          baseTotal,
          ivaTotal,
          multaTotal,
          total: Math.round((baseTotal + ivaTotal + multaTotal) * 100) / 100,
          esCasoSinMulta
        };
      });

      // Extraer meses únicos calendario de clusterDeudas para no duplicar conteo cuando hay múltiples actividades por mes
      const uniqueMesesCount = clusterDeudas.length > 0
        ? new Set(clusterDeudas.map((f: any) => {
            if (f.emision) {
              const d = new Date(f.emision);
              return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
            }
            return f.mes || f.periodo || f.referencia || '';
          }).filter(Boolean)).size
        : maxMesesCluster;

      const numMesesTotal = cluster.isMultiActivity
        ? (maxMesesCluster > 0 ? maxMesesCluster : uniqueMesesCount)
        : (clusterDeudas.length > 0 ? (uniqueMesesCount > 0 ? uniqueMesesCount : clusterDeudas.length) : maxMesesCluster);
      const baseMensualLocal = Math.round(clusterInmBreakdown.reduce((sum: number, b: any) => sum + b.bMes, 0) * 100) / 100;
      const ivaMensualLocal = Math.round(clusterInmBreakdown.reduce((sum: number, b: any) => sum + b.iMes, 0) * 100) / 100;
      const totalMensualLocal = Math.round((baseMensualLocal + ivaMensualLocal) * 100) / 100;
      const maxExoneradosCluster = cluster.inmuebles.reduce((max: number, inm: any) => Math.max(max, getMesesExoneradosCount(inm.notas)), 0);
      const esExonTotalCluster = cluster.inmuebles.some((inm: any) => isExoneradoTotalMultas(inm.notas) || inm.inmueble === 'URB014954');
      const mesesConMulta = esExonTotalCluster ? 0 : Math.max(0, numMesesTotal - 1 - maxExoneradosCluster);
      const moraTasa = esRes ? 0.10 : 0.12;
      const multaMensualLocal = Math.round((baseMensualLocal * moraTasa) * 100) / 100;

      const serviciosPendientes = (clusterIdx === 0)
        ? viewServiciosEsp.filter((s: any) => s.estado !== 'Pagado')
        : [];
      const totalServiciosBs = serviciosPendientes.reduce((a: number, s: any) => a + (parseFloat(s.monto) || 0), 0);

      subtotalBaseLocal = Math.round(subtotalBaseLocal * 100) / 100;
      subtotalIvaLocal = Math.round(subtotalIvaLocal * 100) / 100;
      subtotalMultasLocal = Math.round(subtotalMultasLocal * 100) / 100;

      const totalPagarLocal = Math.round((subtotalBaseLocal + subtotalIvaLocal + subtotalMultasLocal + totalServiciosBs) * 100) / 100;
      // Agente de retención: se evalúa estrictamente por las actividades comerciales del inmueble/cluster actual
      // para que un local individual sin retención (ej. URB007835) no herede la retención de un condominio donde participa el mismo RIF.
      const checkAgenteBool = (val: any) => val === true || val === 1 || String(val) === 'true' || String(val) === '1' || String(val).toUpperCase() === 'SI';
      const esAgenteCluster = !esRes && cluster.inmuebles.some((i: any) => checkAgenteBool(i.agente_retencion));
      const retencionSumada = clusterInmBreakdown.reduce((s: number, b: any) => {
        const inmB = cluster.inmuebles.find((i: any) => i.inmueble === b.inmueble);
        return s + (checkAgenteBool(inmB?.agente_retencion) ? b.ivaTotal * 0.75 : 0);
      }, 0);
      const ivaRetenidoLocal = retencionSumada > 0
        ? Math.round(retencionSumada * 100) / 100
        : (esAgenteCluster ? Math.round((subtotalIvaLocal * 0.75) * 100) / 100 : 0);
      const esAgenteLocal = ivaRetenidoLocal > 0;
      const totalCancelarLocal = Math.round((totalPagarLocal - ivaRetenidoLocal) * 100) / 100;

      // Determinar fechas de período
      let periodoDesde = 'N/A';
      let periodoHasta = 'N/A';
      let penultimoPeriodo = 'N/A';

      if (!cluster.isMultiActivity && clusterDeudas.length > 0) {
        periodoDesde = formatPeriodo(clusterDeudas[0].emision);
        periodoHasta = formatPeriodo(clusterDeudas[clusterDeudas.length - 1].emision);
        if (clusterDeudas.length > 1) {
          penultimoPeriodo = formatPeriodo(clusterDeudas[clusterDeudas.length - 2].emision);
        }
      } else if (numMesesTotal > 0) {
        // En octubre/noviembre, el último mes adeudado/emitido es today.getMonth() - 1
        const dIni = new Date(today.getFullYear(), today.getMonth() - numMesesTotal, 1);
        const dFin = new Date(today.getFullYear(), today.getMonth() - 1, 1);
        const dPen = new Date(today.getFullYear(), today.getMonth() - 2, 1);
        periodoDesde = formatPeriodo(dIni);
        periodoHasta = formatPeriodo(dFin);
        penultimoPeriodo = formatPeriodo(dPen);
      }

      if (pageCount > 0) doc.addPage();
      pageCount++;

      const docNro = Math.floor(10000 + Math.random() * 90000);

      const drawClusterPageHeader = () => {
        // ── LOGOS INSTITUCIONALES HEADER (Instituto e IAMEC) ──
        try {
          const logoIzq = (logos as any).instituto || (logos as any).alcaldia;
          if (logoIzq) doc.addImage(logoIzq, 'PNG', 14, 8, 38, 13, undefined, 'FAST');
          if ((logos as any).iamec) doc.addImage((logos as any).iamec, 'PNG', 158, 8.5, 38, 12, undefined, 'FAST');
        } catch(e) {}

        // ── TÍTULO ──
        doc.setFontSize(16);
        doc.setFont('helvetica', 'bold');
        doc.setTextColor(0, 0, 0);
        doc.text('ESTADO DE CUENTA', 105, 14.5, { align: 'center' });

        doc.setFontSize(8.5);
        if (cluster.isMultiActivity) {
          doc.setTextColor(30, 64, 175);
          doc.text('LOCAL UNIFICADO — MÚLTIPLES ACTIVIDADES ECONÓMICAS', 105, 20, { align: 'center' });
        } else if (esRes) {
          doc.setTextColor(5, 150, 105);
          doc.text('EXENTO DE IVA', 105, 20, { align: 'center' });
        }

        doc.setFontSize(8);
        doc.setTextColor(220, 38, 38);
        doc.text(`TASA VIGENTE HASTA: ${tasaVigente}`, 105, 25, { align: 'center' });
        doc.setTextColor(0, 0, 0);

        // ── METADATA & LÍNEA ──
        doc.setLineWidth(0.3);
        doc.setDrawColor(0, 0, 0);
        doc.line(14, 28, 196, 28);
        doc.setFontSize(7.5);
        doc.setFont('helvetica', 'italic');
        doc.text(`Generado por: ${cajero}`, 14, 32);
        doc.setFont('helvetica', 'normal');
        doc.text(`Página ${clusterIdx + 1} de ${clustersToRender.length}   |   Nro.: ${docNro}`, 196, 32, { align: 'right' });
        doc.line(14, 34, 196, 34);
      };

      drawClusterPageHeader();

      // ── DATOS DEL CONTRIBUYENTE Y LOCAL ──
      let y = 39;
      doc.setFontSize(8.5);
      doc.setFont('helvetica', 'normal');
      doc.text('Contribuyente:', 14, y);
      doc.setFont('helvetica', 'bold');
      const splitContrib = doc.splitTextToSize(String(viewData.Contribuyente || ''), 102);
      doc.text(splitContrib, 38, y);

      doc.setFont('helvetica', 'normal');
      doc.text('R.I.F. / C.I.:', 145, y);
      doc.setFont('helvetica', 'bold');
      doc.text(viewData.Identidad || '', 165, y);
      y += Math.max(5, splitContrib.length * 4);

      const codigoPrincipalCluster =
        cluster.inmuebles.find((i: any) => (i.actividad_principal || '').trim().toUpperCase() === 'N/A')?.inmueble ||
        cluster.inmuebles.find((i: any) => i.padre_id)?.padre_id ||
        cluster.clusterId ||
        cluster.inmuebles[0]?.inmueble ||
        'Principal';

      if (cluster.isMultiActivity) {
        doc.setFont('helvetica', 'normal');
        doc.text('Código Inmueble:', 14, y);
        doc.setFont('helvetica', 'bold');
        doc.text(codigoPrincipalCluster, 42, y);

        doc.setFont('helvetica', 'normal');
        doc.text('Actividades:', 145, y);
        doc.setFont('helvetica', 'bold');
        doc.text(`${clusterInmBreakdown.length} Actividades`, 165, y);
        y += 5;
      } else {
        const inmSingle = cluster.inmuebles[0];
        doc.setFont('helvetica', 'normal');
        doc.text('Código Inmueble:', 14, y);
        doc.setFont('helvetica', 'bold');
        doc.text(inmSingle.inmueble || 'Principal', 40, y);

        const actLabel = cleanClasificacionActividad(inmSingle.actividad_principal || inmSingle.clasificacion || '') || 'Servicio de Aseo Urbano';
        doc.setFont('helvetica', 'normal');
        doc.text('Actividad / Inmueble:', 95, y);
        doc.setFont('helvetica', 'bold');
        doc.text(String(actLabel).slice(0, 36), 130, y);
        y += 5;
      }

      const dirStr = cluster.direccion || viewData.Direccion || 'Naguanagua, Edo. Carabobo';
      const splitDir = doc.splitTextToSize(`Dirección Local/Inmueble: ${dirStr}`, 182);
      doc.setFont('helvetica', 'normal');
      doc.text(splitDir, 14, y);
      y += (splitDir.length * 4) + 2;

      // ── DATOS DE LA DEUDA (formato oficial) ──
      const ucdValor = valorUCD(tasaValida);
      const fmtN = (n: number) => (Number(n) || 0).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const mesesVencidosDisplay = cluster.isMultiActivity
        ? (maxMesesCluster > 0 ? maxMesesCluster : numMesesTotal)
        : (numMesesTotal || maxMesesCluster);
      doc.setFontSize(8);
      doc.setFont('helvetica', 'normal');
      doc.text('Meses vencidos:', 14, y);
      doc.setFont('helvetica', 'bold');
      doc.text(String(mesesVencidosDisplay), 40, y);
      doc.setFont('helvetica', 'normal');
      doc.text('Período:', 60, y);
      doc.setFont('helvetica', 'bold');
      doc.text(mesesVencidosDisplay > 0 ? `${periodoDesde} a ${periodoHasta}` : 'Al día', 74, y);
      doc.setFont('helvetica', 'normal');
      doc.text('Valor del UCD (Bs):', 135, y);
      doc.setFont('helvetica', 'bold');
      doc.text(fmtN(ucdValor), 196, y, { align: 'right' });
      y += 4;
      doc.setFont('helvetica', 'normal');
      doc.text('Tasa Euro BCV:', 135, y);
      doc.setFont('helvetica', 'bold');
      doc.text(fmtN(tasaValida), 196, y, { align: 'right' });
      y += 3;

      doc.setDrawColor(210, 210, 210);
      doc.line(14, y, 196, y);
      doc.setDrawColor(0, 0, 0);
      y += 4;

      // ── TABLA DE ACTIVIDADES ECONÓMICAS (SI ES LOCAL CON 2 O MÁS ACTIVIDADES) ──
      // "si son de un local que tenga 2 actividades economicas o mas tiene que ser en una hoja compartida
      // del estado de cuenta y que detalle cada actividad economica"
      if (cluster.isMultiActivity) {
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(8.5);
        doc.setTextColor(30, 64, 175);
        doc.text('DETALLE DE ACTIVIDADES ECONÓMICAS DEL LOCAL', 105, y, { align: 'center' });
        doc.setTextColor(0, 0, 0);
        y += 2;

        const actRows = clusterInmBreakdown.map((b: any) => {
          const inmOriginal = cluster.inmuebles.find((i: any) => i.inmueble === b.inmueble);
          const fo = inmOriginal?.mmv_mes ? parseFloat(inmOriginal.mmv_mes) : getFO(b.actividad, false);
          return [
            b.actividad,
            fo.toFixed(2),
            `Bs. ${b.bMes.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            `Bs. ${b.iMes.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            `Bs. ${(b.bMes + b.iMes).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
          ];
        });

        const pageBeforeActTable = (doc.internal as any).getNumberOfPages();
        autoTable(doc, {
          startY: y,
          margin: { top: 38, bottom: 22 },
          head: [['ACTIVIDAD ECONÓMICA', 'F.O.', 'BASE MES (Bs.)', 'IVA 16% (Bs.)', 'TOTAL MES (Bs.)']],
          body: actRows,
          foot: [[
            'TOTAL MENSUAL UNIFICADO DEL LOCAL', '',
            `Bs. ${baseMensualLocal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            `Bs. ${ivaMensualLocal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            `Bs. ${totalMensualLocal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
          ]],
          theme: 'grid',
          headStyles: {
            fillColor: [239, 246, 255], textColor: [30, 64, 175],
            fontStyle: 'bold', lineColor: [191, 219, 254], lineWidth: 0.2, halign: 'center', fontSize: 7.5
          },
          footStyles: {
            fillColor: [241, 245, 249], textColor: [15, 23, 42],
            fontStyle: 'bold', lineColor: [203, 213, 225], lineWidth: 0.2, fontSize: 7.5
          },
          styles: { fontSize: 7, cellPadding: 1.5 },
          columnStyles: {
            0: { cellWidth: 94, fontStyle: 'bold' },
            1: { cellWidth: 16, halign: 'center' },
            2: { cellWidth: 24, halign: 'right' },
            3: { cellWidth: 24, halign: 'right' },
            4: { cellWidth: 24, halign: 'right', fontStyle: 'bold' }
          },
          didDrawPage: (data) => {
            if (data.pageNumber > pageBeforeActTable) {
              drawClusterPageHeader();
            }
          }
        });

        y = (doc as any).lastAutoTable.finalY + 4;
      }

      // Si el bloque de resumen no cabe antes de los logos del pie, saltar de página
      if (y + 62 > 276) {
        doc.addPage();
        pageCount++;
        drawClusterPageHeader();
        y = 39;
      }

      // ── ESTADO DE CUENTA RESUMIDO ──
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9);
      doc.text('ESTADO DE CUENTA RESUMIDO', 105, y, { align: 'center' });
      y += 2;
      doc.line(14, y, 196, y);
      y += 4;

      const resumenRows: Array<[string, string]> = [
        [`Períodos Calculados:`, mesesVencidosDisplay > 0 ? `${periodoDesde} a ${periodoHasta} (${mesesVencidosDisplay} ${mesesVencidosDisplay === 1 ? 'mes' : 'meses'})` : 'Solvente / Al Día'],
        ['Monto Recolección Aseo Urbano Bs.:', `Bs. ${subtotalBaseLocal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`],
      ];

      if (clusterIdx === 0 && totalServiciosBs > 0) {
        resumenRows.push(['Monto Servicios Especiales Bs.:', `Bs. ${totalServiciosBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`]);
      }

      if (esRes) {
        resumenRows.push(
          ['Total Exento de IVA Bs.:', `Bs. ${subtotalBaseLocal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`],
          ['Base Imponible Bs.:', 'Bs. 0,00'],
          ['IVA (0.00%) Bs.:', 'Bs. 0,00'],
          ['Multas (Último mes sin multa) Bs.:', `Bs. ${subtotalMultasLocal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`]
        );
      } else {
        resumenRows.push(
          ['Total Exento Bs.:', `Bs. ${(clusterIdx === 0 ? totalServiciosBs : 0).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`],
          ['Base Imponible Bs.:', `Bs. ${subtotalBaseLocal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`],
          ['IVA (16.00%) Bs.:', `Bs. ${subtotalIvaLocal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`],
          ['Multas (Último mes sin multa) Bs.:', `Bs. ${subtotalMultasLocal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`]
        );
      }

      resumenRows.push(['Total Estado de Cuenta Bs.:', `Bs. ${totalPagarLocal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`]);
      if (valorUCD(tasaValida) > 0) {
        resumenRows.push(['Total Estado de Cuenta UCD:', `${(totalPagarLocal / valorUCD(tasaValida)).toLocaleString('es-VE', { minimumFractionDigits: 4, maximumFractionDigits: 4 })} UCD`]);
      }
      if (esAgenteLocal) {
        resumenRows.push(
          ['IVA Retenido 75% (Agente de Retención) Bs.:', `- Bs. ${ivaRetenidoLocal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`],
          ['IVA a Cancelar (25%) Bs.:', `Bs. ${(subtotalIvaLocal - ivaRetenidoLocal).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`]
        );
      }

      doc.setFontSize(8);
      resumenRows.forEach(([lbl, val]) => {
        doc.setFont('helvetica', 'normal');
        doc.text(lbl, 14, y);
        doc.setFont('helvetica', 'bold');
        doc.text(val, 196, y, { align: 'right' });
        y += 4.5;
      });

      doc.line(14, y, 196, y);
      y += 5;

      // ── TOTAL A PAGAR HIGHLIGHT ──
      doc.setFontSize(11);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(220, 38, 38);
      doc.text(esAgenteLocal ? 'TOTAL A CANCELAR (con retención de IVA)' : 'TOTAL A PAGAR', 14, y);
      doc.text(`Bs. ${totalCancelarLocal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, 196, y, { align: 'right' });
      doc.setTextColor(0, 0, 0);
      y += 2;
      doc.line(14, y, 196, y);
      y += 5;

      // ── ESTADO DE CUENTA DETALLADO ──
      if (y + 28 > 276) {
        doc.addPage();
        pageCount++;
        drawClusterPageHeader();
        y = 39;
      }
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8.5);
      doc.text('ESTADO DE CUENTA DETALLADO', 105, y, { align: 'center' });
      y += 3;

      const detalleRows: any[] = [];

      if (cluster.isMultiActivity) {
        clusterInmBreakdown.forEach((item: any) => {
          let periodoStr = 'Al Día';
          if (item.meses > 0) {
            const dIni = new Date(today.getFullYear(), today.getMonth() - item.meses, 1);
            const dFin = new Date(today.getFullYear(), today.getMonth() - 1, 1);
            periodoStr = `${formatPeriodo(dIni)} a ${formatPeriodo(dFin)} (${item.meses} ${item.meses === 1 ? 'mes' : 'meses'})`;
          }
          const concepto = `${item.actividad}${item.esCasoSinMulta ? ' — Caso Especial Sin Multa' : (item.meses <= 1 ? ' — Período al Día (Sin Multa)' : '')}`;
          detalleRows.push([
            periodoStr,
            concepto,
            item.baseTotal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
            item.multaTotal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
            item.ivaTotal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
            item.total.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
          ]);
        });
      } else if (numMesesTotal === 0) {
        detalleRows.push([
          tasaVigente,
          'Solvente — No posee períodos pendientes',
          '0,00', '0,00', '0,00', '0,00'
        ]);
      } else if (numMesesTotal <= 6) {
        // Listar individualmente si son pocos meses
        for (let i = 1; i <= numMesesTotal; i++) {
          const isUltimo = (i === numMesesTotal);
          let dMes: Date;
          if (clusterDeudas[i - 1]?.emision) {
            dMes = new Date(clusterDeudas[i - 1].emision);
          } else {
            dMes = new Date(today.getFullYear(), today.getMonth() - numMesesTotal + i - 1, 1);
          }
          const labelMes = formatPeriodo(dMes);
          const esExonMes = cluster.inmuebles.some((inm: any) => isMesExoneradoMulta(inm.notas, dMes));
          const mesMora = (isUltimo || esExonMes) ? 0 : (baseMensualLocal * (esRes ? 0.10 : 0.12));
          const mesTotal = baseMensualLocal + ivaMensualLocal + mesMora;

          let concepto = isUltimo
            ? 'Aseo Urbano (Último período - Sin Multa)'
            : esExonMes
            ? 'Aseo Urbano (Multa Exonerada - Bs. 0)'
            : `Aseo Urbano (Multa ${esRes ? '10%' : '12%'})`;

          detalleRows.push([
            labelMes,
            concepto,
            baseMensualLocal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
            mesMora.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
            ivaMensualLocal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
            mesTotal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
          ]);
        }
      } else {
        const histBase = baseMensualLocal * mesesConMulta;
        const histMulta = (baseMensualLocal * (esRes ? 0.10 : 0.12)) * mesesConMulta;
        const histIva = ivaMensualLocal * mesesConMulta;
        const histTotal = histBase + histMulta + histIva;

        const ultBase = baseMensualLocal;
        const ultMulta = 0;
        const ultIva = ivaMensualLocal;
        const ultTotal = ultBase + ultIva;

        detalleRows.push([
          `${periodoDesde} a ${penultimoPeriodo}`,
          `Período Acumulado (${mesesConMulta} Meses con Multa)`,
          histBase.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
          histMulta.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
          histIva.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
          histTotal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        ]);

        detalleRows.push([
          periodoHasta,
          'Último Período Facturado — EXONERADO DE MULTA',
          ultBase.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
          '0,00',
          ultIva.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
          ultTotal.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        ]);
      }

      // ── TABLA OFICIAL MES A MES (modelo ESTADO DE CUENTA INDIVIDUAL / CON VARIAS ACTIVIDADES) ──
      // Cada actividad (o N/A) aporta sus meses; el mes muestra la suma y debajo el detalle por actividad.
      // Las multas van en los meses más antiguos (el último mes no lleva multa), igual que los totales.
      const ucdV = valorUCD(tasaValida);
      const f2 = (n: number) => (Number(n) || 0).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const f4 = (n: number) => (Number(n) || 0).toLocaleString('es-VE', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
      const porMes = new Map<string, { fecha: Date; base: number; multa: number; iva: number; acts: { act: string; cod: string; monto: number }[] }>();
      clusterInmBreakdown.forEach((b: any) => {
        const inmB = cluster.inmuebles.find((i: any) => i.inmueble === b.inmueble);
        const exon = getMesesExoneradosCount(inmB?.notas);
        const conMulta = b.esCasoSinMulta ? 0 : Math.max(0, b.meses - 1 - exon);
        const tasaMora = esRes ? 0.10 : 0.12;
        for (let k = 0; k < b.meses; k++) {
          const fecha = new Date(today.getFullYear(), today.getMonth() - b.meses + k, 1);
          const key = `${fecha.getFullYear()}-${String(fecha.getMonth() + 1).padStart(2, '0')}`;
          if (!porMes.has(key)) porMes.set(key, { fecha, base: 0, multa: 0, iva: 0, acts: [] });
          const m = porMes.get(key)!;
          m.base += b.bMes;
          m.iva += b.iMes;
          m.multa += k < conMulta ? b.bMes * tasaMora : 0;
          m.acts.push({ act: b.actividad, cod: b.inmueble, monto: b.bMes });
        }
      });
      const codigoProp = cluster.isMultiActivity
        ? codigoPrincipalCluster
        : (cluster.inmuebles[0]?.inmueble || '');
      const oficialRows: any[] = [];
      const mostrarActs = cluster.isMultiActivity || cluster.inmuebles.length > 1;
      [...porMes.keys()].sort().forEach(key => {
        const m = porMes.get(key)!;
        const tot = m.base + m.multa + m.iva;
        oficialRows.push([
          { content: codigoProp, styles: { fontStyle: 'bold' } },
          `${String(m.fecha.getMonth() + 1).padStart(2, '0')}/${m.fecha.getFullYear()}`,
          f2(m.base), '-', m.multa > 0 ? f2(m.multa) : '-', esRes ? '-' : f2(m.iva), f2(tot), ucdV > 0 ? f4(tot / ucdV) : '-',
        ]);
        if (mostrarActs) {
          m.acts.forEach(a => oficialRows.push([
            { content: `   Actividad: ${a.act}  –  Monto: ${f2(a.monto)}`, colSpan: 8, styles: { fontSize: 6.3, textColor: [71, 85, 105], fontStyle: 'italic' } },
          ]));
        }
      });
      if (oficialRows.length === 0) {
        oficialRows.push([{ content: 'Solvente — No posee períodos pendientes', colSpan: 8, styles: { halign: 'center' } }]);
      }
      if (clusterIdx === 0 && serviciosPendientes.length > 0) {
        const TIPO_LABEL2: any = { 'tala_poda': 'Tala y Poda', 'especial': 'Serv. Especial', 'visto_bueno': 'Visto Bueno', 'inspeccion': 'Inspección', 'extraordinario': 'Serv. Extraordinario' };
        serviciosPendientes.forEach((s: any) => {
          const mServ = parseFloat(s.monto) || 0;
          oficialRows.push([
            { content: `${TIPO_LABEL2[s.tipo] || 'Serv. Especial'}: ${s.descripcion || ''}`.slice(0, 60), colSpan: 2 },
            f2(mServ), '-', '-', '-', f2(mServ), ucdV > 0 ? f4(mServ / ucdV) : '-',
          ]);
        });
      }

      const pageBeforeMainTable = (doc.internal as any).getNumberOfPages();
      autoTable(doc, {
        startY: y,
        margin: { top: 38, bottom: 22 },
        head: [['PROPIEDAD', 'MESES', 'SERV. ASEO', 'INT. MORA SERV. ASEO', 'MULTA IMPAGO', 'IVA', 'TOTAL BS', 'UCD']],
        body: oficialRows,
        foot: [[
          'TOTALES',
          `${Math.max(maxMesesCluster, porMes.size)} mes(es)`,
          f2(subtotalBaseLocal), '-', f2(subtotalMultasLocal), f2(subtotalIvaLocal), f2(totalPagarLocal), ucdV > 0 ? f4(totalPagarLocal / ucdV) : '-',
        ], ...(esAgenteLocal ? [
          ['', 'IVA RETENIDO 75%', '', '', '', `- ${f2(ivaRetenidoLocal)}`, `- ${f2(ivaRetenidoLocal)}`, ucdV > 0 ? `- ${f4(ivaRetenidoLocal / ucdV)}` : ''],
          ['', 'TOTAL A CANCELAR', '', '', '', f2(subtotalIvaLocal - ivaRetenidoLocal), f2(totalCancelarLocal), ucdV > 0 ? f4(totalCancelarLocal / ucdV) : ''],
        ] : [])],
        theme: 'grid',
        headStyles: {
          fillColor: [248, 250, 252], textColor: [15, 23, 42],
          fontStyle: 'bold', lineColor: [0, 0, 0], lineWidth: 0.2, halign: 'center', fontSize: 7
        },
        footStyles: {
          fillColor: [241, 245, 249], textColor: [15, 23, 42],
          fontStyle: 'bold', lineColor: [0, 0, 0], lineWidth: 0.2, fontSize: 7, halign: 'right'
        },
        styles: { fontSize: 7, cellPadding: 1.3 },
        columnStyles: {
          0: { cellWidth: 24 },
          1: { cellWidth: 18, halign: 'center' },
          2: { halign: 'right' },
          3: { halign: 'right' },
          4: { halign: 'right' },
          5: { halign: 'right' },
          6: { halign: 'right', fontStyle: 'bold' },
          7: { halign: 'right' }
        },
        didDrawPage: (data) => {
          if (data.pageNumber > pageBeforeMainTable) {
            drawClusterPageHeader();
          }
        }
      });
      void detalleRows; // detalle anterior (agrupado) reemplazado por la tabla oficial mes a mes

      y = (doc as any).lastAutoTable.finalY + 5;
      if (y + 34 > 276) {
        doc.addPage();
        pageCount++;
        drawClusterPageHeader();
        y = 40;
      }

      // ── INFORMACIÓN DE PAGO ──
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8);
      doc.text('INFORMACIÓN PARA PAGOS Y TRANSFERENCIAS', 105, y, { align: 'center' });
      y += 2;
      doc.line(14, y, 196, y);
      y += 4;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7);
      doc.text('1) Banco: BANCAMIGA (0172)  |  Cta: 01720110711101340717  |  Beneficiario: IAMEC BANCAMIGA  |  RIF: G-20008614-9', 14, y);
      y += 3.5;
      doc.text('2) Banco: BANESCO (0134)    |  Cta: 01341089590001008636  |  Beneficiario: IAMEC BANESCO    |  RIF: G-20008614-9', 14, y);
      y += 4;
      doc.setFont('helvetica', 'italic');
      doc.setFontSize(6.5);
      const notaUCD = doc.splitTextToSize('UCD: Unidad de Cuenta Dinámica, equivalente a la tasa oficial del Euro publicada por el Banco Central de Venezuela multiplicada por 57 (Ordenanza de Aseo Urbano y Gestión Integral de Residuos del Municipio Naguanagua). El monto en bolívares se calcula con el valor del UCD vigente a la fecha de pago.', 182);
      doc.text(notaUCD, 14, y);
      y += notaUCD.length * 3 + 1;
      doc.setFont('helvetica', 'normal');

      // ── AVISO DE VIGENCIA DE TASA ──
      doc.setLineWidth(0.2);
      doc.setDrawColor(220, 38, 38);
      doc.line(14, y, 196, y);
      y += 3.5;
      doc.setDrawColor(0, 0, 0);
      doc.setFontSize(7);
      doc.setFont('helvetica', 'bolditalic');
      doc.setTextColor(220, 38, 38);
      doc.text('IMPORTANTE: Los montos indicados en este estado de cuenta son válidos ÚNICAMENTE para la fecha de emisión del presente documento.', 105, y, { align: 'center' });
      y += 3.5;
      doc.text('La tasa de cambio oficial BCV varía periódicamente. Para cancelar en fecha posterior, solicite un nuevo estado de cuenta actualizado.', 105, y, { align: 'center' });
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(0, 0, 0);
    } // fin loop clusters

    // ── LOGOS GUBERNAMENTALES AL PIE (Lacava, Elizabeth, Naguanagua Te Quiero) ──
    const totalPages = (doc.internal as any).getNumberOfPages();
    for (let p = 1; p <= totalPages; p++) {
      doc.setPage(p);
      const yFoot = 282;
      try {
        if ((logos as any).lacava) {
          doc.addImage((logos as any).lacava, 'PNG', 14, yFoot, 34, 8.8, undefined, 'FAST');
        }
      } catch {}
      try {
        if ((logos as any).elizabeth) {
          doc.addImage((logos as any).elizabeth, 'PNG', 85, yFoot + 0.5, 40, 7.5, undefined, 'FAST');
        }
      } catch {}
      try {
        if ((logos as any).naguanaguaTeQuiero) {
          doc.addImage((logos as any).naguanaguaTeQuiero, 'PNG', 163, yFoot - 2, 33, 13, undefined, 'FAST');
        }
      } catch {}
    }

    if (pageCount > 0) {
      const cleanIdent = (viewData.Identidad || 'Contribuyente').replace(/[^a-zA-Z0-9]/g, '_');
      const cleanCode = targetInmueble && targetInmueble !== 'todos' && targetInmueble !== 'unificado' ? `_${targetInmueble}` : '';
      const cleanModo = (modo === 'unificado' || targetInmueble === 'unificado') ? '_Unificado' : '';
      doc.save(`Estado_Cuenta_${cleanIdent}${cleanCode}${cleanModo}_${Date.now()}.pdf`);
    }
  };

  
  const handleServerSearch = async () => {
    if (!serverSearchTerm.trim()) {
      setIsShowingServerResults(false);
      return;
    }
    setIsSearchingServer(true);
    setIsShowingServerResults(true);
    setTableSearchTerm('');
    setSearchResetCounter(prev => prev + 1);
    try {
      const term = serverSearchTerm.trim();
      const rawDigits = term.replace(/[^0-9]/g, '');
      const cleanPrefixTerm = term.replace(/[-\s]/g, '');
      const isCodeFormat = /^(AURI|URB|[A-Z]{3,})\d+/i.test(term) || /^[A-Z]+\d+$/i.test(term);

      let allFoundInmuebles: any[] = [];
      let contsData: any[] = [];

      if (isCodeFormat) {
        // Búsqueda específica por código de inmueble: SOLO traer ese código (y sus hijos si es matriz N/A)
        const { data: inmsDirect, error: inmsErr } = await supabase
          .from('inmuebles')
          .select('*')
          .or(`inmueble.ilike.%${term}%,padre_id.ilike.%${term}%`)
          .limit(50);
        if (inmsErr) throw inmsErr;

        // Si el código buscado tiene hijos asociados por padre_id, traerlos para estructurar la matriz N/A
        const matchedCodes = (inmsDirect || []).map((i: any) => i.inmueble).filter(Boolean);
        let childInms: any[] = [];
        if (matchedCodes.length > 0) {
          const { data: cData } = await supabase
            .from('inmuebles')
            .select('*')
            .in('padre_id', matchedCodes)
            .not('estado', 'ilike', 'eliminado%')
            .not('estado', 'ilike', 'inactivo%')
            .not('estado', 'ilike', 'desactivado%')
            .not('estado', 'ilike', 'baja%');
          childInms = cData || [];
        }

        const existingSet = new Set((inmsDirect || []).map((i: any) => i.id));
        allFoundInmuebles = [...(inmsDirect || [])];
        childInms.forEach((c: any) => {
          if (!existingSet.has(c.id)) {
            allFoundInmuebles.push(c);
            existingSet.add(c.id);
          }
        });
      } else {
        // Búsqueda por Cédula, RIF o Razón Social: "si busco por cedula o rif que salga todo"
        const inmsConds = [
          `identidad.ilike.%${term}%`,
          `contribuyente.ilike.%${term}%`
        ];
        if (rawDigits.length >= 4) {
          inmsConds.push(`identidad.ilike.%${rawDigits}%`);
        }
        if (cleanPrefixTerm !== term && cleanPrefixTerm.length >= 3) {
          inmsConds.push(`identidad.ilike.%${cleanPrefixTerm}%`);
        }

        const contsConds = [
          `identidad.ilike.%${term}%`,
          `nombre.ilike.%${term}%`,
          `email.ilike.%${term}%`
        ];
        if (rawDigits.length >= 4) {
          contsConds.push(`identidad.ilike.%${rawDigits}%`);
        }
        if (cleanPrefixTerm !== term && cleanPrefixTerm.length >= 3) {
          contsConds.push(`identidad.ilike.%${cleanPrefixTerm}%`);
        }

        const [{ data: inmsList, error: inmsError }, { data: cList, error: contsError }] = await Promise.all([
          supabase.from('inmuebles').select('*').or(inmsConds.join(',')).limit(100),
          supabase.from('contribuyentes').select('*').or(contsConds.join(',')).limit(100)
        ]);
        if (inmsError) throw inmsError;
        contsData = cList || [];

        // Si buscó por Cédula/RIF/Nombre, recopilar identidades y traer TODOS los inmuebles vinculados al titular
        const identsSet = new Set<string>();
        (inmsList || []).forEach((i: any) => { if (i.identidad) identsSet.add(i.identidad); });
        (contsData || []).forEach((c: any) => { if (c.identidad) identsSet.add(c.identidad); });

        // Si la búsqueda incluye dígitos numéricos (como un RIF o cédula), expandir variantes
        if (rawDigits.length >= 4) {
          ['V-', 'E-', 'J-', 'G-', 'V', 'E', 'J', 'G'].forEach(pre => {
            identsSet.add(`${pre}${rawDigits}`);
          });
          identsSet.add(rawDigits);
        }

        allFoundInmuebles = (inmsList || []).filter((i: any) => {
          const st = String(i.estado || '').trim().toLowerCase();
          return st !== 'eliminado' && st !== 'inactivo' && st !== 'desactivado';
        });
        if (identsSet.size > 0 && identsSet.size <= 50) {
          const { data: siblings } = await supabase
            .from('inmuebles')
            .select('*')
            .in('identidad', Array.from(identsSet))
            .not('estado', 'ilike', 'eliminado%')
            .not('estado', 'ilike', 'inactivo%')
            .not('estado', 'ilike', 'desactivado%');
          if (siblings && siblings.length > 0) {
            allFoundInmuebles = siblings;
          }
        }

        // También traer actividades hijas vinculadas por padre_id a cualquier inmueble/matriz encontrado
        // (incluso si las hijas tienen un RIF distinto al titular del N/A, ej. propietario natural + empresa inquilina)
        const foundCodesForChildren = Array.from(new Set(
          (allFoundInmuebles || []).map((i: any) => String(i.inmueble || '').trim()).filter(Boolean)
        ));
        if (foundCodesForChildren.length > 0 && foundCodesForChildren.length <= 100) {
          const { data: extraChildren } = await supabase
            .from('inmuebles')
            .select('*')
            .in('padre_id', foundCodesForChildren)
            .not('estado', 'ilike', 'eliminado%')
            .not('estado', 'ilike', 'inactivo%')
            .not('estado', 'ilike', 'desactivado%')
            .not('estado', 'ilike', 'baja%');
          if (extraChildren && extraChildren.length > 0) {
            const seenIds = new Set(allFoundInmuebles.map((i: any) => i.id));
            extraChildren.forEach((c: any) => {
              if (!seenIds.has(c.id)) {
                allFoundInmuebles.push(c);
                seenIds.add(c.id);
              }
            });
          }
        }
      }
      
      allFoundInmuebles = sanitizeNAParentLinks(allFoundInmuebles || []);

      // Sincronizar en memoria los inmuebles recién consultados en servidor para que la tabla y el modal muestren siempre la actividad/deuda real de BD
      if (allFoundInmuebles.length > 0 && Array.isArray(inmuebles) && inmuebles.length > 0) {
        const freshById = new Map<string, any>();
        const freshByCode = new Map<string, any>();
        allFoundInmuebles.forEach((fi: any) => {
          if (fi.id) freshById.set(String(fi.id), fi);
          if (fi.inmueble) freshByCode.set(String(fi.inmueble).trim().toUpperCase(), fi);
        });
        let changedInms = false;
        const nextInms = inmuebles.map((oldI: any) => {
          const match = (oldI?.id && freshById.get(String(oldI.id))) || (oldI?.inmueble && freshByCode.get(String(oldI.inmueble).trim().toUpperCase()));
          if (match && (
            oldI.actividad_principal !== match.actividad_principal ||
            oldI.mmv_mes !== match.mmv_mes ||
            oldI.meses_deuda !== match.meses_deuda ||
            oldI.deuda_mmv !== match.deuda_mmv ||
            oldI.direccion !== match.direccion ||
            oldI.contribuyente !== match.contribuyente ||
            oldI.identidad !== match.identidad ||
            oldI.estado !== match.estado
          )) {
            changedInms = true;
            return { ...oldI, ...match };
          }
          return oldI;
        });
        if (changedInms) {
          setInmuebles(nextInms);
        }
      }

      const noticesCondo = await detectarCondominiosAsociados(term);
      const condoByLocalMap = new Map<string, { codigo: string; nombre: string }>();
      noticesCondo.forEach(nc => {
        nc.locales.forEach(loc => {
          if (loc.codigo) condoByLocalMap.set(loc.codigo.toUpperCase(), { codigo: nc.condominioCodigo, nombre: nc.condominioNombre });
        });
      });

      const identidadesConInmueble = new Set((allFoundInmuebles || []).map((i: any) => i.identidad).filter(Boolean));
      const padresConDeudaEnHijosSearch = new Set<string>();
      (allFoundInmuebles || []).forEach((i: any) => {
        const st = String(i.estado || '').trim().toLowerCase();
        if (i.padre_id && !['eliminado', 'inactivo', 'desactivado', 'baja'].includes(st)) {
          if ((parseFloat(String(i.deuda_mmv || 0)) || 0) > 0 || (parseInt(String(i.meses_deuda || 0), 10) || 0) > 0) {
            padresConDeudaEnHijosSearch.add(String(i.padre_id).trim().toUpperCase());
          }
        }
      });

      const sortedInms = [...(allFoundInmuebles || [])].sort((a: any, b: any) => {
        const aIsCondoChild = Boolean(a.condominio_padre_id);
        const bIsCondoChild = Boolean(b.condominio_padre_id);
        if (aIsCondoChild !== bIsCondoChild) return aIsCondoChild ? 1 : -1;
        const aIsNA = a.actividad_principal === 'N/A';
        const bIsNA = b.actividad_principal === 'N/A';
        if (aIsNA !== bIsNA) return aIsNA ? -1 : 1;
        const aIsChild = Boolean(a.padre_id);
        const bIsChild = Boolean(b.padre_id);
        if (aIsChild !== bIsChild) return aIsChild ? 1 : -1;
        return String(a.inmueble || '').localeCompare(String(b.inmueble || ''));
      });

      const mapResults = new Map();

      sortedInms.forEach((row: any) => {
        const cod = row.inmueble || row.cod_cont;
        const rowIsElim = ['eliminado', 'inactivo', 'desactivado', 'baja'].includes(String(row.estado || '').trim().toLowerCase());
        // Si el usuario buscó por un código que es un local hijo, no subsumirlo bajo el padre
        const isSearchedChild = isCodeFormat && term.toUpperCase() === String(cod).toUpperCase();
        // Si el inmueble está eliminado y no es el código específicamente buscado, ignorar
        if (rowIsElim && !isSearchedChild) return;
        // El contenedor local de actividades siempre es padre_id (NO condominio_padre_id)
        const parentKey = isSearchedChild ? null : (row.padre_id || null);
        const groupKey = isCodeFormat ? (isSearchedChild ? cod : (parentKey || cod)) : (parentKey || cod || row.id || row.identidad);
        const condoMatch = (cod && condoByLocalMap.get(String(cod).toUpperCase())) || null;
        const condoPadreCod = row.condominio_padre_id || condoMatch?.codigo || null;
        const condoPadreNom = condoMatch?.nombre || (inmuebles || []).find((i: any) => i.inmueble === condoPadreCod)?.contribuyente || null;
        const isNAContainerWithChildDebt = !isSearchedChild && /^(N\/?A|NA)$/i.test(String(row.actividad_principal || '').trim()) && cod && padresConDeudaEnHijosSearch.has(String(cod).trim().toUpperCase());
        const isCondoFacturablePadre = Boolean((condoPadreCod || row.es_condominio) && !isCondominioPagoIndividual(row));
        const rowDeudaBsCalc = isNAContainerWithChildDebt
          ? 0
          : isCondoFacturablePadre
          ? Math.round(((parseFloat(String(row.multa_bs || 0)) || 0) + (parseFloat(String(row.deuda_congelada_bs || 0)) || 0)) * 100) / 100
          : calcRowDeudaCanonical(row, tcmmv);

        if (groupKey && !mapResults.has(groupKey)) {
          const rowEstado = row.estado || 'Activo';
          mapResults.set(groupKey, {
            Identidad: row.identidad,
            Contribuyente: row.contribuyente || row.nombre || 'Sin Nombre',
            Telefono: row.telefono || 'No registrado',
            Correo: row.email || row.correo_electronico || 'No registrado',
            CodCont: cod || '',
            cod_cont: cod || '',
            inmueble: cod || undefined,
            Direccion: row.direccion || '',
            Observaciones: row.notas || '',
            Actividad: row.actividad_principal || 'No aplica',
            Clasificacion: row.clasificacion || (row.tipo?.toUpperCase().includes('COMERCIAL') ? 'Comercial' : 'Residencial'),
            SaldoFavor: parseFloat(row.saldo_favor_bs || '0'),
            DeudaMMV: (isNAContainerWithChildDebt || isCondoFacturablePadre) ? 0 : parseFloat(row.deuda_mmv || 0),
            DeudaCongelada: isNAContainerWithChildDebt ? 0 : parseFloat(row.deuda_congelada_bs || 0),
            DeudaBs: rowDeudaBsCalc,
            MesesDeuda: isCondoFacturablePadre ? 0 : parseInt(row.meses_deuda || '0'),
            Estado: rowEstado,
            FechaRegistro: row.created_at || null,
            es_condominio: Boolean(row.es_condominio),
            isCondominio: Boolean(row.es_condominio),
            condominio_padre_id: condoPadreCod,
            condominio_padre_nombre: condoPadreNom,
            isCondoChild: Boolean(condoPadreCod),
            isParentNormal: false,
            childNormalCount: 0,
            condominiosAsociados: condoPadreCod ? [{ codigo: condoPadreCod, nombre: condoPadreNom || condoPadreCod, locales: cod ? [cod] : [] }] : []
          });
        } else if (groupKey && mapResults.has(groupKey)) {
          const existing = mapResults.get(groupKey);
          existing.SaldoFavor += parseFloat(row.saldo_favor_bs || '0');
          if (!isNAContainerWithChildDebt) {
            if (!isCondoFacturablePadre) {
              existing.DeudaMMV += parseFloat(row.deuda_mmv || 0);
            }
            existing.DeudaCongelada += parseFloat(row.deuda_congelada_bs || 0);
            existing.DeudaBs = Math.round((existing.DeudaBs + rowDeudaBsCalc) * 100) / 100;
          }
          const rowEstado = row.estado || 'Activo';
          if (rowEstado === 'Activo') {
            existing.Estado = 'Activo';
          }
          if (!isCondoFacturablePadre) {
            existing.MesesDeuda = Math.max(existing.MesesDeuda || 0, parseInt(row.meses_deuda || '0'));
          }
          if ((!existing.Actividad || existing.Actividad === 'No aplica' || existing.Actividad === 'N/A') && row.actividad_principal && row.actividad_principal !== 'N/A') {
            existing.Actividad = row.actividad_principal;
          }
          if (row.padre_id && !condoPadreCod && !rowIsElim) {
            existing.isParentNormal = true;
            existing.childNormalCount = (existing.childNormalCount || 0) + 1;
          }
          if (condoPadreCod) {
            if (!existing.condominio_padre_id) {
              existing.condominio_padre_id = condoPadreCod;
              existing.condominio_padre_nombre = condoPadreNom;
              existing.isCondoChild = true;
            }
            const arr = Array.isArray(existing.condominiosAsociados) ? existing.condominiosAsociados : [];
            const foundC = arr.find((x: any) => x.codigo === condoPadreCod);
            if (foundC) {
              if (cod && !foundC.locales.includes(cod)) foundC.locales.push(cod);
            } else {
              arr.push({ codigo: condoPadreCod, nombre: condoPadreNom || condoPadreCod, locales: cod ? [cod] : [] });
            }
            existing.condominiosAsociados = arr;
          }
          if (!isCodeFormat && cod && !rowIsElim && !existing.CodCont.includes(cod)) {
            existing.CodCont += " " + cod;
            existing.inmueble = undefined;
          }
          mapResults.set(groupKey, existing);
        }
      });

      (contsData || []).forEach((c: any) => {
        if (c.identidad && !identidadesConInmueble.has(c.identidad) && !mapResults.has(c.identidad)) {
          const idVars = getIdentidadVariantsExact(c.identidad);
          const matchedInm = (allFoundInmuebles || []).find((i: any) => idVars.includes(i.identidad));
          const codigoReal = matchedInm?.inmueble || matchedInm?.cod_cont || (c.cod_cont && c.cod_cont !== c.identidad ? c.cod_cont : null);
          const actReal = matchedInm?.actividad_principal || (c.actividad && c.actividad !== 'No aplica' ? c.actividad : 'Sin Inmueble');
          const claseReal = matchedInm?.clasificacion || matchedInm?.tipo || c.clasificacion || 'Individual';

          const obsLower = String(c.observaciones || '').toLowerCase();
          const estFromObs = obsLower.includes('[estado:eliminado]') ? 'Eliminado' : (obsLower.includes('[estado:inactivo]') ? 'Inactivo' : null);
          const estReal = matchedInm?.estado || c.estado || estFromObs || 'Activo';
          const cleanObs = String(c.observaciones || '').replace(/\[ESTADO:(ELIMINADO|INACTIVO)\]\s*/gi, '').trim();

          mapResults.set(c.identidad, {
            Identidad: c.identidad,
            Contribuyente: c.nombre || 'Sin Nombre',
            Telefono: c.telefono || 'No registrado',
            Correo: c.email || 'No registrado',
            CodCont: codigoReal || 'Pendiente',
            cod_cont: codigoReal || 'Pendiente',
            Direccion: c.direccion || matchedInm?.direccion || '',
            Observaciones: cleanObs,
            Actividad: actReal,
            Clasificacion: claseReal,
            SaldoFavor: parseFloat(matchedInm?.saldo_favor_bs || '0'),
            DeudaMMV: parseFloat(matchedInm?.deuda_mmv || '0'),
            DeudaCongelada: parseFloat(matchedInm?.deuda_congelada_bs || '0'),
            DeudaBs: 0,
            MesesDeuda: parseInt(matchedInm?.meses_deuda || '0'),
            Estado: estReal,
            FechaRegistro: c.created_at || null
          });
        }
      });

      setServerResults(Array.from(mapResults.values()));
    } catch (e: any) {
      alert("Error en la búsqueda en servidor: " + e.message);
    } finally {
      setIsSearchingServer(false);
    }
  };

  const exportarExcelContribuyentes = () => {
    const sourceList = filteredContribuyentes.length > 0 ? filteredContribuyentes : contribuyentes;
    const dataToExport = sourceList.map((c: any) => {
      const deudas = (recibos || [])
        .filter((f: any) => f.contribuyente === c.Contribuyente || f.contribuyente === c.Identidad || f.identidad === c.Identidad)
        .filter((f: any) => f.estado === 'Pendiente' || f.estado === 'Abonado');
      const totalRecibosBs = deudas.reduce((acc: number, f: any) => acc + (parseFloat(f.monto || '0') || 0), 0);
      const totalBs = deudas.length > 0 ? totalRecibosBs : (parseFloat(c.DeudaBs || '0') || 0);
      const mesesPendientes = deudas.length > 0 ? deudas.length : (parseInt(c.MesesDeuda || '0', 10) || 0);
      
      return {
        "CÓDIGO": c.CodCont || 'N/A',
        "R.I.F / C.I": c.Identidad,
        "RAZÓN SOCIAL": c.Contribuyente,
        "CLASIFICACIÓN": c.Clasificacion || 'Residencial',
        "DETALLE ACTIVIDAD/TIPO": c.ActividadComercial || c.TipoResidencia || c.Actividad || 'N/A',
        "TELÉFONO": c.Telefono || 'N/A',
        "CORREO": c.Correo || 'N/A',
        "DIRECCIÓN": c.Direccion || 'N/A',
        "DEUDA TOTAL (Bs)": totalBs.toFixed(2),
        "MESES PENDIENTES": mesesPendientes
      };
    });

    const worksheet = exportToExcelWithLogos(dataToExport, `Contribuyentes_${new Date().getTime()}.xlsx`, "Contribuyentes_y_Deudas");
  };

  const generarSolvenciaIndividual = async (contribuyente: any, inmuebleSpec: string) => {
    // La validación de deuda se hace en generarSolvenciaPDF con la regla única (src/lib/solvencia.ts):
    // ignora inmuebles eliminados y, si se elige un inmueble, evalúa solo ese.
    try {
      await generarSolvenciaPDF(contribuyente, inmuebleSpec, addCertificado);
    } catch { /* el motivo ya se mostró en pantalla */ }
  };

  const handleEliminarActividad = async (index: number) => {
    const local = formData?.locales?.[index];
    if (!local) return;
    const desc = local.actividad || local.tipoResidencia || local.numeracion || local.codigo || 'esta actividad';
    if (!window.confirm(`¿Está seguro de que desea eliminar la actividad/inmueble "${desc}" (${local.codigo || 'Nuevo'}) de este contribuyente?\n\nAl confirmar, este inmueble/actividad será dado de baja en el sistema.`)) {
      return;
    }

    if (local.codigo) {
      try {
        const { error } = await supabase
          .from('inmuebles')
          .update({ estado: 'Eliminado', mmv_mes: 0, deuda_mmv: 0, cant_inmuebles: 0 })
          .eq('inmueble', local.codigo);
        if (error) {
          console.error('Error eliminando inmueble en BD:', error);
          alert('Error al dar de baja en BD: ' + error.message);
        }
      } catch (err: any) {
        console.error(err);
      }
    }

    const newLocales = (formData.locales || []).filter((_: any, i: number) => i !== index);
    const newCodes = (formData.__inmuebleCodes || []).filter((c: string) => c !== local.codigo);
    
    // Si queda un único local, ajustar cant_inmuebles a 1 en BD
    if (newLocales.length === 1 && newLocales[0].codigo) {
      try {
        const { data: unicoInm } = await supabase.from('inmuebles').select('mmv_mes, meses_deuda').eq('inmueble', newLocales[0].codigo).maybeSingle();
        const mmv = parseFloat(unicoInm?.mmv_mes) || 0.91;
        const meses = parseInt(unicoInm?.meses_deuda || '1') || 1;
        await supabase
          .from('inmuebles')
          .update({
            cant_inmuebles: 1,
            deuda_mmv: Math.round(mmv * meses * 100) / 100
          })
          .eq('inmueble', newLocales[0].codigo);
      } catch (_) {}
    }

    setFormData({
      ...formData,
      locales: newLocales,
      cantidadInmuebles: newLocales.length,
      __inmuebleCodes: newCodes
    });
    
    if (local.codigo) {
      await refreshUserData(formData.Identidad);
      alert(`La actividad ${local.codigo} (${desc}) ha sido dada de baja exitosamente.`);
    }
  };

  const [desvincularModal, setDesvincularModal] = useState<{
    index: number;
    codigo: string;
    desc: string;
    rif: string;
    nombre: string;
    telefono: string;
    correo: string;
    direccion: string;
    encontrado: boolean;
    buscando: boolean;
    guardando: boolean;
  } | null>(null);

  const buscarTitularDesvincular = async (rifInput: string) => {
    const rifRaw = String(rifInput || '').trim().toUpperCase();
    if (rifRaw.length < 4) return;
    const clean = rifRaw.replace(/[^A-Z0-9]/g, '');
    const withDash = /^[VJGEP]\d+$/i.test(clean) ? `${clean[0]}-${clean.slice(1)}` : rifRaw;
    const vars = Array.from(new Set([rifRaw, clean, withDash].filter(Boolean)));
    setDesvincularModal(prev => prev ? { ...prev, buscando: true } : prev);
    try {
      const [{ data: contRows }, { data: inmRows }] = await Promise.all([
        supabase.from('contribuyentes').select('identidad, nombre, email, telefono, direccion').in('identidad', vars).limit(5),
        supabase.from('inmuebles').select('identidad, contribuyente, correo_electronico, telefono, direccion').in('identidad', vars).limit(5),
      ]);
      const c = (contRows || []).find((r: any) => r.email || r.telefono || r.nombre) || (contRows || [])[0] || null;
      const im = (inmRows || []).find((r: any) => r.correo_electronico || r.telefono || r.contribuyente) || (inmRows || [])[0] || null;
      const encontrado = Boolean(c || im);
      setDesvincularModal(prev => {
        if (!prev) return prev;
        if (!encontrado) {
          return { ...prev, buscando: false, encontrado: false };
        }
        return {
          ...prev,
          buscando: false,
          encontrado: true,
          rif: String(c?.identidad || im?.identidad || rifRaw).trim().toUpperCase(),
          nombre: String(c?.nombre || im?.contribuyente || prev.nombre || '').trim().toUpperCase(),
          telefono: String(c?.telefono || im?.telefono || prev.telefono || '').trim(),
          correo: String(c?.email || im?.correo_electronico || prev.correo || '').trim().toLowerCase(),
          direccion: String(c?.direccion || im?.direccion || prev.direccion || '').trim(),
        };
      });
    } catch (e) {
      console.warn('Error buscando titular en desvincular:', e);
      setDesvincularModal(prev => prev ? { ...prev, buscando: false } : prev);
    }
  };

  const handleDesvincularActividad = async (index: number) => {
    const local = formData?.locales?.[index];
    if (!local || !local.codigo) return;
    const desc = local.actividad || local.tipoResidencia || local.numeracion || local.codigo;
    setDesvincularModal({
      index,
      codigo: local.codigo,
      desc,
      rif: '',
      nombre: '',
      telefono: '',
      correo: '',
      direccion: local.direccion || '',
      encontrado: false,
      buscando: false,
      guardando: false,
    });
  };

  const confirmarDesvincularActividad = async () => {
    if (!desvincularModal) return;
    const { index, codigo, rif, nombre, telefono, correo, direccion } = desvincularModal;
    const local = formData?.locales?.[index];
    if (!local || !local.codigo) return;

    const rifDestino = rif.trim().toUpperCase();
    const nombreDest = nombre.trim().toUpperCase();
    const telDest = telefono.trim();
    const correoDest = correo.trim().toLowerCase();

    if (!rifDestino || rifDestino.length < 4) {
      alert('Debe indicar una Cédula o RIF válido (ej: J-298542780 o V-12345678).');
      return;
    }
    if (!nombreDest) {
      alert('Debe indicar el Nombre o Razón Social del titular.');
      return;
    }

    setDesvincularModal(prev => prev ? { ...prev, guardando: true } : prev);
    try {
      const { data: contDest } = await supabase
        .from('contribuyentes')
        .select('nombre, email, telefono, direccion')
        .eq('identidad', rifDestino)
        .maybeSingle();

      // 1. Asegurar que el RIF/Cédula destino exista en contribuyentes con sus datos actualizados
      const { error: errUpsertCont } = await supabase.from('contribuyentes').upsert([{
        identidad: rifDestino,
        nombre: nombreDest,
        telefono: telDest || contDest?.telefono || null,
        email: correoDest || contDest?.email || null,
        direccion: direccion || contDest?.direccion || local.direccion || formData.Direccion || null,
      }], { onConflict: 'identidad' });

      if (errUpsertCont) throw errUpsertCont;

      // 2. Actualizar únicamente el inmueble desvinculado (los demás inmuebles NO se tocan)
      const updPayload: any = {
        identidad: rifDestino,
        padre_id: null,
        contribuyente: nombreDest,
        cant_inmuebles: 1,
      };
      if (telDest || contDest?.telefono) updPayload.telefono = telDest || contDest?.telefono;
      if (correoDest || contDest?.email) updPayload.correo_electronico = correoDest || contDest?.email;

      const { error } = await supabase
        .from('inmuebles')
        .update(updPayload)
        .eq('inmueble', codigo);

      if (error) throw error;

      // Sincronizar también en condominio_unidades si este código existe ahí
      await supabase
        .from('condominio_unidades')
        .update({ identidad: rifDestino, propietario: nombreDest })
        .eq('inmueble', codigo);

      if (rifDestino !== String(formData.Identidad || '').trim().toUpperCase()) {
        const newLocales = (formData.locales || []).filter((_: any, i: number) => i !== index);
        const newCodes = (formData.__inmuebleCodes || []).filter((c: string) => c !== codigo);

        setFormData({
          ...formData,
          locales: newLocales,
          cantidadInmuebles: newLocales.length,
          __inmuebleCodes: newCodes
        });
      } else {
        const newLocales = [...(formData.locales || [])];
        newLocales[index] = {
          ...newLocales[index],
          contribuyente: nombreDest,
          identidad: rifDestino,
          telefono: telDest || newLocales[index].telefono,
          correo_electronico: correoDest || newLocales[index].correo_electronico,
        };
        setFormData({ ...formData, locales: newLocales });
      }

      await refreshUserData(formData.Identidad);
      if (rifDestino !== formData.Identidad) {
        await refreshUserData(rifDestino).catch(() => {});
      }
      setDesvincularModal(null);
      alert(`Inmueble ${codigo} desvinculado exitosamente → ${rifDestino} (${nombreDest}).`);
    } catch (err: any) {
      console.error(err);
      alert('Error al desvincular inmueble: ' + err.message);
      setDesvincularModal(prev => prev ? { ...prev, guardando: false } : prev);
    }
  };

  const handleEdit = async (row: any) => {
    if (row.isCondoChild || row.condominio_padre_id) {
      alert(`⚠️ Esta unidad pertenece al Condominio "${row.condominio_padre_nombre || row.condominio_padre_id}".\n\nPor normativa técnica y operativa, las unidades filiales dentro de condominios deben editarse y gestionarse exclusivamente desde el módulo de Condominios.`);
      return;
    }
    let telefonoPrefijo = '0414';
    let telefonoNumero = '';
    if (row.Telefono) {
      if (row.Telefono.length >= 11) {
        telefonoPrefijo = row.Telefono.substring(0, 4);
        telefonoNumero = row.Telefono.substring(4);
      } else {
        telefonoNumero = row.Telefono;
      }
    }

    let correoNombre = '';
    let correoDominio = '@gmail.com';
    let correoDominioOtro = '';
    if (row.Correo && row.Correo.includes('@')) {
      const parts = row.Correo.split('@');
      correoNombre = parts[0];
      const dom = '@' + parts[1];
      if (['@gmail.com', '@yahoo.com', '@hotmail.com', '@outlook.com'].includes(dom)) {
        correoDominio = dom;
      } else {
        correoDominio = 'Otro';
        correoDominioOtro = dom;
      }
    } else if (row.Correo) {
      correoNombre = row.Correo;
    }

    let autoClasificacion =
      row.Clasificacion === 'Comercial/Institucional' || row.Clasificacion === 'Centro Comercial'
        ? 'Comercial'
        : row.Clasificacion === 'Individual'
        ? 'Residencial'
        : (row.Clasificacion || 'Residencial');
    
    // Auto-detectar si el nombre explícitamente es un condominio
    if (autoClasificacion !== 'Condominio') {
      const nombreLC = (row.Contribuyente || '').toLowerCase();
      if (nombreLC.includes('condominio') || nombreLC.includes('residencias') || nombreLC.includes('conjunto')) {
        autoClasificacion = 'Condominio';
      }
    }

    let isCondominio = Boolean(row.isCondominio || row.es_condominio || autoClasificacion === 'Condominio');
    let locales: any[] = [];
    let cantidadInmuebles = 1;
    let TipoResidencia = ordenanzaData.tiposResidenciales[0].label;
    let ActividadComercial = '';
    let NivelMetraje = ordenanzaData.nivelesMetraje[0];

    const targetIdClean = (row.Identidad || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
    const targetIdNum = targetIdClean.replace(/^[VEJPG]/i, '');
    const codes = String(row.CodCont || row.cod_cont || row.inmueble || '').split(/\s+/).map(c => c.trim().toUpperCase()).filter(Boolean);

    // 1. Filtrar inmuebles de la memoria local:
    // Si la fila editada tiene código(s) específico(s) (ej. URB007835), cargar ÚNICAMENTE ese código y sus actividades hijas (padre_id),
    // NUNCA unificar por RIF con locales pertenecientes a otros condominios (ej. A.S 24 URB016119).
    let misInmuebles = inmuebles.filter((i: any) => {
      if (i.estado === 'Eliminado' || i.estado === 'Inactivo') return false;
      if (codes.length > 0) {
        if (codes.includes(String(i.inmueble || '').toUpperCase())) return true;
        if (codes.includes(String(i.padre_id || '').toUpperCase())) return true;
        if (codes.includes(String(i.condominio_padre_id || '').toUpperCase())) return true;
        return false;
      }
      if (!row.condominio_padre_id && !row.es_condominio && i.condominio_padre_id) return false;
      const iIdClean = (i.identidad || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
      const iIdNum = iIdClean.replace(/^[VEJPG]/i, '');
      if (targetIdClean && (iIdClean === targetIdClean || (targetIdNum && iIdNum === targetIdNum))) return true;
      return false;
    });

    // 2. Traer también directo de Supabase para tener 100% certeza de traer todas las actividades (incluyendo hijas con padre_id o condominio_padre_id)
    try {
      const idVariants = getIdentidadVariantsExact(row.Identidad || '');
      let q = supabase.from('inmuebles').select('*').neq('estado', 'Eliminado').neq('estado', 'Inactivo');
      if (codes.length > 0) {
        q = q.or(`${codes.map(c => `inmueble.eq.${c}`).join(',')},${codes.map(c => `padre_id.eq.${c}`).join(',')},${codes.map(c => `condominio_padre_id.eq.${c}`).join(',')}`);
      } else if (idVariants.length > 0) {
        q = q.or(idVariants.map(v => `identidad.eq.${v}`).join(','));
      }
      const { data: dbData } = await q;
      if (dbData && dbData.length > 0) {
        const byCode = new Map(misInmuebles.map((i: any) => [i.inmueble, i]));
        dbData.forEach((di: any) => {
          byCode.set(di.inmueble, di);
        });
        misInmuebles = Array.from(byCode.values());
      }
      const allFoundCodes = misInmuebles.map(i => i.inmueble).filter(Boolean);
      if (allFoundCodes.length > 0) {
        const { data: hijos } = await supabase
          .from('inmuebles')
          .select('*')
          .neq('estado', 'Eliminado')
          .neq('estado', 'Inactivo')
          .or(`padre_id.in.(${allFoundCodes.join(',')}),condominio_padre_id.in.(${allFoundCodes.join(',')})`);
        if (hijos && hijos.length > 0) {
          const byCode = new Map(misInmuebles.map((i: any) => [i.inmueble, i]));
          hijos.forEach((h: any) => {
            byCode.set(h.inmueble, h);
          });
          misInmuebles = Array.from(byCode.values());
        }
      }
    } catch (_) {}

    if (misInmuebles.some((i: any) => i.es_condominio === true || String(i.clasificacion || '').toLowerCase() === 'condominio')) {
      isCondominio = true;
    }

    misInmuebles.sort((a: any, b: any) => (a.inmueble || '').localeCompare(b.inmueble || ''));
    const usoDe = (inm: any) => (isResidencialInm(inm) ? 'Residencial' : 'Comercial');

    // Si hay un contenedor padre N/A (ej. URB033361 o URB033682) que tiene actividades hijas vinculadas (padre_id o condominio_padre_id),
    // mostrar en las tarjetas editables únicamente las actividades reales y sincronizar el contenedor N/A automáticamente al guardar
    const padresConHijosSet = new Set(
      misInmuebles.map((i: any) => String(i.padre_id || i.condominio_padre_id || '').trim().toUpperCase()).filter(Boolean)
    );
    const naParents = misInmuebles.filter((i: any) => {
      const code = String(i.inmueble || '').trim().toUpperCase();
      const act = String(i.actividad_principal || '').trim().toUpperCase();
      return !i.padre_id && !i.condominio_padre_id && (act === 'N/A' || i.es_condominio === true) && padresConHijosSet.has(code);
    });
    const naParentCodes = naParents.map((p: any) => String(p.inmueble || '').trim().toUpperCase()).filter(Boolean);
    const inmParaLocales = naParentCodes.length > 0
      ? misInmuebles.filter((i: any) => !naParentCodes.includes(String(i.inmueble || '').trim().toUpperCase()))
      : misInmuebles;

    const freshPrimaryInm = naParents[0] || inmParaLocales[0] || misInmuebles[0];
    const contribuyenteEfectivo = freshPrimaryInm?.contribuyente || row.Contribuyente || '';
    const identidadEfectiva = freshPrimaryInm?.identidad || row.Identidad || '';
    
    if (inmParaLocales.length > 0) {
      cantidadInmuebles = inmParaLocales.length;
      locales = inmParaLocales.map((inm: any, idx: number) => {
        const uso = usoDe(inm);
        const act = inm.actividad_principal || '';
        const desocupado = uso === 'Comercial' && /DESOCUPAD/i.test(act);
        const an = actividadYNivelDeInmueble(inm);
        const loc: any = {
          id: `local-${idx}-${Date.now()}`,
          codigo: inm.inmueble,
          padre_id: inm.padre_id || (naParentCodes.length === 1 ? naParentCodes[0] : null),
          numeracion: inm.inmueble || `Inmueble ${idx + 1}`,
          uso,
          estatus: desocupado ? 'Desocupado' : 'Ocupado',
          actividad: uso === 'Residencial' || desocupado ? '' : (an.actividad || act),
          tipoResidencia: uso === 'Residencial' ? (act || ordenanzaData.tiposResidenciales[0].label) : '',
          nivel: ordenanzaData.nivelesMetraje[an.nivelIdx] || ordenanzaData.nivelesMetraje[0],
          mmvActual: inm.mmv_mes,
          contribuyente: inm.contribuyente || contribuyenteEfectivo,
          identidad: inm.identidad || identidadEfectiva,
          direccion: inm.direccion || '',
          telefono: inm.telefono || '',
          correo_electronico: inm.correo_electronico || '',
          agente_retencion: inm.agente_retencion === true || String(inm.agente_retencion) === 'true'
        };
        loc.__orig = { 
          uso: loc.uso, 
          actividad: loc.actividad, 
          nivel: loc.nivel, 
          tipoResidencia: loc.tipoResidencia, 
          estatus: loc.estatus, 
          agente_retencion: loc.agente_retencion,
          contribuyente: loc.contribuyente,
          identidad: loc.identidad,
          direccion: loc.direccion,
          telefono: loc.telefono,
          correo_electronico: loc.correo_electronico,
          padre_id: loc.padre_id
        };
        return loc;
      });
      ActividadComercial = locales[0]?.actividad || '';
      TipoResidencia = locales[0]?.tipoResidencia || TipoResidencia;
      NivelMetraje = locales[0]?.nivel || NivelMetraje;
    } else {
      locales = [{
        id: `local-0-${Date.now()}`,
        codigo: null,
        numeracion: 'Inmueble 1',
        uso: 'Comercial',
        estatus: 'Ocupado',
        actividad: todasLasActividades[0]?.label || '',
        tipoResidencia: ordenanzaData.tiposResidenciales[0]?.label || '',
        nivel: ordenanzaData.nivelesMetraje[0],
        agente_retencion: false,
        esNuevo: true
      }];
    }

    // Cargar documentos del expediente digitalizado y dirección guardada en contribuyentes
    let direccionEfectiva = row.Direccion || '';
    try {
      const { data: cRow } = await supabase
        .from('contribuyentes')
        .select('observaciones, direccion, clave_portal')
        .eq('identidad', row.Identidad)
        .maybeSingle();

      if (cRow) {
        const dirContValida = cRow.direccion && cRow.direccion.trim().length > 3 && cRow.direccion.trim() !== '0 0' && cRow.direccion.trim() !== '0';
        const rowDirValida = direccionEfectiva && direccionEfectiva.trim().length > 3 && direccionEfectiva.trim() !== '0 0' && direccionEfectiva.trim() !== '0' && !/^0\s+0\b/.test(direccionEfectiva.trim());

        if (locales.length === 1) {
          const loc0DirValida = locales[0]?.direccion && locales[0].direccion.trim().length > 3 && locales[0].direccion.trim() !== '0 0' && locales[0].direccion.trim() !== '0' && !/^0\s+0\b/.test(locales[0].direccion.trim());
          if (loc0DirValida) {
            direccionEfectiva = locales[0].direccion.trim();
          } else if (dirContValida) {
            locales[0].direccion = cRow.direccion.trim();
            direccionEfectiva = cRow.direccion.trim();
          }
        } else if (dirContValida && !rowDirValida) {
          direccionEfectiva = cRow.direccion.trim();
        }

        const obs = cRow.observaciones || '';
        const docCedulaMatch = obs.match(/\[DOC_CEDULA:\s*([^\]]+)\]/);
        const docFichaMatch = obs.match(/\[DOC_FICHA:\s*([^\]]+)\]/);
        const docRegistroMatch = obs.match(/\[DOC_REGISTRO:\s*([^\]]+)\]/);

        setUploadDocs({
          cedula: { url: docCedulaMatch ? docCedulaMatch[1].trim() : '', uploading: false, name: docCedulaMatch ? 'Copia de Cédula / RIF cargada' : '' },
          ficha: { url: docFichaMatch ? docFichaMatch[1].trim() : '', uploading: false, name: docFichaMatch ? 'Ficha Catastral cargada' : '' },
          registro: { url: docRegistroMatch ? docRegistroMatch[1].trim() : '', uploading: false, name: docRegistroMatch ? 'Registro Mercantil cargado' : '' },
        });
      } else {
        setUploadDocs({
          cedula: { url: '', uploading: false, name: '' },
          ficha: { url: '', uploading: false, name: '' },
          registro: { url: '', uploading: false, name: '' },
        });
      }
    } catch (_) {}

    const nonCondoLocales = locales.filter((l: any) => {
      const mInm = misInmuebles.find((i: any) => i.inmueble === l.codigo);
      return !mInm?.condominio_padre_id;
    });
    const effectiveEsAgente = nonCondoLocales.length > 0
      ? nonCondoLocales.some((l: any) => l.agente_retencion === true)
      : (locales.length > 0 ? locales.some((l: any) => l.agente_retencion === true) : Boolean(row.esAgenteRetencion));

    setFormData({ 
      ...row,
      Contribuyente: contribuyenteEfectivo,
      Identidad: identidadEfectiva,
      esAgenteRetencion: effectiveEsAgente,
      clave_portal: row.clave_portal || misInmuebles[0]?.clave_portal || '',
      Direccion: direccionEfectiva,
      Clasificacion: autoClasificacion,
      telefonoPrefijo,
      telefonoNumero,
      correoNombre,
      correoDominio,
      correoDominioOtro,
      TipoResidencia,
      ActividadComercial,
      NivelMetraje,
      isCondominio,
      cantidadInmuebles,
      locales,
      actividadesExtra: [],
      __inmuebleCodes: inmParaLocales.map((i: any) => i.inmueble).filter(Boolean),
      __naParentCodes: naParentCodes,
      Nota: '',
    });
    setOriginalData({ ...row, Contribuyente: contribuyenteEfectivo, Identidad: identidadEfectiva, Direccion: direccionEfectiva, Clasificacion: autoClasificacion, ActividadComercial, TipoResidencia, NivelMetraje, isCondominio, es_condominio: isCondominio });
    setEditingId(identidadEfectiva);
    setIsNew(false);
    setShowSuccess(false);
    setShowCalculation(false);
  };

  const handleAdd = () => {
    setUploadDocs({
      cedula: { url: '', uploading: false, name: '' },
      ficha: { url: '', uploading: false, name: '' },
      registro: { url: '', uploading: false, name: '' },
    });
    const defaultData = {
      Identidad: '',
      Contribuyente: '',
      Telefono: '',
      telefonoPrefijo: '0414',
      telefonoNumero: '',
      Correo: '',
      correoNombre: '',
      correoDominio: '@gmail.com',
      correoDominioOtro: '',
      Direccion: '',
      Clasificacion: 'Residencial',
      TipoResidencia: ordenanzaData.tiposResidenciales[0].label,
      ActividadComercial: '',
      NivelMetraje: ordenanzaData.nivelesMetraje[0],
      isCondominio: false,
      cantidadInmuebles: 0,
      locales: [],
      actividadesExtra: [],
      TipoIdentidad: 'V',
      coordenadas: null,
      Nota: '',
      esAgenteRetencion: false,
    };
    setFormData(defaultData);
    setOriginalData(defaultData);
    setEditingId('new');
    setIsNew(true);
    setShowSuccess(false);
    setShowCalculation(false);
  };

  const handleCantidadChange = (e: any) => {
    const val = parseInt(e.target.value) || 0;
    const currentLocales = formData.locales || [];
    let newLocales = [...currentLocales];
    
    if (val > currentLocales.length) {
      for (let i = currentLocales.length; i < val; i++) {
        newLocales.push({
          id: `local-${i}-${Date.now()}`,
          numeracion: `Inmueble ${i + 1}`,
          uso: (formData.Clasificacion === 'Comercial' || formData.Clasificacion === 'Industrial') ? 'Comercial' : 'Residencial',
          estatus: 'Desocupado',
          actividad: '',
          nivel: ordenanzaData.nivelesMetraje[0],
          tipoResidencia: ordenanzaData.tiposResidenciales[0].label
        });
      }
    } else {
      newLocales = newLocales.slice(0, val);
    }
    setFormData({...formData, cantidadInmuebles: val, locales: newLocales});
  };

  const handleAgregarInmuebleExtra = (tipoUso: 'Residencial' | 'Comercial') => {
    let baseLocales = Array.isArray(formData.locales) && formData.locales.length > 0
      ? [...formData.locales]
      : [];

    if (baseLocales.length === 0) {
      const primerUso = formData.Clasificacion === 'Residencial' ? 'Residencial' : 'Comercial';
      const primerCodigo = (formData.__inmuebleCodes && formData.__inmuebleCodes[0]) || null;
      const primerDesocupado = primerUso === 'Comercial' && /DESOCUPAD/i.test(formData.ActividadComercial || '');
      baseLocales.push({
        id: `local-0-${Date.now()}`,
        codigo: primerCodigo,
        numeracion: primerCodigo ? `${primerCodigo} (Inmueble 1)` : 'Inmueble 1 (Principal)',
        uso: primerUso,
        estatus: primerDesocupado ? 'Desocupado' : 'Ocupado',
        actividad: primerUso === 'Comercial' && !primerDesocupado ? (formData.ActividadComercial || '') : '',
        tipoResidencia: primerUso === 'Residencial' ? (formData.TipoResidencia || ordenanzaData.tiposResidenciales[0].label) : '',
        nivel: formData.NivelMetraje || ordenanzaData.nivelesMetraje[0],
        agente_retencion: formData.esAgenteRetencion === true,
        __orig: {
          uso: primerUso,
          actividad: primerUso === 'Comercial' && !primerDesocupado ? (formData.ActividadComercial || '') : '',
          tipoResidencia: primerUso === 'Residencial' ? (formData.TipoResidencia || ordenanzaData.tiposResidenciales[0].label) : '',
          nivel: formData.NivelMetraje || ordenanzaData.nivelesMetraje[0],
          estatus: primerDesocupado ? 'Desocupado' : 'Ocupado',
          agente_retencion: formData.esAgenteRetencion === true
        }
      });
    }

    const numSiguiente = baseLocales.length + 1;
    const nuevoItem: any = {
      id: `nuevo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      codigo: null,
      numeracion: tipoUso === 'Residencial' ? `Vivienda ${numSiguiente}` : `Local Comercial ${numSiguiente}`,
      uso: tipoUso,
      estatus: 'Ocupado',
      actividad: tipoUso === 'Comercial' ? (todasLasActividades[0]?.label || '') : '',
      tipoResidencia: tipoUso === 'Residencial' ? ordenanzaData.tiposResidenciales[0].label : '',
      nivel: ordenanzaData.nivelesMetraje[0],
      agente_retencion: false,
      esNuevo: true
    };

    const listaActualizada = [...baseLocales, nuevoItem];
    const tieneComercial = listaActualizada.some((l: any) => l.uso === 'Comercial');
    const tieneResidencial = listaActualizada.some((l: any) => l.uso === 'Residencial');
    const nuevaClasificacion = (tieneComercial && tieneResidencial) ? 'Mixto' : (tieneComercial ? 'Comercial' : 'Residencial');

    setFormData({
      ...formData,
      Clasificacion: nuevaClasificacion,
      cantidadInmuebles: listaActualizada.length,
      locales: listaActualizada
    });
  };

  const calcularTarifa = async () => {
    setIsCalculating(true);
    try {
      // Fetch BCV
      const res = await fetch(`/api/bcv?t=${Date.now()}`, { cache: 'no-store' });
      const data = await res.json();
      
      const tasaTruncada = (Math.trunc(data.tcmmv * 100) / 100).toFixed(2);
      setBcvRate(tasaTruncada);
      setBcvDate(new Date(data.timestamp).toLocaleString());

      // Find factor
      let factorTotal = 0;
      let leyenda = '';
      const desgloseLocales: any[] = [];

      if (formData.isCondominio && formData.locales?.length > 0) {
        leyenda = `Condominio (${formData.cantidadInmuebles} Inmuebles)`;
        formData.locales.forEach((local: any) => {
          let localFactor = 0;
          let localLeyenda = '';

          if (local.uso === 'Residencial') {
            const tipo = ordenanzaData.tiposResidenciales.find(t => t.label === (local.tipoResidencia || formData.TipoResidencia));
            if (tipo) {
              localFactor = tipo.factor;
              localLeyenda = `Tasa Residencial (${tipo.label.substring(0, 25)}...)`;
            }
          } else if (local.uso === 'Comercial') {
            const nivelIndex = ordenanzaData.nivelesMetraje.indexOf(local.nivel || ordenanzaData.nivelesMetraje[0]);
            
            if (local.estatus === 'Desocupado') {
              const actVacio = todasLasActividades.find(a => a.label === 'INMUEBLES Y LOCALES DESOCUPADOS') || todasLasActividades.find(a => /DESOCUPAD/i.test(a.label));
              if (actVacio && nivelIndex !== -1) {
                localFactor = actVacio.factores[nivelIndex];
                localLeyenda = `Comercial Desocupado (${local.nivel})`;
              }
            } else {
              const act = todasLasActividades.find(a => a.label === local.actividad);
              if (act && nivelIndex !== -1) {
                localFactor = act.factores[nivelIndex];
                localLeyenda = `Comercial/Ind. Ocupado - ${local.actividad}`;
              }
            }
          }
          
          factorTotal += localFactor;
          
          if (localFactor > 0) {
            desgloseLocales.push({
              numeracion: local.numeracion,
              leyenda: localLeyenda,
              factor: localFactor,
              montoBs: (Math.trunc((localFactor * data.tcmmv) * 100) / 100).toFixed(2)
            });
          }
        });
      } else {
        if (formData.Clasificacion === 'Residencial') {
          const tipo = ordenanzaData.tiposResidenciales.find(t => t.label === formData.TipoResidencia);
          if (tipo) {
            factorTotal = tipo.factor;
            leyenda = `Clasificador de Tasa Residencial: ${tipo.label}`;
          }
        } else {
          const act = todasLasActividades.find(a => a.label === formData.ActividadComercial);
          const nivelIndex = ordenanzaData.nivelesMetraje.indexOf(formData.NivelMetraje);
          if (act && nivelIndex !== -1) {
            factorTotal = act.factores[nivelIndex];
            leyenda = `Tasa Com/Ind: ${act.label} (Nivel: ${formData.NivelMetraje})`;
          }
        }
      }

      // Truncar a 2 decimales sin redondear
      const rawTotal = factorTotal * data.tcmmv;
      const totalTruncado = (Math.trunc(rawTotal * 100) / 100).toFixed(2);

      setCalculoDetalle({
        factor: factorTotal,
        leyenda,
        totalBs: totalTruncado,
        fuente: data.source,
        desglose: desgloseLocales
      });
      setShowCalculation(true);
    } catch (e) {
      console.error(e);
    }
    setIsCalculating(false);
  };

  const handleAjustarDeuda = async () => {
    if (!formData || !calculoDetalle) return;
    setIsProcessingDebt(true);
    try {
      const deudaMMV = calculoDetalle.factor * debtMonths;
      
      // Update deuda_mmv in inmuebles where identidad matches formData.Identidad
      const { error: err1 } = await supabase
        .from('inmuebles')
        .update({ deuda_mmv: deudaMMV })
        .eq('identidad', formData.Identidad);
        
      if (err1) throw err1;

      // Delete pending recibos for this taxpayer (por cédula, nunca por nombre)
      const { error: errDelete } = await supabase
        .from('facturas')
        .delete()
        .eq('identidad', formData.Identidad)
        .eq('estado', 'Pendiente');
        
      if (errDelete) throw errDelete;

      // Insert new recibo for the new balance if > 0
      if (deudaMMV > 0) {
        const tasaOficial = bcvRate ? parseMontoVE(bcvRate) : 1;
        const montoBs = (deudaMMV * tasaOficial).toFixed(2);
        
        const facturaData = {
          referencia: `RECIB-ADJ-${Date.now()}`,
          contribuyente: formData.Contribuyente,
          identidad: formData.Identidad,
          monto: montoBs,
          emision: new Date().toISOString().split('T')[0],
          vencimiento: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
          estado: 'Pendiente'
        };
        const { error: errInsert } = await supabase.from('facturas').insert([facturaData]);
        if (errInsert) throw errInsert;
      }

      setShowSuccess(true);
      setTimeout(() => setShowSuccess(false), 4000);
      setIsDebtModalOpen(false);
      await refreshData(); // Refrescar datos sin recargar toda la pagina
    } catch (e: any) {
      console.error(e);
      alert('Error ajustando la deuda: ' + e.message);
    } finally {
      setIsProcessingDebt(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();

    if (isNew && !uploadDocs.cedula.url) {
      alert("Es OBLIGATORIO adjuntar la Copia de Cédula / RIF en el Expediente Digitalizado.");
      return;
    }

    // Validar Notas si cambió tarifa/actividad
    if (!isNew && originalData) {
      const changedActividad = formData.ActividadComercial !== originalData.ActividadComercial;
      const changedResidencia = formData.TipoResidencia !== originalData.TipoResidencia;
      const changedClasificacion = formData.Clasificacion !== originalData.Clasificacion;
      
      if ((changedActividad || changedResidencia || changedClasificacion) && !formData.Notas_Adicionales?.trim()) {
        alert("Es OBLIGATORIO ingresar una Nota Adicional explicando el cambio de Actividad Comercial, Tipo de Residencia o Clasificación.");
        return;
      }
    }

    setIsSaving(true);
    try {
      const finalTelefono = `${formData.telefonoPrefijo}${formData.telefonoNumero}`;
      const finalCorreo = `${formData.correoNombre}${formData.correoDominio === 'Otro' ? formData.correoDominioOtro : formData.correoDominio}`;
      
      // Si el operador editó el nombre/RIF en todas las tarjetas de actividades (ej. grupo N/A), sincronizar también el encabezado
      let contribUnificado = formData.Contribuyente;
      let identidadUnificada = formData.Identidad;
      if (Array.isArray(formData.locales) && formData.locales.length > 0) {
        const nombresLocales = Array.from(new Set(
          formData.locales.map((l: any) => String(l.contribuyente || '').trim().toUpperCase()).filter(Boolean)
        ));
        if (
          nombresLocales.length === 1 &&
          String(formData.Contribuyente || '').trim().toUpperCase() === String(originalData?.Contribuyente || '').trim().toUpperCase()
        ) {
          contribUnificado = nombresLocales[0];
        }
        const idsLocales = Array.from(new Set(
          formData.locales.map((l: any) => String(l.identidad || '').trim().toUpperCase()).filter(Boolean)
        ));
        if (idsLocales.length === 1) {
          identidadUnificada = idsLocales[0];
        }
      }

      const dataToSave = {
        ...formData,
        Contribuyente: contribUnificado,
        Telefono: finalTelefono,
        Correo: finalCorreo,
        __original: originalData,
      };

      if (isNew) {
        const tipoId = (formData.TipoIdentidad || 'V').toUpperCase();
        const digits = String(formData.Identidad || '').replace(/[^0-9]/g, '');
        const idCompleta = `${tipoId}-${digits}`;
        const yaExiste = contribuyentes.some((c: any) => {
          const mismoRif = String(c.Identidad || '').toUpperCase().replace(/-/g, '') === idCompleta.replace(/-/g, '');
          if (!mismoRif) return false;
          const est = String(c.Estado || '').trim().toLowerCase();
          if (['eliminado', 'eliminada', 'inactivo', 'inactiva', 'baja', 'desactivado'].includes(est)) return false;
          if (c.isCondoChild || c.condominio_padre_id) return false;
          return true;
        });
        if (yaExiste) {
          alert(`El contribuyente ${idCompleta} ya está registrado. Búsquelo y use "Editar" para agregarle actividades.`);
          setIsSaving(false);
          return;
        }
        const esResNew = formData.Clasificacion === 'Residencial';
        const actPrincipalNew = esResNew ? (formData.TipoResidencia || ordenanzaData.tiposResidenciales[0].label) : (formData.ActividadComercial || todasLasActividades[0].label);
        const nivelNew = esResNew ? (formData.TipoResidencia || ordenanzaData.tiposResidenciales[0].label) : (formData.NivelMetraje || ordenanzaData.nivelesMetraje[0]);
        const cajeroAdmin = (typeof window !== 'undefined' ? (localStorage.getItem('user_name') || localStorage.getItem('adminUser') || localStorage.getItem('user_email')) : null) || 'Sistema Administrativo';

        const preRegPayload: any = {
          identidad: idCompleta,
          contribuyente: contribUnificado,
          registro: finalTelefono,
          correo: finalCorreo,
          tipo: formData.Clasificacion || 'Residencial',
          actividad: actPrincipalNew,
          codigo: nivelNew,
          origen: `Sistema Administrativo (${cajeroAdmin})`,
          domicilio_fiscal: formData.Direccion || '',
          direccion_exacta: formData.DireccionExacta || '',
          direccion: formData.DireccionExacta ? `${formData.Direccion || ''} | Exacta: ${formData.DireccionExacta}` : (formData.Direccion || ''),
          coordenadas: formData.coordenadas || null,
          is_condominio: Boolean(formData.isCondominio),
          cantidad_inmuebles: formData.cantidadInmuebles || (Array.isArray(formData.locales) ? formData.locales.length : 1),
          locales: formData.locales || [],
          es_agente_retencion: Boolean(formData.esAgenteRetencion),
          clave_portal: formData.clave_portal || '',
          patente: formData.Patente || '',
          ficha_catastral: formData.FichaCatastral || '',
          nota: [
            formData.Patente ? `Patente: ${formData.Patente}` : '',
            formData.FichaCatastral ? `Catastro: ${formData.FichaCatastral}` : '',
            formData.Nota || '',
          ].filter(Boolean).join(' | '),
          cedula_doc: uploadDocs.cedula.url || undefined,
          ficha_doc: uploadDocs.ficha.url || undefined,
          registro_doc: uploadDocs.registro.url || undefined,
          registrado: new Date().toISOString(),
        };

        const idGuardada = await addContribuyente({
          ...dataToSave,
          Identidad: idCompleta,
          TipoIdentidad: tipoId,
        });

        // Guardar también respaldo del expediente digitalizado en documentos (estado Aprobado) y en observaciones del contribuyente
        try {
          const idFinal = String(idGuardada || idCompleta);
          const { data: cObs } = await supabase.from('contribuyentes').select('observaciones').eq('identidad', idFinal).maybeSingle();
          let obsCur = cObs?.observaciones || '';
          let cambioObs = false;
          ['cedula', 'ficha', 'registro'].forEach((tipo) => {
            const doc = (uploadDocs as any)[tipo];
            if (doc?.url && !obsCur.includes(doc.url)) {
              const tag = `[DOC_${tipo.toUpperCase()}: ${doc.url}]`;
              obsCur = obsCur ? `${obsCur}\n${tag}` : tag;
              cambioObs = true;
            }
          });
          if (cambioObs) {
            await supabase.from('contribuyentes').update({ observaciones: obsCur }).eq('identidad', idFinal);
          }

          await fetch('/api/admin/pre-registros', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ...preRegPayload,
              identidad: idFinal,
              estado: 'Aprobado',
            }),
          }).then(async (r) => {
            const j = await r.json().catch(() => ({}));
            if (j?.data?.id) {
              await fetch('/api/admin/pre-registros', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: j.data.id, estado: 'Aprobado' }),
              });
            }
          }).catch(() => {});
        } catch (_) {}

        await refreshData();
        setIsNew(false);
        setEditingId(null);
        setSearchQuery(String(idGuardada || idCompleta));
        alert(`✅ Contribuyente ${contribUnificado} (${idGuardada || idCompleta}) registrado y activado correctamente.`);
        setIsSaving(false);
        return;
      } else if (editingId) {
        await updateContribuyente(editingId, dataToSave);
      }

      // Asegurar que los documentos de uploadDocs queden registrados en observaciones
      const idParaDocs = identidadUnificada || editingId || dataToSave.Identidad;
      if (idParaDocs) {
        try {
          const { data: cObs } = await supabase.from('contribuyentes').select('observaciones').eq('identidad', idParaDocs).maybeSingle();
          let obsCur = cObs?.observaciones || '';
          let cambioObs = false;
          ['cedula', 'ficha', 'registro'].forEach((tipo) => {
            const doc = (uploadDocs as any)[tipo];
            if (doc?.url && !obsCur.includes(doc.url)) {
              const tag = `[DOC_${tipo.toUpperCase()}: ${doc.url}]`;
              obsCur = obsCur ? `${obsCur}\n${tag}` : tag;
              cambioObs = true;
            }
          });
          if (cambioObs) {
            await supabase.from('contribuyentes').update({ observaciones: obsCur }).eq('identidad', idParaDocs);
          }
        } catch (_) {}
      }

      const updatedLocalesWithOrig = Array.isArray(dataToSave.locales)
        ? dataToSave.locales.map((loc: any) => ({
            ...loc,
            __orig: {
              uso: loc.uso,
              actividad: loc.actividad,
              nivel: loc.nivel,
              tipoResidencia: loc.tipoResidencia,
              estatus: loc.estatus,
              agente_retencion: loc.agente_retencion,
              contribuyente: loc.contribuyente,
              identidad: loc.identidad,
              direccion: loc.direccion,
              telefono: loc.telefono,
              correo_electronico: loc.correo_electronico,
              padre_id: loc.padre_id,
            }
          }))
        : dataToSave.locales;

      const esCondoFinal = Boolean(dataToSave.isCondominio);
      const esAgenteFinal = Array.isArray(updatedLocalesWithOrig) && updatedLocalesWithOrig.length > 0
        ? updatedLocalesWithOrig.some((l: any) => l.agente_retencion === true)
        : Boolean(dataToSave.esAgenteRetencion);
      const finalSavedState = {
        ...dataToSave,
        Contribuyente: contribUnificado,
        Identidad: identidadUnificada || dataToSave.Identidad,
        esAgenteRetencion: esAgenteFinal,
        agente_retencion: esAgenteFinal,
        isCondominio: esCondoFinal,
        es_condominio: esCondoFinal,
        ...(esCondoFinal ? { Clasificacion: 'Condominio' } : {}),
        locales: updatedLocalesWithOrig,
      };
      setFormData(finalSavedState);
      setOriginalData(finalSavedState);
      if (identidadUnificada && identidadUnificada !== editingId) {
        setEditingId(identidadUnificada);
      }
      await refreshUserData(editingId || dataToSave.Identidad);
      if (identidadUnificada && identidadUnificada !== editingId) {
        await refreshUserData(identidadUnificada).catch(() => {});
      }
      if (serverResults.length > 0) {
        const targetCodes = new Set([
          ...(dataToSave.__inmuebleCodes || []),
          ...(dataToSave.__naParentCodes || []),
          String(dataToSave.CodCont || '').trim().toUpperCase(),
        ].filter(Boolean));
        const cantLocalesFinal = Array.isArray(updatedLocalesWithOrig) && updatedLocalesWithOrig.length > 0
          ? updatedLocalesWithOrig.length
          : 1;
        setServerResults((prev: any[]) => prev.map((sr: any) => {
          const srCode = String(sr.CodCont || sr.cod_cont || '').trim().toUpperCase();
          if ((srCode && targetCodes.has(srCode)) || sr.Identidad === editingId) {
            return {
              ...sr,
              Contribuyente: contribUnificado,
              Identidad: identidadUnificada || dataToSave.Identidad,
              Telefono: finalTelefono,
              Correo: finalCorreo,
              Direccion: dataToSave.Direccion,
              esAgenteRetencion: esAgenteFinal,
              agente_retencion: esAgenteFinal,
              isCondominio: esCondoFinal,
              es_condominio: esCondoFinal,
              Clasificacion: esCondoFinal ? 'Condominio' : dataToSave.Clasificacion,
              ...(esCondoFinal ? { cant_inmuebles: cantLocalesFinal, unidadesCount: cantLocalesFinal } : {}),
            };
          }
          return sr;
        }));
      }
      const activeSearch = serverSearchTerm.trim() || tableSearchTerm.trim();
      if (activeSearch.length >= 3) {
        detectarCondominiosAsociados(activeSearch).catch(() => {});
      }
      setShowSuccess(true);
      setTimeout(() => setShowSuccess(false), 3000);
    } catch (err: any) {
      console.error(err);
      alert('Ocurrió un error guardando en Supabase: ' + (err?.message || 'Verifique la conexión.'));
    } finally {
      setIsSaving(false);
    }
  };

  if (editingId && formData) {
    return (
      <div className="space-y-6 max-w-[1200px] mx-auto p-6">
        <div className="flex items-center justify-between pb-4 border-b border-slate-200">
          <div className="flex items-center gap-2">
            <button onClick={() => setEditingId(null)} className="p-2 hover:bg-slate-200 rounded-full transition-colors mr-2">
              <ArrowLeft className="w-5 h-5 text-slate-600" />
            </button>
            <Users className="w-5 h-5 text-slate-700" />
            <h1 className="text-sm font-bold text-slate-700 uppercase tracking-wide">
              {isNew ? 'Ingresar Contribuyente' : 'Datos del Contribuyente'}
            </h1>
          </div>
        </div>

        {showSuccess && (
          <div className="bg-green-50 border border-green-200 text-green-700 px-4 py-3 rounded relative" role="alert">
            <span className="block sm:inline">Los datos han sido guardados correctamente en la sesión actual.</span>
          </div>
        )}

        <form onSubmit={handleSave} className="bg-white border border-slate-200 rounded shadow-sm">
          {/* Section: Datos del Contribuyente */}
          <div className="bg-slate-50 border-b border-slate-200 px-4 py-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xs font-bold text-slate-700 uppercase tracking-wide flex items-center gap-2">
              <Users className="w-4 h-4 text-slate-500" /> Datos del Contribuyente
            </h2>
            {formData.condominio_padre_id && (
              <span className="text-xs bg-indigo-50 text-indigo-800 font-bold px-3 py-1 rounded-full border border-indigo-200 shadow-2xs flex items-center gap-1.5">
                🏢 Filial del Condominio: {formData.condominio_padre_nombre || (inmuebles || []).find((i: any) => i.inmueble === formData.condominio_padre_id || i.id === formData.condominio_padre_id)?.contribuyente || formData.condominio_padre_id}
              </span>
            )}
          </div>
          
          <div className="p-6 space-y-6">
            <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
              <div>
                <label className="block text-[10px] font-semibold text-blue-600 mb-1">Código</label>
                <input type="text" value={formData.CodCont || 'Generación Automática'} disabled className="w-full border border-slate-300 bg-slate-100 rounded px-3 py-2 text-sm text-slate-500 cursor-not-allowed" />
              </div>
              <div>
                <label className="block text-[10px] font-medium text-slate-500 mb-1">Tipo Identidad</label>
                <select
                  value={isNew ? (formData.TipoIdentidad || 'V') : (String(formData.Identidad || '').charAt(0).toUpperCase() || 'V')}
                  disabled={!isNew}
                  onChange={e => setFormData({ ...formData, TipoIdentidad: e.target.value })}
                  className="w-full border border-slate-300 rounded px-3 py-2 text-sm text-slate-700 outline-none focus:border-blue-500 disabled:bg-slate-100"
                >
                  <option value="V">Venezolano (V)</option>
                  <option value="E">Extranjero (E)</option>
                  <option value="J">Jurídico (J)</option>
                  <option value="G">Gubernamental (G)</option>
                </select>
              </div>
              <div>
                <label className="block text-[10px] font-medium text-slate-500 mb-1">Nro Identidad</label>
                <div className="flex gap-1">
                <input type="text" maxLength={isNew ? 10 : 14} value={formData.Identidad} readOnly={!isNew} onChange={e => isNew && setFormData({...formData, Identidad: e.target.value.replace(/[^0-9]/g, '')})} className="w-full border border-slate-300 rounded px-3 py-2 text-sm text-slate-700 outline-none focus:border-blue-500 read-only:bg-slate-100" required />
                {!isNew && (
                  <button
                    type="button"
                    id="btn-cambiar-identidad"
                    title="Corregir la cédula / RIF en todo el sistema o en un inmueble específico"
                    onClick={async () => {
                      const actual = String(formData.Identidad || '');
                      const localesCodigos = (formData.locales || []).map((l: any) => l.codigo).filter(Boolean);
                      if (localesCodigos.length > 1) {
                        const soloUno = window.prompt(
                          `Este titular (${actual}) tiene ${localesCodigos.length} inmuebles vinculados: ${localesCodigos.join(', ')}.\n\n` +
                          `• Si desea cambiar el RIF/Cédula de UN SOLO inmueble (ej: el comercio), escriba el código del inmueble (ej: ${localesCodigos[0]}).\n` +
                          `• Si desea cambiar la Cédula/RIF de TODOS los inmuebles a la vez, escriba TODOS:`,
                          localesCodigos[0]
                        );
                        if (!soloUno) return;
                        const respUpper = soloUno.trim().toUpperCase();
                        if (respUpper !== 'TODOS') {
                          const idxLocal = (formData.locales || []).findIndex((l: any) => String(l.codigo || '').toUpperCase() === respUpper);
                          if (idxLocal === -1) {
                            alert(`No se encontró el código "${respUpper}" entre los inmuebles de este contribuyente (${localesCodigos.join(', ')}).`);
                            return;
                          }
                          await handleDesvincularActividad(idxLocal);
                          return;
                        }
                      }
                      const nueva = window.prompt(`Cédula/RIF actual: ${actual}\n\nEscriba la identidad correcta (ej: V-12345678, E-81225289, J-123456789):`, actual);
                      if (!nueva || nueva.trim().toUpperCase() === actual.toUpperCase()) return;
                      if (!window.confirm(`Se cambiará ${actual} → ${nueva.trim().toUpperCase()} en TODOS los inmuebles (${localesCodigos.join(', ') || 'todos'}), pagos, facturas, convenios y documentos.\n\n¿Confirmar?`)) return;
                      try {
                        const res = await fetch('/api/admin/contribuyentes/cambiar-identidad', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ actual, nueva, usuario: typeof window !== 'undefined' ? (sessionStorage.getItem('admin_user') || localStorage.getItem('admin_user') || undefined) : undefined }),
                        });
                        const j = await res.json();
                        if (!res.ok) throw new Error(j.error || 'Error');
                        const updatedLocalesId = Array.isArray(formData.locales)
                          ? formData.locales.map((loc: any) => ({
                              ...loc,
                              identidad: j.identidad,
                              __orig: loc.__orig ? { ...loc.__orig, identidad: j.identidad } : loc.__orig,
                            }))
                          : formData.locales;
                        setFormData({ ...formData, Identidad: j.identidad, locales: updatedLocalesId });
                        setOriginalData((o: any) => o ? { ...o, Identidad: j.identidad, locales: updatedLocalesId } : o);
                        setEditingId(j.identidad);
                        await refreshUserData(actual).catch(() => {});
                        await refreshUserData(j.identidad).catch(() => {});
                        alert(`Identidad cambiada a ${j.identidad}.`);
                      } catch (err: any) {
                        alert('No se pudo cambiar la identidad: ' + err.message);
                      }
                    }}
                    className="shrink-0 px-2 text-[11px] font-semibold rounded border border-blue-300 text-blue-700 bg-blue-50 hover:bg-blue-100"
                  >
                    Cambiar
                  </button>
                )}
                </div>
              </div>
              <div>
                <label className="block text-[10px] font-medium text-slate-500 mb-1">Nombre o Razón Social</label>
                <input
                  type="text"
                  value={formData.Contribuyente}
                  onChange={e => {
                    const nuevoNom = e.target.value;
                    const prevNom = String(formData.Contribuyente || '').trim().toUpperCase();
                    const origNom = String(originalData?.Contribuyente || '').trim().toUpperCase();
                    const updatedLocales = Array.isArray(formData.locales)
                      ? formData.locales.map((loc: any) => {
                          const locNom = String(loc.contribuyente || '').trim().toUpperCase();
                          if (!locNom || locNom === prevNom || locNom === origNom) {
                            return { ...loc, contribuyente: nuevoNom };
                          }
                          return loc;
                        })
                      : formData.locales;
                    setFormData({ ...formData, Contribuyente: nuevoNom, locales: updatedLocales });
                  }}
                  className="w-full border border-slate-300 rounded px-3 py-2 text-sm text-slate-700 outline-none focus:border-blue-500"
                  required
                />
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mt-4">
              <div>
                <label className="block text-[10px] font-medium text-slate-500 mb-1">Número de Patente (Si aplica)</label>
                <input type="text" value={formData.Patente || ''} onChange={e => setFormData({...formData, Patente: e.target.value})} className="w-full border border-slate-300 rounded px-3 py-2 text-sm text-slate-700 outline-none focus:border-blue-500" placeholder="Ej: P-12345" />
              </div>
              <div>
                <label className="block text-[10px] font-medium text-slate-500 mb-1">Ficha Catastral</label>
                <input type="text" value={formData.FichaCatastral || ''} onChange={e => setFormData({...formData, FichaCatastral: e.target.value})} className="w-full border border-slate-300 rounded px-3 py-2 text-sm text-slate-700 outline-none focus:border-blue-500" placeholder="Ej: 01-23-456-789" />
              </div>
              <div>
                <label className="block text-[10px] font-medium text-slate-500 mb-1">Agente de Retención</label>
                <div className="flex items-center h-[38px] border border-slate-300 rounded px-3 bg-white">
                  <label className="flex items-center gap-2 cursor-pointer w-full">
                    <input 
                      type="checkbox" 
                      checked={formData.esAgenteRetencion || false} 
                      onChange={e => {
                        const checked = e.target.checked;
                        setFormData({
                          ...formData,
                          esAgenteRetencion: checked,
                          locales: (formData.locales || []).map((loc: any) => ({ ...loc, agente_retencion: checked }))
                        });
                      }} 
                      className="w-4 h-4 text-blue-600 rounded border-slate-300 focus:ring-blue-500"
                    />
                    <span className="text-sm font-medium text-slate-700">Es Agente de Retención</span>
                  </label>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mt-4">
              <div>
                <label className="block text-[10px] font-medium text-slate-500 mb-1">Teléfono Móvil <span className="text-red-500">*</span></label>
                <div className="flex gap-2">
                  <select 
                    value={formData.telefonoPrefijo}
                    onChange={e => setFormData({...formData, telefonoPrefijo: e.target.value})}
                    className="w-1/3 border border-slate-300 rounded px-2 py-2 text-sm text-slate-700 outline-none focus:border-blue-500"
                  >
                    <option value="0412">0412</option>
                    <option value="0414">0414</option>
                    <option value="0424">0424</option>
                    <option value="0416">0416</option>
                    <option value="0426">0426</option>
                    <option value="0422">0422</option>
                  </select>
                  <input 
                    type="tel" 
                    pattern="[0-9]*"
                    value={formData.telefonoNumero} 
                    onChange={e => setFormData({...formData, telefonoNumero: e.target.value.replace(/\D/g, '')})} 
                    onKeyPress={(e) => {
                      if (!/[0-9]/.test(e.key)) {
                        e.preventDefault();
                      }
                    }}
                    maxLength={7}
                    placeholder="1234567"
                    className="w-2/3 border border-slate-300 rounded px-3 py-2 text-sm text-slate-700 outline-none focus:border-blue-500" 
                    required
                  />
                </div> 
 
            <div className="bg-slate-50 border-b border-t border-slate-200 px-4 py-3 mt-6">
              <h2 className="text-xs font-bold text-slate-700 uppercase tracking-wide flex items-center gap-2">
                <FileText className="w-4 h-4 text-slate-500" /> Expediente Digitalizado (Adjuntar Documentos)
              </h2>
            </div>
            
            <div className="p-6 grid grid-cols-1 md:grid-cols-3 gap-4">
              {/* Cédula / RIF */}
              <div>
                <label className="block text-[10px] font-semibold text-slate-600 mb-1">Copia de Cédula / RIF <span className="text-red-500">*</span></label>
                <label className="block border-2 border-dashed border-slate-300 rounded p-4 text-center cursor-pointer hover:bg-blue-50 hover:border-blue-400 transition-colors">
                  {uploadDocs.cedula.uploading ? (
                    <span className="text-xs text-blue-500 animate-pulse">⏳ Subiendo...</span>
                  ) : uploadDocs.cedula.url ? (
                    <div className="space-y-1">
                      <span className="text-[10px] text-green-600 font-bold block">✅ {uploadDocs.cedula.name}</span>
                      <a href={uploadDocs.cedula.url} target="_blank" rel="noreferrer" className="text-[10px] text-blue-500 underline" onClick={e => e.stopPropagation()}>Ver documento</a>
                      <span className="block text-[10px] text-slate-400">Click para cambiar</span>
                    </div>
                  ) : (
                    <span className="text-xs text-slate-500">📎 Click para subir archivo<br/><span className="text-[10px] text-slate-400">PDF o imagen, máx. 10 MB</span></span>
                  )}
                  <input type="file" className="hidden" accept=".pdf,image/*" onChange={e => handleUploadDoc(e, 'cedula')} disabled={uploadDocs.cedula.uploading}/>
                </label>
              </div>
              {/* Ficha Catastral */}
              <div>
                <label className="block text-[10px] font-semibold text-slate-600 mb-1">Ficha Catastral Digitalizada</label>
                <label className="block border-2 border-dashed border-slate-300 rounded p-4 text-center cursor-pointer hover:bg-blue-50 hover:border-blue-400 transition-colors">
                  {uploadDocs.ficha.uploading ? (
                    <span className="text-xs text-blue-500 animate-pulse">⏳ Subiendo...</span>
                  ) : uploadDocs.ficha.url ? (
                    <div className="space-y-1">
                      <span className="text-[10px] text-green-600 font-bold block">✅ {uploadDocs.ficha.name}</span>
                      <a href={uploadDocs.ficha.url} target="_blank" rel="noreferrer" className="text-[10px] text-blue-500 underline" onClick={e => e.stopPropagation()}>Ver documento</a>
                      <span className="block text-[10px] text-slate-400">Click para cambiar</span>
                    </div>
                  ) : (
                    <span className="text-xs text-slate-500">📎 Click para subir archivo<br/><span className="text-[10px] text-slate-400">PDF o imagen, máx. 10 MB</span></span>
                  )}
                  <input type="file" className="hidden" accept=".pdf,image/*" onChange={e => handleUploadDoc(e, 'ficha')} disabled={uploadDocs.ficha.uploading}/>
                </label>
              </div>
              {/* Registro Mercantil */}
              <div>
                <label className="block text-[10px] font-semibold text-slate-600 mb-1">Registro Mercantil / Otros</label>
                <label className="block border-2 border-dashed border-slate-300 rounded p-4 text-center cursor-pointer hover:bg-blue-50 hover:border-blue-400 transition-colors">
                  {uploadDocs.registro.uploading ? (
                    <span className="text-xs text-blue-500 animate-pulse">⏳ Subiendo...</span>
                  ) : uploadDocs.registro.url ? (
                    <div className="space-y-1">
                      <span className="text-[10px] text-green-600 font-bold block">✅ {uploadDocs.registro.name}</span>
                      <a href={uploadDocs.registro.url} target="_blank" rel="noreferrer" className="text-[10px] text-blue-500 underline" onClick={e => e.stopPropagation()}>Ver documento</a>
                      <span className="block text-[10px] text-slate-400">Click para cambiar</span>
                    </div>
                  ) : (
                    <span className="text-xs text-slate-500">📎 Click para subir archivo<br/><span className="text-[10px] text-slate-400">PDF o imagen, máx. 10 MB</span></span>
                  )}
                  <input type="file" className="hidden" accept=".pdf,image/*" onChange={e => handleUploadDoc(e, 'registro')} disabled={uploadDocs.registro.uploading}/>
                </label>
              </div>
            </div>

              </div>
              <div>
                <label className="block text-[10px] font-medium text-slate-500 mb-1">Teléfono Fijo</label>
                <input type="text" className="w-full border border-slate-300 rounded px-3 py-2 text-sm text-slate-700 outline-none focus:border-blue-500" />
              </div>
              <div>
                <label className="block text-[10px] font-medium text-slate-500 mb-1">Email <span className="text-red-500">*</span></label>
                <div className="flex gap-1 mb-1">
                  <input 
                    type="text" 
                    value={formData.correoNombre} 
                    onChange={e => setFormData({...formData, correoNombre: e.target.value.replace(/\s/g, '')})} 
                    placeholder="usuario"
                    className="w-1/2 border border-slate-300 rounded px-2 py-2 text-sm text-slate-700 outline-none focus:border-blue-500" 
                    required
                  />
                  <select 
                    value={formData.correoDominio}
                    onChange={e => setFormData({...formData, correoDominio: e.target.value})}
                    className="w-1/2 border border-slate-300 rounded px-1 py-2 text-sm text-slate-700 outline-none focus:border-blue-500"
                  >
                    <option value="@gmail.com">@gmail.com</option>
                    <option value="@yahoo.com">@yahoo.com</option>
                    <option value="@hotmail.com">@hotmail.com</option>
                    <option value="@outlook.com">@outlook.com</option>
                    <option value="Otro">Otro...</option>
                  </select>
                </div>
                {formData.correoDominio === 'Otro' && (
                  <input 
                    type="text" 
                    value={formData.correoDominioOtro} 
                    onChange={e => setFormData({...formData, correoDominioOtro: e.target.value.replace(/\s/g, '')})} 
                    placeholder="@prueba.com"
                    className="w-full border border-slate-300 rounded px-3 py-2 text-sm text-slate-700 outline-none focus:border-blue-500 mt-1" 
                    required
                  />
                )}
              </div>
            </div>

            <div className="md:col-span-2">
              <label className="block text-[10px] font-medium text-slate-500 mb-1">Dirección Exacta <span className="text-red-500">*</span></label>
              <textarea 
                value={formData.Direccion} 
                onChange={e => {
                  const val = e.target.value;
                  const nextLocales = Array.isArray(formData.locales) && formData.locales.length === 1
                    ? [{ ...formData.locales[0], direccion: val }]
                    : formData.locales;
                  setFormData({ ...formData, Direccion: val, locales: nextLocales });
                }}
                rows={2} 
                className="w-full border border-slate-300 rounded px-3 py-2 text-sm text-slate-700 outline-none focus:border-blue-500" 
                required
              />
            </div>
            
            <div className="md:col-span-2">
              <div className="flex justify-between items-center mb-1">
                <label className="block text-[10px] font-medium text-slate-500">Ubicación en el Mapa</label>
                {formData.coordenadas && (
                  <span className="text-[10px] font-bold text-green-600 bg-green-50 px-2 py-0.5 rounded border border-green-200 flex items-center gap-1">
                    <MapPin size={10} />
                    Ubicación fijada
                  </span>
                )}
              </div>
              <p className="text-[10px] text-slate-400 mb-2">Haz clic en el mapa para marcar la ubicación exacta del inmueble. (Auto-completará la dirección)</p>
              <MapPicker 
                position={formData.coordenadas} 
                onLocationSelect={async (loc) => {
                  setFormData({...formData, coordenadas: loc});
                  // Geocodificación inversa
                  try {
                    const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${loc.lat}&lon=${loc.lng}`);
                    const data = await res.json();
                    if (data && data.display_name) {
                      setFormData((prev: any) => ({...prev, coordenadas: loc, DireccionExacta: data.display_name}));
                    }
                  } catch (err) {
                    console.error('Error in reverse geocoding:', err);
                  }
                }} 
              />
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-[10px] font-medium text-slate-500 mb-1">Domicilio fiscal (como aparece en el RIF)</label>
                <input
                  type="text"
                  value={formData.Direccion || ''}
                  onChange={e => {
                    const val = e.target.value;
                    const nextLocales = Array.isArray(formData.locales) && formData.locales.length === 1
                      ? [{ ...formData.locales[0], direccion: val }]
                      : formData.locales;
                    setFormData({ ...formData, Direccion: val, locales: nextLocales });
                  }}
                  className="w-full border border-slate-300 rounded px-3 py-2 text-sm text-slate-700 outline-none focus:border-blue-500"
                />
              </div>
              <div>
                <label className="block text-[10px] font-medium text-slate-500 mb-1">Dirección Exacta (Punto en el Mapa)</label>
                <input type="text" value={formData.DireccionExacta || ''} onChange={e => setFormData({...formData, DireccionExacta: e.target.value})} className="w-full border border-slate-300 rounded px-3 py-2 text-sm text-slate-700 outline-none focus:border-blue-500" />
              </div>
              <div>
                <label className="block text-[10px] font-medium text-slate-500 mb-1">Nombre Comercial</label>
                <input type="text" className="w-full border border-slate-300 rounded px-3 py-2 text-sm text-slate-700 outline-none focus:border-blue-500" />
              </div>
              <div className="md:col-span-2 p-3 bg-violet-50/70 border border-violet-200 rounded-xl space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="block text-[11px] font-black text-violet-900 uppercase">
                    🔑 Contraseña del Portal Web (Soy Contribuyente)
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      const cleanDigits = String(formData.Identidad || '').replace(/\D/g, '');
                      if (cleanDigits) setFormData({ ...formData, clave_portal: cleanDigits });
                    }}
                    className="text-[10px] text-violet-700 hover:text-violet-900 font-bold underline cursor-pointer"
                  >
                    Usar Cédula/RIF como Contraseña
                  </button>
                </div>
                <input
                  type="text"
                  value={formData.clave_portal || ''}
                  onChange={e => setFormData({ ...formData, clave_portal: e.target.value })}
                  placeholder="Ej. 295568533 o contraseña asignada"
                  className="w-full border border-violet-300 rounded px-3 py-2 text-sm text-slate-800 font-mono bg-white outline-none focus:ring-2 focus:ring-violet-400"
                />
                <p className="text-[10px] text-violet-700">
                  Esta es la contraseña con la que el contribuyente ingresará al portal &ldquo;Soy Contribuyente&rdquo;.
                </p>
              </div>

              <div className="md:col-span-2 mt-2">
                <label className="block text-[10px] font-bold text-blue-800 mb-1">Nota Simple (Opcional)</label>
                <textarea 
                  value={formData.Nota || ''}
                  onChange={e => setFormData({...formData, Nota: e.target.value})}
                  placeholder="Ingrese una nota sencilla, ej: Trajo documentación completa..."
                  className="w-full border border-blue-200 rounded p-2 text-sm focus:ring-2 focus:ring-blue-500 outline-none bg-blue-50/30"
                  rows={2}
                />
              </div>
              {formData.Observaciones && (
                <div className="md:col-span-2 mt-2">
                  <label className="block text-[10px] font-bold text-amber-700 mb-1">Observaciones Históricas (Sistema Anterior)</label>
                  <textarea 
                    readOnly
                    value={formData.Observaciones}
                    className="w-full border border-amber-200 rounded p-2 text-sm outline-none bg-amber-50/50 text-amber-900"
                    rows={3}
                  />
                </div>
              )}
            </div>

            {/* Clasificación de Ordenanza */}
            <div className="mt-6 border-t border-slate-200 pt-6">
              <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wide mb-4">Clasificación (Según Ordenanza)</h3>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label className="block text-[10px] font-semibold text-blue-600 mb-1">Clasificación Principal</label>
                  <select 
                    value={formData.Clasificacion} 
                    onChange={e => {
                      const val = e.target.value;
                      const updatedLocales = (formData.locales || []).map((loc: any) => ({
                        ...loc,
                        uso: val === 'Residencial' ? 'Residencial' : (val.includes('Comercial') || val === 'Industrial') ? 'Comercial' : loc.uso
                      }));
                      setFormData({
                        ...formData, 
                        Clasificacion: val,
                        TipoResidencia: (val === 'Residencial' || val === 'Mixto') ? (formData.TipoResidencia || ordenanzaData.tiposResidenciales[0].label) : '',
                        ActividadComercial: (val.includes('Comercial') || val === 'Industrial' || val === 'Mixto') ? (formData.ActividadComercial || todasLasActividades[0].label) : '',
                        NivelMetraje: (val.includes('Comercial') || val === 'Industrial' || val === 'Mixto') ? (formData.NivelMetraje || ordenanzaData.nivelesMetraje[0]) : '',
                        locales: updatedLocales
                      });
                    }}
                    className="w-full border border-blue-300 bg-blue-50 rounded px-3 py-2 text-sm text-blue-800 outline-none focus:border-blue-500 font-medium"
                  >
                    {ordenanzaData.clasificaciones.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>

                {(formData.Clasificacion === 'Residencial' || formData.Clasificacion === 'Mixto') && (
                  <div>
                    <label className="block text-[10px] font-semibold text-blue-600 mb-1">Tipo de Residencia</label>
                    <select
                      value={formData.TipoResidencia || ordenanzaData.tiposResidenciales[0].label}
                      onChange={e => {
                        const val = e.target.value;
                        const updatedLocales = (formData.locales || []).map((loc: any, idx: number) =>
                          idx === 0 && loc.uso === 'Residencial' ? { ...loc, tipoResidencia: val } : loc
                        );
                        setFormData({ ...formData, TipoResidencia: val, locales: updatedLocales });
                      }}
                      className="w-full border border-slate-300 bg-white rounded px-3 py-2 text-sm text-slate-800 outline-none focus:border-blue-500"
                    >
                      {ordenanzaData.tiposResidenciales.map(t => <option key={t.label} value={t.label}>{t.label}</option>)}
                    </select>
                  </div>
                )}

                {(formData.Clasificacion?.includes('Comercial') || formData.Clasificacion === 'Industrial' || formData.Clasificacion === 'Mixto') && (
                  <>
                    <div>
                      <label className="block text-[10px] font-semibold text-blue-600 mb-1">Actividad Económica</label>
                      <select
                        value={formData.ActividadComercial || todasLasActividades[0].label}
                        onChange={e => {
                          const val = e.target.value;
                          const updatedLocales = (formData.locales || []).map((loc: any, idx: number) =>
                            idx === 0 && loc.uso !== 'Residencial' && val !== 'N/A' ? { ...loc, actividad: val, actividadComercial: val } : loc
                          );
                          setFormData({ ...formData, ActividadComercial: val, locales: updatedLocales });
                        }}
                        className="w-full border border-slate-300 bg-white rounded px-3 py-2 text-sm text-slate-800 outline-none focus:border-blue-500"
                      >
                        <option value="N/A">N/A (No Aplica / Múltiples Actividades)</option>
                        {todasLasActividades.map(a => <option key={a.label} value={a.label}>{a.label}</option>)}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[10px] font-semibold text-blue-600 mb-1">Nivel (Rango de Metraje)</label>
                      <select
                        value={formData.NivelMetraje || ordenanzaData.nivelesMetraje[0]}
                        onChange={e => {
                          const val = e.target.value;
                          const updatedLocales = (formData.locales || []).map((loc: any, idx: number) =>
                            idx === 0 && loc.uso !== 'Residencial' ? { ...loc, nivel: val, nivelMetraje: val } : loc
                          );
                          setFormData({ ...formData, NivelMetraje: val, locales: updatedLocales });
                        }}
                        className="w-full border border-slate-300 bg-white rounded px-3 py-2 text-sm text-slate-800 outline-none focus:border-blue-500"
                      >
                        {ordenanzaData.nivelesMetraje.map(n => <option key={n} value={n}>{n}</option>)}
                      </select>
                    </div>
                  </>
                )}
              </div>

              {/* Checkbox de Condominio informativo */}
              <div className="flex items-center gap-2 mt-4 mb-2">
                <input 
                  type="checkbox" 
                  id="isCondominio" 
                  checked={formData.isCondominio || false}
                  onChange={e => setFormData({
                    ...formData, 
                    isCondominio: e.target.checked
                  })}
                  className="w-4 h-4 text-blue-600 rounded border-slate-300 cursor-pointer" 
                />
                <label htmlFor="isCondominio" className="text-xs font-medium text-slate-700 cursor-pointer">
                  {isNew ? 'Es un Condominio (Edificio / Centro Comercial)' : 'Clasificado como Condominio'}
                </label>
              </div>

              {/* Desglose Completo de Actividades Comerciales e Inmuebles */}
              {Array.isArray(formData.locales) && formData.locales.length > 0 && (
                <div className="mt-4 border border-slate-200 rounded-xl overflow-hidden shadow-xs">
                  <div className="bg-slate-100/90 px-4 py-2.5 border-b border-slate-200 flex flex-wrap justify-between items-center gap-2">
                    <div className="flex items-center gap-2">
                      <Building2 className="w-4 h-4 text-slate-700" />
                      <h4 className="text-xs font-bold text-slate-800 uppercase tracking-wide">
                        Actividades Comerciales e Inmuebles ({formData.locales.length})
                      </h4>
                      <span className="text-[10px] text-slate-400 font-medium">|</span>
                      <button
                        type="button"
                        onClick={() => handleAgregarInmuebleExtra('Comercial')}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-purple-700 bg-purple-50 hover:bg-purple-100 border border-purple-200 rounded-lg transition shadow-2xs cursor-pointer"
                      >
                        <Store className="w-3.5 h-3.5 text-purple-600" /> + Agregar Actividad Comercial
                      </button>
                      <button
                        type="button"
                        onClick={() => handleAgregarInmuebleExtra('Residencial')}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg transition shadow-2xs cursor-pointer"
                      >
                        <HomeIcon className="w-3.5 h-3.5 text-blue-600" /> + Agregar Vivienda
                      </button>
                    </div>
                    <div className="flex items-center gap-1.5">
                    <input 
                      type="checkbox" 
                      id="uniformConfig"
                      checked={formData.uniformConfig || false}
                      onChange={e => setFormData({...formData, uniformConfig: e.target.checked})}
                      className="w-3.5 h-3.5 text-blue-600 rounded border-slate-300 cursor-pointer"
                    />
                    <label htmlFor="uniformConfig" className="text-[10px] font-medium text-slate-600 cursor-pointer uppercase tracking-wide">
                      Asignación Masiva
                    </label>
                  </div>
                </div>

                {formData.uniformConfig && (
                  <div className="bg-blue-50 px-4 py-3 border-b border-blue-100 flex flex-wrap gap-4 items-end shadow-inner">
                    <div className="flex-1 min-w-[200px]">
                      <label className="block text-[10px] font-bold text-blue-800 mb-1">Unificar Tipo de Residencia</label>
                      <select 
                        onChange={e => {
                          const val = e.target.value;
                          if(!val) return;
                          const newLocales = formData.locales.map((l: any) => ({
                            ...l,
                            tipoResidencia: l.uso === 'Residencial' ? val : l.tipoResidencia
                          }));
                          setFormData({...formData, locales: newLocales});
                        }}
                        className="w-full border border-blue-200 rounded px-2 py-1.5 text-xs outline-none text-blue-800 bg-white"
                      >
                        <option value="">-- Selecciona para aplicar a todos --</option>
                        {ordenanzaData.tiposResidenciales.map(t => <option key={t.label} value={t.label}>{t.label}</option>)}
                      </select>
                    </div>
                    {formData.Clasificacion !== 'Residencial' && (
                      <div className="flex-1 min-w-[200px]">
                        <label className="block text-[10px] font-bold text-blue-800 mb-1">Unificar Tamaño (Metraje Comercial)</label>
                        <select 
                          onChange={e => {
                            const val = e.target.value;
                            if(!val) return;
                            const newLocales = formData.locales.map((l: any) => ({
                              ...l,
                              nivel: l.uso === 'Comercial' ? val : l.nivel
                            }));
                            setFormData({...formData, locales: newLocales});
                          }}
                          className="w-full border border-blue-200 rounded px-2 py-1.5 text-xs outline-none text-blue-800 bg-white"
                        >
                          <option value="">-- Selecciona para aplicar a todos --</option>
                          {ordenanzaData.nivelesMetraje.map(n => <option key={n} value={n}>{n}</option>)}
                        </select>
                      </div>
                    )}
                  </div>
                )}

                <div className="max-h-[400px] overflow-y-auto p-4 space-y-4 bg-white">
                  {formData.locales?.map((local: any, index: number) => (
                    <div key={local.id || index} className="p-3 border border-slate-200 bg-slate-50/80 rounded-lg">
                      <div className="grid grid-cols-1 md:grid-cols-[1fr_1fr_1fr_1.5fr_auto] gap-3 items-start md:items-end">
                        <div>
                          <div className="flex items-center justify-between gap-1 mb-1">
                            <label className="block text-[10px] font-medium text-slate-500">Numeración / Identificador</label>
                            {local.codigo ? (
                              <span className="px-1.5 py-0.5 rounded text-[9px] font-mono font-bold bg-blue-100 text-blue-800">
                                {local.codigo}
                              </span>
                            ) : (
                              <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-300">
                                ✨ Nuevo
                              </span>
                            )}
                          </div>
                          <input type="text" value={local.numeracion} onChange={e => {
                             const newLocales = [...formData.locales];
                             newLocales[index].numeracion = e.target.value;
                             setFormData({...formData, locales: newLocales});
                          }} className="w-full border border-slate-300 rounded px-2 py-1.5 text-xs outline-none" />
                        </div>
                        <div>
                          <label className="block text-[10px] font-medium text-slate-500 mb-1">Uso</label>
                          <select 
                            value={local.uso} 
                            onChange={e => {
                               const newLocales = [...formData.locales];
                               const nuevoUso = e.target.value;
                               newLocales[index].uso = nuevoUso;
                               if(nuevoUso === 'Residencial') {
                                 newLocales[index].actividad = '';
                                 if(!newLocales[index].tipoResidencia) newLocales[index].tipoResidencia = ordenanzaData.tiposResidenciales[0]?.label;
                               } else {
                                 if(!newLocales[index].actividad) newLocales[index].actividad = todasLasActividades[0]?.label;
                               }
                               const hasCom = newLocales.some((l: any) => l.uso === 'Comercial');
                               const hasRes = newLocales.some((l: any) => l.uso === 'Residencial');
                               const newClasif = (hasCom && hasRes) ? 'Mixto' : (hasCom ? 'Comercial' : 'Residencial');
                               setFormData({...formData, locales: newLocales, Clasificacion: newClasif});
                            }} 
                            className="w-full border border-slate-300 rounded px-2 py-1.5 text-xs outline-none text-slate-700 bg-white"
                          >
                            <option value="Residencial">Residencial</option>
                            <option value="Comercial">Comercial</option>
                          </select>
                        </div>
                        <div>
                          <label className="block text-[10px] font-medium text-slate-500 mb-1">Estatus</label>
                          <select value={local.estatus} onChange={e => {
                             const newLocales = [...formData.locales];
                             newLocales[index].estatus = e.target.value;
                             if(e.target.value === 'Desocupado') newLocales[index].actividad = '';
                             setFormData({...formData, locales: newLocales});
                          }} className="w-full border border-slate-300 rounded px-2 py-1.5 text-xs outline-none mb-2">
                            <option value="Desocupado">Desocupado</option>
                            <option value="Ocupado">Ocupado</option>
                          </select>
                          <label className="flex items-center gap-1.5 mt-1 cursor-pointer hover:bg-blue-50 p-1 -ml-1 rounded">
                            <input type="checkbox" checked={local.agente_retencion === true} onChange={e => {
                              const newLocales = [...formData.locales];
                              newLocales[index].agente_retencion = e.target.checked;
                              const anyAgente = newLocales.some((l: any) => l.agente_retencion === true);
                              setFormData({...formData, locales: newLocales, esAgenteRetencion: anyAgente});
                            }} className="w-3.5 h-3.5 accent-blue-600" />
                            <span className="text-[10px] font-bold text-blue-900 leading-tight">Agente Retención (75% IVA)</span>
                          </label>
                        </div>
                        <div className="min-w-[150px]">
                          {local.uso === 'Comercial' ? (
                            <>
                              {local.estatus === 'Ocupado' ? (
                                <div className="mb-2">
                                  <label className="block text-[10px] font-medium text-slate-500 mb-1">Actividad Comercial</label>
                                  <Select
                                    options={todasLasActividades.map(a => ({ value: a.label, label: a.label }))}
                                    value={local.actividad ? { value: local.actividad, label: local.actividad } : null}
                                    onChange={(selected: any) => {
                                      const newLocales = [...formData.locales];
                                      newLocales[index].actividad = selected?.value || '';
                                      setFormData({...formData, locales: newLocales});
                                    }}
                                    placeholder="Actividad..."
                                    className="text-xs"
                                    styles={{
                                      control: (base) => ({...base, minHeight: '30px', fontSize: '0.75rem'}),
                                      menuList: (base) => ({...base, maxHeight: '150px'})
                                    }}
                                    menuPosition="fixed"
                                  />
                                </div>
                              ) : (
                                <div className="mb-2">
                                  <label className="block text-[10px] font-medium text-slate-500 mb-1">Actividad Comercial</label>
                                  <div className="h-[30px] flex items-center px-2 text-[10px] bg-slate-100 text-slate-500 rounded border border-slate-200">
                                    Inmueble desocupado (vacío)
                                  </div>
                                </div>
                              )}
                              <div>
                                <label className="block text-[10px] font-medium text-slate-500 mb-1">Nivel (Metraje)</label>
                                <select 
                                  value={local.nivel || ordenanzaData.nivelesMetraje[0]} 
                                  onChange={e => {
                                     const newLocales = [...formData.locales];
                                     newLocales[index].nivel = e.target.value;
                                     setFormData({...formData, locales: newLocales});
                                  }}
                                  className="w-full border border-slate-300 rounded px-2 py-1.5 text-xs outline-none"
                                >
                                  {ordenanzaData.nivelesMetraje.map(n => <option key={n} value={n}>{n}</option>)}
                                </select>
                              </div>
                            </>
                          ) : (
                            <div className="h-full flex flex-col items-start justify-center pt-2">
                              <label className="block text-[10px] font-medium text-slate-500 mb-1">Tipo de Residencia</label>
                              <select 
                                value={local.tipoResidencia || ordenanzaData.tiposResidenciales[0].label} 
                                onChange={e => {
                                   const newLocales = [...formData.locales];
                                   newLocales[index].tipoResidencia = e.target.value;
                                   setFormData({...formData, locales: newLocales});
                                }}
                                className="w-full border border-slate-300 rounded px-2 py-1.5 text-xs outline-none"
                              >
                                {ordenanzaData.tiposResidenciales.map(t => <option key={t.label} value={t.label}>{t.label}</option>)}
                              </select>
                            </div>
                          )}
                        </div>
                        
                        {/* Botones de Acción: Desvincular y Eliminar */}
                        <div className="flex flex-col sm:flex-row items-center gap-1.5 pb-1">
                          {local.codigo && (
                            <button
                              type="button"
                              onClick={() => handleDesvincularActividad(index)}
                              className="flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-bold text-amber-800 bg-amber-100 hover:bg-amber-200 border border-amber-300 rounded-lg shadow-2xs transition-all cursor-pointer whitespace-nowrap"
                              title="Desvincular este inmueble/hijo y reasignarlo a su verdadero titular o RIF"
                            >
                              <span>↗ Desvincular</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleEliminarActividad(index)}
                            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-white bg-rose-600 hover:bg-rose-700 active:scale-95 rounded-lg shadow-sm transition-all w-full md:w-auto justify-center mt-2 md:mt-0 cursor-pointer"
                            title="Eliminar esta actividad del contribuyente"
                          >
                            <Trash2 className="w-4 h-4" /> <span>Eliminar</span>
                          </button>
                        </div>
                      </div>
                      {/* Razón Social / RIF y Dirección específica de este local / inmueble (Casos 13 y 18) */}
                      <div className="mt-2.5 pt-2 border-t border-slate-200 space-y-2">
                        {(formData.locales?.length > 1 || (local.contribuyente && local.contribuyente !== formData.Contribuyente)) && (
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                            <div className="flex items-center gap-2">
                              <label className="text-[10px] font-bold text-blue-800 whitespace-nowrap">Nombre / Razón Social de este inmueble:</label>
                              <input
                                type="text"
                                value={local.contribuyente ?? formData.Contribuyente ?? ''}
                                onChange={e => {
                                  const newLocales = [...formData.locales];
                                  newLocales[index].contribuyente = e.target.value;
                                  setFormData({...formData, locales: newLocales});
                                }}
                                placeholder="Nombre o razón social específica de este inmueble..."
                                className="flex-1 border border-blue-200 rounded px-2 py-1 text-xs outline-none focus:border-blue-500 bg-white font-semibold text-slate-800"
                              />
                            </div>
                            <div className="flex items-center gap-2">
                              <label className="text-[10px] font-bold text-blue-800 whitespace-nowrap">RIF / Cédula de este inmueble:</label>
                              <input
                                type="text"
                                value={local.identidad ?? formData.Identidad ?? ''}
                                onChange={e => {
                                  const newLocales = [...formData.locales];
                                  newLocales[index].identidad = e.target.value.toUpperCase();
                                  setFormData({...formData, locales: newLocales});
                                }}
                                placeholder="Ej: J-123456789 o V-5292680..."
                                className="flex-1 border border-blue-200 rounded px-2 py-1 text-xs font-mono outline-none focus:border-blue-500 bg-white font-semibold text-slate-800"
                              />
                            </div>
                          </div>
                        )}
                        <div className="flex items-center gap-2">
                          <label className="text-[10px] font-bold text-slate-600 whitespace-nowrap">Dirección de este local:</label>
                          <input
                            type="text"
                            value={local.direccion || ''}
                            onChange={e => {
                              const newLocales = [...formData.locales];
                              newLocales[index].direccion = e.target.value;
                              setFormData({...formData, locales: newLocales});
                            }}
                            placeholder="Dejar vacío para usar la dirección principal..."
                            className="flex-1 border border-slate-300 rounded px-2 py-1 text-xs outline-none focus:border-blue-500 bg-white"
                          />
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
          </div>

          {/* Section: Notas (Solo Edición) */}
          {!isNew && (
            <>
              <div className="bg-yellow-50 border-y border-yellow-200 px-4 py-2 mt-4">
                <h2 className="text-[10px] font-bold text-yellow-800 uppercase tracking-wide">
                  Notas Adicionales
                </h2>
              </div>
              <div className="p-6">
                <p className="text-[10px] text-slate-500 mb-2">
                  (Requerido obligatoriamente si se cambia la Actividad Comercial o Tipo de Residencia)
                </p>
                <textarea
                  value={formData.Notas_Adicionales || ''}
                  onChange={e => setFormData({ ...formData, Notas_Adicionales: e.target.value })}
                  rows={3}
                  placeholder="Ingrese cualquier observación o motivo de modificación..."
                  className="w-full border border-slate-300 rounded px-3 py-2 text-sm text-slate-700 outline-none focus:border-yellow-500"
                />
              </div>
            </>
          )}
          
          {/* Section: Datos de Seguridad */}
          <div className="bg-purple-100 border-y border-purple-200 px-4 py-2 mt-4">
            <h2 className="text-[10px] font-bold text-slate-800 uppercase tracking-wide">
              Datos de Seguridad
            </h2>
          </div>
          
          <div className="p-6">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 max-w-2xl mb-8">
              <div>
                <label className="block text-[10px] font-medium text-slate-500 mb-1">Clave</label>
                <input type="password" placeholder="Clave" className="w-full border border-slate-300 rounded px-3 py-2 text-sm text-slate-700 outline-none focus:border-blue-500" />
              </div>
              <div>
                <label className="block text-[10px] font-medium text-slate-500 mb-1">Confirmar Clave</label>
                <input type="password" placeholder="Confirmar Clave" className="w-full border border-slate-300 rounded px-3 py-2 text-sm text-slate-700 outline-none focus:border-blue-500" />
              </div>
            </div>

            {!isNew && (
              <div className="flex gap-4 mb-8 pt-4 border-t border-slate-100">
                <button 
                  type="button"
                  onClick={async () => {
                    const ident = formData.Identidad;
                    const nombre = formData.Contribuyente || ident;
                    if (!window.confirm(`¿Está seguro que desea DESACTIVAR el acceso de ${nombre} (${ident})?\n\nEl contribuyente quedará en estado "Inactivo" y no podrá ingresar al portal web.`)) {
                      return;
                    }
                    try {
                      const vars = getIdentidadVariants(ident || '');
                      const idList = vars.length > 0 ? vars : [ident].filter(Boolean);
                      const { error } = await supabase
                        .from('inmuebles')
                        .update({ estado: 'Inactivo' })
                        .in('identidad', idList);

                      if (error) throw error;

                      const { data: cRows } = await supabase.from('contribuyentes').select('id, observaciones').in('identidad', idList);
                      for (const cr of (cRows || [])) {
                        const baseObs = String(cr.observaciones || '').replace(/\[ESTADO:(ELIMINADO|INACTIVO)\]\s*/gi, '').trim();
                        await supabase.from('contribuyentes').update({
                          observaciones: `[ESTADO:INACTIVO] ${baseObs}`
                        }).eq('id', cr.id);
                      }

                      await addAuditLog(
                        'DESACTIVAR_CONTRIBUYENTE',
                        JSON.stringify({
                          identidad: ident,
                          contribuyente: nombre,
                          motivo: 'Desactivado desde ficha de datos de seguridad'
                        })
                      );

                      setServerResults((prev: any[]) => prev.map((c: any) => idList.includes(c.Identidad) ? { ...c, Estado: 'Inactivo' } : c));

                      alert(`Acceso desactivado exitosamente para ${nombre}.`);
                      setEditingId(null);
                      if (ident && refreshUserData) {
                        await refreshUserData(ident);
                      } else {
                        await refreshData(true);
                      }
                    } catch (err: any) {
                      alert(`Error al desactivar contribuyente: ${err.message}`);
                    }
                  }}
                  className="bg-amber-100 text-amber-700 hover:bg-amber-200 px-4 py-2 rounded text-xs font-bold transition-colors"
                >
                  Desactivar Acceso
                </button>
                <button 
                  type="button"
                  onClick={async () => {
                    const ident = formData.Identidad;
                    const nombre = formData.Contribuyente || ident;
                    if (!window.confirm(`ALERTA CRÍTICA: ¿Está absolutamente seguro de ELIMINAR al contribuyente ${nombre} (${ident})?\n\nAl confirmar, su estado cambiará a "Eliminado", se revocará su acceso al portal y se dará de baja en el sistema.`)) {
                      return;
                    }
                    try {
                      const vars = getIdentidadVariants(ident || '');
                      const idList = vars.length > 0 ? vars : [ident].filter(Boolean);
                      const { error } = await supabase
                        .from('inmuebles')
                        .update({ estado: 'Eliminado', clave_portal: null })
                        .in('identidad', idList);

                      if (error) throw error;

                      const { data: cRows } = await supabase.from('contribuyentes').select('id, observaciones').in('identidad', idList);
                      for (const cr of (cRows || [])) {
                        const baseObs = String(cr.observaciones || '').replace(/\[ESTADO:(ELIMINADO|INACTIVO)\]\s*/gi, '').trim();
                        await supabase.from('contribuyentes').update({
                          observaciones: `[ESTADO:ELIMINADO] ${baseObs}`,
                          clave_portal: null
                        }).eq('id', cr.id);
                      }

                      await addAuditLog(
                        'ELIMINAR_CONTRIBUYENTE',
                        JSON.stringify({
                          identidad: ident,
                          contribuyente: nombre,
                          motivo: 'Eliminado definitivamente desde ficha de contribuyente'
                        })
                      );

                      setServerResults((prev: any[]) => prev.map((c: any) => idList.includes(c.Identidad) ? { ...c, Estado: 'Eliminado' } : c));

                      alert(`Contribuyente ${nombre} eliminado exitosamente.`);
                      setEditingId(null);
                      if (ident && refreshUserData) {
                        await refreshUserData(ident);
                      } else {
                        await refreshData(true);
                      }
                    } catch (err: any) {
                      alert(`Error al eliminar contribuyente: ${err.message}`);
                    }
                  }}
                  className="bg-red-100 text-red-700 hover:bg-red-200 px-4 py-2 rounded text-xs font-bold transition-colors"
                >
                  Eliminar Usuario Definitivamente
                </button>
              </div>
            )}
            
            {/* INLINE CONDOMINIO UNITS */}
            {!isNew && formData.Clasificacion === 'Condominio' && formData.id && (
              <div className="mb-6">
                <UnidadesModal
                  isInline={true}
                  condominioId={formData.id}
                  condominioNombre={formData.Contribuyente}
                  condominioIdentidad={formData.Identidad}
                />
              </div>
            )}
            
            <div className="flex justify-between items-center pt-4 border-t border-slate-100">
              <button 
                type="button" 
                onClick={calcularTarifa}
                disabled={isCalculating}
                className="bg-slate-100 hover:bg-slate-200 text-slate-700 px-6 py-2 rounded text-xs font-semibold transition-colors flex items-center gap-2 border border-slate-300"
              >
                {isCalculating ? 'Calculando...' : 'Calcular Tarifa Mensual'}
              </button>
              
              <button type="submit" disabled={isSaving} className="border border-orange-500 text-orange-500 hover:bg-orange-50 disabled:opacity-50 px-6 py-2 rounded text-xs font-medium transition-colors flex items-center gap-2">
                <Plus className="w-3 h-3" /> {isSaving ? 'Guardando...' : (isNew ? 'Agregar Contribuyente' : 'Actualizar Contribuyente')}
              </button>
            </div>
            
            {showCalculation && calculoDetalle && (
              <div className="mt-6 bg-slate-50 border border-slate-200 rounded p-4 animate-in fade-in slide-in-from-bottom-2">
                <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wide mb-3 flex items-center gap-2">
                  <Building className="w-4 h-4 text-slate-500" /> Detalle de Cálculo de Aseo Urbano
                </h3>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-sm text-slate-600 bg-white p-3 border border-slate-100 rounded">
                  <div>
                    <p className="mb-1"><span className="font-semibold text-slate-700">Clasificación:</span> {calculoDetalle.leyenda}</p>
                    <p className="mb-1"><span className="font-semibold text-slate-700">Factor Ordenanza (F.O.):</span> {calculoDetalle.factor}</p>
                  </div>
                  <div>
                    <p className="mb-1"><span className="font-semibold text-slate-700">Tasa de Cambio Oficial:</span> {bcvRate} Bs/EUR</p>
                    <p className="text-[10px] text-slate-400 italic mb-1">Fuente: {calculoDetalle.fuente} al {new Date().toLocaleDateString()}</p>
                  </div>
                  <div className="md:col-span-2 pt-2 border-t border-slate-100 flex justify-between items-center">
                    <p className="text-xs font-medium">Fórmula: {calculoDetalle.factor} × {bcvRate} Bs</p>
                    <div className="flex items-center gap-4">
                      <p className="text-lg font-bold text-green-700">Total Mensual: Bs. {calculoDetalle.totalBs}</p>
                      {!isNew && (
                        <button 
                          type="button" 
                          onClick={() => {
                            setSelectedDebtRow(formData || viewData);
                            setDebtModalOpen(true);
                            setIsDebtModalOpen(true);
                          }}
                          className="bg-orange-100 text-orange-700 hover:bg-orange-200 px-3 py-1.5 rounded text-xs font-bold transition-colors flex items-center gap-1 shadow-sm"
                        >
                          <Edit className="w-3.5 h-3.5" /> Ajustar Deuda (Ordenanza)
                        </button>
                      )}
                    </div>
                  </div>
                </div>
                
                {calculoDetalle.desglose && calculoDetalle.desglose.length > 0 && (
                  <div className="mt-4 border border-slate-200 rounded overflow-hidden shadow-sm">
                    <div className="bg-slate-100 px-3 py-2 border-b border-slate-200 flex justify-between items-center">
                      <span className="text-[10px] font-bold text-slate-600 uppercase tracking-wide">Desglose Detallado por Inmueble</span>
                      <span className="text-[10px] font-medium text-slate-500 bg-white px-2 py-0.5 rounded border border-slate-200">{calculoDetalle.desglose.length} registros</span>
                    </div>
                    <div className="max-h-[250px] overflow-y-auto bg-white">
                      <table className="w-full text-left text-[10px] text-slate-600">
                        <thead className="bg-slate-50 border-b border-slate-200 sticky top-0 z-10 shadow-sm">
                          <tr>
                            <th className="px-3 py-2 font-semibold border-r border-slate-100">N° Local / Identificador</th>
                            <th className="px-3 py-2 font-semibold border-r border-slate-100">Concepto / Clasificación</th>
                            <th className="px-3 py-2 font-semibold text-right border-r border-slate-100 w-20">Base (Bs)</th>
                            <th className="px-3 py-2 font-semibold text-right border-r border-slate-100 w-20">IVA</th>
                            <th className="px-3 py-2 font-semibold text-right text-green-700 w-24">Total (Bs)</th>
                          </tr>
                        </thead>
                        <tbody>
                          {calculoDetalle.desglose.map((item: any, i: number) => (
                            <tr key={i} className="border-b border-slate-100 hover:bg-blue-50 transition-colors">
                              <td className="px-3 py-2 font-bold border-r border-slate-100 text-slate-800">{item.numeracion}</td>
                              <td className="px-3 py-2 truncate max-w-[200px] border-r border-slate-100">{item.leyenda}</td>
                              <td className="px-3 py-2 text-right border-r border-slate-100">{item.baseBs || Number(item.montoBs || 0).toLocaleString('es-VE', {minimumFractionDigits:2, maximumFractionDigits:2})}</td>
                              <td className="px-3 py-2 text-right border-r border-slate-100">{item.ivaBs ? (item.esRes ? 'Exento' : item.ivaBs) : 'Exento'}</td>
                              <td className="px-3 py-2 text-right font-bold text-green-700 bg-green-50/30">{Number(item.montoBs || 0).toLocaleString('es-VE', {minimumFractionDigits:2, maximumFractionDigits:2})}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </form>

        {/* MODAL DE AJUSTE DE DEUDA CON SELECTOR DE MESES */}
        {isDebtModalOpen && (
          <DebtAdjustmentModal
            row={formData || viewData}
            inmuebles={inmuebles}
            tcmmv={tcmmv || viewCalculo?.tasaBcv || 1}
            recibos={recibos}
            setFacturas={setFacturas}
            onClose={() => setIsDebtModalOpen(false)}
            onSuccess={async (_inms: any[], newMonths: number, summary: any) => {
              setFormData((prev: any) => prev ? ({ ...prev, MesesDeuda: newMonths, DeudaBs: summary?.totalGeneral ?? prev.DeudaBs }) : prev);
              setViewData((prev: any) => prev ? ({ ...prev, MesesDeuda: newMonths, DeudaBs: summary?.totalGeneral ?? prev.DeudaBs, _ts: Date.now() }) : prev);
              if (serverSearchTerm.trim().length > 0) {
                await handleServerSearch();
              }
            }}
          />
        )}

        {desvincularModal && (
          <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs z-[9999] flex items-center justify-center p-4">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md overflow-hidden border border-slate-200">
              <div className="bg-amber-50 border-b border-amber-200 px-5 py-4 flex items-center justify-between">
                <div>
                  <h3 className="font-black text-amber-900 text-base">↗ Desvincular Inmueble</h3>
                  <p className="text-xs text-amber-800 mt-0.5 font-medium">
                    {desvincularModal.codigo} · {desvincularModal.desc}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setDesvincularModal(null)}
                  className="text-slate-400 hover:text-slate-700 font-bold text-lg px-2 cursor-pointer"
                >
                  ×
                </button>
              </div>

              <div className="p-5 space-y-3.5">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    1) Cédula / RIF del nuevo titular *
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={desvincularModal.rif}
                      onChange={(e) => {
                        const v = e.target.value.toUpperCase();
                        setDesvincularModal(prev => prev ? { ...prev, rif: v, encontrado: false } : prev);
                      }}
                      onBlur={() => buscarTitularDesvincular(desvincularModal.rif)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          buscarTitularDesvincular(desvincularModal.rif);
                        }
                      }}
                      placeholder="Ej: J-507697428 o V-12345678"
                      className="flex-1 px-3 py-2 border border-slate-300 rounded-lg text-sm font-mono uppercase focus:ring-2 focus:ring-amber-400 outline-none"
                      autoFocus
                    />
                    <button
                      type="button"
                      onClick={() => buscarTitularDesvincular(desvincularModal.rif)}
                      disabled={desvincularModal.buscando || desvincularModal.rif.trim().length < 4}
                      className="px-3.5 py-2 bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold rounded-lg disabled:opacity-50 cursor-pointer whitespace-nowrap"
                    >
                      {desvincularModal.buscando ? 'Buscando...' : 'Buscar'}
                    </button>
                  </div>
                  {desvincularModal.encontrado && (
                    <p className="text-[11px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-md px-2.5 py-1 mt-1.5">
                      ✓ Ya está registrado en el sistema — datos cargados automáticamente
                    </p>
                  )}
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    2) Nombre o Razón Social *
                  </label>
                  <input
                    type="text"
                    value={desvincularModal.nombre}
                    onChange={(e) => setDesvincularModal(prev => prev ? { ...prev, nombre: e.target.value.toUpperCase() } : prev)}
                    placeholder="Ej: EMPRENDIMIENTO ABRIL SILVA"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm uppercase focus:ring-2 focus:ring-amber-400 outline-none"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">
                      3) Teléfono
                    </label>
                    <input
                      type="text"
                      value={desvincularModal.telefono}
                      onChange={(e) => setDesvincularModal(prev => prev ? { ...prev, telefono: e.target.value } : prev)}
                      placeholder="Ej: 0414-1234567"
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-amber-400 outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">
                      4) Correo Electrónico
                    </label>
                    <input
                      type="email"
                      value={desvincularModal.correo}
                      onChange={(e) => setDesvincularModal(prev => prev ? { ...prev, correo: e.target.value } : prev)}
                      placeholder="correo@ejemplo.com"
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-amber-400 outline-none"
                    />
                  </div>
                </div>

                <div className="bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 text-[11px] text-slate-600">
                  Se actualizará <strong>únicamente</strong> el inmueble <strong>{desvincularModal.codigo}</strong>. Los demás inmuebles de <strong>{formData?.Identidad}</strong> no serán afectados.
                </div>
              </div>

              <div className="bg-slate-50 border-t border-slate-200 px-5 py-3 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setDesvincularModal(null)}
                  disabled={desvincularModal.guardando}
                  className="px-4 py-2 text-slate-600 hover:bg-slate-200 rounded-lg font-bold text-xs cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  onClick={confirmarDesvincularActividad}
                  disabled={desvincularModal.guardando || !desvincularModal.rif.trim() || !desvincularModal.nombre.trim()}
                  className="px-5 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-lg font-bold text-xs disabled:opacity-50 cursor-pointer"
                >
                  {desvincularModal.guardando ? 'Guardando...' : 'Confirmar Desvinculación'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  const columns = [
    { 
      key: 'cod_cont', 
      header: 'Código',
      render: (row: any) => {
        const rawCodes = (row.CodCont || row.cod_cont || '').trim().split(/\s+/).filter(Boolean);
        const mainCode = rawCodes[0] || row.cod_cont || 'N/A';
        const otherCount = rawCodes.length - 1;
        const isCondo = Boolean(row.isCondominio || row.es_condominio);
        const isChild = Boolean(row.isCondoChild);

        return (
          <div className="flex flex-col">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="font-bold text-slate-800 tracking-tight">{mainCode}</span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setSelectedGestionCodigosRow(row);
                  setGestionCodigosModalOpen(true);
                }}
                className="text-[10px] font-bold text-slate-500 hover:text-emerald-700 bg-slate-100 hover:bg-emerald-50 border border-slate-200 hover:border-emerald-300 px-1.5 py-0.2 rounded transition-all inline-flex items-center gap-1 shadow-2xs"
                title="Ver y Gestionar todos los códigos / Quitar códigos a mano"
              >
                <Layers className="w-3 h-3 text-emerald-600" />
                <span>Gestionar</span>
              </button>
            </div>
            {isCondo && (
              <span 
                className="text-[10px] bg-purple-50 text-purple-700 font-bold px-1.5 py-0.5 rounded border border-purple-200 mt-0.5 inline-flex items-center gap-1 w-fit shadow-2xs"
                title={`Condominio con ${row.unidadesCount || row.cant_inmuebles || 1} locales/unidades registradas`}
              >
                🏢 {row.unidadesCount || row.cant_inmuebles || 1} locales
              </span>
            )}
            {isChild && (
              <span 
                className="text-[10px] bg-indigo-50 text-indigo-800 font-bold px-2 py-0.5 rounded border border-indigo-200 mt-1 inline-flex items-center gap-1 w-fit shadow-2xs"
                title={`Filial de: ${row.condominio_padre_nombre || row.condominio_padre_id}`}
              >
                🏢 Filial de {row.condominio_padre_id}
              </span>
            )}
            {row.isParentNormal && (
              <button 
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setSelectedGestionCodigosRow(row);
                  setGestionCodigosModalOpen(true);
                }}
                className="text-[10px] bg-emerald-50 text-emerald-700 hover:bg-emerald-100 font-bold px-1.5 py-0.5 rounded border border-emerald-200 mt-0.5 inline-flex items-center gap-1 w-fit shadow-2xs transition-colors cursor-pointer text-left"
                title={`Matriz de ${row.childNormalCount || 1} actividades vinculadas. Clic para gestionar códigos.`}
              >
                🏢 Matriz de {row.childNormalCount || 1} actividades ⚙️
              </button>
            )}
            {row.isChildNormal && (
              <span 
                className="text-[10px] bg-teal-50 text-teal-800 font-bold px-2 py-0.5 rounded border border-teal-200 mt-1 inline-flex items-center gap-1 w-fit shadow-2xs"
                title={`Sucursal de: ${row.padre_nombre || row.padre_id}`}
              >
                🏢 Sucursal de {row.padre_id}
              </span>
            )}
            {!isCondo && !row.isParentNormal && otherCount > 0 && (
              <button 
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setSelectedGestionCodigosRow(row);
                  setGestionCodigosModalOpen(true);
                }}
                className="text-[10px] bg-blue-50 text-blue-700 hover:bg-blue-100 font-semibold px-1.5 py-0.5 rounded border border-blue-200 mt-0.5 inline-block w-fit cursor-pointer shadow-2xs transition-colors text-left"
                title={`Inmuebles vinculados: ${rawCodes.join(', ')}. Clic para gestionar o quitar.`}
              >
                +{otherCount} {otherCount === 1 ? 'inmueble' : 'inmuebles'} ({rawCodes.slice(1, 3).join(', ')}{otherCount > 2 ? '...' : ''}) ⚙️
              </button>
            )}
          </div>
        );
      }
    },
    { key: 'Identidad', header: 'R.I.F. / Cédula' },
    {
      key: 'Contribuyente',
      header: 'Nombre / Razón Social',
      render: (row: any) => {
        const isCondo = Boolean(row.isCondominio || row.es_condominio);
        const isChild = Boolean(row.isCondoChild || row.condominio_padre_id);
        const padreNombre = row.condominio_padre_nombre || (inmuebles || []).find((i: any) => i.inmueble === row.condominio_padre_id || i.id === row.condominio_padre_id)?.contribuyente || null;
        const condosAsoc: Array<{ codigo: string; nombre: string; locales: string[] }> = Array.isArray(row.condominiosAsociados) && row.condominiosAsociados.length > 0
          ? row.condominiosAsociados
          : (isChild && row.condominio_padre_id ? [{ codigo: row.condominio_padre_id, nombre: padreNombre || row.condominio_padre_id, locales: [] }] : []);
        return (
          <div>
            <div className="font-medium text-slate-800 flex items-center gap-1.5 flex-wrap">
              <span>{row.Contribuyente}</span>
              {isCondo && (
                <span className="text-[10px] bg-purple-100 text-purple-800 font-bold px-2 py-0.5 rounded-full border border-purple-200">
                  Condominio Padre ({row.CodCont || row.cod_cont})
                </span>
              )}
            </div>
            {condosAsoc.length > 0 && (
              <div className="flex flex-col gap-1 mt-1">
                {condosAsoc.map((ca) => (
                  <a
                    key={ca.codigo}
                    href={`/admin/condominios/ficha?codigo=${encodeURIComponent(ca.codigo)}`}
                    onClick={e => e.stopPropagation()}
                    className="text-[11px] text-indigo-900 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 px-2 py-0.5 rounded-md font-semibold flex items-center gap-1.5 w-fit shadow-2xs transition-colors"
                    title={`Ir a la ficha del condominio ${ca.codigo}`}
                  >
                    <span>🏢 Pertenece al Condominio:</span>
                    <span className="font-extrabold text-indigo-950">{ca.nombre}</span>
                    <span className="font-mono text-[10px] text-white bg-indigo-700 px-1.5 py-0.2 rounded font-black">
                      {ca.codigo}
                    </span>
                    {ca.locales && ca.locales.length > 0 && (
                      <span className="font-mono text-[10px] text-indigo-700">
                        · Local(es): {ca.locales.join(', ')}
                      </span>
                    )}
                  </a>
                ))}
              </div>
            )}
          </div>
        );
      }
    },
    {
      key: 'FechaRegistro',
      header: 'Registro',
      render: (row: any) => {
        const fecha = row.FechaRegistro || row.created_at;
        if (!fecha) return <span className="text-[10px] text-slate-400">N/D</span>;
        const d = new Date(fecha);
        const now = new Date();
        const isNew = (now.getTime() - d.getTime()) < 30 * 24 * 60 * 60 * 1000;
        return (
          <div className="flex flex-col">
            <span className="text-[10px] text-slate-600">{d.toLocaleDateString('es-VE')}</span>
            {isNew && <span className="text-[9px] bg-emerald-100 text-emerald-700 font-bold px-1 rounded mt-0.5">NUEVO</span>}
          </div>
        );
      }
    },
    {
      key: 'Clasificacion',
      header: 'Clasificación',
      render: (row: any) => {
        const clase = row.Clasificacion || 'Residencial';
        const isChild = Boolean(row.isCondoChild);
        
        // Extraer las actividades correspondientes específicamente a ESTA fila/inmueble (y sus hijas activas si es matriz)
        const rowCodes = String(row.CodCont || row.cod_cont || row.inmueble || '').trim().split(/\s+/).filter(Boolean);
        const actividades = new Set<string>();
        
        const isExcludedState = (st: any) => {
          const s = String(st || '').toLowerCase().trim();
          return s === 'eliminado' || s === 'inactivo' || s === 'desactivado' || s === 'baja';
        };

        if (isExcludedState(row.Estado || row.estado)) {
          // Si la fila completa está eliminada/inactiva, no mostrar actividades
        } else if (isShowingServerResults && row.Actividad && row.Actividad !== 'No asignado' && row.Actividad !== 'No aplica' && row.Actividad !== 'N/A') {
          actividades.add(row.Actividad);
        } else if (rowCodes.length > 0 && inmuebles && inmuebles.length > 0) {
          const directInms = inmuebles.filter((i: any) => 
            rowCodes.includes(i.inmueble) && !isExcludedState(i.estado)
          );
          // Incluir también inmuebles hijos cuyo padre_id coincida con los códigos de esta fila y estén activos
          const childInms = inmuebles.filter((i: any) => 
            rowCodes.includes(i.padre_id) && !isExcludedState(i.estado)
          );
          [...directInms, ...childInms].forEach((i: any) => {
            const act = i.actividad_principal || i.Actividad || i.ActividadComercial;
            if (act && act !== 'No asignado' && act !== 'N/A') actividades.add(act);
          });

          // Solo hacer fallback si no se encontraron registros en el array global pero la fila no tiene ningún inmueble marcado como eliminado
          if (actividades.size === 0) {
            const anyEliminated = (inmuebles || []).some((i: any) => rowCodes.includes(i.inmueble) && isExcludedState(i.estado));
            if (!anyEliminated) {
              const rowAct = row.ActividadComercial || row.Actividad || row.actividad_principal;
              if (rowAct && rowAct !== 'No asignado' && rowAct !== 'N/A') {
                actividades.add(rowAct);
              }
            }
          }
        } else if (!isExcludedState(row.Estado || row.estado)) {
          const rowAct = row.ActividadComercial || row.Actividad || row.actividad_principal;
          if (rowAct && rowAct !== 'No asignado' && rowAct !== 'N/A') {
            actividades.add(rowAct);
          }
        }

        const actividadesArr = Array.from(actividades);

        return (
          <div className="flex flex-col">
            <span className={`text-xs font-semibold ${clase === 'Residencial' ? 'text-emerald-600' : 'text-blue-600'}`}>
              {clase} {isChild ? '(Filial)' : ''}
            </span>
            {actividadesArr.length > 0 ? (
              <div className="flex flex-col gap-0.5 mt-0.5">
                {actividadesArr.slice(0, 3).map((act, idx) => (
                  <span key={idx} className="text-[10px] text-slate-500 truncate max-w-[180px] bg-slate-50 border border-slate-100 rounded px-1 w-fit" title={act}>
                    • {act}
                  </span>
                ))}
                {actividadesArr.length > 3 && (
                  <span className="text-[9px] text-slate-400 italic">+{actividadesArr.length - 3} más...</span>
                )}
              </div>
            ) : (
              <span className="text-[10px] text-slate-500">{row.Actividad || 'No asignado'}</span>
            )}
            {isChild && (
              <div className="text-[9px] text-slate-500 mt-0.5">
                Aseo: <span className="text-blue-600 font-medium">Por Condominio (Oficina)</span>
                {row.MultaBs > 0 && <span className="text-amber-700 font-bold ml-1">• Multa: Bs. {row.MultaBs.toFixed(2)}</span>}
              </div>
            )}
          </div>
        );
      }
    },
    {
      key: 'Direccion',
      header: 'Dirección',
      render: (row: any) => (
        <div>
          <p className="text-[10px] text-slate-600 line-clamp-2 max-w-[200px]">{row.Direccion}</p>
          {row.coordenadas && (
            <a href={`https://www.google.com/maps?q=${row.coordenadas.lat},${row.coordenadas.lng}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[10px] text-blue-600 hover:underline mt-1 bg-blue-50 px-1.5 py-0.5 rounded border border-blue-100">
              <MapPin size={10} />
              Ver Mapa
            </a>
          )}
        </div>
      )
    },
    { key: 'Telefono', header: 'Teléfono' },
    { key: 'Correo', header: 'Correo Electrónico' },
    {
      key: 'actions',
      header: 'Acciones / Estatus',
      render: (row: any) => {
        const cleanIdent = (row.Identidad || '').replace(/-/g,'').toUpperCase();

        // 1. Facturas pendientes
        const pendFacturas = (recibos || []).filter((f: any) =>
          (f.identidad || '').replace(/-/g,'').toUpperCase() === cleanIdent &&
          ['Pendiente','Abonado','Por Verificar'].includes(f.estado)
        );
        const debtFacturasAmount = pendFacturas.reduce((s: number, f: any) => s + parseFloat(String(f.monto || '0').replace(/[^\d.]/g,'')), 0);

        // 2. Inmuebles asociados y verificación de mora en padrón
        const userInms = (inmuebles || []).filter((i: any) =>
          (i.identidad || '').replace(/-/g,'').toUpperCase() === cleanIdent && i.estado !== 'Eliminado'
        );
        const inmsConMora = userInms.filter((i: any) =>
          parseInt(String(i.meses_deuda || '0'), 10) > 0 ||
          parseFloat(String(i.deuda_mmv || '0')) > 0 ||
          parseFloat(String(i.deuda_congelada_bs || '0')) > 0
        );

        const hasDebt = pendFacturas.length > 0 || inmsConMora.length > 0;
        const totalMesesDeuda = inmsConMora.reduce((max: number, i: any) => Math.max(max, parseInt(String(i.meses_deuda || 0), 10) || 1), 0);
        const debtDesc = pendFacturas.length > 0
          ? `Deuda pendiente: Bs. ${debtFacturasAmount.toFixed(2)} (${pendFacturas.length} recibos)`
          : `Deuda pendiente: ${totalMesesDeuda} meses acumulados`;

        const hasAgreement = (convenios || []).some((conv: any) =>
          (conv.identidad || '').replace(/-/g,'').toUpperCase() === cleanIdent &&
          conv.estado === 'Al Día'
        );
        const isCondo = Boolean(row.isCondominio || row.es_condominio || (row.unidadesCount && row.unidadesCount > 1));

        return (
          <div className="flex gap-2 items-center">
            {isCondo && (
              <button 
                onClick={(e) => {
                  e.stopPropagation();
                  setSelectedCondominioModal({
                    id: row.id || 1,
                    nombre: row.Contribuyente,
                    identidad: row.Identidad,
                    codigoPadre: (row.CodCont || row.cod_cont || '').trim().split(/\s+/)[0]
                  });
                }}
                className="bg-indigo-50 text-indigo-700 hover:bg-indigo-100 p-1.5 rounded transition-colors"
                title={`Ver las ${row.unidadesCount || row.cant_inmuebles || ''} Unidades / Locales del Condominio`}
              >
                <Building className="w-4 h-4" />
              </button>
            )}
            <button 
              onClick={() => { setViewData(row); setIsViewModalOpen(true); }}
              className="bg-blue-50 text-blue-600 hover:bg-blue-100 p-1.5 rounded transition-colors"
              title="Ver Detalles"
            >
              <Eye className="w-4 h-4" />
            </button>
            <button 
              onClick={() => { setSelectedGestionCodigosRow(row); setGestionCodigosModalOpen(true); }}
              className="bg-emerald-50 text-emerald-700 hover:bg-emerald-100 p-1.5 rounded transition-colors"
              title="Gestionar Códigos / Inmuebles (Ver o quitar a mano)"
            >
              <Layers className="w-4 h-4" />
            </button>
            {row.isCondoChild || row.condominio_padre_id ? (
              <button 
                disabled
                className="bg-slate-100 text-slate-300 p-1.5 rounded cursor-not-allowed"
                title={`Unidad dentro de Condominio (${row.condominio_padre_id}). Debe editarse desde el módulo de Condominios.`}
              >
                <Lock className="w-4 h-4 text-slate-400" />
              </button>
            ) : (
              <button 
                onClick={() => handleEdit(row)}
                className="bg-slate-100 text-slate-600 hover:bg-slate-200 p-1.5 rounded transition-colors"
                title="Editar"
              >
                <Edit className="w-4 h-4" />
              </button>
            )}
            <button 
              onClick={() => { setSelectedDebtRow(row); setDebtModalOpen(true); }}
              className="bg-orange-50 text-orange-600 hover:bg-orange-100 p-1.5 rounded transition-colors"
              title="Ajustar Deuda"
            >
              <Calculator className="w-4 h-4" />
            </button>
            <button 
              onClick={() => { setSelectedMultaRow(row); setAsignarMultaModalOpen(true); }}
              className="bg-red-50 text-red-600 hover:bg-red-100 p-1.5 rounded transition-colors"
              title="Asignar Multa a Período Específico"
            >
              <ShieldAlert className="w-4 h-4" />
            </button>
            <button 
              onClick={() => { setSelectedExonerarRow(row); setExonerarModalOpen(true); }}
              className="bg-rose-50 text-rose-600 hover:bg-rose-100 p-1.5 rounded transition-colors"
              title="Eliminar / Exonerar Multas por Mes (Requiere clave dzara)"
            >
              <Percent className="w-4 h-4" />
            </button>
            {hasDebt ? (
              <button 
                className="bg-red-50 text-red-600 p-1.5 rounded cursor-default"
                title={debtDesc}
              >
                <DollarSign className="w-4 h-4" />
              </button>
            ) : (
              <button 
                onClick={(e) => {
                  e.stopPropagation();
                  const inmsList = String(row.CodCont || row.cod_cont || row.inmueble || '').trim().split(/\s+/).filter(Boolean);
                  const isMulti = inmsList.length > 1 || (row.CantidadInmuebles && parseInt(row.CantidadInmuebles) > 1) || 
                                       (row.Contribuyente && row.Contribuyente.toUpperCase().includes('CONDOMINIO'));
                  
                  if (isMulti) {
                    // Abrir modal para elegir el inmueble solvente específico
                    setViewData(row);
                    setIsViewModalOpen(true);
                  } else {
                    const singleInm = inmsList[0] || String(row.CodCont || row.cod_cont || row.inmueble || '').trim();
                    if (!singleInm) {
                      setViewData(row);
                      setIsViewModalOpen(true);
                      return;
                    }
                    generarSolvenciaIndividual(row, singleInm);
                  }
                }}
                className="bg-emerald-50 text-emerald-600 hover:bg-emerald-100 p-1.5 rounded transition-colors flex items-center gap-1"
                title="Descargar Solvencia"
              >
                <Download className="w-4 h-4" />
              </button>
            )}
            <button 
              className={`${hasAgreement ? 'bg-blue-50 text-blue-600 hover:bg-blue-100' : 'bg-slate-50 text-slate-400 cursor-default'} p-1.5 rounded transition-colors`}
              title={hasAgreement ? 'Tiene convenio activo' : 'Sin convenios'}
            >
              <Handshake className="w-4 h-4" />
            </button>
            <button
              onClick={() => handleDeactivate(row)}
              className="bg-amber-50 text-amber-600 hover:bg-amber-100 p-1.5 rounded transition-colors"
              title="Desactivar Contribuyente"
            >
              <Power className="w-4 h-4" />
            </button>
            <button
              onClick={() => handleDelete(row)}
              className="bg-red-50 text-red-600 hover:bg-red-100 p-1.5 rounded transition-colors"
              title="Eliminar Contribuyente"
            >
              <Trash2 className="w-4 h-4" /> <span>Eliminar</span>
            </button>
          </div>
        );
      }
    }
  ];

  const inactiveColumns = [
    { 
      key: 'cod_cont', 
      header: 'Código',
      render: (row: any) => {
        const rawCodes = (row.CodCont || row.cod_cont || '').trim().split(/\s+/).filter(Boolean);
        const mainCode = rawCodes[0] || row.cod_cont || 'N/A';
        const otherCount = rawCodes.length - 1;

        return (
          <div className="flex flex-col">
            <span className="font-bold text-slate-800 tracking-tight">{mainCode}</span>
            {otherCount > 0 && (
              <span 
                className="text-[10px] bg-slate-100 text-slate-700 font-semibold px-1.5 py-0.5 rounded border border-slate-200 mt-0.5 inline-block w-fit cursor-help shadow-2xs"
                title={`Inmuebles vinculados: ${rawCodes.join(', ')}`}
              >
                +{otherCount} {otherCount === 1 ? 'inmueble' : 'inmuebles'} ({rawCodes.slice(1, 3).join(', ')}{otherCount > 2 ? '...' : ''})
              </span>
            )}
          </div>
        );
      }
    },
    { key: 'Identidad', header: 'R.I.F. / Cédula' },
    { key: 'Contribuyente', header: 'Nombre / Razón Social' },
    {
      key: 'Estado',
      header: 'Estatus',
      render: (row: any) => (
        <span className={`px-2 py-1 rounded text-[10px] font-bold ${row.Estado === 'Eliminado' ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700'}`}>
          {row.Estado}
        </span>
      )
    },
    {
      key: 'Motivo',
      header: 'Motivo de Baja',
      render: (row: any) => {
        const auditLog = auditLogs?.find((log: any) => 
          (log.action === 'ELIMINAR_CONTRIBUYENTE' || log.action === 'DESACTIVAR_CONTRIBUYENTE') && 
          log.details.includes(row.Identidad)
        );
        let motivo = 'No registrado';
        if (auditLog) {
          try {
            const parsed = JSON.parse(auditLog.details);
            motivo = parsed.motivo || motivo;
          } catch(e) {}
        }
        return <p className="text-[10px] text-slate-600 italic max-w-[250px] line-clamp-3">{motivo}</p>;
      }
    },
    {
      key: 'acciones',
      header: 'Acciones',
      render: (row: any) => (
        <button
          onClick={() => handleReactivate(row)}
          className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold px-3 py-1.5 rounded-lg shadow-sm transition-all flex items-center gap-1.5"
          title="Reactivar y habilitar al contribuyente"
        >
          <CheckCircle className="w-3.5 h-3.5" /> Activar Contribuyente
        </button>
      )
    }
  ];

  return (
    <div className="space-y-6 max-w-[1600px] mx-auto p-6">
      <div className="flex items-center justify-between pb-4 border-b border-slate-200">
        <div className="flex items-center gap-2">
          <Users className="w-5 h-5 text-slate-700" />
          <h1 className="text-lg font-semibold text-slate-800 uppercase tracking-wide">
            Listado de Contribuyentes
          </h1>
          {(() => {
            const now = new Date();
            const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
            const newThisMonth = contribuyentes.filter((c: any) => {
              const fecha = c.FechaRegistro || c.created_at;
              if (!fecha) return false;
              return new Date(fecha) >= startOfMonth;
            }).length;
            if (newThisMonth > 0) return (
              <span className="bg-emerald-100 text-emerald-700 border border-emerald-300 text-xs font-bold px-2 py-0.5 rounded-full">
                +{newThisMonth} este mes
              </span>
            );
            return null;
          })()}
        </div>
        <div className="flex items-center gap-3">
          <button 
            onClick={handleSyncBD} 
            disabled={isSyncing}
            className="bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-300 px-4 py-2 rounded text-sm font-medium transition-colors flex items-center gap-2 shadow-sm disabled:opacity-50"
            title="Recargar datos frescos directamente desde la base de datos Supabase"
          >
            <RefreshCw className={`w-4 h-4 ${isSyncing ? 'animate-spin' : ''}`} /> 
            {isSyncing ? 'Sincronizando...' : 'Sincronizar BD'}
          </button>
          <button onClick={exportarExcelContribuyentes} className="bg-emerald-600 text-white hover:bg-emerald-700 px-4 py-2 rounded text-sm font-medium transition-colors flex items-center gap-2 shadow-sm">
            <Download className="w-4 h-4" /> Exportar a Excel
          </button>
          <button onClick={handleAdd} className="bg-slate-800 text-white hover:bg-slate-700 px-4 py-2 rounded text-sm font-medium transition-colors flex items-center gap-2 shadow-sm">
            <Plus className="w-4 h-4" /> Nuevo Registro
          </button>
        </div>
      </div>

      {/* Tabs y Filtros */}
      <div className="flex items-center justify-between border-b border-slate-200 mt-4">
        <div className="flex gap-4">
          <button
            onClick={() => setActiveTab('Activos')}
            className={`pb-2 px-2 text-sm font-semibold transition-colors border-b-2 ${activeTab === 'Activos' ? 'border-emerald-600 text-emerald-700' : 'border-transparent text-slate-500 hover:text-slate-700'}`}
          >
            Activos
          </button>
          <button
            onClick={() => setActiveTab('Inactivos')}
            className={`pb-2 px-2 text-sm font-semibold transition-colors border-b-2 ${activeTab === 'Inactivos' ? 'border-rose-600 text-rose-700' : 'border-transparent text-slate-500 hover:text-slate-700'}`}
          >
            Usuarios Inactivos / Eliminados
          </button>
          <button
            id="tab-huerfanos"
            onClick={() => setActiveTab('Huerfanos')}
            className={`pb-2 px-2 text-sm font-semibold transition-colors border-b-2 ${activeTab === 'Huerfanos' ? 'border-amber-500 text-amber-700' : 'border-transparent text-slate-500 hover:text-slate-700'}`}
          >
            Huérfanos (SIGYR)
          </button>
        </div>
        
        <div className="flex items-center gap-4 mb-2 flex-wrap">
          {(() => {
            const MESES_NOMBRES_FILTRO = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
            const monthCounts = new Map<string, number>();
            const baseList = isShowingServerResults ? serverResults : contribuyentes;
            baseList.forEach((c: any) => {
              if (activeTab === 'Activos' && (c.Estado === 'Eliminado' || c.Estado === 'Inactivo')) return;
              if (activeTab === 'Inactivos' && c.Estado !== 'Eliminado' && c.Estado !== 'Inactivo') return;
              const rawF = c.FechaRegistro || c.created_at;
              if (!rawF) return;
              const d = new Date(rawF);
              const ym = !isNaN(d.getTime())
                ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
                : String(rawF).slice(0, 7);
              if (/^\d{4}-\d{2}$/.test(ym)) {
                monthCounts.set(ym, (monthCounts.get(ym) || 0) + 1);
              }
            });
            const sortedMonths = Array.from(monthCounts.keys()).sort((a, b) => b.localeCompare(a));
            return (
              <div className="flex items-center gap-2 bg-emerald-50/80 border border-emerald-200 px-3 py-1 rounded-lg">
                <span className="text-xs font-bold text-emerald-900 whitespace-nowrap">📅 Mes de Registro:</span>
                <select
                  value={selectedMonthFilter}
                  onChange={(e) => setSelectedMonthFilter(e.target.value)}
                  className="text-xs font-semibold text-emerald-950 bg-white border border-emerald-300 rounded px-2 py-1 outline-none focus:ring-1 focus:ring-emerald-500 cursor-pointer"
                >
                  <option value="ALL">Todos los meses</option>
                  {sortedMonths.map((ym) => {
                    const [yr, mo] = ym.split('-');
                    const mIdx = parseInt(mo, 10) - 1;
                    const label = `${MESES_NOMBRES_FILTRO[mIdx] || mo} ${yr} (${monthCounts.get(ym)})`;
                    return <option key={ym} value={ym}>{label}</option>;
                  })}
                </select>
                {selectedMonthFilter !== 'ALL' && (
                  <button
                    type="button"
                    onClick={() => setSelectedMonthFilter('ALL')}
                    className="text-[10px] font-bold text-emerald-700 hover:text-emerald-900 underline cursor-pointer"
                  >
                    Limpiar
                  </button>
                )}
              </div>
            );
          })()}
          <div className="flex items-center gap-2">
            <input 
              type="checkbox" 
              id="showNotesToggle"
              checked={showWithNotes}
              onChange={(e) => setShowWithNotes(e.target.checked)}
              className="rounded border-amber-300 text-amber-600 focus:ring-amber-500 w-4 h-4 cursor-pointer"
            />
            <label htmlFor="showNotesToggle" className="text-sm font-medium text-amber-700 cursor-pointer select-none flex items-center gap-1">
              Solo mostrar con Notas Históricas
            </label>
          </div>

          <div className="flex items-center gap-2 bg-indigo-50/70 border border-indigo-200/80 px-3 py-1 rounded-lg">
            <input 
              type="checkbox" 
              id="groupCondoToggle"
              checked={groupCondoChildren}
              onChange={(e) => setGroupCondoChildren(e.target.checked)}
              className="rounded border-indigo-400 text-indigo-600 focus:ring-indigo-500 w-4 h-4 cursor-pointer"
            />
            <label htmlFor="groupCondoToggle" className="text-xs font-semibold text-indigo-900 cursor-pointer select-none flex items-center gap-1.5">
              <span>🏢 Agrupar filiales en Condominio Padre</span>
              <span className="text-[10px] bg-indigo-100 text-indigo-700 px-1.5 py-0.5 rounded font-mono">
                {groupCondoChildren ? 'Ocultando locales hijos' : 'Mostrando todo'}
              </span>
            </label>
          </div>
        </div>
      </div>

      {activeTab === 'Huerfanos' ? (
        <div className="mt-4"><HuerfanosPanel /></div>
      ) : (<>
      {/* Buscador de Inmuebles y Contribuyentes en BD */}
      <div className="bg-slate-50 border border-slate-200 p-3 rounded-xl flex flex-wrap items-center justify-between gap-3 shadow-xs">
        <div className="flex items-center gap-2 flex-1 min-w-[280px]">
          <div className="relative flex-1">
            <input
              type="text"
              value={serverSearchTerm}
              onChange={(e) => {
                setServerSearchTerm(e.target.value);
                if (!e.target.value.trim()) {
                  setIsShowingServerResults(false);
                  setCondoSearchNotice([]);
                }
              }}
              onKeyDown={(e) => e.key === 'Enter' && handleServerSearch()}
              placeholder="Buscar directamente en la BD por Código de Inmueble (ej. URB004206), Cédula/RIF o Razón Social..."
              className="w-full pl-9 pr-4 py-2 bg-white border border-slate-300 rounded-lg text-xs md:text-sm text-slate-800 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500 shadow-2xs"
            />
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
          </div>
          <button
            onClick={handleServerSearch}
            disabled={isSearchingServer || !serverSearchTerm.trim()}
            className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs md:text-sm font-semibold transition-colors disabled:opacity-50 flex items-center gap-1.5 shadow-xs cursor-pointer"
          >
            {isSearchingServer ? (
              <RefreshCw className="w-4 h-4 animate-spin" />
            ) : (
              <Search className="w-4 h-4" />
            )}
            <span>Buscar en BD</span>
          </button>
          {isShowingServerResults && (
            <button
              onClick={() => {
                setIsShowingServerResults(false);
                setServerSearchTerm('');
                setCondoSearchNotice([]);
                setTableSearchTerm('');
                setSearchResetCounter(prev => prev + 1);
              }}
              className="px-3 py-2 bg-slate-200 hover:bg-slate-300 text-slate-700 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
            >
              Ver todos ({contribuyentes.length})
            </button>
          )}
        </div>
        {isShowingServerResults && (
          <span className="text-xs bg-emerald-100 text-emerald-800 font-semibold px-2.5 py-1 rounded-full border border-emerald-200">
            {serverResults.length} {serverResults.length === 1 ? 'resultado encontrado' : 'resultados encontrados'} en la BD
          </span>
        )}
      </div>

      {/* AVISO AUTOMÁTICO DE CONDOMINIO(S) ASOCIADO(S) */}
      {condoSearchNotice.length > 0 && (
        <div className="bg-indigo-50 border-2 border-indigo-300 rounded-xl p-4 shadow-sm space-y-2.5">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div className="flex items-center gap-2 text-indigo-950 font-extrabold text-xs md:text-sm">
              <Building2 className="w-5 h-5 text-indigo-700 shrink-0" />
              <span>
                {condoSearchNotice.some(c => c.esMatrizDirecta)
                  ? `🏢 AVISO: El código / RIF buscado corresponde a un Condominio registrado`
                  : condoSearchNotice.length === 1
                  ? `🏢 AVISO: Este contribuyente / código pertenece o tiene local(es) asociado(s) al Condominio ${condoSearchNotice[0].condominioCodigo}`
                  : `🏢 AVISO: Este contribuyente tiene locales asociados a ${condoSearchNotice.length} Condominios (${condoSearchNotice.map(c => c.condominioCodigo).join(', ')})`}
              </span>
            </div>
            <a
              href="/admin/condominios"
              className="text-[11px] font-bold text-indigo-700 hover:text-indigo-900 underline"
            >
              Ir al Módulo de Condominios →
            </a>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            {condoSearchNotice.map((cn) => (
              <div
                key={cn.condominioCodigo}
                className="bg-white border border-indigo-200 rounded-lg p-3 flex flex-col justify-between gap-2 shadow-2xs"
              >
                <div className="space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="bg-indigo-700 text-white font-mono font-black text-xs px-2.5 py-0.5 rounded shadow-2xs">
                      Código Condominio: {cn.condominioCodigo}
                    </span>
                    <span className="font-bold text-xs text-slate-900">
                      {cn.condominioNombre}
                    </span>
                    {cn.condominioRif && (
                      <span className="font-mono text-[11px] text-slate-500">
                        ({cn.condominioRif})
                      </span>
                    )}
                  </div>
                  {cn.locales.length > 0 ? (
                    <div className="text-[11px] text-slate-700 pt-1">
                      <span className="font-bold text-indigo-900">
                        Local(es) asociado(s) ({cn.locales.length}):{' '}
                      </span>
                      <span className="font-mono">
                        {cn.locales
                          .slice(0, 8)
                          .map(l => `${l.codigo}${l.numero ? ` (Loc. ${l.numero})` : ''}`)
                          .join(', ')}
                        {cn.locales.length > 8 ? ` y ${cn.locales.length - 8} más...` : ''}
                      </span>
                    </div>
                  ) : (
                    <div className="text-[11px] text-indigo-800 font-medium pt-0.5">
                      Código principal / matriz del condominio.
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2 pt-1">
                  <a
                    href={`/admin/condominios/ficha?codigo=${encodeURIComponent(cn.condominioCodigo)}`}
                    className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-bold transition-colors inline-flex items-center gap-1.5 shadow-2xs"
                  >
                    <Building className="w-3.5 h-3.5" />
                    <span>Ver Ficha Condominio ({cn.condominioCodigo}) ↗</span>
                  </a>
                  <a
                    href={`/admin/condominios/caja?codigo=${encodeURIComponent(cn.condominioCodigo)}`}
                    className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold transition-colors inline-flex items-center gap-1.5 shadow-2xs"
                  >
                    <DollarSign className="w-3.5 h-3.5" />
                    <span>Caja Condominios ↗</span>
                  </a>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="bg-white rounded border border-slate-200 shadow-sm mt-4 overflow-hidden">
        <DataTable
          data={filteredContribuyentes}
          columns={activeTab === 'Activos' ? columns : inactiveColumns}
          itemsPerPage={15}
          onSearchChange={(term) => setTableSearchTerm(term)}
          resetSearchTrigger={searchResetCounter}
        />
      </div>
      </>)}

      {/* Modal Ejecutivo de Detalles del Contribuyente */}
      <DetallesContribuyenteModal
        isOpen={isViewModalOpen}
        onClose={() => setIsViewModalOpen(false)}
        viewData={viewData}
        inmueblesGlobal={inmuebles}
        recibosGlobal={recibos}
        conveniosGlobal={convenios}
        tcmmv={tcmmv || 1}
        bcvRate={bcvRate ? parseMontoVE(bcvRate) : (tcmmv || 1)}
        economicActivitiesBase={economicActivitiesBase}
        onImprimirEstadoDeCuenta={imprimirEstadoDeCuenta}
        onGenerarSolvencia={(row, targetInmueble) => generarSolvenciaIndividual(row, targetInmueble || 'general')}
        onEdit={handleEdit}
        onAjustarDeuda={(row) => { setSelectedDebtRow(row); setDebtModalOpen(true); }}
        onExonerarMultas={(row) => { setSelectedExonerarRow(row); setExonerarModalOpen(true); }}
        onAsignarMulta={(row) => { setSelectedMultaRow(row); setAsignarMultaModalOpen(true); }}
        onDeleteFactura={handleDeleteFactura}
        onRefresh={async () => {
          if (viewData?.Identidad) {
            await refreshUserData(viewData.Identidad);
          }
          await refreshData();
        }}
      />

      {/* Modal para Gestión de Códigos e Inmuebles (Ver y Quitar a Mano) */}
      <GestionCodigosModal
        isOpen={gestionCodigosModalOpen}
        onClose={() => {
          setGestionCodigosModalOpen(false);
          setSelectedGestionCodigosRow(null);
        }}
        contribuyente={selectedGestionCodigosRow}
        inmueblesGlobal={inmuebles}
        tcmmv={tcmmv || 1}
        onRefresh={async () => {
          const rawId = selectedGestionCodigosRow?.Identidad || selectedGestionCodigosRow?.identidad;
          if (rawId && refreshUserData) {
            await refreshUserData(rawId);
          }
          await refreshData(true);
        }}
      />

      {/* Modal Ajuste Deuda */}
      {debtModalOpen && selectedDebtRow && (
        <DebtAdjustmentModal
          row={selectedDebtRow}
          inmuebles={inmuebles}
          tcmmv={tcmmv || viewCalculo?.tasaBcv || 1}
          recibos={recibos}
          setFacturas={setFacturas}
          onClose={() => setDebtModalOpen(false)}
          onSuccess={async (_inms: any[], newMonths: number, summary: any) => {
            setViewData((prev: any) => prev ? ({ ...prev, MesesDeuda: newMonths, DeudaBs: summary?.totalGeneral ?? prev.DeudaBs, _ts: Date.now() }) : prev);
            if (serverSearchTerm.trim().length > 0) {
              await handleServerSearch();
            }
          }}
        />
      )}

      {/* Modal Eliminar / Exonerar Multas por Mes */}
      {exonerarModalOpen && selectedExonerarRow && (
        <EliminarMultaModal
          row={selectedExonerarRow}
          inmuebles={inmuebles}
          tcmmv={tcmmv || viewCalculo?.tasaBcv || 1}
          recibos={recibos}
          onClose={() => setExonerarModalOpen(false)}
          onSuccess={async () => {
            const rawId = selectedExonerarRow?.Identidad || selectedExonerarRow?.identidad;
            if (rawId && refreshUserData) {
              await refreshUserData(rawId);
            }
            await refreshData(true);
            setViewData((prev: any) => prev ? ({ ...prev, _ts: Date.now() }) : null);
          }}
        />
      )}

      {/* Modal Asignar Multa por Período */}
      {asignarMultaModalOpen && selectedMultaRow && (
        <AsignarMultaModal
          row={selectedMultaRow}
          inmuebles={inmuebles}
          tcmmv={tcmmv || viewCalculo?.tasaBcv || 1}
          onClose={() => setAsignarMultaModalOpen(false)}
          onSuccess={async () => {
            const rawId = selectedMultaRow?.Identidad || selectedMultaRow?.identidad;
            if (rawId && refreshUserData) {
              await refreshUserData(rawId);
            }
            await refreshData(true);
            setViewData((prev: any) => prev ? ({ ...prev, _ts: Date.now() }) : null);
          }}
        />
      )}

      {/* Action Modal (Anular/Reversar) */}
      {actionModal && (
        <div className="fixed inset-0 z-[60] bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md overflow-hidden">
            <div className={`px-6 py-4 border-b flex items-center justify-between ${actionModal.type === 'Anular' ? 'bg-red-50 border-red-100' : 'bg-orange-50 border-orange-100'}`}>
              <h2 className={`text-lg font-bold ${actionModal.type === 'Anular' ? 'text-red-800' : 'text-orange-800'}`}>
                {actionModal.type} Recibo
              </h2>
              <button onClick={() => setActionModal(null)} className="text-slate-400 hover:text-slate-600"><X className="w-5 h-5" /></button>
            </div>
            <div className="p-6">
              <p className="text-sm text-slate-600 mb-4">
                Está a punto de <strong>{actionModal.type.toLowerCase()}</strong> la recibo <span className="font-bold">{actionModal.recibo.referencia}</span>. 
                Por favor, indique el motivo. <span className="text-red-600 font-bold">* Obligatorio</span>
              </p>
              
              <textarea
                value={actionNota}
                onChange={e => setActionNota(e.target.value)}
                placeholder="Ej. Error en la emisión, pago duplicado..."
                className="w-full border border-slate-300 rounded-lg p-3 text-sm focus:ring-2 focus:ring-slate-500 min-h-[100px] outline-none"
              ></textarea>
              
              <div className="mt-6 flex justify-end gap-3">
                <button 
                  onClick={() => setActionModal(null)}
                  className="px-4 py-2 text-slate-600 hover:bg-slate-100 rounded-lg font-medium text-sm transition-colors"
                >
                  Cancelar
                </button>
                <button 
                  onClick={handleActionSubmit}
                  disabled={isProcessingAction || !actionNota.trim()}
                  className={`px-6 py-2 text-white rounded-lg font-medium text-sm transition-colors disabled:opacity-50 ${actionModal.type === 'Anular' ? 'bg-red-600 hover:bg-red-700' : 'bg-orange-600 hover:bg-orange-700'}`}
                >
                  {isProcessingAction ? 'Procesando...' : `Confirmar ${actionModal.type}`}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Status Modal (Eliminar/Desactivar) */}
      {statusModal && (
        <div className="fixed inset-0 z-[60] bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md overflow-hidden">
            <div className={`px-6 py-4 border-b flex items-center justify-between ${statusModal.type === 'Eliminar' ? 'bg-red-50 border-red-100' : 'bg-amber-50 border-amber-100'}`}>
              <h2 className={`text-lg font-bold ${statusModal.type === 'Eliminar' ? 'text-red-800' : 'text-amber-800'}`}>
                {statusModal.type} Contribuyente
              </h2>
              <button onClick={() => setStatusModal(null)} className="text-slate-400 hover:text-slate-600"><X className="w-5 h-5" /></button>
            </div>
            <div className="p-6">
              <p className="text-sm text-slate-600 mb-4">
                Está a punto de <strong>{statusModal.type.toLowerCase()}</strong>{' '}
                {(statusModal.row.CodCont || statusModal.row.cod_cont || statusModal.row.inmueble) && !/^(pendiente|n\/?a|sin\s*c[oó]digo|nuevo)$/i.test(String(statusModal.row.CodCont || statusModal.row.cod_cont || statusModal.row.inmueble).trim().split(/\s+/)[0]) ? (
                  <>el inmueble <span className="font-bold text-slate-800">{String(statusModal.row.CodCont || statusModal.row.cod_cont || statusModal.row.inmueble).trim().split(/\s+/)[0]}</span> del contribuyente </>
                ) : (
                  <>al contribuyente </>
                )}
                <span className="font-bold">{statusModal.row.Contribuyente}</span>. 
                Por favor, indique el motivo de esta acción. <span className="text-red-600 font-bold">* Obligatorio</span>
              </p>
              
              <textarea
                value={statusNota}
                onChange={e => setStatusNota(e.target.value)}
                placeholder="Ej. Cese de actividades, registro duplicado, orden de Alcaldía..."
                className="w-full border border-slate-300 rounded-lg p-3 text-sm focus:ring-2 focus:ring-slate-500 min-h-[100px] outline-none"
              ></textarea>
              
              <div className="mt-6 flex justify-end gap-3">
                <button 
                  onClick={() => setStatusModal(null)}
                  className="px-4 py-2 text-slate-600 hover:bg-slate-100 rounded-lg font-medium text-sm transition-colors"
                >
                  Cancelar
                </button>
                <button 
                  onClick={handleStatusSubmit}
                  disabled={isProcessingStatus || statusNota.trim().length < 3}
                  className={`px-6 py-2 text-white rounded-lg font-medium text-sm transition-colors disabled:opacity-50 ${statusModal.type === 'Eliminar' ? 'bg-red-600 hover:bg-red-700' : 'bg-amber-600 hover:bg-amber-700'}`}
                >
                  {isProcessingStatus ? 'Procesando...' : `Confirmar`}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {selectedCondominioModal && (
        <UnidadesModal
          onClose={() => setSelectedCondominioModal(null)}
          condominioId={typeof selectedCondominioModal.id === 'number' ? selectedCondominioModal.id : 1}
          condominioNombre={selectedCondominioModal.nombre}
          condominioIdentidad={selectedCondominioModal.identidad}
          condominioCodigoPadre={selectedCondominioModal.codigoPadre}
        />
      )}
    </div>
  );
}

export default function ContribuyentesPage() {
  return (
    <Suspense fallback={<div className="p-8 text-center text-slate-500">Cargando...</div>}>
      <ContribuyentesPageContent />
    </Suspense>
  );
}




