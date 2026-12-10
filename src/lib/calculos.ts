import { ordenanzaData } from '@/data/ordenanza';

const todasLasActividades = [...ordenanzaData.actividadesComerciales, ...(ordenanzaData.actividadesIndustriales || [])];

/**
 * Determina si un inmueble o actividad corresponde a TERRENOS o SERVICIOS EXTRAORDINARIOS.
 * Según la Ordenanza Municipal de Naguanagua, estas actividades tienen tarifa cero (0):
 * - TERRENOS: Factores [0, 0, 0] según Art. 61.
 * - SERVICIOS EXTRAORDINARIOS: No tienen tarifa recurrente mensual (se liquidan por evento/volteo).
 */
export const isTerrenoInm = (itemOrAct: any): boolean => {
  if (!itemOrAct) return false;
  if (typeof itemOrAct === 'string') {
    const u = itemOrAct.toUpperCase();
    return u.includes('TERRENO') || u.includes('EXTRAORDINARIO');
  }
  const combined = [
    itemOrAct.actividad_principal,
    itemOrAct.actividad,
    itemOrAct['Actividad Principal'],
    itemOrAct.Actividad,
    itemOrAct.tipo,
    itemOrAct.Tipo,
    itemOrAct.uso,
    itemOrAct.Uso,
    itemOrAct.clasificacion,
    itemOrAct.Clasificacion,
    itemOrAct.label,
    itemOrAct.nombre
  ].filter(Boolean).join(' ').toUpperCase();
  return combined.includes('TERRENO') || combined.includes('EXTRAORDINARIO');
};

export const isServicioExtraordinarioInm = (itemOrAct: any): boolean => {
  if (!itemOrAct) return false;
  const str = typeof itemOrAct === 'string'
    ? itemOrAct
    : String(itemOrAct.actividad_principal || itemOrAct.actividad || itemOrAct['Actividad Principal'] || itemOrAct.Actividad || itemOrAct.label || '');
  return str.toUpperCase().includes('EXTRAORDINARIO');
};

/**
 * Determina si un inmueble o registro es de uso RESIDENCIAL.
 * Evalúa tipo, actividad_principal y clasificacion.
 * En la BD Supabase / SIGYR:
 * - `tipo` contiene 'RESIDENCIAL', 'COMERCIAL', 'INDUSTRIAL', etc.
 * - `clasificacion` contiene 'Individual', 'Condominio', 'Otro'.
 * - `actividad_principal` contiene 'CASA (ZONA D)', 'APARTAMENTO (ZONA A)', 'QUINTA', etc.
 * Esta función garantiza que ningún residencial sea clasificado erróneamente como comercial.
 */
export const isResidencialInm = (item: any): boolean => {
  if (!item) return false;
  if (typeof item === 'string') {
    const s = item.toUpperCase();
    if (
      s.includes('RESIDENCIAL') ||
      s.includes('CASA') ||
      s.includes('APARTAMENTO') ||
      s.includes('QUINTA') ||
      s.includes('TOWNHOUSE') ||
      s.includes('TOWN HOUSE') ||
      s.includes('ZONA A') ||
      s.includes('ZONA B') ||
      s.includes('ZONA C') ||
      s.includes('ZONA D')
    ) {
      return true;
    }
    return false;
  }

  const tipo = String(item.tipo || item.Tipo || '').toUpperCase();
  if (tipo.includes('RESIDENCIAL')) return true;
  if (tipo.includes('COMERCIAL') || tipo.includes('INDUSTRIAL') || tipo.includes('GUBERNAMENTAL')) return false;

  const name = String(item.contribuyente || item.Contribuyente || item.nombre || '').toUpperCase();
  if (
    name.includes('CONJUNTO RESIDENCIAL') ||
    name.includes('RESIDENCIAS') ||
    name.includes('RES.') ||
    name.includes('EDIFICIO')
  ) {
    if (!name.includes('CENTRO COMERCIAL') && !name.includes('C.C.')) {
      return true;
    }
  }

  const act = String(item.actividad_principal || item.actividad || item['Actividad Principal'] || item.Actividad || '').toUpperCase();
  if (
    act.includes('CASA') ||
    act.includes('APARTAMENTO') ||
    act.includes('QUINTA') ||
    act.includes('TOWNHOUSE') ||
    act.includes('TOWN HOUSE') ||
    act.includes('VILLA') ||
    act.includes('RESIDENCIAL') ||
    act.includes('ZONA A') ||
    act.includes('ZONA B') ||
    act.includes('ZONA C') ||
    act.includes('ZONA D')
  ) {
    return true;
  }

  const clasif = String(item.clasificacion || item.Clasificacion || '').toUpperCase();
  if (clasif.includes('RESIDENCIAL')) return true;
  if (clasif.includes('COMERCIAL') || clasif.includes('INDUSTRIAL')) return false;

  return false;
};

// --- Búsqueda tolerante de actividades en la ordenanza ---------------------------------
// Los textos de SIGYR y de la ordenanza tienen variaciones ("PARQUES ATRACCIONES" vs
// "PARQUES DE ATRACCIONES", "REPUESTOS" vs "RESPUESTOS", "COMPAÑIAS" vs "COMPANIAS").
const STOPWORDS = new Set(['DE', 'DEL', 'Y', 'LA', 'EL', 'LOS', 'LAS', 'E', 'O', 'PARA', 'CON', 'EN', 'A']);
const tokensActividad = (s: string): string[] =>
  String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\uFFFD/g, 'N')
    .replace(/[^A-Z0-9]+/g, ' ')
    .split(' ')
    .filter(t => t && !STOPWORDS.has(t));
const levenshtein = (a: string, b: string): number => {
  if (a === b) return 0;
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
};
const tokensEquivalentes = (a: string[], b: string[]): boolean => {
  if (a.length === 0 || a.length !== b.length) return false;
  return a.every((t, i) => {
    const u = b[i];
    if (t === u) return true;
    const max = Math.max(t.length, u.length);
    return max >= 5 && levenshtein(t, u) <= (max >= 8 ? 2 : 1);
  });
};

/** Nivel (0 BAJA, 1 MEDIA, 2 ALTA) indicado en el texto de la actividad. */
export const nivelActividad = (actividadFull: string): number => {
  const act = (actividadFull || '').toLowerCase();
  if (act.includes('(alta)')) return 2;
  if (act.includes('(media)')) return 1;
  return 0;
};

