import { NextResponse } from 'next/server';
import { supabaseAdmin as supabase } from '@/lib/supabaseAdmin';
import { TheFactoryHKA } from '@/lib/thefactoryhka';
import { isResidencialInm } from '@/lib/calculos';
import { sanitizarDireccionFiscal } from '@/lib/formatters';

export const dynamic = 'force-dynamic';

function numeroALetras(monto: number): string {
  const unidades = ['', 'UN', 'DOS', 'TRES', 'CUATRO', 'CINCO', 'SEIS', 'SIETE', 'OCHO', 'NUEVE'];
  const decenas = ['', 'DIEZ', 'VEINTE', 'TREINTA', 'CUARENTA', 'CINCUENTA', 'SESENTA', 'SETENTA', 'OCHENTA', 'NOVENTA'];
  const especiales: Record<number, string> = {
    11: 'ONCE', 12: 'DOCE', 13: 'TRECE', 14: 'CATORCE', 15: 'QUINCE',
    16: 'DIECISEIS', 17: 'DIECISIETE', 18: 'DIECIOCHO', 19: 'DIECINUEVE',
    21: 'VEINTIUN', 22: 'VEINTIDOS', 23: 'VEINTITRES', 24: 'VEINTICUATRO', 25: 'VEINTICINCO',
    26: 'VEINTISEIS', 27: 'VEINTISIETE', 28: 'VEINTIOCHO', 29: 'VEINTINUEVE'
  };
  const centenas = ['', 'CIENTO', 'DOSCIENTOS', 'TRESCIENTOS', 'CUATROCIENTOS', 'QUINIENTOS', 'SEISCIENTOS', 'SETECIENTOS', 'OCHOCIENTOS', 'NOVECIENTOS'];

  function convertirGrupo(n: number): string {
    if (n === 0) return '';
    if (n === 100) return 'CIEN';
    if (especiales[n]) return especiales[n];
    if (n < 10) return unidades[n];
    if (n < 100) {
      const d = Math.floor(n / 10);
      const u = n % 10;
      return u === 0 ? decenas[d] : `${decenas[d]} Y ${unidades[u]}`;
    }
    const c = Math.floor(n / 100);
    const resto = n % 100;
    return resto === 0 ? centenas[c] : `${centenas[c]} ${convertirGrupo(resto)}`;
  }

  const entero = Math.floor(Math.abs(monto));
  const decimales = Math.round((Math.abs(monto) - entero) * 100);
  
  if (entero === 0) return `CERO BOLIVARES CON ${String(decimales).padStart(2, '0')}/100`;

  let resultado = '';
  const millones = Math.floor(entero / 1000000);
  const miles = Math.floor((entero % 1000000) / 1000);
  const resto = entero % 1000;

  if (millones > 0) {
    resultado += millones === 1 ? 'UN MILLON' : `${convertirGrupo(millones)} MILLONES`;
    if (miles > 0 || resto > 0) resultado += ' ';
  }
  if (miles > 0) {
    resultado += miles === 1 ? 'MIL' : `${convertirGrupo(miles)} MIL`;
    if (resto > 0) resultado += ' ';
  }
  if (resto > 0) {
    resultado += convertirGrupo(resto);
  }

  return `${resultado} BOLIVARES CON ${String(decimales).padStart(2, '0')}/100`;
}

