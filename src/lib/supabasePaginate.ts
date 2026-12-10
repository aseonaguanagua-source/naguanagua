/**
 * Paginador seguro para consultas Supabase/PostgREST (donde max_rows = 1000).
 *
 * - Si el resultado tiene < 1000 filas, hace UNA sola consulta (cero latencia extra).
 * - Si supera 1000 filas, continúa por bloques de 1000 con reintentos automáticos
 *   (evita cortes silenciosos por `.limit(>1000)` o `if (error) break`).
 * - Deduplica por `id` si las filas tienen campo `id`.
 */
export async function fetchAllPaginated<T = any>(
  buildQuery: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>,
  opts?: {
    pageSize?: number;
    maxPages?: number;
    maxRetries?: number;
    throwOnError?: boolean;
  }
): Promise<T[]> {
  const pageSize = Math.min(1000, Math.max(1, opts?.pageSize ?? 1000));
  const maxPages = Math.max(1, opts?.maxPages ?? 50);
  const maxRetries = Math.max(1, opts?.maxRetries ?? 3);
  const throwOnError = opts?.throwOnError ?? false;

  const out: T[] = [];
  const seenIds = new Set<string>();

  for (let page = 0; page < maxPages; page++) {
    const from = page * pageSize;
    const to = from + pageSize - 1;
    let chunk: T[] | null = null;
    let lastError: any = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const res = await buildQuery(from, to);
        if (!res.error) {
          chunk = res.data || [];
          lastError = null;
          break;
        }
        lastError = res.error;
      } catch (err) {
        lastError = err;
      }
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 350 * attempt));
      }
    }

    if (lastError) {
      if (throwOnError) {
        throw new Error(
          `Error cargando bloque ${page + 1} (${from}-${to}): ${lastError?.message || String(lastError)}`
        );
      }
      console.error(`[fetchAllPaginated] Error en bloque ${page + 1} (${from}-${to}):`, lastError);
      break;
    }

    if (!chunk || chunk.length === 0) break;

    for (const row of chunk) {
      const id = (row as any)?.id;
      if (id !== undefined && id !== null) {
        const key = String(id);
        if (seenIds.has(key)) continue;
        seenIds.add(key);
      }
      out.push(row);
    }

    if (chunk.length < pageSize) break;
  }

  return out;
}