/** Quita el sufijo de nivel " (ALTA)/(MEDIA)/(BAJA)" de una actividad. */
export const quitarNivelActividad = (actividad: string): string =>
  String(actividad || '').replace(/\s*\((ALTA|MEDIA|BAJA)\)\s*$/i, '').trim();

/** Guarda el nivel dentro del texto de la actividad: índice 1 → "(MEDIA)", 2 → "(ALTA)", 0 → sin sufijo (BAJA). */
export const actividadConNivel = (actividad: string, nivelIdx: number): string => {
  const base = quitarNivelActividad(actividad);
  if (!base) return base;
  if (nivelIdx === 2) return `${base} (ALTA)`;
  if (nivelIdx === 1) return `${base} (MEDIA)`;
  return base;
};

/**
 * Actividad (sin sufijo) y nivel real de un inmueble comercial:
 *  1. Si el texto trae (ALTA)/(MEDIA)/(BAJA) → ese nivel.
 *  2. Si no, el nivel cuyo F.O. de la ordenanza coincide con la tarifa guardada (mmv_mes).
 *  3. Si no, BAJA (0).
 */
export const actividadYNivelDeInmueble = (inm: any): { actividad: string; nivelIdx: number } => {
  const texto = String(inm?.actividad_principal || inm?.actividad || '');
  const actividad = quitarNivelActividad(texto);
  if (/\((ALTA|MEDIA|BAJA)\)\s*$/i.test(texto)) return { actividad, nivelIdx: nivelActividad(texto) };
  const found = buscarActividadOrdenanza(actividad);
  const mmv = Number(inm?.mmv_mes) || 0;
  if (found?.factores && mmv > 0) {
    const idx = (found.factores as number[]).findIndex((f: number) => Math.abs(f - mmv) < 0.005);
    if (idx >= 0) return { actividad, nivelIdx: Math.min(idx, 2) };
  }
  return { actividad, nivelIdx: 0 };
};

/** Busca la actividad en la ordenanza (exacta, contenida o equivalente con errores de escritura). */
export const buscarActividadOrdenanza = (actividadFull: string): any | null => {
  const act = (actividadFull || '').toLowerCase().trim();
  const labelToSearch = act.replace(/\(alta\)|\(media\)|\(baja\)/g, '').replace(/\[hijo_de:[^\]]+\]/g, '').replace(/\[hijo\]/g, '').replace(/\[condominio\]/g, '').trim();
  if (!labelToSearch) return null;
  let found = todasLasActividades.find(a => a.label.toLowerCase() === labelToSearch);
  if (!found) {
    found = todasLasActividades.find(a => a.label.toLowerCase().includes(labelToSearch) || labelToSearch.includes(a.label.toLowerCase()));
  }
  if (!found) {
    const t = tokensActividad(labelToSearch);
    found = todasLasActividades.find(a => tokensEquivalentes(t, tokensActividad(a.label)));
  }
  return found || null;
};

/** Conjunto de todos los F.O. comerciales/industriales válidos de la ordenanza. */
const FACTORES_ORDENANZA = new Set<number>(
  todasLasActividades.flatMap((a: any) => (a.factores || []) as number[]).filter((f: number) => f > 0).map((f: number) => Math.round(f * 100) / 100)
);

/**
 * F.O. comercial REAL de un inmueble (Tabla "B" de la Ordenanza):
 *  1. Si la actividad es TERRENO → 0 (factores [0, 0, 0] en Ordenanza Art. 61).
 *  2. Si la actividad está en la ordenanza → factor del nivel.
 *  3. Si no está, pero la tarifa guardada es un F.O. válido de la ordenanza → la guardada.
 *  4. Si no → 1.98 (tarifa mínima).
 */
export const resolverFOComercial = (actividadFull: string, mmvGuardado?: number | null): number => {
  if (isTerrenoInm(actividadFull)) return 0;
  const found = buscarActividadOrdenanza(actividadFull);
  if (found && found.factores) {
    if (found.label?.toUpperCase().includes('TERRENO')) return 0;
    const f = found.factores[nivelActividad(actividadFull)];
    return f && f > 0 ? f : (found.label?.toUpperCase().includes('TERRENO') ? 0 : 1.98);
  }
  const m = Number(mmvGuardado) || 0;
  if (m >= 1.54 && [...FACTORES_ORDENANZA].some(f => Math.abs(f - m) < 0.0005)) return m;
  return 1.98;
};

export const getFO = (actividadFull: string, esResidencial: boolean) => {
  if (isTerrenoInm(actividadFull)) return 0;
  const act = (actividadFull || "").toLowerCase().trim();
  
  if (esResidencial) {
    if (act.includes("quinta (zona a)") || act.includes("quinta (zona b)")) return 1.06;
    if (act.includes("apartamento (zona a)") || act.includes("apartamento (zona b)")) return 0.91;
    if (act.includes("casa (zona a)") || act.includes("casa (zona b)")) return 0.80;
    if (act.includes("casa (zona c)")) return 0.618;
    if (act.includes("apartamento (zona c)")) return 0.30;
    if (act.includes("casa (zona d)") || act.includes("apartamento (zona d)")) return 0.22;
    // Default fallback
    if (act.includes("apartamento") || act.includes("apto")) return 0.91;
    if (act.includes("quinta") || act.includes("villa") || act.includes("town house") || act.includes("townhouse")) return 1.06;
    return 0.80; // Default Casa
  }

  // Comercial: F.O. de la ordenanza según actividad y nivel (ALTA/MEDIA/BAJA)
  return resolverFOComercial(actividadFull);
};

export function getFAR(actividadFull?: string): number {
  const act = (actividadFull || "").toLowerCase().trim();
  
  // Factor de Ajuste Residencial (FAR) según Tabla "A" de la Ordenanza Municipal de Naguanagua
  // ZONA A
  if (act.includes("zona a") || act.includes("(zona a)") || act.includes("(a)") || act.endsWith(" a")) {
    if (act.includes("apartamento") || act.includes("apto")) return 0.023723;
    if (act.includes("casa")) return 0.026985;
    return 0.020366; // Quinta (Zona A)
  }

  // ZONA B
  if (act.includes("zona b") || act.includes("(zona b)") || act.includes("(b)") || act.endsWith(" b")) {
    if (act.includes("apartamento") || act.includes("apto")) return 0.018985;
    if (act.includes("casa")) return 0.021595;
    return 0.016298; // Quinta (Zona B)
  }

  // ZONA C
  if (act.includes("zona c") || act.includes("(zona c)") || act.includes("(c)") || act.endsWith(" c")) {
    if (act.includes("apartamento") || act.includes("apto")) return 0.028839;
    return 0.014000; // Casa (Zona C)
  }

  // ZONA D
  if (act.includes("zona d") || act.includes("(zona d)") || act.includes("(d)") || act.endsWith(" d")) {
    return 0.026730; // Casa y/o Apartamento (Zona D)
  }

  // Fallbacks generales
  if (act.includes("apartamento") || act.includes("apto")) return 0.023723;
  if (act.includes("casa")) return 0.026985;
  return 0.020366;
};

