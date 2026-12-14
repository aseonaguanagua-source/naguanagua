/**
 * saldoFavor.ts
 * Operaciones atómicas sobre el campo saldo_favor_bs de la tabla inmuebles.
 *
 * PROBLEMA ORIGINAL (I-6):
 * El saldo siempre se leía/escribía en inmuebles[0] sin ORDER BY, lo que
 * producía resultados no deterministas cuando el contribuyente tenía
 * múltiples inmuebles. Este módulo consolida el saldo en el inmueble
 * PRINCIPAL (principal=true) o, si no existe, en el de menor id (más antiguo).
 *
 * MODELO DE DATOS:
 * El saldo a favor es por CONTRIBUYENTE (no por inmueble). Se almacena
 * distribuido en la tabla inmuebles por restricción del esquema actual.
 * La suma de saldo_favor_bs de todos los inmuebles del contribuyente
 * representa el saldo total disponible.
 */

import { supabase } from '@/lib/supabase';

interface SaldoUpdateResult {
  ok: boolean;
  error?: string;
  nuevoSaldo?: number;
}

/**
 * Obtiene el saldo total a favor de un contribuyente sumando todos sus inmuebles.
 * También retorna el inmueble "principal" donde se consolida el saldo.
 */
export async function getSaldoFavorTotal(identidad: string, codigoInmueble?: string, dbClient?: any): Promise<{
  total: number;
  inmueblePrincipalId: string | null;
}> {
  const client = dbClient || supabase;
  const id = String(identidad || '').replace(/[,()]/g, '').trim().toUpperCase();
  const sinGuion = id.replace(/-/g, '');
  const conGuion = /^[VEJPG]\d/.test(sinGuion) ? `${sinGuion[0]}-${sinGuion.slice(1)}` : id;
  const variantes = [...new Set([id, sinGuion, conGuion].filter(Boolean))];

  let data: any[] | null = null;
  let error: any = null;
  let effectiveCodigo = codigoInmueble ? String(codigoInmueble).trim().toUpperCase() : '';

  if (effectiveCodigo) {
    const resCod = await client
      .from('inmuebles')
      .select('id, saldo_favor_bs, estado, inmueble, padre_id, actividad_principal')
      .eq('inmueble', effectiveCodigo)
      .order('id', { ascending: true });
    if (!resCod.error && resCod.data && resCod.data.length > 0) {
      const firstRow = resCod.data[0];
      const padreCod = firstRow?.padre_id ? String(firstRow.padre_id).trim().toUpperCase() : '';
      if (padreCod && padreCod !== effectiveCodigo) {
        const { data: padreRows } = await client
          .from('inmuebles')
          .select('id, saldo_favor_bs, estado, inmueble, padre_id, actividad_principal')
          .eq('inmueble', padreCod)
          .order('id', { ascending: true });
        if (padreRows && padreRows.length > 0 && String(padreRows[0]?.actividad_principal || '').trim().toUpperCase() === 'N/A') {
          effectiveCodigo = padreCod;
          const { data: famRows } = await client
            .from('inmuebles')
            .select('id, saldo_favor_bs, estado, inmueble, padre_id, actividad_principal')
            .or(`inmueble.eq.${padreCod},padre_id.eq.${padreCod}`)
            .order('id', { ascending: true });
          data = famRows && famRows.length > 0 ? famRows : [...padreRows, ...resCod.data];
        } else {
          data = resCod.data;
        }
      } else {
        data = resCod.data;
      }
    }
  }

  if (!data) {
    let query = client.from('inmuebles').select('id, saldo_favor_bs, estado, inmueble, padre_id, actividad_principal');
    if (/^(URB|AURI|[A-Z]{3,})\d+/i.test(id)) {
      query = query.or(`inmueble.eq.${id},identidad.in.(${variantes.join(',')})`);
    } else {
      query = query.in('identidad', variantes);
    }
    const resId = await query.order('id', { ascending: true });
    data = resId.data;
    error = resId.error;
  }

  if (error || !data || data.length === 0) {
    return { total: 0, inmueblePrincipalId: null };
  }

  const total = data.reduce(
    (sum: number, i: any) => sum + (parseFloat(i.saldo_favor_bs || '0') || 0),
    0
  );

  // Si se especificó un código de inmueble específico (o su contenedor N/A padre), ese inmueble es prioritario
  const targetInm = effectiveCodigo ? data.find((i: any) => String(i.inmueble || '').toUpperCase() === effectiveCodigo) : null;
  const padreNA = data.find((i: any) => String(i.actividad_principal || '').trim().toUpperCase() === 'N/A' && i.estado !== 'Eliminado');
  const conSaldo = data.find((i: any) => (parseFloat(i.saldo_favor_bs || '0') || 0) > 0.009);
  const vivo = data.find((i: any) => i.estado !== 'Eliminado');
  return { total, inmueblePrincipalId: (targetInm || padreNA || conSaldo || vivo || data[0]).id };
}

