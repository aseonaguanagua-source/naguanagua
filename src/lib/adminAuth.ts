import type { NextRequest } from 'next/server';

/**
 * Validación de origen/sesión para endpoints administrativos.
 * Verifica que las peticiones mutantes provengan del mismo dominio (anti-CSRF)
 * o incluyan un secreto interno válido cuando se llaman desde cron/servicios.
 */
export function isTrustedAdminOrigin(req: NextRequest): boolean {
  const authHeader = req.headers.get('authorization') || '';
  const cronSecret = process.env.CRON_SECRET || '';
  if (cronSecret && authHeader === `Bearer ${cronSecret}`) return true;

  const host = (req.headers.get('host') || '').toLowerCase();
  const origin = (req.headers.get('origin') || '').toLowerCase();
  const referer = (req.headers.get('referer') || '').toLowerCase();

  if (!origin && !referer) return true; // llamadas internas/server-side
  if (origin && host && origin.includes(host)) return true;
  if (referer && host && referer.includes(host)) return true;
  return false;
}