// Mapa de tasas BCV históricas (hasta el 23/11/2026) cuyos Estados de Cuenta y pagos en Contribuyentes /
// Soy Contribuyente / Caja se emitieron con la precisión completa de 8 decimales del BCV.
// Permite que al seleccionar esas fechas con "Fijar Día" o escribir la tasa de 2 decimales en Caja (ej. 1009,07 o 1009,34),
// el monto calculado en Caja cuadre al céntimo exacto con los Estados de Cuenta y transferencias emitidos esos días.
const TASAS_BCV_HISTORICAS_EXACTAS: Record<string, number> = {
  '976.84': 976.84087593,
  '973.93': 973.92813268,
  '981.18': 981.17880877,
  '977.22': 977.21940683,
  '984.26': 984.26261811,
  '979.08': 979.0788922,
  '980.61': 980.61472543,
  '982.00': 982.00454402,
  '982.76': 982.75895071,
  '977.68': 977.68092347,
  '985.73': 985.729808,
  '991.16': 991.16445734,
  '988.97': 988.97203073,
  '993.18': 993.1759582,
  '993.21': 993.21105346,
  '993.09': 993.08836371,
  '994.04': 994.03555758,
  '989.72': 989.71903352,
  '989.39': 989.38890515,
  '992.80': 992.80018713,
  '991.25': 991.25386822,
  '997.92': 997.92220429,
  '999.77': 999.76919171,
  '1006.03': 1006.03263992,
  '1004.96': 1004.95657762,
  '1001.19': 1001.18602288,
  '1006.61': 1006.60742688,
  '1007.96': 1007.96328412,
  '1003.49': 1003.49465523,
  '1009.34': 1009.34130871,
  '1010.56': 1010.56078251,
  '1008.31': 1008.3113674,
  '1007.39': 1007.38665582,
  '1007.40': 1007.39583851,
  '1009.07': 1009.07172979,
};

export const resolverTasaParaCalculoContribuyente = (tasaRaw: number): number => {
  if (!(tasaRaw > 0)) return 0;
  const r2Str = (Math.round((tasaRaw + Number.EPSILON) * 100) / 100).toFixed(2);
  if (TASAS_BCV_HISTORICAS_EXACTAS[r2Str]) {
    return TASAS_BCV_HISTORICAS_EXACTAS[r2Str];
  }
  return Math.round((tasaRaw + Number.EPSILON) * 100) / 100;
};

