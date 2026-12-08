import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabaseAdmin';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function compactarFacturaDigital(fd: any): any {
  if (!fd || typeof fd !== 'object') return fd;
  const out: any = { ...fd };
  if (out.raw_response && typeof out.raw_response === 'object') {
    const fechaEmis = out.raw_response?.resultado?.fechaEmision;
    const codigo = out.raw_response?.codigo;
    out.raw_response = {
      ...(codigo !== undefined ? { codigo } : {}),
      ...(fechaEmis ? { resultado: { fechaEmision: fechaEmis } } : {}),
    };
  }
  return out;
}

function compactarDetalles(raw: any): any {
  if (!raw) return raw;
  let det = raw;
  if (typeof raw === 'string') {
    try {
      det = JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (!det || typeof det !== 'object') return det;

  const out: any = { ...det };

  // Eliminar imágenes base64 pesadas que ningún reporte usa (~30 MB en total)
  delete out.comprobante_b64;
  delete out.comprobante_base64;
  delete out.imagen_b64;

  // Compactar condominio.lineas manteniendo solo campos numéricos/identificadores usados en reportes
  if (out.condominio && typeof out.condominio === 'object' && Array.isArray(out.condominio.lineas)) {
    out.condominio = {
      ...out.condominio,
      lineas: out.condominio.lineas.map((l: any) =>
        l && typeof l === 'object'
          ? {
              inmueble: l.inmueble,
              aseoBs: l.aseoBs,
              multaBs: l.multaBs,
              totalBs: l.totalBs,
              totalBrutoBs: l.totalBrutoBs,
              residencial: l.residencial,
            }
          : l
      ),
    };
  }

  // Compactar deuda_previa manteniendo solo campos usados por reportes
  if (Array.isArray(out.deuda_previa)) {
    out.deuda_previa = out.deuda_previa.map((dp: any) =>
      dp && typeof dp === 'object'
        ? {
            inmueble: dp.inmueble,
            multa_bs: dp.multa_bs,
            saldo_favor_bs: dp.saldo_favor_bs,
          }
        : dp
    );
  }

  // Compactar factura_digital y facturas_digitales_previas
  if (out.factura_digital) {
    out.factura_digital = compactarFacturaDigital(out.factura_digital);
  }
  if (Array.isArray(out.facturas_digitales_previas)) {
    out.facturas_digitales_previas = out.facturas_digitales_previas.map(compactarFacturaDigital);
  }

  // Compactar recibo_digital
  if (out.recibo_digital && typeof out.recibo_digital === 'object') {
    out.recibo_digital = {
      numero: out.recibo_digital.numero,
      fecha: out.recibo_digital.fecha,
      enviado: out.recibo_digital.enviado,
      correo: out.recibo_digital.correo,
    };
  }

  return out;
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const cursor = (searchParams.get('cursor') || '').trim();
    const limitParam = parseInt(searchParams.get('limit') || '1000', 10);
    const pageSize = Math.min(Math.max(isNaN(limitParam) ? 1000 : limitParam, 100), 1000);
    const includeCount = searchParams.get('includeCount') === '1';

    let totalCount: number | null = null;
    if (includeCount) {
      const { count, error: countErr } = await supabaseAdmin
        .from('pagos_reportados')
        .select('id', { count: 'exact', head: true })
        .not('estado', 'in', '(Reversado,Condonado)');
      if (countErr) throw countErr;
      totalCount = typeof count === 'number' ? count : null;
    }

    // Paginación determinística por clave primaria (id ASC): inmune a inserciones concurrentes y sin duplicados ni saltos
    let q = supabaseAdmin
      .from('pagos_reportados')
      .select('*')
      .not('estado', 'in', '(Reversado,Condonado)')
      .order('id', { ascending: true })
      .limit(pageSize);

    if (cursor) {
      q = q.gt('id', cursor);
    }

    const { data, error } = await q;
    if (error) throw error;

    const rawRows = data || [];
    const rows = rawRows.map((p: any) => ({
      ...p,
      detalles: compactarDetalles(p.detalles),
    }));

    const hasMore = rawRows.length === pageSize;
    const nextCursor = rawRows.length > 0 ? String(rawRows[rawRows.length - 1].id) : null;

    return NextResponse.json(
      {
        rows,
        hasMore,
        nextCursor,
        totalCount,
      },
      {
        headers: {
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        },
      }
    );
  } catch (err: any) {
    console.error('Error en /api/admin/reportes/pagos:', err);
    return NextResponse.json(
      { error: err?.message || 'Error consultando pagos_reportados' },
      { status: 500 }
    );
  }
}
