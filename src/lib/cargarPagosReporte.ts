/**
 * Cargador determinístico y completo de pagos_reportados para Reportes.
 *
 * Evita los 3 problemas que causaban variaciones minuto a minuto en Conciliación y Cuadre:
 * 1. Timeouts del rol anon de Supabase descargando ~76 MB con base64 en el navegador.
 * 2. Cortes silenciosos (`if (error) break;`) que generaban Excels incompletos con menos monto.
 * 3. Corrimiento de OFFSET por `ORDER BY created_at DESC` mientras cajeros registran pagos en vivo.
 *
 * Usa el endpoint servidor `/api/admin/reportes/pagos` con keyset pagination (`id ASC`),
 * reintentos automáticos, deduplicación por `id` y validación estricta de integridad.
 */

export async function cargarPagosReporteCompleto(): Promise<any[]> {
  const byId = new Map<string, any>();
  let cursor = '';
  let expectedTotal: number | null = null;
  let pageNum = 0;
  const PAGE_SIZE = 1000;
  const MAX_RETRIES = 4;

  while (true) {
    pageNum += 1;
    const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (cursor) params.set('cursor', cursor);
    if (pageNum === 1) params.set('includeCount', '1');

    let payload: any = null;
    let lastError: any = null;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        const res = await fetch(`/api/admin/reportes/pagos?${params.toString()}`, {
          cache: 'no-store',
        });
        if (!res.ok) {
          const txt = await res.text().catch(() => '');
          throw new Error(`HTTP ${res.status} en página ${pageNum}: ${txt.slice(0, 160)}`);
        }
        payload = await res.json();
        if (payload?.error) {
          throw new Error(String(payload.error));
        }
        break;
      } catch (err) {
        lastError = err;
        if (attempt < MAX_RETRIES) {
          await new Promise((r) => setTimeout(r, 600 * attempt));
        }
      }
    }

    if (!payload) {
      throw new Error(
        `No se pudo completar la descarga íntegra de pagos (falló lote ${pageNum} tras ${MAX_RETRIES} intentos): ${lastError?.message || 'Error de red'}`
      );
    }

    if (pageNum === 1 && typeof payload.totalCount === 'number') {
      expectedTotal = payload.totalCount;
    }

    const rows: any[] = Array.isArray(payload.rows) ? payload.rows : [];
    for (const row of rows) {
      if (row && row.id != null) {
        byId.set(String(row.id), row);
      }
    }

    if (!payload.hasMore || !payload.nextCursor || rows.length === 0) {
      break;
    }
    if (payload.nextCursor === cursor) {
      break;
    }
    cursor = String(payload.nextCursor);
  }

  const all = Array.from(byId.values());

  // Validación estricta: si faltan registros significativos frente al conteo exacto de BD,
  // abortar antes de generar un Excel incompleto con montos menores.
  if (expectedTotal !== null && expectedTotal > 0 && all.length < expectedTotal - 20) {
    throw new Error(
      `Descarga incompleta detectada (${all.length} de ${expectedTotal} registros). Por favor intente nuevamente para evitar montos incompletos.`
    );
  }

  // Ordenar en memoria por created_at descendente (con desempate por id) para mantener compatibilidad total con vistas existentes
  all.sort((a, b) => {
    const ta = new Date(a?.created_at || 0).getTime();
    const tb = new Date(b?.created_at || 0).getTime();
    if (tb !== ta) return tb - ta;
    return String(b?.id || '').localeCompare(String(a?.id || ''));
  });

  return all;
}
