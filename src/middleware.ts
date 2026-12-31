import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

// Corte exacto: 12:00 a. m. del 31/12/2026 hora de Venezuela (UTC-4) = 2026-12-31T04:00:00.000Z
const SYSTEM_PAUSE_UTC_MS = Date.parse('2026-12-31T04:00:00.000Z');

const PAUSED_HTML = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>IAMEC Naguanagua — Plataforma Suspendida</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: linear-gradient(135deg, #0b1f17 0%, #103828 100%);
      color: #f8fafc;
    }
    .card {
      width: 100%;
      max-width: 540px;
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 18px;
      padding: 36px 28px;
      text-align: center;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.35);
      backdrop-filter: blur(10px);
    }
    .badge {
      display: inline-block;
      padding: 6px 14px;
      border-radius: 999px;
      background: rgba(245, 158, 11, 0.18);
      border: 1px solid rgba(245, 158, 11, 0.45);
      color: #fcd34d;
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      margin-bottom: 18px;
    }
    h1 {
      font-size: 24px;
      line-height: 1.25;
      font-weight: 700;
      margin-bottom: 12px;
      color: #ffffff;
    }
    p {
      font-size: 15px;
      line-height: 1.6;
      color: #cbd5e1;
    }
    .org {
      margin-top: 22px;
      padding-top: 16px;
      border-top: 1px solid rgba(255, 255, 255, 0.12);
      font-size: 12px;
      color: #94a3b8;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge">Servicio Pausado</div>
    <h1>Plataforma Temporalmente Suspendida</h1>
    <p>
      Todos los portales y servicios en l&iacute;nea de IAMEC Naguanagua (Soy Contribuyente,
      Soy Funcionario, Presidencia y m&oacute;dulos operativos) se encuentran pausados en este momento.
    </p>
    <div class="org">Instituto Aut&oacute;nomo Municipal de Ecosocialismo de Naguanagua (IAMEC)</div>
  </main>
</body>
</html>`;

/**
 * Middleware — Permite navegación fluida entre todos los módulos del sistema
 * y ejecuta la pausa programada a partir de las 12:00 a. m. hora de Venezuela.
 */
export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (Date.now() >= SYSTEM_PAUSE_UTC_MS) {
    const noCacheHeaders = {
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      Pragma: 'no-cache',
      Expires: '0',
    };
    const accept = request.headers.get('accept') || '';
    if (pathname.startsWith('/api/') || (accept.includes('application/json') && !accept.includes('text/html'))) {
      return NextResponse.json(
        { ok: false, paused: true, message: 'Sistema temporalmente suspendido.' },
        { status: 503, headers: noCacheHeaders }
      );
    }
    return new NextResponse(PAUSED_HTML, {
      status: 503,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        ...noCacheHeaders,
      },
    });
  }

  // Redirigir rutas heredadas del sistema anterior (SIGYR) hacia el nuevo portal
  if (
    pathname === '/auth/login' ||
    pathname === '/user/login' ||
    pathname === '/contribuyente' ||
    pathname === '/contribuyentes/login'
  ) {
    const url = request.nextUrl.clone();
    url.pathname = '/portal/login';
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|logos|images|manifest.json).*)'],
};