export async function POST(request: Request) {
  try {
    const { pagoId, identidad, contribuyente, monto, recibos } = await request.json();

    // 1. Probar conectividad con The Factory HKA
    const estadoConexion = await TheFactoryHKA.verificarConexion();

    // 2. Si no se especificó pagoId, retornar estado general
    if (!pagoId && !identidad) {
      return NextResponse.json({
        ok: estadoConexion.ok,
        conexionTfhka: estadoConexion,
        message: estadoConexion.message
      });
    }

    // 3. Buscar datos del pago en BD si vino pagoId
    let pagoData: any = null;
    if (pagoId) {
      const { data } = await supabase.from('pagos_reportados').select('*').eq('id', pagoId).maybeSingle();
      pagoData = data;
    }

    const docIdentidad = (identidad || pagoData?.identidad || '').trim();
    const nombreContrib = (contribuyente || pagoData?.detalles?.contribuyente || 'CONTRIBUYENTE').trim();
    let montoTotal = parseFloat(String(monto || '0'));
    if (montoTotal <= 0 && pagoData) {
      let det: any = pagoData.detalles || {};
      if (typeof det === 'string') { try { det = JSON.parse(det); } catch { det = {}; } }
      const ret = parseFloat(String(det.monto_retencion_iva || det.retencion_iva || 0)) || 0;
      const sf = parseFloat(String(det.saldo_a_favor_nuevo || det.monto_sobrante || det.saldo_favor || det.saldo_favor_generado || 0)) || 0;
      const sfReal = (ret > 0 && Math.abs(sf - ret) < 0.05) ? 0 : sf;
      const esRet = ret > 0 || det.es_retencion || det.agente_retencion;
      const sfUsado = (() => {
        let u = parseFloat(String(det.saldo_usado ?? det.descuentoSaldoFavor ?? det.descuento_saldo_favor ?? det.saldo_favor_usado ?? det.nota_credito_usada ?? det.monto_saldo_favor ?? 0)) || 0;
        if (u === 0 && (String(pagoData?.tipo || det.tipo || '').toLowerCase().includes('saldo a favor') || String(pagoData?.tipo || det.tipo || '').toLowerCase().includes('nota de credito'))) {
          return parseFloat(String(pagoData?.monto || 0)) || 0;
        }
        if (u === 0 && Array.isArray(det.pagos_agregados)) {
          u = det.pagos_agregados
            .filter((pa: any) => String(pa?.metodo || pa?.tipo || '').toLowerCase().includes('saldo a favor') || String(pa?.metodo || pa?.tipo || '').toLowerCase().includes('nota de credito'))
            .reduce((sum: number, pa: any) => sum + (parseFloat(String(pa.monto || 0)) || 0), 0);
        }
        if (u === 0 && Array.isArray(det.formasPago)) {
          u = det.formasPago
            .filter((fp: any) => String(fp?.descripcion || fp?.tipo || fp?.metodo || '').toLowerCase().includes('saldo a favor') || String(fp?.descripcion || fp?.tipo || fp?.metodo || '').toLowerCase().includes('nota de credito'))
            .reduce((sum: number, fp: any) => sum + (parseFloat(String(fp.monto || 0)) || 0), 0);
        }
        if (u === 0 && det.monto_factura) {
          const mFactura = parseFloat(String(det.monto_factura)) || 0;
          const dedupFp = (arr: any[]) => {
            const seen = new Set<string>();
            return arr.filter((x: any) => {
              const r = String(x?.referencia || '').replace(/\s*\(\+[^)]*\)/g, '').trim().replace(/^0+/, '').toUpperCase();
              const m = Math.round((parseFloat(String(x?.monto || 0)) || 0) * 100);
              const k = `${r}_${m}`;
              if (r && seen.has(k)) return false;
              if (r) seen.add(k);
              return true;
            });
          };
          const mPago = (() => {
            if (Array.isArray(det.pagos_agregados) && det.pagos_agregados.length > 0) {
              return dedupFp(
                det.pagos_agregados.filter((pa: any) => !String(pa?.metodo || pa?.tipo || '').toLowerCase().includes('saldo a favor') && !String(pa?.metodo || pa?.tipo || '').toLowerCase().includes('nota de credito'))
              ).reduce((sum: number, pa: any) => sum + (parseFloat(String(pa.monto || 0)) || 0), 0);
            }
            if (Array.isArray(det.formasPago) && det.formasPago.length > 0) {
              return dedupFp(
                det.formasPago.filter((fp: any) => !String(fp?.descripcion || fp?.tipo || fp?.metodo || '').toLowerCase().includes('saldo a favor') && !String(fp?.descripcion || fp?.tipo || fp?.metodo || '').toLowerCase().includes('nota de credito'))
              ).reduce((sum: number, fp: any) => sum + (parseFloat(String(fp.monto || 0)) || 0), 0);
            }
            return parseFloat(String(pagoData?.monto || 0)) || 0;
          })();
          const dif = Math.round((mFactura - mPago - ret + (sfReal > 0 ? sfReal : 0)) * 100) / 100;
          if (dif > 0.05) u = dif;
        }
        return Math.round(u * 100) / 100;
      })();

      let rcTotal = 0;
      if (det.recibo_caja) {
        try {
          const rc = typeof det.recibo_caja === 'string' ? JSON.parse(det.recibo_caja) : det.recibo_caja;
          if (Array.isArray(rc) && rc.length > 0) {
            rcTotal = rc.reduce((acc: number, r: any) => acc + (parseFloat(String(r.total || 0)) || 0), 0);
          }
        } catch(e) {}
      }

      const fdTotalGuardado = parseFloat(String(det.factura_digital?.retencion?.total || det.factura_digital?.monto_total || 0)) || 0;
      const mFacGuardado = parseFloat(String(det.monto_factura || 0)) || 0;
      const mPagoCol = parseFloat(String(pagoData.monto || 0)) || 0;
      const mNetoGuardado = parseFloat(String(det.monto_neto_factura || 0)) || 0;
      const netFromRetEst = ret > 0 ? Math.round((ret * 26 / 3) * 100) / 100 : 0;

      if (fdTotalGuardado > 0 && (!esRet || ret === 0 || fdTotalGuardado >= (ret * 29 / 3) - 25 || fdTotalGuardado > mPagoCol + 1)) {
        montoTotal = fdTotalGuardado;
      } else if (mFacGuardado > 0) {
        const esMFacNeto = esRet && ret > 0 && (
          (mNetoGuardado > 0 && Math.abs(mFacGuardado - mNetoGuardado) < 1) ||
          (Math.abs(mFacGuardado - mPagoCol) < 1 && Math.abs(mFacGuardado - netFromRetEst) < 25) ||
          (rcTotal > mFacGuardado + 1 && Math.abs(rcTotal - (mFacGuardado + ret)) < 2)
        );
        montoTotal = esMFacNeto ? Math.round((mFacGuardado + ret + sfUsado) * 100) / 100 : mFacGuardado;
      } else if (rcTotal > 0) {
        const esNeto = esRet && ret > 0 && (
          (mNetoGuardado > 0 && Math.abs(rcTotal - mNetoGuardado) < 1) ||
          (det.montoTotal && Math.abs(rcTotal - parseFloat(det.montoTotal)) < 1 && Math.abs(rcTotal - netFromRetEst) < 25) ||
          (Math.abs(rcTotal - mPagoCol) < 1 && Math.abs(rcTotal - netFromRetEst) < 25) ||
          (det.total_seleccionado && parseFloat(det.total_seleccionado) > rcTotal + 1)
        );
        montoTotal = esNeto ? Math.round((rcTotal + ret) * 100) / 100 : Math.round(rcTotal * 100) / 100;
      } else if (esRet) {
        const montoNeto = mNetoGuardado;
        const totalSel = parseFloat(String(det.total_seleccionado || 0));
        const deudaSis = parseFloat(String(det.deuda_total_sistema || 0));
        if (montoNeto > 0 && ret > 0) {
          montoTotal = Math.round((montoNeto + ret) * 100) / 100;
        } else if (totalSel > 0) {
          montoTotal = totalSel;
        } else if (deudaSis > 0) {
          montoTotal = deudaSis;
        } else if (ret > 0) {
          montoTotal = Math.max(0, mPagoCol - sfReal) + ret + sfUsado;
        }
      } else if (mNetoGuardado > 0) {
        montoTotal = mNetoGuardado;
      } else if (det.total_seleccionado && parseFloat(det.total_seleccionado) > 0) {
        montoTotal = parseFloat(det.total_seleccionado);
      } else if (sfReal > 0 && mPagoCol > sfReal) {
        montoTotal = mPagoCol - sfReal + sfUsado;
      } else {
        montoTotal = mPagoCol + sfUsado;
      }
    }

    // 4. Buscar información del inmueble ESPECÍFICO facturado
    let detPagoObj: any = pagoData?.detalles || {};
    if (typeof detPagoObj === 'string') { try { detPagoObj = JSON.parse(detPagoObj); } catch { detPagoObj = {}; } }

    const esCondo = Boolean(pagoData?.modulo === 'condominios' || detPagoObj?.modulo === 'condominios' || detPagoObj?.isCondominio || detPagoObj?.es_condominio || detPagoObj?.condominio);
    const condoMod = String(detPagoObj?.condominio?.modalidad || '').toUpperCase();
    const modCobroVerif = String(detPagoObj?.modalidad_cobro || detPagoObj?.condominio?.modalidad_cobro || '').toLowerCase();
    const tieneSoloMultasVerif = Boolean(detPagoObj?.soloMultas || detPagoObj?.solo_multas || detPagoObj?.condominio?.solo_multas);
    const esModoContribuyente = tieneSoloMultasVerif || ['local', 'individual', 'multas_separadas'].includes(modCobroVerif) || (detPagoObj?.modo === 'CONTRIBUYENTE' && !['total', 'abono', 'completo', 'abono_locales'].includes(modCobroVerif));
    const esModoCondominio = !esModoContribuyente && (['total', 'abono', 'completo', 'abono_locales'].includes(modCobroVerif) || detPagoObj?.modo === 'CONDOMINIO');
    const esPagoPorLocal = Boolean(
      esCondo && (
        esModoContribuyente ||
        (!esModoCondominio && condoMod === 'INDIVIDUAL')
      )
    );
    const esCondoGlobal = Boolean(esCondo && !esPagoPorLocal);

    let condoOficialRow: any = null;
    if (esCondoGlobal && detPagoObj?.condominio?.codigo) {
      const { data: cRow } = await supabase
        .from('condominios')
        .select('codigo, nombre, identidad, direccion, correo')
        .eq('codigo', String(detPagoObj.condominio.codigo).trim().toUpperCase())
        .maybeSingle();
      if (cRow) condoOficialRow = cRow;
    }

    const codInmEspecifico = esCondoGlobal
      ? (
          detPagoObj.condominio?.codigo ||
          (detPagoObj.codigo_inmueble && !String(detPagoObj.codigo_inmueble).startsWith('CONDO-') ? detPagoObj.codigo_inmueble : null) ||
          (detPagoObj.cod_inmueble && !String(detPagoObj.cod_inmueble).startsWith('CONDO-') ? detPagoObj.cod_inmueble : null) ||
          detPagoObj.inmueble ||
          null
        )
      : (
          detPagoObj.condominio?.lineas?.[0]?.inmueble ||
          detPagoObj.lineas?.[0]?.inmueble ||
          detPagoObj.condominio_hijos_pagados?.[0]?.inmueble ||
          detPagoObj.inmueble ||
          (detPagoObj.codigo_inmueble && !String(detPagoObj.codigo_inmueble).startsWith('CONDO-') ? detPagoObj.codigo_inmueble : null) ||
          (detPagoObj.cod_inmueble && !String(detPagoObj.cod_inmueble).startsWith('CONDO-') ? detPagoObj.cod_inmueble : null) ||
          detPagoObj.recibo_caja?.[0]?.inmueble ||
          (() => {
            const rec = (detPagoObj.recibos || []).find((r: string) => /^RECIB-HIST-/i.test(r));
            return rec ? rec.split('-')[2] : null;
          })()
        );

    let prop: any = null;
    if (codInmEspecifico) {
      const { data: matchedInm } = await supabase
        .from('inmuebles')
        .select('inmueble, tipo, actividad_principal, direccion, correo_electronico, telefono, condominio_padre_id, contribuyente')
        .eq('inmueble', codInmEspecifico)
        .limit(1)
        .maybeSingle();
      if (matchedInm) prop = matchedInm;
    }

    const idNaked = docIdentidad.replace(/^[VJGEP]-?/i, '');
    const idVariants = [docIdentidad, idNaked, `V-${idNaked}`, `J-${idNaked}`, `E-${idNaked}`];

    if (!prop) {
      const { data: inmuebleDb } = await supabase
        .from('inmuebles')
        .select('inmueble, tipo, actividad_principal, direccion, correo_electronico, telefono, condominio_padre_id, contribuyente')
        .in('identidad', idVariants)
        .not('estado', 'ilike', 'eliminado%')
        .limit(10);

      const condoCode = detPagoObj.condominio?.codigo || detPagoObj.cod_inmueble;
      if (condoCode && inmuebleDb && inmuebleDb.length > 0) {
        prop = esCondoGlobal
          ? (inmuebleDb.find((p: any) => p.inmueble === condoCode) || inmuebleDb[0])
          : (inmuebleDb.find((p: any) => p.condominio_padre_id === condoCode) || inmuebleDb[0]);
      } else {
        prop = inmuebleDb && inmuebleDb.length > 0 ? inmuebleDb[0] : null;
      }
    }

    const { data: contribuyenteDb } = await supabase
      .from('contribuyentes')
      .select('nombre, email, telefono, direccion')
      .in('identidad', idVariants)
      .limit(1)
      .maybeSingle();

    const rcRazon = detPagoObj?.recibo_caja?.[0]?.razonSocial ? String(detPagoObj.recibo_caja[0].razonSocial).trim() : null;

    let nombreContribFinal = '';
    if (esPagoPorLocal) {
      nombreContribFinal = String(
        prop?.contribuyente ||
        rcRazon ||
        contribuyenteDb?.nombre ||
        (contribuyente && !contribuyente.toUpperCase().includes('CONDOMINIO') ? contribuyente : null) ||
        (detPagoObj?.contribuyente && !String(detPagoObj.contribuyente).toUpperCase().includes('CONDOMINIO') ? detPagoObj.contribuyente : null) ||
        'CONTRIBUYENTE'
      ).trim();
    } else {
      nombreContribFinal = String(
        (esCondo ? detPagoObj?.condominio?.nombre : null) ||
        contribuyente ||
        pagoData?.detalles?.contribuyente ||
        prop?.contribuyente ||
        rcRazon ||
        contribuyenteDb?.nombre ||
        'CONTRIBUYENTE'
      ).trim();
    }

    const emailReal = esCondoGlobal
      ? (condoOficialRow?.correo || prop?.correo_electronico || pagoData?.detalles?.condominio?.correo || contribuyenteDb?.email || pagoData?.detalles?.correo || null)
      : (prop?.correo_electronico || contribuyenteDb?.email || pagoData?.detalles?.correo || null);
    const fallbackEmail = TheFactoryHKA.getFallbackEmail();
    const backupEmail = TheFactoryHKA.getBackupEmail();

    const usaCorreoComodin = !emailReal || emailReal.trim() === '' || emailReal.toLowerCase() === fallbackEmail.toLowerCase();
    const emailFinal = usaCorreoComodin ? fallbackEmail : emailReal;

    // 5. Validar formato de RIF / Cédula
    const errores: string[] = [];
    const advertencias: string[] = [];

    const limpiaId = docIdentidad.replace(/[^A-Z0-9]/gi, '');
    let tipoId = 'V';
    let numId = limpiaId;

    if (/^[VJGEP]/i.test(limpiaId)) {
      tipoId = limpiaId.charAt(0).toUpperCase();
      numId = limpiaId.substring(1);
    } else {
      tipoId = 'V';
      numId = limpiaId;
      advertencias.push('Identificación sin prefijo fiscal explícito (se asumirá tipo ' + tipoId + ').');
    }

    if (numId.length < 5) {
      errores.push('El número de identificación fiscal (' + docIdentidad + ') es inválido o muy corto.');
    }

    if (pagoData && pagoData.estado !== 'Aprobado') {
      errores.push(`El pago no está conciliado (estado actual: "${pagoData.estado || 'Pendiente'}"). Debe ser aprobado en Conciliación Bancaria antes de emitir la factura fiscal.`);
    }

    if (montoTotal <= 0) {
      errores.push('El monto a facturar debe ser mayor a cero.');
    }

    if (usaCorreoComodin) {
      advertencias.push(`El contribuyente NO tiene correo personal registrado. Se asignará automáticamente el correo comodín (${fallbackEmail}). Requiere actualización de correo.`);
    }

    // 6. Totales: la MISMA simulación que usa la emisión (dryRun) → incluye retención de IVA, multas exentas
    //    y porción comercial. Si falla, se estima con cobrado / 1,16.
    let baseImponible = parseFloat((montoTotal / 1.16).toFixed(2));
    let ivaEstimado = parseFloat((montoTotal - baseImponible).toFixed(2));
    let exento = 0;
    let totalFactura = montoTotal;
    let retencionIva = 0;
    let simPayload: any = null;
    if (pagoData) {
      try {
        let det: any = pagoData.detalles || {};
        if (typeof det === 'string') { try { det = JSON.parse(det); } catch { det = {}; } }
        const origin = new URL(request.url).origin;
        const r = await fetch(`${origin}/api/admin/factura-digital/emitir`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            pagoId, identidad: docIdentidad, contribuyente: nombreContribFinal,
            recibos: Array.isArray(det.recibos) ? det.recibos : (recibos || []), montos: det.montos,
            montoTotal: montoTotal, dryRun: true, enviarCorreo: false,
          }),
        });
        const sim = await r.json();
        simPayload = sim;
        const t = sim?.payload?.documentoElectronico?.Encabezado?.Totales;
        if (!r.ok || sim?.success === false) {
          if (Array.isArray(sim?.errores) && sim.errores.length > 0) {
            sim.errores.forEach((e: string) => errores.push(e));
          } else if (sim?.error) {
            errores.push(sim.error);
          }
        }
        if (t && sim.totalAPagar > 0) {
          baseImponible = parseFloat(t.MontoGravadoTotal || '0') || 0;
          ivaEstimado = parseFloat(t.TotalIVA || '0') || 0;
          exento = parseFloat(t.MontoExentoTotal || '0') || 0;
          totalFactura = Math.round(sim.totalAPagar * 100) / 100;
          retencionIva = parseFloat(String(det.monto_retencion_iva || 0)) || 0;
          if (r.ok && sim?.success !== false) {
            (sim.errores || []).forEach((e: string) => advertencias.push(e));
          }
        } else if (sim?.skipped) {
          advertencias.push(sim.message || 'Este pago no genera factura fiscal.');
        }
      } catch (e: any) {
        advertencias.push('No se pudo simular la factura; se muestra una estimación: ' + e.message);
      }
    }
    const montoLetras = numeroALetras(totalFactura);

    const reporteValidacion = {
      ok: errores.length === 0,
      pagoId,
      identidad: `${tipoId}-${numId}`,
      contribuyente: nombreContribFinal,
      comprador: {
        tipo: tipoId,
        numero: numId,
        razonSocial: nombreContribFinal,
        direccion: simPayload?.payload?.documentoElectronico?.Encabezado?.Comprador?.Direccion || simPayload?.documentoElectronico?.Encabezado?.Comprador?.Direccion || sanitizarDireccionFiscal(
          (esCondoGlobal ? (condoOficialRow?.direccion || detPagoObj?.condominio?.direccion || detPagoObj?.recibo_caja?.[0]?.domicilioFiscal || prop?.direccion || contribuyenteDb?.direccion) : (prop?.direccion || detPagoObj?.recibo_caja?.[0]?.domicilioFiscal || contribuyenteDb?.direccion)),
          {
            unidadNumero: esCondoGlobal ? null : (detPagoObj?.condominio?.lineas?.[0]?.numero || (prop as any)?.numero_local),
            nombreCondo: condoOficialRow?.nombre || detPagoObj?.condominio?.nombre,
            parentDir: condoOficialRow?.direccion || detPagoObj?.condominio?.direccion
          }
        ),
        correo: emailFinal,
        usaCorreoComodin,
        requiereActualizacionCorreo: usaCorreoComodin,
      },
      totales: {
        montoTotal: totalFactura,
        montoCobrado: montoTotal,
        retencionIva,
        baseImponible,
        iva: ivaEstimado,
        exento,
        montoEnLetras: montoLetras,
        moneda: 'BSD'
      },
      conexionTheFactory: estadoConexion,
      copiaInternaFiscal: {
        correoDestino: backupEmail,
        costoAdicionalTheFactory: '0 (Gratuito vía servidor de correo interno)'
      },
      errores,
      advertencias,
      estadoFinal: errores.length === 0 ? 'LISTA_PARA_EMISION' : 'REQUIERE_CORRECCION'
    };

    return NextResponse.json(reporteValidacion);
  } catch (err: any) {
    console.error('Error verificando facturación digital:', err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