/**
 * Resuelve el registro en `condominios` SOLO si el código corresponde a la matriz del condominio
 * (o si no se pasó un código de local hijo específico).
 * Si `codigoCondominio` es el código de un local hijo (ej. URB003523), NO debe hacer fallback por RIF
 * al condominio padre, para no mezclar el saldo del local individual con el saldo del condominio.
 */
async function resolveCondo(identidad?: string, codigoCondominio?: string, client?: any): Promise<{ id: string; codigo: string; abono_bs: number } | null> {
  const sb = client || supabase;
  if (codigoCondominio) {
    const codUpper = String(codigoCondominio).trim().toUpperCase();
    const { data } = await sb.from('condominios').select('id, codigo, abono_bs').eq('codigo', codUpper).neq('estado', 'Eliminado').limit(1).maybeSingle();
    if (data) return { id: data.id, codigo: data.codigo, abono_bs: parseFloat(data.abono_bs || '0') || 0 };
    // Si se pasó un código específico de inmueble (URB/AURI) y NO está en `condominios`, es un local hijo individual: NO acreditar al condominio matriz
    if (/^(URB|AURI|[A-Z]{2,})\d+/i.test(codUpper)) return null;
  }
  if (!identidad) return null;
  const idTrim = String(identidad).trim().toUpperCase();
  if (/^(URB|AURI|[A-Z]{3,})\d+/i.test(idTrim)) {
    const { data } = await sb.from('condominios').select('id, codigo, abono_bs').eq('codigo', idTrim).neq('estado', 'Eliminado').limit(1).maybeSingle();
    return data ? { id: data.id, codigo: data.codigo, abono_bs: parseFloat(data.abono_bs || '0') || 0 } : null;
  }
  const sinGuion = idTrim.replace(/[^A-Z0-9]/g, '');
  const conGuion = /^[VEJPG]\d/.test(sinGuion) ? `${sinGuion[0]}-${sinGuion.slice(1)}` : idTrim;
  const variantes = [...new Set([idTrim, sinGuion, conGuion].filter(Boolean))];
  const { data } = await sb.from('condominios').select('id, codigo, abono_bs').in('identidad', variantes).neq('estado', 'Eliminado').order('created_at', { ascending: true }).limit(1).maybeSingle();
  if (data) return { id: data.id, codigo: data.codigo, abono_bs: parseFloat(data.abono_bs || '0') || 0 };
  return null;
}

/**
 * Acredita saldo a favor al inmueble principal del contribuyente y/o condominio.
 */
