import { NextResponse } from 'next/server';
import crypto from 'node:crypto';
import { supabaseAdmin as supabase } from '@/lib/supabaseAdmin';
import { extraerCodigoInmueble, parseDetalles } from '@/lib/documentoPago';

export const dynamic = 'force-dynamic';

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const normId = (s: any) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export async function POST(req: Request) {
  try {
    const { pagoId, usuario } = await req.json().catch(() => ({}));
    if (!pagoId) {
      return NextResponse.json({ error: 'ID de pago requerido.' }, { status: 400 });
    }

    const { data: pago, error: pErr } = await supabase
      .from('pagos_reportados')
      .select('*')
      .eq('id', pagoId)
      .maybeSingle();

    if (pErr || !pago) {
      return NextResponse.json({ error: 'Pago no encontrado.' }, { status: 404 });
    }
    if (pago.estado !== 'Aprobado') {
      return NextResponse.json({ error: 'Solo se pueden dividir pagos aprobados en conciliación.' }, { status: 400 });
    }

    const det = parseDetalles(pago.detalles);
    if (det?.factura_digital?.emitida || det?.factura_digital?.numero_control || det?.factura_digital?.numero_documento) {
      return NextResponse.json({ error: 'Este pago ya tiene una factura fiscal emitida.' }, { status: 400 });
    }
    if (det?.es_subfactura_dividida || det?.es_pago_conciliacion_dividido) {
      return NextResponse.json({ error: 'Este pago ya fue dividido previamente.' }, { status: 400 });
    }

    const recibos: string[] = Array.isArray(det?.recibos) ? det.recibos.filter(Boolean) : [];
    if (recibos.length <= 1) {
      return NextResponse.json({ error: 'El pago no contiene múltiples recibos para dividir.' }, { status: 400 });
    }

    const rawId = String(pago.identidad || '').trim().toUpperCase();
    const idNaked = rawId.replace(/^[VJGEP]-?/i, '');
    const idVariants = Array.from(new Set([rawId, idNaked, `V-${idNaked}`, `J-${idNaked}`, `E-${idNaked}`, `G-${idNaked}`].filter(Boolean)));
    const codsRec = Array.from(new Set(recibos.map((r) => extraerCodigoInmueble(r)).filter(Boolean) as string[]));

    const [{ data: inmsById }, { data: inmsByCod }] = await Promise.all([
      supabase.from('inmuebles').select('*').in('identidad', idVariants),
      codsRec.length > 0 ? supabase.from('inmuebles').select('*').in('inmueble', codsRec) : Promise.resolve({ data: [] as any[] }),
    ]);

    const inmMap = new Map<string, any>();
    for (const i of [...(inmsById || []), ...(inmsByCod || [])]) {
      if (i?.inmueble) inmMap.set(String(i.inmueble).trim().toUpperCase(), i);
    }

    interface GrupoCodigo {
      codPrincipal: string;
      codes: Set<string>;
      refs: string[];
      rawMontos: number;
      mmvSum: number;
    }
    const gruposMap = new Map<string, GrupoCodigo>();
    for (const ref of recibos) {
      const cod = extraerCodigoInmueble(ref);
      if (!cod) continue;
      const inmObj = inmMap.get(cod);
      const codPrincipal = inmObj?.padre_id ? String(inmObj.padre_id).trim().toUpperCase() : cod;
      if (!gruposMap.has(codPrincipal)) {
        gruposMap.set(codPrincipal, {
          codPrincipal,
          codes: new Set([cod, codPrincipal]),
          refs: [],
          rawMontos: 0,
          mmvSum: 0,
        });
      }
      const g = gruposMap.get(codPrincipal)!;
      g.codes.add(cod);
      g.refs.push(ref);
      const mVal = det?.montos && typeof det.montos === 'object' ? parseFloat(String(det.montos[ref] || 0)) || 0 : 0;
      g.rawMontos = r2(g.rawMontos + mVal);
      g.mmvSum += Number(inmObj?.mmv_mes || 0) || 0;
    }

    const grupos = Array.from(gruposMap.values());
    if (grupos.length <= 1) {
      return NextResponse.json(
        { error: 'Todos los recibos pertenecen al mismo código principal; no corresponde dividir en múltiples facturas.' },
        { status: 400 }
      );
    }

    // Buscar transferencias hermanas integradas en el mismo pago
    const hermanosIds = new Set<string>();
    if (Array.isArray(det?.pagos_integrados_ids)) {
      det.pagos_integrados_ids.forEach((id: any) => id && hermanosIds.add(String(id)));
    }
    const { data: candHermanos } = await supabase
      .from('pagos_reportados')
      .select('id, identidad, monto, referencia, tipo, banco, estado, grupo_pago, created_at, detalles')
      .in('identidad', idVariants)
      .eq('estado', 'Aprobado')
      .neq('id', pagoId);

    const hermanosRows: any[] = [];
    for (const h of candHermanos || []) {
      const dh = parseDetalles(h.detalles);
      const vinculado =
        hermanosIds.has(String(h.id)) ||
        (pago.grupo_pago && h.grupo_pago === pago.grupo_pago) ||
        dh?.completado_con_pago_id === pagoId ||
        dh?.pago_principal_id === pagoId ||
        dh?.pago_integrador_id === pagoId;
      if (vinculado && normId(h.identidad) === normId(pago.identidad)) {
        hermanosRows.push(h);
      }
    }

    const esSfItem = (fp: any) =>
      /saldo\s*a\s*favor|saldo\s*favor|nota\s*de\s*credito|nc-saldo-favor/.test(
        `${fp?.descripcion || ''} ${fp?.metodo || ''} ${fp?.tipo || ''} ${fp?.referencia || ''}`
          .toLowerCase()
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
      );

    let pagosBancarios: any[] = [];
    if (Array.isArray(det?.formasPago) && det.formasPago.some((fp: any) => !esSfItem(fp))) {
      pagosBancarios = det.formasPago.filter((fp: any) => !esSfItem(fp) && (parseFloat(String(fp?.monto || 0)) || 0) > 0);
    } else if (Array.isArray(det?.pagos_agregados) && det.pagos_agregados.some((pa: any) => !esSfItem(pa))) {
      pagosBancarios = det.pagos_agregados.filter((pa: any) => !esSfItem(pa) && (parseFloat(String(pa?.monto || 0)) || 0) > 0);
    }
    if (pagosBancarios.length === 0) {
      const allSrc = [pago, ...hermanosRows];
      pagosBancarios = allSrc
        .filter((p) => p.tipo !== 'Retencion de IVA' && (parseFloat(String(p.monto || 0)) || 0) > 0)
        .map((p) => {
          const dp = parseDetalles(p.detalles);
          return {
            banco: p.banco || '',
            fecha: String(dp?.fecha_banco || dp?.fecha_transaccion || p.created_at || '').slice(0, 10),
            forma: /d[eé]bito|punto/i.test(String(p.tipo || '')) ? '05' : '03',
            monto: r2(parseFloat(String(p.monto || 0)) || 0),
            referencia: String(p.referencia || '').replace(/\s*\(\+.*$/, '').trim(),
            descripcion: String(p.tipo || 'TRANSFERENCIA').toUpperCase(),
            bancoDestino: dp?.banco_destino || undefined,
          };
        });
    }

    const totalBancarioGlobal = r2(pagosBancarios.reduce((s, fp) => s + (parseFloat(String(fp.monto || 0)) || 0), 0));
    const totalRetGlobal = r2(parseFloat(String(det?.monto_retencion_iva || det?.retencion_iva || 0)) || 0);
    const totalSfGlobal = r2(parseFloat(String(det?.saldo_usado ?? det?.descuentoSaldoFavor ?? det?.descuento_saldo_favor ?? det?.saldo_favor_usado ?? 0)) || 0);
    const totalBrutoGlobal = r2(
      parseFloat(String(det?.monto_factura || det?.total_seleccionado || 0)) ||
      r2(totalBancarioGlobal + totalRetGlobal + totalSfGlobal)
    );

    const sumRawMontos = r2(grupos.reduce((s, g) => s + g.rawMontos, 0));
    const sumMmv = grupos.reduce((s, g) => s + g.mmvSum, 0);

    // 1. Bruto por grupo
    const brutos: number[] = [];
    let acumBruto = 0;
    grupos.forEach((g, idx) => {
      if (idx === grupos.length - 1) {
        brutos.push(r2(totalBrutoGlobal - acumBruto));
      } else if (sumRawMontos > 0 && Math.abs(sumRawMontos - totalBrutoGlobal) <= 1.0) {
        brutos.push(g.rawMontos);
        acumBruto = r2(acumBruto + g.rawMontos);
      } else {
        const w = sumRawMontos > 0 ? g.rawMontos / sumRawMontos : (sumMmv > 0 ? g.mmvSum / sumMmv : 1 / grupos.length);
        const val = r2(totalBrutoGlobal * w);
        brutos.push(val);
        acumBruto = r2(acumBruto + val);
      }
    });

    // 2. Retención por grupo
    const rets: number[] = [];
    if (totalRetGlobal > 0) {
      let acumRet = 0;
      grupos.forEach((_, idx) => {
        if (idx === grupos.length - 1) {
          rets.push(r2(totalRetGlobal - acumRet));
        } else {
          const val = r2(totalRetGlobal * (totalBrutoGlobal > 0 ? brutos[idx] / totalBrutoGlobal : 1 / grupos.length));
          rets.push(val);
          acumRet = r2(acumRet + val);
        }
      });
    } else {
      grupos.forEach(() => rets.push(0));
    }

    // 3. Saldo a favor / NC por grupo
    const sfs: number[] = [];
    const ncPorInm = det?.notas_credito_por_inmueble && typeof det.notas_credito_por_inmueble === 'object'
      ? det.notas_credito_por_inmueble
      : null;
    const sumNcMap = ncPorInm
      ? r2(grupos.reduce((s, g) => s + (parseFloat(String(ncPorInm[g.codPrincipal] || 0)) || 0), 0))
      : 0;
    if (totalSfGlobal > 0 && ncPorInm && Math.abs(sumNcMap - totalSfGlobal) <= 0.05) {
      let acumSf = 0;
      grupos.forEach((g, idx) => {
        if (idx === grupos.length - 1) {
          sfs.push(r2(totalSfGlobal - acumSf));
        } else {
          const val = r2(parseFloat(String(ncPorInm[g.codPrincipal] || 0)) || 0);
          sfs.push(val);
          acumSf = r2(acumSf + val);
        }
      });
    } else if (totalSfGlobal > 0) {
      let acumSf = 0;
      grupos.forEach((_, idx) => {
        if (idx === grupos.length - 1) {
          sfs.push(r2(totalSfGlobal - acumSf));
        } else {
          const val = r2(totalSfGlobal * (totalBrutoGlobal > 0 ? brutos[idx] / totalBrutoGlobal : 1 / grupos.length));
          sfs.push(val);
          acumSf = r2(acumSf + val);
        }
      });
    } else {
      grupos.forEach(() => sfs.push(0));
    }

    // 4. Neto bancario por grupo + desglose de formasPago
    const netos = grupos.map((_, idx) => r2(Math.max(0, brutos[idx] - rets[idx] - sfs[idx])));
    const sumNetos = r2(netos.reduce((s, v) => s + v, 0));

    const formasPorGrupo: any[][] = grupos.map(() => []);
    if (pagosBancarios.length > 0 && sumNetos > 0) {
      const colAccum = pagosBancarios.map(() => 0);
      for (let gi = 0; gi < grupos.length; gi++) {
        const isLastG = gi === grupos.length - 1;
        let rowAccum = 0;
        for (let fi = 0; fi < pagosBancarios.length; fi++) {
          const fp = pagosBancarios[fi];
          const fpMonto = r2(parseFloat(String(fp.monto || 0)) || 0);
          let val: number;
          if (isLastG) {
            val = r2(fpMonto - colAccum[fi]);
          } else if (fi === pagosBancarios.length - 1) {
            val = r2(netos[gi] - rowAccum);
          } else {
            val = r2(fpMonto * (netos[gi] / sumNetos));
          }
          colAccum[fi] = r2(colAccum[fi] + val);
          rowAccum = r2(rowAccum + val);
          if (val > 0) {
            formasPorGrupo[gi].push({ ...fp, monto: val });
          }
        }
        if (sfs[gi] > 0) {
          formasPorGrupo[gi].push({
            fecha: String(det?.fecha_transaccion || pago.created_at || '').slice(0, 10),
            forma: '99',
            monto: sfs[gi],
            referencia: 'NC-SALDO-FAVOR',
            descripcion: 'COMPENSACIÓN (NOTA DE CRÉDITO / SALDO A FAVOR)',
          });
        }
      }
    }

    const refBase = String(pago.referencia || det?.referencia || '').replace(/\s*\(\+.*$/, '').trim() || pagoId.slice(0, 8);
    const refsNotaList = pagosBancarios.map((fp) => String(fp.referencia || '').trim()).filter(Boolean);
    const refNota = refsNotaList.length > 1
      ? `${refsNotaList[0]} (+ ${refsNotaList.slice(1).join(', ')})`
      : (refsNotaList[0] || refBase);

    const subIds = grupos.map(() => crypto.randomUUID());
    const rowsInsert = grupos.map((g, idx) => {
      const inmPrincipal = inmMap.get(g.codPrincipal);
      const montosGrupo: Record<string, number> = {};
      g.refs.forEach((r) => {
        if (det?.montos && det.montos[r] !== undefined) montosGrupo[r] = Number(det.montos[r]);
      });
      const deudaPreviaGrupo = Array.isArray(det?.deuda_previa)
        ? det.deuda_previa.filter((dp: any) => g.codes.has(String(dp?.inmueble || '').trim().toUpperCase()))
        : undefined;
      const baseImponible = r2(brutos[idx] / 1.16);
      const ivaMonto = r2(brutos[idx] - baseImponible);

      const {
        recibo_caja: _omitRc,
        pagos_integrados_ids: _omitPi,
        pagos_agregados: _omitPa,
        factura_digital: _omitFd,
        notas_credito_por_inmueble: _omitNcMap,
        ...detLimpio
      } = det || {};

      return {
        id: subIds[idx],
        identidad: pago.identidad,
        monto: netos[idx],
        banco: pago.banco,
        referencia: `${refBase}-F${idx + 1}`,
        tipo: pago.tipo,
        estado: 'Aprobado',
        created_at: pago.created_at,
        modulo: pago.modulo || 'contribuyentes',
        grupo_pago: null,
        detalles: {
          ...detLimpio,
          codigo_inmueble: g.codPrincipal,
          cod_inmueble: g.codPrincipal,
          inmueble: g.codPrincipal,
          direccion: inmPrincipal?.direccion || detLimpio.direccion,
          recibos: g.refs,
          montos: Object.keys(montosGrupo).length > 0 ? montosGrupo : undefined,
          ...(deudaPreviaGrupo && deudaPreviaGrupo.length > 0 ? { deuda_previa: deudaPreviaGrupo } : {}),
          base_imponible: baseImponible,
          iva_monto: ivaMonto,
          monto_factura: brutos[idx],
          total_seleccionado: brutos[idx],
          deuda_total_sistema: brutos[idx],
          monto_neto_factura: netos[idx],
          montoTotal: netos[idx],
          monto_conciliado: netos[idx].toFixed(2),
          monto_retencion_iva: rets[idx],
          retencion_iva: rets[idx],
          saldo_usado: sfs[idx],
          saldo_favor: 0,
          monto_sobrante: 0,
          saldo_a_favor_nuevo: 0,
          formasPago: formasPorGrupo[idx],
          referencia: refBase,
          referencia_origen: refBase,
          referencia_factura_nota: refNota,
          es_subfactura_dividida: true,
          pago_conciliacion_padre_id: pago.id,
          dividido_por: usuario || 'Administrador',
          factura_digital: {
            emitida: false,
            pendiente: true,
            preparada_at: new Date().toISOString(),
          },
        },
      };
    });

    const { error: insErr } = await supabase.from('pagos_reportados').insert(rowsInsert);
    if (insErr) throw insErr;

    for (const parent of [pago, ...hermanosRows]) {
      const pDet = parseDetalles(parent.detalles);
      pDet.es_pago_conciliacion_dividido = true;
      pDet.factura_digital = null;
      pDet.subfacturas_divididas_ids = subIds;
      await supabase.from('pagos_reportados').update({ detalles: pDet }).eq('id', parent.id);
    }

    return NextResponse.json({
      success: true,
      subfacturas: rowsInsert.map((r) => ({ id: r.id, referencia: r.referencia, codigo: r.detalles.codigo_inmueble, monto: r.detalles.monto_factura })),
    });
  } catch (err: any) {
    console.error('Error en dividir-por-codigo:', err);
    return NextResponse.json({ error: err?.message || 'Error interno dividiendo factura.' }, { status: 500 });
  }
}