export const calcularMensualidad = (
  clasificacionOrInm: any,
  actividadFull?: string | number,
  cant?: number,
  tasaBCV?: number,
  mmv_mes?: number,
  tipo?: string
) => {
  if (isTerrenoInm(clasificacionOrInm) || (typeof actividadFull === 'string' && isTerrenoInm(actividadFull))) {
    return 0;
  }

  let clasificacion = '';
  let actividad = '';
  let cantidad = 1;
  let tasa = 0;
  let mmv: number | undefined = undefined;
  let esRes = false;

  if (typeof clasificacionOrInm === 'object' && clasificacionOrInm !== null) {
    const inm = clasificacionOrInm;
    clasificacion = inm.clasificacion || inm.Clasificacion || '';
    actividad = inm.actividad_principal || inm.actividad || '';
    cantidad = parseInt(String(inm.cant_inmuebles || inm['Cant Inmuebles'] || 1));
    tasa = typeof actividadFull === 'number' ? actividadFull : (tasaBCV || 0);
    mmv = inm.mmv_mes !== undefined && inm.mmv_mes !== null ? parseFloat(String(inm.mmv_mes)) : undefined;
    esRes = isResidencialInm(inm);
  } else {
    clasificacion = String(clasificacionOrInm || '');
    actividad = String(actividadFull || '');
    cantidad = cant || 1;
    tasa = tasaBCV || 0;
    mmv = mmv_mes;
    esRes = isResidencialInm({ tipo, clasificacion, actividad_principal: actividad });
  }

  if (isTerrenoInm(actividad)) return 0;

  let fo = 1.98;
  if (esRes) {
    // Residencial: F.O. oficial según Tabla "A" (rango 0.22 a 1.06)
    // Si mmv en BD es menor a 0.22 (residuo corrupto como 0.021588) o mayor a 1.50, se calcula con getFO oficial
    if (mmv !== undefined && mmv >= 0.22 && mmv <= 1.50) {
      fo = mmv;
    } else {
      fo = getFO(actividad, true);
    }
  } else {
    // REGLA N/A: un registro "N/A" no tiene actividad propia; su tarifa es la SUMA de sus actividades
    // (que se cobran en sus propios registros). Si no tiene tarifa guardada válida, NO se cobra nada
    // (nunca aplicar el F.O. por defecto 1.98 a un N/A).
    const esNAInm = (actividad.trim().toUpperCase() === 'N/A' || /^(N\/?A|NA|NINGUNA|SIN ACTIVIDAD|-)$/i.test(actividad.trim())) &&
      !(typeof clasificacionOrInm === 'object' && clasificacionOrInm?.es_condominio === true);
    if (esNAInm && !(mmv !== undefined && mmv >= 1.54)) return 0;
    const actNormDesoc = actividad.trim().toUpperCase();
    const esLocalDesocupado = actNormDesoc === 'INMUEBLES Y LOCALES DESOCUPADOS' || actNormDesoc === 'INMUEBLES DESOCUPADOS' || actNormDesoc === 'LOCAL DESOCUPADO';
    // Comercial / Industrial / Institucional:
    // DECISIÓN DEL MUNICIPIO: se cobra SIEMPRE la tarifa guardada en el inmueble (mmv_mes),
    // para que el sistema nunca cambie la tarifa de un usuario por el texto de la actividad.
    // Excepción: cuando la actividad es explícitamente INMUEBLES Y LOCALES DESOCUPADOS, su único F.O. en la Ordenanza es 1.98.
    // Solo si no hay tarifa válida guardada (< 1.54, no existe F.O. comercial menor) se resuelve por ordenanza.
    if (esLocalDesocupado) {
      fo = 1.98;
    } else if (mmv !== undefined && mmv >= 1.54) {
      fo = mmv;
    } else {
      fo = resolverFOComercial(actividad, mmv);
    }
  }

  const far = esRes ? getFAR(actividad) : 0.1280; // FAC = 0.1280 para Comercial/Industrial

  const usarTasa2Dec = typeof clasificacionOrInm === 'object' && clasificacionOrInm?._usarTasa2Dec === true;
  if (tasa > 0) {
    tasa = usarTasa2Dec
      ? Math.round((tasa + Number.EPSILON) * 100) / 100
      : resolverTasaParaCalculoContribuyente(tasa);
  }

  // Fórmulas oficiales Art. 61 de la Ordenanza Municipal de Naguanagua:
  // Residencial: TR = F.O. * 57 * TasaBCV * FAR
  // Comercial:   TC = F.O. * 57 * TasaBCV * FAC (FAC = 0.1280)
  let baseCalculada = 0;
  if (esRes) {
    baseCalculada = fo * 57 * tasa * far;
  } else {
    baseCalculada = fo * 57 * tasa * 0.1280;
  }

  // REGLA CRÍTICA N/A:
  // En las matrices N/A o inmuebles que agrupan locales comerciales, el valor mmv_mes ya representa
  // la sumatoria exacta de las actividades de todos sus locales. Por lo tanto, la cantidad para el cálculo
  // de la mensualidad SIEMPRE debe ser 1 (nunca triplicar ni multiplicar la sumatoria por cant_inmuebles).
  const esNA = (actividad.trim().toUpperCase() === 'N/A' || /^(N\/?A|NA|NINGUNA|SIN ACTIVIDAD|-)$/i.test(actividad.trim())) &&
    !(typeof clasificacionOrInm === 'object' && clasificacionOrInm?.es_condominio === true);
  const esMatrizNAParent = typeof clasificacionOrInm === 'object' && (clasificacionOrInm?.isNAParent || esNA);

  // REGLA CRÍTICA INMUEBLES INDIVIDUALES:
  // Solo los CONDOMINIOS matrices (es_condominio === true) multiplican la tarifa mensual por la cantidad
  // de unidades que agrupan. Cualquier inmueble individual (local comercial, oficina, casa, etc.) representa
  // 1 sola unidad física; su mensualidad SIEMPRE debe ser 1x la tarifa base calculada.
  const esCondominio = typeof clasificacionOrInm === 'object' 
    ? clasificacionOrInm?.es_condominio === true
    : (clasificacion.toLowerCase().includes('condominio') || String(tipo || '').toLowerCase().includes('condominio'));

  const cantidadFinal = esMatrizNAParent ? 1 : (esCondominio ? Math.max(1, cantidad) : 1);

  // Multiplicamos por la cantidad de inmuebles (1 para individuales / NA, cant_inmuebles para condominios)
  return baseCalculada * cantidadFinal;
};

/**
 * Condominios especiales donde los usuarios pueden pagar de forma individual
 * tanto sus meses de aseo como sus multas en el portal y caja, a pesar de pertenecer a condominios:
 * - URB014903: CONDOMINIO CENTRO CRISTAL
 * - URB030783: CONDOMINIO CHIRIKAYEN
 * - URB029866 / URB026866: CONDOMINIO HOSPITAL METROPOLITANO DEL NORTE
 * - URB015503: CENTRO CIENTIFICO METROPOLITANO DEL NORTE
 */
export const CONDOMINIOS_PAGO_INDIVIDUAL = [
  'URB014903', // CONDOMINIO CENTRO CRISTAL
  'URB030783', // CONDOMINIO CHIRIKAYEN
  'URB029866', // CONDOMINIO HOSPITAL METROPOLITANO DEL NORTE
  'URB026866', // ALIAS CONDOMINIO HOSPITAL METROPOLITANO DEL NORTE
  'URB015503', // CENTRO CIENTIFICO METROPOLITANO DEL NORTE
];

export const isCondominioPagoIndividual = (itemOrCode: any): boolean => {
  if (!itemOrCode) return false;
  let code = '';
  if (typeof itemOrCode === 'string') {
    code = itemOrCode;
  } else {
    // Si es la fila matriz del condominio en sí (es_condominio === true y sin condominio_padre_id), no es una unidad hija
    if (itemOrCode.es_condominio === true && !itemOrCode.condominio_padre_id) {
      return false;
    }
    code = itemOrCode.condominio_padre_id || itemOrCode.padre_id || itemOrCode.inmueble || itemOrCode.cod_cont || '';
  }
  const cleanCode = String(code || '').trim().toUpperCase();
  return CONDOMINIOS_PAGO_INDIVIDUAL.includes(cleanCode);
};

/**
 * Determina si las multas están totalmente exoneradas para un inmueble.
 */
export const isExoneradoTotalMultas = (notasOrInm?: any): boolean => {
  if (!notasOrInm) return false;
  if (typeof notasOrInm === 'object' && notasOrInm !== null) {
    if (isTerrenoInm(notasOrInm)) return true;
    notasOrInm = notasOrInm.notas;
  }
  if (!notasOrInm || typeof notasOrInm !== 'string') return false;
  const upper = notasOrInm.toUpperCase();
  if (upper.includes('TERRENO')) return true;
  return (
    upper.includes('CASO ESPECIAL: EXONERADO') ||
    upper.includes('EXONERADO SEGUN GACETA') ||
    upper.includes('EXONERADO SEGUN ORDENANZA') ||
    upper.includes('EXONERACION TOTAL') ||
    upper.includes('EXONERADO TOTAL') ||
    upper.includes('SIN MULTAS') ||
    upper.includes('SIN MULTA')
  );
};

/**
 * Determina si una fecha o clave de período corresponde al mes de Septiembre 2026 (2026-09).
 */
