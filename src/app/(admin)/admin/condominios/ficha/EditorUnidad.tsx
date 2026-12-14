'use client';

import React, { useMemo, useState } from 'react';
import { Save, X, RefreshCw, Plus, Trash2, Home, Store, AlertTriangle, Award, FileText, Sliders, LogOut, UserCheck } from 'lucide-react';
import { clearAllIndexedDB } from '@/lib/indexedDbCache';
import { ordenanzaData } from '@/data/ordenanza';
import { actividadConNivel, nivelActividad, quitarNivelActividad, resolverFOComercial } from '@/lib/calculos';
import { mesesPendientes, pendienteDesdeParaMeses, periodosPendientes } from '@/lib/condominios/motor';
import ModalAjusteMeses from './ModalAjusteMeses';
import { parseLocalFloat, formatLocalNumberInput } from '@/lib/formatters';

import actividadesCompletas from '@/data/actividades_comerciales_completas.json';

const fmtBs = (n: number) => (Number(n) || 0).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const MESES_NOMBRES = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
const MESES_COMPLETOS = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
function fmtPeriodo(p: string) {
  if (!p || !p.includes('-')) return p;
  const [y, m] = p.split('-');
  const n = parseInt(m, 10);
  return `${MESES_COMPLETOS[(n - 1) % 12] || MESES_NOMBRES[(n - 1) % 12]} ${y}`;
}

function generarMesesCondo(): { key: string; label: string }[] {
  const lista: { key: string; label: string }[] = [];
  const now = new Date();
  const cursor = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const limite = new Date(2019, 0, 1); // Desde Enero 2019 (incluye Diciembre 2019 y todos los años siguientes)
  while (cursor >= limite) {
    const y = cursor.getFullYear();
    const m = cursor.getMonth();
    const key = `${y}-${String(m + 1).padStart(2, '0')}`;
    const label = `${MESES_COMPLETOS[m]} ${y}`;
    lista.push({ key, label });
    cursor.setMonth(cursor.getMonth() - 1);
  }
  return lista;
}
const NIVELES = ['Baja', 'Media', 'Alta'];
const RESIDENCIALES = ordenanzaData.tiposResidenciales.map(t => ({ label: t.label.toUpperCase(), factor: t.factor }));
const COMERCIALES: string[] = (actividadesCompletas && actividadesCompletas.length > 0)
  ? (actividadesCompletas as string[])
  : ordenanzaData.actividadesComerciales.map((a: any) => a.label);

const esActRes = (a: string) => RESIDENCIALES.some(r => r.label === String(a || '').toUpperCase().trim());

/**
 * Editor de una unidad del condominio (o alta de una nueva).
 * Permite cambiar datos, clasificación, actividad, tarifa, meses pendientes, multas, torre y estado.
 */