export async function acreditarSaldoFavor(
  identidad: string,
  monto: number,
  codigoCondominio?: string,
  dbClient?: any
): Promise<SaldoUpdateResult> {
  const client = dbClient || supabase;
  const montoNum = Math.round((Number(monto) || 0) * 100) / 100;
  if (montoNum <= 0) return { ok: true, nuevoSaldo: 0 };

  const { inmueblePrincipalId } = await getSaldoFavorTotal(identidad, codigoCondominio, client);
  
  // Si es un condominio y tiene registro en tabla condominios, actualizar abono_bs
  const condoRow = await resolveCondo(identidad, codigoCondominio, client);
  if (condoRow) {
    const nuevoAbono = Math.round((condoRow.abono_bs + montoNum) * 100) / 100;
    await client.from('condominios').update({ abono_bs: nuevoAbono }).eq('id', condoRow.id);
  }

  if (!inmueblePrincipalId) {
    if (condoRow || codigoCondominio) return { ok: true, nuevoSaldo: montoNum };
    return { ok: false, error: 'No se encontraron inmuebles para el contribuyente' };
  }

  // Leer saldo actual del inmueble principal
  const { data: inm } = await client
    .from('inmuebles')
    .select('saldo_favor_bs')
    .eq('id', inmueblePrincipalId)
    .maybeSingle();

  const currentSaldo = parseFloat(inm?.saldo_favor_bs || '0') || 0;
  const nuevoSaldo = Math.round((currentSaldo + montoNum) * 100) / 100;

  const { error } = await client
    .from('inmuebles')
    .update({ saldo_favor_bs: nuevoSaldo })
    .eq('id', inmueblePrincipalId);

  if (error) return { ok: false, error: error.message };
  return { ok: true, nuevoSaldo };
}

/**
 * Descuenta saldo a favor del inmueble principal del contribuyente o condominio.
 * El saldo no puede quedar negativo — se aplica Math.max(0, ...).
 */