export const isSeptiembre2026 = (dateOrMonthKey?: string | Date | null): boolean => {
  if (!dateOrMonthKey) return false;
  if (dateOrMonthKey instanceof Date) {
    if (isNaN(dateOrMonthKey.getTime())) return false;
    if (dateOrMonthKey.getUTCHours() === 0 && dateOrMonthKey.getUTCMinutes() === 0) {
      return dateOrMonthKey.getUTCFullYear() === 2026 && dateOrMonthKey.getUTCMonth() === 8;
    }
    return dateOrMonthKey.getFullYear() === 2026 && dateOrMonthKey.getMonth() === 8;
  }
  if (typeof dateOrMonthKey === 'string') {
    const s = dateOrMonthKey.trim();
    const mStart = s.match(/^(\d{4})-(\d{2})/);
    if (mStart) return Number(mStart[1]) === 2026 && Number(mStart[2]) - 1 === 8;
    if (/^09-2026/.test(s)) return true;
    const match = s.match(/(\d{4})-(\d{2})/);
    if (match) return Number(match[1]) === 2026 && Number(match[2]) - 1 === 8;
    const d = new Date(s);
    if (!isNaN(d.getTime())) {
      if (d.getUTCHours() === 0 && d.getUTCMinutes() === 0) {
        return d.getUTCFullYear() === 2026 && d.getUTCMonth() === 8;
      }
      return d.getFullYear() === 2026 && d.getMonth() === 8;
    }
  }
  return false;
};

/**
 * Determina si la multa de un mes específico (YYYY-MM o Date) está exonerada.
 */
export const isMesExoneradoMulta = (notasOrInm?: any, dateOrMonthKey?: string | Date | null, omitirSeptiembre?: boolean): boolean => {
  if (omitirSeptiembre && isSeptiembre2026(dateOrMonthKey)) return true;
  if (!notasOrInm) return false;
  if (typeof notasOrInm === 'object' && notasOrInm !== null) {
    if (isTerrenoInm(notasOrInm)) return true;
    notasOrInm = notasOrInm.notas;
  }
  if (isExoneradoTotalMultas(notasOrInm)) return true;
  if (!dateOrMonthKey) return false;

  let key = '';
  if (dateOrMonthKey instanceof Date) {
    if (isNaN(dateOrMonthKey.getTime())) return false;
    const useUtc = dateOrMonthKey.getUTCHours() === 0 && dateOrMonthKey.getUTCMinutes() === 0;
    const y = useUtc ? dateOrMonthKey.getUTCFullYear() : dateOrMonthKey.getFullYear();
    const m = String((useUtc ? dateOrMonthKey.getUTCMonth() : dateOrMonthKey.getMonth()) + 1).padStart(2, '0');
    key = `${y}-${m}`;
  } else if (typeof dateOrMonthKey === 'string') {
    const s = dateOrMonthKey.trim();
    const mStart = s.match(/^(\d{4})-(\d{2})/);
    if (mStart) {
      const y = Number(mStart[1]);
      const m = String((Number(mStart[2]) - 1) + 1).padStart(2, '0');
      key = `${y}-${m}`;
    } else {
      const match = s.match(/(\d{4})-(\d{2})/);
      if (match) {
        key = `${match[1]}-${match[2]}`;
      } else {
        const d = new Date(s);
        if (!isNaN(d.getTime())) {
          const useUtc = d.getUTCHours() === 0 && d.getUTCMinutes() === 0;
          const y = useUtc ? d.getUTCFullYear() : d.getFullYear();
          const m = String((useUtc ? d.getUTCMonth() : d.getMonth()) + 1).padStart(2, '0');
          key = `${y}-${m}`;
        } else {
          key = s;
        }
      }
    }
  }

  if (!key) return false;
  const strNotas = String(notasOrInm);
  if (strNotas.toUpperCase().includes(`[EXONERADO:${key}]`)) return true;
  if (strNotas.includes('periodos_custom')) {
    try {
      const parsed = JSON.parse(strNotas);
      const pc = parsed?.periodos_custom?.[key];
      if (pc && (pc.exonerar_multa === true || pc.lleva_multa === false)) return true;
    } catch {}
  }
  return false;
};

/**
 * Cuenta la cantidad de meses individuales que han sido exonerados con tag [EXONERADO:YYYY-MM].
 */
export const getMesesExoneradosCount = (notas?: string | null): number => {
  if (!notas) return 0;
  const setKeys = new Set<string>();
  const matches = (notas.toUpperCase()).match(/\[EXONERADO:(\d{4}-\d{2})\]/g) || [];
  for (const m of matches) {
    const k = m.replace(/\[EXONERADO:|\]/g, '');
    if (k) setKeys.add(k);
  }
  if (notas.includes('periodos_custom')) {
    try {
      const parsed = JSON.parse(notas);
      if (parsed?.periodos_custom && typeof parsed.periodos_custom === 'object') {
        for (const [k, v] of Object.entries(parsed.periodos_custom) as [string, any][]) {
          if (v && (v.exonerar_multa === true || v.lleva_multa === false)) setKeys.add(k);
        }
      }
    } catch {}
  }
  return setKeys.size;
};

/**
 * Limpia y normaliza la descripción de una actividad o inmueble para Estados de Cuenta:
 * Elimina completamente clasificaciones como (ALTA), (MEDIA), (BAJA), zonas (ZONA A, B, C, D),
 * sufijos como CASA A, B y términos de "Residencial" / "Comercial".
 */
