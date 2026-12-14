import { NextResponse } from 'next/server';
import { supabaseAdmin as supabase } from '@/lib/supabaseAdmin';

import { getIdentidadVariantsExact } from '@/lib/formatters';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function extraerMontoManualNotas(notas: any): number | null {
  const m = String(notas || '').match(/\[MONTO_MANUAL:([0-9]+(?:\.[0-9]+)?)\]/i);
  if (!m) return null;
  const v = parseFloat(m[1]);
  return isNaN(v) ? null : v;
}

function upsertTagNota(notas: string, tagPrefix: string, val: string | null): string {
  const s = String(notas || '').trim();
  const re = new RegExp(`\\[${tagPrefix}(?::[^\\]]*)?\\]`, 'gi');
  const cleaned = s.replace(re, '').replace(/\s{2,}/g, ' ').trim();
  if (val === null) return cleaned;
  return `${cleaned} [${tagPrefix}:${val}]`.trim();
}

// Variantes EXACTAS de la cédula/RIF (no mezcla V/J/E/G con el mismo número)
function getIdentidadVariants(rawId: string): string[] {
  const clean = rawId.trim().toUpperCase();
  const v = new Set(getIdentidadVariantsExact(clean));
  v.add(clean); v.add(clean.replace(/-/g, ''));
  return Array.from(v);
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const identidad = searchParams.get('identidad');
    const referencia = searchParams.get('referencia');
    const search = searchParams.get('q') || searchParams.get('search');
    const estado = searchParams.get('estado');

    let query = supabase
      .from('servicios_especiales')
      .select('*');

    if (search) {
      const raw = search.replace(/[,()]/g, ' ').trim().toUpperCase();
      const digits = raw.replace(/\D/g, '');
      const orFilters: string[] = [];
      if (raw) {
        orFilters.push(`referencia.ilike.%${raw}%`);
        orFilters.push(`identidad.ilike.%${raw}%`);
      }
      if (digits.length >= 3) {
        orFilters.push(`referencia.ilike.%${digits}%`);
        orFilters.push(`identidad.ilike.%${digits}%`);
      }
      if (raw.length >= 3 && !/^\d+$/.test(raw)) {
        orFilters.push(`contribuyente.ilike.%${raw}%`);
      }
      if (orFilters.length > 0) query = query.or(orFilters.join(','));
    } else if (referencia) {
      const rawRef = referencia.replace(/[,()]/g, ' ').trim().toUpperCase();
      const digits = rawRef.replace(/\D/g, '');
      const orFilters: string[] = [];
      if (rawRef) orFilters.push(`referencia.ilike.%${rawRef}%`);
      if (digits.length >= 3) orFilters.push(`referencia.ilike.%${digits}%`);
      if (orFilters.length > 0) query = query.or(orFilters.join(','));
    } else if (identidad) {
      const variants = getIdentidadVariants(identidad);
      const digits = identidad.replace(/\D/g, '');
      const orFilters = variants.map(v => `identidad.eq.${v}`);
      if (digits.length >= 6) orFilters.push(`identidad.ilike.%${digits}%`);
      if (orFilters.length > 0) query = query.or(orFilters.join(','));
    }

    if (estado) {
      query = query.eq('estado', estado);
    }

    const { data, error } = await query.order('created_at', { ascending: false }).limit(2000);

    if (error) {
      console.error('Error fetching servicios:', error);
      return NextResponse.json([]);
    }

    // Cruzar con pagos_reportados aprobados/activos para enriquecer fecha_pago, fechas_transaccion, fecha_emision_factura y monto_pagado real del recibo
    const refs = Array.from(new Set((data || []).map((s: any) => String(s.referencia || '').trim().toUpperCase()).filter(Boolean)));
    const idents = Array.from(new Set((data || []).map((s: any) => String(s.identidad || '').trim()).filter(Boolean)));
    const fechaPagoPorRef = new Map<string, string>();
    const fechaEmisionPorRef = new Map<string, string>();
    const fechasTransListPorRef = new Map<string, string[]>();
    const montoPagadoPorRef = new Map<string, number>();
    const montoFacturaPorRef = new Map<string, number>();
    if (refs.length > 0 && idents.length > 0) {
      try {
        const pagosData: any[] = [];
        for (let i = 0; i < idents.length; i += 200) {
          const chunk = idents.slice(i, i + 200);
          const { data: pChunk } = await supabase
            .from('pagos_reportados')
            .select('id, identidad, referencia, monto, estado, created_at, detalles')
            .in('identidad', chunk)
            .not('estado', 'in', '(Rechazado,Reversado,Condonado,Anulado)')
            .order('created_at', { ascending: false });
          if (pChunk) pagosData.push(...pChunk);
        }
        const toVE = (d: any): string => {
          if (!d) return '';
          const str = String(d).trim();
          if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
          const mDmy = str.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
          if (mDmy) return `${mDmy[3]}-${mDmy[2]}-${mDmy[1]}`;
          const x = new Date(str);
          return isNaN(x.getTime()) ? '' : new Date(x.getTime() - 4 * 3600 * 1000).toISOString().slice(0, 10);
        };
        (pagosData || []).forEach((p: any) => {
          let det: any = {};
          try { det = typeof p.detalles === 'string' ? JSON.parse(p.detalles) : (p.detalles || {}); } catch { }
          const servs = [
            ...(Array.isArray(det.servicios) ? det.servicios : []),
            ...(Array.isArray(det.tala_poda) ? det.tala_poda : []),
            ...(Array.isArray(det.recibos) ? det.recibos : []),
          ];
          const uniqueRefs = Array.from(new Set(servs.map((it: any) => String(typeof it === 'string' ? it : (it?.referencia || it?.id || '')).trim().toUpperCase()).filter(Boolean)));
          if (uniqueRefs.length === 0) return;

          const refClean = String(p.referencia || det?.referencia || '').trim().replace(/^RECH-/, '').split('-')[0];
          const createdYmd = p.created_at ? toVE(p.created_at) : '';
          const fTx = det?.fecha_transaccion ? toVE(det.fecha_transaccion) : '';
          const fBanco = det?.fecha_banco ? toVE(det.fecha_banco) : '';

          const listaPa = Array.isArray(det?.pagos_agregados)
            ? det.pagos_agregados.filter((pa: any) => (pa?.fechaTransaccion || pa?.fecha) && pa?.metodo !== 'Saldo a Favor')
            : [];
          const matchPa = refClean
            ? listaPa.find((pa: any) => String(pa?.referencia || '').trim() === refClean)
            : undefined;
          const fPaMatch = (matchPa?.fechaTransaccion || matchPa?.fecha)
            ? toVE(matchPa.fechaTransaccion || matchPa.fecha)
            : '';

          const listaFp = Array.isArray(det?.formasPago)
            ? det.formasPago.filter((fp: any) => fp?.fecha && fp?.descripcion !== 'Saldo a Favor')
            : [];
          const matchFp = refClean
            ? listaFp.find((fp: any) => String(fp?.referencia || '').trim() === refClean)
            : undefined;
          const fFpMatch = matchFp?.fecha ? toVE(matchFp.fecha) : '';

          const tipoPagoNorm = String(p.tipo || det?.tipo || '').trim();
          const esPosPago = /^(d[eé]bito|cr[eé]dito|tmd|tvd)\b|punto|tarjeta/i.test(tipoPagoNorm);
          const fOverride = toVE(det?.fecha_pago_override || det?.fecha_cuadre_override);

          let fTrans = '';
          if (esPosPago) {
            fTrans = fOverride || fTx || createdYmd || fPaMatch || fFpMatch || fBanco || toVE(det.fecha_ingreso_caja || p.created_at);
          } else if (fPaMatch && (!fTx || (fTx === createdYmd && fPaMatch !== createdYmd))) fTrans = fPaMatch;
          else if (fFpMatch && (!fTx || (fTx === createdYmd && fFpMatch !== createdYmd))) fTrans = fFpMatch;
          else if (fBanco && fTx === createdYmd && fBanco !== createdYmd) fTrans = fBanco;
          else fTrans = fTx || fPaMatch || fFpMatch || fBanco || toVE(det.fecha_ingreso_caja || p.created_at);

          const rc0 = Array.isArray(det?.recibo_caja) ? det.recibo_caja[0] : det?.recibo_caja;
          const fd = det?.factura_digital || {};
          const createdNonPlaceholder = (p.created_at && !String(p.created_at).includes('T16:00:00'))
            ? toVE(p.created_at)
            : '';
          const fEmisionFact =
            toVE(det?.fecha_emision_override) ||
            ((fd?.emitida || fd?.numero_documento || fd?.numero_control)
              ? (toVE(fd?.fecha_emision) || toVE(fd?.raw_response?.resultado?.fechaEmision))
              : '') ||
            toVE(rc0?.fechaEmision) ||
            toVE(det?.fecha_conciliado) ||
            createdNonPlaceholder ||
            toVE(det?.recibo_digital?.fecha) ||
            '';

          const txDatesSet = new Set<string>();
          if (fTrans) txDatesSet.add(fTrans);
          if (Array.isArray(det.formasPago) && det.formasPago.length > 1) {
            det.formasPago.forEach((fp: any) => {
              const fpD = toVE(fp?.fecha || fp?.fecha_transaccion);
              if (fpD) txDatesSet.add(fpD);
            });
          }

          const mPag = Number(p.monto ?? det.monto_conciliado ?? det.monto_factura ?? det.total_seleccionado ?? 0) || 0;
          const mFact = Number(det.factura_digital?.monto_total ?? det.monto_neto_factura ?? det.monto_factura ?? 0) || 0;

          uniqueRefs.forEach((rCode: string) => {
            if (fEmisionFact && !fechaEmisionPorRef.has(rCode)) {
              fechaEmisionPorRef.set(rCode, fEmisionFact);
            }
            const prevDates = fechasTransListPorRef.get(rCode) || [];
            txDatesSet.forEach(d => { if (!prevDates.includes(d)) prevDates.push(d); });
            prevDates.sort();
            if (prevDates.length > 0) {
              fechasTransListPorRef.set(rCode, prevDates);
              fechaPagoPorRef.set(rCode, prevDates[prevDates.length - 1]);
            }
            if (uniqueRefs.length === 1) {
              if (mFact > 0) montoFacturaPorRef.set(rCode, mFact);
              if (mPag > 0 && !det.es_abono_integrado) {
                montoPagadoPorRef.set(rCode, Math.round(((montoPagadoPorRef.get(rCode) || 0) + mPag) * 100) / 100);
              }
            }
          });
        });
      } catch (e) {
        console.warn('Error cruzando pagos en GET /api/admin/servicios-especiales:', e);
      }
    }

    const enriched = (data || []).map((s: any) => {
      const refU = String(s.referencia || '').trim().toUpperCase();
      const manualM = extraerMontoManualNotas(s.notas);
      const tasaNota = String(s.notas || '').match(/\[TASA_EURO:([0-9.]+)\]/i)?.[1];
      const nivelNota = String(s.notas || '').match(/\[NIVEL:([^\]]+)\]/i)?.[1];
      return {
        ...s,
        monto: manualM !== null ? manualM : s.monto,
        monto_bs: manualM !== null ? manualM : s.monto_bs,
        monto_manual: manualM !== null || String(s.notas || '').includes('[MONTO_MANUAL'),
        tasa_euro: s.tasa_euro ?? (tasaNota ? parseFloat(tasaNota) : null),
        nivel: s.nivel || nivelNota || null,
        fecha_pago: fechaPagoPorRef.get(refU) || null,
        fecha_emision_factura: fechaEmisionPorRef.get(refU) || null,
        fechas_transaccion: fechasTransListPorRef.get(refU) || [],
        monto_pagado: montoFacturaPorRef.get(refU) || montoPagadoPorRef.get(refU) || null,
        contacto: s.contacto || String(s.notas || '').match(/\[CONTACTO:([^\]]*)\]/)?.[1] || '',
        origen: s.origen || (s.notas?.includes('[ORIGEN:contribuyente]') ? 'contribuyente' : 'funcionario')
      };
    });

    return NextResponse.json(enriched);
  } catch {
    return NextResponse.json([]);
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { tipo, identidad, contribuyente, descripcion, monto, fecha, notas, estado, referencia, origen, contacto } = body;

    if (!identidad || !descripcion || monto === undefined || monto === null || isNaN(Number(monto))) {
      return NextResponse.json({ error: 'Datos incompletos o monto inválido' }, { status: 400 });
    }

    const origenStr = origen || 'funcionario';
    const originTag = `[ORIGEN:${origenStr}]`;
    const cleanContacto = (contacto || '').trim();
    const contactoTag = cleanContacto ? `[CONTACTO:${cleanContacto}]` : '';

    let finalNotas = notas ? String(notas) : '';
    if (!finalNotas.includes('[ORIGEN:')) finalNotas = `${originTag} ${finalNotas}`.trim();
    if (contactoTag && !finalNotas.includes('[CONTACTO:')) finalNotas = `${finalNotas} ${contactoTag}`.trim();

    const targetMonto = Math.round(parseFloat(monto) * 100) / 100;
    const baseRow: any = {
      tipo,
      identidad,
      contribuyente,
      descripcion,
      monto: targetMonto,
      fecha: fecha || new Date().toISOString().split('T')[0],
      estado: estado || 'Pendiente',
      referencia: referencia || `SRV-${Date.now()}`
    };
    // Campos de la planilla (Servicio Especial / Extraordinario / Inspección). Solo se envían si vienen.
    const EXTRA = ['categoria', 'inmueble', 'tarifa_id', 'vehiculo', 'nivel', 'valor_ucd', 'nve', 'factor', 'tasa_euro',
      'nombre_evento', 'fecha_evento', 'hora_evento', 'direccion_evento', 'aforo', 'telefono', 'correo', 'creado_por'];
    for (const k of EXTRA) if (body[k] !== undefined && body[k] !== null && body[k] !== '') baseRow[k] = body[k];

    const ucdCalcOrig = baseRow.valor_ucd != null ? Number(baseRow.valor_ucd) : 0;
    const tasaCalcOrig = baseRow.tasa_euro != null ? Number(baseRow.tasa_euro) : 0;
    const nveCalcOrig = Number(baseRow.nve || 1) || 1;
    const facCalcOrig = Number(baseRow.factor || 1) || 1;
    const esManual = Boolean(body.monto_manual) || (
      ucdCalcOrig > 0 && tasaCalcOrig > 0 && Math.abs(targetMonto - (ucdCalcOrig * nveCalcOrig * facCalcOrig * tasaCalcOrig)) > 0.05
    );
    if (esManual) {
      finalNotas = upsertTagNota(finalNotas, 'MONTO_MANUAL', targetMonto.toFixed(2));
      if (tasaCalcOrig > 0) {
        const denom = nveCalcOrig * facCalcOrig * tasaCalcOrig;
        baseRow.valor_ucd = Number((targetMonto / denom).toFixed(8));
      } else {
        baseRow.valor_ucd = null;
      }
      baseRow.monto_bs = targetMonto;
    }

    // Intentar primero con la columna origen por si existe en el esquema
    let result = await supabase
      .from('servicios_especiales')
      .insert([{ ...baseRow, notas: finalNotas, origen: origenStr }])
      .select()
      .maybeSingle();

    // Si falla porque no existe la columna origen en la tabla, insertar con notas conteniendo la etiqueta de origen
    if (result.error && (result.error.message?.includes('origen') || result.error.code === 'PGRST204')) {
      result = await supabase
        .from('servicios_especiales')
        .insert([{ ...baseRow, notas: finalNotas }])
        .select()
        .maybeSingle();
    }

    if (result.error) {
      console.error('Error inserting servicio:', result.error);
      return NextResponse.json({ error: result.error.message }, { status: 500 });
    }

    // Salvaguarda: si un trigger de BD recalculó/redondeó el monto manual, limpiamos las columnas de fórmula guardando sus metadatos en notas
    if (esManual && result.data && Math.abs(Number(result.data.monto || 0) - targetMonto) > 0.009) {
      let notasFix = finalNotas;
      if (body.nivel) notasFix = upsertTagNota(notasFix, 'NIVEL', String(body.nivel));
      if (tasaCalcOrig > 0) notasFix = upsertTagNota(notasFix, 'TASA_EURO', String(tasaCalcOrig));
      const { data: fixedData } = await supabase
        .from('servicios_especiales')
        .update({
          monto: targetMonto,
          monto_bs: targetMonto,
          valor_ucd: null,
          total_ucd: null,
          tasa_euro: null,
          tarifa_id: null,
          nivel: null,
          notas: notasFix,
        })
        .eq('id', result.data.id)
        .select()
        .maybeSingle();
      if (fixedData) result.data = fixedData;
    }

    const row = result.data ? {
      ...result.data,
      monto: esManual ? targetMonto : result.data.monto,
      monto_bs: esManual ? targetMonto : result.data.monto_bs,
      monto_manual: esManual,
      tasa_euro: result.data.tasa_euro ?? (tasaCalcOrig > 0 ? tasaCalcOrig : null),
      nivel: result.data.nivel ?? body.nivel ?? null,
      contacto: cleanContacto || String(result.data.notas || '').match(/\[CONTACTO:([^\]]*)\]/)?.[1] || '',
      origen: result.data.origen || origenStr
    } : null;

    return NextResponse.json(row);
  } catch (err) {
    console.error('Error:', err);
    return NextResponse.json({ error: 'Error en servidor' }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json({ error: 'ID requerido' }, { status: 400 });
    }

    const { error } = await supabase
      .from('servicios_especiales')
      .delete()
      .eq('id', id);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ success: true });
  } catch {
    return NextResponse.json({ error: 'Error en servidor' }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  try {
    const body = await request.json();
    const { id, monto, descripcion, fecha, notas, referencias, ids, estado, contacto, telefono, direccion_evento } = body;

    if (id) {
      const { data: cur } = await supabase.from('servicios_especiales').select('*').eq('id', id).maybeSingle();
      const upd: any = {};
      let curNotas = notas !== undefined ? String(notas) : String(cur?.notas || '');
      let targetMontoPatch: number | null = null;

      if (descripcion !== undefined) upd.descripcion = descripcion;
      if (fecha !== undefined) upd.fecha = fecha;
      if (estado !== undefined) upd.estado = estado;
      if (telefono !== undefined) upd.telefono = telefono;
      if (direccion_evento !== undefined) upd.direccion_evento = direccion_evento;

      if (contacto !== undefined) {
        const cleanContacto = (contacto || '').trim();
        curNotas = upsertTagNota(curNotas, 'CONTACTO', cleanContacto || null);
      }

      if (monto !== undefined) {
        targetMontoPatch = Math.round(Number(monto) * 100) / 100;
        upd.monto = targetMontoPatch;
        upd.monto_bs = targetMontoPatch;
        curNotas = upsertTagNota(curNotas, 'MONTO_MANUAL', targetMontoPatch.toFixed(2));
        const tasaCur = Number(cur?.tasa_euro || 0);
        const nveCur = Number(cur?.nve || 1) || 1;
        const facCur = Number(cur?.factor || 1) || 1;
        if (tasaCur > 0 && cur?.valor_ucd != null) {
          upd.valor_ucd = Number((targetMontoPatch / (nveCur * facCur * tasaCur)).toFixed(8));
        }
      }

      if (contacto !== undefined || notas !== undefined || monto !== undefined) {
        upd.notas = curNotas;
      }

      let { data, error } = await supabase
        .from('servicios_especiales')
        .update(upd)
        .eq('id', id)
        .select()
        .maybeSingle();
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });

      if (targetMontoPatch !== null && data && Math.abs(Number(data.monto || 0) - targetMontoPatch) > 0.009) {
        let notasFix = curNotas;
        if (cur?.nivel) notasFix = upsertTagNota(notasFix, 'NIVEL', String(cur.nivel));
        if (cur?.tasa_euro) notasFix = upsertTagNota(notasFix, 'TASA_EURO', String(cur.tasa_euro));
        const { data: fixedRow, error: fixErr } = await supabase
          .from('servicios_especiales')
          .update({
            monto: targetMontoPatch,
            monto_bs: targetMontoPatch,
            valor_ucd: null,
            total_ucd: null,
            tasa_euro: null,
            tarifa_id: null,
            nivel: null,
            notas: notasFix,
          })
          .eq('id', id)
          .select()
          .maybeSingle();
        if (!fixErr && fixedRow) data = fixedRow;
      }

      const tasaNotaRes = String(data?.notas || '').match(/\[TASA_EURO:([0-9.]+)\]/i)?.[1];
      const nivelNotaRes = String(data?.notas || '').match(/\[NIVEL:([^\]]+)\]/i)?.[1];
      const enrichedRow = data ? {
        ...data,
        monto: targetMontoPatch !== null ? targetMontoPatch : data.monto,
        monto_bs: targetMontoPatch !== null ? targetMontoPatch : data.monto_bs,
        monto_manual: targetMontoPatch !== null || String(data.notas || '').includes('[MONTO_MANUAL'),
        tasa_euro: data.tasa_euro ?? (tasaNotaRes ? parseFloat(tasaNotaRes) : null),
        nivel: data.nivel || nivelNotaRes || null,
        contacto: contacto !== undefined ? contacto : (String(data.notas || '').match(/\[CONTACTO:([^\]]*)\]/)?.[1] || '')
      } : null;
      return NextResponse.json({ success: true, data: enrichedRow });
    }

    let query = supabase.from('servicios_especiales').update({ estado: estado || 'Pagado' });

    if (referencias && Array.isArray(referencias) && referencias.length > 0) {
      query = query.in('referencia', referencias);
    } else if (ids && Array.isArray(ids) && ids.length > 0) {
      query = query.in('id', ids);
    } else {
      return NextResponse.json({ error: 'id, referencias o ids requeridos' }, { status: 400 });
    }

    const { data, error } = await query.select();
    if (error) {
      console.error('Error updating servicios_especiales:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ success: true, data });
  } catch (err: any) {
    console.error('Error en PATCH servicios_especiales:', err);
    return NextResponse.json({ error: 'Error en servidor' }, { status: 500 });
  }
}

