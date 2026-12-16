'use client';
import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { Eye, EyeOff, Mail, Phone, Key } from 'lucide-react';
import { PORTAL_EN_MANTENIMIENTO, MENSAJE_MANTENIMIENTO_PORTAL } from '@/lib/portalConfig';

export default function PortalLogin() {
  const router = useRouter();
  const [docType, setDocType] = useState('V');
  const [docNum, setDocNum] = useState('');
  const [clave, setClave] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  
  // Setup state
  const [isSetupMode, setIsSetupMode] = useState(false);
  const [correo, setCorreo] = useState('');
  const [telefono, setTelefono] = useState('');
  const [confirmClave, setConfirmClave] = useState('');

  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');

  const [devMode, setDevMode] = useState(false);
  const [isMobileApp, setIsMobileApp] = useState(false);
  const [showSplash, setShowSplash] = useState(false);
  // Interruptor GLOBAL (system_config). Arranca en el valor por defecto hasta leer el servidor.
  const [enMantenimiento, setEnMantenimiento] = useState<boolean>(false);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const searchParams = new URLSearchParams(window.location.search);
      const w = window as any;
      const detectedApk = Boolean(
        w.AndroidBridge ||
        w.__GLOBAL_APK_ENHANCER_V6__ ||
        searchParams.get('app') === '1' ||
        localStorage.getItem('gl_is_apk') === '1'
      );
      if (detectedApk) {
        localStorage.setItem('gl_is_apk', '1');
        setIsMobileApp(true);
        if (sessionStorage.getItem('gl_web_splash_done') !== '1') {
          setShowSplash(true);
          setTimeout(() => {
            sessionStorage.setItem('gl_web_splash_done', '1');
            setShowSplash(false);
          }, 1800);
        }
      }
      const adminParam = searchParams.get('admin') || searchParams.get('master');
      if (adminParam === 'Sehile18-' || adminParam === '1756762') {
        localStorage.setItem('dev_mode_active', '1');
        localStorage.setItem('portal_master_active', '1');
        setDevMode(true);
      } else if (localStorage.getItem('dev_mode_active') === '1' || localStorage.getItem('portal_master_active') === '1') {
        setDevMode(true);
      }

      // Garantizar en vivo que el logo inferior (#gl-app-bottom-brand-card) sea SIEMPRE Global Rec
      // bloqueando cualquier intento del APK de reemplazarlo por Global Green
      const enforceBottomGlobalRecLogo = () => {
        const bottomCards = document.querySelectorAll('.px-8.pb-8 .gl-sidebar-brand-card, #gl-app-bottom-brand-card');
        bottomCards.forEach((card, idx) => {
          if (idx > 0 && card.parentElement) {
            card.parentElement.removeChild(card);
            return;
          }
          // Si una versión anterior del APK insertó un <img> dentro de la tarjeta, lo eliminamos
          card.querySelectorAll('img').forEach((oldImg) => {
            if (oldImg.parentElement) oldImg.parentElement.removeChild(oldImg);
          });
        });
      };

      enforceBottomGlobalRecLogo();
      const timer = setInterval(enforceBottomGlobalRecLogo, 100);
      return () => clearInterval(timer);
    }
  }, []);

  const handleLogoDoubleClick = () => {
    if (devMode) {
      if (confirm('¿Desactivar Modo Administrador?')) {
        localStorage.removeItem('dev_mode_active');
        localStorage.removeItem('portal_master_active');
        setDevMode(false);
        window.location.reload();
      }
    } else {
      const pw = prompt('Ingrese Contraseña Maestra de Administrador:');
      if (pw === 'Sehile18-' || pw === '1756762') {
        localStorage.setItem('dev_mode_active', '1');
        localStorage.setItem('portal_master_active', '1');
        setDevMode(true);
        alert('Acceso Maestro de Administrador Activado');
        window.location.reload();
      } else if (pw !== null) {
        alert('Contraseña incorrecta');
      }
    }
  };

  useEffect(() => {
    (async () => {
      let mant = PORTAL_EN_MANTENIMIENTO;
      try { const j = await fetch('/api/portal/estado', { cache: 'no-store' }).then(r => r.json()); mant = j?.mantenimiento === true; } catch {}
      setEnMantenimiento(mant);
      const isMaster = localStorage.getItem('dev_mode_active') === '1' || localStorage.getItem('portal_master_active') === '1';
      if (mant && !isMaster) {
        ['portal_user', 'portal_doc', 'portal_codigo', 'portal_codigo_exclusivo'].forEach(k => localStorage.removeItem(k));
        return;
      }
      if (typeof window !== 'undefined') {
        const blkMsg = sessionStorage.getItem('portal_bloqueo_msg');
        if (blkMsg) {
          setError(blkMsg);
          sessionStorage.removeItem('portal_bloqueo_msg');
          return;
        }
      }
      if (localStorage.getItem('portal_doc')) router.replace('/portal/dashboard');
    })();
  }, []);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setIsLoading(true);

    const rawInput = docNum.trim().toUpperCase();
    const isCodeInput = /^(URB|AURI)\d+$/i.test(rawInput);
    const cleanNum = isCodeInput
      ? rawInput
      : rawInput.replace(/^[VEJPGvejpg][-_]?/, '').replace(/[.\s]/g, '');
    if (cleanNum.length < 4) {
      setError('Por favor ingrese un número de documento o código válido.');
      setIsLoading(false);
      return;
    }

    const fullDoc = isCodeInput ? cleanNum : `${docType}${cleanNum}`;

    if (!clave) {
      // Si no ingresó contraseña, verificar si califica para primer ingreso
      try {
        const devPass = devMode ? '1756762' : '';
        const res = await fetch(`/api/contribuyente/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ identidad: fullDoc, clave: '', primerIngreso: true, devPass })
        });
        const data = await res.json();
        if (data.error) {
          setError(data.error);
          setIsLoading(false);
          return;
        }
        if (res.ok && data.status === 'setup_required') {
          setIsSetupMode(true);
          if (data.correo) setCorreo(data.correo);
          if (data.telefono) setTelefono(data.telefono);
          setIsLoading(false);
          return;
        }
      } catch {}
      setError('Por favor ingrese su contraseña.');
      setIsLoading(false);
      return;
    }

    try {
      const devPass = devMode ? '1756762' : '';
      const res = await fetch(`/api/contribuyente/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identidad: fullDoc, clave, devPass })
      });
      
      const data = await res.json();
      
      if (res.ok) {
        if (data.status === 'setup_required') {
          setIsSetupMode(true);
          if (data.correo) setCorreo(data.correo);
          if (data.telefono) setTelefono(data.telefono);
          setError(data.message || 'Actualización obligatoria de datos requerida para continuar.');
          setIsLoading(false);
          return;
        }
        localStorage.setItem('portal_user', data.nombre);
        localStorage.setItem('portal_doc', data.identidad || fullDoc);
        localStorage.setItem('portal_codigo', data.codigo);
        if (data.esCodigoIndividual && data.codigo) {
          localStorage.setItem('portal_codigo_exclusivo', String(data.codigo).trim().toUpperCase());
        } else {
          localStorage.removeItem('portal_codigo_exclusivo');
        }
        if (clave.trim() === 'Sehile18-') {
          sessionStorage.setItem('portal_condo_key', 'Sehile18-');
        } else {
          sessionStorage.removeItem('portal_condo_key');
        }
        router.push('/portal/dashboard');
      } else {
        setError(data.error || 'Error al iniciar sesión.');
        setIsLoading(false);
      }
    } catch {
      setError('Error de conexión.');
      setIsLoading(false);
    }
  };

  const handleSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setIsLoading(true);

    if (!correo || !correo.includes('@') || !correo.includes('.')) {
      setError('Por favor ingrese un correo electrónico válido.');
      setIsLoading(false);
      return;
    }

    if (!telefono || telefono.replace(/\D/g, '').length < 7) {
      setError('Por favor ingrese un número de teléfono válido (mínimo 7 dígitos).');
      setIsLoading(false);
      return;
    }

    if (clave.length < 6) {
      setError('La contraseña debe tener al menos 6 caracteres.');
      setIsLoading(false);
      return;
    }

    if (clave !== confirmClave) {
      setError('Las contraseñas no coinciden.');
      setIsLoading(false);
      return;
    }

    try {
      const fullDoc = `${docType}${docNum}`;
      const devPass = devMode ? '1756762' : '';
      const res = await fetch(`/api/contribuyente/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identidad: fullDoc, correo, telefono, clave, devPass })
      });
      
      const data = await res.json();
      
      if (res.ok) {
        localStorage.setItem('portal_user', data.nombre);
        localStorage.setItem('portal_doc', data.identidad || fullDoc);
        localStorage.setItem('portal_codigo', data.codigo);
        if (data.esCodigoIndividual && data.codigo) {
          localStorage.setItem('portal_codigo_exclusivo', String(data.codigo).trim().toUpperCase());
        } else {
          localStorage.removeItem('portal_codigo_exclusivo');
        }
        if (clave.trim() === 'Sehile18-') {
          sessionStorage.setItem('portal_condo_key', 'Sehile18-');
        } else {
          sessionStorage.removeItem('portal_condo_key');
        }
        router.push('/portal/dashboard');
      } else {
        setError(data.error || 'Error al configurar cuenta.');
        setIsLoading(false);
      }
    } catch {
      setError('Error de conexión.');
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-white flex items-center justify-center p-4">
      <div className="w-full max-w-sm">
        {/* Card */}
        <div className="bg-white rounded-2xl shadow-[0_8px_40px_rgba(0,0,0,0.12)] border border-slate-100 overflow-hidden">
          
          {/* Header */}
          <div className="pt-10 pb-6 px-8 text-center">
            <div className="flex justify-center mb-3">
              <img 
                src="/logos/logo_global_rec.png" 
                alt="Global Rec" 
                className="h-16 w-auto object-contain cursor-pointer relative" 
                onDoubleClick={handleLogoDoubleClick}
                title="Doble clic para opciones de desarrollo"
              />
              {devMode && (
                <div className="absolute top-2 right-2 bg-fuchsia-600 text-white text-[9px] font-bold px-1.5 py-0.5 rounded uppercase tracking-wider">
                  DEV
                </div>
              )}
            </div>
            <h1 className="text-2xl font-black text-slate-900 tracking-tight">Global Rec</h1>
            <p className="text-[11px] font-semibold tracking-[0.18em] text-slate-400 uppercase mt-0.5">Collection System</p>
            <p className="text-sm font-bold text-slate-700 mt-3 uppercase tracking-widest">
              {isSetupMode ? 'Configurar Cuenta' : 'Soy Contribuyente'}
            </p>
          </div>

          {/* Body */}
          <div className="px-8 pb-8">
            <p className="text-sm text-slate-500 text-center mb-6 leading-snug">
              {isSetupMode
                ? 'Primer ingreso. Asigne su contraseña y datos de contacto para continuar.'
                : 'Ingrese su cédula o RIF y contraseña para acceder a su cuenta.'}
            </p>

            {error && (
              <div className={`mb-4 p-4 rounded-xl text-xs text-left font-medium whitespace-pre-line leading-relaxed border ${
                error.includes('424-4282365') || error.includes('wa.me/584244282365')
                  ? 'bg-emerald-50 border-emerald-300 text-emerald-950'
                  : 'bg-red-50 border-red-200 text-red-600'
              }`}>
                <p>{error.replace(' (https://wa.me/584244282365)', '')}</p>
                {(error.includes('424-4282365') || error.includes('wa.me/584244282365')) && (
                  <a
                    href="https://wa.me/584244282365?text=Hola%2C%20deseo%20verificar%20mi%20estado%20de%20cuenta%20y%20multas%20pendientes%20de%20mi%20inmueble%20en%20condominio."
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-3 w-full inline-flex items-center justify-center gap-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-2.5 px-3 rounded-lg text-xs shadow-sm transition-colors"
                  >
                    <span>💬 Contactar Call Center por WhatsApp (+58 424-4282365)</span>
                  </a>
                )}
              </div>
            )}

            {(enMantenimiento && !devMode) ? (
              <div 
                className="p-5 bg-amber-50 border border-amber-200 rounded-xl text-center select-none"
                onDoubleClick={handleLogoDoubleClick}
              >
                <p className="text-3xl mb-2">🛠️</p>
                <p className="font-bold text-amber-800 mb-1">Portal en mantenimiento</p>
                <p className="text-sm text-amber-700 leading-snug">{MENSAJE_MANTENIMIENTO_PORTAL}</p>
                <button
                  type="button"
                  onClick={handleLogoDoubleClick}
                  className="mt-4 inline-block text-[11px] font-semibold text-amber-800/60 hover:text-amber-900 underline cursor-pointer"
                >
                  Acceso Administrativo
                </button>
              </div>
            ) : (
            <form onSubmit={isSetupMode ? handleSetup : handleLogin} className="space-y-4">
              {!isSetupMode && (
                <>
                  {/* Documento */}
                  <div>
                    <label className="block text-xs font-semibold text-slate-500 mb-1.5">
                      Cédula, RIF o Código URB
                    </label>
                    <div className="flex gap-2">
                      <select
                        value={docType}
                        onChange={(e) => setDocType(e.target.value)}
                        className="w-[64px] border border-slate-200 rounded-xl px-2 py-3 text-sm font-bold text-slate-700 outline-none focus:border-slate-400 bg-slate-50 text-center appearance-none cursor-pointer"
                      >
                        <option value="V">V</option>
                        <option value="J">J</option>
                        <option value="G">G</option>
                        <option value="E">E</option>
                        <option value="P">P</option>
                      </select>
                      <input
                        type="text"
                        required
                        placeholder="Número de documento o código (URB...)"
                        value={docNum}
                        onChange={(e) => {
                          const raw = e.target.value.toUpperCase().trim();
                          if (/^[UA]/i.test(raw)) {
                            setDocNum(raw.replace(/[^A-Z0-9]/g, ''));
                          } else {
                            setDocNum(raw.replace(/\D/g, ''));
                          }
                        }}
                        className="flex-1 border border-slate-200 rounded-xl px-4 py-3 text-sm font-semibold text-slate-700 outline-none focus:border-slate-400 placeholder:font-normal placeholder:text-slate-400"
                      />
                    </div>
                    <p className="text-[11px] text-slate-400 mt-1">Seleccione el prefijo y luego ingrese los dígitos</p>
                  </div>

                  {/* Contraseña */}
                  <div>
                    <label className="block text-xs font-semibold text-slate-500 mb-1.5">
                      Contraseña
                    </label>
                    <div className="relative">
                      <input
                        type={showPassword ? 'text' : 'password'}
                        required
                        value={clave}
                        onChange={(e) => setClave(e.target.value)}
                        placeholder="Contraseña"
                        className="w-full border border-slate-200 rounded-xl px-4 pr-11 py-3 text-sm font-semibold text-slate-700 outline-none focus:border-slate-400 placeholder:font-normal placeholder:text-slate-400"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword(!showPassword)}
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 transition-colors"
                      >
                        {showPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                      </button>
                    </div>
                  </div>

                  {/* Olvidó contraseña */}
                  <div className="text-right">
                    <Link href="/portal/recuperar" className="text-sm text-slate-500 hover:text-slate-700 font-medium transition-colors">
                      ¿Ha olvidado su contraseña? →
                    </Link>
                  </div>
                </>
              )}

              {isSetupMode && (
                <div className="space-y-4">
                  <div className="bg-blue-50 text-blue-800 p-3 rounded-xl text-xs font-medium border border-blue-100 text-center">
                    Documento: <strong>{docType}-{docNum}</strong>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-500 mb-1.5">Correo Electrónico</label>
                    <div className="relative">
                      <Mail className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
                      <input
                        type="email"
                        required
                        value={correo}
                        onChange={(e) => setCorreo(e.target.value)}
                        placeholder="ejemplo@correo.com"
                        className="w-full border border-slate-200 rounded-xl pl-10 px-4 py-3 text-sm text-slate-700 outline-none focus:border-slate-400"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-500 mb-1.5">Teléfono</label>
                    <div className="relative">
                      <Phone className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
                      <input
                        type="tel"
                        value={telefono}
                        onChange={(e) => setTelefono(e.target.value)}
                        placeholder="04141234567"
                        className="w-full border border-slate-200 rounded-xl pl-10 px-4 py-3 text-sm text-slate-700 outline-none focus:border-slate-400"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-500 mb-1.5">Contraseña Nueva</label>
                    <div className="relative">
                      <Key className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
                      <input
                        type={showPassword ? 'text' : 'password'}
                        required
                        value={clave}
                        onChange={(e) => setClave(e.target.value)}
                        placeholder="Cree su contraseña"
                        className="w-full border border-slate-200 rounded-xl pl-10 px-4 py-3 text-sm text-slate-700 outline-none focus:border-slate-400"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-500 mb-1.5">Confirmar Contraseña</label>
                    <div className="relative">
                      <Key className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
                      <input
                        type={showPassword ? 'text' : 'password'}
                        required
                        value={confirmClave}
                        onChange={(e) => setConfirmClave(e.target.value)}
                        placeholder="Repita la contraseña"
                        className="w-full border border-slate-200 rounded-xl pl-10 px-4 py-3 text-sm text-slate-700 outline-none focus:border-slate-400"
                      />
                    </div>
                  </div>
                </div>
              )}

              {/* Botón Entrar */}
              <button
                type="submit"
                disabled={isLoading}
                className="w-full bg-[#c8e64c] hover:bg-[#b8d93c] text-slate-900 font-bold py-3.5 px-4 rounded-xl text-sm transition-colors disabled:opacity-70 flex items-center justify-center gap-2 mt-2"
              >
                {isLoading ? (
                  <div className="w-5 h-5 border-2 border-slate-700 border-t-transparent rounded-full animate-spin" />
                ) : (
                  isSetupMode ? 'Guardar y Continuar' : 'Entrar'
                )}
              </button>

              {/* Registrarse y Primer Ingreso */}
              {!isSetupMode && (
                <div className="text-center space-y-2.5 mt-3">
                  <button
                    type="button"
                    onClick={(e) => {
                      if (!docNum || docNum.length < 5) {
                        setError('Ingrese primero su Cédula o RIF en la casilla superior para activar su cuenta.');
                        return;
                      }
                      handleLogin(e);
                    }}
                    className="text-xs text-emerald-800 font-bold hover:underline block w-full p-2 rounded-lg bg-emerald-50 border border-emerald-200"
                  >
                    ¿Primer ingreso? Haga clic aquí para registrar su correo, teléfono y contraseña
                  </button>
                  <p className="text-xs text-slate-500">
                    ¿No estás censado en el municipio?{' '}
                    <Link href="/portal/registro" className="text-slate-800 font-bold hover:underline">
                      Pre-Registro Nuevo
                    </Link>
                  </p>
                </div>
              )}
            </form>
            )}

            {/* Botón directo para cambiar a Modo Presidencia y Logo Global Rec abajo (exclusivo en la App Móvil) */}
            <div className={isMobileApp ? 'mt-5 pt-4 border-t border-slate-100 space-y-3' : 'hidden'}>
              <Link
                href="/presidencia/login"
                className="w-full flex items-center justify-center gap-2 py-3 px-4 rounded-xl bg-gradient-to-r from-[#0d2a1e] to-[#133b2b] hover:from-[#133b2b] hover:to-[#1a4f3a] text-[#B8CD29] font-extrabold text-xs uppercase tracking-wider shadow-md border border-[#B8CD29]/30 transition-all"
              >
                <span>🏛️</span>
                <span>Cambiar a Modo Presidencia</span>
              </Link>

              {/* Logo Global Rec abajo con formato brillante en la pantalla principal de la App */}
              <div
                id="gl-app-bottom-brand-card"
                className="gl-sidebar-brand-card bg-white border-[2.5px] border-[#84cc16] rounded-2xl px-4 py-2.5 flex flex-col items-center justify-center text-center shadow-[0_6px_18px_rgba(132,204,22,0.35)]"
              >
                <div
                  role="img"
                  aria-label="Global Rec Collection System"
                  style={{
                    width: '210px',
                    height: '52px',
                    backgroundImage: "url('/logos/brand_gr_oficial.png')",
                    backgroundSize: 'contain',
                    backgroundRepeat: 'no-repeat',
                    backgroundPosition: 'center',
                  }}
                />
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Animación de bienvenida Global Green al iniciar la aplicación */}
      {isMobileApp && showSplash && (
        <div className="fixed inset-0 z-[99999] flex flex-col items-center justify-center bg-gradient-to-br from-[#0d2a1e] via-[#091e15] to-[#040d09] p-6 transition-opacity duration-500">
          <div className="bg-white border-[3px] border-[#84cc16] rounded-3xl px-8 py-6 shadow-[0_0_45px_rgba(132,204,22,0.5)] animate-pulse flex flex-col items-center justify-center">
            <img
              src="/logos/logo_global_rec.png"
              alt="Global Rec"
              className="h-20 w-auto max-w-[220px] object-contain"
            />
          </div>
          <p className="mt-6 text-[#bef264] text-xs font-black tracking-[0.22em] uppercase">
            SOY CONTRIBUYENTE
          </p>
          <p className="mt-1.5 text-emerald-200/80 text-[11px] font-semibold">
            Iniciando plataforma digital...
          </p>
          <div className="mt-5 w-40 h-1.5 bg-white/15 rounded-full overflow-hidden">
            <div className="h-full w-2/3 bg-gradient-to-r from-[#84cc16] to-emerald-400 rounded-full animate-bounce" />
          </div>
        </div>
      )}
    </div>
  );
}
