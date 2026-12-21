import { NextResponse } from 'next/server';
import { supabaseAdmin as supabase } from '@/lib/supabaseAdmin';
import { clasificarPago, extraerCodigoInmueble, parseDetalles, rangoDiaCaracas } from '@/lib/documentoPago';
import { sanitizarDireccionFiscal } from '@/lib/formatters';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Normalizador de identidades (sin guiones ni símbolos)
const normId = (s: any) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const query = (searchParams.get('q') || '').replace(/[,()]/g, ' ').trim().toLowerCase();
    const filter = searchParams.get('filter') || 'todos'; // 'todos' | 'pendientes' | 'emitidas'
    const documentoFiltro = searchParams.get('documento') || ''; // '' | 'factura' | 'recibo'
    const moduloFiltro = searchParams.get('modulo') || 'Todos'; // Todos | Contribuyentes | Condominios | Condominios residenciales | Condominios comerciales
    const fecha = (searchParams.get('fecha') || '').trim(); // YYYY-MM-DD (hora Venezuela)
    const fechaInicioParam = (searchParams.get('fechaInicio') || '').trim().slice(0, 10);
    const fechaFinParam = (searchParams.get('fechaFin') || '').trim().slice(0, 10);

    // Si hay un término de búsqueda (cédula, referencia, código de inmueble, etc.),
    // buscamos directamente en la base de datos sin restringir por fecha del día.
    // Si hay un término de búsqueda (cédula, referencia, código de inmueble, etc.),
    // buscamos directamente en la base de datos sin restringir por fecha del día.
    const queryInmIdents = new Set<string>();
    const queryRelatedInmuebleCodes = new Set<string>();
    const queryPrincipalIds = new Set<string>();

    if (query) {
      // Generar variantes con y sin guión para búsquedas por RIF/Cédula (ej. J309335758 <-> J-309335758, 309335758)
      const qClean = query.replace(/[^a-z0-9]/gi, '');
      const rifMatch = qClean.match(/^([vejpgc])(\d{4,12})$/i);
      const qWithDash = rifMatch ? `${rifMatch[1].toUpperCase()}-${rifMatch[2]}` : query;
      const qWithoutDash = rifMatch ? `${rifMatch[1].toUpperCase()}${rifMatch[2]}` : query;
      const qDigitsOnly = rifMatch ? rifMatch[2] : (/^\d{5,12}$/.test(qClean) ? qClean : '');
      const idOrClauses = Array.from(new Set([
        `identidad.ilike.%${query}%`,
        `identidad.ilike.%${qWithDash}%`,
        `identidad.ilike.%${qWithoutDash}%`,
        ...(qDigitsOnly ? [`identidad.ilike.%${qDigitsOnly}%`] : []),
      ])).join(',');

      // 1. Buscar en paralelo en inmuebles, condominio_unidades, condominios y pagos_reportados
      const [
        { data: matchedInms },
        { data: cuByQuery },
        { data: condosByQuery },
        { data: directPagos }
      ] = await Promise.all([
        supabase
          .from('inmuebles')
          .select('identidad, inmueble, contribuyente')
          .or(`inmueble.ilike.%${query}%,contribuyente.ilike.%${query}%,${idOrClauses}`)
          .limit(40),
        supabase
          .from('condominio_unidades')
          .select('identidad, inmueble')
          .or(`inmueble.ilike.%${query}%,propietario.ilike.%${query}%,${idOrClauses}`)
          .limit(50),
        supabase
          .from('condominios')
          .select('identidad, codigo, nombre')
          .or(`codigo.ilike.%${query}%,nombre.ilike.%${query}%,${idOrClauses}`)
          .limit(30),
        supabase
          .from('pagos_reportados')
          .select('identidad, detalles')
          .or(`${idOrClauses},referencia.ilike.%${query}%,detalles->>codigo_inmueble.ilike.%${query}%,detalles->>cod_inmueble.ilike.%${query}%,detalles->>contribuyente.ilike.%${query}%`)
          .limit(40)
      ]);

      matchedInms?.forEach(i => {
        if (i.identidad) queryInmIdents.add(i.identidad);
        if (i.inmueble) queryRelatedInmuebleCodes.add(i.inmueble);
      });

      cuByQuery?.forEach(cu => {
        if (cu.identidad) queryInmIdents.add(cu.identidad);
        if (cu.inmueble) queryRelatedInmuebleCodes.add(cu.inmueble);
      });

      condosByQuery?.forEach(c => {
        if (c.identidad) queryInmIdents.add(c.identidad);
        if (c.codigo) queryRelatedInmuebleCodes.add(c.codigo);
      });

      directPagos?.forEach(p => {
        if (p.identidad) queryInmIdents.add(p.identidad);
        const d = parseDetalles(p.detalles);
        if (d?.pago_principal_id) {
          const safePrin = String(d.pago_principal_id).replace(/[,()]/g, '').trim();
          if (safePrin) queryPrincipalIds.add(safePrin);
        }
        const esPagoLocalIndiv =
          d?.modo === 'CONTRIBUYENTE' ||
          String(d?.modalidad_cobro || '').toLowerCase() === 'individual' ||
          String(d?.condominio?.modalidad || '').toUpperCase() === 'INDIVIDUAL';
        const c1 = esPagoLocalIndiv
          ? (d?.codigo_inmueble || d?.cod_inmueble)
          : (d?.codigo_inmueble || d?.cod_inmueble || d?.condominio?.codigo);
        if (c1 && !String(c1).startsWith('CONDO-')) queryRelatedInmuebleCodes.add(String(c1).toUpperCase());
        (d?.condominio?.lineas || []).forEach((l: any) => {
          if (l.inmueble) queryRelatedInmuebleCodes.add(String(l.inmueble).toUpperCase());
        });
        (d?.recibos || []).forEach((r: any) => {
          const match = String(r).match(/(URB\d+|AURI\d+|RES\d+)/i);
          if (match) queryRelatedInmuebleCodes.add(match[1].toUpperCase());
        });
      });

      // 3. Buscar propietarios de los inmuebles vinculados (en lote y en paralelo, sin bucles secuenciales lentos)
      if (queryRelatedInmuebleCodes.size > 0) {
        const codesBatch = Array.from(queryRelatedInmuebleCodes).slice(0, 30);
        const specificCodes = codesBatch.filter(c => !c.startsWith('URB014903') && c.length >= 6).slice(0, 12);
        const codeOrParts: string[] = [];
        specificCodes.forEach(rawSCod => {
          const sCod = String(rawSCod || '').replace(/[,()]/g, '').trim();
          if (sCod) {
            codeOrParts.push(`detalles->>codigo_inmueble.eq.${sCod}`);
            codeOrParts.push(`detalles->>cod_inmueble.eq.${sCod}`);
          }
        });

        const [{ data: inmsFromCodes }, { data: cuFromCodes }, { data: pLineas }] = await Promise.all([
          supabase.from('inmuebles').select('identidad, contribuyente').in('inmueble', codesBatch),
          supabase.from('condominio_unidades').select('identidad, propietario').in('inmueble', codesBatch),
          codeOrParts.length > 0
            ? supabase.from('pagos_reportados').select('identidad').or(codeOrParts.join(',')).limit(30)
            : Promise.resolve({ data: [] as any[] })
        ]);

        inmsFromCodes?.forEach(i => {
          if (i.identidad && !String(i.contribuyente || '').toUpperCase().includes('CONDOMINIO')) {
            queryInmIdents.add(i.identidad);
          }
        });
        cuFromCodes?.forEach(cu => {
          if (cu.identidad && !String(cu.propietario || '').toUpperCase().includes('CONDOMINIO')) {
            queryInmIdents.add(cu.identidad);
          }
        });
        pLineas?.forEach((pl: any) => pl.identidad && queryInmIdents.add(pl.identidad));
      }
    }

    // Obtener los pagos reportados (de un día concreto, por búsqueda de término, anuladas o los más recientes)
    let pagosQuery = supabase
      .from('pagos_reportados')
      .select('*')
      .order('created_at', { ascending: false });

    const rangoIniYmd = (/^\d{4}-\d{2}-\d{2}$/.test(fechaInicioParam) && /^\d{4}-\d{2}-\d{2}$/.test(fechaFinParam))
      ? fechaInicioParam
      : (/^\d{4}-\d{2}-\d{2}$/.test(fecha) ? fecha : '');
    const rangoFinYmd = (/^\d{4}-\d{2}-\d{2}$/.test(fechaInicioParam) && /^\d{4}-\d{2}-\d{2}$/.test(fechaFinParam))
      ? fechaFinParam
      : (/^\d{4}-\d{2}-\d{2}$/.test(fecha) ? fecha : '');

    // Ampliar ventana de consulta +-7 días sobre created_at para capturar facturas emitidas en [rangoIniYmd, rangoFinYmd]
    // aunque el cobro se haya registrado días antes/después (ej. pagos de fin de semana emitidos el lunes).
    const calcularVentanaAmpliada = (iniYmd: string, finYmd: string) => {
      const { desde } = rangoDiaCaracas(iniYmd);
      const { hasta } = rangoDiaCaracas(finYmd);
      const dIni = new Date(desde);
      dIni.setUTCDate(dIni.getUTCDate() - 7);
      const dFin = new Date(hasta);
      dFin.setUTCDate(dFin.getUTCDate() + 7);
      return { desdeBuf: dIni.toISOString(), hastaBuf: dFin.toISOString() };
    };

    if (query) {
      // Al buscar por RIF, referencia o código, NO excluir Rechazado/Anulado para permitir ver el historial y facturas anuladas
      const qClean = query.replace(/[^a-z0-9]/gi, '');
      const rifMatch = qClean.match(/^([vejpgc])(\d{4,12})$/i);
      const qWithDash = rifMatch ? `${rifMatch[1].toUpperCase()}-${rifMatch[2]}` : query;
      const qWithoutDash = rifMatch ? `${rifMatch[1].toUpperCase()}${rifMatch[2]}` : query;
      const qDigitsOnly = rifMatch ? rifMatch[2] : (/^\d{5,12}$/.test(qClean) ? qClean : '');
      const orParts = [
        `identidad.ilike.%${query}%`,
        `identidad.ilike.%${qWithDash}%`,
        `identidad.ilike.%${qWithoutDash}%`,
        ...(qDigitsOnly ? [`identidad.ilike.%${qDigitsOnly}%`] : []),
        `referencia.ilike.%${query}%`,
        `detalles->>codigo_inmueble.ilike.%${query}%`,
        `detalles->>cod_inmueble.ilike.%${query}%`,
        `detalles->>contribuyente.ilike.%${query}%`,
        `detalles->factura_digital->>numero_control.ilike.%${query}%`,
        `detalles->factura_digital->>numero_documento.ilike.%${query}%`
      ];
      Array.from(queryPrincipalIds).forEach(pid => {
        if (pid) orParts.push(`id.eq.${pid}`);
      });
      Array.from(queryInmIdents).forEach(id => {
        const safeId = String(id || '').replace(/[,()]/g, '').trim();
        if (safeId) orParts.push(`identidad.eq.${safeId}`);
      });
      Array.from(queryRelatedInmuebleCodes).filter(c => !c.startsWith('URB014903') && c.length >= 6).slice(0, 15).forEach(c => {
        const safeC = String(c || '').replace(/[,()]/g, '').trim();
        if (safeC) {
          orParts.push(`detalles->>codigo_inmueble.eq.${safeC}`);
          orParts.push(`detalles->>cod_inmueble.eq.${safeC}`);
        }
      });
      pagosQuery = pagosQuery.or(orParts.join(',')).limit(500);
    } else if (filter === 'anuladas') {
      // Vista específica de facturas anuladas / notas de crédito (si tiene fecha o rango, filtra exactamente ese período; si no, trae todas las anuladas)
      pagosQuery = pagosQuery.not('estado', 'in', '(Reversado,Condonado)');
      if (rangoIniYmd && rangoFinYmd) {
        const { desdeBuf, hastaBuf } = calcularVentanaAmpliada(rangoIniYmd, rangoFinYmd);
        pagosQuery = pagosQuery.gte('created_at', desdeBuf).lt('created_at', hastaBuf);
      } else {
        pagosQuery = pagosQuery
          .or('estado.eq.Anulado,estado.eq.Rechazado,detalles->>factura_digital.ilike.%anulad%,detalles->>factura_digital.ilike.%nota_credito%,detalles->>facturas_digitales_previas.not.is.null')
          .limit(1000);
      }
    } else {
      // En vista regular sin búsqueda, excluir reversados o condonados automáticos
      pagosQuery = pagosQuery.not('estado', 'in', '(Reversado,Condonado)');
      if (rangoIniYmd && rangoFinYmd) {
        const { desdeBuf, hastaBuf } = calcularVentanaAmpliada(rangoIniYmd, rangoFinYmd);
        pagosQuery = pagosQuery.gte('created_at', desdeBuf).lt('created_at', hastaBuf);
      } else {
        pagosQuery = pagosQuery.limit(500);
      }
    }

    const tieneRangoFecha = !query && Boolean(rangoIniYmd && rangoFinYmd);

    let rawPagos: any[] = [];
    if (tieneRangoFecha) {
      let from = 0;
      const step = 1000;
      while (true) {
        const { data: chunk, error: chunkErr } = await pagosQuery.range(from, from + step - 1);
        if (chunkErr) throw chunkErr;
        if (!chunk || chunk.length === 0) break;
        rawPagos.push(...chunk);
        if (chunk.length < step) break;
        from += step;
      }

      // También consultar directamente facturas y recibos cuya fecha de emisión (override, factura_digital, recibo_caja o fecha_transaccion)
      // cae en [rangoIniYmd, rangoFinYmd] sin importar cuán antiguo o posterior sea el created_at del pago, paginado completo sin tope de 1000.
      try {
        const extraOr = rangoIniYmd === rangoFinYmd
          ? `detalles->>fecha_emision_override.eq.${rangoIniYmd},detalles->factura_digital->>fecha_emision.ilike.${rangoIniYmd}*,detalles->>fecha_transaccion.ilike.${rangoIniYmd}*,detalles->recibo_caja->0->>fechaEmision.ilike.${rangoIniYmd}*`
          : `and(detalles->>fecha_emision_override.gte.${rangoIniYmd},detalles->>fecha_emision_override.lte.${rangoFinYmd}),and(detalles->factura_digital->>fecha_emision.gte.${rangoIniYmd},detalles->factura_digital->>fecha_emision.lte.${rangoFinYmd}T23:59:59),and(detalles->>fecha_transaccion.gte.${rangoIniYmd},detalles->>fecha_transaccion.lte.${rangoFinYmd}T23:59:59),and(detalles->recibo_caja->0->>fechaEmision.gte.${rangoIniYmd},detalles->recibo_caja->0->>fechaEmision.lte.${rangoFinYmd}T23:59:59)`;
        const seenRawIds = new Set(rawPagos.map((r: any) => String(r.id)));
        let exFrom = 0;
        while (true) {
          const { data: extraChunk, error: exErr } = await supabase
            .from('pagos_reportados')
            .select('*')
            .not('estado', 'in', '(Reversado,Condonado)')
            .or(extraOr)
            .order('id', { ascending: true })
            .range(exFrom, exFrom + step - 1);
          if (exErr || !extraChunk || extraChunk.length === 0) break;
          extraChunk.forEach((r: any) => {
            if (!seenRawIds.has(String(r.id))) {
              rawPagos.push(r);
              seenRawIds.add(String(r.id));
            }
          });
          if (extraChunk.length < step) break;
          exFrom += step;
        }
      } catch (eExtra) {
        console.warn('Aviso consultando facturas emitidas fuera de ventana created_at:', eExtra);
      }

      // Filtrar por la Fecha de Emisión efectiva del documento dentro de [rangoIniYmd, rangoFinYmd]
      // (conservando pagos de Retención de IVA y abonos vinculados para su cruce posterior).
      const toYmdCaracas = (val: any): string => {
        if (!val) return '';
        const s = String(val).trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
        const mDmy = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
        if (mDmy) return `${mDmy[3]}-${mDmy[2]}-${mDmy[1]}`;
        const d = new Date(s);
        return isNaN(d.getTime()) ? '' : new Date(d.getTime() - 4 * 3600 * 1000).toISOString().slice(0, 10);
      };

      const fechaEmisionEfectiva = (p: any, det: any): string => {
        if (det?.fecha_emision_override && /^\d{4}-\d{2}-\d{2}/.test(String(det.fecha_emision_override).trim())) {
          return String(det.fecha_emision_override).trim().slice(0, 10);
        }
        const fd = det?.factura_digital || {};
        if (fd.emitida || fd.numero_documento || fd.numero_control || fd.anulada) {
          const fFd = toYmdCaracas(fd.fecha_emision) || toYmdCaracas(fd.raw_response?.resultado?.fechaEmision);
          if (fFd) return fFd;
        }
        const rcFecha = Array.isArray(det?.recibo_caja) && det.recibo_caja[0]?.fechaEmision
          ? toYmdCaracas(det.recibo_caja[0].fechaEmision)
          : '';
        const fTx = det?.fecha_transaccion ? toYmdCaracas(det.fecha_transaccion) : '';
        const fReg = toYmdCaracas(det?.created_at_original || p.created_at);
        return rcFecha || fTx || fReg;
      };

      // Paso 1: identificar los pagos principales cuya Fecha de Emisión cae estrictamente en [rangoIniYmd, rangoFinYmd]
      const inRangeMainIds = new Set<string>();
      const parsedDetMap = new Map<string, any>();
      const rawByIdMap = new Map<string, any>();
      for (const p of rawPagos) {
        parsedDetMap.set(String(p.id), parseDetalles(p.detalles));
        rawByIdMap.set(String(p.id), p);
      }
      const esGanadorCircular = (pA: any, detA: any, pB: any, detB: any): boolean => {
        const esAbonoFalseA = detA?.es_abono === false ? 1 : 0;
        const esAbonoFalseB = detB?.es_abono === false ? 1 : 0;
        if (esAbonoFalseA !== esAbonoFalseB) return esAbonoFalseA > esAbonoFalseB;
        const intLenA = Array.isArray(detA?.pagos_integrados_ids) ? detA.pagos_integrados_ids.length : 0;
        const intLenB = Array.isArray(detB?.pagos_integrados_ids) ? detB.pagos_integrados_ids.length : 0;
        if (intLenA !== intLenB) return intLenA > intLenB;
        const tA = new Date(pA?.created_at || 0).getTime();
        const tB = new Date(pB?.created_at || 0).getTime();
        if (tA !== tB) return tA > tB;
        return String(pA?.id || '') > String(pB?.id || '');
      };
      for (const p of rawPagos) {
        const det = parsedDetMap.get(String(p.id));
        if (p.tipo === 'Retencion de IVA') continue;
        const compId = det?.completado_con_pago_id ? String(det.completado_con_pago_id) : '';
        const otherRow = compId && compId !== String(p.id) ? rawByIdMap.get(compId) : null;
        const otherDet = compId ? parsedDetMap.get(compId) : null;
        const esCircularGanador = Boolean(
          otherRow &&
          otherDet?.completado_con_pago_id &&
          String(otherDet.completado_con_pago_id) === String(p.id) &&
          esGanadorCircular(p, det, otherRow, otherDet)
        );
        const esHijoSec = Boolean(
          (det?.pago_principal_id && String(det.pago_principal_id) !== String(p.id)) ||
          det?.es_pago_adicional === true ||
          det?.factura_digital?.es_pago_adicional === true ||
          det?.factura_digital?.es_copia_integrada === true ||
          (det?.es_abono && det?.abono_completado && compId && compId !== String(p.id) && !esCircularGanador)
        );
        if (esHijoSec) continue;

        const fDoc = fechaEmisionEfectiva(p, det);
        const enRangoActual = Boolean(fDoc && fDoc >= rangoIniYmd && fDoc <= rangoFinYmd);
        const enRangoPrevia = Array.isArray(det?.facturas_digitales_previas) && det.facturas_digitales_previas.some((prev: any) => {
          const fPrev = toYmdCaracas(prev?.fecha_emision) || toYmdCaracas(prev?.raw_response?.resultado?.fechaEmision);
          return Boolean(fPrev && fPrev >= rangoIniYmd && fPrev <= rangoFinYmd);
        });
        if (enRangoActual || enRangoPrevia) {
          inRangeMainIds.add(String(p.id));
        }
      }

      // Paso 2: conservar ÚNICAMENTE los pagos principales en rango + retenciones/abonos vinculados a esos pagos principales
      rawPagos = rawPagos.filter((p: any) => {
        const pidStr = String(p.id);
        if (inRangeMainIds.has(pidStr)) return true;
        const det = parsedDetMap.get(pidStr) || {};
        if (p.tipo === 'Retencion de IVA') {
          return Boolean(det?.pago_vinculado && inRangeMainIds.has(String(det.pago_vinculado)));
        }
        const parentRef =
          (det?.pago_principal_id && String(det.pago_principal_id) !== pidStr ? String(det.pago_principal_id) : '') ||
          (det?.completado_con_pago_id && String(det.completado_con_pago_id) !== pidStr ? String(det.completado_con_pago_id) : '') ||
          (det?.pago_integrador_id && String(det.pago_integrador_id) !== pidStr ? String(det.pago_integrador_id) : '') ||
          (det?.factura_digital?.pago_principal_id && String(det.factura_digital.pago_principal_id) !== pidStr ? String(det.factura_digital.pago_principal_id) : '');
        return Boolean(parentRef && inRangeMainIds.has(parentRef));
      });
    } else {
      const { data, error: pagosErr } = await pagosQuery;
      if (pagosErr) throw pagosErr;
      rawPagos = data || [];
    }

    // 1) Separar pagos de retención (tipo 'Retencion de IVA') que son comprobantes vinculados al pago principal
    const retencionPorPagoVinculado = new Map<string, { id: string; monto: number; referencia: string }>();
    (rawPagos || []).forEach(p => {
      if (p.tipo === 'Retencion de IVA') {
        const d = parseDetalles(p.detalles);
        const vinc = d?.pago_vinculado;
        if (vinc) {
          retencionPorPagoVinculado.set(String(vinc), {
            id: p.id,
            monto: parseFloat(p.monto || '0') || 0,
            referencia: p.referencia || 'N/A',
          });
        }
      }
    });

    // 1.1) Detectar abonos parciales / transferencias complementarias que fueron absorbidos por un pago principal
    const abonosAbsorbidosIds = new Set<string>();
    const abonosInfoPorPagoPrincipal = new Map<string, { montoTotal: number; saldoFavorTotal: number; referencias: string[]; formasPago: any[]; ids: string[] }>();

    const deduplicarFormasPagoList = (lista: any[]): any[] => {
      if (!Array.isArray(lista)) return [];
      const seen = new Set<string>();
      const result: any[] = [];
      for (const fp of lista) {
        if (!fp || typeof fp !== 'object') continue;
        const desc = String(fp.descripcion || fp.tipo || fp.metodo || '').toLowerCase();
        const esSf = desc.includes('saldo a favor') || desc.includes('nota de credito');
        const refClean = String(fp.referencia || '')
          .replace(/\s*\(\+[^)]*\)/g, '')
          .trim()
          .replace(/^0+/, '') || String(fp.referencia || '').trim();
        const montoCents = Math.round((parseFloat(String(fp.monto ?? 0).replace(',', '.')) || 0) * 100);
        const key = esSf ? `SF_${montoCents}` : `${refClean.toUpperCase()}_${montoCents}`;
        if (refClean && seen.has(key)) continue;
        if (refClean || esSf) seen.add(key);
        result.push(fp);
      }
      return result;
    };

    // Ordenar para evaluar primero los pagos ya emitidos, luego los pagos principales reales (no adicionales),
    // priorizando el pago consolidador final (con factura preparada/pendiente, desglose múltiple o mayor abono previo descontado)
    const candidatosPrincipales = [...(rawPagos || [])].sort((a, b) => {
      const dA = parseDetalles(a.detalles);
      const dB = parseDetalles(b.detalles);
      const emA = Boolean(dA?.factura_digital?.emitida || dA?.factura_digital?.numero_control || dA?.factura_digital?.numero_documento) ? 1 : 0;
      const emB = Boolean(dB?.factura_digital?.emitida || dB?.factura_digital?.numero_control || dB?.factura_digital?.numero_documento) ? 1 : 0;
      if (emB !== emA) return emB - emA;
      const esSecA = Boolean((dA?.pago_principal_id && dA.pago_principal_id !== a.id) || (a.grupo_pago && a.grupo_pago !== a.id) || dA?.factura_digital?.es_pago_adicional || dA?.factura_digital?.es_copia_integrada) ? 1 : 0;
      const esSecB = Boolean((dB?.pago_principal_id && dB.pago_principal_id !== b.id) || (b.grupo_pago && b.grupo_pago !== b.id) || dB?.factura_digital?.es_pago_adicional || dB?.factura_digital?.es_copia_integrada) ? 1 : 0;
      if (esSecA !== esSecB) return esSecA - esSecB;
      const pendA = Boolean(dA?.factura_digital?.pendiente || dA?.factura_digital?.preparada_at) ? 1 : 0;
      const pendB = Boolean(dB?.factura_digital?.pendiente || dB?.factura_digital?.preparada_at) ? 1 : 0;
      if (pendB !== pendA) return pendB - pendA;
      const multiFpA = Math.max(Array.isArray(dA?.formasPago) ? dA.formasPago.length : 0, Array.isArray(dA?.pagos_agregados) ? dA.pagos_agregados.length : 0);
      const multiFpB = Math.max(Array.isArray(dB?.formasPago) ? dB.formasPago.length : 0, Array.isArray(dB?.pagos_agregados) ? dB.pagos_agregados.length : 0);
      if ((multiFpB > 1 ? multiFpB : 0) !== (multiFpA > 1 ? multiFpA : 0)) {
        return (multiFpB > 1 ? multiFpB : 0) - (multiFpA > 1 ? multiFpA : 0);
      }
      const abonoPrevA = parseFloat(String(dA?.abono_previo_descontado || 0)) || 0;
      const abonoPrevB = parseFloat(String(dB?.abono_previo_descontado || 0)) || 0;
      const diffTime = new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
      if (Math.abs(diffTime) < 1000 * 3600 * 12 && Math.abs(abonoPrevB - abonoPrevA) > 0.05) {
        return abonoPrevB - abonoPrevA;
      }
      return diffTime;
    });

    candidatosPrincipales.forEach(pPrincipal => {
      if (pPrincipal.tipo === 'Retencion de IVA') return;
      if (pPrincipal.estado !== 'Aprobado') return;
      if (String(pPrincipal.referencia || '').startsWith('RECH-')) return;
      if (abonosAbsorbidosIds.has(pPrincipal.id)) return;

      const dP = parseDetalles(pPrincipal.detalles);
      if (dP?.factura_digital?.anulada || dP?.factura_digital?.nota_credito || dP?.factura_digital?.rechazada) return;
      // Un pago secundario / adicional nunca debe actuar como principal absorbiendo al verdadero principal
      const esSecundarioRealP = Boolean(
        dP?.es_subfactura_dividida === true ||
        dP?.es_pago_conciliacion_dividido === true ||
        (dP?.pago_principal_id && dP.pago_principal_id !== pPrincipal.id) ||
        (dP?.es_pago_adicional === true && pPrincipal.grupo_pago && pPrincipal.grupo_pago !== pPrincipal.id) ||
        dP?.factura_digital?.es_pago_adicional === true ||
        dP?.factura_digital?.es_copia_integrada === true
      );
      if (esSecundarioRealP) return;

      const sumSfDeudaPrevia = Array.isArray(dP?.deuda_previa)
        ? dP.deuda_previa.reduce((acc: number, x: any) => acc + (parseFloat(String(x?.saldo_favor_bs || 0)) || 0), 0)
        : 0;
      const saldoPrevio = Math.max(
        sumSfDeudaPrevia,
        parseFloat(String(dP?.abono_previo_descontado || 0)) || 0
      );
      const recibosP = (dP?.recibos || []).map((r: any) => String(r).toUpperCase());
      const extraerSrvsListar = (detObj: any): string[] => [
        ...(Array.isArray(detObj?.servicios) ? detObj.servicios : []),
        ...(Array.isArray(detObj?.tala_poda) ? detObj.tala_poda : []),
      ].map((s: any) => String(typeof s === 'string' ? s : s?.referencia || '').trim().toUpperCase()).filter(Boolean);
      const serviciosP = extraerSrvsListar(dP);
      const esAbonoP = dP?.es_abono === true || dP?.abono === true || pPrincipal.tipo === 'Abono' || dP?.pago_parcial === true;
      const yaEmitidoP = Boolean(dP?.factura_digital?.emitida || dP?.factura_digital?.numero_documento || dP?.factura_digital?.numero_control || dP?.factura_digital?.url);

      // Extraer referencias explícitas si el pago principal ya tiene "(+ ref1, ref2)" en su referencia
      const refPrinRaw = `${pPrincipal.referencia || ''} ${dP?.referencia || ''} ${dP?.referencia_origen || ''}`;
      const refsExplicitasSet = new Set<string>();
      const plusMatches = refPrinRaw.matchAll(/\(\+\s*([^)]+)\)/g);
      for (const m of plusMatches) {
        if (m[1]) {
          m[1].split(/[,\s+]+/).map(s => s.trim()).filter(Boolean).forEach(r => refsExplicitasSet.add(r));
        }
      }

      const montoSoloP = parseFloat(String(pPrincipal.monto || 0)) || 0;
      const montoNetoReqP = parseFloat(String(dP?.monto_neto_factura || dP?.total_seleccionado || dP?.monto_factura || 0)) || 0;
      const perPrincipal = String(dP?.periodos_pagados || dP?.recibo_caja?.[0]?.periodo || dP?.periodo || '').trim().toUpperCase();

      (rawPagos || []).forEach(pAbono => {
        if (pAbono.id === pPrincipal.id || pAbono.tipo === 'Retencion de IVA') return;
        if (pAbono.estado !== 'Aprobado') return;
        if (String(pAbono.referencia || '').startsWith('RECH-')) return;
        if (abonosAbsorbidosIds.has(pAbono.id)) return;
        if (normId(pAbono.identidad) !== normId(pPrincipal.identidad)) return;

        const dA = parseDetalles(pAbono.detalles);
        if (dA?.es_subfactura_dividida === true || dA?.es_pago_conciliacion_dividido === true) return;
        const yaEmitidoA = Boolean(dA?.factura_digital?.emitida || dA?.factura_digital?.numero_documento || dA?.factura_digital?.numero_control || dA?.factura_digital?.url);
        const ctrlP = String(dP?.factura_digital?.numero_control || '').trim();
        const docP = String(dP?.factura_digital?.numero_documento || '').trim();
        const ctrlA = String(dA?.factura_digital?.numero_control || '').trim();
        const docA = String(dA?.factura_digital?.numero_documento || '').trim();
        const comparteMismoDocumentoFiscal = Boolean(
          (ctrlP && ctrlA && ctrlP === ctrlA) ||
          (docP && docA && docP === docA) ||
          dA?.factura_digital?.es_copia_integrada === true ||
          dA?.factura_digital?.es_abono_integrado === true ||
          (Array.isArray(dP?.pagos_integrados_ids) && dP.pagos_integrados_ids.includes(pAbono.id))
        );

        const refAbonoBase = String(pAbono.referencia || dA?.referencia || '').replace(/\s*\(\+[^)]*\)/g, '').trim();
        const esExplicitoPorRef = Boolean(refAbonoBase && refsExplicitasSet.has(refAbonoBase));
        const esExplicitoPorId =
          dA?.pago_principal_id === pPrincipal.id ||
          dA?.completado_con_pago_id === pPrincipal.id ||
          dA?.pago_integrador_id === pPrincipal.id ||
          dA?.factura_digital?.unificada_en_pago_id === pPrincipal.id ||
          (Array.isArray(dP?.pagos_integrados_ids) && dP.pagos_integrados_ids.includes(pAbono.id));
        const mismoGrupoPago = Boolean(
          (pPrincipal.grupo_pago && pAbono.grupo_pago && pPrincipal.grupo_pago === pAbono.grupo_pago) ||
          (pAbono.grupo_pago && pAbono.grupo_pago === pPrincipal.id) ||
          (pPrincipal.grupo_pago && pPrincipal.grupo_pago === pAbono.id)
        );
        const esVinculoExplicito = esExplicitoPorRef || esExplicitoPorId || mismoGrupoPago || comparteMismoDocumentoFiscal;

        // Si el candidato a abono ya está vinculado explícitamente a OTRA factura/pago principal distinto, nunca robarlo
        const vinculoAjenoId = dA?.pago_principal_id || dA?.pago_integrador_id || dA?.completado_con_pago_id || dA?.factura_digital?.unificada_en_pago_id;
        if (!esVinculoExplicito && vinculoAjenoId && String(vinculoAjenoId) !== String(pPrincipal.id)) return;

        // Si ambos se apuntan mutuamente (vínculo circular heredado), elegir determinísticamente quién absorbe a quién
        const esCircularMutuo = Boolean(
          dP?.completado_con_pago_id && String(dP.completado_con_pago_id) === String(pAbono.id) &&
          dA?.completado_con_pago_id && String(dA.completado_con_pago_id) === String(pPrincipal.id)
        );
        if (esCircularMutuo) {
          const scoreP = (dP?.es_abono === false ? 100 : 0) + (Array.isArray(dP?.pagos_integrados_ids) ? dP.pagos_integrados_ids.length : 0);
          const scoreA = (dA?.es_abono === false ? 100 : 0) + (Array.isArray(dA?.pagos_integrados_ids) ? dA.pagos_integrados_ids.length : 0);
          if (scoreA > scoreP || (scoreA === scoreP && new Date(pAbono.created_at || 0).getTime() > new Date(pPrincipal.created_at || 0).getTime())) {
            return;
          }
        }

        if (yaEmitidoA && !esVinculoExplicito) return;

        const montoSoloA = parseFloat(String(pAbono.monto || 0)) || 0;
        const montoNetoReqA = parseFloat(String(dA?.monto_neto_factura || dA?.total_seleccionado || dA?.monto_factura || 0)) || 0;
        const recibosA = (dA?.recibos || []).map((r: any) => String(r).toUpperCase());
        const serviciosA = extraerSrvsListar(dA);
        const todosRecibosEnPrincipal = recibosA.length > 0 && recibosA.every((r: string) => recibosP.includes(r));
        const todosServiciosEnPrincipal = serviciosA.length > 0 && serviciosA.every((s: string) => serviciosP.includes(s));
        const comparteConceptosFacturables = todosRecibosEnPrincipal || todosServiciosEnPrincipal;

        // Detectar si ambos pagos son transferencias parciales de la MISMA factura registradas en el mismo ciclo (ninguno cubre el neto por sí solo, pero juntos sí)
        const montoFacP = parseFloat(String(dP?.monto_factura || dP?.total_seleccionado || 0)) || 0;
        const montoFacA = parseFloat(String(dA?.monto_factura || dA?.total_seleccionado || 0)) || 0;
        const diffDiasCreacion = Math.abs(new Date(pPrincipal.created_at).getTime() - new Date(pAbono.created_at).getTime()) / (1000 * 3600 * 24);
        const esParcialMismaFactura =
          comparteConceptosFacturables &&
          diffDiasCreacion <= 7 &&
          montoFacP > 0 &&
          Math.abs(montoFacP - montoFacA) < 1.00 &&
          montoNetoReqP > 0 &&
          montoSoloP < montoNetoReqP - 1.00 &&
          montoSoloA < montoNetoReqP - 1.00 &&
          (montoSoloP + montoSoloA) >= (montoNetoReqP - 1.00);

        // Si el pago candidato a abono fue cerrado como pago de un ciclo anterior o ya cubre el 100% de su propia factura,
        // NUNCA debe ser absorbido implícitamente por un pago de otro mes posterior
        const abonoCerradoOCubreSuFactura =
          dA?.abono_cerrado_ciclo_octubre === true ||
          dA?.es_abono === false ||
          (montoNetoReqA > 0 && montoSoloA >= montoNetoReqA - 1.00);
        if (!esVinculoExplicito && !esParcialMismaFactura && abonoCerradoOCubreSuFactura) return;

        // Si el pago principal ya cubre por sí solo el 100% de su factura y no registra abono_previo_descontado,
        // no debe absorber pagos independientes de otros meses
        const principalCubreSuFacturaSolo = montoNetoReqP > 0 && montoSoloP >= montoNetoReqP - 1.00 && saldoPrevio <= 0.05;
        if (!esVinculoExplicito && !esParcialMismaFactura && principalCubreSuFacturaSolo) return;

        // Si ambos pagos especifican explícitamente períodos distintos (ej. JULIO 2026 vs AGOSTO 2026), no unirlos implícitamente
        const perAbono = String(dA?.periodos_pagados || dA?.recibo_caja?.[0]?.periodo || dA?.periodo || '').trim().toUpperCase();
        if (!esVinculoExplicito && !esParcialMismaFactura && perPrincipal && perAbono && perPrincipal !== perAbono) return;

        const esAbonoA =
          esParcialMismaFactura ||
          dA?.es_abono === true ||
          dA?.abono === true ||
          dA?.es_pago_adicional === true ||
          (Boolean(dA?.recibo_caja?.[0]?.esAbono) && dA?.es_abono !== false && !dA?.abono_cerrado_ciclo_octubre) ||
          pAbono.tipo === 'Abono' ||
          dA?.pago_parcial === true;
        if (!esAbonoA && !esVinculoExplicito) return;

        const coincideSaldo = saldoPrevio > 0 && (Math.abs(saldoPrevio - montoSoloA) < 0.05 || saldoPrevio >= montoSoloA - 0.05);

        // Dos transferencias para los mismos recibos o servicios donde ambas quedaron con es_abono=true porque cada una por separado era menor al total neto
        const sumaCubreFactura = comparteConceptosFacturables && montoNetoReqP > 0 && (montoSoloP + montoSoloA) >= (montoNetoReqP - 1.00);
        const absorcionValida =
          esVinculoExplicito ||
          (comparteConceptosFacturables && (coincideSaldo || sumaCubreFactura)) ||
          (coincideSaldo && ((recibosA.length === 0 && serviciosA.length === 0) || comparteConceptosFacturables));

        const ordenTemporalValido = esVinculoExplicito || yaEmitidoP || new Date(pAbono.created_at) <= new Date(pPrincipal.created_at);

        if (absorcionValida && ordenTemporalValido) {
          abonosAbsorbidosIds.add(pAbono.id);
          const current = abonosInfoPorPagoPrincipal.get(pPrincipal.id) || { montoTotal: 0, saldoFavorTotal: 0, referencias: [], formasPago: [], ids: [] };
          if (!current.ids.includes(pAbono.id)) {
            current.ids.push(pAbono.id);
            current.montoTotal += montoSoloA;
            const sfAbono = parseFloat(String(dA?.saldo_usado ?? dA?.descuentoSaldoFavor ?? dA?.descuento_saldo_favor ?? dA?.saldo_favor_usado ?? dA?.nota_credito_usada ?? dA?.monto_saldo_favor ?? 0)) || 0;
            if (sfAbono > 0) {
              current.saldoFavorTotal = Math.round((current.saldoFavorTotal + sfAbono) * 100) / 100;
            }
            if (refAbonoBase && !current.referencias.includes(refAbonoBase)) {
              current.referencias.push(refAbonoBase);
            }
            const fechaAbono =
              (dA?.fecha_banco && /^\d{4}-\d{2}-\d{2}/.test(String(dA.fecha_banco).trim())
                ? String(dA.fecha_banco).trim().slice(0, 10)
                : '') ||
              dA?.fecha_transaccion ||
              String(pAbono.created_at || '').slice(0, 10);
            const tipoAbono = pAbono.tipo || (Array.isArray(dA?.formasPago) && dA.formasPago[0]?.descripcion) || 'Transferencia';
            const bancoAbono = pAbono.banco || (Array.isArray(dA?.formasPago) && dA.formasPago[0]?.banco) || '';
            const sumFpAbono = Array.isArray(dA?.formasPago) && dA.formasPago.length > 1
              ? dA.formasPago.reduce((s: number, fp: any) => s + (parseFloat(String(fp?.monto || 0)) || 0), 0)
              : 0;
            if (Array.isArray(dA?.formasPago) && dA.formasPago.length > 1 && Math.abs(sumFpAbono - (montoSoloA + sfAbono)) < 1.00) {
              current.formasPago.push(
                ...dA.formasPago.map((fp: any) => ({
                  ...fp,
                  fecha: (fp?.fecha && /^\d{4}-\d{2}-\d{2}/.test(String(fp.fecha).trim()))
                    ? String(fp.fecha).trim().slice(0, 10)
                    : fechaAbono,
                }))
              );
            } else {
              current.formasPago.push({
                forma: /d[eé]bito|punto/i.test(String(tipoAbono)) ? '05' : '03',
                descripcion: String(tipoAbono).trim(),
                tipo: String(tipoAbono).trim(),
                metodo: String(tipoAbono).trim(),
                monto: montoSoloA,
                banco: bancoAbono,
                referencia: refAbonoBase,
                fecha: fechaAbono,
              });
              if (sfAbono > 0) {
                current.formasPago.push({
                  forma: '99',
                  descripcion: 'COMPENSACIÓN (NOTA DE CRÉDITO / SALDO A FAVOR)',
                  tipo: 'Saldo a Favor',
                  metodo: 'Saldo a Favor',
                  monto: sfAbono,
                  referencia: 'NC-SALDO-FAVOR',
                  fecha: fechaAbono,
                });
              }
            }
            current.formasPago = deduplicarFormasPagoList(current.formasPago);
          }
          abonosInfoPorPagoPrincipal.set(pPrincipal.id, current);
        }
      });
    });

    // 1.2) Consultar el estado de los pagos principales vinculados para verificar si siguen activos
    const principalIdsToCheck = new Set<string>();
    (rawPagos || []).forEach(p => {
      const d = parseDetalles(p.detalles);
      if (d?.pago_principal_id) principalIdsToCheck.add(d.pago_principal_id);
    });

    const pagosPrincipalesActivosMap = new Map<string, boolean>();
    if (principalIdsToCheck.size > 0) {
      const { data: parentRows } = await supabase
        .from('pagos_reportados')
        .select('id, estado, detalles')
        .in('id', Array.from(principalIdsToCheck));

      parentRows?.forEach(pr => {
        const prD = parseDetalles(pr.detalles);
        const prTeniaFactura = Boolean(
          prD?.factura_digital?.emitida ||
          prD?.factura_digital?.numero_documento ||
          prD?.factura_digital?.numero_control
        );
        // El pago principal se considera activo si está Aprobado, Por Verificar/Pendiente o si ya tiene factura emitida/anulada
        const estaActivo = pr.estado === 'Aprobado' || pr.estado === 'Por Verificar' || pr.estado === 'Pendiente' || prTeniaFactura;
        pagosPrincipalesActivosMap.set(pr.id, estaActivo);
      });
    }

    // Detectar si algún pago principal tiene transferencias secundarias aún sin conciliar ('Por Verificar' / 'Pendiente')
    const principalesConSecundarioSinConciliar = new Set<string>();
    (rawPagos || []).forEach(p => {
      const d = parseDetalles(p.detalles);
      const esVinculoAutoFalso = Boolean(d?.vinculado_a_referencia) && !p.grupo_pago;
      if (!esVinculoAutoFalso && d?.pago_principal_id && (p.estado === 'Por Verificar' || p.estado === 'Pendiente')) {
        principalesConSecundarioSinConciliar.add(String(d.pago_principal_id));
      }
    });

    const { data: inmsConDeudaCongelada } = await supabase
      .from('inmuebles')
      .select('inmueble, identidad, deuda_congelada_bs')
      .gt('deuda_congelada_bs', 0.009)
      .neq('estado', 'Eliminado');
    const codsConCongeladaActiva = new Set<string>();
    const identsConCongeladaActiva = new Set<string>();
    (inmsConDeudaCongelada || []).forEach((ic: any) => {
      if (ic?.inmueble) codsConCongeladaActiva.add(String(ic.inmueble).trim().toUpperCase());
      if (ic?.identidad) identsConCongeladaActiva.add(normId(ic.identidad));
    });

    const pagos = (rawPagos || []).filter(p => {
      if (p.tipo === 'Retencion de IVA') return false;
      const d = parseDetalles(p.detalles);
      if (d?.es_pago_conciliacion_dividido === true) return false;

      // Si es un pago adicional / secundario vinculado a un pago principal (múltiples transferencias para una misma factura),
      // solo se excluye SI pertenece a un grupo_pago real (no un vínculo automático falso) y el pago principal está activo/aprobado.
      const esVinculoAutomaticoSinGrupo = Boolean(d?.vinculado_a_referencia) && !p.grupo_pago;
      if (!esVinculoAutomaticoSinGrupo) {
        if (d?.pago_principal_id && d.pago_principal_id !== p.id) {
          const principalActivo = pagosPrincipalesActivosMap.get(d.pago_principal_id);
          if (principalActivo === true) {
            return false;
          }
        } else if (d?.es_pago_adicional === true && p.grupo_pago && p.grupo_pago !== p.id) {
          return false;
        }
      }

      // Si un pago Rechazado fue marcado erróneamente como es_pago_adicional de un pago principal activo,
      // no tiene factura propia real (su numero_control pertenece al pago principal aprobado).
      const esSecundarioRechazadoFalso =
        p.estado === 'Rechazado' &&
        Boolean(d?.factura_digital?.es_pago_adicional || d?.es_pago_adicional) &&
        Boolean(d?.factura_digital?.pago_principal_id || d?.pago_principal_id) &&
        !d?.factura_digital?.anulada &&
        !d?.factura_digital?.nota_credito;
      if (esSecundarioRechazadoFalso) {
        return false;
      }

      // Una factura solo se considera anulada fiscalmente si fue emitida (o tiene documento/control/NC fiscal real) y luego anulada/rechazada,
      // o si el pago fue marcado como 'Anulado' tras haber tenido documento fiscal.
      const ncFiscalReal = Boolean(
        (d?.factura_digital?.nota_credito && !d.factura_digital.nota_credito.manual && d.factura_digital.nota_credito.numero_documento !== 'ANULADA-MANUAL') ||
        (d?.nota_credito_digital && !d.nota_credito_digital.manual)
      );
      const teniaFactura = Boolean(
        d?.factura_digital?.emitida ||
        ncFiscalReal ||
        d?.factura_digital?.numero_documento ||
        d?.factura_digital?.numero_control
      );

      const esPreviaValida = (prevFd: any): boolean => {
        if (!prevFd || typeof prevFd !== 'object') return false;
        if (String(prevFd.url || '').includes('democonsulta.thefactoryhka.com.ve')) return false;
        if (prevFd.nota_descarte || String(prevFd?.raw_response?.codigo || '') === '201') return false;
        const docPrev = String(prevFd.numero_documento || prevFd.tfhka_seq || '').trim();
        const ctrlPrev = String(prevFd.numero_control || '').trim();
        if (!docPrev && !ctrlPrev) return false;
        if (!docPrev && /^00-[0-9A-F]{8}$/i.test(ctrlPrev)) return false;
        return Boolean(prevFd.emitida || docPrev || ctrlPrev || prevFd.anulada || prevFd.nota_credito);
      };

      const previasValidas = Array.isArray(d?.facturas_digitales_previas)
        ? d.facturas_digitales_previas.filter(esPreviaValida)
        : [];
      const tienePrevias = previasValidas.length > 0;

      const esAnulada = (p.estado === 'Anulado' && teniaFactura) || 
        (Boolean(d?.factura_digital?.anulada || ncFiscalReal) && teniaFactura) ||
        (Boolean(d?.factura_digital?.rechazada || p.estado === 'Rechazado') && teniaFactura) ||
        tienePrevias;

      // Si el pago fue anulado, rechazado, reversado o condonado en caja/conciliación y NUNCA se le emitió factura fiscal,
      // no tiene nada que hacer en Facturación Electrónica (ni como pendiente ni como emitida/anulada).
      if (['Anulado', 'Rechazado', 'Reversado', 'Condonado'].includes(String(p?.estado || '')) && !teniaFactura && !tienePrevias) {
        return false;
      }

      // Si ya tiene factura digital emitida o anulada, SIEMPRE debe mostrarse en facturación electrónica
      const yaEmitidaOAnulada = Boolean(
        d?.factura_digital?.emitida ||
        d?.factura_digital?.numero_documento ||
        d?.factura_digital?.numero_control ||
        d?.factura_digital?.url ||
        esAnulada ||
        tienePrevias
      );
      if (yaEmitidaOAnulada) {
        return true;
      }

      // REGLA ESTRICTA: Si el pago NO está conciliado (estado !== 'Aprobado') y no tiene factura emitida/anulada,
      // NO debe aparecer en Facturación Electrónica (ej. transferencias en 'Por Verificar' o 'Pendiente').
      // Los pagos por Punto de Venta / Débito se registran directamente como 'Aprobado' y sí salen de inmediato.
      if (p.estado !== 'Aprobado') {
        return false;
      }
      if (principalesConSecundarioSinConciliar.has(String(p.id))) {
        return false;
      }

      // Si fue absorbido por otro pago principal que completó la factura, no duplicar en facturación
      if (abonosAbsorbidosIds.has(p.id)) {
        return false;
      }

      // REGLA: Los abonos o pagos parciales que NO han completado el pago total del mes y NO tienen factura ya emitida
      // NUNCA deben salir como facturables por el mes completo (ni siquiera si abono_completado quedó en true por error cuando falta diferencia)
      const infoAbPrev = abonosInfoPorPagoPrincipal.get(p.id);
      const abonoPrevDesc = parseFloat(String(d?.abono_previo_descontado || 0)) || 0;
      let sfAplicadoP = parseFloat(String(d?.saldo_usado ?? d?.descuentoSaldoFavor ?? d?.descuento_saldo_favor ?? d?.saldo_favor_usado ?? d?.nota_credito_usada ?? d?.monto_saldo_favor ?? 0)) || 0;
      if (sfAplicadoP === 0 && Array.isArray(d?.pagos_agregados)) {
        sfAplicadoP = d.pagos_agregados
          .filter((pa: any) => /saldo\s*a\s*favor|nota\s*de\s*cr[eé]dito/i.test(String(pa?.metodo || pa?.tipo || pa?.descripcion || pa?.referencia || '')))
          .reduce((s: number, pa: any) => s + (parseFloat(String(pa?.monto || 0)) || 0), 0);
      }
      if (sfAplicadoP === 0 && Array.isArray(d?.formasPago)) {
        sfAplicadoP = d.formasPago
          .filter((fp: any) => /saldo\s*a\s*favor|nota\s*de\s*cr[eé]dito/i.test(String(fp?.descripcion || fp?.tipo || fp?.metodo || fp?.referencia || '')))
          .reduce((s: number, fp: any) => s + (parseFloat(String(fp?.monto || 0)) || 0), 0);
      }
      if (sfAplicadoP === 0 && (infoAbPrev?.saldoFavorTotal || 0) > 0) {
        sfAplicadoP = infoAbPrev!.saldoFavorTotal;
      }
      const retGuardadaP = parseFloat(String(d?.monto_retencion_iva || d?.retencion_iva || d?.factura_digital?.retencion?.retenido || 0)) || 0;
      const montoPagoBaseP = parseFloat(String(p.monto || 0)) || 0;
      const sumPaGuardP = Array.isArray(d?.pagos_agregados) && d.pagos_agregados.length > 1
        ? d.pagos_agregados
            .filter((pa: any) => !String(pa?.descripcion || pa?.tipo || pa?.metodo || '').toLowerCase().includes('saldo a favor') && !String(pa?.descripcion || pa?.tipo || pa?.metodo || '').toLowerCase().includes('nota de credito'))
            .reduce((s: number, pa: any) => s + (parseFloat(String(pa?.monto || 0)) || 0), 0)
        : 0;
      const sumFpBancP = Array.isArray(d?.formasPago) && d.formasPago.length > 1
        ? d.formasPago
            .filter((fp: any) => !String(fp?.descripcion || fp?.tipo || fp?.metodo || '').toLowerCase().includes('saldo a favor') && !String(fp?.descripcion || fp?.tipo || fp?.metodo || '').toLowerCase().includes('nota de credito'))
            .reduce((s: number, fp: any) => s + (parseFloat(String(fp?.monto || 0)) || 0), 0)
        : 0;
      const montoPagadoMasAbonos = Math.max(montoPagoBaseP + (infoAbPrev?.montoTotal || 0), sumPaGuardP, sumFpBancP);
      const totalCubiertoPreCheck = montoPagadoMasAbonos + retGuardadaP + sfAplicadoP + (infoAbPrev || sumPaGuardP > montoPagoBaseP ? 0 : abonoPrevDesc);
      const montoFacObjetivoP = parseFloat(String(d?.monto_factura || d?.total_seleccionado || 0)) || 0;
      const esRetCheckP = Boolean(d?.es_retencion || d?.conRetencion || d?.agente_retencion || retGuardadaP > 0);
      const retEstimadaCheckP = esRetCheckP && retGuardadaP === 0 && montoFacObjetivoP > 0
        ? Math.round((montoFacObjetivoP - (montoFacObjetivoP / 1.16)) * 0.75 * 100) / 100
        : 0;
      const tieneReciboDigitalEnviado = Boolean(d?.recibo_digital && (d.recibo_digital.enviado || d.recibo_digital.numero));
      const esAbonoExplicito = Boolean(
        d?.es_abono === true ||
        d?.abono === true ||
        p.tipo === 'Abono' ||
        d?.pago_parcial === true ||
        (d?.monto_pendiente !== undefined && parseFloat(String(d.monto_pendiente)) > 0.05) ||
        (Boolean(d?.recibo_caja?.[0]?.esAbono) && parseFloat(String(d?.recibo_caja?.[0]?.montoPendiente || 0)) > 0.009)
      );
      const codPagoCheck = String(d?.codigo_inmueble || d?.cod_inmueble || '').trim().toUpperCase();
      const tieneCongeladaPendienteCaja =
        (codPagoCheck && codsConCongeladaActiva.has(codPagoCheck)) ||
        (!codPagoCheck && identsConCongeladaActiva.has(normId(p.identidad)));
      const tolDiferenciaFac = tieneCongeladaPendienteCaja ? 0.009 : 1.00;
      const faltaDiferenciaReal =
        !yaEmitidaOAnulada &&
        !(tieneReciboDigitalEnviado && !esAbonoExplicito) &&
        montoFacObjetivoP > 0 &&
        (totalCubiertoPreCheck + retEstimadaCheckP) < (montoFacObjetivoP - tolDiferenciaFac);

      const yaEmitidaOCompletada = (Boolean(d?.factura_digital?.emitida) || d?.abono_completado === true) && !faltaDiferenciaReal;
      if (
        !yaEmitidaOCompletada &&
        (
          faltaDiferenciaReal ||
          d?.es_abono === true ||
          d?.abono === true ||
          p.tipo === 'Abono' ||
          d?.pago_parcial === true ||
          (d?.monto_pendiente !== undefined && parseFloat(String(d.monto_pendiente)) > 0.05) ||
          (Boolean(d?.recibo_caja?.[0]?.esAbono) && parseFloat(String(d?.recibo_caja?.[0]?.montoPendiente || 0)) > 0.009)
        )
      ) {
        return false;
      }

      // Si hay un término de búsqueda específico, mostrarlo para permitir auditar
      if (query) {
        return true;
      }

      // Si es un pago con retención de agente, debe salir para gestión de retención
      if (d?.es_retencion === true || d?.conRetencion === true || Boolean(d?.pago_retencion_id)) {
        return true;
      }

      // Si el pago liquidó recibos de cobro (recibos históricos o del mes), debe salir para facturación
      if (Array.isArray(d?.recibos) && d.recibos.length > 0) {
        return true;
      }

      return true;
    });

    // 2) Obtener retenciones_iva vinculadas a los pagos
    const retencionIds: string[] = [];
    const controlesFacturas: string[] = [];
    pagos.forEach(p => {
      const d = parseDetalles(p.detalles);
      const rId = d?.factura_digital?.retencion?.retencion_id;
      if (rId) retencionIds.push(rId);
      const ctrl = d?.factura_digital?.numero_control;
      if (ctrl) controlesFacturas.push(ctrl);
    });


    const retencionesIvaMap = new Map<string, any>();
    const retencionesPorControlMap = new Map<string, any>();

    if (retencionIds.length > 0 || controlesFacturas.length > 0) {
      try {
        let q = supabase.from('retenciones_iva').select('*');
        if (retencionIds.length > 0 && controlesFacturas.length > 0) {
          q = q.or(`id.in.(${retencionIds.join(',')}),factura_control.in.(${controlesFacturas.map(c => `"${c}"`).join(',')})`);
        } else if (retencionIds.length > 0) {
          q = q.in('id', retencionIds);
        } else {
          q = q.in('factura_control', controlesFacturas);
        }
        const { data: rets } = await q;
        (rets || []).forEach(r => {
          retencionesIvaMap.set(r.id, r);
          if (r.factura_control) {
            const ctrl = String(r.factura_control).trim();
            const idKey = normId(r.identidad);
            if (idKey) {
              retencionesPorControlMap.set(`${ctrl}_${idKey}`, r);
            }
            if (!retencionesPorControlMap.has(ctrl)) {
              retencionesPorControlMap.set(ctrl, r);
            }
          }
        });
      } catch (err) {
        console.warn('Error cargando retenciones_iva en listar:', err);
      }
    }

    // Helper para detectar si un texto es un RIF o marcador genérico en vez del nombre real
    const esPlaceholderNombre = (name: any) => {
      if (!name) return true;
      const str = String(name).trim().toUpperCase();
      if (!str || str === 'CONTRIBUYENTE' || str === 'N/A' || str === 'NULL' || str === 'UNDEFINED') return true;
      if (/^CONTRIBUYENTE\s+[VJGEP]?[-]?\d+/i.test(str)) return true;
      if (/^[VJGEP]-?\d+$/i.test(str)) return true;
      if (/^\d{6,}$/.test(str)) return true;
      return false;
    };

    // Obtener identidades únicas y sus variantes para traer nombres reales de contribuyentes
    const identidades = Array.from(new Set((pagos || []).map(p => p.identidad).filter(Boolean)));
    const idVariantsSet = new Set<string>();
    identidades.forEach(id => {
      const s = String(id || '').trim().toUpperCase();
      if (!s) return;
      idVariantsSet.add(s);
      const noDash = s.replace(/-/g, '');
      idVariantsSet.add(noDash);
      if (!s.includes('-') && /^[VJGEP]\d+$/i.test(s)) {
        idVariantsSet.add(`${s[0]}-${s.slice(1)}`);
      }
    });
    const idVariants = Array.from(idVariantsSet);
    
    const contsMap = new Map();
    for (let i = 0; i < idVariants.length; i += 300) {
      const { data: conts } = await supabase
        .from('contribuyentes')
        .select('identidad, nombre, email, telefono, direccion')
        .in('identidad', idVariants.slice(i, i + 300));
      (conts || []).forEach(c => {
        contsMap.set(c.identidad, c);
        contsMap.set(normId(c.identidad), c);
      });
    }

    // Inmuebles referenciados en los recibos pagados (para clasificar factura vs recibo y rescatar nombre)
    const detallesPorPago = new Map<string, any>();
    const codigos = new Set<string>();
    const pagoIds = (pagos || []).map(p => p.id);

    // Buscar retenciones vinculadas a estos pagos en la base de datos para asegurar el enlace
    if (pagoIds.length > 0) {
      for (let i = 0; i < pagoIds.length; i += 200) {
        const chunk = pagoIds.slice(i, i + 200);
        const { data: retsDb } = await supabase
          .from('pagos_reportados')
          .select('id, monto, referencia, detalles')
          .eq('tipo', 'Retencion de IVA')
          .filter('detalles->>pago_vinculado', 'in', `(${chunk.join(',')})`);
        (retsDb || []).forEach((r: any) => {
          const d = parseDetalles(r.detalles);
          if (d?.pago_vinculado) {
            retencionPorPagoVinculado.set(String(d.pago_vinculado), {
              id: r.id,
              monto: parseFloat(r.monto || '0') || 0,
              referencia: r.referencia || 'N/A'
            });
          }
        });
      }
    }

    (pagos || []).forEach(p => {
      const det = parseDetalles(p.detalles);
      detallesPorPago.set(p.id, det);
      (det.recibos || []).forEach((r: string) => { const c = extraerCodigoInmueble(r); if (c) codigos.add(c); });
      if (det.codigo_inmueble) codigos.add(String(det.codigo_inmueble).trim().toUpperCase());
      if (det.cod_inmueble) codigos.add(String(det.cod_inmueble).trim().toUpperCase());
      if (det.inmueble) codigos.add(String(det.inmueble).trim().toUpperCase());
      if (Array.isArray(det.deuda_previa)) {
        det.deuda_previa.forEach((dp: any) => {
          if (dp?.inmueble) codigos.add(String(dp.inmueble).trim().toUpperCase());
        });
      }
      if (Array.isArray(det.condominio?.lineas)) {
        det.condominio.lineas.forEach((l: any) => {
          if (l?.inmueble) codigos.add(String(l.inmueble).trim().toUpperCase());
        });
      }
    });
    const inmMap = new Map<string, any>();
    const cuMap = new Map<string, any>();
    const listaCodigos = [...codigos];
    for (let i = 0; i < listaCodigos.length; i += 300) {
      const slice = listaCodigos.slice(i, i + 300);
      const [{ data: inms }, { data: cus }] = await Promise.all([
        supabase
          .from('inmuebles')
          .select('inmueble, padre_id, tipo, clasificacion, actividad_principal, direccion, correo_electronico, contribuyente, identidad, agente_retencion, multa_bs, notas')
          .in('inmueble', slice),
        supabase
          .from('condominio_unidades')
          .select('inmueble, propietario, identidad')
          .in('inmueble', slice),
      ]);
      (inms || []).forEach((inm: any) => inmMap.set(inm.inmueble, inm));
      (cus || []).forEach((cu: any) => {
        if (cu.inmueble) cuMap.set(String(cu.inmueble).trim().toUpperCase(), cu);
      });
    }

    const fallbackEmail = process.env.TFHKA_FALLBACK_EMAIL?.trim() || 'facturacion.comercial@globalgreenca.com';

    // Condominios (para reconocer pagos de condominios por su código primero y luego por RIF)
    const { data: condosRows } = await supabase.from('condominios').select('codigo,identidad,nombre,tipo,agente_retencion,correo,direccion,multa_meses,multa_exonerada_hasta').limit(5000);
    const condoPorRif = new Map<string, any>();
    const condosPorRifList = new Map<string, any[]>();
    const condoPorCodigo = new Map<string, any>();
    (condosRows || []).forEach((c: any) => {
      if (c.identidad) {
        const k = normId(c.identidad);
        condoPorRif.set(k, c);
        if (!condosPorRifList.has(k)) condosPorRifList.set(k, []);
        condosPorRifList.get(k)!.push(c);
      }
      if (c.codigo) condoPorCodigo.set(String(c.codigo).trim().toUpperCase(), c);
    });
    const resolverCondoRow = (pago: any, det: any) => {
      const c = det.condominio || {};
      const candCodes: string[] = [];
      const pushCode = (v: any) => {
        const s = String(v || '').trim().toUpperCase();
        if (!s) return;
        candCodes.push(s);
        const mCon = s.match(/^CONDO-([A-Z0-9]+)/i);
        if (mCon) candCodes.push(mCon[1].toUpperCase());
      };
      pushCode(c.codigo);
      pushCode(det.codigo_inmueble);
      pushCode(det.cod_inmueble);
      pushCode(det.inmueble);
      if (Array.isArray(det.recibos)) {
        for (const r of det.recibos) {
          pushCode(r);
          const ext = extraerCodigoInmueble(r);
          if (ext) pushCode(ext);
        }
      }
      for (const cod of candCodes) {
        const hit = condoPorCodigo.get(cod);
        if (hit) return hit;
      }
      const rifKeys = [normId(pago.identidad), c.identidad ? normId(c.identidad) : ''].filter(Boolean);
      for (const rk of rifKeys) {
        const lista = condosPorRifList.get(rk);
        if (!lista || lista.length === 0) continue;
        if (lista.length === 1) return lista[0];
        const nomRef = String(c.nombre || det.contribuyente || '').trim().toUpperCase().replace(/\s+/g, ' ');
        if (nomRef) {
          const exactNom = lista.find((row: any) => String(row.nombre || '').trim().toUpperCase().replace(/\s+/g, ' ') === nomRef);
          if (exactNom) return exactNom;
        }
        return lista[0];
      }
      return null;
    };
    const detectarEsPagoPorLocal = (pago: any, det: any, condoRow: any) => {
      const c = det.condominio || {};
      const condoMod = String(c.modalidad || '').toUpperCase();
      const modCobro = String(det.modalidad_cobro || c.modalidad_cobro || '').toLowerCase();
      const tieneSoloMultas = Boolean(det.soloMultas || det.solo_multas || c.solo_multas);
      if (tieneSoloMultas || ['individual', 'local', 'multas_separadas'].includes(modCobro)) {
        return true;
      }
      if (['completo', 'total', 'abono', 'abono_locales'].includes(modCobro)) {
        return false;
      }
      const rifDistintoDeCondo = Boolean(
        condoRow?.identidad &&
        pago.identidad &&
        normId(pago.identidad) !== normId(condoRow.identidad)
      );
      if (det.modo === 'CONDOMINIO' && !rifDistintoDeCondo) return false;
      return Boolean(
        det.modo === 'CONTRIBUYENTE' ||
        (!det.modo && !modCobro && condoMod === 'INDIVIDUAL') ||
        (!det.modo && !modCobro && rifDistintoDeCondo)
      );
    };
    const infoCondo = (pago: any, det: any) => {
      const c = det.condominio || {};
      const condoRow = resolverCondoRow(pago, det);
      const esModulo = pago.modulo === 'condominios' || det.modulo === 'condominios';
      if (!esModulo && det.isCondominio !== true && det.es_condominio !== true && !condoRow) return null;
      const tipo = c.tipo || condoRow?.tipo || null;
      const esLocal = detectarEsPagoPorLocal(pago, det, condoRow);
      return {
        codigo: condoRow?.codigo || c.codigo || null,
        nombre: condoRow?.nombre || c.nombre || det.contribuyente || 'Condominio',
        identidad: condoRow?.identidad || c.identidad || null,
        tipo,
        residencial: tipo ? String(tipo).toUpperCase() === 'RESIDENCIAL' : null,
        agente_retencion: Boolean(c.agente_retencion ?? condoRow?.agente_retencion),
        correo: condoRow?.correo || c.correo || null,
        direccion: condoRow?.direccion || c.direccion || null,
        multa_meses: condoRow?.multa_meses ?? null,
        multa_exonerada_hasta: condoRow?.multa_exonerada_hasta ?? null,
        facturaA: esLocal ? 'CONTRIBUYENTE' : 'CONDOMINIO',
        grupo: det.grupo_pago ? { id: det.grupo_pago.id, parte: det.grupo_pago.parte, partes: det.grupo_pago.partes, montoTotal: Number(det.grupo_pago.monto_total) || 0 } : null,
      };
    };

    // Mapear cada pago con sus detalles de factura digital
    const items = (pagos || []).map(pago => {
      const det = detallesPorPago.get(pago.id) || {};
      const condo = infoCondo(pago, det);
      const esCondo = Boolean(pago.modulo === 'condominios' || det.modulo === 'condominios' || det.isCondominio || det.es_condominio || condo);
      const condoRow = resolverCondoRow(pago, det);
      const esPagoPorLocal = esCondo && detectarEsPagoPorLocal(pago, det, condoRow);
      const esModoCondominio = Boolean(esCondo && !esPagoPorLocal);

      const cont = contsMap.get(pago.identidad) || contsMap.get(normId(pago.identidad));
      const fd = det.factura_digital || null;
      const rd = det.recibo_digital || null;
      const emitida = !!(fd && (fd.emitida || fd.url || fd.numero_control));
      const clasif = clasificarPago(det.recibos || [], inmMap, det);

      // Si se eliminó o exoneró la multa del inmueble/condominio o en el propio pago, asegurar que no vuelva a aparecer
      const inmsDelPago = clasif.inmuebles.map(c => inmMap.get(c)).filter(Boolean);
      const rc0Check = Array.isArray(det.recibo_caja) && det.recibo_caja[0] ? det.recibo_caja[0] : null;
      const rcDiffMulta = rc0Check && Number(rc0Check.baseImponible || 0) > 0 && Number(rc0Check.subTotal || 0) > Number(rc0Check.baseImponible || 0) + 0.05
        ? Math.round((Number(rc0Check.subTotal) - Number(rc0Check.baseImponible)) * 100) / 100
        : 0;
      const rcConceptoMulta = rc0Check && Array.isArray(rc0Check.conceptos)
        ? rc0Check.conceptos.reduce((acc: number, c: any) => /multa|mora|sanci[oó]n/i.test(String(c?.descripcion || c?.concepto || '')) ? acc + (Number(c?.total || c?.precioUnit || 0) || 0) : acc, 0)
        : 0;
      const lineasCondoDet = Array.isArray(det.condominio?.lineas) ? det.condominio.lineas : [];
      const aseoLineasTotal = lineasCondoDet.reduce((s: number, l: any) => s + (Number(l?.aseoBs) || 0), 0);
      const multaLineasTotal = lineasCondoDet.reduce((s: number, l: any) => s + (Number(l?.multaBs) || 0), 0);
      const multaEnMontosHist = (() => {
        const montosObj = det.montos;
        if (!montosObj || typeof montosObj !== 'object') return 0;
        const byCod = new Map<string, Array<{ idx: number; val: number }>>();
        for (const [k, v] of Object.entries(montosObj)) {
          const m = String(k).match(/^RECIB-HIST-([A-Z0-9]+)-M(\d+)$/i);
          if (m) {
            const cod = m[1].toUpperCase();
            const idx = parseInt(m[2], 10);
            if (!byCod.has(cod)) byCod.set(cod, []);
            byCod.get(cod)!.push({ idx, val: parseFloat(String(v || 0)) || 0 });
          }
        }
        let sumM = 0;
        for (const arr of byCod.values()) {
          if (arr.length < 2) continue;
          arr.sort((a, b) => a.idx - b.idx);
          const lastVal = arr[arr.length - 1].val;
          if (lastVal <= 0) continue;
          for (let i = 0; i < arr.length - 1; i++) {
            const diff = Math.round((arr[i].val - lastVal) * 100) / 100;
            if (diff > lastVal * 0.05 && diff < lastVal * 0.5) {
              sumM = Math.round((sumM + diff) * 100) / 100;
            }
          }
        }
        return sumM;
      })();
      const tieneMultaExplicitaDet = Number(det.multa_bs || det.monto_multa || det.montoMulta || 0) > 0.05;
      const tieneBanderaSinMulta = Boolean(
        det.llevaMulta === false ||
        det.sin_multas === true ||
        det.solo_aseo === true ||
        det.incluir_multas === false
      );
      const tieneMultaCobradaEnRecibo =
        multaLineasTotal > 0.05 ||
        rcConceptoMulta > 0.05 ||
        rcDiffMulta > 0.05 ||
        tieneMultaExplicitaDet ||
        (!tieneBanderaSinMulta && (multaEnMontosHist > 0.05 || (Array.isArray(det.deuda_previa) && det.deuda_previa.some((dp: any) => Number(dp?.multa_bs || 0) > 0.05))));
      if (tieneMultaCobradaEnRecibo) {
        clasif.tieneMulta = true;
      }

      const inmExoneradoTotal = !tieneMultaCobradaEnRecibo && inmsDelPago.length > 0 && inmsDelPago.every((i: any) => {
        const notasStr = String(i.notas || '');
        const tieneTagExo = notasStr.includes('Caso especial: Exonerado de multas') || (notasStr.includes('EXONERACIÓN DE MULTAS') && !notasStr.includes('[EXONERADO:') && Number(i.multa_bs || 0) <= 0);
        return tieneTagExo;
      });
      const condoExonerado = !tieneMultaCobradaEnRecibo && Boolean(condo && (condo as any).multa_meses === 0 && (condo as any).multa_exonerada_hasta);
      const esPagoExclusivoMulta =
        clasif.subtipo === 'factura_multa_comercial' ||
        (lineasCondoDet.length > 0 && aseoLineasTotal <= 0 && multaLineasTotal > 0) ||
        (Number(det.base_bs || det.montoServicio || 0) <= 0 && Number(det.multa_bs || det.montoMulta || det.monto_multa || 0) > 0 && String(det.concepto || '').toLowerCase().includes('multa'));

      const sinMultaExplicito =
        !esPagoExclusivoMulta && !tieneMultaCobradaEnRecibo && (
          det.llevaMulta === false ||
          det.sin_multas === true ||
          det.solo_aseo === true ||
          det.incluir_multas === false ||
          (det.montoMulta !== undefined && det.montoMulta !== null && String(det.montoMulta).trim() !== '' && parseFloat(String(det.montoMulta)) <= 0)
        );

      if (!esPagoExclusivoMulta && (sinMultaExplicito || (!emitida && (inmExoneradoTotal || condoExonerado)))) {
        det.sin_multas = true;
        det.llevaMulta = false;
        det.incluir_multas = false;
        det.multa_bs = 0;
        det.montoMulta = 0;
        det.monto_multa = 0;
        if (Array.isArray(det.deuda_previa)) {
          det.deuda_previa = det.deuda_previa.map((dp: any) => dp ? { ...dp, multa_bs: 0 } : dp);
        }
        if (Array.isArray(det.condominio?.lineas)) {
          det.condominio.lineas = det.condominio.lineas.map((l: any) => l ? { ...l, multaBs: 0 } : l);
        }
        clasif.tieneMulta = false;
      }
      const codsCorreo = Array.from(new Set([
        ...(esPagoPorLocal ? [
          det.condominio?.lineas?.[0]?.inmueble,
          det.codigo_inmueble,
          det.cod_inmueble,
          det.inmueble,
        ] : []),
        ...clasif.inmuebles,
        det.codigo_inmueble,
        det.cod_inmueble,
        det.inmueble,
      ].map((c: any) => String(c || '').trim().toUpperCase()).filter((c: string) => c && !c.startsWith('CONDO-'))));
      const correoInm = codsCorreo.map(c => inmMap.get(c)?.correo_electronico).find((e: any) => e && String(e).includes('@'));
      
      // Priorizar siempre el correo vigente de la ficha (condominio si es global, o inmueble/contribuyente si es local/individual)
      // antes que el snapshot histórico det.correo del pago.
      const rawEmailStr = (
        esModoCondominio
          ? (condo?.correo || correoInm || cont?.email || det.correo || fd?.correo_utilizado || '')
          : (correoInm || cont?.email || det.correo || fd?.correo_utilizado || '')
      ).trim();
      const rawEmail = rawEmailStr
        .split(/[,;\s|/]+/)
        .map((s: string) => s.trim().toLowerCase())
        .find((s: string) => /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(s)) || '';
      const esCorreoComodin = !rawEmail || rawEmail.length < 4 || rawEmail.toLowerCase() === fallbackEmail.toLowerCase();
      const correoFinal = esCorreoComodin ? fallbackEmail : rawEmail;
      const reciboEnviado = !!(rd && rd.enviado);

      // Rescatar nombre y RIF real según modalidad (Grupal/Condominio vs Individual/Local)
      const fueEditadoFiscal = Array.isArray(det.historial_edicion_fiscal) && det.historial_edicion_fiscal.length > 0;
      const codLocalInm = esPagoPorLocal
        ? String(
            det.condominio?.lineas?.[0]?.inmueble ||
            (det.cod_inmueble && !String(det.cod_inmueble).startsWith('CONDO-') ? det.cod_inmueble : '') ||
            (det.codigo_inmueble && !String(det.codigo_inmueble).startsWith('CONDO-') ? det.codigo_inmueble : '') ||
            clasif.inmuebles[0] ||
            ''
          ).trim().toUpperCase()
        : null;
      const localProp = codLocalInm ? inmMap.get(codLocalInm) : null;
      const cuProp = codLocalInm ? cuMap.get(codLocalInm) : null;
      const linea0 = det.condominio?.lineas?.[0] || null;

      let identidadResuelta = pago.identidad;
      if (fueEditadoFiscal && pago.identidad) {
        identidadResuelta = pago.identidad;
      } else if (esPagoPorLocal) {
        const rifCondoNorm = normId(condoRow?.identidad || condo?.identidad || '');
        if (!identidadResuelta || (rifCondoNorm && normId(identidadResuelta) === rifCondoNorm)) {
          const candRif =
            (linea0?.identidad && normId(linea0.identidad) !== rifCondoNorm ? linea0.identidad : null) ||
            (cuProp?.identidad && normId(cuProp.identidad) !== rifCondoNorm ? cuProp.identidad : null) ||
            (localProp?.identidad && normId(localProp.identidad) !== rifCondoNorm ? localProp.identidad : null) ||
            identidadResuelta;
          if (candRif) identidadResuelta = String(candRif).trim();
        }
      } else if (esModoCondominio) {
        identidadResuelta = condoRow?.identidad || condo?.identidad || det.condominio?.identidad || pago.identidad;
      }

      let nombreInm = '';
      if (localProp?.contribuyente && !esPlaceholderNombre(localProp.contribuyente)) {
        nombreInm = String(localProp.contribuyente).trim();
      } else {
        for (const r of (det.recibos || [])) {
          const c = extraerCodigoInmueble(r);
          if (c && inmMap.get(c)?.contribuyente) {
            const cand = String(inmMap.get(c).contribuyente).trim();
            if (!esPlaceholderNombre(cand) && (!esPagoPorLocal || !cand.toUpperCase().includes('CONDOMINIO'))) {
              nombreInm = cand;
              break;
            }
          }
        }
        if (!nombreInm && det.codigo_inmueble && inmMap.get(det.codigo_inmueble)?.contribuyente) {
          const cand = String(inmMap.get(det.codigo_inmueble).contribuyente).trim();
          if (!esPlaceholderNombre(cand) && (!esPagoPorLocal || !cand.toUpperCase().includes('CONDOMINIO'))) nombreInm = cand;
        }
        if (!nombreInm && det.cod_inmueble && inmMap.get(det.cod_inmueble)?.contribuyente) {
          const cand = String(inmMap.get(det.cod_inmueble).contribuyente).trim();
          if (!esPlaceholderNombre(cand) && (!esPagoPorLocal || !cand.toUpperCase().includes('CONDOMINIO'))) nombreInm = cand;
        }
      }

      const rcRazon = det.recibo_caja?.[0]?.razonSocial && !esPlaceholderNombre(det.recibo_caja[0].razonSocial) ? String(det.recibo_caja[0].razonSocial).trim() : null;
      const nombreUnidad =
        (linea0?.propietario && !esPlaceholderNombre(linea0.propietario) && !String(linea0.propietario).toUpperCase().includes('CONDOMINIO') ? String(linea0.propietario).trim() : '') ||
        (cuProp?.propietario && !esPlaceholderNombre(cuProp.propietario) && !String(cuProp.propietario).toUpperCase().includes('CONDOMINIO') ? String(cuProp.propietario).trim() : '');

      let nombreResuelto = '';
      if (fueEditadoFiscal && !esPlaceholderNombre(det.contribuyente)) {
        nombreResuelto = String(det.contribuyente).trim();
      } else if (esPagoPorLocal) {
        if (nombreUnidad) {
          nombreResuelto = nombreUnidad;
        } else if (nombreInm && !esPlaceholderNombre(nombreInm) && !nombreInm.toUpperCase().includes('CONDOMINIO')) {
          nombreResuelto = nombreInm;
        } else if (rcRazon && !rcRazon.toUpperCase().includes('CONDOMINIO')) {
          nombreResuelto = rcRazon;
        } else if (cont?.nombre && !esPlaceholderNombre(cont.nombre) && !cont.nombre.toUpperCase().includes('CONDOMINIO')) {
          nombreResuelto = cont.nombre;
        } else if (!esPlaceholderNombre(det.contribuyente) && !String(det.contribuyente).toUpperCase().includes('CONDOMINIO')) {
          nombreResuelto = det.contribuyente;
        } else {
          nombreResuelto = rcRazon || cont?.nombre || 'Contribuyente ' + identidadResuelta;
        }
      } else if (esModoCondominio) {
        if (condo?.nombre && !esPlaceholderNombre(condo.nombre)) {
          nombreResuelto = condo.nombre;
        } else if (rcRazon) {
          nombreResuelto = rcRazon;
        } else if (!esPlaceholderNombre(det.contribuyente)) {
          nombreResuelto = det.contribuyente;
        } else if (cont?.nombre && !esPlaceholderNombre(cont.nombre)) {
          nombreResuelto = cont.nombre;
        } else if (nombreInm && !esPlaceholderNombre(nombreInm)) {
          nombreResuelto = nombreInm;
        } else {
          nombreResuelto = det.contribuyente || cont?.nombre || 'Contribuyente ' + identidadResuelta;
        }
      } else {
        if (nombreInm && !esPlaceholderNombre(nombreInm)) {
          nombreResuelto = nombreInm;
        } else if (rcRazon) {
          nombreResuelto = rcRazon;
        } else if (!esPlaceholderNombre(det.contribuyente)) {
          nombreResuelto = det.contribuyente;
        } else if (cont?.nombre && !esPlaceholderNombre(cont.nombre)) {
          nombreResuelto = cont.nombre;
        } else if (condo?.nombre && !esPlaceholderNombre(condo.nombre)) {
          nombreResuelto = condo.nombre;
        } else {
          nombreResuelto = det.contribuyente || cont?.nombre || 'Contribuyente ' + identidadResuelta;
        }
      }

      const vincRet = retencionPorPagoVinculado.get(String(pago.id));
      const retEmitidaNum = parseFloat(String(fd?.retencion?.retenido || 0)) || 0;
      const montoRetGuardada = parseFloat(String(det.monto_retencion_iva || det.retencion_iva || 0)) || 0;
      let montoRetNum = retEmitidaNum > 0
        ? retEmitidaNum
        : (montoRetGuardada > 0 ? montoRetGuardada : (vincRet ? vincRet.monto : 0));

      // Detección de Agente de Retención por catálogo de inmuebles / condominios
      let esAgenteEnCatalogo = false;
      for (const r of (det.recibos || [])) {
        const c = extraerCodigoInmueble(r);
        if (c && inmMap.get(c)?.agente_retencion) {
          esAgenteEnCatalogo = true;
          break;
        }
      }
      if (!esAgenteEnCatalogo && det.codigo_inmueble && inmMap.get(det.codigo_inmueble)?.agente_retencion) {
        esAgenteEnCatalogo = true;
      }
      if (!esAgenteEnCatalogo && (condo as any)?.agente_retencion) {
        esAgenteEnCatalogo = true;
      }

      const mPagoCheckRet = parseFloat(String(pago.monto || 0)) || 0;
      const mFacCheckRet = parseFloat(String(fd?.monto_total || det.monto_factura || det.total_seleccionado || 0)) || 0;
      const pagadoAlCienSinRet =
        montoRetNum <= 0 &&
        !vincRet &&
        !fd?.retencion?.estado &&
        (det.es_retencion === false || det.agente_retencion === false || (mFacCheckRet > 0 && mPagoCheckRet >= mFacCheckRet - 1.00));

      const tieneRetencion =
        !pagadoAlCienSinRet &&
        (montoRetNum > 0 || det.es_retencion === true || det.agente_retencion === true || !!vincRet || (esAgenteEnCatalogo && clasif.documento === 'factura'));

      // Si el pago tiene retención y se guardó saldo_favor igual a la retención, se limpia para no mostrarlo como Nota de Crédito
      let sFavorGuardado = parseFloat(String(det.saldo_a_favor_nuevo || det.monto_sobrante || det.saldo_favor || det.saldo_favor_generado || 0)) || 0;
      if (tieneRetencion && montoRetNum > 0 && Math.abs(sFavorGuardado - montoRetNum) < 0.05) {
        delete det.saldo_a_favor_nuevo;
        delete det.monto_sobrante;
        delete det.saldo_favor;
        delete det.saldo_favor_generado;
      }

      const mIvaRef = parseFloat(String(det.iva_monto || det.recibo_caja?.[0]?.iva || 0)) || 0;
      const porcRet = (
        Number(det.porcentaje_retencion_iva) === 100 ||
        Number(det.porcentaje_retencion) === 100 ||
        Number(det.factura_digital?.retencion?.porcentaje_retencion) === 100 ||
        (montoRetNum > 0 && mIvaRef > 0 && Math.abs(montoRetNum - mIvaRef) <= 1.0)
      ) ? 100 : 75;
      if (tieneRetencion) {
        det.conRetencion = true;
        det.es_retencion = true;
        det.agente_retencion = true;
        det.monto_retencion_iva = montoRetNum;
        det.retencion_iva = montoRetNum;
        det.porcentaje_retencion = porcRet;
        det.porcentaje_retencion_iva = porcRet;
      }

      // Detección de Nota de Crédito (Saldo a Favor) aplicada en el pago (normalizando tildes: "Nota de Crédito" / "Nota de Credito")
      const esMetodoSaldoONota = (v: any) =>
        /saldo\s*a\s*favor|nota\s*de\s*credito/.test(
          String(v || '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
        );
      const esPagoPuroSaldoONota = esMetodoSaldoONota(pago.tipo || det.tipo);
      const sfUsado = (() => {
        let sf = parseFloat(String(
          det.saldo_usado ?? 
          det.descuentoSaldoFavor ?? 
          det.descuento_saldo_favor ?? 
          det.saldo_favor_usado ?? 
          det.nota_credito_usada ?? 
          det.monto_saldo_favor ?? 
          0
        )) || 0;
        if (sf === 0 && esPagoPuroSaldoONota) {
          return parseFloat(String(pago.monto || det.montoTotal || 0)) || 0;
        }
        if (sf === 0 && Array.isArray(det.pagos_agregados)) {
          sf = det.pagos_agregados
            .filter((pa: any) => esMetodoSaldoONota(pa?.metodo || pa?.tipo || pa?.descripcion))
            .reduce((sum: number, pa: any) => sum + (parseFloat(String(pa.monto || 0)) || 0), 0);
        }
        if (sf === 0 && Array.isArray(det.formasPago)) {
          sf = det.formasPago
            .filter((fp: any) => esMetodoSaldoONota(fp?.descripcion || fp?.tipo || fp?.metodo))
            .reduce((sum: number, fp: any) => sum + (parseFloat(String(fp.monto || 0)) || 0), 0);
        }
        if (sf === 0 && (abonosInfoPorPagoPrincipal.get(pago.id)?.saldoFavorTotal || 0) > 0) {
          sf = abonosInfoPorPagoPrincipal.get(pago.id)!.saldoFavorTotal;
        }
        return Math.round(sf * 100) / 100;
      })();

      // Monto de la factura fiscal/recibo: debe ser el valor REAL del servicio (incluyendo nota de crédito / saldo a favor)
      let montoFacturaReal = parseFloat(pago.monto || '0');
      let rcTotal = 0;
      if (det.recibo_caja) {
        try {
          const rcRaw = typeof det.recibo_caja === 'string' ? JSON.parse(det.recibo_caja) : det.recibo_caja;
          if (Array.isArray(rcRaw) && rcRaw.length > 0) {
            const codsPropios = new Set<string>(
              [
                ...(Array.isArray(det.recibos) ? det.recibos.map((r: any) => extraerCodigoInmueble(String(r || ''))) : []),
                det.codigo_inmueble,
                det.cod_inmueble,
                det.inmueble,
              ].map((c: any) => String(c || '').trim().toUpperCase()).filter(Boolean)
            );
            let rc = rcRaw;
            if (rc.length > 1 && codsPropios.size > 0) {
              const matched = rc.filter((r: any) => codsPropios.has(String(r?.codContribuyente || r?.inmueble || '').trim().toUpperCase()));
              if (matched.length > 0) rc = matched;
            }
            if (clasif.documento === 'factura' && rc.length > 1) {
              const soloCom = rc.filter((r: any) => !String(r?.tipoContribuyente || '').toLowerCase().includes('residencial'));
              if (soloCom.length > 0) rc = soloCom;
            }
            const sumRc = rc.reduce((acc: number, r: any) => acc + (parseFloat(String(r.total || 0)) || 0), 0);
            const esRcAbono = rc.some((r: any) => Boolean(r?.esAbono || (Number(r?.montoPendiente || 0) > 0.01)));
            const mFacDet = parseFloat(String(det.monto_factura || det.total_seleccionado || det.montoTotal || 0)) || 0;
            if (!(esRcAbono && mFacDet > sumRc + 0.01)) {
              rcTotal = sumRc;
            }
          }
        } catch(e) {}
      }

      const fdTotalGuardado = parseFloat(String(fd?.retencion?.total || fd?.monto_total || 0)) || 0;
      const mFacGuardado = parseFloat(String(det.monto_factura || 0)) || 0;
      const mPagoCol = parseFloat(String(pago.monto || 0)) || 0;
      const mNetoGuardado = parseFloat(String(det.monto_neto_factura || 0)) || 0;
      const netFromRetEst = montoRetNum > 0 ? Math.round((montoRetNum * 26 / 3) * 100) / 100 : 0;

      if (fdTotalGuardado > 0 && (!tieneRetencion || montoRetNum === 0 || fdTotalGuardado >= (montoRetNum * 29 / 3) - 25 || fdTotalGuardado > mPagoCol + 1)) {
        montoFacturaReal = fdTotalGuardado;
      } else if (mFacGuardado > 0) {
        const esMFacNeto = tieneRetencion && montoRetNum > 0 && (
          (mNetoGuardado > 0 && Math.abs(mFacGuardado - mNetoGuardado) < 1) ||
          (Math.abs(mFacGuardado - mPagoCol) < 1 && Math.abs(mFacGuardado - netFromRetEst) < 25) ||
          (rcTotal > mFacGuardado + 1 && Math.abs(rcTotal - (mFacGuardado + montoRetNum)) < 2)
        );
        montoFacturaReal = esMFacNeto ? Math.round((mFacGuardado + montoRetNum + sfUsado) * 100) / 100 : mFacGuardado;
      } else if (rcTotal > 0) {
        const esNeto = tieneRetencion && montoRetNum > 0 && (
          (mNetoGuardado > 0 && Math.abs(rcTotal - mNetoGuardado) < 1) ||
          (det.montoTotal && Math.abs(rcTotal - parseFloat(det.montoTotal)) < 1 && Math.abs(rcTotal - netFromRetEst) < 25) ||
          (Math.abs(rcTotal - mPagoCol) < 1 && Math.abs(rcTotal - netFromRetEst) < 25) ||
          (det.total_seleccionado && parseFloat(det.total_seleccionado) > rcTotal + 1)
        );
        montoFacturaReal = esNeto ? Math.round((rcTotal + montoRetNum) * 100) / 100 : rcTotal;
      } else if (tieneRetencion) {
        // Para retención: El monto fiscal de la factura es el valor BRUTO con IVA (antes de deducir retención)
        const montoNetoDet = mNetoGuardado;
        const totalSel = parseFloat(String(det.total_seleccionado || 0));
        const deudaSis = parseFloat(String(det.deuda_total_sistema || 0));
        if (montoNetoDet > 0 && montoRetNum > 0) {
          montoFacturaReal = montoNetoDet + montoRetNum;
        } else if (totalSel > 0) {
          montoFacturaReal = totalSel;
        } else if (deudaSis > 0) {
          montoFacturaReal = deudaSis;
        } else if (montoRetNum > 0) {
          montoFacturaReal = Math.max(0, mPagoCol - (sFavorGuardado > 0 ? sFavorGuardado : 0)) + montoRetNum + sfUsado;
        }
      } else if (mNetoGuardado > 0) {
        montoFacturaReal = mNetoGuardado;
      } else if (det.total_seleccionado && parseFloat(det.total_seleccionado) > 0) {
        montoFacturaReal = parseFloat(det.total_seleccionado);
      } else if (sFavorGuardado > 0 && montoFacturaReal > sFavorGuardado) {
        montoFacturaReal = montoFacturaReal - sFavorGuardado + sfUsado;
      } else {
        montoFacturaReal = montoFacturaReal + sfUsado;
      }
      montoFacturaReal = Math.round(montoFacturaReal * 100) / 100;

      // Si el pago no tiene multa marcada desde Caja y es un pago pendiente con retención donde el cliente transfirió de más sobre los recibos seleccionados,
      // el monto real de la factura es la suma de los recibos seleccionados (el excedente es Saldo a Favor / Nota de Crédito, nunca multa).
      if (!emitida && !clasif.tieneMulta && tieneRetencion && montoRetNum > 0 && det.montos && typeof det.montos === 'object') {
        const entriesRecs = Object.entries(det.montos).filter(([k]) => k.toLowerCase() !== 'total' && !/^MULTA-/i.test(k));
        if (entriesRecs.length > 0) {
          const sumRecs = Math.round(entriesRecs.reduce((s, [, v]) => s + (parseFloat(String(v || 0)) || 0), 0) * 100) / 100;
          const gravPorRet = Math.round(((montoRetNum / (porcRet / 100)) * (1.16 / 0.16)) * 100) / 100;
          if (sumRecs > 0 && Math.abs(sumRecs - gravPorRet) <= 1.50 && montoFacturaReal > sumRecs + 1.00) {
            montoFacturaReal = sumRecs;
            const netoEsperado = Math.max(0, Math.round((sumRecs - montoRetNum - sfUsado) * 100) / 100);
            if (mPagoCol > netoEsperado + 1.00 && sFavorGuardado <= 0.05) {
              sFavorGuardado = Math.round((mPagoCol - netoEsperado) * 100) / 100;
              det.monto_sobrante = sFavorGuardado;
            }
          }
        }
      }

      if (tieneRetencion && montoRetNum === 0 && montoFacturaReal > 0) {
        const exentoEst = parseFloat(String(det.multa_bs || det.monto_multa || det.montoMulta || fd?.retencion?.exento || 0)) || 0;
        const gravadoEst = Math.max(0, montoFacturaReal - exentoEst);
        montoRetNum = Math.round((gravadoEst - (gravadoEst / 1.16)) * (porcRet / 100) * 100) / 100;
        det.monto_retencion_iva = montoRetNum;
        det.retencion_iva = montoRetNum;
      }

      // Los pagos con retención comercial siempre corresponden a factura fiscal
      const docFinal = tieneRetencion ? 'factura' : clasif.documento;

      // Agente de retención: la factura se envía solo al aprobar su comprobante
      const pNormId = normId(pago.identidad);
      let retRow = fd?.retencion?.retencion_id ? retencionesIvaMap.get(fd.retencion.retencion_id) : null;
      // Descartar retRow por ID si no pertenece al mismo contribuyente (evitar IDs cruzados)
      if (retRow && pNormId && normId(retRow.identidad) !== pNormId) {
        retRow = null;
      }
      if (!retRow && fd?.numero_control) {
        const ctrl = String(fd.numero_control).trim();
        retRow = retencionesPorControlMap.get(`${ctrl}_${pNormId}`);
        if (!retRow) {
          const cand = retencionesPorControlMap.get(ctrl);
          if (cand && (!cand.identidad || normId(cand.identidad) === pNormId)) {
            retRow = cand;
          }
        }
      }
      const stRet = (retRow?.estado === 'Aprobado' || det?.retencion_aprobada === true || fd?.retencion?.estado === 'aprobada' || det?.liberado_sin_planilla === true || det?.exonerado_planilla_retencion === true)
        ? 'aprobada'
        : (fd?.retencion?.estado || (retRow ? (retRow.estado === 'Pendiente' ? 'planilla_recibida' : String(retRow.estado).toLowerCase()) : null));

      const infoAbonos = abonosInfoPorPagoPrincipal.get(pago.id);
      if (sfUsado === 0 && (infoAbonos?.saldoFavorTotal || 0) > 0 && !det.saldo_usado) {
        det.saldo_usado = infoAbonos!.saldoFavorTotal;
      }
      if (Array.isArray(det.formasPago) && det.formasPago.length > 1) {
        det.formasPago = deduplicarFormasPagoList(det.formasPago);
      }
      if (Array.isArray(det.pagos_agregados) && det.pagos_agregados.length > 1) {
        det.pagos_agregados = deduplicarFormasPagoList(det.pagos_agregados);
      }
      const sumFormasPagoBancarias = Array.isArray(det.formasPago) && det.formasPago.length > 1
        ? det.formasPago
            .filter((fp: any) => !esMetodoSaldoONota(fp?.descripcion || fp?.tipo || fp?.metodo))
            .reduce((s: number, fp: any) => s + (parseFloat(String(fp?.monto || 0)) || 0), 0)
        : 0;
      const montoBaseBancario = esPagoPuroSaldoONota ? 0 : (parseFloat(pago.monto || '0') || 0);
      const sumaDirectaConAbonos = montoBaseBancario + (infoAbonos?.montoTotal || 0);
      const montoPagadoEfectivo = Math.round(Math.max(sumaDirectaConAbonos, sumFormasPagoBancarias) * 100) / 100;
      const refRawStr = String((det?.es_subfactura_dividida && det?.referencia_factura_nota) ? det.referencia_factura_nota : (pago.referencia || 'N/A'));
      const refBaseClean = refRawStr.replace(/\s*\(\+[^)]*\)/g, '').trim() || 'N/A';
      const existingPlusMatch = refRawStr.match(/\(\+\s*([^)]+)\)/);
      const existingPlusRefs = existingPlusMatch
        ? existingPlusMatch[1].split(/[,\s+]+/).map(s => s.trim()).filter(Boolean)
        : [];
      const mergedPlusRefs = Array.from(new Set([...existingPlusRefs, ...(infoAbonos?.referencias || [])])).filter(r => r && r !== refBaseClean);
      const refFinal = mergedPlusRefs.length > 0
        ? `${refBaseClean} (+ ${mergedPlusRefs.join(', ')})`
        : refRawStr;

      if (infoAbonos && Array.isArray(infoAbonos.formasPago) && infoAbonos.formasPago.length > 0) {
        const tieneMultiReal = Array.isArray(det.formasPago) && det.formasPago.length > 1;
        const montoPropio = parseFloat(String(pago.monto || 0)) || 0;
        const fechaPropio =
          (det.fecha_banco && /^\d{4}-\d{2}-\d{2}/.test(String(det.fecha_banco).trim())
            ? String(det.fecha_banco).trim().slice(0, 10)
            : '') ||
          det.fecha_transaccion ||
          String(pago.created_at || '').slice(0, 10);
        const tipoPropio = pago.tipo || (Array.isArray(det.formasPago) && det.formasPago[0]?.descripcion) || 'Transferencia';
        const bancoPropio = pago.banco || (Array.isArray(det.formasPago) && det.formasPago[0]?.banco) || '';
        const itemPropio = {
          forma: /d[eé]bito|punto/i.test(String(tipoPropio)) ? '05' : '03',
          descripcion: String(tipoPropio).trim(),
          tipo: String(tipoPropio).trim(),
          metodo: String(tipoPropio).trim(),
          monto: montoPropio,
          banco: bancoPropio,
          referencia: refBaseClean,
          fecha: fechaPropio,
        };
        if (!tieneMultiReal) {
          det.pagos_agregados = deduplicarFormasPagoList([
            itemPropio,
            ...infoAbonos.formasPago,
          ]);
        } else {
          const normRefKey = (raw: any) =>
            String(raw || '').replace(/\s*\(\+[^)]*\)/g, '').trim().replace(/^0+/, '').toUpperCase();
          const fechaRealPorRef = new Map<string, string>();
          [itemPropio, ...infoAbonos.formasPago].forEach((fp: any) => {
            const rk = normRefKey(fp?.referencia);
            const f = String(fp?.fecha || fp?.fechaTransaccion || '').trim().slice(0, 10);
            if (rk && /^\d{4}-\d{2}-\d{2}$/.test(f)) {
              fechaRealPorRef.set(rk, f);
            }
          });
          const fechaIngresoCaja = String(det.fecha_ingreso_caja || '').trim().slice(0, 10);
          const fechaCreacionPago = String(pago.created_at || '').trim().slice(0, 10);
          const repararFechaFp = (fp: any) => {
            const rk = normRefKey(fp?.referencia);
            const fReal = rk ? fechaRealPorRef.get(rk) : '';
            if (!fReal) return fp;
            const fAct = String(fp?.fecha || fp?.fechaTransaccion || '').trim().slice(0, 10);
            const esFechaIngreso = !fAct || fAct === fechaIngresoCaja || fAct === fechaCreacionPago;
            if (esFechaIngreso && fReal !== fAct) {
              return {
                ...fp,
                fecha: fReal,
                ...(fp?.fechaTransaccion !== undefined ? { fechaTransaccion: fReal } : {}),
              };
            }
            return fp;
          };
          det.formasPago = det.formasPago.map(repararFechaFp);

          const refsExistentes = new Set(
            det.formasPago.map((fp: any) => normRefKey(fp?.referencia)).filter(Boolean)
          );
          const faltantes = [itemPropio, ...infoAbonos.formasPago].filter((fp: any) => {
            const r = normRefKey(fp?.referencia);
            return r && !refsExistentes.has(r);
          });
          if (faltantes.length > 0) {
            det.formasPago = deduplicarFormasPagoList([...det.formasPago, ...faltantes]);
          }
          det.pagos_agregados = deduplicarFormasPagoList(det.formasPago.map(repararFechaFp));
        }
      }

      return {
        id: pago.id,
        pagoId: pago.id,
          identidad: identidadResuelta,
          contribuyente: nombreResuelto,
          correo: correoFinal,
          rawCorreo: rawEmail,
          esCorreoComodin,
          requiereActualizacionCorreo: esCorreoComodin,
          monto: montoFacturaReal,
          montoPagado: montoPagadoEfectivo,
          saldoAFavor: sFavorGuardado,
          saldoFavorUsado: sfUsado,
          banco: pago.banco || 'N/A',
          referencia: refFinal,
          tipo: pago.tipo || 'Transferencia',
          estado: pago.estado || 'Aprobado',
          created_at: pago.created_at,
          cajero: det.cajero || '',
          recibos: det.recibos || [],
          esSeleccionActividades: Boolean(det.es_seleccion_actividades),
          actividadesSeleccionadas: Array.isArray(det.actividades_seleccionadas) ? det.actividades_seleccionadas : undefined,
          // Condominio: a quién va la factura (al condominio o a cada dueño) y si es parte de un pago repartido
          condominio: infoCondo(pago, det),
          // Clasificación del documento
          documento: docFinal,
          subtipo: clasif.subtipo,
          mixto: clasif.mixto,
          inmuebles: (() => {
            if (clasif.inmuebles.length > 0) {
              if (!det.es_seleccion_actividades) {
                return Array.from(new Set(
                  clasif.inmuebles.map((c: string) => {
                    const inmObj = inmMap.get(c);
                    return String(inmObj?.padre_id || c).trim().toUpperCase();
                  }).filter(Boolean)
                ));
              }
              return clasif.inmuebles;
            }
            return esModoCondominio && condo?.codigo ? [String(condo.codigo).trim().toUpperCase()] : [];
          })(),
          mesesServicio: clasif.mesesServicio,
          tieneMulta: clasif.tieneMulta,
          // Factura fiscal
          facturaEmitida: emitida,
          facturaUrl: fd?.url || fd?.raw_response?.resultado?.urlConsulta || retRow?.factura_url || null,
          numeroControl: fd?.numero_control || null,
          numeroDocumento: fd?.numero_documento || null,
          fechaEmision: (() => {
            if (det.fecha_emision_override) return `${String(det.fecha_emision_override).slice(0, 10)}T12:00:00-04:00`;
            if (fd?.fecha_emision && (fd.emitida || fd.numero_documento || fd.numero_control || fd.anulada)) return fd.fecha_emision;
            const toYmdLocal = (v: any) => {
              if (!v) return '';
              const s = String(v).trim();
              if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
              const d = new Date(s);
              return isNaN(d.getTime()) ? '' : new Date(d.getTime() - 4 * 3600 * 1000).toISOString().slice(0, 10);
            };
            const fRc = Array.isArray(det.recibo_caja) && det.recibo_caja[0]?.fechaEmision ? toYmdLocal(det.recibo_caja[0].fechaEmision) : '';
            const fTx = det.fecha_transaccion ? toYmdLocal(det.fecha_transaccion) : '';
            const fRes = fRc || fTx || '';
            return fRes ? `${fRes}T12:00:00-04:00` : null;
          })(),
          fechaAsignacion: fd?.raw_response?.resultado?.fechaAsignacionNumeroControl || fd?.fecha_asignacion || fd?.raw_response?.resultado?.fechaAsignacion || null,
          fechaEmisionOverride: det.fecha_emision_override || null,
          fechaAsignacionOverride: null,
          error: det.factura_digital_error || null,
          ...(() => {
            const ncFiscalRealItem = Boolean(
              (fd?.nota_credito && !fd.nota_credito.manual && fd.nota_credito.numero_documento !== 'ANULADA-MANUAL') ||
              (det.nota_credito_digital && !det.nota_credito_digital.manual)
            );
            const tieneDocFiscalItem = Boolean(fd?.numero_documento || fd?.numero_control || emitida || ncFiscalRealItem);
            const ncObj = tieneDocFiscalItem ? (fd?.nota_credito || det.nota_credito_digital || null) : null;
            return {
              facturaAnulada: Boolean(
                ((fd?.anulada || pago.estado === 'Anulado' || det?.estado === 'Anulado' || fd?.rechazada || pago.estado === 'Rechazado') &&
                  tieneDocFiscalItem) ||
                ncFiscalRealItem
              ),
              notaCredito: ncObj,
              notaCreditoUrl: ncObj?.url || null,
              notaCreditoControl: ncObj?.numero_control || 
                ncObj?.numero_documento || 
                ((fd?.anulada && tieneDocFiscalItem) ? 'ANULADA' : ((fd?.rechazada || pago.estado === 'Rechazado') && tieneDocFiscalItem ? 'ANULADA EN CAJA' : ((pago.estado === 'Anulado' && tieneDocFiscalItem) ? 'ANULADA' : null))),
              _tieneDocFiscalItem: tieneDocFiscalItem,
            };
          })(),
          // Agente de retención: la factura se envía solo al aprobar su comprobante
          conRetencion: tieneRetencion,
          esRetencion: tieneRetencion,
          montoRetencion: montoRetNum,
          referenciaRetencion: vincRet?.referencia || det.referencia_retencion || null,
          pagoRetencionId: vincRet?.id || det.pago_retencion_id || null,
          modulo: pago.modulo || (infoCondo(pago, det) ? 'condominios' : 'caja'),
          grupo_pago: pago.grupo_pago || null,
          direccion: (() => {
            const limpiarDir = (d: any, opts?: any) => sanitizarDireccionFiscal(String(d || ''), opts);
            const isValidDir = (d: any) => {
              const s = limpiarDir(d);
              return s.length > 3 && s !== '0 0' && s !== '0' && s.toUpperCase() !== 'N/A';
            };
            const codCondoDir = String(condo?.codigo || condoRow?.codigo || '').trim().toUpperCase();
            const dirCondoOficial = condo?.direccion || condoRow?.direccion || (codCondoDir ? inmMap.get(codCondoDir)?.direccion : null);
            const dirCont = cont?.direccion;
            const inmPrim = esModoCondominio ? null : clasif.inmuebles.map(c => inmMap.get(c)).find((m: any) => isValidDir(m?.direccion));
            const dirInm = inmPrim?.direccion || null;
            const uNum = esModoCondominio ? null : (
              det?.condominio?.lineas?.[0]?.numero ||
              det?.condominio?.lineas?.[0]?.unidadNumero ||
              det?.condominio_hijos_pagados?.[0]?.numero ||
              inmPrim?.numero_local ||
              null
            );
            const nombreCondo = condo?.nombre || condoRow?.nombre || det?.condominio?.nombre || null;
            const optsDir = { unidadNumero: uNum, nombreCondo, parentDir: dirCondoOficial };
            const dirRec = Array.isArray(det.recibo_caja) ? det.recibo_caja[0]?.domicilioFiscal : '';
            if (esModoCondominio && isValidDir(dirCondoOficial)) {
              return limpiarDir(dirCondoOficial, { unidadNumero: null, nombreCondo, parentDir: dirCondoOficial });
            }
            const rawCand = (esModoCondominio
              ? (dirCondoOficial || dirRec || dirCont || det.direccion)
              : (det.direccion || dirInm || dirRec || dirCont)) || '';
            return limpiarDir(rawCand, optsDir);
          })(),
          detalles: det,
          retencionEstado: stRet,
          retencionDatosEnviados: fd?.retencion?.datos_enviados_at || null,
          retencionId: fd?.retencion?.retencion_id || retRow?.id || null,
          retencionPlanillaUrl: retRow?.planilla_url || null,
          retencionNumeroPlanilla: retRow?.numero_planilla || null,
          retencionFechaPlanilla: retRow?.fecha_planilla || null,
          retencionMontoPlanilla: retRow?.monto_retenido || fd?.retencion?.retenido || montoRetNum,
          retencionMotivoRechazo: retRow?.motivo_rechazo || fd?.retencion?.motivo_rechazo || null,
          // Recibo por correo
          reciboEnviado,
          reciboEnviadoFecha: rd?.fecha || null,
          reciboCorreo: rd?.correo || null,
          reciboError: rd?.error || null,
          // Recibo impreso en Caja (original guardado en el pago; si no, se reconstruye al descargar)
          reciboCajaGuardado: Array.isArray(det.recibo_caja) && det.recibo_caja.length > 0,
          // Procesado = factura emitida (facturas) o recibo enviado (recibos)
          procesado: docFinal === 'factura' ? Boolean(emitida || fd?.numero_documento || fd?.numero_control || (fd?.nota_credito && !fd.nota_credito.manual && fd.nota_credito.numero_documento !== 'ANULADA-MANUAL') || (det.nota_credito_digital && !det.nota_credito_digital.manual)) : reciboEnviado,
          conciliado: pago.estado === 'Aprobado',
        };
      });

      // ─── AGRUPACIÓN Y DESDUPLICACIÓN DE MÚLTIPLES TRANSFERENCIAS PARA EL MISMO RECIBO ───
      // Si un contribuyente pagó una misma factura/recibo con 2 o más transferencias,
      // se unifican en un único ítem de emisión para evitar facturas duplicadas en el SENIAT.
      // IMPORTANTE: Solo se deben agrupar pagos APROBADOS o activos. Los pagos rechazados, anulados o reversados
      // NO deben agrupar ni absorber pagos aprobados, ni ser elegidos como pago principal.
      const dedupedItems: any[] = [];
      const processedIds = new Set<string>();
      const seenFiscalDocs = new Set<string>();
      const esPreviaValidaFiscal = (prevFd: any): boolean => {
        if (!prevFd || typeof prevFd !== 'object') return false;
        if (String(prevFd.url || '').includes('democonsulta.thefactoryhka.com.ve')) return false;
        if (prevFd.nota_descarte || String(prevFd?.raw_response?.codigo || '') === '201') return false;
        const docPrev = String(prevFd.numero_documento || prevFd.tfhka_seq || '').trim();
        const ctrlPrev = String(prevFd.numero_control || '').trim();
        if (!docPrev && !ctrlPrev) return false;
        if (!docPrev && /^00-[0-9A-F]{8}$/i.test(ctrlPrev)) return false;
        return Boolean(prevFd.emitida || docPrev || ctrlPrev || prevFd.anulada || prevFd.nota_credito);
      };

      for (const item of items) {
        if (processedIds.has(item.id)) continue;

        const pNormId = normId(item.identidad);
        const itemRecibos = Array.isArray(item.recibos) ? item.recibos.filter(Boolean) : [];
        const itemEsAprobado = item.estado === 'Aprobado';

        if (!item.facturaEmitida && itemRecibos.length > 0 && itemEsAprobado && item.grupo_pago) {
          // Encontrar transferencias complementarias del MISMO grupo_pago explícito QUE TAMBIÉN ESTÉN APROBADAS.
          // Nunca agrupar ni mutar en BD pagos independientes sin grupo_pago aunque compartan código RECIB-HIST-*-M1.
          const hermanos = items.filter(other => 
            other.id !== item.id &&
            !processedIds.has(other.id) &&
            !other.facturaEmitida &&
            other.estado === 'Aprobado' &&
            other.grupo_pago === item.grupo_pago &&
            normId(other.identidad) === pNormId
          );

          if (hermanos.length > 0) {
            // Ordenar para dejar el pago aprobado con mayor monto como principal
            const todosLosPagos = [item, ...hermanos].sort((a, b) => (b.montoPagado || 0) - (a.montoPagado || 0));
            const principal = todosLosPagos[0];
            const secundarios = todosLosPagos.slice(1);

            const totalTransferido = todosLosPagos.reduce((acc, p) => acc + (parseFloat(String(p.montoPagado || 0)) || 0), 0);
            const refs = Array.from(new Set(todosLosPagos.map(p => p.referencia).filter(Boolean))).join(', ');
            const secIds = secundarios.map(s => s.id);

            principal.montoPagado = Math.round(totalTransferido * 100) / 100;
            principal.referencia = refs;
            (principal as any).pagosVinculadosIds = secIds;
            (principal as any).pagosVinculadosDetalles = todosLosPagos.map(p => ({
              id: p.id,
              referencia: p.referencia,
              monto: p.montoPagado,
              banco: p.banco
            }));

            for (const sec of secundarios) {
              processedIds.add(sec.id);
            }

            processedIds.add(principal.id);
            dedupedItems.push(principal);
            continue;
          }
        }

        const previas = Array.isArray(item.detalles?.facturas_digitales_previas)
          ? item.detalles.facturas_digitales_previas.filter(esPreviaValidaFiscal)
          : [];
        const tieneFacturaActual = Boolean(
          item.facturaEmitida ||
          item.numeroControl ||
          item.numeroDocumento ||
          item._tieneDocFiscalItem
        );
        const omitirItemVacioPorPrevia = previas.length > 0 && !tieneFacturaActual && (item.estado === 'Rechazado' || item.estado === 'Anulado');

        processedIds.add(item.id);

        const toYmdItem = (val: any): string => {
          if (!val) return '';
          const s = String(val).trim();
          if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
          const mDmy = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
          if (mDmy) return `${mDmy[3]}-${mDmy[2]}-${mDmy[1]}`;
          const d = new Date(s);
          return isNaN(d.getTime()) ? '' : new Date(d.getTime() - 4 * 3600 * 1000).toISOString().slice(0, 10);
        };
        const itemFechaYmd = toYmdItem(item.detalles?.fecha_emision_override) || toYmdItem(item.fechaEmision) || toYmdItem((item as any).fechaPago || (item as any).created_at);
        const itemEnRango = !tieneRangoFecha || !itemFechaYmd || (itemFechaYmd >= rangoIniYmd && itemFechaYmd <= rangoFinYmd);

        if (!omitirItemVacioPorPrevia && itemEnRango) {
          const docAct = String(item.numeroDocumento || '').trim();
          const ctrlAct = String(item.numeroControl || '').trim();
          const keyAct = `${docAct}::${ctrlAct}`;
          if (item.documento === 'factura' && (docAct || ctrlAct)) {
            if (!seenFiscalDocs.has(keyAct)) {
              seenFiscalDocs.add(keyAct);
              dedupedItems.push(item);
            }
          } else {
            dedupedItems.push(item);
          }
        }

        // Si el pago contiene facturas digitales previas (emitidas y luego anuladas con o sin NC),
        // se agregan como ítems independientes para que aparezcan en la pestaña de Anuladas (NC)
        previas.forEach((prevFd: any, pIdx: number) => {
          if (tieneRangoFecha) {
            const prevFechaYmd = toYmdItem(prevFd.fecha_emision) || toYmdItem(prevFd.raw_response?.resultado?.fechaEmision) || itemFechaYmd;
            if (prevFechaYmd && (prevFechaYmd < rangoIniYmd || prevFechaYmd > rangoFinYmd)) return;
          }
          const docPrev = String(prevFd.numero_documento || prevFd.tfhka_seq || '').trim();
          const ctrlPrev = String(prevFd.numero_control || '').trim();
          const keyPrev = `${docPrev}::${ctrlPrev}`;
          if ((docPrev || ctrlPrev) && seenFiscalDocs.has(keyPrev)) return;
          if (docPrev || ctrlPrev) seenFiscalDocs.add(keyPrev);

          const prevEmitida = Boolean(prevFd.emitida || docPrev || ctrlPrev);
          const prevNCControl = prevFd.nota_credito?.numero_control ||
            prevFd.nota_credito?.numero_documento ||
            'ANULADA / REEMPLAZADA';

          dedupedItems.push({
            ...item,
            id: `${item.id}_previa_${pIdx}`,
            pagoId: item.pagoId,
            esFacturaPrevia: true,
            referencia: `${item.referencia || 'N/A'} (Factura Previa #${ctrlPrev || docPrev || pIdx + 1})`,
            facturaEmitida: prevEmitida,
            facturaUrl: prevFd.url || null,
            numeroControl: ctrlPrev || null,
            numeroDocumento: docPrev || null,
            fechaEmision: prevFd.fecha_emision || item.fechaEmision,
            facturaAnulada: true,
            notaCredito: prevFd.nota_credito || null,
            notaCreditoUrl: prevFd.nota_credito?.url || null,
            notaCreditoControl: prevNCControl,
            procesado: true,
          });
        });
      }

      // Aplicar filtros
      let filtered = dedupedItems;
      if (documentoFiltro === 'factura' || documentoFiltro === 'recibo') {
        filtered = filtered.filter(i => i.documento === documentoFiltro);
      }
      if (filter === 'pendientes') {
        filtered = filtered.filter(i => !i.procesado && !i.facturaAnulada && i.estado === 'Aprobado');
      } else if (filter === 'emitidas') {
        filtered = filtered.filter(i => i.procesado && !i.facturaAnulada && i.estado !== 'Anulado' && i.estado !== 'Rechazado');
      } else if (filter === 'anuladas') {
        filtered = filtered.filter(i => i.procesado && (i.facturaAnulada || i.notaCredito || i.estado === 'Anulado' || i.estado === 'Rechazado'));
      } else if (filter === 'retenciones' || filter === 'retenciones_pendientes') {
        filtered = filtered.filter(i =>
          i.conRetencion &&
          !i.facturaAnulada &&
          !i.notaCredito &&
          !['Anulado', 'Rechazado', 'Reversado', 'Condonado'].includes(String(i.estado || '')) &&
          i.retencionEstado !== 'anulada' &&
          !i.detalles?.liberado_sin_planilla &&
          !i.detalles?.exonerado_planilla_retencion &&
          i.retencionEstado !== 'aprobada' &&
          (i.retencionEstado === 'planilla_recibida' || i.retencionEstado === 'esperando_planilla' || (!i.facturaEmitida && i.conRetencion))
        );
      }
    if (moduloFiltro === 'Contribuyentes') filtered = filtered.filter(i => !i.condominio);
    else if (moduloFiltro === 'Condominios') filtered = filtered.filter(i => !!i.condominio);
    else if (moduloFiltro === 'Condominios residenciales') filtered = filtered.filter(i => i.condominio?.residencial === true);
    else if (moduloFiltro === 'Condominios comerciales') filtered = filtered.filter(i => i.condominio?.residencial === false);

    if (query) {
      const qLower = query.toLowerCase();
      const qNorm = normId(query);
      const normInmIdents = new Set(Array.from(queryInmIdents).map(id => normId(id)));
      filtered = filtered.filter(i => {
        const iIdNorm = normId(i.identidad);
        return (
          i.identidad.toLowerCase().includes(qLower) ||
          (qNorm.length >= 3 && iIdNorm.includes(qNorm)) ||
          i.contribuyente.toLowerCase().includes(qLower) ||
          (i.condominio?.nombre && String(i.condominio.nombre).toLowerCase().includes(qLower)) ||
          (i.condominio?.codigo && String(i.condominio.codigo).toLowerCase().includes(qLower)) ||
          i.referencia.toLowerCase().includes(qLower) ||
          (i.numeroControl && i.numeroControl.toLowerCase().includes(qLower)) ||
          (i.numeroDocumento && String(i.numeroDocumento).toLowerCase().includes(qLower)) ||
          (i.inmuebles && i.inmuebles.some((inm: string) => inm.toLowerCase().includes(qLower) || queryRelatedInmuebleCodes.has(inm.toUpperCase()))) ||
          (i.recibos && i.recibos.some((r: string) => r.toLowerCase().includes(qLower))) ||
          (queryInmIdents.size > 0 && (queryInmIdents.has(i.identidad) || normInmIdents.has(iIdNorm)))
        );
      });
    }

    return NextResponse.json({
      success: true,
      total: filtered.length,
      items: filtered
    });

  } catch (err: any) {
    console.error('Error al listar pagos para facturación digital:', err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