export const cleanClasificacionActividad = (str?: string | null): string => {
  if (!str) return '';
  let cleaned = str
    // Quitar tags entre corchetes tipo [hijo_de:...] o [condominio] o [hijo]
    .replace(/\[[^\]]+\]/g, '')
    // Quitar etiquetas de Padre en SIGYR
    .replace(/Padre en SIGYR:\s*[A-Z0-9_-]+/gi, '')
    // Quitar zonas entre paréntesis: (ZONA A), (ZONA B), (ZONA C), (ZONA D), (ZONA 1), (A), (B), (C), (D)
    .replace(/\s*\((ZONA\s+[A-Z0-9]+|[A-D])\)/gi, '')
    // Quitar niveles entre paréntesis: (ALTA), (MEDIA), (BAJA), (RESIDENCIAL), (COMERCIAL)
    .replace(/\s*\((ALTA|MEDIA|BAJA|RESIDENCIAL|COMERCIAL)\)/gi, '')
    // Quitar palabras de nivel si van con guión o sueltas: - ALTA, - MEDIA, - BAJA
    .replace(/\s*-\s*(ALTA|MEDIA|BAJA)\b/gi, '')
    .replace(/\b(ALTA|MEDIA|BAJA)\b/gi, '')
    // Quitar ZONA A, ZONA B, ZONA C, ZONA D aunque no tengan paréntesis: "CASA ZONA A", "QUINTA ZONA B"
    .replace(/\bZONA\s+[A-D]\b/gi, '')
    // Quitar sufijos tipo "CASA A", "CASA B", "QUINTA A", "APARTAMENTO B", "TOWNHOUSE C"
    .replace(/\b(CASA|QUINTA|APARTAMENTO|TOWNHOUSE)\s+([A-D])\b/gi, '$1')
    .replace(/\s+-\s+[A-D]\b/gi, '')
    // Quitar términos de tipo/uso: "USO RESIDENCIAL", "USO COMERCIAL", "LOCAL COMERCIAL", "ACTIVIDAD COMERCIAL", "INMUEBLE RESIDENCIAL"
    .replace(/\b(USO\s+RESIDENCIAL|USO\s+COMERCIAL|ACTIVIDAD\s+COMERCIAL|LOCAL\s+COMERCIAL|INMUEBLE\s+RESIDENCIAL)\b/gi, '')
    // Quitar palabras sueltas RESIDENCIAL, RESIDENCIALES, COMERCIAL, COMERCIALES
    .replace(/\b(RESIDENCIALES|RESIDENCIAL|COMERCIALES|COMERCIAL)\b/gi, '')
    // Limpiar espacios dobles y signos residuales al inicio/fin
    .replace(/\s{2,}/g, ' ')
    .replace(/^[-\s,./]+|[-\s,./]+$/g, '')
    .trim();

  return cleaned || 'Servicio de Aseo Urbano';
};

/**
 * Extrae el Nivel (ALTA, MEDIA, BAJA, ESPECIAL) o la Zona (ZONA A, B, C, D)
 * a partir de la descripción de la actividad o inmueble.
 */
export const extractNivelZona = (str?: string | null): { nivel: string | null; zona: string | null } => {
  if (!str) return { nivel: null, zona: null };
  const upper = str.toUpperCase();

  // 1. Extraer Zona (para Residencial / Zonas Catastrales)
  let zona: string | null = null;
  const matchZona = upper.match(/\b(ZONA\s+[A-E0-9]+)\b/) || upper.match(/\((ZONA\s+[A-E0-9]+)\)/);
  if (matchZona) {
    zona = matchZona[1];
  } else {
    const matchSimple = upper.match(/\b(CASA|APARTAMENTO|QUINTA|TOWNHOUSE)\s*\(?([A-D])\)?/);
    if (matchSimple) {
      zona = `ZONA ${matchSimple[2]}`;
    }
  }

  // 2. Extraer Nivel (para Comercial / Industrial / Actividades Económicas)
  let nivel: string | null = null;
  const matchNivel = upper.match(/\b(ALTA|MEDIA|BAJA|ESPECIAL)\b/);
  if (matchNivel) {
    nivel = matchNivel[1];
  }

  return { nivel, zona };
};

const MESES_NOMBRES_ES: Record<string, number> = {
  ENERO: 1,
  FEBRERO: 2,
  MARZO: 3,
  ABRIL: 4,
  MAYO: 5,
  JUNIO: 6,
  JULIO: 7,
  AGOSTO: 8,
  SEPTIEMBRE: 9,
  SETIEMBRE: 9,
  OCTUBRE: 10,
  NOVIEMBRE: 11,
  DICIEMBRE: 12,
};

const extraerPeriodosDeTextoLibre = (texto?: string | null): string[] => {
  if (!texto) return [];
  const s = String(texto).toUpperCase();
  const out = new Set<string>();

  // 1. Rango explícito: DESDE <MES> [DE] <AÑO> HASTA <MES> [DE] <AÑO>
  const regexRango = /DESDE\s+(ENERO|FEBRERO|MARZO|ABRIL|MAYO|JUNIO|JULIO|AGOSTO|SEPTIEMBRE|SETIEMBRE|OCTUBRE|NOVIEMBRE|DICIEMBRE)\s+(?:DE\s+)?(20\d{2})\s+(?:HASTA|A)\s+(ENERO|FEBRERO|MARZO|ABRIL|MAYO|JUNIO|JULIO|AGOSTO|SEPTIEMBRE|SETIEMBRE|OCTUBRE|NOVIEMBRE|DICIEMBRE)\s+(?:DE\s+)?(20\d{2})/g;
  let mRango: RegExpExecArray | null;
  while ((mRango = regexRango.exec(s)) !== null) {
    const m1 = MESES_NOMBRES_ES[mRango[1]];
    const y1 = parseInt(mRango[2], 10);
    const m2 = MESES_NOMBRES_ES[mRango[3]];
    const y2 = parseInt(mRango[4], 10);
    if (m1 && m2 && y1 && y2) {
      let cy = y1;
      let cm = m1;
      let safety = 0;
      while ((cy < y2 || (cy === y2 && cm <= m2)) && safety < 60) {
        out.add(`${cy}-${String(cm).padStart(2, '0')}`);
        cm++;
        if (cm > 12) {
          cm = 1;
          cy++;
        }
        safety++;
      }
    }
  }

  // 2. Menciones individuales: <MES> [DE] <AÑO> (ignorando si es solo multa aislada sin base imponible)
  const regexMes = /\b(ENERO|FEBRERO|MARZO|ABRIL|MAYO|JUNIO|JULIO|AGOSTO|SEPTIEMBRE|SETIEMBRE|OCTUBRE|NOVIEMBRE|DICIEMBRE)\s+(?:DE\s+)?(20\d{2})\b/g;
  let mMes: RegExpExecArray | null;
  while ((mMes = regexMes.exec(s)) !== null) {
    const mm = MESES_NOMBRES_ES[mMes[1]];
    const yy = parseInt(mMes[2], 10);
    if (mm && yy) {
      out.add(`${yy}-${String(mm).padStart(2, '0')}`);
    }
  }

  return Array.from(out);
};

/**
 * Extrae el conjunto de períodos YYYY-MM ya pagados a partir de:
 * - Un mapa `porPeriodo` devuelto por `/api/admin/multas/verificar-pagos`, o
 * - Un arreglo de filas de `pagos_reportados`.
 */