export async function descontarSaldoFavor(
  identidad: string,
  monto: number,
  codigoCondominio?: string,
  dbClient?: any,
  skipDocumentosConsume: boolean = false
): Promise<SaldoUpdateResult> {
  const client = dbClient || supabase;
  const montoNum = Math.round((Number(monto) || 0) * 100) / 100;
  if (montoNum <= 0) return { ok: true, nuevoSaldo: 0 };

  // 1. Si es condominio, descontar de tabla condominios
  const condoRow = await resolveCondo(identidad, codigoCondominio, client);
  let condoActualizado = false;
  if (condoRow) {
    const nuevoAbono = Math.max(0, Math.round((condoRow.abono_bs - montoNum) * 100) / 100);
    await client.from('condominios').update({ abono_bs: nuevoAbono }).eq('id', condoRow.id);
    condoActualizado = true;
  }

  // 2. Descontar también de inmuebles para mantener la sincronía exacta
  let pendiente = montoNum;

  const id = String(identidad || '').replace(/[,()]/g, '').trim().toUpperCase();
  const sinGuion = id.replace(/-/g, '');
  const conGuion = /^[VEJPG]\d/.test(sinGuion) ? `${sinGuion[0]}-${sinGuion.slice(1)}` : id;
  const variantes = [...new Set([id, sinGuion, conGuion].filter(Boolean))];
  const codTargetUpper = codigoCondominio ? String(codigoCondominio).trim().toUpperCase() : '';

  let inms: any[] | null = null;
  let e1: any = null;

  if (codTargetUpper) {
    const resCod = await client
      .from('inmuebles')
      .select('id, saldo_favor_bs, inmueble, padre_id, actividad_principal')
      .or(`inmueble.eq.${codTargetUpper},padre_id.eq.${codTargetUpper}`)
      .order('id', { ascending: true });
    if (!resCod.error && resCod.data && resCod.data.length > 0) {
      const padreCod = resCod.data.find((x: any) => x.padre_id)?.padre_id;
      if (padreCod && String(padreCod).toUpperCase() !== codTargetUpper) {
        const { data: fam } = await client
          .from('inmuebles')
          .select('id, saldo_favor_bs, inmueble, padre_id, actividad_principal')
          .or(`inmueble.eq.${String(padreCod).toUpperCase()},padre_id.eq.${String(padreCod).toUpperCase()}`)
          .order('id', { ascending: true });
        inms = fam && fam.length > 0 ? fam : resCod.data;
      } else {
        inms = resCod.data;
      }
    }
  }

  if (!inms) {
    let q = client.from('inmuebles').select('id, saldo_favor_bs, inmueble');
    if (/^(URB|AURI|[A-Z]{3,})\d+/i.test(id)) {
      q = q.or(`inmueble.eq.${id},identidad.in.(${variantes.join(',')})`);
    } else {
      q = q.in('identidad', variantes);
    }
    const resId = await q.order('id', { ascending: true });
    inms = resId.data;
    e1 = resId.error;
  }

  if (e1) return { ok: false, error: e1.message };
  if (!inms || inms.length === 0) {
    if (condoActualizado || condoRow) return { ok: true, nuevoSaldo: 0 };
    return { ok: false, error: 'No se encontraron inmuebles para el contribuyente' };
  }

  // El saldo puede estar repartido en varios inmuebles: se descuenta de cada uno hasta cubrir el monto
  let total = 0;
  const processedIds = new Set<any>();
  for (const inm of inms) {
    processedIds.add(inm.id);
    const s = parseFloat(inm.saldo_favor_bs || '0') || 0;
    total += s;
    if (pendiente <= 0.009 || s <= 0.009) continue;
    const usa = Math.min(s, pendiente);
    const { error } = await client.from('inmuebles').update({ saldo_favor_bs: Math.round((s - usa) * 100) / 100 }).eq('id', inm.id);
    if (error) return { ok: false, error: error.message };
    pendiente = Math.round((pendiente - usa) * 100) / 100;
  }

  // Si se buscó por codigoCondominio pero aún queda remanente por descontar, buscar en los demás inmuebles de la misma identidad
  if (pendiente > 0.009 && codTargetUpper && variantes.length > 0) {
    let qOtros = client.from('inmuebles').select('id, saldo_favor_bs, inmueble');
    if (/^(URB|AURI|[A-Z]{3,})\d+/i.test(id)) {
      qOtros = qOtros.or(`inmueble.eq.${id},identidad.in.(${variantes.join(',')})`);
    } else {
      qOtros = qOtros.in('identidad', variantes);
    }
    const { data: otrosInms, error: errOtros } = await qOtros.order('id', { ascending: true });
    if (errOtros) return { ok: false, error: errOtros.message };
    for (const inm of otrosInms || []) {
      if (processedIds.has(inm.id)) continue;
      processedIds.add(inm.id);
      const s = parseFloat(inm.saldo_favor_bs || '0') || 0;
      total += s;
      if (pendiente <= 0.009 || s <= 0.009) continue;
      const usa = Math.min(s, pendiente);
      const { error } = await client.from('inmuebles').update({ saldo_favor_bs: Math.round((s - usa) * 100) / 100 }).eq('id', inm.id);
      if (error) return { ok: false, error: error.message };
      pendiente = Math.round((pendiente - usa) * 100) / 100;
    }
  }

  // 3. Consumir / actualizar Notas de Crédito vigentes en tabla documentos para que no se vuelvan a sumar
  // IMPORTANTE: Solo consumir otras Notas de Crédito vigentes cuando el contribuyente USA su saldo en un cobro.
  // Cuando se revierte/elimina una Nota de Crédito específica por rechazo o anulación (skipDocumentosConsume = true),
  // NUNCA tocar ni consumir otras Notas de Crédito vigentes del mismo contribuyente o condominio.
  if (!skipDocumentosConsume) {
  try {
    const docIdents = [...new Set([...variantes, ...(codTargetUpper ? [codTargetUpper] : [])].filter(Boolean))];
    if (docIdents.length > 0) {
      const { data: docsVigentes } = await client
        .from('documentos')
        .select('id, estado, identidad, detalles')
        .eq('tipo', 'Nota de Credito')
        .eq('estado', 'Vigente')
        .in('identidad', docIdents)
        .order('created_at', { ascending: true });

      const esCondoMatriz = Boolean(condoRow && codTargetUpper && condoRow.codigo.toUpperCase() === codTargetUpper);
      const esLocalHijo = Boolean(!condoRow && codTargetUpper && /^(URB|AURI|[A-Z]{2,})\d+/i.test(codTargetUpper));
      const allKnownInmCodes = new Set<string>(
        [
          ...(inms || []).map((x: any) => String(x?.inmueble || '').trim().toUpperCase()),
          ...(codTargetUpper ? [codTargetUpper] : []),
        ].filter(Boolean)
      );

      let porConsumirDoc = montoNum;
      for (const doc of docsVigentes || []) {
        if (porConsumirDoc <= 0.009) break;
        let det: any = {};
        try {
          det = typeof doc.detalles === 'string' ? JSON.parse(doc.detalles) : (doc.detalles || {});
        } catch {}

        const docInmRaw = String(det.codigo_inmueble || '').trim().toUpperCase();
        const docInmTokens = docInmRaw.split(/\s+/).filter(Boolean);
        const docAmbito = String(det.ambito || '').trim().toUpperCase();
        const isTrueCondoNote = docAmbito === 'CONDOMINIO' && Boolean(det.modalidad_origen || det.codigo_condominio);

        // Respetar separación estricta entre Nota de Crédito de Condominio Matriz vs Local Individual
        if (esCondoMatriz) {
          if (docAmbito === 'LOCAL' || (docInmTokens.length > 0 && !docInmTokens.includes(codTargetUpper))) continue;
        } else if (esLocalHijo) {
          if (isTrueCondoNote && !docInmTokens.some(t => allKnownInmCodes.has(t))) continue;
          if (docAmbito === 'LOCAL' && docInmTokens.length > 0 && !docInmTokens.some(t => allKnownInmCodes.has(t))) continue;
        }

        const montoDoc = parseFloat(String(det.monto_bs ?? det.monto ?? '0').replace(/,/g, '.')) || 0;
        if (montoDoc <= 0.009) continue;

        if (porConsumirDoc >= montoDoc - 0.05) {
          // Nota de crédito consumida en su totalidad
          porConsumirDoc = Math.max(0, Math.round((porConsumirDoc - montoDoc) * 100) / 100);
          await client
            .from('documentos')
            .update({
              estado: 'Aplicada',
              detalles: JSON.stringify({
                ...det,
                monto_original: det.monto_original ?? montoDoc,
                monto_aplicado: montoDoc,
                fecha_aplicacion: new Date().toISOString(),
              }),
            })
            .eq('id', doc.id);
        } else {
          // Nota de crédito consumida parcialmente: actualizar saldo remanente
          const remanente = Math.round((montoDoc - porConsumirDoc) * 100) / 100;
          porConsumirDoc = 0;
          await client
            .from('documentos')
            .update({
              detalles: JSON.stringify({
                ...det,
                monto_original: det.monto_original ?? montoDoc,
                monto: remanente.toFixed(2),
                monto_bs: remanente,
                ultima_aplicacion: new Date().toISOString(),
              }),
            })
            .eq('id', doc.id);
        }
      }
    }
  } catch (eDoc) {
    console.warn('Error actualizando documentos de Nota de Crédito al descontar saldo a favor:', eDoc);
  }
  }

  return { ok: true, nuevoSaldo: Math.max(0, Math.round((total - (Number(monto) || 0)) * 100) / 100) };
}

