import { NextResponse } from 'next/server';
import { supabaseAdmin as supabase } from '@/lib/supabaseAdmin';
import { isTerrenoInm, resolverPeriodosPendientesInmueble } from '@/lib/calculos';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Obtiene la fecha y hora actual en Venezuela (America/Caracas, UTC-4) en formato YYYY-MM-DD y HH:mm:ss
 */
function getCaracasNow(overrideDate?: string | null): { dateStr: string; timeStr: string; year: number; month: number; day: number } {
  const d = overrideDate ? new Date(overrideDate.includes('T') ? overrideDate : `${overrideDate}T00:05:00-04:00`) : new Date();
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Caracas',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(d);
    const get = (t: string) => parts.find(p => p.type === t)?.value || '00';
    const year = parseInt(get('year'), 10);
    const month = parseInt(get('month'), 10);
    const day = parseInt(get('day'), 10);
    const dateStr = `${get('year')}-${get('month')}-${get('day')}`;
    const timeStr = `${get('hour')}:${get('minute')}:${get('second')}`;
    if (year > 2020) return { dateStr, timeStr, year, month, day };
  } catch {}
  // Fallback exacto UTC-4 (Venezuela no usa horario de verano)
  const vet = new Date(d.getTime() - 4 * 3600 * 1000);
  const iso = vet.toISOString();
  return {
    dateStr: iso.slice(0, 10),
    timeStr: iso.slice(11, 19),
    year: vet.getUTCFullYear(),
    month: vet.getUTCMonth() + 1,
    day: vet.getUTCDate(),
  };
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const testMode = searchParams.get('test') === 'true';
  const testSecret = searchParams.get('secret');
  const simDateStr = searchParams.get('simDate');

  // Auth: requiere CRON_SECRET o INTERNAL_API_SECRET
  const authHeader = request.headers.get('authorization');
  const cronSecret = process.env.CRON_SECRET || process.env.INTERNAL_API_SECRET;
  const isAuthorized = Boolean(cronSecret && (authHeader === `Bearer ${cronSecret}` || testSecret === cronSecret));

  if (!isAuthorized) {
    return new Response('Unauthorized', { status: 401 });
  }

  const caracas = getCaracasNow(simDateStr);

  // Calcular dinámicamente el mes vencido (mes anterior al actual en hora Venezuela) y el mes que entra en mora (2 meses atrás).
  // Ejemplo: el 01/12/2026 -> periodoNuevo = '2026-11' (Noviembre 2026), periodoMora = '2026-10' (Octubre 2026).
  const dNuevo = new Date(Date.UTC(caracas.year, caracas.month - 2, 1));
  const dMora = new Date(Date.UTC(caracas.year, caracas.month - 3, 1));
  const periodoNuevo = `${dNuevo.getUTCFullYear()}-${String(dNuevo.getUTCMonth() + 1).padStart(2, '0')}`;
  const periodoNuevoFecha = `${periodoNuevo}-01`;
  const periodoMora = `${dMora.getUTCFullYear()}-${String(dMora.getUTCMonth() + 1).padStart(2, '0')}`;
  const periodoMoraFecha = `${periodoMora}-01`;

  const CONFIG_KEY = `corte_mensual_${periodoNuevo.replace('-', '_')}`;

  try {
    // 1. Verificar idempotencia en sistema_config (columnas: id, valor)
    const { data: cfgActual } = await supabase
      .from('sistema_config')
      .select('valor')
      .eq('id', CONFIG_KEY)
      .maybeSingle();

    if (!testMode && (cfgActual?.valor === 'APLICADO' || cfgActual?.valor === 'EN_PROCESO')) {
      return NextResponse.json({
        success: true,
        alreadyApplied: true,
        periodo: periodoNuevo,
        caracasDate: caracas.dateStr,
        caracasTime: caracas.timeStr,
        message: `El corte mensual de ${periodoNuevo} y la multa de ${periodoMora} ya fueron aplicados.`
      });
    }

    if (!testMode) {
      const { error: cfgErr } = await supabase.from('sistema_config').upsert({
        id: CONFIG_KEY,
        valor: 'EN_PROCESO'
      });
      if (cfgErr) throw cfgErr;
    }

    // 2. Leer todos los inmuebles activos facturables mediante paginación por cursor
    const inmRaw: any[] = [];
    let lastId: any = null;
    const STEP = 1000;
    while (true) {
      let q = supabase
        .from('inmuebles')
        .select('id, inmueble, padre_id, mmv_mes, meses_deuda, deuda_mmv, multa_bs, actividad_principal, tipo, clasificacion, estado, es_condominio, condominio_padre_id, notas')
        .gt('mmv_mes', 0)
        .in('estado', ['Activo', 'Por Verificar'])
        .order('id', { ascending: true })
        .limit(STEP);
      if (lastId !== null) q = q.gt('id', lastId);
      const { data: batch, error: inmErr } = await q;
      if (inmErr) throw inmErr;
      if (!batch || batch.length === 0) break;
      inmRaw.push(...batch);
      lastId = batch[batch.length - 1].id;
      if (batch.length < STEP) break;
    }

    const activeParentCodes = new Set<string>();
    for (const r of inmRaw) {
      if (r.padre_id) activeParentCodes.add(String(r.padre_id).trim().toUpperCase());
      if (r.condominio_padre_id) activeParentCodes.add(String(r.condominio_padre_id).trim().toUpperCase());
    }

    const inmueblesFacturables = inmRaw.filter((i: any) => {
      if (i.es_condominio === true) return false;
      const act = String(i.actividad_principal || '').trim().toUpperCase();
      const cod = String(i.inmueble || '').trim().toUpperCase();
      // Solo excluir contenedores N/A que realmente agrupan hijos activos; si es un inmueble hoja/hijo con mmv_mes > 0 y actividad N/A, sí factura su propio mes
      if (act === 'N/A' && activeParentCodes.has(cod)) return false;
      if (isTerrenoInm(i)) return false;
      // Si es unidad de condominio que ya pagó su aseo (meses_deuda = 0) y solo está abonando multas viejas poco a poco (multa_bs > 0),
      // no alterar su meses_deuda desde aquí para no sumarle multas adicionales.
      const mesesAct = parseInt(String(i.meses_deuda || 0), 10) || 0;
      const multaBsAct = parseFloat(String(i.multa_bs || 0)) || 0;
      if (i.condominio_padre_id && mesesAct === 0 && multaBsAct > 0) return false;
      return true;
    });

    if (testMode) {
      return NextResponse.json({
        success: true,
        dryRun: true,
        periodo: periodoNuevo,
        caracasDate: caracas.dateStr,
        caracasTime: caracas.timeStr,
        inmueblesAProcesar: inmueblesFacturables.length,
        message: `[SIMULACIÓN] Se agregaría el mes ${periodoNuevo} y únicamente la multa de ${periodoMora} (a quienes aún deban ${periodoMora}) respetando los abonos parciales de multas previas.`
      });
    }

    // 3. Agrupar inmuebles por (nuevoMeses, nuevaDeudaMmv) para actualización masiva ultrarrápida dentro de los 60s de Vercel
    const batchGroups = new Map<string, string[]>();
    const inmueblesConCustomNotas: { id: string; nuevoMeses: number; nuevaDeudaMmv?: number; nuevasNotas: string }[] = [];

    for (const inm of inmueblesFacturables) {
      const mesesActual = Math.max(0, parseInt(String(inm.meses_deuda || 0), 10) || 0);
      const deudaMmvActual = parseFloat(String(inm.deuda_mmv || 0)) || 0;
      const mmvMes = parseFloat(String(inm.mmv_mes || 0)) || 0;
      const nuevoMeses = mesesActual + 1;
      const nuevaDeudaMmv = (mesesActual > 0 && deudaMmvActual > 0)
        ? +(deudaMmvActual * nuevoMeses / mesesActual).toFixed(6)
        : (mmvMes > 0 ? +(mmvMes * nuevoMeses).toFixed(6) : 0);

      let actualizoCustom = false;
      if (inm.notas && String(inm.notas).includes('periodos_custom')) {
        try {
          const parsed = JSON.parse(String(inm.notas));
          if (parsed && typeof parsed === 'object' && parsed.periodos_custom && typeof parsed.periodos_custom === 'object') {
            if (parsed.periodos_custom[periodoMora] && mesesActual > 0) {
              parsed.periodos_custom[periodoMora].lleva_multa = true;
            }
            if (!parsed.periodos_custom[periodoNuevo]) {
              parsed.periodos_custom[periodoNuevo] = {
                mmv: Number(inm.mmv_mes) || 0,
                tarifa_mmv: Number(inm.mmv_mes) || 0,
                actividad: inm.actividad_principal || undefined,
                lleva_multa: false
              };
            }
            const totalKeys = Object.keys(parsed.periodos_custom).length;
            const targetMeses = Math.max(nuevoMeses, totalKeys);
            inmueblesConCustomNotas.push({
              id: inm.id,
              nuevoMeses: targetMeses,
              nuevaDeudaMmv: (mesesActual > 0 && deudaMmvActual > 0)
                ? +(deudaMmvActual * targetMeses / mesesActual).toFixed(6)
                : (mmvMes > 0 ? +(mmvMes * targetMeses).toFixed(6) : undefined),
              nuevasNotas: JSON.stringify(parsed)
            });
            actualizoCustom = true;
          }
        } catch {}
      } else if (inm.notas && String(inm.notas).includes('PERIODOS_PENDIENTES')) {
        // Si tenía [PERIODOS_PENDIENTES:...] (ya sea solvente o con meses remanentes de un ajuste de deuda parcial),
        // preservar los períodos pendientes reales actuales y anexar explícitamente el nuevo mes facturado.
        const baseNotasSinTag = String(inm.notas).replace(/\s*\[PERIODOS_PENDIENTES:[^\]]*\]/gi, '').trim();
        const activosPrevios = mesesActual > 0
          ? resolverPeriodosPendientesInmueble(inm, mesesActual, undefined, new Date(`${caracas.dateStr}T12:00:00-04:00`))
          : [];
        const listaActualizada = Array.from(new Set([...activosPrevios, periodoNuevo])).sort();
        const nuevasNotasTag = baseNotasSinTag
          ? `${baseNotasSinTag}\n[PERIODOS_PENDIENTES:${listaActualizada.join(',')}]`
          : `[PERIODOS_PENDIENTES:${listaActualizada.join(',')}]`;
        inmueblesConCustomNotas.push({
          id: inm.id,
          nuevoMeses: Math.max(nuevoMeses, listaActualizada.length),
          nuevaDeudaMmv,
          nuevasNotas: nuevasNotasTag
        });
        actualizoCustom = true;
      }

      if (!actualizoCustom) {
        const k = `${nuevoMeses}|${nuevaDeudaMmv}`;
        const arr = batchGroups.get(k) || [];
        arr.push(inm.id);
        batchGroups.set(k, arr);
      }
    }

    // Ejecutar updates masivos de inmuebles por lotes de 400 IDs
    const tareasBatch: (() => Promise<void>)[] = [];
    for (const [k, ids] of batchGroups.entries()) {
      const [mStr, dStr] = k.split('|');
      const nuevoMeses = Number(mStr);
      const nuevaDeudaMmv = Number(dStr);
      for (let i = 0; i < ids.length; i += 400) {
        const chunkIds = ids.slice(i, i + 400);
        tareasBatch.push(async () => {
          const { error } = await supabase
            .from('inmuebles')
            .update({ meses_deuda: nuevoMeses, deuda_mmv: nuevaDeudaMmv })
            .in('id', chunkIds);
          if (error) throw error;
        });
      }
    }

    for (let i = 0; i < tareasBatch.length; i += 20) {
      await Promise.all(tareasBatch.slice(i, i + 20).map(fn => fn()));
    }

    for (const item of inmueblesConCustomNotas) {
      await supabase
        .from('inmuebles')
        .update({
          meses_deuda: item.nuevoMeses,
          ...(item.nuevaDeudaMmv !== undefined ? { deuda_mmv: item.nuevaDeudaMmv } : {}),
          notas: item.nuevasNotas
        })
        .eq('id', item.id);
    }

    // 4. Actualizar Condominios y Unidades de Condominio respetando multas abonadas poco a poco:
    // Regla estricta:
    // - Si YA pagaron Septiembre 2026 (aseo_pendiente_desde IS NULL o >= '2026-10-01'):
    //   NO se les agrega ninguna multa (su multa_meses actual, si van pagando multas viejas poco a poco, queda intacta).
    //   Solo pasan a deber el aseo de Octubre 2026 ('2026-10-01') sin multa.
    // - Si AÚN deben Septiembre 2026 (aseo_pendiente_desde <= '2026-09-01'):
    //   ÚNICAMENTE se les suma +1 a `multa_meses` (correspondiente a la multa de Septiembre 2026),
    //   sin recalcular ni agregar multas de meses anteriores que ya están listas o abonadas parcialmente.

    // 4a. Condominios
    const { data: allCondos } = await supabase
      .from('condominios')
      .select('id, aseo_pendiente_desde, multa_meses, multa_exonerada_hasta, estado')
      .neq('estado', 'Eliminado');

    let condosSolventesCount = 0;
    let condosMultaSepCount = 0;
    const condosSolventesIds: string[] = [];
    const condosPorMulta = new Map<number, string[]>();

    for (const c of allCondos || []) {
      const desde = c.aseo_pendiente_desde ? String(c.aseo_pendiente_desde).slice(0, 10) : null;
      if (!desde) {
        condosSolventesIds.push(c.id);
        condosSolventesCount++;
      } else if (desde <= periodoMoraFecha) {
        const exonHasta = c.multa_exonerada_hasta ? String(c.multa_exonerada_hasta).slice(0, 7) : '';
        if (!exonHasta || exonHasta < periodoMora) {
          const mAct = Math.max(0, parseInt(String(c.multa_meses || 0), 10) || 0);
          const arr = condosPorMulta.get(mAct) || [];
          arr.push(c.id);
          condosPorMulta.set(mAct, arr);
          condosMultaSepCount++;
        }
      }
    }

    if (condosSolventesIds.length > 0) {
      for (let i = 0; i < condosSolventesIds.length; i += 500) {
        await supabase
          .from('condominios')
          .update({ aseo_pendiente_desde: periodoNuevoFecha })
          .in('id', condosSolventesIds.slice(i, i + 500));
      }
    }

    for (const [mAct, ids] of condosPorMulta.entries()) {
      for (let i = 0; i < ids.length; i += 500) {
        await supabase
          .from('condominios')
          .update({ multa_meses: mAct + 1 })
          .in('id', ids.slice(i, i + 500));
      }
    }

    // 4b. Unidades de Condominio
    const unidadesRaw: any[] = [];
    let lastUId: any = null;
    while (true) {
      let qU = supabase
        .from('condominio_unidades')
        .select('id, aseo_pendiente_desde, multa_meses, multa_exonerada_hasta, estado')
        .neq('estado', 'Eliminada')
        .order('id', { ascending: true })
        .limit(1000);
      if (lastUId !== null) qU = qU.gt('id', lastUId);
      const { data: bU, error: errU } = await qU;
      if (errU) throw errU;
      if (!bU || bU.length === 0) break;
      unidadesRaw.push(...bU);
      lastUId = bU[bU.length - 1].id;
      if (bU.length < 1000) break;
    }

    const unidadesSolventesIds: string[] = [];
    const unidadesPorMulta = new Map<number, string[]>();
    let unidadesMultaSepCount = 0;

    for (const u of unidadesRaw) {
      const desde = u.aseo_pendiente_desde ? String(u.aseo_pendiente_desde).slice(0, 10) : null;
      if (!desde) {
        unidadesSolventesIds.push(u.id);
      } else if (desde <= periodoMoraFecha) {
        const exonHasta = u.multa_exonerada_hasta ? String(u.multa_exonerada_hasta).slice(0, 7) : '';
        if (!exonHasta || exonHasta < periodoMora) {
          const mAct = Math.max(0, parseInt(String(u.multa_meses || 0), 10) || 0);
          const arr = unidadesPorMulta.get(mAct) || [];
          arr.push(u.id);
          unidadesPorMulta.set(mAct, arr);
          unidadesMultaSepCount++;
        }
      }
    }

    for (let i = 0; i < unidadesSolventesIds.length; i += 500) {
      await supabase
        .from('condominio_unidades')
        .update({ aseo_pendiente_desde: periodoNuevoFecha })
        .in('id', unidadesSolventesIds.slice(i, i + 500));
    }

    const tareasUnidadesMulta: (() => Promise<void>)[] = [];
    for (const [mAct, ids] of unidadesPorMulta.entries()) {
      const nuevoM = mAct + 1;
      for (let i = 0; i < ids.length; i += 500) {
        const chunkIds = ids.slice(i, i + 500);
        tareasUnidadesMulta.push(async () => {
          const { error } = await supabase
            .from('condominio_unidades')
            .update({ multa_meses: nuevoM })
            .in('id', chunkIds);
          if (error) throw error;
        });
      }
    }

    for (let i = 0; i < tareasUnidadesMulta.length; i += 10) {
      await Promise.all(tareasUnidadesMulta.slice(i, i + 10).map(fn => fn()));
    }

    // 5. Marcar el corte del mes como APLICADO
    await supabase.from('sistema_config').upsert({
      id: CONFIG_KEY,
      valor: 'APLICADO'
    });

    // 6. Registrar en Auditoría
    try {
      await supabase.from('auditoria').insert({
        usuario: 'Sistema (Corte Mensual)',
        accion: `Activación Mes ${periodoNuevo} y Multa Única ${periodoMora}`,
        categoria: 'FACTURACION',
        modulo: '/api/cron/billing',
        detalles: {
          criticidad: 'ALTA',
          _categoria: 'FACTURACION',
          _modulo: '/api/cron/billing',
          periodo_agregado: periodoNuevo,
          multa_agregada: `Solo ${periodoMora} (respetando multas previas y pagos parciales)`,
          inmuebles_actualizados: inmueblesFacturables.length,
          condominios_solventes_activados: condosSolventesCount,
          condominios_multa_agregada: condosMultaSepCount,
          unidades_solventes_activadas: unidadesSolventesIds.length,
          unidades_multa_agregada: unidadesMultaSepCount,
          fecha_caracas: `${caracas.dateStr} ${caracas.timeStr}`,
          _ts: new Date().toISOString()
        }
      });
    } catch {}

    return NextResponse.json({
      success: true,
      periodo: periodoNuevo,
      caracasDate: caracas.dateStr,
      caracasTime: caracas.timeStr,
      inmueblesActualizados: inmueblesFacturables.length,
      condominiosActivados: condosSolventesCount,
      condominiosMulta: condosMultaSepCount,
      unidadesActivadas: unidadesSolventesIds.length,
      unidadesMulta: unidadesMultaSepCount,
      message: `Corte de ${periodoNuevo} y multa exclusiva de ${periodoMora} aplicados exitosamente.`
    });
  } catch (error: any) {
    console.error(`Error en Corte Mensual ${periodoNuevo}:`, error);
    try {
      await supabase.from('sistema_config').upsert([
        { id: CONFIG_KEY, valor: 'ERROR' },
        { id: 'ultima_facturacion_mensual', valor: 'ERROR' },
      ], { onConflict: 'id' });
    } catch {}
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}