export const extraerPeriodosPagadosDePagos = (pagosInfo?: any, codigoInmueble?: string | null): Set<string> => {
  const paid = new Set<string>();
  if (!pagosInfo) return paid;
  const targetCode = String(codigoInmueble || '').trim().toUpperCase();

  // Caso 1: Mapa Record<string, { tipo?: string }>
  if (!Array.isArray(pagosInfo) && typeof pagosInfo === 'object') {
    for (const [k, val] of Object.entries(pagosInfo)) {
      if (!/^\d{4}-\d{2}$/.test(k)) continue;
      if (val && typeof val === 'object') {
        const tipo = String((val as any).tipo || '').toUpperCase();
        if (!tipo || tipo === 'MES' || tipo === 'MES_CON_MULTA') {
          paid.add(k);
        }
      } else if (val) {
        paid.add(k);
      }
    }
    return paid;
  }

  // Caso 2: Arreglo de pagos_reportados
  if (Array.isArray(pagosInfo)) {
    for (const p of pagosInfo) {
      if (!p) continue;
      const st = String(p.estado || '').trim().toLowerCase();
      if (st && st !== 'aprobado' && st !== 'conciliado' && st !== 'procesado') continue;
      const det = typeof p.detalles === 'string'
        ? (() => { try { return JSON.parse(p.detalles); } catch { return {}; } })()
        : (p.detalles || {});
      if (det?.anulado || det?.factura_digital?.anulada || det?.factura_anulada) continue;
      if (det?.es_abono === true && det?.abono_completado !== true) continue;

      // Si hay un código de inmueble objetivo y el pago especifica explícitamente otro código distinto, omitir
      if (targetCode) {
        const codesEnPago = new Set<string>();
        [det?.cod_inmueble, det?.codigo_inmueble, det?.inmueble, p.cod_inmueble, p.inmueble].forEach((c: any) => {
          if (c) codesEnPago.add(String(c).trim().toUpperCase());
        });
        if (Array.isArray(det?.recibos)) {
          det.recibos.forEach((r: any) => {
            const m = String(r || '').toUpperCase().match(/(URB\d+|AURI\d+)/);
            if (m?.[1]) codesEnPago.add(m[1]);
          });
        }
        if (Array.isArray(det?.deuda_previa)) {
          det.deuda_previa.forEach((dp: any) => {
            if (dp?.inmueble) codesEnPago.add(String(dp.inmueble).trim().toUpperCase());
          });
        }
        if (codesEnPago.size > 0 && !codesEnPago.has(targetCode)) continue;
      }

      if (p.concepto) {
        extraerPeriodosDeTextoLibre(p.concepto).forEach(k => paid.add(k));
      }
      if (det?.periodo) {
        extraerPeriodosDeTextoLibre(det.periodo).forEach(k => paid.add(k));
      }
      if (Array.isArray(det?.periodos_pagados)) {
        det.periodos_pagados.forEach((per: any) => {
          const sp = String(per || '').trim();
          if (/^\d{4}-\d{2}$/.test(sp)) paid.add(sp);
          else extraerPeriodosDeTextoLibre(sp).forEach(k => paid.add(k));
        });
      }
      if (Array.isArray(det?.recibo_caja)) {
        det.recibo_caja.forEach((rc: any) => {
          if (rc?.periodo) extraerPeriodosDeTextoLibre(rc.periodo).forEach(k => paid.add(k));
          if (Array.isArray(rc?.conceptos)) {
            rc.conceptos.forEach((c: any) => {
              const desc = String(c?.descripcion || '');
              if (/ASEO\s+URBANO/i.test(desc) && !/SOLO\s+MULTA/i.test(desc)) {
                extraerPeriodosDeTextoLibre(desc).forEach(k => paid.add(k));
              }
            });
          }
        });
      }
    }
  }

  return paid;
};

/**
 * Extrae la lista explícita de períodos pendientes guardada en `inm.notas` por el modal de Ajustar Deuda
 * (`[PERIODOS_PENDIENTES:2025-11,2025-12,...]`) o desde `periodos_custom`.
 */
export const extraerPeriodosPendientesDeNotas = (notas?: any): string[] | null => {
  if (!notas) return null;
  const s = typeof notas === 'string' ? notas : JSON.stringify(notas);

  // Tomar la última etiqueta [PERIODOS_PENDIENTES:...] registrada en las notas
  const regex = /\[PERIODOS_PENDIENTES:([^\]]+)\]/gi;
  let match: RegExpExecArray | null;
  let lastRaw: string | null = null;
  while ((match = regex.exec(s)) !== null) {
    lastRaw = match[1];
  }
  if (lastRaw !== null) {
    const keys = Array.from(
      new Set(
        lastRaw
          .split(',')
          .map(k => k.trim())
          .filter(k => /^\d{4}-\d{2}$/.test(k))
      )
    ).sort();
    return keys;
  }

  if (s.includes('periodos_custom')) {
    try {
      const parsed = typeof notas === 'object' ? notas : JSON.parse(s);
      if (parsed?.periodos_custom && typeof parsed.periodos_custom === 'object') {
        const keys = Object.keys(parsed.periodos_custom)
          .filter(k => /^\d{4}-\d{2}$/.test(k))
          .sort();
        if (keys.length > 0) return keys;
      }
    } catch {}
  }

  return null;
};

/**
 * Extrae los períodos explícitamente excluidos/desmarcados en Ajustar Deuda (`[PERIODOS_EXCLUIDOS:2026-07,2026-08,...]`).
 */
export const extraerPeriodosExcluidosDeNotas = (notas?: any): Set<string> => {
  const excl = new Set<string>();
  if (!notas) return excl;
  const s = typeof notas === 'string' ? notas : JSON.stringify(notas);
  const regex = /\[PERIODOS_EXCLUIDOS:([^\]]+)\]/gi;
  let match: RegExpExecArray | null;
  let lastRaw: string | null = null;
  while ((match = regex.exec(s)) !== null) {
    lastRaw = match[1];
  }
  if (lastRaw) {
    lastRaw
      .split(',')
      .map(k => k.trim())
      .filter(k => /^\d{4}-\d{2}$/.test(k))
      .forEach(k => excl.add(k));
  }
  return excl;
};