export default function EditorUnidad({ condo, unidad, unidades, multas, renglon, usuario, porActividad, onClose, onSaved }: {
  condo: any; unidad: any | null; unidades: any[]; multas: any[]; renglon: any | null; usuario: string; porActividad: boolean;
  onClose: () => void; onSaved: (cerrar: boolean) => void;
}) {
  const nueva = !unidad;
  const actIni = String(unidad?.actividad || '');
  const claseIni: 'RES' | 'COM' = unidad
    ? (esActRes(actIni) || /APARTAMENTO|APTO|CASA|QUINTA|TOWN ?HOUSE|VIVIENDA/i.test(actIni) || (condo.tipo === 'RESIDENCIAL' && !actIni) ? 'RES' : 'COM')
    : (condo.tipo === 'RESIDENCIAL' ? 'RES' : 'COM');
  const [clase, setClase] = useState<'RES' | 'COM'>(claseIni);
  const esGrupoUnidad = Boolean(unidad?.es_grupo || actIni.toUpperCase() === 'N/A');
  const hijasActivas = useMemo(
    () => (unidad?.id ? (unidades || []).filter(h => h.padre_unidad_id === unidad.id && h.estado !== 'Eliminada') : []),
    [unidad?.id, unidades]
  );
  const padreNA = useMemo(
    () => (unidad?.padre_unidad_id ? (unidades || []).find(p => p.id === unidad.padre_unidad_id) || null : null),
    [unidad?.padre_unidad_id, unidades]
  );
  const mesesDefecto = unidad
    ? (renglon?.deuda?.meses !== undefined ? renglon.deuda.meses : (unidad.aseo_pendiente_desde !== undefined ? mesesPendientes(unidad.aseo_pendiente_desde) : mesesPendientes(condo.aseo_pendiente_desde)))
    : 0;
  const multaMesesDefecto = unidad
    ? Math.max(Number(unidad.multa_meses || 0), ...hijasActivas.map(h => Number(h.multa_meses || 0)))
    : 0;
  const [f, setF] = useState<any>({
    inmueble: unidad?.inmueble || '', numero: unidad?.numero || '', propietario: unidad?.propietario || '', identidad: unidad?.identidad || '',
    estado: unidad?.estado || 'Activa', padre_unidad_id: unidad?.padre_unidad_id || '', es_grupo: !!unidad?.es_grupo,
    meses: mesesDefecto, multa_meses: multaMesesDefecto,
    tarifa_mmv: (esGrupoUnidad && hijasActivas.length > 0)
      ? parseFloat(hijasActivas.reduce((acc, h) => acc + (Number(h.tarifa_mmv) || 0), 0).toFixed(4))
      : (unidad?.tarifa_mmv ?? ''),
    agente_retencion: !!unidad?.agente_retencion,
    telefono: unidad?.telefono || '', correo: unidad?.correo || '',
    direccion: unidad?.direccion || '',
  });
  const [actividadesExtra, setActividadesExtra] = useState<any[]>(unidad?.actividades_extra || []);
  const [actRes, setActRes] = useState(claseIni === 'RES' && actIni ? actIni.toUpperCase() : RESIDENCIALES[1].label);
  const [actCom, setActCom] = useState(claseIni === 'COM' ? quitarNivelActividad(actIni) : '');
  const [nivel, setNivel] = useState(claseIni === 'COM' ? nivelActividad(actIni) : 1);
  // Unidad existente con tarifa guardada: se respeta hasta que el administrador cambie la actividad.
  const [tarifaManual, setTarifaManual] = useState(!!unidad && unidad.tarifa_mmv != null);
  const [tieneDesocupado, setTieneDesocupado] = useState(!!unidad?.desocupada_desde);
  const [desocupadaDesde, setDesocupadaDesde] = useState(unidad?.desocupada_desde || '');
  const [desocupadaHasta, setDesocupadaHasta] = useState(unidad?.desocupada_hasta || '');
  const [tarifaDesocupadaMmv, setTarifaDesocupadaMmv] = useState(unidad?.tarifa_desocupada_mmv != null ? String(unidad.tarifa_desocupada_mmv) : '1.98');
  const [tarifaActivaMmv, setTarifaActivaMmv] = useState(unidad?.tarifa_activa_mmv != null ? String(unidad.tarifa_activa_mmv) : '3.77');
  const [actividadActiva, setActividadActiva] = useState(unidad?.actividad_activa || (actIni && actIni !== 'INMUEBLES DESOCUPADOS' ? actIni : ''));
  const [motivo, setMotivo] = useState('');
  const [err, setErr] = useState('');
  const [guardando, setGuardando] = useState(false);
  const [modalMeses, setModalMeses] = useState(false);

  // Formulario para asignar multas a períodos específicos (uno o varios a la vez)
  const [mostrarAgregarMulta, setMostrarAgregarMulta] = useState(false);
  const [multaPeriodosSeleccionados, setMultaPeriodosSeleccionados] = useState<string[]>([]);
  const [multaConcepto, setMultaConcepto] = useState('');
  const [multaMontoBs, setMultaMontoBs] = useState('');
  const [multaMotivo, setMultaMotivo] = useState('');
  const [guardandoMulta, setGuardandoMulta] = useState(false);
  const [multaReemplazaAcumulados, setMultaReemplazaAcumulados] = useState(false);
  const listaMesesCondo = useMemo(() => generarMesesCondo(), []);

  // Lista local reactiva de multas pendientes para reflejar inmediatamente adiciones/anulaciones
  const [multasLocales, setMultasLocales] = useState<any[]>(multas || []);
  React.useEffect(() => {
    setMultasLocales(multas || []);
  }, [multas]);

  React.useEffect(() => {
    setF((prev: any) => ({
      ...prev,
      telefono: unidad?.telefono || '',
      correo: unidad?.correo || '',
      direccion: unidad?.direccion || '',
    }));
  }, [unidad?.id, unidad?.telefono, unidad?.correo, unidad?.direccion]);

  // Historial de períodos y multas ya cancelados (con sus referencias de pago)
  const [pagosPorPeriodo, setPagosPorPeriodo] = useState<Record<string, any>>({});
  const [listaPagosPeriodo, setListaPagosPeriodo] = useState<any[]>([]);

  const tieneMultaPagadaEnPeriodo = (info: any) =>
    Boolean(info && (info.tipo === 'MULTA' || info.tipo === 'MES_CON_MULTA'));

  React.useEffect(() => {
    if (!unidad) {
      setPagosPorPeriodo({});
      setListaPagosPeriodo([]);
      return;
    }
    let cancelado = false;
    const qs = new URLSearchParams();
    if (unidad.id) qs.set('unidad_id', String(unidad.id));
    if (unidad.inmueble) qs.set('inmueble', String(unidad.inmueble));
    if (condo?.codigo) qs.set('codigo_condominio', String(condo.codigo));
    if (unidad.identidad) qs.set('identidad', String(unidad.identidad));

    fetch(`/api/admin/multas/verificar-pagos?${qs.toString()}`)
      .then(r => r.json())
      .then(data => {
        if (cancelado) return;
        if (data && data.ok) {
          const mapa = data.porPeriodo || {};
          setPagosPorPeriodo(mapa);
          setListaPagosPeriodo(Array.isArray(data.lista) ? data.lista : Object.values(mapa));
          setMultaPeriodosSeleccionados(prev => prev.filter(p => !tieneMultaPagadaEnPeriodo(mapa[p])));
        }
      })
      .catch(() => {});

    return () => {
      cancelado = true;
    };
  }, [unidad?.id, unidad?.inmueble, unidad?.identidad, condo?.codigo]);

  const togglePeriodoSeleccionado = (key: string) => {
    const pagoInfo = pagosPorPeriodo[key];
    if (tieneMultaPagadaEnPeriodo(pagoInfo)) {
      alert(
        `No se puede asignar multa al período ${fmtPeriodo(key)} (${key}):\n\nEstado: ${pagoInfo.etiqueta}\nReferencia de pago: ${pagoInfo.referencia}`
      );
      return;
    }
    setMultaPeriodosSeleccionados(prev => {
      const yaEsta = prev.includes(key);
      const nuevaLista = yaEsta ? prev.filter(p => p !== key) : [...prev, key].sort();
      if (nuevaLista.length === 1) {
        setMultaConcepto(`Multa por mora ${fmtPeriodo(nuevaLista[0])}`);
      } else if (nuevaLista.length > 1) {
        setMultaConcepto(`Multa por mora (${nuevaLista.length} meses: ${nuevaLista.map(fmtPeriodo).join(', ')})`);
      } else {
        setMultaConcepto('');
      }
      return nuevaLista;
    });
  };

  const agregarMultaPeriodo = async () => {
    if (!unidad?.id) return;
    if (multaPeriodosSeleccionados.length === 0) {
      alert('Seleccione al menos un período para asignar la multa.');
      return;
    }
    const periodoYaPagado = multaPeriodosSeleccionados.find(p => tieneMultaPagadaEnPeriodo(pagosPorPeriodo[p]));
    if (periodoYaPagado) {
      const pInfo = pagosPorPeriodo[periodoYaPagado];
      alert(
        `No se puede asignar multa al período ${fmtPeriodo(periodoYaPagado)} (${periodoYaPagado}): ya figura como "${pInfo.etiqueta}" con la Referencia: ${pInfo.referencia}.`
      );
      return;
    }
    const motivoFinalMulta = multaMotivo.trim().length >= 5 ? multaMotivo.trim() : motivo.trim();
    if (motivoFinalMulta.length < 5) {
      alert('Escriba el motivo de la asignación (mínimo 5 caracteres).');
      return;
    }
    const bsPorMes = parseLocalFloat(multaMontoBs);
    if (!bsPorMes || bsPorMes <= 0) {
      alert('Indique un monto válido en Bs por mes.');
      return;
    }
    setGuardandoMulta(true);
    try {
      const uActual = usuario || (typeof window !== 'undefined' ? JSON.parse(localStorage.getItem('admin_user_data') || '{}').usuario : '') || 'Administrador';
      const multasCreadas: any[] = [];

      for (let idx = 0; idx < multaPeriodosSeleccionados.length; idx++) {
        const per = multaPeriodosSeleccionados[idx];
        const perTexto = fmtPeriodo(per);
        const conceptoFinal = (multaPeriodosSeleccionados.length === 1 && multaConcepto.trim().length >= 3)
          ? multaConcepto.trim()
          : `Multa por mora ${perTexto}`.trim();
        const r = await fetch('/api/admin/condominios/multas', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            codigo: condo.codigo,
            unidad_id: unidad.id,
            periodo: /^\d{4}-\d{2}$/.test(per) ? `${per}-01` : per,
            concepto: conceptoFinal,
            monto_bs: bsPorMes,
            usuario: uActual,
            motivo: motivoFinalMulta,
            reemplazar_acumulados: idx === 0 && multaReemplazaAcumulados
          })
        });
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || `No se pudo agregar la multa para ${perTexto}`);
        if (j.multa) multasCreadas.push(j.multa);
      }

      // Actualizar estado local inmediato de multas
      if (multasCreadas.length > 0) {
        if (multaReemplazaAcumulados) {
          setMultasLocales(prev => [
            ...prev.filter(m => m.unidad_id !== unidad.id),
            ...multasCreadas
          ]);
          setF((prev: any) => ({ ...prev, multa_meses: 0 }));
        } else {
          setMultasLocales(prev => [...prev, ...multasCreadas]);
        }
      }
      if (!motivo.trim() && motivoFinalMulta) {
        setMotivo(motivoFinalMulta);
      }

      alert(`¡${multaPeriodosSeleccionados.length} multa(s) asignada(s) exitosamente!`);
      setMostrarAgregarMulta(false);
      setMultaPeriodosSeleccionados([]);
      setMultaConcepto('');
      setMultaMontoBs('');
      setMultaMotivo('');
      // Notificar a la vista padre para refrescar la ficha sin cerrar este editor
      onSaved(false);
    } catch (e: any) {
      alert(e.message);
    } finally {
      setGuardandoMulta(false);
    }
  };

  // Multas: siempre por meses — 10% (residencial) o 12% (comercial) de la mensualidad por cada mes
  const idsGrupoMultas = useMemo(() => {
    if (!unidad?.id) return new Set<string>();
    const set = new Set<string>([unidad.id]);
    hijasActivas.forEach(h => { if (h.id) set.add(h.id); });
    if (padreNA?.id) set.add(padreNA.id);
    return set;
  }, [unidad?.id, hijasActivas, padreNA?.id]);
  const multasPend = useMemo(
    () => (unidad ? multasLocales.filter(m => idsGrupoMultas.has(m.unidad_id) && m.estado === 'Pendiente') : []),
    [multasLocales, unidad, idsGrupoMultas]
  );
  const esRes = renglon ? !!renglon.residencial : clase === 'RES';
  const pctMulta = esRes ? 0.10 : 0.12;
  const mensualBs = Number(renglon?.mensualBs) || 0;
  const multaPorMesBs = Math.round(mensualBs * pctMulta * 100) / 100;
  const multaMesesN = Math.max(0, parseInt(f.multa_meses) || 0);
  const mesesMoraAuto = (renglon?.deuda?.porMes || []).filter((m: any) => m.multaBs > 0).length;
  const mesesAdicionales = Math.max(0, multaMesesN - mesesMoraAuto);
  const uniqueMultasPendCount = new Set(multasPend.map(m => m.periodo || m.concepto || m.id)).size;
  const totalBadgeMeses = Math.max(mesesMoraAuto, multaMesesN) + uniqueMultasPendCount;

  const esNA = actCom.trim().toUpperCase() === 'N/A' || actCom.trim() === '';
  const actividad = clase === 'RES' ? actRes : (actCom.trim() ? actividadConNivel(actCom.trim().toUpperCase(), nivel) : '');
  const sumMmvHijas = hijasActivas.length > 0
    ? parseFloat(hijasActivas.reduce((acc, h) => acc + (Number(h.tarifa_mmv) || 0), 0).toFixed(4))
    : 0;
  const tarifaSugerida = clase === 'RES'
    ? (RESIDENCIALES.find(r => r.label === actRes)?.factor ?? 0.91)
    : (esNA && sumMmvHijas > 0
        ? sumMmvHijas
        : (esNA && actividadesExtra.length > 0 
            ? actividadesExtra.reduce((sum, a) => sum + (resolverFOComercial(actividadConNivel(a.actividad, a.nivel)) || 0), 0)
            : (actCom.trim() ? resolverFOComercial(actividad) : null)));
  const tarifa = (esNA && sumMmvHijas > 0 && !tarifaManual) ? sumMmvHijas : (tarifaManual ? f.tarifa_mmv : (tarifaSugerida ?? f.tarifa_mmv));

  const torres = unidades.filter(u => u.id !== unidad?.id && u.estado !== 'Eliminada' && (u.es_grupo || unidades.some(h => h.padre_unidad_id === u.id)));
  const resEnCondoComercial = clase === 'RES' && condo.tipo === 'COMERCIAL';
  const comEnCondoResidencial = clase === 'COM' && condo.tipo === 'RESIDENCIAL';

  const conflictoPeriodoMeses = useMemo(() => {
    const numMesesNuevos = Math.max(0, parseInt(f.meses) || 0);
    const mesesActuales = unidad ? Math.max(0, renglon?.deuda?.meses ?? 0) : 0;
    // Si está quitando o manteniendo meses, nunca bloquear por períodos pagados intermedios
    if (numMesesNuevos <= 0 || (!nueva && numMesesNuevos <= mesesActuales)) return null;
    const desdeCalc = pendienteDesdeParaMeses(numMesesNuevos);
    const periodosNuevos = periodosPendientes(desdeCalc);
    const perConflicto = periodosNuevos.find(p => {
      const info = pagosPorPeriodo[p];
      return Boolean(info && (info.tipo === 'MES' || info.tipo === 'MES_CON_MULTA') && p === desdeCalc?.slice(0, 7));
    });
    if (!perConflicto) return null;
    const info = pagosPorPeriodo[perConflicto];
    return {
      periodo: perConflicto,
      numMeses: numMesesNuevos,
      info,
    };
  }, [f.meses, pagosPorPeriodo, unidad, renglon, nueva]);

  const guardar = async () => {
    setErr('');
    const motivoEfectivo = motivo.trim().length >= 5 ? motivo.trim() : multaMotivo.trim();
    if (motivoEfectivo.length < 5) { setErr('Escriba el motivo del cambio (queda en la Auditoría).'); return; }
    if (clase === 'COM' && !actCom.trim() && f.estado !== 'Desocupada' && !f.es_grupo) { setErr('Indique la actividad comercial.'); return; }

    // Si el usuario dejó abierto el panel de "Asignar Multa a un Período Específico" con períodos seleccionados y pulsó "Guardar cambios", guardar primero esa multa
    let seGuardoMultaEspecifica = false;
    if (!nueva && unidad?.id && mostrarAgregarMulta && multaPeriodosSeleccionados.length > 0 && parseLocalFloat(multaMontoBs) > 0) {
      const periodoYaPagado = multaPeriodosSeleccionados.find(p => tieneMultaPagadaEnPeriodo(pagosPorPeriodo[p]));
      if (periodoYaPagado) {
        const pInfo = pagosPorPeriodo[periodoYaPagado];
        const msg = `No se puede asignar multa al período ${fmtPeriodo(periodoYaPagado)} (${periodoYaPagado}): ya figura como "${pInfo.etiqueta}" con la Referencia: ${pInfo.referencia}.`;
        setErr(msg);
        alert(msg);
        return;
      }
      setGuardando(true);
      try {
        const uActual = usuario || (typeof window !== 'undefined' ? JSON.parse(localStorage.getItem('admin_user_data') || '{}').usuario : '') || 'Administrador';
        const bsPorMes = parseLocalFloat(multaMontoBs);
        for (let idx = 0; idx < multaPeriodosSeleccionados.length; idx++) {
          const per = multaPeriodosSeleccionados[idx];
          const perTexto = fmtPeriodo(per);
          const conceptoFinal = (multaPeriodosSeleccionados.length === 1 && multaConcepto.trim().length >= 3)
            ? multaConcepto.trim()
            : `Multa por mora ${perTexto}`.trim();
          const r = await fetch('/api/admin/condominios/multas', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              codigo: condo.codigo,
              unidad_id: unidad.id,
              periodo: /^\d{4}-\d{2}$/.test(per) ? `${per}-01` : per,
              concepto: conceptoFinal,
              monto_bs: bsPorMes,
              usuario: uActual,
              motivo: motivoEfectivo,
              reemplazar_acumulados: idx === 0 && multaReemplazaAcumulados
            })
          });
          const j = await r.json();
          if (!r.ok) throw new Error(j.error || `No se pudo agregar la multa para ${perTexto}`);
        }
        seGuardoMultaEspecifica = true;
      } catch (e: any) {
        setErr(e.message);
        setGuardando(false);
        return;
      }
    }

    // Bloquear si los meses pendientes de aseo solicitados abarcan algún período cuyo mes ya fue facturado/cancelado en el sistema
    if (conflictoPeriodoMeses) {
      const { periodo: perConflicto, numMeses: numMesesNuevos, info } = conflictoPeriodoMeses;
      const facStr = info.facturaNumero ? ` · Factura N° ${info.facturaNumero}` : '';
      const msg = `⚠️ BLOQUEADO: No se puede colocar ${numMesesNuevos} mes(es) pendientes porque incluye el período ${fmtPeriodo(perConflicto)} (${perConflicto}), el cual ya está facturado/pagado en el sistema (${info.etiqueta} · Referencia: ${info.referencia}${facStr}).`;
      setErr(msg);
      alert(msg);
      return;
    }
    const tieneHijasActivas = Boolean(unidad?.id && unidades.some(h => h.padre_unidad_id === unidad.id && h.estado !== 'Eliminada'));
    const esGrupoEfectivo = (f.estado === 'Desocupada' || (!esNA && !tieneHijasActivas)) ? false : f.es_grupo;
    const datos: any = {
      inmueble: f.inmueble, numero: f.numero, propietario: f.propietario, identidad: f.identidad, estado: f.estado,
      padre_unidad_id: f.padre_unidad_id || null, es_grupo: esGrupoEfectivo, meses: f.meses, multa_meses: f.multa_meses,
      actividad: f.estado === 'Desocupada' && clase === 'COM' && (!actCom.trim() || esNA) ? 'INMUEBLES DESOCUPADOS' : actividad,
      tarifa_mmv: f.estado === 'Desocupada' && !tarifaManual ? 1.98 : (tarifa === '' ? null : tarifa),
      agente_retencion: f.agente_retencion === true,
      telefono: f.telefono, correo: f.correo, direccion: f.direccion, actividades_extra: actividadesExtra,
      desocupada_desde: tieneDesocupado ? (desocupadaDesde || null) : null,
      desocupada_hasta: tieneDesocupado ? (desocupadaHasta || null) : null,
      tarifa_desocupada_mmv: tieneDesocupado ? (parseFloat(tarifaDesocupadaMmv) || 1.98) : null,
      tarifa_activa_mmv: tieneDesocupado ? (parseFloat(tarifaActivaMmv) || 3.77) : null,
      actividad_activa: tieneDesocupado ? actividadActiva : null,
    };
    let cambios = datos;
    if (!nueva) {
      cambios = {};
      const antes: any = {
        ...unidad,
        meses: renglon?.deuda?.meses !== undefined ? renglon.deuda.meses : (unidad.aseo_pendiente_desde !== undefined ? mesesPendientes(unidad.aseo_pendiente_desde) : mesesPendientes(condo.aseo_pendiente_desde)),
        padre_unidad_id: unidad.padre_unidad_id || null,
        telefono: unidad.telefono || '',
        correo: unidad.correo || '',
        direccion: unidad.direccion || '',
        actividades_extra: unidad.actividades_extra || [],
        desocupada_desde: unidad.desocupada_desde || null,
        desocupada_hasta: unidad.desocupada_hasta || null,
        tarifa_desocupada_mmv: unidad.tarifa_desocupada_mmv || null,
        tarifa_activa_mmv: unidad.tarifa_activa_mmv || null,
        actividad_activa: unidad.actividad_activa || null,
      };
      for (const k of Object.keys(datos)) {
        if (k === 'multa_meses' && (seGuardoMultaEspecifica || multasPend.length > 0) && Number(datos[k]) === 0 && !hijasActivas.some(h => Number(h.multa_meses || 0) > 0)) {
          continue;
        }
        if (k === 'multa_meses' && hijasActivas.some(h => Number(h.multa_meses || 0) !== Number(datos[k] || 0))) {
          cambios[k] = datos[k];
          continue;
        }
        if (k === 'actividades_extra') {
          if (JSON.stringify(datos[k]) !== JSON.stringify(antes[k])) cambios[k] = datos[k];
        } else if (String(datos[k] ?? '').toUpperCase() !== String(antes[k] ?? '').toUpperCase()) {
          cambios[k] = datos[k];
        }
      }
      if (!Object.keys(cambios).length) {
        setGuardando(false);
        if (seGuardoMultaEspecifica) {
          onSaved(true);
        } else {
          onClose();
        }
        return;
      }
    }
    setGuardando(true);
    try {
      const r = await fetch('/api/admin/condominios/unidades', {
        method: nueva ? 'POST' : 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(nueva ? { codigo: condo.codigo, unidad: datos, usuario, motivo: motivoEfectivo } : { id: unidad.id, cambios, usuario, motivo: motivoEfectivo }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'No se pudo guardar');
      onSaved(true);
    } catch (e: any) { setErr(e.message); } finally { setGuardando(false); }
  };


  const quitarTodas = async () => {
    setErr('');
    let m = motivo.trim();
    if (m.length < 5) {
      const resp = window.prompt('Indique el motivo para quitar las multas (mínimo 5 caracteres):', 'Exoneración autorizada por administración');
      if (!resp || resp.trim().length < 5) {
        alert('Debe indicar un motivo de al menos 5 caracteres.');
        return;
      }
      m = resp.trim();
      setMotivo(m);
    }
    if (!confirm('¿Quitar TODAS las multas de esta unidad? (multas de los meses pendientes, meses de multa y multas fijas)')) return;
    setGuardando(true);
    try {
      const uActual = usuario || (typeof window !== 'undefined' ? JSON.parse(localStorage.getItem('admin_user_data') || '{}').usuario : '') || 'Administrador';
      const r = await fetch('/api/admin/condominios/quitar-multas', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ codigo: condo.codigo, unidad_id: unidad.id, usuario: uActual, motivo: m })
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'No se pudieron quitar');
      alert('¡Todas las multas de esta unidad han sido eliminadas exitosamente!');
      onSaved(true);
    } catch (e: any) {
      alert('Error al quitar multas: ' + e.message);
      setErr(e.message);
    } finally {
      setGuardando(false);
    }
  };

  const anularMulta = async (m: any) => {
    const mot = prompt(`Motivo para anular la multa "${m.concepto}":`);
    if (!mot || mot.trim().length < 5) return;
    setGuardando(true);
    try {
      const uActual = usuario || (typeof window !== 'undefined' ? JSON.parse(localStorage.getItem('admin_user_data') || '{}').usuario : '') || 'Administrador';
      const r = await fetch('/api/admin/condominios/multas', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: m.id, usuario: uActual, motivo: mot }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'No se pudo anular');
      setMultasLocales(prev => prev.filter(x => x.id !== m.id && !(m.periodo && idsGrupoMultas.has(x.unidad_id) && x.periodo === m.periodo)));
      onSaved(false);
    } catch (e: any) { setErr(e.message); } finally { setGuardando(false); }
  };

  const extraerComoContribuyenteIndependiente = async () => {
    if (!unidad) return;
    const codActual = String(f.inmueble || unidad.inmueble || '').trim().toUpperCase();
    if (!codActual) {
      alert('Esta unidad no tiene un código de inmueble asignado (ej. URB / AURI). Asígnele y guarde un código primero.');
      return;
    }
    const hijasActivas = unidades.filter(h => h.padre_unidad_id === unidad.id && h.estado !== 'Eliminada');
    const msgHijas = hijasActivas.length > 0
      ? `\n• También se mantendrán vinculadas sus ${hijasActivas.length} actividad(es) hija(s) bajo la matriz ${codActual}.`
      : '';
    if (!confirm(
      `¿Desea SACAR el código "${codActual}" (${f.propietario || unidad.propietario || 'Sin propietario'}) del condominio "${condo.nombre}" (${condo.codigo}) y convertirlo en un CONTRIBUYENTE INDEPENDIENTE por fuera?\n\n• Se excluirá de la ficha y cobro de este condominio.\n• Quedará activo por fuera como contribuyente independiente en Contribuyentes y Caja General.${msgHijas}`
    )) return;

    let mot = motivo.trim();
    if (mot.length < 5) {
      const promptMot = prompt(
        `Indique el motivo para excluir "${codActual}" del condominio y pasarlo a contribuyente independiente (mínimo 5 caracteres):`,
        'Excluido del condominio para facturación y cobro como contribuyente independiente'
      );
      if (!promptMot || promptMot.trim().length < 5) {
        alert('Debe indicar un motivo válido de al menos 5 caracteres para la auditoría.');
        return;
      }
      mot = promptMot.trim();
    }

    setGuardando(true);
    setErr('');
    try {
      const uActual = usuario || (typeof window !== 'undefined' ? JSON.parse(localStorage.getItem('admin_user_data') || '{}').usuario : '') || 'Administrador';
      const res = await fetch('/api/admin/condominios/extraer-contribuyente', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          unidad_id: unidad.id,
          inmueble: codActual,
          condominio_codigo: condo.codigo,
          usuario: uActual,
          motivo: mot,
        }),
      });
      const j = await res.json();
      if (!res.ok || !j.ok) throw new Error(j.error || 'No se pudo extraer la unidad como contribuyente independiente.');
      await clearAllIndexedDB().catch(() => {});
      alert(`✅ ${j.mensaje}`);
      onSaved(true);
    } catch (e: any) {
      setErr(e.message);
      alert('Error: ' + e.message);
    } finally {
      setGuardando(false);
    }
  };

  const inp = 'mt-1 w-full border border-slate-300 rounded-xl px-3 py-2 text-sm';
  const lbl = 'text-xs font-bold text-slate-700';

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl shadow-2xl max-w-3xl w-full overflow-hidden border border-slate-200">
        <div className="px-6 py-4 bg-gradient-to-r from-emerald-800 to-teal-900 text-white flex items-center justify-between gap-3">
          <div className="font-extrabold truncate">{nueva ? `Agregar unidad a ${condo.nombre}` : `Editar ${unidad.inmueble || ''}${unidad.numero ? ` · ${unidad.numero}` : ''}`}</div>
          <div className="flex items-center gap-2 shrink-0">
            <button onClick={guardar} disabled={guardando} className="px-3.5 py-1.5 bg-emerald-500 hover:bg-emerald-400 text-white rounded-xl text-xs font-extrabold flex items-center gap-1.5 cursor-pointer disabled:opacity-50 shadow-xs">
              {guardando ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} {nueva ? 'Agregar' : 'Guardar cambios'}
            </button>
            <button onClick={onClose} className="text-white/70 hover:text-white cursor-pointer p-1"><X className="w-5 h-5" /></button>
          </div>
        </div>

        <div className="p-6 space-y-5 max-h-[72vh] overflow-y-auto text-sm">
          {/* Datos */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="block"><span className={lbl}>Código del inmueble</span>
              <input id="unidad-inmueble" value={f.inmueble} onChange={e => setF({ ...f, inmueble: e.target.value })} placeholder="Ej. AURI012345 (se auto-genera si queda vacío)" className={inp + ' font-mono'} /></label>
            <label className="block"><span className={lbl}>Número (apto / local / oficina)</span>
              <input id="unidad-numero" value={f.numero} onChange={e => setF({ ...f, numero: e.target.value })} placeholder="Ej. Local 12 / Apto 4-B" className={inp} /></label>
            <label className="block"><span className={lbl}>Propietario / contribuyente</span>
              <input id="unidad-propietario" value={f.propietario} onChange={e => setF({ ...f, propietario: e.target.value })} className={inp} /></label>
            <label className="block"><span className={lbl}>Cédula / RIF</span>
              <input id="unidad-identidad" value={f.identidad} onChange={e => setF({ ...f, identidad: e.target.value })} placeholder="V-12345678 / J-123456789" className={inp + ' font-mono'} /></label>
            <label className="block"><span className={lbl}>Teléfono</span>
              <input id="unidad-telefono" value={f.telefono} onChange={e => setF({ ...f, telefono: e.target.value })} placeholder="Ej. 0414-1234567" className={inp} /></label>
            <label className="block"><span className={lbl}>Correo electrónico</span>
              <input id="unidad-correo" value={f.correo} onChange={e => setF({ ...f, correo: e.target.value })} placeholder="correo@ejemplo.com" type="email" className={inp} /></label>
            <label className="block sm:col-span-2"><span className={lbl}>Dirección del inmueble (local / oficina / apto)</span>
              <input id="unidad-direccion" value={f.direccion} onChange={e => setF({ ...f, direccion: e.target.value })} placeholder="Ej. Urb. La Granja, Av. Universidad, C.C. Cristal, Local MZ-B12" className={inp} /></label>
          </div>

          {/* Clasificación y actividad */}
          <div className="rounded-xl border border-slate-200 p-4 space-y-3">
            <div className="flex items-center gap-2">
              <span className={lbl}>Clasificación:</span>
              {([['RES', 'Residencial', Home], ['COM', 'Comercial', Store]] as const).map(([k, l, I]) => (
                <button key={k} type="button" onClick={() => { setClase(k); setTarifaManual(false); }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-extrabold flex items-center gap-1.5 border cursor-pointer ${clase === k ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'}`}>
                  <I className="w-3.5 h-3.5" /> {l}
                </button>
              ))}
            </div>
            {clase === 'RES' ? (
              <label className="block"><span className={lbl}>Tipo de vivienda</span>
                <select id="unidad-tipo-res" value={actRes} onChange={e => { setActRes(e.target.value); setTarifaManual(false); }} className={inp}>
                  {actRes && !esActRes(actRes) && <option value={actRes}>{actRes} (actual)</option>}
                  {RESIDENCIALES.map(r => <option key={r.label} value={r.label}>{r.label} — F.O. {r.factor}</option>)}
                </select></label>
            ) : (
              <>
              <div className="grid grid-cols-1 sm:grid-cols-[1fr_140px] gap-3">
                <label className="block"><span className={lbl}>Actividad comercial (ordenanza)</span>
                  <input id="unidad-actividad" list="lista-actividades" value={actCom} onChange={e => { setActCom(e.target.value); setTarifaManual(false); }} placeholder="Escriba para buscar (N/A para múltiples)…" className={inp} />
                  <datalist id="lista-actividades"><option value="N/A" />{COMERCIALES.map(a => <option key={a} value={a} />)}</datalist></label>
                <label className="block"><span className={lbl}>Generación</span>
                  <select id="unidad-nivel" value={nivel} onChange={e => { setNivel(Number(e.target.value)); setTarifaManual(false); }} className={inp} disabled={esNA}>
                    {NIVELES.map((n, i) => <option key={n} value={i}>{n}</option>)}
                  </select></label>
              </div>
              {esNA && hijasActivas.length > 0 && (
                <div className="p-3 bg-emerald-50/70 border border-emerald-200 rounded-xl space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-extrabold text-emerald-900">
                      🏢 Actividades Comerciales Hijas de este N/A ({hijasActivas.length})
                    </span>
                    <span className="text-xs font-black text-emerald-800 bg-white px-2 py-0.5 rounded-md border border-emerald-300">
                      Sumatoria: {sumMmvHijas} MMV
                    </span>
                  </div>
                  <div className="divide-y divide-emerald-200/60 bg-white rounded-lg border border-emerald-200 px-3 py-1">
                    {hijasActivas.map((h: any) => (
                      <div key={h.id} className="py-1.5 flex items-center justify-between text-xs">
                        <div>
                          <span className="font-mono font-bold text-slate-800 mr-2">{h.inmueble}</span>
                          <span className="font-semibold text-slate-700">{h.actividad || 'SIN ACTIVIDAD'}</span>
                        </div>
                        <span className="font-mono font-extrabold text-emerald-800">{Number(h.tarifa_mmv || 0)} MMV</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {esNA && (
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
                  <span className={lbl}>Actividades Adicionales (suman a la tarifa final)</span>
                  {actividadesExtra.map((ax: any, i: number) => (
                    <div key={i} className="flex items-center gap-2">
                      <select value={ax.actividad} onChange={e => { const arr = [...actividadesExtra]; arr[i].actividad = e.target.value; setActividadesExtra(arr); setTarifaManual(false); }} className={inp + " py-1.5"}>
                        <option value="">Seleccione...</option>
                        {COMERCIALES.map(a => <option key={a} value={a}>{a}</option>)}
                      </select>
                      <select value={ax.nivel} onChange={e => { const arr = [...actividadesExtra]; arr[i].nivel = Number(e.target.value); setActividadesExtra(arr); setTarifaManual(false); }} className={inp + " py-1.5 w-24"}>
                        {NIVELES.map((n, idx) => <option key={n} value={idx}>{n}</option>)}
                      </select>
                      <button type="button" onClick={() => { const arr = [...actividadesExtra]; arr.splice(i, 1); setActividadesExtra(arr); setTarifaManual(false); }} className="p-2 text-red-600 hover:bg-red-50 rounded-lg"><Trash2 className="w-4 h-4" /></button>
                    </div>
                  ))}
                  <button type="button" onClick={() => setActividadesExtra([...actividadesExtra, { actividad: '', nivel: 1 }])} className="text-xs font-bold text-emerald-700 flex items-center gap-1 hover:underline"><Plus className="w-3.5 h-3.5" /> Agregar actividad extra</button>
                </div>
              )}
              </>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
              <label className="block"><span className={lbl}>Tarifa (F.O. en MMV)</span>
                <input id="unidad-tarifa" type="number" step="0.01" value={tarifa ?? ''} onChange={e => { setTarifaManual(true); setF({ ...f, tarifa_mmv: e.target.value }); }} className={inp} /></label>
              <div className="text-[11px] text-slate-500 pb-2">
                {tarifaManual ? <>Tarifa escrita a mano. <button type="button" onClick={() => setTarifaManual(false)} className="text-emerald-700 font-bold underline cursor-pointer">Usar la de la ordenanza</button></> : 'Calculada con la ordenanza según la actividad.'}
              </div>
            </div>
            {(resEnCondoComercial || comEnCondoResidencial) && (
              <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 flex gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                El condominio está marcado como <b>{condo.tipo === 'RESIDENCIAL' ? 'Residencial' : 'Comercial'}</b>. Para que esta unidad se cobre como {clase === 'RES' ? 'residencial' : 'comercial'}, cambie el tipo del condominio a <b>Mixto</b> en Opciones.
              </div>
            )}
          </div>

          {/* Deuda */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="block"><span className={lbl}>Meses pendientes de aseo</span>
              <input id="unidad-meses" type="number" min={0} value={f.meses} onChange={e => setF({ ...f, meses: e.target.value })} className={inp} /></label>
            <label className="block"><span className={lbl}>Estado</span>
              <select id="unidad-estado" value={f.estado} onChange={e => setF({ ...f, estado: e.target.value })} className={inp}>
                <option value="Activa">Activa</option><option value="Desocupada">Desocupada</option><option value="Eliminada">Eliminada (no cobra)</option>
              </select></label>
          </div>
          {conflictoPeriodoMeses && (
            <div className="rounded-xl border border-red-300 bg-red-50 p-3 text-xs text-red-900 flex items-start gap-2.5 shadow-2xs">
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
              <div>
                <b className="font-extrabold block text-red-800">
                  ⚠️ BLOQUEADO: Mes ya facturado / pagado en el sistema
                </b>
                <span>
                  Al colocar <b>{conflictoPeriodoMeses.numMeses} mes(es)</b> se incluye el período <b>{fmtPeriodo(conflictoPeriodoMeses.periodo)} ({conflictoPeriodoMeses.periodo})</b>, el cual ya figura como <b>{conflictoPeriodoMeses.info.etiqueta}</b> con Referencia <b>{conflictoPeriodoMeses.info.referencia}</b>
                  {conflictoPeriodoMeses.info.facturaNumero ? <> · <b>Factura N° {conflictoPeriodoMeses.info.facturaNumero}</b></> : null}. Reduzca los meses pendientes para continuar.
                </span>
              </div>
            </div>
          )}
          {!porActividad && (
            <div className="text-[11px] text-slate-500 -mt-2">Este condominio paga centralizado: los meses que cuentan son los del condominio (botón Opciones).</div>
          )}

          {/* Período Desocupado (Historial de tarifas) */}
          <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={tieneDesocupado}
                  onChange={e => setTieneDesocupado(e.target.checked)}
                  className="w-4 h-4 accent-amber-600 rounded"
                />
                <span className="text-xs font-black uppercase tracking-wider text-slate-800">
                  ¿Tiene período desocupado? (Historial de tarifa)
                </span>
              </label>
              {tieneDesocupado && (
                <span className="text-[10px] bg-amber-100 text-amber-900 font-bold px-2 py-0.5 rounded-full border border-amber-200">
                  Tarifa combinada activa / desocupada
                </span>
              )}
            </div>

            {tieneDesocupado && (
              <div className="space-y-3 pt-2 border-t border-slate-200/60">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="block">
                    <span className={lbl}>Desocupada desde (Mes / Año)</span>
                    <input
                      type="month"
                      value={desocupadaDesde}
                      onChange={e => setDesocupadaDesde(e.target.value)}
                      className={inp}
                      placeholder="YYYY-MM (ej: 2025-07)"
                    />
                  </label>
                  <label className="block">
                    <span className={lbl}>Desocupada hasta (opcional)</span>
                    <input
                      type="month"
                      value={desocupadaHasta}
                      onChange={e => setDesocupadaHasta(e.target.value)}
                      className={inp}
                      placeholder="YYYY-MM (ej: 2026-09 o vacío)"
                    />
                  </label>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <label className="block">
                    <span className={lbl}>Tarifa Desocupada (MMV)</span>
                    <input
                      type="number"
                      step="0.01"
                      value={tarifaDesocupadaMmv}
                      onChange={e => setTarifaDesocupadaMmv(e.target.value)}
                      className={inp}
                      placeholder="1.98"
                    />
                  </label>
                  <label className="block sm:col-span-1">
                    <span className={lbl}>Tarifa Activa Previa (MMV)</span>
                    <input
                      type="number"
                      step="0.01"
                      value={tarifaActivaMmv}
                      onChange={e => setTarifaActivaMmv(e.target.value)}
                      className={inp}
                      placeholder="3.77"
                    />
                  </label>
                  <label className="block sm:col-span-1">
                    <span className={lbl}>Actividad Previa</span>
                    <input
                      type="text"
                      value={actividadActiva}
                      onChange={e => setActividadActiva(e.target.value)}
                      className={inp}
                      placeholder="LUNCHERIAS (BAJA)"
                    />
                  </label>
                </div>
                <div className="text-[11px] text-slate-500">
                  Los meses anteriores a <b>{desocupadaDesde || 'la fecha'}</b> se cobrarán con la tarifa activa ({tarifaActivaMmv || '3.77'} MMV), y los meses entre <b>{desocupadaDesde || 'inicio'}</b> y <b>{desocupadaHasta || 'actualidad'}</b> con la tarifa de desocupado ({tarifaDesocupadaMmv || '1.98'} MMV).
                </div>
              </div>
            )}
          </div>

          {/* Ajuste personalizado mes a mes */}
          {!nueva && renglon && (
            <div className="rounded-xl border border-purple-200 bg-purple-50/70 p-3.5 flex items-center justify-between gap-3">
              <div>
                <span className="text-xs font-black uppercase tracking-wider text-purple-900 block">
                  Ajustes detallados por mes
                </span>
                <span className="text-[11px] text-purple-700">
                  Cambie la actividad económica, nivel de generación (Baja/Media/Alta) y estado de multa mes a mes.
                </span>
              </div>
              <button
                type="button"
                onClick={() => setModalMeses(true)}
                className="px-3 py-1.5 rounded-lg bg-purple-700 text-white font-bold text-xs hover:bg-purple-800 cursor-pointer shadow-xs inline-flex items-center gap-1.5 shrink-0"
              >
                <Sliders className="w-3.5 h-3.5" /> Configurar Meses
              </button>
            </div>
          )}

          {/* Estructura y Retención */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="block"><span className={lbl}>Pertenece a la torre / local</span>
              <select id="unidad-torre" value={f.padre_unidad_id} onChange={e => setF({ ...f, padre_unidad_id: e.target.value })} className={inp}>
                <option value="">— Directo en el condominio —</option>
                {torres.map(t => <option key={t.id} value={t.id}>{t.inmueble || ''} {t.numero || ''} {t.propietario ? `· ${t.propietario}` : ''}</option>)}
              </select></label>
            <div className="flex flex-col gap-2">
              <label className="flex items-center gap-2 rounded-xl border border-slate-200 px-3 py-2 cursor-pointer hover:bg-slate-50 self-end w-full">
                <input type="checkbox" checked={f.es_grupo} onChange={e => setF({ ...f, es_grupo: e.target.checked })} className="w-4 h-4 accent-emerald-600" />
                <span className="text-xs font-bold text-slate-700">Es una torre / local (no cobra)</span>
              </label>
              <label className="flex items-center gap-2 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2 cursor-pointer hover:bg-blue-100 self-end w-full">
                <input type="checkbox" checked={f.agente_retencion} onChange={e => setF({ ...f, agente_retencion: e.target.checked })} className="w-4 h-4 accent-blue-600" />
                <span className="text-xs font-bold text-blue-900">Agente de retención (75% IVA)</span>
              </label>
            </div>
          </div>

          {/* Independizar / Excluir del Condominio y convertir en Contribuyente */}
          {!nueva && (
            <div className="rounded-xl border border-rose-200 bg-rose-50/70 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <span className="text-xs font-black uppercase tracking-wider text-rose-900 block">
                  ¿Sacar este código del condominio y dejarlo por fuera?
                </span>
                <span className="text-[11px] text-rose-800">
                  Excluye a <b>{f.inmueble || unidad?.inmueble || 'esta unidad'}</b> de <b>{condo.nombre}</b> y lo convierte en un contribuyente independiente en el módulo de Contribuyentes y Caja General.
                </span>
              </div>
              <button
                id="btn-extraer-contribuyente-panel"
                type="button"
                onClick={extraerComoContribuyenteIndependiente}
                disabled={guardando}
                className="px-3.5 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-extrabold text-xs cursor-pointer shadow-xs inline-flex items-center gap-1.5 shrink-0 disabled:opacity-50"
              >
                <UserCheck className="w-4 h-4" /> Sacar y Convertir en Contribuyente
              </button>
            </div>
          )}

          {/* Multas */}
          <div className="rounded-xl border border-amber-200 bg-amber-50/40 p-4 space-y-3">
            {padreNA && (
              <div className="p-2.5 rounded-lg bg-amber-100/90 border border-amber-300 text-xs text-amber-950 font-semibold">
                🏢 Esta actividad pertenece al código contenedor N/A <b>{padreNA.inmueble || padreNA.numero}</b>. Todas las multas que asigne o elimine aquí se aplican directamente al código principal <b>{padreNA.inmueble}</b> (sobre la sumatoria de sus actividades).
              </div>
            )}
            {hijasActivas.length > 0 && (
              <div className="p-2.5 rounded-lg bg-emerald-100/80 border border-emerald-300 text-xs text-emerald-950 font-semibold">
                🏢 Código contenedor N/A con <b>{hijasActivas.length} actividades comerciales</b>: las multas se calculan sobre la sumatoria de sus actividades (<b>{sumMmvHijas} MMV = Bs {fmtBs(mensualBs)}/mes</b>) y al eliminar o anular multas desde aquí se limpian en todo el grupo.
              </div>
            )}
            <div className="flex items-center justify-between">
              <span className="text-xs font-black uppercase tracking-wider text-amber-800">Multa por meses ({esRes ? '10% residencial' : '12% comercial'})</span>
              <div className="flex items-center gap-3">
                {renglon && <span className="text-[11px] text-slate-500">Deuda actual: <b className="text-red-700">Bs {fmtBs(renglon.totalBs)}</b></span>}
                {!nueva && (
                  <button id="btn-quitar-multas-unidad" type="button" onClick={quitarTodas} disabled={guardando} className="px-2.5 py-1 rounded-lg border border-red-300 bg-white text-red-700 hover:bg-red-50 text-[11px] font-extrabold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"><Trash2 className="w-3.5 h-3.5" /> Quitar todas las multas</button>
                )}
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-[180px_1fr] gap-3 items-end">
              <label className="block"><span className={lbl}>Meses multa adicionales</span>
                <div className="mt-1 flex items-center gap-1">
                  <button type="button" onClick={() => setF({ ...f, multa_meses: Math.max(0, multaMesesN - 1) })} className="w-9 h-9 rounded-lg border border-slate-300 bg-white font-black cursor-pointer hover:bg-slate-50">−</button>
                  <input id="unidad-multa-meses" type="number" min={0} value={f.multa_meses} onChange={e => setF({ ...f, multa_meses: e.target.value })} className="w-16 h-9 text-center border border-slate-300 rounded-lg text-sm" />
                  <button type="button" onClick={() => setF({ ...f, multa_meses: multaMesesN + 1 })} className="w-9 h-9 rounded-lg border border-slate-300 bg-white font-black cursor-pointer hover:bg-slate-50">+</button>
                </div></label>
              <div className="text-xs text-slate-700 space-y-1.5">
                {mensualBs > 0 ? (
                  <div>{multaMesesN} mes(es) adicional(es) × Bs {fmtBs(multaPorMesBs)} <span className="text-slate-500">({esRes ? '10' : '12'}% de Bs {fmtBs(mensualBs)})</span> = <b className="text-red-700">Bs {fmtBs(multaPorMesBs * multaMesesN)}</b></div>
                ) : (
                  <div>Cada mes de multa = {esRes ? '10' : '12'}% de la mensualidad de la unidad.</div>
                )}
                <div className="p-2 rounded-lg bg-amber-100/80 border border-amber-300 text-[11px] text-amber-950">
                  <span className="font-bold">Total reflejado en la ficha:</span> <b className="text-red-700 font-extrabold">{totalBadgeMeses} meses de multa</b> ({mesesMoraAuto} por mora de aseo{mesesAdicionales > 0 ? ` + ${mesesAdicionales} remanente(s)` : ''})
                </div>
              </div>
            </div>
            <div className="text-[11px] text-slate-500">Los meses vencidos de aseo ya generan mora automática ({mesesMoraAuto} mes(es)). El valor indicado arriba agrega multas adicionales por períodos previos o sanciones específicas.</div>

            {listaPagosPeriodo.length > 0 && (
              <div className="p-3 rounded-xl bg-emerald-50/80 border border-emerald-200 space-y-1.5">
                <div className="text-[11px] font-extrabold text-emerald-900 uppercase tracking-wider">
                  Períodos / Multas ya cancelados (No admiten volver a agregar el mes ni recargar multa)
                </div>
                <div className="max-h-28 overflow-y-auto space-y-1 pr-1">
                  {listaPagosPeriodo.map((item: any) => (
                    <div
                      key={item.periodo}
                      className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-white border border-emerald-200 text-xs"
                    >
                      <span className="font-bold text-slate-800">
                        {fmtPeriodo(item.periodo)}{' '}
                        <span className="font-mono text-[10px] text-slate-500">({item.periodo})</span>
                        <span className="ml-2 text-[10px] font-bold text-emerald-800 bg-emerald-100 px-1.5 py-0.5 rounded">
                          {item.etiqueta}
                        </span>
                      </span>
                      <span className="font-mono font-extrabold text-emerald-900 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-300 text-[11px]">
                        Ref: {item.referencia}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
            
            {/* Botón para asignar multa a un período específico */}
            {!nueva && (
              <div className="pt-2 border-t border-amber-200/60">
                {!mostrarAgregarMulta ? (
                    <button
                    type="button"
                    onClick={() => {
                      setMostrarAgregarMulta(true);
                      if (multaPorMesBs > 0) setMultaMontoBs(fmtBs(multaPorMesBs));
                      // Por defecto seleccionar los periodos que tienen deuda si existen (excluyendo los que ya tienen multa pagada)
                      const periodosRenglon: string[] = ((renglon?.periodos || []).slice(0, -1) as string[]).filter(
                        p => !tieneMultaPagadaEnPeriodo(pagosPorPeriodo[p])
                      );
                      if (periodosRenglon.length > 0) {
                        setMultaPeriodosSeleccionados(periodosRenglon);
                        setMultaConcepto(`Multa por mora (${periodosRenglon.length} meses: ${periodosRenglon.map(fmtPeriodo).join(', ')})`);
                      } else if (listaMesesCondo.length > 0) {
                        const candidato = listaMesesCondo.slice(1).find(m => !tieneMultaPagadaEnPeriodo(pagosPorPeriodo[m.key]))?.key || '';
                        if (candidato) {
                          setMultaPeriodosSeleccionados([candidato]);
                          setMultaConcepto(`Multa por mora ${fmtPeriodo(candidato)}`);
                        } else {
                          setMultaPeriodosSeleccionados([]);
                          setMultaConcepto('');
                        }
                      }
                    }}
                    className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs flex items-center gap-1.5 cursor-pointer shadow-xs"
                  >
                    <Plus className="w-3.5 h-3.5" /> Asignar multas por período (selección múltiple / por mes)
                  </button>
                ) : (
                  <div className="p-3 bg-white border border-amber-300 rounded-xl space-y-3 shadow-xs">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-amber-900">Asignar Multa a un Período Específico</span>
                      <button type="button" onClick={() => setMostrarAgregarMulta(false)} className="text-slate-400 hover:text-slate-600"><X className="w-4 h-4" /></button>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="sm:col-span-2">
                        <div className="flex items-center justify-between mb-1.5">
                          <span className={lbl + " mb-0"}>
                            Períodos para aplicar la multa ({multaPeriodosSeleccionados.length} seleccionado{multaPeriodosSeleccionados.length === 1 ? '' : 's'})
                          </span>
                          <div className="flex items-center gap-2">
                            {renglon?.periodos && renglon.periodos.length > 0 && (
                              <button
                                type="button"
                                onClick={() => {
                                  const periodosDeuda = ((renglon.periodos as string[]).slice(0, -1)).filter(
                                    p => !tieneMultaPagadaEnPeriodo(pagosPorPeriodo[p])
                                  );
                                  setMultaPeriodosSeleccionados(periodosDeuda);
                                  if (periodosDeuda.length > 0) {
                                    setMultaConcepto(`Multa por mora (${periodosDeuda.length} meses: ${periodosDeuda.map(fmtPeriodo).join(', ')})`);
                                  } else {
                                    setMultaConcepto('');
                                  }
                                }}
                                className="text-[11px] font-bold text-amber-800 hover:text-amber-900 bg-amber-100/70 hover:bg-amber-100 px-2 py-0.5 rounded cursor-pointer transition-colors"
                              >
                                Seleccionar todos los meses vencidos
                              </button>
                            )}
                            {multaPeriodosSeleccionados.length > 0 && (
                              <button
                                type="button"
                                onClick={() => {
                                  setMultaPeriodosSeleccionados([]);
                                  setMultaConcepto('');
                                }}
                                className="text-[11px] font-bold text-slate-500 hover:text-slate-700 underline cursor-pointer"
                              >
                                Limpiar selección
                              </button>
                            )}
                          </div>
                        </div>

                        {/* Chips seleccionables para meses (desde 2019 hasta el último mes vencido) */}
                        <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-xl max-h-56 overflow-y-auto flex flex-wrap gap-1.5">
                          {listaMesesCondo.map(m => {
                            const pagoInfo = pagosPorPeriodo[m.key];
                            const multaYaPagada = tieneMultaPagadaEnPeriodo(pagoInfo);
                            const sel = !multaYaPagada && multaPeriodosSeleccionados.includes(m.key);
                            const esDeuda = (renglon?.periodos || []).includes(m.key);
                            return (
                              <button
                                key={m.key}
                                type="button"
                                onClick={() => togglePeriodoSeleccionado(m.key)}
                                title={
                                  pagoInfo
                                    ? `${pagoInfo.etiqueta} · Ref: ${pagoInfo.referencia}${!multaYaPagada ? ' (Clic para asignar multa pendiente)' : ''}`
                                    : m.label
                                }
                                className={`px-2 py-1 rounded-lg text-xs font-bold border transition-all flex items-center gap-1 ${
                                  multaYaPagada
                                    ? 'bg-emerald-50 border-emerald-300 text-emerald-800 cursor-not-allowed opacity-90'
                                    : sel
                                    ? 'bg-amber-600 border-amber-700 text-white shadow-xs cursor-pointer'
                                    : pagoInfo
                                    ? 'bg-emerald-50/70 border-emerald-300 text-emerald-900 hover:bg-amber-100 hover:border-amber-400 cursor-pointer'
                                    : esDeuda
                                    ? 'bg-amber-50 border-amber-300 text-amber-900 hover:bg-amber-100 cursor-pointer'
                                    : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-100 cursor-pointer'
                                }`}
                              >
                                {pagoInfo ? (
                                  <>
                                    <span>✓ {m.label}</span>
                                    <span className={`text-[10px] font-mono px-1 py-0.2 rounded border ${sel ? 'bg-amber-700 border-amber-500 text-white' : 'bg-white border-emerald-200 text-emerald-900'}`}>
                                      Ref: {pagoInfo.referencia}
                                    </span>
                                  </>
                                ) : (
                                  <>
                                    {sel && <span>✓</span>}
                                    <span>{m.label}</span>
                                    {esDeuda && !sel && <span className="text-[9px] text-amber-700 opacity-75">(deuda)</span>}
                                  </>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                      <label className="block">
                        <span className={lbl}>
                          Monto por cada mes (Bs)
                          {multaPeriodosSeleccionados.length > 1 && parseLocalFloat(multaMontoBs) > 0 && (
                            <span className="text-amber-800 font-extrabold ml-1">
                              (Total: Bs {fmtBs(parseLocalFloat(multaMontoBs) * multaPeriodosSeleccionados.length)})
                            </span>
                          )}
                        </span>
                        <div className="flex items-center gap-2 mt-1">
                          <input
                            type="text"
                            inputMode="decimal"
                            value={multaMontoBs}
                            onChange={e => setMultaMontoBs(formatLocalNumberInput(e.target.value))}
                            onBlur={e => {
                              const p = parseLocalFloat(e.target.value);
                              if (p > 0) setMultaMontoBs(formatLocalNumberInput(p.toFixed(2).replace('.', ',')));
                            }}
                            className={inp + " mt-0 font-bold"}
                            placeholder="Ej. 1.250,50"
                          />
                          {multaPorMesBs > 0 && (
                            <button
                              type="button"
                              onClick={() => setMultaMontoBs(fmtBs(multaPorMesBs))}
                              className="px-2 py-2 text-[10px] font-bold bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 rounded-lg shrink-0"
                              title="Usar 1 mensualidad de multa estimada"
                            >
                              1 mes ({fmtBs(multaPorMesBs)})
                            </button>
                          )}
                        </div>
                      </label>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <label className="block">
                        <span className={lbl}>Concepto de la multa</span>
                        <input
                          type="text"
                          value={multaConcepto}
                          onChange={e => setMultaConcepto(e.target.value)}
                          className={inp}
                          placeholder="Ej. Multa por mora Marzo 2026"
                        />
                      </label>
                      <label className="block">
                        <span className={lbl}>Motivo de la asignación (obligatorio)</span>
                        <input
                          type="text"
                          value={multaMotivo}
                          onChange={e => setMultaMotivo(e.target.value)}
                          className={inp}
                          placeholder="Motivo que queda registrado en Auditoría"
                        />
                      </label>
                    </div>
                    {Number(f.multa_meses) > 0 && (
                      <label className="flex items-center gap-2 cursor-pointer bg-amber-50 p-2.5 rounded-xl border border-amber-200">
                        <input
                          type="checkbox"
                          checked={multaReemplazaAcumulados}
                          onChange={e => setMultaReemplazaAcumulados(e.target.checked)}
                          className="w-4 h-4 accent-amber-600 rounded"
                        />
                        <span className="text-xs text-amber-900 font-semibold">
                          Fijar únicamente este período (poner en 0 los meses de multa acumulados anteriores: {f.multa_meses} meses)
                        </span>
                      </label>
                    )}
                    <div className="flex justify-end gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => setMostrarAgregarMulta(false)}
                        className="px-3 py-1.5 text-xs font-bold text-slate-600 hover:bg-slate-100 rounded-lg"
                      >
                        Cancelar
                      </button>
                      <button
                        type="button"
                        onClick={agregarMultaPeriodo}
                        disabled={guardandoMulta}
                        className="px-4 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-xs font-extrabold flex items-center gap-1.5 disabled:opacity-50"
                      >
                        {guardandoMulta ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} Guardar Multa
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {multasPend.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[11px] font-bold text-slate-600">Multas asignadas / manuales:</div>
                {multasPend.map(m => (
                  <div key={m.id} className="flex items-center justify-between rounded-lg bg-white border border-amber-200 px-3 py-1.5 text-xs">
                    <span>
                      {m.periodo && <span className="font-mono bg-purple-100 text-purple-900 font-bold px-1.5 py-0.5 rounded text-[10px] mr-1.5">{fmtPeriodo(m.periodo)}</span>}
                      <b>{m.concepto}</b> · {m.monto_bs != null ? `Bs ${fmtBs(m.monto_bs)}` : `${m.monto_mmv} MMV`} <span className="text-slate-500">({m.creada_por})</span>
                    </span>
                    <button onClick={() => anularMulta(m)} disabled={guardando} className="text-red-700 hover:text-red-900 font-bold flex items-center gap-1 cursor-pointer"><Trash2 className="w-3.5 h-3.5" /> Anular</button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <label className="block"><span className="text-xs font-bold text-red-700">Motivo del cambio (obligatorio)</span>
            <input id="unidad-motivo" value={motivo} onChange={e => setMotivo(e.target.value)} placeholder="Queda registrado en la Auditoría" className="mt-1 w-full border border-red-200 rounded-xl px-3 py-2" /></label>
          {err && <div className="rounded-lg bg-red-50 border border-red-200 text-red-800 text-xs px-3 py-2">{err}</div>}
        </div>

        <div className="px-6 py-3.5 bg-slate-50 border-t border-slate-200 flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {!nueva && renglon && (
              <div className="inline-flex rounded-xl shadow-2xs border border-sky-300 overflow-hidden">
                <button
                  type="button"
                  onClick={async () => {
                    const { generarPdfEstadoCuentaUnidad } = await import('@/lib/condominios/pdfCondominio');
                    await generarPdfEstadoCuentaUnidad(condo, renglon, condo.tarifa_mmv || 0, usuario, undefined, 'BS');
                  }}
                  className="px-3 py-2 text-xs font-bold inline-flex items-center gap-1.5 bg-sky-50 hover:bg-sky-100 text-sky-800 cursor-pointer border-r border-sky-200"
                  title="Descargar Estado de Cuenta de esta unidad en Bolívares"
                >
                  <FileText className="w-4 h-4" /> Estado de Cuenta (Bs)
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const { generarPdfEstadoCuentaUnidad } = await import('@/lib/condominios/pdfCondominio');
                    await generarPdfEstadoCuentaUnidad(condo, renglon, condo.tarifa_mmv || 0, usuario, undefined, 'EUR');
                  }}
                  className="px-3 py-2 text-xs font-extrabold inline-flex items-center gap-1 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 cursor-pointer"
                  title="Descargar Estado de Cuenta de esta unidad en Euros (€)"
                >
                  <span>💶</span> En Euros (€)
                </button>
              </div>
            )}
            {!nueva && (
              <button
                type="button"
                onClick={async () => {
                  const nuevoCondoCod = prompt('Ingrese el CÓDIGO del nuevo condominio destino (Ej: AURI001234):');
                  if (!nuevoCondoCod || !nuevoCondoCod.trim()) return;
                  const mot = prompt('Motivo del traslado a otro condominio (mínimo 5 caracteres):', 'Reasignación de local a su condominio correspondiente');
                  if (!mot || mot.trim().length < 5) return alert('Debe ingresar un motivo válido.');

                  setGuardando(true);
                  try {
                    const uActual = usuario || 'Administrador';
                    const res = await fetch('/api/admin/condominios/mover-unidad', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        unidad_id: unidad.id,
                        inmueble: unidad.inmueble || f.inmueble,
                        nuevo_condominio_codigo: nuevoCondoCod.trim().toUpperCase(),
                        usuario: uActual,
                        motivo: mot.trim()
                      })
                    });
                    const j = await res.json();
                    if (!res.ok || !j.ok) throw new Error(j.error || 'Error al mover unidad');
                    alert(`✅ La unidad ${unidad.inmueble || f.inmueble} ha sido transferida exitosamente al condominio ${nuevoCondoCod.trim().toUpperCase()}.`);
                    onSaved(true);
                  } catch (err: any) {
                    alert('Error: ' + err.message);
                  } finally {
                    setGuardando(false);
                  }
                }}
                disabled={guardando}
                className="px-3 py-2 rounded-xl text-xs font-bold inline-flex items-center gap-1.5 border border-indigo-300 bg-indigo-50 hover:bg-indigo-100 text-indigo-900 cursor-pointer disabled:opacity-50"
                title="Mover esta unidad a otro condominio"
              >
                <Store className="w-4 h-4 text-indigo-600" /> Mover a Otro Condominio
              </button>
            )}
            {!nueva && (
              <button
                id="btn-extraer-contribuyente-footer"
                type="button"
                onClick={extraerComoContribuyenteIndependiente}
                disabled={guardando}
                className="px-3 py-2 rounded-xl text-xs font-bold inline-flex items-center gap-1.5 border border-rose-300 bg-rose-50 hover:bg-rose-100 text-rose-900 cursor-pointer disabled:opacity-50 shadow-2xs"
                title="Excluir este código del condominio y convertirlo en un contribuyente independiente por fuera"
              >
                <UserCheck className="w-4 h-4 text-rose-600" /> Sacar a Contribuyente
              </button>
            )}
            {!nueva && (unidad.padre_unidad_id || f.padre_unidad_id) && (
              <button
                type="button"
                onClick={async () => {
                  const codActual = unidad.inmueble || f.inmueble;
                  if (!confirm(`¿Desea sacar la unidad "${codActual}" del código padre y dejarla como unidad directa e independiente dentro del condominio "${condo.codigo}"?`)) return;
                  const mot = prompt('Motivo de la desvinculación jerárquica (mínimo 5 caracteres):', 'Independizar local dentro del mismo condominio');
                  if (!mot || mot.trim().length < 5) return alert('Debe ingresar un motivo válido de al menos 5 caracteres.');

                  setGuardando(true);
                  try {
                    const uActual = usuario || 'Administrador';
                    const res = await fetch('/api/admin/condominios/unidades', {
                      method: 'PATCH',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        id: unidad.id,
                        cambios: { padre_unidad_id: null },
                        usuario: uActual,
                        motivo: mot.trim()
                      })
                    });
                    const j = await res.json();
                    if (!res.ok) throw new Error(j.error || 'Error al desvincular unidad');
                    alert(`✅ La unidad ${codActual} ahora es directa e independiente dentro del condominio ${condo.codigo}.`);
                    onSaved(true);
                  } catch (err: any) {
                    alert('Error: ' + err.message);
                  } finally {
                    setGuardando(false);
                  }
                }}
                disabled={guardando}
                className="px-3 py-2 rounded-xl text-xs font-bold inline-flex items-center gap-1.5 border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 cursor-pointer disabled:opacity-50 shadow-2xs"
                title="Sacar esta unidad de la torre/código contenedor y dejarla directa en el condominio"
              >
                <LogOut className="w-4 h-4 text-amber-600" /> Sacar del Código (Dejar Directo)
              </button>
            )}
            {!nueva && (
              <button
                type="button"
                onClick={async () => {
                  const deuda = renglon ? renglon.totalBs : (f.meses > 0 ? 100 : 0);
                  const { emitirSolvenciaUnidad } = await import('@/lib/condominios/pdfSolvenciaCondominio');
                  await emitirSolvenciaUnidad(condo, { ...unidad, ...f }, deuda);
                }}
                className={`px-3.5 py-2 rounded-xl text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                  (renglon ? renglon.totalBs : (f.meses > 0 ? 100 : 0)) <= 0.01
                    ? 'border border-emerald-300 bg-emerald-50 hover:bg-emerald-100 text-emerald-800'
                    : 'border border-slate-300 bg-white hover:bg-slate-50 text-slate-600'
                }`}
                title="Emitir Certificado de Solvencia para esta unidad"
              >
                <Award className="w-4 h-4" /> Solvencia de esta unidad
              </button>
            )}
          </div>
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200/80">
            <button onClick={onClose} className="px-4 py-2 border border-slate-300 rounded-xl text-xs font-bold text-slate-600 hover:bg-slate-100 cursor-pointer">Cerrar</button>
            <button id="btn-guardar-unidad" onClick={guardar} disabled={guardando} className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-extrabold flex items-center gap-2 cursor-pointer disabled:opacity-50 shadow-xs">
              {guardando ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />} {nueva ? 'Agregar unidad' : 'Guardar cambios'}
            </button>
          </div>
        </div>
      </div>

      {modalMeses && renglon && (
        <ModalAjusteMeses
          condo={condo}
          unidad={{ ...unidad, ...f }}
          renglon={renglon}
          tasa={Number(renglon?.mensualBs ? (renglon.mensualBs / (Number(f.tarifa_mmv || 1) * 57 * (esRes ? 0.04 : 0.128))) : 1) || 57}
          usuario={usuario}
          onClose={() => setModalMeses(false)}
          onSaved={() => {
            setModalMeses(false);
            onSaved(true);
          }}
        />
      )}
    </div>
  );
}
