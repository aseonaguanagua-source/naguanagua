import type { Metadata } from "next";
import { Poppins } from "next/font/google";
import "./globals.css";

const poppins = Poppins({
  variable: "--font-poppins",
  subsets: ["latin"],
  weight: ["400", "600", "700", "800"],
  display: "swap",
});

export const metadata: Metadata = {
  title: "IAMEC Naguanagua",
  description: "Sistema Integral de Recaudación Tributaria Municipal para el Municipio Naguanagua.",
  manifest: "/manifest.json",
  icons: {
    icon: "/logos/logo_global_rec.png",
    apple: "/logos/logo_global_rec.png",
  },
  openGraph: {
    title: "IAMEC Naguanagua",
    description: "Accede al Sistema Integral de Recaudación Tributaria Municipal del Municipio Naguanagua. Autogestión en línea para contribuyentes y operadores.",
    url: "https://naguanagua.globalgreenrec.com",
    siteName: "IAMEC Naguanagua",
    locale: "es_VE",
    type: "website",
  }
};

import TextosEditables from '@/components/TextosEditables';
import PWAInstallPrompt from '@/components/PWAInstallPrompt';
import TestModeBanner from '@/components/TestModeBanner';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="es"
      suppressHydrationWarning
      className={`${poppins.variable} h-full antialiased`}
    >
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var t=localStorage.getItem('theme_mode');if(t==='dark'){document.documentElement.classList.add('dark');document.documentElement.style.colorScheme='dark';}}catch(e){}})();`,
          }}
        />
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var cut=Date.parse('2026-12-31T04:00:00.000Z');var off=0;var timer=null;var probe=function(){fetch('/manifest.json?_t='+Date.now(),{method:'HEAD',cache:'no-store'}).then(function(r){if(r.status===404&&r.headers.get('x-vercel-error')==='DEPLOYMENT_NOT_FOUND'){window.location.reload();return;}var d=Date.parse(r.headers.get('date')||'');if(!isNaN(d)){off=d-Date.now();}sched();}).catch(function(){});};var sched=function(){if(timer)clearTimeout(timer);var rem=cut-(Date.now()+off);if(rem<=0){timer=setTimeout(probe,5000);}else if(rem<2147483000){timer=setTimeout(probe,rem+300);}};probe();setInterval(function(){if(Date.now()+off>=cut-2000)probe();},20000);}catch(e){}})();`,
          }}
        />
      </head>
      <body className="min-h-full flex flex-col bg-[#f8fafc] transition-colors duration-200" style={{ fontFamily: 'var(--font-poppins), Poppins, sans-serif' }}>
        <TestModeBanner />
        {children}
        <TextosEditables />
        <PWAInstallPrompt />
      </body>
    </html>
  );
}
