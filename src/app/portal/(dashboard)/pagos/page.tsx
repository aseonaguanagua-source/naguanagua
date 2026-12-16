'use client';
import { useState, useEffect, useMemo } from 'react';
import { 
  CreditCard, FileText, Upload, Send, Building, CheckSquare, 
  AlertCircle, CheckCircle2, MapPin, ArrowRightLeft, Store, 
  ChevronDown, ChevronUp, CheckSquare2, Square, Sparkles, ShieldCheck, Lock, Plus, Trash2
} from 'lucide-react';
import { useAppContext } from '@/store/AppContext';
import { supabase } from '@/lib/supabase';
import { formatBs } from '@/lib/formatCurrency';
import { isResidencialInm, isTerrenoInm, calcularMensualidad, isCondominioPagoIndividual } from '@/lib/calculos';
import { calcularDeudaInmueble, porMesConRetencion, esUltimoMesHist, reglaCobroInmueble, r2 } from '@/lib/deudaMensual';
import DeudaCondominiosPortal from '@/components/DeudaCondominiosPortal';
import { construirRecibosContribuyente, desgloseReciboCM } from '@/lib/recibosContribuyente';
import { getIdentidadVariants, getIdentidadVariantsExact } from '@/lib/formatters';
import { clusterInmueblesByLocal, formatActividad } from '@/lib/cajaHelpers';
import { LISTA_BANCOS } from '@/lib/bancos';
import ComprobantePickerWithCamera from '@/components/portal/ComprobantePickerWithCamera';

type Metodo = 'transferencia' | 'saldo_a_favor' | '';

interface ReciboItem {
  id: string;
  dbId: any;
  referencia: string;
  concepto: string;
  inmId: string;
  actividad: string;
  tipoInm: string;
  monto: number;
  emision?: string;
  monthKey: string;
  bloqueadoCondominio?: boolean;
}

interface ConvenioItem {
  id: string;
  dbId: any;
  concepto: string;
  monto: number;
}

interface TransferenciaAgregadaItem {
  id: string;
  bancoDestino: string;
  bancoOrigen: string;
  referencia: string;
  monto: number;
  fecha: string;
  comprobante: File;
}

const MESES = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
];

const parseYearMonthSafe = (dStr?: string): { year: number; monthIdx: number } | null => {
  if (!dStr) return null;
  const s = String(dStr).trim();
  // Si es 'YYYY-MM' o 'YYYY-MM-DD' (o medianoche UTC T00:00), extraer año y mes directo sin desfase UTC-4
  const mDirect = s.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2}(?:T00:00(?::00(?:\.\d+)?)?(?:Z|\+00:00)?)?)?$/i);
  if (mDirect) {
    const yr = parseInt(mDirect[1], 10);
    const mo = parseInt(mDirect[2], 10) - 1;
    if (yr > 1900 && mo >= 0 && mo < 12) return { year: yr, monthIdx: mo };
  }
  const d = new Date(s);
  if (!isNaN(d.getTime())) {
    return { year: d.getFullYear(), monthIdx: d.getMonth() };
  }
  return null;
};

const getMonthLabel = (dStr?: string) => {
  if (!dStr) return 'Período';
  const ym = parseYearMonthSafe(dStr);
  if (ym) {
    return `${MESES[ym.monthIdx]} ${ym.year}`.toUpperCase();
  }
  return dStr;
};

