/**
 * Parsea de forma segura montos en formato venezolano ("15.046,84"),
 * formato internacional ("15046.84") o coma decimal simple ("15046,84"),
 * evitando el error de truncamiento 1000x de `parseFloat(s.replace(',', '.'))`.
 */
export function parseMontoVE(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (v === null || v === undefined) return 0;
  const s = String(v).trim().replace(/^Bs\.?\s*/i, '').trim();
  if (!s) return 0;
  if (s.includes(',') && s.includes('.')) {
    const normalized =
      s.lastIndexOf(',') > s.lastIndexOf('.')
        ? s.replace(/\./g, '').replace(',', '.')
        : s.replace(/,/g, '');
    const n = parseFloat(normalized);
    return Number.isFinite(n) ? n : 0;
  }
  if (s.includes(',')) {
    const n = parseFloat(s.replace(',', '.'));
    return Number.isFinite(n) ? n : 0;
  }
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
}