/**
 * Resuelve la lista exacta y ordenada (ascendente) de períodos `YYYY-MM` pendientes de un inmueble,
 * respetando:
 * 1) Los períodos específicos seleccionados en Ajustar Deuda (`[PERIODOS_PENDIENTES:...]`),
 * 2) Los períodos desmarcados/excluidos (`[PERIODOS_EXCLUIDOS:...]`), y
 * 3) Los períodos que ya figuran como pagados en `pagos_reportados` / `porPeriodo`.
 */
export const resolverPeriodosPendientesInmueble = (
  inm: any,
  numMesesOverride?: number,
  _pagosInfo?: any,
  hoy: Date = new Date()
): string[] => {
  const numMeses = Math.max(
    0,
    numMesesOverride !== undefined
      ? numMesesOverride
      : parseInt(String(inm?.meses_deuda ?? 0), 10) || 0
  );
  if (numMeses <= 0) return [];

  const excluidos = extraerPeriodosExcluidosDeNotas(inm?.notas);

  const guardados = extraerPeriodosPendientesDeNotas(inm?.notas);
  if (guardados && guardados.length > 0) {
    const vigentes = guardados.filter(k => !excluidos.has(k));
    if (vigentes.length === numMeses) return vigentes;
    if (vigentes.length > numMeses) {
      // Si pagó meses en Caja después del ajuste, conservar los `numMeses` más recientes pendientes
      return vigentes.slice(-numMeses);
    }
    // Si vigentes.length < numMeses (ej. se sumó un nuevo mes de facturación), completar con meses no excluidos
    const setVig = new Set(vigentes);
    let y = hoy.getFullYear();
    let m0 = hoy.getMonth();
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Caracas',
        year: 'numeric',
        month: 'numeric',
      }).formatToParts(hoy);
      const py = parseInt(parts.find(p => p.type === 'year')?.value || '0', 10);
      const pm = parseInt(parts.find(p => p.type === 'month')?.value || '0', 10);
      if (py > 2000 && pm >= 1 && pm <= 12) {
        y = py;
        m0 = pm - 1;
      }
    } catch {}
    let step = 1;
    while (setVig.size < numMeses && step <= 240) {
      const d = new Date(y, m0 - step, 1, 12, 0, 0);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      if (!excluidos.has(key) && !setVig.has(key)) {
        setVig.add(key);
      }
      step++;
    }
    return Array.from(setVig).sort();
  }

  // Sin [PERIODOS_PENDIENTES:...]: retroceder desde el último mes vencido saltando meses explícitamente excluidos en notas o ya pagados
  let y = hoy.getFullYear();
  let m0 = hoy.getMonth();
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Caracas',
      year: 'numeric',
      month: 'numeric',
    }).formatToParts(hoy);
    const py = parseInt(parts.find(p => p.type === 'year')?.value || '0', 10);
    const pm = parseInt(parts.find(p => p.type === 'month')?.value || '0', 10);
    if (py > 2000 && pm >= 1 && pm <= 12) {
      y = py;
      m0 = pm - 1;
    }
  } catch {}

  const result: string[] = [];
  let step = 1;
  const maxStep = Math.max(240, numMeses + excluidos.size + 24);
  while (result.length < numMeses && step <= maxStep) {
    const d = new Date(y, m0 - step, 1, 12, 0, 0);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    if (!excluidos.has(key)) {
      result.push(key);
    }
    step++;
  }
  return result.sort();
};

/**
 * Devuelve las fechas ISO (`YYYY-MM-01T16:00:00.000Z`) correspondientes a `resolverPeriodosPendientesInmueble`.
 */
export const fechasIsoPeriodosPendientesInmueble = (
  inm: any,
  numMesesOverride?: number,
  pagosInfo?: any,
  hoy: Date = new Date()
): string[] => {
  const keys = resolverPeriodosPendientesInmueble(inm, numMesesOverride, pagosInfo, hoy);
  return keys.map(k => {
    const [yr, mo] = k.split('-').map(n => parseInt(n, 10));
    return new Date(yr, (mo || 1) - 1, 1, 12, 0, 0).toISOString();
  });
};

/**
 * Actualiza de forma determinística la etiqueta `[PERIODOS_PENDIENTES:...]` en `inmuebles.notas`
 * tras un pago parcial o total de meses históricos (`RECIB-HIST-<COD>-M<k>`):
 * - Si `nuevoMeses <= 0`, elimina cualquier etiqueta `[PERIODOS_PENDIENTES:...]` para que no queden períodos viejos.
 * - Si `nuevoMeses > 0` y el inmueble tenía `[PERIODOS_PENDIENTES:...]`, conserva exactamente los meses NO pagados.
 */
export const actualizarNotasPeriodosTrasPago = (
  notas: any,
  inm: any,
  numMesesAntes: number,
  nuevoMeses: number,
  refsPagadas: string[] = [],
  hoy: Date = new Date()
): string | undefined => {
  if (!notas || typeof notas !== 'string' || !notas.includes('[PERIODOS_PENDIENTES:')) {
    return undefined;
  }
  const baseLimpia = notas.replace(/\s*\[PERIODOS_PENDIENTES:[^\]]*\]/gi, '').trim();
  if (nuevoMeses <= 0) {
    return baseLimpia;
  }
  const activosAntes = resolverPeriodosPendientesInmueble(inm, Math.max(1, numMesesAntes), undefined, hoy);
  const pagados = new Set<string>();
  for (const r of refsPagadas) {
    const str = String(r || '').trim();
    if (/^\d{4}-\d{2}$/.test(str)) {
      pagados.add(str);
      continue;
    }
    const m = str.match(/^RECIB-HIST-.+-M(\d+)$/i);
    if (m) {
      const idx = parseInt(m[1], 10) - 1;
      if (idx >= 0 && idx < activosAntes.length) {
        pagados.add(activosAntes[idx]);
      }
    }
  }
  let restantes = activosAntes.filter(p => !pagados.has(p));
  if (restantes.length > nuevoMeses) {
    restantes = restantes.slice(-nuevoMeses);
  } else if (restantes.length < nuevoMeses && activosAntes.length >= nuevoMeses) {
    restantes = activosAntes.slice(-nuevoMeses);
  }
  if (restantes.length === 0) return baseLimpia;
  return baseLimpia ? `${baseLimpia}\n[PERIODOS_PENDIENTES:${restantes.join(',')}]` : `[PERIODOS_PENDIENTES:${restantes.join(',')}]`;
};

export { calcularDeudaInmueble } from './deudaMensual';