/**
 * Restaura en sitio (sin crear duplicados) las Notas de Crédito de `documentos`
 * que fueron consumidas (`Aplicada` o rebajadas parcialmente) cuando un pago por verificar es rechazado.
 */
export async function restaurarSaldoFavorAplicado(
  identidad: string,
  monto: number,
  codigoInmueble?: string,
  dbClient?: any,
  skipInmuebleCredit?: boolean
): Promise<SaldoUpdateResult> {
  const client = dbClient || supabase;
  const montoNum = Math.round((Number(monto) || 0) * 100) / 100;
  if (montoNum <= 0) return { ok: true, nuevoSaldo: 0 };

  const id = String(identidad || '').replace(/[,()]/g, '').trim().toUpperCase();
  const sinGuion = id.replace(/-/g, '');
  const conGuion = /^[VEJPG]\d/.test(sinGuion) ? `${sinGuion[0]}-${sinGuion.slice(1)}` : id;
  const codTargetUpper = codigoInmueble ? String(codigoInmueble).trim().toUpperCase() : '';
  const baseTargetTokens = codTargetUpper ? codTargetUpper.split(/[,;\s]+/).map(t => t.trim()).filter(Boolean) : [];
  const targetTokensSet = new Set<string>(baseTargetTokens);
  let huboDocsRelacionados = false;
  let montoRestauradoDocs = 0;
  const restauradoPorCodigo = new Map<string, number>();

  try {
    // Expandir targetTokens con actividades hijas/padre unificadas del mismo local (ej. URB033350 <-> URB007521)
    if (baseTargetTokens.length > 0) {
      const { data: relInms } = await client
        .from('inmuebles')
        .select('inmueble, padre_id')
        .or(`inmueble.in.(${baseTargetTokens.join(',')}),padre_id.in.(${baseTargetTokens.join(',')})`);
      for (const r of relInms || []) {
        const c = String(r.inmueble || '').trim().toUpperCase();
        const p = String(r.padre_id || '').trim().toUpperCase();
        if (c) targetTokensSet.add(c);
        if (p) targetTokensSet.add(p);
      }
    }
    const targetTokens = Array.from(targetTokensSet);
    const docIdents = [...new Set([id, sinGuion, conGuion, ...targetTokens].filter(Boolean))];

    if (docIdents.length > 0) {
      const { data: docs } = await client
        .from('documentos')
        .select('id, estado, identidad, contribuyente, detalles')
        .eq('tipo', 'Nota de Credito')
        .in('estado', ['Aplicada', 'Vigente'])
        .in('identidad', docIdents)
        .order('created_at', { ascending: false });

      const parseMontoVE = (v: any): number => {
        if (typeof v === 'number') return isFinite(v) ? v : 0;
        const s = String(v ?? '0').trim();
        if (!s) return 0;
        if (s.includes(',') && s.includes('.')) {
          return parseFloat(s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '')) || 0;
        }
        if (s.includes(',')) return parseFloat(s.replace(',', '.')) || 0;
        return parseFloat(s) || 0;
      };

      let porRestaurar = montoNum;
      const touchedDocIds = new Set<string>();

      const processDocsPass = async (requireTokenMatch: boolean) => {
        for (const doc of docs || []) {
          if (porRestaurar <= 0.009) break;
          if (touchedDocIds.has(doc.id)) continue;
          let det: any = {};
          try {
            det = typeof doc.detalles === 'string' ? JSON.parse(doc.detalles) : (doc.detalles || {});
          } catch {}

          const docInmRaw = String(det.codigo_inmueble || det.cod_inmueble || '').trim().toUpperCase();
          const docInmList = Array.isArray(det.codigos_inmuebles) ? det.codigos_inmuebles.map((c: any) => String(c).trim().toUpperCase()) : [];
          const docTokens = [...new Set([...(docInmRaw ? docInmRaw.split(/[,;\s]+/).map(t => t.trim()).filter(Boolean) : []), ...docInmList])];
          const matchesToken = targetTokens.length === 0 || docTokens.length === 0 || targetTokens.some(t => docTokens.includes(t));

          if (requireTokenMatch && !matchesToken) continue;
          // En la segunda pasada de respaldo, evitar tocar notas exclusivas de otro condominio matriz que no coincida con targetTokens
          const docAmbito = String(det.ambito || '').trim().toUpperCase();
          const isTrueCondoDoc = docAmbito === 'CONDOMINIO' && Boolean(det.modalidad_origen || String(doc.contribuyente || '').toUpperCase().includes('CONDOMINIO'));
          if (!requireTokenMatch && isTrueCondoDoc && !matchesToken) continue;

          // NUNCA restaurar una Nota de Crédito cuyo origen sea una Retención de IVA (solo se restauran notas de crédito reales por excedente/pago)
          if (String(det.modalidad_origen || '').toLowerCase() === 'retencion_iva') continue;
          huboDocsRelacionados = true;

          const montoOrig = parseMontoVE(det.monto_original ?? det.monto_bs ?? det.monto ?? '0');
          const montoActual = doc.estado === 'Aplicada'
            ? 0
            : parseMontoVE(det.monto_bs ?? det.monto ?? '0');
          const capacidadRestaurar = Math.max(0, Math.round((montoOrig - montoActual) * 100) / 100);

          if (doc.estado === 'Aplicada' || capacidadRestaurar > 0.009) {
            const devolver = capacidadRestaurar > 0.009 ? Math.min(porRestaurar, capacidadRestaurar) : Math.min(porRestaurar, montoOrig || porRestaurar);
            const nuevoMontoDoc = Math.round((montoActual + devolver) * 100) / 100;
            porRestaurar = Math.max(0, Math.round((porRestaurar - devolver) * 100) / 100);
            montoRestauradoDocs = Math.round((montoRestauradoDocs + devolver) * 100) / 100;
            touchedDocIds.add(doc.id);

            const codKey = docTokens[0] || baseTargetTokens[0] || '__GENERAL__';
            restauradoPorCodigo.set(codKey, Math.round(((restauradoPorCodigo.get(codKey) || 0) + devolver) * 100) / 100);

            await client
              .from('documentos')
              .update({
                estado: 'Vigente',
                detalles: JSON.stringify({
                  ...det,
                  monto: nuevoMontoDoc.toFixed(2),
                  monto_bs: nuevoMontoDoc,
                  restaurada_at: new Date().toISOString(),
                }),
              })
              .eq('id', doc.id);
          }
        }
      };

      // Pasada 1: coincidencia estricta con códigos del pago (y sus padres/hijos)
      await processDocsPass(true);
      // Pasada 2 (anti-bloqueo): si quedó saldo por restaurar (ej. pago multi-código guardado solo con un código),
      // rescatar Notas de Crédito del mismo RIF que hayan quedado en Aplicada/parciales.
      if (porRestaurar > 0.009) {
        await processDocsPass(false);
      }
    }
  } catch (e) {
    console.warn('Error restaurando Nota de Crédito en documentos:', e);
  }

  const montoEfectivoInmueble = huboDocsRelacionados ? montoRestauradoDocs : montoNum;
  if (!skipInmuebleCredit && montoEfectivoInmueble > 0.009) {
    if (restauradoPorCodigo.size > 0) {
      let lastRes: SaldoUpdateResult = { ok: true, nuevoSaldo: montoEfectivoInmueble };
      for (const [codKey, montoCod] of restauradoPorCodigo.entries()) {
        if (montoCod > 0.009) {
          lastRes = await acreditarSaldoFavor(identidad, montoCod, codKey === '__GENERAL__' ? undefined : codKey, client);
        }
      }
      return lastRes;
    }
    return acreditarSaldoFavor(identidad, montoEfectivoInmueble, baseTargetTokens[0] || codigoInmueble, client);
  }
  return { ok: true, nuevoSaldo: montoEfectivoInmueble };
}