export default function DondePagarPage() {
  const [metodo, setMetodo] = useState<Metodo>('');
  const [bloqueadoPorCondominio, setBloqueadoPorCondominio] = useState(false);
  const [reglasCobro, setReglasCobro] = useState<Record<string, 'completo' | 'solo_multa'>>({});
  const [formData, setFormData] = useState({
    bancoDestino: 'BANCAMIGA - 0172 - 0717',
    bancoOrigen: '',
    referencia: '',
    monto: '',
    fecha: '',
    comprobante: null as File | null
  });
  const [transferenciasAgregadas, setTransferenciasAgregadas] = useState<TransferenciaAgregadaItem[]>([]);
  const [montoEditadoManual, setMontoEditadoManual] = useState(false);
  
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [result, setResult] = useState<{type: 'success' | 'approved' | 'error', msg: string} | null>(null);

  const { tcmmv: contextTcmmv } = useAppContext();
  const [tcmmv, setTcmmv] = useState<number>(0);
  const [tasaCongeladaPortal, setTasaCongeladaPortal] = useState<any>(null);

  // Datos reales sincronizados
  const [userInms, setUserInms] = useState<any[]>([]);
  const [condoNames, setCondoNames] = useState<Record<string, string>>({});
  const [portalDoc, setPortalDoc] = useState('');
  useEffect(() => { setPortalDoc(localStorage.getItem('portal_doc') || ''); }, []);
  const [rawRecibos, setRawRecibos] = useState<any[]>([]);
  const [conveniosData, setConveniosData] = useState<ConvenioItem[]>([]);
  const [pagosPorVerificar, setPagosPorVerificar] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  // Selección de pagos
  const [selectedReceiptRefs, setSelectedReceiptRefs] = useState<string[]>([]);
  const [selectedConvenioIds, setSelectedConvenioIds] = useState<string[]>([]);
  // Servicios Especiales / Extraordinarios pendientes (se pagan junto con el aseo)
  const [serviciosPend, setServiciosPend] = useState<any[]>([]);
  const [selectedServicios, setSelectedServicios] = useState<string[]>([]);
  const [expandedLocals, setExpandedLocals] = useState<Record<string, boolean>>({});
  // Notas de Crédito / Saldo a Favor vigentes por inmueble (fuente única: tabla `documentos`, sin duplicados)
  const [notasCreditoVigentes, setNotasCreditoVigentes] = useState<any[]>([]);
  const [usarNotaPorLocal, setUsarNotaPorLocal] = useState<Record<string, boolean>>({});

  const fetchNotasCreditoVigentes = async (docIdent: string, inmsList: any[]) => {
    const cleanDoc = String(docIdent || '').trim();
    const inmIdents = (inmsList || [])
      .map((i: any) => String(i?.identidad || '').trim())
      .filter(Boolean);
    const primaryIdent = inmIdents[0] || cleanDoc;
    if (!cleanDoc && !primaryIdent) {
      setNotasCreditoVigentes([]);
      return;
    }
    try {
      const allIdents = Array.from(new Set([cleanDoc, ...inmIdents].filter(Boolean)));
      const variants = allIdents.flatMap(id => getIdentidadVariantsExact(id));
      const inmCodes = (inmsList || [])
        .map((i: any) => String(i?.inmueble || '').trim().toUpperCase())
        .filter(Boolean);
      const identTargets = Array.from(new Set([...variants, ...allIdents.map(s => s.toUpperCase()), ...inmCodes].filter(Boolean)));

      const seenDocIds = new Set<string>();
      const deduped: any[] = [];
      const pushUniqueDoc = (d: any) => {
        if (!d?.id || seenDocIds.has(String(d.id))) return;
        const st = String(d?.estado || 'Vigente').trim();
        if (['Anulada', 'Anulado', 'Consumida', 'Usada', 'Aplicada'].includes(st)) return;
        let det: any = {};
        try { det = typeof d.detalles === 'string' ? JSON.parse(d.detalles) : (d.detalles || {}); } catch {}
        const monto = parseFloat(String(det?.monto_bs ?? det?.monto ?? 0)) || 0;
        if (monto <= 0.01) return;
        seenDocIds.add(String(d.id));
        deduped.push({ ...d, estado: 'Vigente', detalles: det });
      };

      // 1. Consultar endpoint con service_role (evita bloqueos RLS y busca también en detalles->>codigo_inmueble)
      const codigosToQuery = inmCodes.length > 0 ? inmCodes : [''];
      await Promise.all(
        codigosToQuery.slice(0, 8).map(async (cod) => {
          try {
            const res = await fetch(
              `/api/admin/documentos/listar-notas-credito?identidad=${encodeURIComponent(primaryIdent)}&codigo=${encodeURIComponent(cod)}`,
              { cache: 'no-store' }
            );
            if (res.ok) {
              const json = await res.json();
              (json?.notas || []).forEach(pushUniqueDoc);
            }
          } catch {}
        })
      );

      // 2. Respaldo directo en tabla documentos
      if (identTargets.length > 0) {
        const { data: docsNC, error: errNC } = await supabase
          .from('documentos')
          .select('id, identidad, contribuyente, tipo, estado, detalles, created_at')
          .in('tipo', ['Nota de Credito', 'Nota de Crédito', 'Saldo a Favor', 'nota_de_credito'])
          .eq('estado', 'Vigente')
          .in('identidad', identTargets);

        if (errNC) {
          console.error('Error cargando notas de crédito vigentes:', errNC);
        }
        (docsNC || []).forEach(pushUniqueDoc);
      }

      // 3. Únicamente las Notas de Crédito con estado 'Vigente' en `documentos` son la fuente autoritativa.
      // No sintetizar notas desde `inmuebles.saldo_favor_bs` para evitar saldos fantasma o multiplicados (2x/4x).
      setNotasCreditoVigentes(deduped);
    } catch (e) {
      console.warn('Error consultando notas de crédito vigentes en portal:', e);
    }
  };

  // 1. Obtener tasa BCV oficial
  useEffect(() => {
    fetch('/api/bcv')
      .then(r => r.json())
      .then(d => { if (d?.tcmmv) setTcmmv(d.tcmmv); })
      .catch(() => { if (contextTcmmv) setTcmmv(contextTcmmv); });
  }, [contextTcmmv]);

  // 2. Cargar pagos por verificar (para bloquear recibos en verificación)
  const fetchPagos = async () => {
    const portalDoc = localStorage.getItem('portal_doc') || '';
    if (!portalDoc) return;
    const variants = getIdentidadVariants(portalDoc);
    const orFilter = variants.map(v => `identidad.eq.${v}`).join(',');
    const { data } = await supabase.from('pagos_reportados')
      .select('referencia, monto, detalles')
      .or(orFilter)
      .eq('estado', 'Por Verificar');
    setPagosPorVerificar(data || []);
  };

  useEffect(() => {
    fetchPagos();
  }, []);

  // 3. Cargar inmuebles, facturas y convenios directamente desde Supabase
  useEffect(() => {
    const fetchUserData = async () => {
      setLoading(true);
      try {
        const portalDoc = localStorage.getItem('portal_doc') || '';
        if (!portalDoc) {
          setLoading(false);
          return;
        }

        // Coincidencia exacta de prefijo (V con V, J con J, G con G)
        const variants = getIdentidadVariantsExact(portalDoc);
        const orFilter = variants.map(v => `identidad.eq.${v}`).join(',');
        const portalCodigo = typeof window !== 'undefined' ? (localStorage.getItem('portal_codigo') || '') : '';
        const isCondoMasterSession = typeof window !== 'undefined' && sessionStorage.getItem('portal_condo_key') === 'Sehile18-';

        // 0. Verificar si la sesión es de un Condominio Matriz (priorizando el código exacto de la sesión si comparten RIF)
        const orCondoMatriz = [orFilter, ...(portalCodigo ? [`codigo.eq.${portalCodigo}`] : [])].filter(Boolean).join(',');
        const { data: ownCondoRows } = await supabase
          .from('condominios')
          .select('id, codigo, nombre, identidad, tipo, modalidad, cant_declarada')
          .neq('estado', 'Eliminado')
          .or(orCondoMatriz)
          .limit(10);
        const ownCondoRow = (ownCondoRows && ownCondoRows.length > 0)
          ? (ownCondoRows.find((r: any) => portalCodigo && String(r.codigo || '').toUpperCase() === portalCodigo.toUpperCase()) || ownCondoRows[0])
          : null;

        // A. Inmuebles y facturas pendientes
        const { data: inmsDB } = await supabase.from('inmuebles').select('*').or(orFilter);
        const codigoExclusivo = typeof window !== 'undefined' ? (localStorage.getItem('portal_codigo_exclusivo') || '').trim().toUpperCase() : '';
        // Consultar también unidades de condominios asociadas a esta identidad
        const { data: condoUnits } = codigoExclusivo
          ? { data: [] as any[] }
          : await supabase.from('condominio_unidades').select('inmueble, multa_meses, condominios!inner(codigo, nombre)').neq('estado', 'Eliminada').or(orFilter);
        let allInms = [...(inmsDB || [])];
        if (condoUnits && condoUnits.length > 0) {
          const condoCodes = condoUnits.map(u => u.inmueble).filter(Boolean);
          const condoParentMap = new Map<string, string>();
          condoUnits.forEach((u: any) => {
            const c = String(u.inmueble || '').trim().toUpperCase();
            const pCod = String(u.condominios?.codigo || '').trim().toUpperCase();
            if (c && pCod) condoParentMap.set(c, pCod);
          });
          const missingCodes = condoCodes.filter(c => !allInms.some(i => i.inmueble === c));
          if (missingCodes.length > 0) {
            const { data: extraInms } = await supabase.from('inmuebles').select('*').in('inmueble', missingCodes);
            if (extraInms) allInms.push(...extraInms);
          }
          allInms = allInms.map(i => {
            const codUp = String(i.inmueble || '').trim().toUpperCase();
            const pCod = condoParentMap.get(codUp);
            if (pCod && !i.condominio_padre_id && codUp !== pCod) {
              return { ...i, condominio_padre_id: pCod };
            }
            return i;
          });
        }

        // Consultar también hijos asociados vía padre_id (ej: clusters/locales con múltiples actividades)
        const parentCodes = allInms.map(i => i.inmueble).filter(Boolean);
        if (parentCodes.length > 0) {
          const { data: childInms } = await supabase.from('inmuebles').select('*').in('padre_id', parentCodes);
          if (childInms && childInms.length > 0) {
            const missingChildren = childInms.filter(c => !allInms.some(i => i.inmueble === c.inmueble));
            allInms.push(...missingChildren);
          }
        }

        const isActivoInm = (i: any) => {
          const est = (i.estado || 'Activo').trim().toLowerCase();
          return est !== 'eliminado' && est !== 'inactivo' && est !== 'desactivado';
        };
        allInms = allInms.filter(isActivoInm);
        if (codigoExclusivo) {
          allInms = allInms.filter((i: any) => {
            const c = String(i.inmueble || '').trim().toUpperCase();
            const p = String(i.padre_id || '').trim().toUpperCase();
            return c === codigoExclusivo || p === codigoExclusivo;
          });
        }

        const ownCondoCode = String(ownCondoRow?.codigo || '').trim().toUpperCase();
        const tieneInmIndep = allInms.some((i: any) => !i.condominio_padre_id && !i.padre_id && !i.es_condominio);
        const esSesionCondoPadre = Boolean(ownCondoRow && (isCondoMasterSession || !tieneInmIndep || allInms.some((i: any) => i.es_condominio && String(i.inmueble || '').toUpperCase() === ownCondoCode)));

        let loadedCondoFicha: any = null;
        if (esSesionCondoPadre && ownCondoCode) {
          try {
            const rFicha = await fetch(`/api/admin/condominios?codigo=${encodeURIComponent(ownCondoCode)}`, { cache: 'no-store' });
            const jFicha = await rFicha.json();
            if (rFicha.ok && jFicha?.condo && jFicha?.estado) {
              loadedCondoFicha = jFicha;
              if (jFicha.condo.tasa_congelada_activa) {
                setTasaCongeladaPortal(jFicha.condo.tasa_congelada_activa);
              }
            }
          } catch {}
        }

        if (loadedCondoFicha) {
          const cObj = loadedCondoFicha.condo;
          const eObj = loadedCondoFicha.estado;
          const usAct = (loadedCondoFicha.unidades || []).filter((u: any) => u.estado !== 'Eliminada');
          const padresSet = new Set(usAct.filter((u: any) => u.padre_unidad_id).map((u: any) => u.padre_unidad_id));
          const usEf = usAct.filter((u: any) => !padresSet.has(u.id));
          const totalUnidadesCondo = usEf.length > 0
            ? usEf.length
            : (Number(cObj.cant_declarada) || 1);

          const cleanCondoName = String(cObj.nombre || '').replace(/^\d+\s*-\s*(?=[A-Za-z])/, '').trim();
          const parentInm = allInms.find((i: any) => String(i.inmueble || '').toUpperCase() === String(cObj.codigo || '').toUpperCase()) || {};
          const condoMasterInm = {
            ...parentInm,
            id: parentInm.id || cObj.id,
            inmueble: cObj.codigo,
            identidad: cObj.identidad || portalDoc,
            contribuyente: cleanCondoName,
            tipo: cObj.tipo || 'RESIDENCIAL',
            clasificacion: 'Condominio',
            actividad_principal: `CONDOMINIO (${totalUnidadesCondo} UNIDADES)`,
            mmv_mes: Number(cObj.tarifa_mmv) || Number(parentInm.mmv_mes) || 0.8,
            cant_inmuebles: totalUnidadesCondo,
            direccion: cObj.direccion || parentInm.direccion || 'Municipio Naguanagua',
            estado: 'Activo',
            es_condominio: true,
            esSesionCondominioMatriz: true,
            condominio_padre_id: null,
            padre_id: null,
            meses_deuda: Number(eObj?.totales?.mesesMax) || 0,
            deuda_mmv: 0,
            multa_bs: Number(eObj?.totales?.multaBs) || 0,
          };

          setUserInms([condoMasterInm]);
          await fetchNotasCreditoVigentes(portalDoc, [condoMasterInm]);

          // Construir recibos mensuales del condominio a partir de los renglones de calcularEstado (incluyendo multas extra/manuales)
          const periodosMap = new Map<string, { base: number; iva: number; multa: number; ret: number; total: number }>();
          let multaExtraAcumBs = 0;
          let multasManualesAcumBs = 0;
          (eObj?.renglones || []).forEach((r: any) => {
            const pList: string[] = Array.isArray(r.periodos) ? r.periodos : [];
            const pmList: any[] = Array.isArray(r.deuda?.porMes) ? r.deuda.porMes : [];
            pList.forEach((pKey, idx) => {
              const pm = pmList[idx];
              if (!pm) return;
              const cur = periodosMap.get(pKey) || { base: 0, iva: 0, multa: 0, ret: 0, total: 0 };
              cur.base = Math.round((cur.base + (Number(pm.baseBs) || 0)) * 100) / 100;
              cur.iva = Math.round((cur.iva + (Number(pm.ivaBs) || 0)) * 100) / 100;
              cur.multa = Math.round((cur.multa + (Number(pm.multaBs) || 0)) * 100) / 100;
              cur.ret = Math.round((cur.ret + (Number(pm.retencionBs) || 0)) * 100) / 100;
              cur.total = Math.round((cur.total + (Number(pm.totalBs) || 0)) * 100) / 100;
              periodosMap.set(pKey, cur);
            });
            if (Number(r.multaExtraBs) > 0) {
              multaExtraAcumBs = Math.round((multaExtraAcumBs + Number(r.multaExtraBs)) * 100) / 100;
            }
            if (Number(r.multasManualesBs) > 0) {
              multasManualesAcumBs = Math.round((multasManualesAcumBs + Number(r.multasManualesBs)) * 100) / 100;
            }
          });

          const sortedPeriodos = [...periodosMap.keys()].sort();
          const extraMultasTotal = Math.round((multaExtraAcumBs + multasManualesAcumBs) * 100) / 100;
          const esCondoAbonoOIndividual = Boolean(
            cObj.permite_abonos !== false ||
            cObj.permite_pago_por_unidad ||
            String(cObj.modalidad || '').toUpperCase() === 'INDIVIDUAL' ||
            String(cObj.modalidad || '').toUpperCase() === 'MIXTO_COMERCIAL'
          );
          if (extraMultasTotal > 0 && sortedPeriodos.length > 0 && !esCondoAbonoOIndividual) {
            const oldestKey = sortedPeriodos[0];
            const oldestObj = periodosMap.get(oldestKey)!;
            oldestObj.multa = Math.round((oldestObj.multa + extraMultasTotal) * 100) / 100;
            oldestObj.total = Math.round((oldestObj.total + extraMultasTotal) * 100) / 100;
            periodosMap.set(oldestKey, oldestObj);
          }

          const condoRecibos = sortedPeriodos.map((pKey, idx) => {
            const mObj = periodosMap.get(pKey)!;
            const multaEfectiva = esCondoAbonoOIndividual ? 0 : mObj.multa;
            const totalEfectivo = esCondoAbonoOIndividual
              ? Math.round((mObj.total - mObj.multa) * 100) / 100
              : mObj.total;
            return {
              id: `condo-rec-${cObj.codigo}-${pKey}`,
              referencia: `RECIB-HIST-${cObj.codigo}-M${idx + 1}`,
              identidad: cObj.identidad || portalDoc,
              contribuyente: cleanCondoName,
              inmueble: cObj.codigo,
              emision: `${pKey}-01T12:00:00-04:00`,
              vencimiento: `${pKey}-01T12:00:00-04:00`,
              monto: String(Math.max(0, totalEfectivo).toFixed(2)),
              base: mObj.base,
              iva: mObj.iva,
              multa: multaEfectiva,
              retencion: mObj.ret,
              estado: 'Pendiente',
              esReciboCondominioMatriz: true,
              mesIndex: idx + 1,
            };
          });
          if (extraMultasTotal > 0 && sortedPeriodos.length === 0 && !esCondoAbonoOIndividual) {
            const fMultaIso = new Date().toISOString().slice(0, 10);
            condoRecibos.push({
              id: `condo-multa-${cObj.codigo}`,
              referencia: `MULTA-${cObj.codigo}`,
              identidad: cObj.identidad || portalDoc,
              contribuyente: cleanCondoName,
              inmueble: cObj.codigo,
              emision: fMultaIso,
              vencimiento: fMultaIso,
              monto: String(extraMultasTotal.toFixed(2)),
              base: 0,
              iva: 0,
              multa: extraMultasTotal,
              retencion: 0,
              estado: 'Pendiente',
              esReciboCondominioMatriz: true,
              mesIndex: 1,
            });
          }
          setReglasCobro({ [cObj.codigo]: 'completo' });
          setBloqueadoPorCondominio(false);
          setRawRecibos(condoRecibos);
        } else {
          const { data: dbFacturas } = await supabase
            .from('facturas')
            .select('*')
            .or(orFilter)
            .in('estado', ['Pendiente', 'Abonado', 'Por Verificar'])
            .order('emision', { ascending: true });

          // FUENTE ÚNICA (idéntica a Caja y Cobro Móvil): inmuebles cobrables, facturas y meses históricos.
          // Las unidades de condominio se cobran por Caja Condominios (igual que en Caja).
          const rc = construirRecibosContribuyente({ inmuebles: allInms, facturas: dbFacturas || [], identidad: portalDoc });
          const seenMap = new Map();
          rc.billables.forEach(b => seenMap.set(b.inmueble, b));
          allInms.forEach(a => { if (!seenMap.has(a.inmueble)) seenMap.set(a.inmueble, a); });
          const validInms = Array.from(seenMap.values()).filter(i => !isTerrenoInm(i) && (i.estado || 'Activo').toLowerCase() !== 'eliminado' && (i.estado || 'Activo').toLowerCase() !== 'inactivo');
          setUserInms(validInms);
          await fetchNotasCreditoVigentes(portalDoc, allInms);

          // Cargar nombres oficiales de los condominios asociados
          const condoPadreCodes = Array.from(new Set(
            allInms.map((i: any) => i.condominio_padre_id).filter(Boolean)
          ));
          if (condoPadreCodes.length > 0) {
            const { data: condoRows } = await supabase
              .from('condominios')
              .select('codigo, nombre')
              .in('codigo', condoPadreCodes);
            if (condoRows) {
              const map: Record<string, string> = {};
              condoRows.forEach((c: any) => { if (c.codigo && c.nombre) map[c.codigo] = c.nombre; });
              setCondoNames(map);
            }
            try {
              const rTc = await fetch(`/api/admin/condominios/congelar-tasa?codigos=${encodeURIComponent(condoPadreCodes.join(','))}`, { cache: 'no-store' });
              const jTc = await rTc.json();
              const firstActiva = Object.values(jTc?.tasas || {}).find((x: any) => x?.activa) as any;
              if (firstActiva?.activa) setTasaCongeladaPortal(firstActiva.activa);
            } catch {}
          }

          const reglaPorInm = new Map<string, 'completo' | 'solo_multa'>();
          validInms.forEach((inm: any) => reglaPorInm.set(inm.inmueble, reglaCobroInmueble(inm, rc.naCodes, portalDoc)));
          setReglasCobro(Object.fromEntries(reglaPorInm));
          const esActCondoPortal = (i: any) => {
            if (isCondominioPagoIndividual(i)) return false;
            const a = (i?.actividad_principal || '').toLowerCase();
            return (a.includes('condominio') && !a.includes('oficina')) || a.includes('padre en sigyr: urb');
          };
          const allCondoCodes = new Set([
            ...(rc.condoInmCodes || []).map((c: string) => String(c).toUpperCase()),
            ...validInms.filter((i: any) => !isCondominioPagoIndividual(i) && (i.es_condominio || i.condominio_padre_id || esActCondoPortal(i))).map((i: any) => String(i.inmueble || '').toUpperCase())
          ]);
          const isCondoRef = (ref: string): boolean => {
            const r = String(ref || '').toUpperCase();
            for (const code of allCondoCodes) {
              if (code && r.includes(code)) return true;
            }
            return false;
          };
          const safeRecibos = rc.recibos.filter((r: any) => !isCondoRef(r.referencia));
          setBloqueadoPorCondominio(rc.soloCondominio && safeRecibos.length === 0);
          setRawRecibos(safeRecibos);
        }

        // Servicios especiales / extraordinarios pendientes del contribuyente
        try {
          const rs = await fetch(`/api/admin/servicios-especiales?identidad=${encodeURIComponent(portalDoc)}&estado=Pendiente`);
          const js = await rs.json();
          setServiciosPend(Array.isArray(js) ? js.filter((x: any) => x.referencia && Number(x.monto) > 0) : []);
        } catch { setServiciosPend([]); }

        // D. Cargar Convenios de Pago activos
        const { data: dbConvenios } = await supabase
          .from('convenios_pago')
          .select('*, convenios_cuotas(*)')
          .or(orFilter)
          .in('estado', ['Al Día', 'Activo', 'En Revisión']);

        if (dbConvenios && dbConvenios.length > 0) {
          const convItems: ConvenioItem[] = [];
          dbConvenios.forEach((c: any) => {
            const cuotasArr = Array.isArray(c.convenios_cuotas) ? [...c.convenios_cuotas] : [];
            const pendientes = cuotasArr
              .filter((q: any) => !['Pagado', 'Pagada', 'Aprobado'].includes(String(q.estado || '')))
              .sort((a: any, b: any) => (Number(a.numero_cuota) || 0) - (Number(b.numero_cuota) || 0));
            if (pendientes.length > 0) {
              pendientes.forEach((q: any) => {
                convItems.push({
                  id: `conv_${c.id}_${q.id || q.numero_cuota}`,
                  dbId: q.id || c.id,
                  concepto: `Convenio ${c.numero || c.id} — Cuota ${q.numero_cuota || 1}/${c.cuotas || pendientes.length}`,
                  monto: parseFloat(String(q.monto_cuota ?? q.monto ?? '0').replace(/[^\d.,]/g, '').replace(',', '.')) || 0,
                });
              });
            } else {
              const numCuotas = Math.max(1, parseInt(String(c.cuotas || '1').replace(/\D/g, '')) || 1);
              const totalConv = parseFloat(String(c.monto_total || '0').replace(/[^\d.,]/g, '').replace(',', '.')) || 0;
              convItems.push({
                id: `conv_${c.id}`,
                dbId: c.id,
                concepto: `Convenio de Pago ${c.numero || c.id} (Cuota 1/${numCuotas})`,
                monto: Math.round((totalConv / numCuotas) * 100) / 100,
              });
            }
          });
          setConveniosData(convItems);
        } else {
          setConveniosData([]);
        }

      } catch (err) {
        console.error('Error cargando datos de pago portal:', err);
      } finally {
        setLoading(false);
      }
    };

    fetchUserData();
  }, [tcmmv]);

  // Función para determinar si una referencia está en pagos en verificación
  const isItemPending = (ref: string): boolean => {
    const cleanRef = String(ref || '').trim().toUpperCase();
    if (!cleanRef) return false;
    return pagosPorVerificar.some((p: any) => {
      let det: any = {};
      try {
        det = typeof p.detalles === 'string' ? JSON.parse(p.detalles) : (p.detalles || {});
      } catch (_) {}
      const refs: string[] = Array.isArray(det.recibos) ? det.recibos : [];
      if (refs.some((r: string) => String(r || '').trim().toUpperCase() === cleanRef)) return true;
      if (p.referencia && String(p.referencia).trim().toUpperCase() === cleanRef) return true;
      return false;
    });
  };

  // Cálculo canónico del monto de un recibo según la Ordenanza oficial
  const effectiveTcmmv = tasaCongeladaPortal?.tasa > 0 ? tasaCongeladaPortal.tasa : (tcmmv > 0 ? tcmmv : (contextTcmmv || 0));

  /** IVA retenido (75%) de un recibo — solo agentes de retención (misma regla de Caja). */
  const getReciboRetencion = (r: any): number => {
    if (r.estado === 'Abonado') return 0;
    if (r.esReciboCondominioMatriz) return Number(r.retencion) || 0;
    const currentRate = effectiveTcmmv > 0 ? effectiveTcmmv : 1;
    if (r.referencia?.startsWith('RECIB-HIST-')) {
      const c = r.referencia.split('-')[2];
      const inm = userInms.find((i: any) => i.inmueble === c);
      if (!inm) return 0;
      const histRefs = rawRecibos.filter((x: any) => x.referencia?.startsWith(`RECIB-HIST-${c}-M`));
      const d = calcularDeudaInmueble(inm, currentRate, histRefs.map((x: any) => ({ emision: x.emision || new Date().toISOString(), esUltimo: esUltimoMesHist(x.referencia, inm, histRefs.length) })));
      return porMesConRetencion(d)[histRefs.findIndex((x: any) => x.referencia === r.referencia)]?.retencion || 0;
    }
    if (r.referencia?.startsWith('CM-')) return r2(desgloseReciboCM(r, userInms, currentRate).ivaRetenible * 0.75);
    return 0;
  };

  const getReciboMonto = (r: any): number => {
    if (r.estado === 'Abonado') return parseFloat(String(r.monto || '0').replace(/[^\d.]/g, '')) || 0;
    if (r.esReciboCondominioMatriz) return parseFloat(String(r.monto || '0')) || 0;
    const currentRate = effectiveTcmmv > 0 ? effectiveTcmmv : 1;

    let baseMonto = 0;
    if (r.referencia?.startsWith('RECIB-HIST-')) {
      const parts = r.referencia.split('-');
      const inm = userInms.find((i: any) => i.inmueble === parts[2]);
      if (inm) {
        // Monto canónico oficial idéntico a Caja y Estado de Cuenta (base + IVA + multa distribuida)
        const histRefs = rawRecibos.filter((x: any) => x.referencia?.startsWith(`RECIB-HIST-${parts[2]}-M`));
        const meses = histRefs.map((x: any) => ({ emision: x.emision || new Date().toISOString(), esUltimo: esUltimoMesHist(x.referencia, inm, histRefs.length) }));
        const d = calcularDeudaInmueble(inm, currentRate, meses);
        const idx = histRefs.findIndex((x: any) => x.referencia === r.referencia);
        if (d.porMes[idx]) baseMonto = d.porMes[idx].total;
      }
    } else if (r.referencia?.startsWith('CM-')) {
      // Monto bruto oficial de recibo mensual CM-
      const d = desgloseReciboCM(r, userInms, currentRate);
      baseMonto = d.total;
    } else {
      baseMonto = parseFloat(String(r.monto || '0').replace(/[^\d.]/g, '')) || 0;
    }

    return Math.max(0, parseFloat(baseMonto.toFixed(2)));
  };

  // 4. Agrupar inmuebles por Local Físico (clustering idéntico a Cobro Móvil y Caja)
  const localClustersMap = useMemo(() => {
    return clusterInmueblesByLocal(userInms);
  }, [userInms]);

  // 5. Construir grupos estructurados por Local / Inmueble con períodos unificados
  const localGroups = useMemo(() => {
    const clusterOrder: string[] = [];
    const clusterMapData: Record<string, {
      localId: string;
      label: string;
      direccion: string;
      tipo: string;
      inms: any[];
      receipts: any[];
    }> = {};

    userInms.forEach((inm) => {
      const cInfo = localClustersMap.get(inm.inmueble);
      const clusterId = cInfo?.localId || inm.inmueble;
      if (!clusterMapData[clusterId]) {
        clusterOrder.push(clusterId);
        clusterMapData[clusterId] = {
          localId: clusterId,
          label: cInfo?.label || inm.inmueble,
          direccion: cInfo?.direccion || inm.direccion || '',
          tipo: inm.clasificacion || (isResidencialInm(inm) ? 'Residencial' : 'Comercial'),
          inms: [],
          receipts: []
        };
      }
      if (!clusterMapData[clusterId].inms.some((i) => i.inmueble === inm.inmueble)) {
        clusterMapData[clusterId].inms.push(inm);
      }
      if (inm.direccion && (!clusterMapData[clusterId].direccion || clusterMapData[clusterId].direccion === '0 0')) {
        clusterMapData[clusterId].direccion = inm.direccion;
      }
    });

    const getReceiptInmId = (r: any): string => {
      if (r.referencia?.startsWith('RECIB-HIST-')) {
        return r.referencia.split('-')[2] || '';
      }
      if (r.referencia?.startsWith('MULTA-')) {
        const m = r.referencia.match(/^MULTA-(.+?)(?:-M\d+)?$/i);
        return m ? m[1] : r.referencia.slice('MULTA-'.length);
      }
      if (r.referencia?.startsWith('CM-')) {
        const match = userInms.find((i: any) => i.inmueble && r.referencia.includes(i.inmueble));
        if (match) return match.inmueble;
      }
      return userInms[0]?.inmueble || '';
    };

    rawRecibos.forEach((r) => {
      const inmId = getReceiptInmId(r);
      const cInfo = localClustersMap.get(inmId);
      const clusterId = cInfo?.localId || inmId;

      if (!clusterMapData[clusterId]) {
        clusterOrder.push(clusterId);
        const matchInm = userInms.find((i) => i.inmueble === inmId);
        clusterMapData[clusterId] = {
          localId: clusterId,
          label: clusterId,
          direccion: matchInm?.direccion || '',
          tipo: matchInm?.clasificacion || (isResidencialInm(matchInm) ? 'Residencial' : 'Comercial'),
          inms: matchInm ? [matchInm] : [],
          receipts: []
        };
      }
      clusterMapData[clusterId].receipts.push(r);
    });

    return clusterOrder.map((clusterId) => {
      const c = clusterMapData[clusterId];
      const isCondoInm = (i: any) => {
        if (i?.esSesionCondominioMatriz) return false;
        if (isCondominioPagoIndividual(i)) return false;
        const a = (i?.actividad_principal || '').toLowerCase();
        return Boolean(
          i?.es_condominio ||
          i?.condominio_padre_id ||
          (a.includes('condominio') && !a.includes('oficina')) ||
          a.includes('padre en sigyr: urb')
        );
      };
      // Cualquier inmueble o filial dentro de régimen de condominio centralizado (excepto los 4 con pago individual)
      const isCondo = c.inms.some(isCondoInm) && !c.inms.some((i: any) => isCondominioPagoIndividual(i));
      const condoPadreInm = c.inms.find(isCondoInm);
      const condoPadreId = (condoPadreInm as any)?.condominio_padre_id ||
        ((condoPadreInm as any)?.actividad_principal?.match(/Padre en SIGYR:\s*(URB\d+)/i)?.[1]) ||
        ((condoPadreInm as any)?.es_condominio ? condoPadreInm?.inmueble : null);
      const condoNombre = condoPadreId ? (condoNames[condoPadreId] || condoPadreId) : null;

      // Si pertenece a un régimen de condominio centralizado (no es uno de los 4 de pago individual), no muestra ni aseo ni multa en el portal
      if (isCondo) {
        const hasChildren = c.inms.some((i: any) => i.padre_id === clusterId || (condoPadreInm && i.inmueble !== condoPadreInm.inmueble));
        const displayInms = (hasChildren && condoPadreInm)
          ? c.inms.filter((i: any) => i.inmueble !== condoPadreInm.inmueble)
          : c.inms;

        return {
          localId: c.localId,
          isUnified: displayInms.length > 1,
          label: c.label,
          direccion: c.direccion,
          tipo: c.tipo,
          inms: displayInms,
          allReceiptRefs: [],
          totalBs: 0,
          monthlyGroups: [],
          singleItems: [],
          isCondo: true,
          condoPadreId,
          condoNombre
        };
      }

      const isUnified = c.inms.length > 1;
      const allReceiptRefs = c.receipts.map((r) => r.referencia);
      const selectableReceipts = c.receipts.filter((r) => !isItemPending(r.referencia));
      const totalBs = selectableReceipts.reduce((s, r) => s + getReciboMonto(r), 0);

      // Si no es unificado, estructurar lista directa de recibos
      if (!isUnified) {
        const singleItems: ReciboItem[] = c.receipts.map((r) => {
          const inmId = getReceiptInmId(r);
          const inmMatch = c.inms.find((i) => i.inmueble === inmId) || userInms[0];
          const bloqueadoCondo = false;

          const esMulta = String(r.referencia || '').startsWith('MULTA-');
          const esCondoIndivOPropio = Boolean(
            r.esReciboCondominioMatriz ||
            inmMatch?.condominio_padre_id ||
            isCondominioPagoIndividual(inmMatch)
          );
          const conceptoTexto = esMulta
            ? `Multa Municipal del Inmueble (${inmId})`
            : `${getMonthLabel(r.emision)} • Servicio de Aseo Urbano`;

          return {
            id: r.id || r.referencia,
            dbId: r.id,
            referencia: r.referencia,
            concepto: conceptoTexto,
            inmId,
            actividad: esMulta ? 'Sanción / Multa Municipal' : (formatActividad(inmMatch?.actividad_principal) || 'Aseo Urbano'),
            tipoInm: inmMatch?.clasificacion || 'Residencial',
            monto: getReciboMonto(r),
            emision: r.emision,
            monthKey: r.emision ? r.emision.slice(0, 7) : r.referencia,
            bloqueadoCondominio: bloqueadoCondo
          };
        });

        return {
          localId: c.localId,
          isUnified: false,
          label: c.label,
          direccion: c.direccion,
          tipo: c.tipo,
          inms: c.inms,
          allReceiptRefs,
          totalBs: parseFloat(totalBs.toFixed(2)),
          monthlyGroups: [],
          singleItems
        };
      }

      // Si es unificado (mismo local físico con múltiples actividades), agrupar por mes
      const monthMap: Record<string, {
        monthKey: string;
        emision?: string;
        totalBs: number;
        receiptRefs: string[];
        items: ReciboItem[];
        anyPending: boolean;
      }> = {};
      const monthKeysOrder: string[] = [];

      c.receipts.forEach((r) => {
        let mKey = '';
        if (r.emision) {
          const ym = parseYearMonthSafe(r.emision);
          if (ym) {
            mKey = `${ym.year}-${String(ym.monthIdx + 1).padStart(2, '0')}`;
          } else {
            mKey = String(r.emision).slice(0, 7);
          }
        }
        const mMatch = r.referencia?.match(/-M(\d+)$/);
        if (!mKey && mMatch) mKey = `M-${mMatch[1]}`;
        if (!mKey) mKey = r.referencia;

        if (!monthMap[mKey]) {
          monthKeysOrder.push(mKey);
          monthMap[mKey] = {
            monthKey: mKey,
            emision: r.emision,
            totalBs: 0,
            receiptRefs: [],
            items: [],
            anyPending: false
          };
        }

        const inmId = getReceiptInmId(r);
        const inmMatch = c.inms.find((i) => i.inmueble === inmId);
        const monto = getReciboMonto(r);

        const itemPending = isItemPending(r.referencia);
        if (itemPending) {
          monthMap[mKey].anyPending = true;
        } else {
          monthMap[mKey].totalBs += monto;
        }
        monthMap[mKey].receiptRefs.push(r.referencia);
        monthMap[mKey].items.push({
          id: r.id || r.referencia,
          dbId: r.id,
          referencia: r.referencia,
          concepto: r.referencia,
          inmId,
          actividad: formatActividad(inmMatch?.actividad_principal) || 'Actividad Comercial',
          tipoInm: 'Comercial',
          monto,
          emision: r.emision,
          monthKey: mKey
        });
      });

      const monthlyGroups = monthKeysOrder.map((key) => ({
        monthKey: key,
        monthLabel: getMonthLabel(monthMap[key].emision),
        emision: monthMap[key].emision,
        totalBs: parseFloat(monthMap[key].totalBs.toFixed(2)),
        receiptRefs: monthMap[key].receiptRefs,
        items: monthMap[key].items,
        anyPending: monthMap[key].anyPending
      }));

      return {
        localId: c.localId,
        isUnified: true,
        label: c.label,
        direccion: c.direccion,
        tipo: 'Local Comercial',
        inms: c.inms,
        allReceiptRefs,
        totalBs: parseFloat(totalBs.toFixed(2)),
        monthlyGroups,
        singleItems: []
      };
    }).filter((g) => !(g as any).isCondo || g.allReceiptRefs.length > 0 || (g as any).isCondo)
      .sort((a, b) => Number(Boolean((a as any).isCondo)) - Number(Boolean((b as any).isCondo)));
  }, [userInms, rawRecibos, localClustersMap, pagosPorVerificar, effectiveTcmmv, reglasCobro, condoNames]);

  // Por defecto expandir el primer local
  useEffect(() => {
    if (localGroups.length > 0 && Object.keys(expandedLocals).length === 0) {
      const initial: Record<string, boolean> = {};
      localGroups.forEach((g, idx) => {
        initial[g.localId] = idx === 0;
      });
      setExpandedLocals(initial);
    }
  }, [localGroups]);

  const toggleExpandLocal = (localId: string) => {
    setExpandedLocals(prev => ({ ...prev, [localId]: !prev[localId] }));
  };

  // N/A = suma de sus actividades: un mes de una actividad de un N/A NO se puede pagar solo.
  // Al marcar/desmarcar un mes se marcan/desmarcan también las demás actividades del mismo N/A en ese mes.
  const refsConHermanosNA = (ref: string): string[] => {
    const rec = rawRecibos.find((r: any) => r.referencia === ref);
    const inm = userInms.find((i: any) => i.inmueble && String(ref).includes(i.inmueble));
    if (!rec || !inm?.padre_id) return [ref];
    const hermanos = userInms.filter((i: any) => i.padre_id === inm.padre_id).map((i: any) => i.inmueble);
    if (hermanos.length <= 1) return [ref];
    const mes = String(rec.emision || '').slice(0, 7);
    const refs = rawRecibos
      .filter((r: any) => String(r.emision || '').slice(0, 7) === mes && hermanos.some((h: string) => String(r.referencia || '').includes(h)))
      .map((r: any) => r.referencia)
      .filter((r: string) => !isItemPending(r));
    return Array.from(new Set([ref, ...refs]));
  };

  // Manejo de selecciones con VALIDACIÓN ESTRICTA: NO PERMITIR ADELANTAR MESES
  const toggleSingleReceipt = (ref: string) => {
    if (isItemPending(ref)) return;
    const grupo = refsConHermanosNA(ref);

    // Encontrar el grupo/inmueble al que pertenece este recibo
    const targetGroup = localGroups.find(g =>
      g.singleItems.some(it => it.referencia === ref || grupo.includes(it.referencia))
    );

    const isCurrentlySelected = selectedReceiptRefs.includes(ref);

    if (!isCurrentlySelected) {
      // ── INTENTO DE SELECCIONAR: Validar que no se salten deudas más antiguas
      if (targetGroup && targetGroup.singleItems) {
        const itemIdx = targetGroup.singleItems.findIndex(it => it.referencia === ref || grupo.includes(it.referencia));
        if (itemIdx > 0) {
          const previousUnselected = targetGroup.singleItems
            .slice(0, itemIdx)
            .some(it => !isItemPending(it.referencia) && !it.bloqueadoCondominio && !selectedReceiptRefs.includes(it.referencia));

          if (previousUnselected) {
            alert('¡No se puede adelantar meses! Debe seleccionar y pagar las deudas más antiguas primero.');
            return;
          }
        }
      }

      setSelectedReceiptRefs(prev => Array.from(new Set([...prev, ...grupo])));
    } else {
      // ── INTENTO DE DESELECCIONAR: Deseleccionar también cualquier mes posterior de este inmueble
      const refsToRemove = new Set(grupo);
      if (targetGroup && targetGroup.singleItems) {
        const itemIdx = targetGroup.singleItems.findIndex(it => it.referencia === ref || grupo.includes(it.referencia));
        if (itemIdx !== -1) {
          targetGroup.singleItems.slice(itemIdx).forEach(it => {
            refsToRemove.add(it.referencia);
            refsConHermanosNA(it.referencia).forEach(h => refsToRemove.add(h));
          });
        }
      }

      setSelectedReceiptRefs(prev => prev.filter(r => !refsToRemove.has(r)));
    }
  };

  const toggleMonthGroup = (refs: string[]) => {
    const selectableRefs = refs.filter(r => !isItemPending(r));
    if (selectableRefs.length === 0) return;

    // Encontrar el grupo unificado al que pertenece este mes
    const targetGroup = localGroups.find(g =>
      g.monthlyGroups.some(m => m.receiptRefs.some(r => refs.includes(r)))
    );

    const allSelected = selectableRefs.every(r => selectedReceiptRefs.includes(r));

    if (!allSelected) {
      // ── INTENTO DE SELECCIONAR: Validar que los meses anteriores estén seleccionados
      if (targetGroup && targetGroup.monthlyGroups) {
        const mIdx = targetGroup.monthlyGroups.findIndex(m => m.receiptRefs.some(r => refs.includes(r)));
        if (mIdx > 0) {
          const previousUnselected = targetGroup.monthlyGroups
            .slice(0, mIdx)
            .some(m => {
              const prevSelectable = m.receiptRefs.filter(r => !isItemPending(r));
              return prevSelectable.length > 0 && !prevSelectable.every(r => selectedReceiptRefs.includes(r));
            });

          if (previousUnselected) {
            alert('¡No se puede adelantar meses! Debe seleccionar y pagar los meses más antiguos primero.');
            return;
          }
        }
      }

      setSelectedReceiptRefs(prev => Array.from(new Set([...prev, ...selectableRefs])));
    } else {
      // ── INTENTO DE DESELECCIONAR: Deseleccionar también los meses posteriores de este local
      const refsToRemove = new Set(selectableRefs);
      if (targetGroup && targetGroup.monthlyGroups) {
        const mIdx = targetGroup.monthlyGroups.findIndex(m => m.receiptRefs.some(r => refs.includes(r)));
        if (mIdx !== -1) {
          targetGroup.monthlyGroups.slice(mIdx).forEach(m => {
            m.receiptRefs.forEach(r => refsToRemove.add(r));
          });
        }
      }

      setSelectedReceiptRefs(prev => prev.filter(r => !refsToRemove.has(r)));
    }
  };

  const toggleLocalAll = (allRefs: string[]) => {
    const selectable = allRefs.filter(r => !isItemPending(r));
    if (selectable.length === 0) return;
    const allSelected = selectable.every(r => selectedReceiptRefs.includes(r));
    if (allSelected) {
      setSelectedReceiptRefs(prev => prev.filter(r => !selectable.includes(r)));
    } else {
      setSelectedReceiptRefs(prev => Array.from(new Set([...prev, ...selectable])));
    }
  };

  const toggleConvenio = (id: string) => {
    setSelectedConvenioIds(prev =>
      prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]
    );
  };

  // Seleccionar Todo / Deseleccionar Todo
  const handleSelectAllGlobal = () => {
    const allSelectableReceipts: string[] = [];
    localGroups.forEach(g => {
      g.allReceiptRefs.forEach(ref => {
        if (!isItemPending(ref)) allSelectableReceipts.push(ref);
      });
    });
    const allConvenios = conveniosData.map(c => c.id);
    setSelectedReceiptRefs(allSelectableReceipts);
    setSelectedConvenioIds(allConvenios);
  };

  const handleDeselectAllGlobal = () => {
    setSelectedReceiptRefs([]);
    setSelectedConvenioIds([]);
  };

  // Calcular montos totales seleccionados
  const totalMontoRecibosBruto = useMemo(() => {
    let sum = 0;
    const refSet = new Set(selectedReceiptRefs);
    rawRecibos.forEach(r => {
      if (refSet.has(r.referencia)) {
        sum += getReciboMonto(r);
      }
    });
    return parseFloat(sum.toFixed(2));
  }, [selectedReceiptRefs, rawRecibos, effectiveTcmmv]);

  const totalRetencionRecibos = useMemo(() => {
    let sum = 0;
    const refSet = new Set(selectedReceiptRefs);
    rawRecibos.forEach(r => {
      if (refSet.has(r.referencia)) {
        sum += getReciboRetencion(r);
      }
    });
    return parseFloat(sum.toFixed(2));
  }, [selectedReceiptRefs, rawRecibos, effectiveTcmmv]);

  const totalMontoConvenios = useMemo(() => {
    return conveniosData
      .filter(c => selectedConvenioIds.includes(c.id))
      .reduce((sum, c) => sum + c.monto, 0);
  }, [selectedConvenioIds, conveniosData]);

  const totalMontoServicios = serviciosPend.filter(x => selectedServicios.includes(x.referencia)).reduce((t, x) => t + (Number(x.monto) || 0), 0);

  // Asignación 1-a-1 de cada Nota de Crédito vigente (deduplicada por `doc.id`) a su Inmueble (`localGroup.localId`)
  // Garantiza CERO duplicados: un documento jamás se asigna a dos inmuebles ni se multiplica por las actividades de un local unificado.
  const notasPorLocalMap = useMemo(() => {
    const map: Record<string, {
      totalBs: number;
      items: Array<{ id: string; montoBs: number; motivo: string; codigoInmueble: string }>;
    }> = {};
    const nonCondoGroups = localGroups.filter(g => !(g as any).isCondo);
    if (nonCondoGroups.length === 0 || notasCreditoVigentes.length === 0) return map;

    const parseMontoNC = (raw: any): number => {
      if (typeof raw === 'number') return isFinite(raw) ? raw : 0;
      const s = String(raw ?? '0').trim();
      if (!s) return 0;
      return (s.includes(',') ? parseFloat(s.replace(/\./g, '').replace(',', '.')) : parseFloat(s.replace(/[^\d.]/g, ''))) || 0;
    };

    const assignedDocIds = new Set<string>();
    notasCreditoVigentes.forEach((doc: any) => {
      const docId = String(doc?.id || '');
      if (!docId || assignedDocIds.has(docId)) return;

      let det: any = {};
      try {
        det = typeof doc.detalles === 'string' ? JSON.parse(doc.detalles) : (doc.detalles || {});
      } catch {}

      const esSesionCondoMatriz = nonCondoGroups.some(g => g.inms.some((i: any) => i?.esSesionCondominioMatriz));
      if (String(det?.ambito || '').toUpperCase() === 'CONDOMINIO' && !esSesionCondoMatriz) return;
      if (esSesionCondoMatriz && String(det?.ambito || '').toUpperCase() === 'LOCAL') return;
      const montoBs = r2(parseMontoNC(det?.monto_bs ?? det?.monto ?? 0));
      if (montoBs <= 0) return;

      const rawCod = String(det?.codigo_inmueble || det?.cod_inmueble || det?.codigo_condominio || det?.inmueble || '').trim().toUpperCase();
      if (esSesionCondoMatriz && rawCod) {
        const matchOwnCondo = nonCondoGroups.some(g => g.localId.toUpperCase() === rawCod);
        if (!matchOwnCondo) return;
      }
      const matchRef = String(det?.origen_referencia || det?.motivo || doc?.concepto || '').toUpperCase().match(/\b((?:URB|AURI)\d+)\b/);
      const matchIdentInm = /^(?:URB|AURI)\d+$/i.test(String(doc?.identidad || '').trim())
        ? String(doc.identidad).trim().toUpperCase()
        : '';
      const targetCode = rawCod || (matchRef ? matchRef[1] : '') || matchIdentInm;

      let matchedGroup = targetCode
        ? nonCondoGroups.find(g =>
            g.localId.toUpperCase() === targetCode ||
            g.inms.some((i: any) =>
              String(i?.inmueble || '').toUpperCase() === targetCode ||
              String(i?.padre_id || '').toUpperCase() === targetCode
            )
          )
        : undefined;

      if (!matchedGroup) {
        // Si la NC apunta a un código de inmueble específico que no está entre los locales visibles, NO asignarla a otro local distinto
        if (targetCode) return;
        matchedGroup = nonCondoGroups[0];
      }
      if (!matchedGroup) return;

      assignedDocIds.add(docId);
      const lid = matchedGroup.localId;
      if (!map[lid]) {
        map[lid] = { totalBs: 0, items: [] };
      }
      map[lid].totalBs = r2(map[lid].totalBs + montoBs);
      map[lid].items.push({
        id: docId,
        montoBs,
        motivo: String(det?.motivo || det?.concepto || doc?.concepto || 'Saldo a favor acreditado').trim(),
        codigoInmueble: targetCode || lid,
      });
    });

    return map;
  }, [localGroups, notasCreditoVigentes]);

  // Cálculo del descuento de Nota de Crédito estrictamente por inmueble seleccionado
  const { descuentoNotaPorLocal, totalNotaCreditoAplicada } = useMemo(() => {
    const porLocal: Record<string, number> = {};
    let totalAplicado = 0;
    const refSet = new Set(selectedReceiptRefs);
    const nonCondoGroups = localGroups.filter(g => !(g as any).isCondo);

    nonCondoGroups.forEach((group, idx) => {
      const notaInfo = notasPorLocalMap[group.localId];
      if (!notaInfo || notaInfo.totalBs <= 0) return;
      const usar = usarNotaPorLocal[group.localId] ?? true;
      if (!usar) return;

      let netoLocal = 0;
      const groupRefSet = new Set(group.allReceiptRefs);
      rawRecibos.forEach((r: any) => {
        if (refSet.has(r.referencia) && groupRefSet.has(r.referencia)) {
          netoLocal += Math.max(0, getReciboMonto(r) - getReciboRetencion(r));
        }
      });

      if (nonCondoGroups.length === 1 && idx === 0) {
        netoLocal += totalMontoConvenios + totalMontoServicios;
      }

      const netoRedondeado = r2(Math.max(0, netoLocal));
      if (netoRedondeado > 0) {
        const desc = r2(Math.min(netoRedondeado, notaInfo.totalBs));
        if (desc > 0) {
          porLocal[group.localId] = desc;
          totalAplicado = r2(totalAplicado + desc);
        }
      }
    });

    return { descuentoNotaPorLocal: porLocal, totalNotaCreditoAplicada: totalAplicado };
  }, [localGroups, notasPorLocalMap, usarNotaPorLocal, selectedReceiptRefs, rawRecibos, effectiveTcmmv, totalMontoConvenios, totalMontoServicios]);

  // Deuda neta antes de aplicar Nota de Crédito (descontando retención 75% IVA de agentes)
  const deudaNetaAntesDeNota = parseFloat(Math.max(0, totalMontoRecibosBruto - totalRetencionRecibos + totalMontoConvenios + totalMontoServicios).toFixed(2));

  // Monto final a cancelar / transferir (descontando retención 75% IVA + Nota de Crédito del inmueble)
  const montoTotal = parseFloat(Math.max(0, deudaNetaAntesDeNota - totalNotaCreditoAplicada).toFixed(2));

  // Conteo de meses únicos seleccionados para no confundir períodos con cantidad de actividades
  const totalMesesSeleccionados = useMemo(() => {
    const monthSet = new Set<string>();
    localGroups.forEach(g => {
      if (g.isUnified) {
        g.monthlyGroups.forEach(m => {
          if (m.receiptRefs.some(ref => selectedReceiptRefs.includes(ref))) {
            monthSet.add(`${g.localId}_${m.monthKey}`);
          }
        });
      } else {
        g.singleItems.forEach(it => {
          if (selectedReceiptRefs.includes(it.referencia)) {
            monthSet.add(`${g.localId}_${it.monthKey}`);
          }
        });
      }
    });
    return monthSet.size;
  }, [localGroups, selectedReceiptRefs]);

  const totalConceptosSeleccionados = selectedReceiptRefs.length + selectedConvenioIds.length + selectedServicios.length;

  const parseMontoInput = (raw: string): number => {
    const s = String(raw || '').trim();
    if (!s) return 0;
    const clean = s.includes(',')
      ? s.replace(/\./g, '').replace(',', '.').replace(/[^0-9.]/g, '')
      : s.replace(/[^0-9.]/g, '');
    return r2(parseFloat(clean) || 0);
  };

  const totalTransferenciasAgregadas = useMemo(() => {
    return r2(transferenciasAgregadas.reduce((acc, t) => acc + (Number(t.monto) || 0), 0));
  }, [transferenciasAgregadas]);

  const montoRestanteTransferir = useMemo(() => {
    return Math.max(0, r2(montoTotal - totalTransferenciasAgregadas));
  }, [montoTotal, totalTransferenciasAgregadas]);

  const montoActualInputNum = useMemo(() => {
    return parseMontoInput(formData.monto);
  }, [formData.monto]);

  useEffect(() => {
    if (!montoEditadoManual) {
      setFormData(prev => ({
        ...prev,
        monto: montoRestanteTransferir > 0 ? formatBs(montoRestanteTransferir) : ''
      }));
    }
    if (deudaNetaAntesDeNota > 0 && montoTotal === 0 && totalNotaCreditoAplicada > 0) {
      setMetodo('saldo_a_favor');
    } else if (metodo === 'saldo_a_favor' && montoTotal > 0) {
      setMetodo('transferencia');
    }
  }, [montoTotal, montoRestanteTransferir, deudaNetaAntesDeNota, totalNotaCreditoAplicada, montoEditadoManual]);

  const handleAgregarTransferenciaLista = () => {
    if (!formData.bancoOrigen) {
      alert('Seleccione el Banco Emisor Origen de esta transferencia.');
      return;
    }
    const refRawPortal = String(formData.referencia || '').trim().replace(/\D/g, '');
    const refLimpia = refRawPortal.length > 8 ? refRawPortal.slice(-8) : refRawPortal;
    if (refLimpia.length !== 8) {
      alert('El número de referencia debe contener exactamente 8 dígitos numéricos (mínimo 8 y máximo 8), correspondientes a los últimos 8 dígitos del estado de cuenta bancario.');
      return;
    }
    if (transferenciasAgregadas.some(t => t.referencia === refLimpia)) {
      alert(`La referencia ${refLimpia} ya fue agregada a la lista de transferencias.`);
      return;
    }
    if (!formData.fecha) {
      alert('Seleccione la fecha de pago de esta transferencia.');
      return;
    }
    const mNum = parseMontoInput(formData.monto);
    if (!(mNum > 0)) {
      alert('Ingrese un monto válido para esta transferencia.');
      return;
    }
    if (!formData.comprobante) {
      alert('Adjunte el comprobante o captura de esta transferencia.');
      return;
    }
    const nueva: TransferenciaAgregadaItem = {
      id: `tr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      bancoDestino: formData.bancoDestino,
      bancoOrigen: formData.bancoOrigen,
      referencia: refLimpia,
      monto: mNum,
      fecha: formData.fecha,
      comprobante: formData.comprobante,
    };
    const nuevoTotal = r2(totalTransferenciasAgregadas + mNum);
    const nuevoRestante = Math.max(0, r2(montoTotal - nuevoTotal));
    setTransferenciasAgregadas(prev => [...prev, nueva]);
    setMontoEditadoManual(false);
    setFormData(prev => ({
      ...prev,
      referencia: '',
      monto: nuevoRestante > 0 ? formatBs(nuevoRestante) : '',
      comprobante: null,
    }));
  };

  const handleQuitarTransferenciaLista = (id: string) => {
    setTransferenciasAgregadas(prev => prev.filter(t => t.id !== id));
    setMontoEditadoManual(false);
  };

  const bancos = LISTA_BANCOS;

  const compressImage = (file: File): Promise<File> => {
    return new Promise((resolve, reject) => {
      if (!file.type.startsWith('image/')) { resolve(file); return; }
      const reader = new FileReader();
      reader.readAsDataURL(file);
      reader.onload = (event) => {
        const img = new Image();
        img.src = event.target?.result as string;
        img.onload = () => {
          const canvas = document.createElement('canvas');
          let [w, h] = [img.width, img.height];
          const MAX = 1000;
          if (w > h) { if (w > MAX) { h *= MAX / w; w = MAX; } }
          else { if (h > MAX) { w *= MAX / h; h = MAX; } }
          canvas.width = w; canvas.height = h;
          canvas.getContext('2d')?.drawImage(img, 0, 0, w, h);
          canvas.toBlob((blob) => {
            if (blob) resolve(new File([blob], file.name.replace(/\.[^/.]+$/, '') + '.jpg', { type: 'image/jpeg', lastModified: Date.now() }));
            else resolve(file);
          }, 'image/jpeg', 0.6);
        };
        img.onerror = reject;
      };
      reader.onerror = reject;
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cubiertoPorNota = deudaNetaAntesDeNota > 0 && montoTotal === 0 && totalNotaCreditoAplicada > 0;
    if (deudaNetaAntesDeNota === 0) { alert('Debe seleccionar al menos una deuda.'); return; }
    const metodoEfectivo: Metodo = cubiertoPorNota ? 'saldo_a_favor' : metodo;
    if (!metodoEfectivo) { alert('Debe seleccionar el método de pago.'); return; }

    // Validar orden cronológico estricto: no permitir adelantar meses
    for (const group of localGroups) {
      if (group.isUnified) {
        let encounteredUnselected = false;
        for (const m of group.monthlyGroups) {
          const selectableRefs = m.receiptRefs.filter(r => !isItemPending(r));
          if (selectableRefs.length === 0) continue;
          const isSelected = selectableRefs.every(r => selectedReceiptRefs.includes(r));
          if (!isSelected) {
            encounteredUnselected = true;
          } else if (encounteredUnselected) {
            alert('¡No se puede adelantar meses! Debe cancelar los períodos más antiguos primero.');
            return;
          }
        }
      } else {
        let encounteredUnselected = false;
        for (const it of group.singleItems) {
          if (isItemPending(it.referencia) || it.bloqueadoCondominio) continue;
          const isSelected = selectedReceiptRefs.includes(it.referencia);
          if (!isSelected) {
            encounteredUnselected = true;
          } else if (encounteredUnselected) {
            alert('¡No se puede adelantar meses! Debe cancelar las deudas más antiguas primero.');
            return;
          }
        }
      }
    }

    let transferenciasParaEnviar: TransferenciaAgregadaItem[] = [...transferenciasAgregadas];
    if (metodoEfectivo === 'transferencia') {
      const refRawActual = String(formData.referencia || '').trim().replace(/\D/g, '');
      const refLimpiaActual = refRawActual.length > 8 ? refRawActual.slice(-8) : refRawActual;
      const montoActual = parseMontoInput(formData.monto);
      const tieneDatosFormularioActual = Boolean(
        refLimpiaActual.length > 0 ||
        formData.comprobante ||
        transferenciasParaEnviar.length === 0
      );

      if (tieneDatosFormularioActual) {
        if (!formData.bancoOrigen) { alert('Seleccione el banco origen.'); return; }
        if (!refLimpiaActual) { alert('Ingrese el número de referencia.'); return; }
        if (refLimpiaActual.length !== 8) {
          alert('El número de referencia debe contener exactamente 8 dígitos numéricos (mínimo 8 y máximo 8), correspondientes a los últimos 8 dígitos del estado de cuenta bancario.');
          return;
        }
        if (transferenciasParaEnviar.some(t => t.referencia === refLimpiaActual)) {
          alert(`La referencia bancaria ${refLimpiaActual} ya está agregada en este pago.`);
          return;
        }
        if (!formData.fecha) { alert('Seleccione la fecha de pago.'); return; }
        if (!(montoActual > 0)) { alert('Ingrese el monto transferido.'); return; }
        if (!formData.comprobante) { alert('Debe adjuntar obligatoriamente el comprobante de pago.'); return; }

        transferenciasParaEnviar.push({
          id: `tr_actual_${Date.now()}`,
          bancoDestino: formData.bancoDestino,
          bancoOrigen: formData.bancoOrigen,
          referencia: refLimpiaActual,
          monto: montoActual,
          fecha: formData.fecha,
          comprobante: formData.comprobante,
        });
      }

      if (transferenciasParaEnviar.length === 0) {
        alert('Debe ingresar al menos una transferencia bancaria.');
        return;
      }

      const sumaTotalTransferencias = r2(
        transferenciasParaEnviar.reduce((acc, t) => acc + (Number(t.monto) || 0), 0)
      );
      if (sumaTotalTransferencias + 0.05 < montoTotal) {
        const faltante = r2(montoTotal - sumaTotalTransferencias);
        alert(
          `El total de las transferencias ingresadas (Bs. ${formatBs(sumaTotalTransferencias)}) no cubre el total a pagar (Bs. ${formatBs(montoTotal)}).\n\n` +
          `Falta por cubrir: Bs. ${formatBs(faltante)}.\n\n` +
          `Pulse "+ Agregar otra transferencia (Pago Múltiple)" para anexar el comprobante restante antes de enviar.`
        );
        return;
      }
    }

    setIsSubmitting(true);
    setResult(null);

    let comprobanteUrl = '';
    const transferenciasSubidas: Array<{
      banco: string;
      bancoDestino: string;
      referencia: string;
      monto: number;
      fecha: string;
      comprobanteUrl: string;
    }> = [];

    if (metodoEfectivo === 'transferencia') {
      try {
        for (let idx = 0; idx < transferenciasParaEnviar.length; idx++) {
          const item = transferenciasParaEnviar[idx];
          if (!item.comprobante) {
            throw new Error(`Falta adjuntar el comprobante de la transferencia #${idx + 1} (Ref. ${item.referencia}).`);
          }
          if (item.comprobante.size > 4.5 * 1024 * 1024) {
            throw new Error(`El comprobante de la transferencia #${idx + 1} (Ref. ${item.referencia}) supera el límite permitido de 4.5 MB.`);
          }
          const upFd = new FormData();
          upFd.append('file', item.comprobante);
          upFd.append('bucket', 'documentos');
          const upRes = await fetch('/api/upload', { method: 'POST', body: upFd });
          if (!upRes.ok) {
            const textErr = await upRes.text();
            if (upRes.status === 413 || textErr.includes('Request Entity') || textErr.includes('FUNCTION_PAYLOAD_TOO_LARGE')) {
              throw new Error(`El comprobante (Ref. ${item.referencia}) supera el tamaño máximo permitido de 4.5 MB.`);
            }
            try {
              const parsedErr = JSON.parse(textErr);
              throw new Error(parsedErr.error || `Error del servidor HTTP ${upRes.status}`);
            } catch {
              throw new Error(textErr.slice(0, 120) || `Error HTTP ${upRes.status}`);
            }
          }
          const upJson = await upRes.json();
          if (!upJson.success || !upJson.publicUrl) {
            throw new Error(upJson.error || `No se pudo subir el comprobante (Ref. ${item.referencia})`);
          }
          if (idx === 0) comprobanteUrl = upJson.publicUrl;
          transferenciasSubidas.push({
            banco: item.bancoOrigen,
            bancoDestino: item.bancoDestino,
            referencia: item.referencia,
            monto: item.monto,
            fecha: item.fecha,
            comprobanteUrl: upJson.publicUrl,
          });
        }
      } catch (err: any) {
        setIsSubmitting(false);
        alert('Error al subir comprobante de pago: ' + (err.message || 'Intente nuevamente'));
        return;
      }
    }

    // Identificar recibos seleccionados
    const facturaDbIds = rawRecibos
      .filter(r => selectedReceiptRefs.includes(r.referencia) && r.id && !String(r.id).startsWith('dummy-'))
      .map(r => r.id);

    const convenioDbIds = conveniosData
      .filter(c => selectedConvenioIds.includes(c.id))
      .map(c => c.dbId);

    const identidad = localStorage.getItem('portal_doc') || '';
    const montosPorRecibo: Record<string, number> = {};
    let totalMultaSeleccionada = 0;
    const multasPorInmueble: Record<string, number> = {};
    const mesesSeleccionadosLabels: string[] = [];
    const mesesNombresPortal = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
    const currentRateSnap = effectiveTcmmv > 0 ? effectiveTcmmv : 1;
    rawRecibos.filter(r => selectedReceiptRefs.includes(r.referencia)).forEach(r => {
      montosPorRecibo[r.referencia] = getReciboMonto(r);
      if (r.esReciboCondominioMatriz) {
        const mCondo = Number(r.multa) || 0;
        if (mCondo > 0) {
          totalMultaSeleccionada = r2(totalMultaSeleccionada + mCondo);
          const codC = String(r.inmueble || '').toUpperCase();
          if (codC) multasPorInmueble[codC] = r2((multasPorInmueble[codC] || 0) + mCondo);
        }
      } else if (r.referencia?.startsWith('RECIB-HIST-')) {
        const parts = r.referencia.split('-');
        const codInm = parts[2];
        const inm = userInms.find((i: any) => i.inmueble === codInm);
        if (inm) {
          const histRefs = rawRecibos.filter((x: any) => x.referencia?.startsWith(`RECIB-HIST-${codInm}-M`));
          const meses = histRefs.map((x: any) => ({ emision: x.emision || new Date().toISOString(), esUltimo: esUltimoMesHist(x.referencia, inm, histRefs.length) }));
          const d = calcularDeudaInmueble(inm, currentRateSnap, meses);
          const idx = histRefs.findIndex((x: any) => x.referencia === r.referencia);
          const multaMes = d.porMes[idx]?.multa || 0;
          if (multaMes > 0) {
            totalMultaSeleccionada = r2(totalMultaSeleccionada + multaMes);
            multasPorInmueble[codInm] = r2((multasPorInmueble[codInm] || 0) + multaMes);
          }
        }
      } else if (r.referencia?.startsWith('MULTA-')) {
        const mMulta = getReciboMonto(r);
        if (mMulta > 0) {
          totalMultaSeleccionada = r2(totalMultaSeleccionada + mMulta);
          const m = r.referencia.match(/^MULTA-(.+?)(?:-M\d+)?$/i);
          const codInm = (m ? m[1] : r.referencia.slice('MULTA-'.length)).toUpperCase();
          if (codInm) multasPorInmueble[codInm] = r2((multasPorInmueble[codInm] || 0) + mMulta);
        }
      }
      if (r.emision) {
        const ymEmi = parseYearMonthSafe(r.emision);
        if (ymEmi) {
          const lbl = `${mesesNombresPortal[ymEmi.monthIdx]} ${ymEmi.year}`;
          if (!mesesSeleccionadosLabels.includes(lbl)) mesesSeleccionadosLabels.push(lbl);
        }
      }
    });
    const periodosPagadosTexto = mesesSeleccionadosLabels.length === 1
      ? mesesSeleccionadosLabels[0]
      : mesesSeleccionadosLabels.length === 2
        ? `${mesesSeleccionadosLabels[0]} y ${mesesSeleccionadosLabels[1]}`
        : mesesSeleccionadosLabels.length > 2
          ? `${mesesSeleccionadosLabels[0]} a ${mesesSeleccionadosLabels[mesesSeleccionadosLabels.length - 1]} (${mesesSeleccionadosLabels.length} meses)`
          : undefined;
    const codigosSeleccionados = Array.from(new Set(
      selectedReceiptRefs
        .map(ref => {
          const m = String(ref).match(/^(?:RECIB-HIST|CM|MULTA|RECIB-DEUDA)-(.+?)(?:-M\d+|-\d{2}-\d{4})?$/i);
          return m ? m[1].toUpperCase() : '';
        })
        .filter(Boolean)
    ));
    const codigosPrincipalesSeleccionados = Array.from(new Set(
      codigosSeleccionados.map((cod) => {
        const inm = userInms.find((i: any) => String(i.inmueble || '').trim().toUpperCase() === cod);
        const pid = inm?.padre_id ? String(inm.padre_id).trim().toUpperCase() : '';
        return pid || cod;
      })
    ));
    const deudaPreviaSnapshot = userInms
      .filter((i: any) => codigosSeleccionados.length === 0 || codigosSeleccionados.includes(String(i.inmueble || '').toUpperCase()))
      .map((i: any) => {
        const codU = String(i.inmueble || '').toUpperCase();
        const multaCalc = multasPorInmueble[codU] || Number(i.multa_bs) || 0;
        return {
          inmueble: i.inmueble,
          meses_deuda: Number(i.meses_deuda) || 0,
          multa_bs: multaCalc,
          deuda_congelada_bs: Number(i.deuda_congelada_bs) || 0,
        };
      });

    try {
      const res = await fetch('/api/contribuyente/pago', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          metodo: metodoEfectivo,
          facturaIds: facturaDbIds,
          reciboRefs: selectedReceiptRefs,
          convenioIds: convenioDbIds,
          servicioRefs: selectedServicios,
          montoRetencionIva: r2(rawRecibos.filter(r => selectedReceiptRefs.includes(r.referencia)).reduce((t, r) => t + getReciboRetencion(r), 0)),
          montoMulta: totalMultaSeleccionada,
          saldoFavorUsado: totalNotaCreditoAplicada,
          notasCreditoPorInmueble: descuentoNotaPorLocal,
          monto: montoTotal,
          tasa_bcv: effectiveTcmmv,
          montos: montosPorRecibo,
          deuda_previa: deudaPreviaSnapshot,
          periodos_pagados: periodosPagadosTexto,
          cod_inmueble: (codigosPrincipalesSeleccionados.length > 0 ? codigosPrincipalesSeleccionados : codigosSeleccionados).join(', '),
          referencia: transferenciasSubidas[0]?.referencia || formData.referencia,
          banco: transferenciasSubidas[0]?.banco || formData.bancoOrigen,
          bancoDestino: transferenciasSubidas[0]?.bancoDestino || formData.bancoDestino,
          fecha: transferenciasSubidas[0]?.fecha || formData.fecha,
          identidad,
          comprobanteUrl,
          transferencias: transferenciasSubidas.length > 0 ? transferenciasSubidas : undefined,
        })
      });

      const data = await res.json();

      if (res.ok) {
        setResult({
          type: metodoEfectivo === 'saldo_a_favor' ? 'approved' : 'success',
          msg: metodoEfectivo === 'saldo_a_favor'
            ? '¡Pago aplicado exitosamente con su Nota de Crédito / Saldo a Favor!'
            : transferenciasSubidas.length > 1
              ? `¡Pago múltiple (${transferenciasSubidas.length} transferencias) reportado exitosamente! Sus comprobantes fueron enviados para validación.`
              : totalNotaCreditoAplicada > 0
                ? `¡Pago reportado exitosamente! Se aplicó su Nota de Crédito por Bs. ${formatBs(totalNotaCreditoAplicada)} y su comprobante fue enviado para validación.`
                : '¡Pago reportado exitosamente! Su comprobante fue enviado para validación por el equipo de Recaudación y Caja.'
        });
        
        // Bloquear inmediatamente las referencias reportadas
        const justPaidRefs = [...selectedReceiptRefs];
        setPagosPorVerificar(prev => [
          ...prev,
          {
            referencia: transferenciasSubidas[0]?.referencia || formData.referencia || 'SALDO-FAVOR',
            monto: montoTotal,
            detalles: JSON.stringify({ recibos: justPaidRefs, banco_destino: transferenciasSubidas[0]?.bancoDestino || formData.bancoDestino, saldo_usado: totalNotaCreditoAplicada })
          }
        ]);

        // Refrescar Notas de Crédito vigentes para reflejar de inmediato el consumo sin duplicados
        await fetchNotasCreditoVigentes(identidad, userInms);

        // Limpiar selecciones y formulario
        setSelectedReceiptRefs([]);
        setSelectedConvenioIds([]);
        setServiciosPend(prev => prev.filter(x => !selectedServicios.includes(x.referencia)));
        setSelectedServicios([]);
        setTransferenciasAgregadas([]);
        setMontoEditadoManual(false);
        setFormData({ bancoDestino: 'BANCAMIGA - 0172 - 0717', bancoOrigen: '', referencia: '', monto: '', fecha: '', comprobante: null });
        setMetodo('');
      } else {
        setResult({ type: 'error', msg: data.error || 'Error al procesar el pago.' });
      }
    } catch {
      setResult({ type: 'error', msg: 'Error de conexión. Intente de nuevo.' });
    } finally {
      setIsSubmitting(false);
    }
  };

  if (bloqueadoPorCondominio && rawRecibos.length === 0 && serviciosPend.length === 0 && conveniosData.length === 0) {
    const isCondoInm = (i: any) => {
      const a = (i?.actividad_principal || '').toLowerCase();
      return Boolean(
        i?.es_condominio ||
        i?.condominio_padre_id ||
        (a.includes('condominio') && !a.includes('oficina')) ||
        a.includes('padre en sigyr: urb')
      );
    };
    const condoInm = userInms.find(isCondoInm);
    const condoPadre = (condoInm as any)?.condominio_padre_id ||
      ((condoInm as any)?.actividad_principal?.match(/Padre en SIGYR:\s*(URB\d+)/i)?.[1]) ||
      ((condoInm as any)?.es_condominio ? condoInm?.inmueble : null);
    const nombreCondo = (condoPadre && condoNames[condoPadre]) || condoPadre || 'su Condominio';

    return (
      <div className="flex flex-col items-center justify-center p-8 mt-10 bg-white rounded-2xl shadow-sm border border-purple-200 max-w-2xl mx-auto text-center">
        <div className="w-16 h-16 rounded-full bg-purple-100 flex items-center justify-center text-purple-600 mb-4 border border-purple-200">
          <Building className="w-8 h-8" />
        </div>
        <span className="text-xs font-bold uppercase tracking-wider text-purple-700 bg-purple-50 px-3 py-1 rounded-full border border-purple-200 mb-2">
          Régimen de Condominio
        </span>
        <h2 className="text-2xl font-black text-slate-800 mb-2">Pago Gestionado por Condominio</h2>
        <div className="bg-purple-50/70 border border-purple-200 rounded-xl p-4 my-3 text-left w-full">
          <p className="text-xs text-purple-900">
            <strong>Inmueble(s):</strong> {userInms.map(i => i.inmueble).join(', ') || portalDoc}
          </p>
          <p className="text-xs text-purple-900 mt-1">
            <strong>Condominio Adscrito:</strong> {nombreCondo} {condoPadre ? `(${condoPadre})` : ''}
          </p>
        </div>
        <p className="text-slate-600 text-sm leading-relaxed max-w-lg">
          Su inmueble pertenece al régimen de condominio. El servicio de aseo urbano se factura y cancela de forma centralizada a través de la administración del condominio.
          <br /><br />
          <strong>Este portal no emite deudas individuales ni admite pagos directos para este inmueble.</strong> Para consultar el estado de solvencia o realizar pagos de aseo urbano, por favor contacte directamente a la administración de su condominio.
        </p>
        <div className="w-full mt-6 text-left"><DeudaCondominiosPortal identidad={portalDoc} /></div>
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-6xl mx-auto mt-4 pb-16">
      
      {/* Encabezado */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 bg-gradient-to-r from-slate-900 to-slate-800 text-white p-5 rounded-2xl shadow-sm">
        <div>
          <h1 className="text-xl font-black flex items-center gap-2">
            <CreditCard className="w-6 h-6 text-emerald-400" />
            Reporte y Cancelación de Pagos
          </h1>
          <p className="text-xs text-slate-300 mt-1">
            Seleccione sus períodos pendientes y reporte su comprobante de transferencia bancaria oficial.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <div className="bg-white/10 px-3 py-1.5 rounded-lg border border-white/10 text-right">
            <span className="text-[10px] text-slate-400 uppercase tracking-wider block font-semibold">Tasa Vigente BCV</span>
            <span className="text-sm font-black text-emerald-400">Bs. {formatBs(effectiveTcmmv)}</span>
          </div>
        </div>
      </div>

      {/* Deuda en condominios: solo se muestra, no se paga aquí */}
      <DeudaCondominiosPortal identidad={portalDoc} />

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        
        {/* Columna Izquierda: Selección de Deudas Agrupadas (7 cols) */}
        <div className="lg:col-span-7 space-y-5">

          {/* Tarjeta de Cuentas Recaudadoras */}
          <div className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden">
            <div className="bg-gradient-to-r from-blue-700 to-indigo-800 px-4 py-3 flex items-center justify-between text-white">
              <h2 className="font-bold uppercase flex items-center gap-2 text-xs tracking-wide">
                <Building className="w-4 h-4 text-blue-200" />
                Cuentas Recaudadoras Oficiales (IAMEC)
              </h2>
              <span className="text-[10px] font-bold bg-white/20 text-white px-2 py-0.5 rounded">
                Bancamiga & Banesco
              </span>
            </div>
            
            <div className="p-4 grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* Bancamiga */}
              <div className="bg-blue-50/60 border border-blue-200 rounded-xl p-3.5 flex flex-col justify-between">
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <span className="font-black text-blue-900 text-xs tracking-wide flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full bg-blue-600 inline-block"></span>
                      BANCAMIGA (0172)
                    </span>
                    <span className="text-[10px] bg-blue-100 text-blue-800 px-1.5 py-0.5 rounded font-bold">Cta Corriente</span>
                  </div>
                  <span className="text-slate-500 font-medium block text-[11px]">Número de Cuenta (20 dígitos):</span>
                  <div className="flex items-center gap-2 mt-1">
                    <span className="font-mono bg-white px-2.5 py-1.5 rounded-lg text-slate-800 font-bold border border-blue-200 text-xs tracking-wider flex-1 select-all">
                      01720110711101340717
                    </span>
                    <button 
                      type="button"
                      className="text-blue-600 hover:text-blue-800 transition-colors p-1.5 bg-white hover:bg-blue-100 rounded-lg border border-blue-200" 
                      title="Copiar número de cuenta Bancamiga"
                      onClick={() => navigator.clipboard?.writeText('01720110711101340717')}
                    >
                      <FileText className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
                <div className="mt-3 pt-2.5 border-t border-blue-200/60 text-[11px] text-slate-600 leading-tight">
                  <span className="text-slate-400 block text-[10px]">Beneficiario / R.I.F.:</span>
                  <strong className="text-slate-800">IAMEC BANCAMIGA</strong>
                  <span className="text-slate-500 block font-mono text-[10px] mt-0.5">R.I.F.: G-200086149</span>
                </div>
              </div>

              {/* Banesco */}
              <div className="bg-emerald-50/60 border border-emerald-200 rounded-xl p-3.5 flex flex-col justify-between">
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <span className="font-black text-emerald-900 text-xs tracking-wide flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full bg-emerald-600 inline-block"></span>
                      BANESCO (0134)
                    </span>
                    <span className="text-[10px] bg-emerald-100 text-emerald-800 px-1.5 py-0.5 rounded font-bold">Cta Corriente</span>
                  </div>
                  <span className="text-slate-500 font-medium block text-[11px]">Número de Cuenta (20 dígitos):</span>
                  <div className="flex items-center gap-2 mt-1">
                    <span className="font-mono bg-white px-2.5 py-1.5 rounded-lg text-slate-800 font-bold border border-emerald-200 text-xs tracking-wider flex-1 select-all">
                      01341089590001008636
                    </span>
                    <button 
                      type="button"
                      className="text-emerald-600 hover:text-emerald-800 transition-colors p-1.5 bg-white hover:bg-emerald-100 rounded-lg border border-emerald-200" 
                      title="Copiar número de cuenta Banesco"
                      onClick={() => navigator.clipboard?.writeText('01341089590001008636')}
                    >
                      <FileText className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
                <div className="mt-3 pt-2.5 border-t border-emerald-200/60 text-[11px] text-slate-600 leading-tight">
                  <span className="text-slate-400 block text-[10px]">Beneficiario / R.I.F.:</span>
                  <strong className="text-slate-800">IAMEC</strong>
                  <span className="text-slate-500 block font-mono text-[10px] mt-0.5">R.I.F.: G-200086149</span>
                </div>
              </div>
            </div>
          </div>

          {/* Panel Principal: Selector de Deudas */}
          <div className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden">
            
            {/* Header del Selector con Toolbar */}
            <div className="bg-slate-50 px-4 py-3 border-b border-slate-200 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <CheckSquare className="w-4 h-4 text-emerald-600" />
                <h2 className="font-bold text-slate-800 text-xs uppercase tracking-wide">
                  Seleccionar Recibos a Cancelar
                </h2>
                <span className="text-[10px] font-bold text-slate-500 bg-white px-2 py-0.5 rounded-full border border-slate-200">
                  {rawRecibos.length} recibos
                </span>
              </div>
              
              {/* Acciones Rápidas */}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleSelectAllGlobal}
                  className="text-[11px] font-bold text-emerald-700 hover:text-emerald-800 bg-emerald-50 hover:bg-emerald-100 px-2.5 py-1 rounded border border-emerald-200 transition-colors flex items-center gap-1"
                >
                  <CheckSquare2 className="w-3.5 h-3.5" />
                  Seleccionar Todo
                </button>
                <button
                  type="button"
                  onClick={handleDeselectAllGlobal}
                  className="text-[11px] font-bold text-slate-600 hover:text-slate-800 bg-white hover:bg-slate-100 px-2.5 py-1 rounded border border-slate-200 transition-colors flex items-center gap-1"
                >
                  <Square className="w-3.5 h-3.5" />
                  Limpiar
                </button>
              </div>
            </div>

            {/* Lista de Inmuebles Agrupados */}
            <div className="p-4 space-y-4">
              {loading ? (
                <div className="text-center py-10 text-slate-400 text-xs">
                  Cargando recibos y propiedades sincronizadas...
                </div>
              ) : localGroups.length === 0 ? (
                <div className="text-center py-10 text-slate-500 text-xs">
                  No posee recibos ni deudas pendientes registradas.
                </div>
              ) : (
                localGroups.map((group) => {
                  const isExpanded = expandedLocals[group.localId] ?? true;
                  const allGroupSelected = group.allReceiptRefs.length > 0 &&
                    group.allReceiptRefs.filter(r => !isItemPending(r)).every(r => selectedReceiptRefs.includes(r));
                  const anyGroupSelected = group.allReceiptRefs.some(r => selectedReceiptRefs.includes(r));

                  return (
                    <div 
                      key={group.localId} 
                      className={`border rounded-xl overflow-hidden transition-all shadow-sm ${
                        anyGroupSelected ? 'border-emerald-300 ring-1 ring-emerald-200' : 'border-slate-200 bg-white'
                      }`}
                    >
                      {/* Cabecera del Inmueble / Local */}
                      <div className="bg-slate-50/90 px-3.5 py-2.5 border-b border-slate-200 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2">
                        <div className="flex items-center gap-2.5 flex-1 min-w-0">
                          <button
                            type="button"
                            onClick={() => toggleExpandLocal(group.localId)}
                            className="p-1 hover:bg-slate-200 rounded text-slate-500 transition-colors"
                            title={isExpanded ? 'Contraer' : 'Desplegar'}
                          >
                            {isExpanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                          </button>

                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-black text-slate-800 text-xs tracking-wide">
                                {group.localId}
                              </span>
                              {(group as any).isCondo ? (
                                <span className="bg-purple-100 text-purple-800 text-[10px] font-black px-2 py-0.5 rounded flex items-center gap-1 border border-purple-200">
                                  <Building className="w-3 h-3 text-purple-600" />
                                  Régimen de Condominio
                                </span>
                              ) : group.isUnified ? (
                                <span className="bg-purple-100 text-purple-800 text-[10px] font-black px-2 py-0.5 rounded flex items-center gap-1 border border-purple-200">
                                  <Store className="w-3 h-3 text-purple-600" />
                                  {group.inms.length} Actividades Consolidadas
                                </span>
                              ) : (
                                <span className="bg-blue-50 text-blue-800 text-[10px] font-bold px-2 py-0.5 rounded border border-blue-200">
                                  {group.tipo}
                                </span>
                              )}
                              {group.inms.some((i: any) => i.agente_retencion === true) && (
                                <span className="bg-amber-100 text-amber-800 text-[10px] font-black px-2 py-0.5 rounded flex items-center gap-1 border border-amber-300">
                                  <ShieldCheck className="w-3 h-3 text-amber-600" />
                                  Agente de Retención (75% IVA Retenido)
                                </span>
                              )}
                              {notasPorLocalMap[group.localId]?.totalBs > 0 && (
                                <span className="bg-emerald-100 text-emerald-900 text-[10px] font-black px-2 py-0.5 rounded flex items-center gap-1 border border-emerald-300">
                                  <Sparkles className="w-3 h-3 text-emerald-600" />
                                  Notas de Crédito / Saldo a Favor: Bs. {formatBs(notasPorLocalMap[group.localId].totalBs)}
                                </span>
                              )}
                            </div>
                            {group.direccion && group.direccion !== '0 0' && (
                              <p className="text-[11px] text-slate-500 truncate mt-0.5 flex items-center gap-1" title={group.direccion}>
                                <MapPin className="w-3 h-3 flex-shrink-0 text-slate-400" />
                                {group.direccion}
                              </p>
                            )}
                          </div>
                        </div>

                        {/* Monto del Grupo y Botón Seleccionar Inmueble */}
                        {(group as any).isCondo ? (
                          <div className="flex items-center gap-2 self-end sm:self-center">
                            <span className="text-[11px] font-bold text-purple-700 bg-purple-100/80 px-2.5 py-1 rounded-lg border border-purple-200 whitespace-nowrap flex items-center gap-1">
                              <Lock className="w-3 h-3 text-purple-600" />
                              Cancela por Condominio
                            </span>
                          </div>
                        ) : (
                          <div className="flex items-center gap-2 self-end sm:self-center">
                            {group.allReceiptRefs.length === 0 ? (
                              <span className="text-[11px] font-black text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-1 rounded-lg whitespace-nowrap">
                                ✅ Al día (Bs. 0,00)
                              </span>
                            ) : group.allReceiptRefs.every(r => isItemPending(r)) ? (
                              <span className="text-[10px] font-bold text-amber-800 bg-amber-100 border border-amber-300 px-2.5 py-1 rounded-lg whitespace-nowrap">
                                En Verificación Bancaria
                              </span>
                            ) : (
                              <>
                                <span className="text-xs font-black text-slate-700 bg-white px-2.5 py-1 rounded-lg border border-slate-200 whitespace-nowrap">
                                  Bs. {formatBs(group.totalBs)}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => toggleLocalAll(group.allReceiptRefs)}
                                  className={`text-[11px] font-bold px-2.5 py-1 rounded transition-colors whitespace-nowrap border ${
                                    allGroupSelected 
                                      ? 'bg-emerald-600 text-white border-emerald-600 hover:bg-emerald-700' 
                                      : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                                  }`}
                                >
                                  {allGroupSelected ? 'Deseleccionar' : 'Elegir Todo'}
                                </button>
                              </>
                            )}
                          </div>
                        )}
                      </div>

                      {/* Contenido Desplegable */}
                      {isExpanded && (
                        (group as any).isCondo ? (
                          <div className="p-4 bg-purple-50/40 space-y-3">
                            <div className="p-3.5 bg-purple-100/70 border border-purple-200 rounded-xl text-xs text-purple-900 flex items-start gap-2.5">
                              <Building className="w-5 h-5 text-purple-700 shrink-0 mt-0.5" />
                              <div>
                                <p className="font-bold text-purple-950 text-sm">
                                  Inmueble en Régimen de Condominio
                                </p>
                                <p className="mt-1 text-purple-800 leading-relaxed">
                                  Este inmueble pertenece al condominio:{' '}
                                  <strong>{(group as any).condoNombre || (group as any).condoPadreId}</strong>{' '}
                                  {(group as any).condoPadreId ? `(${(group as any).condoPadreId})` : ''}.
                                  El pago del servicio de aseo urbano se liquida de forma centralizada por la administración de dicho condominio.
                                </p>
                                <p className="mt-1.5 font-semibold text-purple-950">
                                  Para verificar posibles multas de esta unidad o gestionar cualquier pago pendiente, por favor comuníquese con nuestro Call Center de Atención al Contribuyente vía WhatsApp al <strong>+58 424-4282365</strong>:
                                </p>
                                <div className="mt-2.5">
                                  <a
                                    href={`https://wa.me/584244282365?text=${encodeURIComponent(`Hola, deseo verificar multas o pagos pendientes de mi unidad ${group.localId} en ${(group as any).condoNombre || (group as any).condoPadreId || 'condominio'}.`)}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex items-center gap-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold px-3.5 py-2 rounded-lg text-xs shadow-xs transition-colors"
                                  >
                                    <span>💬 Contactar Call Center por WhatsApp (+58 424-4282365)</span>
                                  </a>
                                </div>
                              </div>
                            </div>
                            {/* Lista informativa de actividades */}
                            <div className="bg-white rounded-xl border border-purple-100 overflow-hidden shadow-xs">
                              <div className="px-3.5 py-2 bg-purple-50 border-b border-purple-100 text-[10px] font-bold uppercase tracking-wider text-purple-800 flex items-center justify-between">
                                <span>Unidades / Actividades Asociadas ({group.inms.length})</span>
                                <span>Estatus</span>
                              </div>
                              <div className="divide-y divide-slate-100 text-xs">
                                {group.inms.map((inm: any) => (
                                  <div key={inm.inmueble} className="px-3.5 py-2.5 flex items-center justify-between gap-2 hover:bg-slate-50 transition-colors">
                                    <div>
                                      <span className="font-mono font-bold text-slate-800">{inm.inmueble}</span>
                                      <span className="text-slate-500 ml-2">{formatActividad(inm.actividad_principal)}</span>
                                    </div>
                                    <span className="text-[10px] font-bold px-2 py-0.5 bg-purple-100 text-purple-800 rounded-full border border-purple-200">
                                      Cancela por Condominio
                                    </span>
                                  </div>
                                ))}
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div className="p-2.5 space-y-2 bg-slate-50/40">
                          {/* Banner de Verificación de Multas por WhatsApp para condominios por abono/individual y sus hijos */}
                          {group.inms.some((i: any) => i.esSesionCondominioMatriz || i.condominio_padre_id || isCondominioPagoIndividual(i)) && (
                            <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-950 flex items-start gap-2.5">
                              <Building className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                              <div className="space-y-1.5 flex-1">
                                <p className="font-bold text-amber-900">
                                  Verificación de Multas en Régimen de Condominio (Pago por Abono / Individual):
                                </p>
                                <p className="text-[11px] text-amber-900/90 leading-relaxed">
                                  Los montos mostrados a continuación corresponden únicamente al servicio ordinario de aseo urbano. Para <strong>verificar posibles multas o gestionar el pago de multas pendientes</strong> de este código ({group.localId}), comuníquese con nuestro <strong>Call Center vía WhatsApp al +58 424-4282365</strong>:
                                </p>
                                <div>
                                  <a
                                    href={`https://wa.me/584244282365?text=${encodeURIComponent(`Hola, deseo verificar multas pendientes del código ${group.localId} en condominio.`)}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex items-center gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold px-3 py-1.5 rounded-lg text-[11px] shadow-2xs transition-colors"
                                  >
                                    <span>💬 Verificar Multas por WhatsApp (+58 424-4282365)</span>
                                  </a>
                                </div>
                              </div>
                            </div>
                          )}
                          {/* Banner de Nota de Crédito / Saldo a Favor exclusivo de este Inmueble (idéntico a Caja) */}
                          {notasPorLocalMap[group.localId]?.totalBs > 0 && (
                            <div className="bg-gradient-to-r from-emerald-50 to-teal-50 border-2 border-emerald-300 rounded-xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 shadow-xs">
                              <div className="space-y-1 min-w-0">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="text-[11px] font-black uppercase tracking-wider text-emerald-900 flex items-center gap-1">
                                    📜 Notas de Crédito / Saldo a Favor ({group.localId})
                                  </span>
                                </div>
                                {notasPorLocalMap[group.localId].items.some(it => it.motivo) && (
                                  <p className="text-[10px] text-emerald-800 truncate" title={notasPorLocalMap[group.localId].items.map(it => it.motivo).join(' • ')}>
                                    {notasPorLocalMap[group.localId].items.map(it => it.motivo).join(' • ')}
                                  </p>
                                )}
                                <label className="inline-flex items-center gap-2 cursor-pointer select-none pt-0.5">
                                  <input
                                    type="checkbox"
                                    checked={usarNotaPorLocal[group.localId] ?? true}
                                    onChange={(e) => setUsarNotaPorLocal(prev => ({ ...prev, [group.localId]: e.target.checked }))}
                                    className="w-4 h-4 text-emerald-600 rounded border-emerald-400 focus:ring-emerald-500"
                                  />
                                  <span className="text-[11px] font-bold text-emerald-900">
                                    Aplicar / Cancelar con este saldo
                                  </span>
                                </label>
                              </div>
                              <div className="text-left sm:text-right shrink-0">
                                <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-700 block">
                                  Saldo Disponible
                                </span>
                                <span className="text-base font-black text-emerald-700">
                                  Bs. {formatBs(notasPorLocalMap[group.localId].totalBs)}
                                </span>
                                {(descuentoNotaPorLocal[group.localId] || 0) > 0 && (
                                  <span className="block text-[10px] font-black text-emerald-900 bg-emerald-200/70 px-2 py-0.5 rounded mt-0.5">
                                    Descontando: - Bs. {formatBs(descuentoNotaPorLocal[group.localId])}
                                  </span>
                                )}
                              </div>
                            </div>
                          )}
                          {/* CASO 1: Local Unificado (Múltiples Actividades en el mismo local agrupadas por MES) */}
                          {group.allReceiptRefs.length === 0 ? (
                            <div className="p-2.5 rounded-lg border border-emerald-200 bg-emerald-50/50 text-xs font-medium text-emerald-800">
                              Este inmueble no posee recibos pendientes por pagar.
                            </div>
                          ) : group.isUnified ? (
                            group.monthlyGroups.map((month) => {
                              const isMonthSelected = month.receiptRefs.every(r => selectedReceiptRefs.includes(r));
                              const isPending = month.anyPending;

                              return (
                                <div 
                                  key={month.monthKey}
                                  className={`p-2.5 rounded-lg border transition-colors ${
                                    isPending
                                      ? 'bg-amber-50/50 border-amber-200 opacity-80'
                                      : isMonthSelected
                                        ? 'bg-emerald-50 border-emerald-300 ring-1 ring-emerald-300'
                                        : 'bg-white border-slate-200 hover:border-slate-300'
                                  }`}
                                >
                                  {/* Encabezado del Período Mensual Unificado */}
                                  <div className="flex items-center justify-between gap-2">
                                    <label className="flex items-center gap-2.5 cursor-pointer flex-1 min-w-0">
                                      <input 
                                        type="checkbox"
                                        disabled={isPending}
                                        checked={isMonthSelected && !isPending}
                                        onChange={() => toggleMonthGroup(month.receiptRefs)}
                                        className="w-4 h-4 text-emerald-600 rounded border-slate-300 focus:ring-emerald-500 disabled:opacity-40"
                                      />
                                      <div className="min-w-0">
                                        <div className="flex items-center gap-1.5 flex-wrap">
                                          <span className="font-bold text-xs text-slate-800 uppercase tracking-wide">
                                            {month.monthLabel}
                                          </span>
                                          <span className="text-[10px] font-semibold text-purple-700 bg-purple-50 px-1.5 py-0.5 rounded border border-purple-200">
                                            {month.items.length} Actividades
                                          </span>
                                          {isPending && (
                                            <span className="text-[10px] font-black bg-amber-100 text-amber-900 border border-amber-300 px-1.5 py-0.2 rounded uppercase">
                                              En Verificación
                                            </span>
                                          )}
                                        </div>
                                      </div>
                                    </label>

                                    <span className="font-black text-xs text-slate-800 whitespace-nowrap">
                                      {isPending ? (
                                        <span className="text-[10px] font-bold text-amber-800 bg-amber-100 border border-amber-300 px-1.5 py-0.5 rounded">
                                          En Verificación
                                        </span>
                                      ) : (
                                        `Bs. ${formatBs(month.totalBs)}`
                                      )}
                                    </span>
                                  </div>

                                  {/* Desglose de actividades compañeras incluidas en este mes */}
                                  <div className="mt-2 pl-6 pt-1.5 border-t border-slate-100 space-y-1 text-[11px] text-slate-600">
                                    {month.items.map((it) => (
                                      <div key={it.referencia} className="flex justify-between items-center text-[10px]">
                                        <span className="truncate pr-2">
                                          • <strong className="text-slate-700">{it.inmId}</strong>: {it.actividad}
                                        </span>
                                        <span className="font-mono text-slate-600 whitespace-nowrap">
                                          {isItemPending(it.referencia) ? (
                                            <span className="text-[9px] font-bold text-amber-800 bg-amber-100 border border-amber-300 px-1 py-0.2 rounded">
                                              En Verificación
                                            </span>
                                          ) : (
                                            `Bs. ${formatBs(it.monto)}`
                                          )}
                                        </span>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              );
                            })
                          ) : (
                            /* CASO 2: Inmueble Único (Lista mes a mes directa) */
                            group.singleItems.map((item) => {
                              const isItemSel = selectedReceiptRefs.includes(item.referencia);
                              const isPending = isItemPending(item.referencia);
                              const isCondoBlocked = item.bloqueadoCondominio === true;
                              const isDisabled = isPending || isCondoBlocked;

                              return (
                                <label 
                                  key={item.referencia}
                                  className={`flex items-start gap-2.5 p-2 rounded-lg border transition-colors ${
                                    isCondoBlocked 
                                      ? 'border-slate-200 bg-slate-100/70 opacity-70 cursor-not-allowed'
                                      : isPending
                                        ? 'border-amber-200 bg-amber-50/50 opacity-80 cursor-not-allowed'
                                        : isItemSel 
                                          ? 'border-emerald-400 bg-emerald-50/70 ring-1 ring-emerald-300 cursor-pointer' 
                                          : 'border-slate-200 hover:bg-slate-50 bg-white cursor-pointer'
                                  }`}
                                >
                                  <div className="pt-0.5">
                                    <input 
                                      type="checkbox"
                                      disabled={isDisabled}
                                      checked={isItemSel && !isDisabled}
                                      onChange={() => toggleSingleReceipt(item.referencia)}
                                      className="w-4 h-4 text-emerald-600 rounded border-slate-300 focus:ring-emerald-500 disabled:opacity-40"
                                    />
                                  </div>
                                  <div className="flex-1 min-w-0">
                                    <div className="flex justify-between items-start gap-2">
                                      <div className="min-w-0">
                                        <span className="font-bold text-xs text-slate-800 block truncate">
                                          {item.concepto}
                                        </span>
                                        <span className="text-[10px] text-slate-500 block truncate">
                                          {item.actividad}
                                        </span>
                                      </div>
                                      <span className="font-bold text-xs text-slate-800 whitespace-nowrap">
                                        {isPending ? (
                                          <span className="text-[10px] font-bold text-amber-800 bg-amber-100 border border-amber-300 px-1.5 py-0.5 rounded">
                                            En Verificación
                                          </span>
                                        ) : (
                                          `Bs. ${formatBs(item.monto)}`
                                        )}
                                      </span>
                                    </div>
                                    {isPending && (
                                      <span className="text-[10px] font-black bg-amber-100 text-amber-900 border border-amber-300 px-1.5 py-0.2 rounded uppercase inline-block mt-1">
                                        En Verificación
                                      </span>
                                    )}
                                    {isCondoBlocked && (
                                      <span className="text-[10px] font-black bg-amber-100 text-amber-900 border border-amber-300 px-1.5 py-0.2 rounded uppercase inline-block mt-1">
                                        Condominio Centralizado
                                      </span>
                                    )}
                                  </div>
                                </label>
                              );
                            })
                          )}
                        </div>
                      )
                    )}
                    </div>
                  );
                })
              )}

              {/* Convenios Activos si existen */}
              {conveniosData.length > 0 && (
                <div className="border border-blue-200 bg-blue-50/30 rounded-xl p-3 space-y-2 mt-4">
                  <span className="text-xs font-bold text-blue-900 uppercase block">
                    Convenios de Pago Activos
                  </span>
                  {conveniosData.map(c => {
                    const isSel = selectedConvenioIds.includes(c.id);
                    return (
                      <label 
                        key={c.id}
                        className={`flex items-center justify-between p-2.5 rounded-lg border cursor-pointer transition-colors ${
                          isSel ? 'border-blue-400 bg-blue-50 ring-1 ring-blue-300' : 'border-slate-200 bg-white hover:bg-slate-50'
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <input 
                            type="checkbox"
                            checked={isSel}
                            onChange={() => toggleConvenio(c.id)}
                            className="w-4 h-4 text-blue-600 rounded border-slate-300 focus:ring-blue-500"
                          />
                          <span className="text-xs font-bold text-slate-800">{c.concepto}</span>
                        </div>
                        <span className="text-xs font-bold text-slate-800">Bs. {formatBs(c.monto)}</span>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Servicios Especiales / Extraordinarios pendientes */}
            {serviciosPend.length > 0 && (
              <div className="mx-4 mb-4 border border-emerald-200 bg-emerald-50/40 rounded-xl p-3 space-y-2">
                <span className="text-xs font-bold text-emerald-900 uppercase block">Servicios Especiales y Extraordinarios</span>
                {serviciosPend.map(x => {
                  const isSel = selectedServicios.includes(x.referencia);
                  return (
                    <label key={x.referencia} className={`flex items-center justify-between gap-2 p-2.5 rounded-lg border cursor-pointer transition-colors ${isSel ? 'border-emerald-400 bg-emerald-50 ring-1 ring-emerald-300' : 'border-slate-200 bg-white hover:bg-slate-50'}`}>
                      <div className="flex items-center gap-2 min-w-0">
                        <input type="checkbox" checked={isSel}
                          onChange={() => setSelectedServicios(p => p.includes(x.referencia) ? p.filter(r => r !== x.referencia) : [...p, x.referencia])}
                          className="w-4 h-4 text-emerald-600 rounded border-slate-300 focus:ring-emerald-500" />
                        <span className="text-xs font-bold text-slate-800 truncate">{x.descripcion}</span>
                      </div>
                      <span className="text-xs font-bold text-slate-800 shrink-0">Bs. {formatBs(Number(x.monto) || 0)}</span>
                    </label>
                  );
                })}
              </div>
            )}

            {/* Footer de Selección */}
            <div className="bg-slate-50 p-4 border-t border-slate-200 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
              <div>
                <span className="text-xs font-semibold text-slate-600 block">Total Períodos Seleccionados:</span>
                <span className="text-[11px] text-slate-500">
                  {totalMesesSeleccionados > 0 ? `${totalMesesSeleccionados} mes${totalMesesSeleccionados !== 1 ? 'es' : ''} a pagar` : `${selectedReceiptRefs.length} recibos`}
                  {selectedReceiptRefs.length > totalMesesSeleccionados && totalMesesSeleccionados > 0 ? ` (${selectedReceiptRefs.length} conceptos unificados)` : ''}
                  {selectedConvenioIds.length > 0 ? ` • ${selectedConvenioIds.length} convenio(s)` : ''}
                  {selectedServicios.length > 0 ? ` • ${selectedServicios.length} serv. especial(es)` : ''}
                </span>
              </div>
              {(totalRetencionRecibos > 0 || totalNotaCreditoAplicada > 0) ? (
                <div className="text-right space-y-0.5">
                  <div className="text-[11px] text-slate-500">
                    Subtotal Facturado: <span className="font-bold text-slate-700">Bs. {formatBs(totalMontoRecibosBruto + totalMontoConvenios + totalMontoServicios)}</span>
                  </div>
                  {totalRetencionRecibos > 0 && (
                    <div className="text-[11px] text-amber-700 font-semibold">
                      IVA Retenido 75% (SENIAT): <span className="font-black text-amber-800">- Bs. {formatBs(totalRetencionRecibos)}</span>
                    </div>
                  )}
                  {totalNotaCreditoAplicada > 0 && (
                    <div className="text-[11px] text-emerald-700 font-semibold">
                      Nota de Crédito / Saldo a Favor ({Object.keys(descuentoNotaPorLocal).join(', ')}):{' '}
                      <span className="font-black text-emerald-800">- Bs. {formatBs(totalNotaCreditoAplicada)}</span>
                    </div>
                  )}
                  <div className="pt-1 border-t border-slate-200">
                    <span className="text-[10px] text-slate-400 uppercase tracking-wider block font-semibold">Total a Transferir</span>
                    <span className="font-black text-xl text-emerald-600">Bs. {formatBs(montoTotal)}</span>
                  </div>
                </div>
              ) : (
                <div className="text-right">
                  <span className="text-[10px] text-slate-400 uppercase tracking-wider block font-semibold">Total a Pagar</span>
                  <span className="font-black text-xl text-emerald-600">Bs. {formatBs(montoTotal)}</span>
                </div>
              )}
            </div>

          </div>

        </div>

        {/* Columna Derecha: Formulario de Reporte de Pago (5 cols) */}
        <div className="lg:col-span-5 space-y-5">
          <div className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden sticky top-4">
            
            <div className="bg-slate-50 px-5 py-3.5 border-b border-slate-200">
              <h2 className="font-bold text-slate-800 uppercase flex items-center gap-2 text-xs tracking-wide">
                <CreditCard className="w-4 h-4 text-emerald-600" />
                Reportar Comprobante
              </h2>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Ingrese los detalles de la transferencia realizada.
              </p>
            </div>

            <form onSubmit={handleSubmit} className="p-5 space-y-4">
              
              {/* Alerta de Resultado */}
              {result && (
                <div className={`p-3 rounded-lg flex items-start gap-2 text-xs border ${
                  result.type === 'approved' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' :
                  result.type === 'success' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' :
                  'bg-red-50 border-red-200 text-red-800'
                }`}>
                  {result.type === 'error' ? (
                    <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5 text-red-600" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4 flex-shrink-0 mt-0.5 text-emerald-600" />
                  )}
                  <span className="font-medium">{result.msg}</span>
                </div>
              )}

              {/* Aviso si no ha seleccionado conceptos */}
              {deudaNetaAntesDeNota === 0 && !result && (
                <div className="bg-amber-50 border border-amber-200 text-amber-800 p-3 rounded-lg text-xs flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5 text-amber-600" />
                  <div>
                    <span className="font-bold block">Seleccione los períodos</span>
                    Elija los recibos que desea cancelar en la columna de la izquierda para continuar.
                  </div>
                </div>
              )}

              {/* Resumen de Nota de Crédito Aplicada en el formulario */}
              {totalNotaCreditoAplicada > 0 && (
                <div className="bg-emerald-50 border border-emerald-300 text-emerald-900 p-3 rounded-lg text-xs space-y-1">
                  <div className="flex items-center justify-between font-bold">
                    <span>📜 Nota de Crédito Aplicada ({Object.keys(descuentoNotaPorLocal).join(', ')})</span>
                    <span className="font-black text-emerald-700">- Bs. {formatBs(totalNotaCreditoAplicada)}</span>
                  </div>
                  <p className="text-[10px] text-emerald-800">
                    {montoTotal > 0
                      ? `Su saldo a favor se descuenta automáticamente. Solo debe transferir la diferencia de Bs. ${formatBs(montoTotal)}.`
                      : 'Su Nota de Crédito cubre el 100% de los períodos seleccionados.'}
                  </p>
                </div>
              )}

              {/* Selector de Método */}
              <div>
                <label className="block text-[11px] font-bold text-slate-700 uppercase mb-2">
                  Método de Pago <span className="text-red-500">*</span>
                </label>

                {/* Aviso: Punto de Venta solo en oficina */}
                <div className="flex items-start gap-2.5 bg-blue-50/60 border border-blue-200 rounded-lg p-2.5 mb-2.5 text-xs text-blue-900">
                  <MapPin className="w-4 h-4 text-blue-600 flex-shrink-0 mt-0.5" />
                  <div>
                    <p className="font-bold text-[11px]">¿Desea pagar con Tarjeta de Débito?</p>
                    <p className="text-[10px] text-blue-800 mt-0.5">El Punto de Venta se encuentra disponible de forma presencial en las taquillas de Recaudación.</p>
                  </div>
                </div>

                {deudaNetaAntesDeNota > 0 && montoTotal === 0 && totalNotaCreditoAplicada > 0 ? (
                  <div className="space-y-3">
                    <div className="w-full p-3 rounded-lg border-2 border-emerald-500 bg-emerald-50/70 ring-1 ring-emerald-400 text-left flex items-start gap-3">
                      <Sparkles className="w-4 h-4 mt-0.5 flex-shrink-0 text-emerald-600" />
                      <div>
                        <p className="font-bold text-xs text-slate-800">Cancelación Total con Nota de Crédito / Saldo a Favor</p>
                        <p className="text-[10px] text-slate-600">Se descontarán Bs. {formatBs(totalNotaCreditoAplicada)} de su saldo a favor disponible.</p>
                      </div>
                    </div>
                    <button
                      type="submit"
                      disabled={isSubmitting}
                      className="w-full py-2.5 rounded-lg text-xs font-bold flex items-center justify-center gap-2 disabled:opacity-50 shadow-sm transition-all text-white bg-emerald-600 hover:bg-emerald-700 active:scale-[0.99]"
                    >
                      {isSubmitting ? 'Aplicando Nota de Crédito...' : (
                        <>
                          <CheckCircle2 className="w-4 h-4" />
                          Confirmar Pago con Nota de Crédito (Bs. {formatBs(totalNotaCreditoAplicada)})
                        </>
                      )}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={montoTotal === 0}
                    onClick={() => setMetodo('transferencia')}
                    className={`w-full p-3 rounded-lg border-2 text-left transition-all flex items-start gap-3 disabled:opacity-40 disabled:cursor-not-allowed ${
                      metodo === 'transferencia'
                        ? 'border-emerald-500 bg-emerald-50/60 ring-1 ring-emerald-400'
                        : 'border-slate-200 hover:border-slate-300 bg-white'
                    }`}
                  >
                    <ArrowRightLeft className={`w-4 h-4 mt-0.5 flex-shrink-0 ${metodo === 'transferencia' ? 'text-emerald-600' : 'text-slate-400'}`} />
                    <div>
                      <p className="font-bold text-xs text-slate-800">Transferencia Bancaria</p>
                      <p className="text-[10px] text-slate-500">Conciliación automática y validación por taquilla</p>
                    </div>
                  </button>
                )}
              </div>

              {/* Campos del Formulario de Transferencia */}
              {metodo === 'transferencia' && (
                <div className="space-y-3 pt-2">
                  {/* Lista de transferencias ya agregadas en Pago Múltiple */}
                  {transferenciasAgregadas.length > 0 && (
                    <div className="bg-indigo-50/70 border-2 border-indigo-200 rounded-xl p-3 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-black uppercase tracking-wider text-indigo-900">
                          🔗 Pago Múltiple ({transferenciasAgregadas.length} {transferenciasAgregadas.length === 1 ? 'transferencia agregada' : 'transferencias agregadas'})
                        </span>
                        <span className="text-xs font-black text-indigo-800">
                          Bs. {formatBs(totalTransferenciasAgregadas)}
                        </span>
                      </div>
                      <div className="space-y-1.5">
                        {transferenciasAgregadas.map((tr, idx) => (
                          <div
                            key={tr.id}
                            className="bg-white border border-indigo-200 rounded-lg px-2.5 py-2 flex items-center justify-between gap-2 text-xs"
                          >
                            <div className="min-w-0">
                              <div className="font-bold text-slate-800 flex items-center gap-1.5 flex-wrap">
                                <span className="bg-indigo-100 text-indigo-800 px-1.5 py-0.2 rounded text-[10px] font-black">
                                  #{idx + 1}
                                </span>
                                <span className="font-mono">Ref: {tr.referencia}</span>
                                <span className="text-emerald-700 font-black">Bs. {formatBs(tr.monto)}</span>
                              </div>
                              <div className="text-[10px] text-slate-500 truncate mt-0.5">
                                {tr.bancoOrigen} → {tr.bancoDestino.includes('0134') ? 'Banesco (0134)' : 'Bancamiga (0172)'} • {tr.fecha}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => handleQuitarTransferenciaLista(tr.id)}
                              className="p-1.5 text-rose-600 hover:bg-rose-50 rounded-lg transition-colors shrink-0"
                              title="Quitar esta transferencia"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                      <div className="pt-1.5 border-t border-indigo-200/80 flex items-center justify-between text-[11px]">
                        <span className="font-semibold text-indigo-900">
                          {montoRestanteTransferir > 0.01 ? 'Restante por cubrir:' : 'Total cubierto:'}
                        </span>
                        <span className={`font-black ${montoRestanteTransferir > 0.01 ? 'text-amber-700' : 'text-emerald-700'}`}>
                          {montoRestanteTransferir > 0.01
                            ? `Bs. ${formatBs(montoRestanteTransferir)}`
                            : `✓ Bs. ${formatBs(totalTransferenciasAgregadas)} / Bs. ${formatBs(montoTotal)}`}
                        </span>
                      </div>
                    </div>
                  )}

                  { (transferenciasAgregadas.length === 0 || montoRestanteTransferir > 0.01 || formData.referencia.length > 0 || formData.comprobante) && (
                    <>
                      <div>
                        <div className="flex items-center justify-between mb-1">
                          <label className="block text-[11px] font-bold text-slate-700 uppercase">
                            {transferenciasAgregadas.length > 0
                              ? `Monto Transferencia #${transferenciasAgregadas.length + 1} (Bs)`
                              : 'Monto a Transferir (Bs)'}{' '}
                            <span className="text-red-500">*</span>
                          </label>
                          {montoEditadoManual && montoRestanteTransferir > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                setMontoEditadoManual(false);
                                setFormData(prev => ({ ...prev, monto: formatBs(montoRestanteTransferir) }));
                              }}
                              className="text-[10px] font-bold text-blue-600 hover:text-blue-800 underline"
                            >
                              Usar restante (Bs. {formatBs(montoRestanteTransferir)})
                            </button>
                          )}
                        </div>
                        <div className="relative">
                          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 font-bold text-xs">Bs.</span>
                          <input 
                            type="text"
                            inputMode="decimal"
                            value={formData.monto}
                            onChange={(e) => {
                              setMontoEditadoManual(true);
                              setFormData({ ...formData, monto: e.target.value.replace(/[^0-9.,]/g, '') });
                            }}
                            placeholder={formatBs(montoRestanteTransferir)}
                            className="w-full border border-slate-300 bg-white focus:border-emerald-500 rounded-lg pl-9 pr-3 py-2 text-xs font-mono font-bold text-slate-800 outline-none"
                          />
                        </div>
                        <p className="text-[10px] text-slate-500 mt-1">
                          💡 Si pagó con <strong>varias transferencias (pago múltiple)</strong>, indique aquí el monto de la primera transferencia y pulse <strong>&ldquo;+ Agregar otra transferencia&rdquo;</strong> abajo.
                        </p>
                      </div>

                      <div>
                        <label className="block text-[11px] font-bold text-slate-700 uppercase mb-1">
                          Cuenta Receptora Oficial IAMEC <span className="text-red-500">*</span>
                        </label>
                        <select 
                          value={formData.bancoDestino}
                          onChange={(e) => setFormData({...formData, bancoDestino: e.target.value})}
                          className="w-full border border-blue-300 rounded-lg px-3 py-2 text-xs font-semibold text-slate-800 outline-none focus:border-blue-500 bg-blue-50/40"
                        >
                          <option value="BANCAMIGA - 0172 - 0717">Bancamiga (0172) - 01720110711101340717 (IAMEC BANCAMIGA)</option>
                          <option value="BANESCO - 0134 - 8636">Banesco (0134) - 01341089590001008636 (IAMEC)</option>
                        </select>
                      </div>

                      <div>
                        <label className="block text-[11px] font-bold text-slate-700 uppercase mb-1">
                          Banco Emisor Origen (Su Banco) <span className="text-red-500">*</span>
                        </label>
                        <select 
                          value={formData.bancoOrigen}
                          onChange={(e) => {
                            const nuevoOrigen = e.target.value;
                            const autoDestino = nuevoOrigen.includes('0134')
                              ? 'BANESCO - 0134 - 8636'
                              : nuevoOrigen.includes('0172')
                                ? 'BANCAMIGA - 0172 - 0717'
                                : formData.bancoDestino;
                            setFormData({...formData, bancoOrigen: nuevoOrigen, bancoDestino: autoDestino});
                          }}
                          className="w-full border border-slate-300 rounded-lg px-3 py-2 text-xs text-slate-800 outline-none focus:border-emerald-500 bg-white"
                        >
                          <option value="">-- Seleccione su banco --</option>
                          {bancos.map(b => <option key={b} value={b}>{b}</option>)}
                          <option value="OTRO">OTRO BANCO</option>
                        </select>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <div className="flex items-center justify-between mb-1">
                            <label className="block text-[11px] font-bold text-slate-700 uppercase">
                              Nro. de Referencia (Últimos 8 dígitos) <span className="text-red-500">*</span>
                            </label>
                            <span className={`text-[10px] font-mono font-semibold ${formData.referencia.length === 8 ? 'text-emerald-600' : 'text-slate-400'}`}>
                              {formData.referencia.length}/8
                            </span>
                          </div>
                          <input 
                            type="text"
                            inputMode="numeric"
                            maxLength={8}
                            placeholder="Últimos 8 dígitos (ej. 46561426)"
                            value={formData.referencia}
                            onPaste={(e) => {
                              e.preventDefault();
                              const pasted = (e.clipboardData?.getData('text') || '').replace(/\D/g, '');
                              if (!pasted) return;
                              const ult8 = pasted.length >= 8 ? pasted.slice(-8) : pasted.padStart(8, '0');
                              setFormData({ ...formData, referencia: ult8 });
                            }}
                            onChange={(e) => {
                              const d = e.target.value.replace(/\D/g, '');
                              setFormData({ ...formData, referencia: d.length > 8 ? d.slice(-8) : d });
                            }}
                            className={`w-full border rounded-lg px-3 py-2 text-xs text-slate-800 outline-none font-mono ${
                              formData.referencia.length > 0 && formData.referencia.length !== 8
                                ? 'border-amber-400 focus:border-amber-500 bg-amber-50/30'
                                : 'border-slate-300 focus:border-emerald-500'
                            }`}
                          />
                          {formData.referencia.length > 0 && formData.referencia.length !== 8 ? (
                            <p className="text-[10px] text-amber-600 mt-1 font-medium">
                              Debe tener exactamente 8 dígitos numéricos — últimos 8 del banco (faltan {8 - formData.referencia.length}){' '}
                              <button
                                type="button"
                                onClick={() => setFormData({ ...formData, referencia: formData.referencia.padStart(8, '0') })}
                                className="underline font-bold text-emerald-700 ml-1 cursor-pointer"
                              >
                                Completar con 0 adelante
                              </button>
                            </p>
                          ) : (
                            <p className="text-[10px] text-slate-400 mt-1">
                              Ingrese exactamente los últimos 8 dígitos del comprobante / estado de cuenta
                            </p>
                          )}
                        </div>
                        <div>
                          <label className="block text-[11px] font-bold text-slate-700 uppercase mb-1">
                            Fecha de Pago <span className="text-red-500">*</span>
                          </label>
                          <input 
                            type="date"
                            value={formData.fecha}
                            max={new Date().toISOString().split('T')[0]}
                            onChange={(e) => setFormData({...formData, fecha: e.target.value})}
                            className="w-full border border-slate-300 rounded-lg px-3 py-2 text-xs text-slate-800 outline-none focus:border-emerald-500"
                          />
                        </div>
                      </div>

                      <div>
                        <ComprobantePickerWithCamera
                          file={formData.comprobante}
                          onSelectFile={(f) => setFormData({ ...formData, comprobante: f })}
                          compressImage={compressImage}
                          label={transferenciasAgregadas.length > 0 ? `Comprobante Transferencia #${transferenciasAgregadas.length + 1}` : 'Comprobante de Transferencia'}
                          required={transferenciasAgregadas.length === 0}
                        />
                      </div>

                      {/* Botón para agregar esta transferencia y cargar otra (Pago Múltiple) */}
                      <button
                        type="button"
                        onClick={handleAgregarTransferenciaLista}
                        className="w-full py-2 px-3 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 border-2 border-dashed border-indigo-300 text-indigo-700 bg-indigo-50/50 hover:bg-indigo-100/70 transition-colors"
                      >
                        <Plus className="w-4 h-4" />
                        {transferenciasAgregadas.length === 0
                          ? 'Agregar esta transferencia y anexar otra (Pago Múltiple)'
                          : 'Agregar transferencia a la lista'}
                      </button>
                    </>
                  )}

                  {/* Botón de Enviar */}
                  {(() => {
                    const tieneActualCompleta =
                      formData.referencia.length === 8 &&
                      Boolean(formData.comprobante) &&
                      Boolean(formData.bancoOrigen) &&
                      Boolean(formData.fecha) &&
                      montoActualInputNum > 0;
                    const tieneActualParcial =
                      formData.referencia.length > 0 || Boolean(formData.comprobante);
                    const totalAcumulado = r2(
                      totalTransferenciasAgregadas + (tieneActualCompleta ? montoActualInputNum : 0)
                    );
                    const cubreDeuda = totalAcumulado + 0.05 >= montoTotal;
                    const puedeEnviar =
                      !isSubmitting &&
                      montoTotal > 0 &&
                      cubreDeuda &&
                      (tieneActualCompleta || (transferenciasAgregadas.length > 0 && !tieneActualParcial));
                    const cantEnvio =
                      transferenciasAgregadas.length + (tieneActualCompleta ? 1 : 0);

                    return (
                      <div className="pt-2">
                        <button 
                          type="submit"
                          disabled={!puedeEnviar}
                          className="w-full py-2.5 rounded-lg text-xs font-bold flex items-center justify-center gap-2 disabled:opacity-50 shadow-sm transition-all text-white bg-emerald-600 hover:bg-emerald-700 active:scale-[0.99]"
                        >
                          {isSubmitting ? (
                            'Procesando reporte...'
                          ) : !cubreDeuda && (tieneActualCompleta || transferenciasAgregadas.length > 0) ? (
                            `Faltan Bs. ${formatBs(Math.max(0, r2(montoTotal - totalAcumulado)))} — Agregue otra transferencia`
                          ) : (transferenciasAgregadas.length === 0 && formData.referencia.length !== 8) ? (
                            'Ingrese los 8 dígitos de la referencia para enviar'
                          ) : (transferenciasAgregadas.length === 0 && !formData.comprobante) ? (
                            'Adjunte el comprobante para enviar'
                          ) : (
                            <>
                              <Send className="w-3.5 h-3.5" />
                              {cantEnvio > 1
                                ? `Enviar Pago Múltiple (${cantEnvio} transferencias · Bs. ${formatBs(totalAcumulado)})`
                                : `Enviar Comprobante (Bs. ${formatBs(totalAcumulado || montoTotal)})`}
                            </>
                          )}
                        </button>
                        {!cubreDeuda && (tieneActualCompleta || transferenciasAgregadas.length > 0) && (
                          <p className="text-[11px] text-indigo-700 font-semibold text-center mt-1.5">
                            * Ha cubierto Bs. {formatBs(totalAcumulado)} de Bs. {formatBs(montoTotal)}. Pulse el botón punteado de arriba para agregar otra transferencia.
                          </p>
                        )}
                        {transferenciasAgregadas.length === 0 && formData.referencia.length !== 8 && (
                          <p className="text-[11px] text-amber-600 font-semibold text-center mt-1.5">
                            * La referencia debe tener exactamente 8 dígitos numéricos — últimos 8 del banco ({formData.referencia.length}/8)
                          </p>
                        )}
                        {transferenciasAgregadas.length === 0 && formData.referencia.length === 8 && !formData.comprobante && (
                          <p className="text-[11px] text-amber-600 font-semibold text-center mt-1.5">
                            * Es obligatorio adjuntar el archivo o foto del comprobante de transferencia para enviar
                          </p>
                        )}
                      </div>
                    );
                  })()}

                </div>
              )}

            </form>
          </div>
        </div>

      </div>
    </div>
  );
}
