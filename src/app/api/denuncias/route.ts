import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin as supabase } from '@/lib/supabaseAdmin';

export const dynamic = 'force-dynamic';

const CATEGORIA_DENUNCIA = 'DENUNCIA_CIUDADANA';

function formatFechaVE(iso?: string): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString('es-VE', {
      timeZone: 'America/Caracas',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
  } catch {
    return String(iso).slice(0, 16).replace('T', ' ');
  }
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const identidad = String(searchParams.get('identidad') || '').trim().toUpperCase();

    const { data, error } = await supabase
      .from('auditoria')
      .select('id, usuario, accion, categoria, modulo, detalles, created_at')
      .eq('categoria', CATEGORIA_DENUNCIA)
      .order('created_at', { ascending: false })
      .limit(300);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const cleanId = (s: string) => s.replace(/[^A-Z0-9]/g, '').toUpperCase();
    const targetClean = cleanId(identidad);

    const items = (data || [])
      .map((row: any) => {
        let det: any = {};
        try {
          det = typeof row.detalles === 'string' ? JSON.parse(row.detalles) : (row.detalles || {});
        } catch {}

        return {
          dbId: row.id,
          id: det.ticket || `DEN-${String(row.id).slice(0, 6).toUpperCase()}`,
          fecha: formatFechaVE(row.created_at),
          created_at: row.created_at,
          identidad: det.identidad || '',
          usuario: det.contribuyente || row.usuario || 'Contribuyente',
          telefono: det.telefono || '',
          correo: det.correo || '',
          tipo: det.tipo || row.accion || 'Notificación / Reclamo',
          origen: det.origen || (row.modulo?.includes('asistente') ? 'Asistente IA (Global)' : 'Portal Ciudadano'),
          sector: det.sector || det.direccion || 'No especificado',
          descripcion: det.descripcion || det.mensaje_usuario || '',
          respuesta_ia: det.respuesta_ia || '',
          respuesta_admin: det.respuesta_admin || '',
          atendido_por: det.atendido_por || '',
          fecha_resolucion: det.fecha_resolucion || '',
          estado: det.estado || 'Abierto',
        };
      })
      .filter((item) => {
        if (!targetClean) return true;
        return cleanId(item.identidad) === targetClean;
      });

    return NextResponse.json({ success: true, denuncias: items });
  } catch (err: any) {
    return NextResponse.json({ error: err.message || 'Error consultando denuncias' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const identidad = String(body.identidad || '').trim().toUpperCase();
    const contribuyente = String(body.contribuyente || body.usuario || 'Contribuyente').trim();
    const tipo = String(body.tipo || 'Reporte Ciudadano').trim();
    const sector = String(body.sector || body.direccion || 'No especificado').trim();
    const descripcion = String(body.descripcion || '').trim();
    const origen = String(body.origen || 'Portal Ciudadano').trim();
    const telefono = String(body.telefono || '').trim();
    const correo = String(body.correo || '').trim();
    const respuestaIa = String(body.respuesta_ia || '').trim();

    if (!descripcion) {
      return NextResponse.json({ error: 'La descripción del caso es obligatoria.' }, { status: 400 });
    }

    const prefix = origen.toLowerCase().includes('ia') ? 'IA' : 'DEN';
    const ticket = `${prefix}-${Math.floor(100000 + Math.random() * 900000)}`;

    const detalles = {
      ticket,
      origen,
      identidad,
      contribuyente,
      telefono,
      correo,
      tipo,
      sector,
      descripcion,
      respuesta_ia: respuestaIa || undefined,
      estado: 'Abierto',
      respuesta_admin: '',
      atendido_por: '',
      fecha_resolucion: '',
      _categoria: CATEGORIA_DENUNCIA,
      criticidad: 'MEDIA',
    };

    const { data, error } = await supabase
      .from('auditoria')
      .insert({
        usuario: contribuyente || identidad || 'Contribuyente',
        accion: tipo,
        categoria: CATEGORIA_DENUNCIA,
        modulo: origen.toLowerCase().includes('ia') ? '/portal/asistente' : '/portal/denuncias',
        detalles,
      })
      .select('id, created_at')
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({
      success: true,
      dbId: data.id,
      ticket,
      fecha: formatFechaVE(data.created_at),
      estado: 'Abierto',
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message || 'Error registrando denuncia' }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const body = await req.json();
    const dbId = String(body.dbId || '').trim();
    const nuevoEstado = String(body.estado || '').trim();
    const respuestaAdmin = body.respuesta_admin !== undefined ? String(body.respuesta_admin).trim() : undefined;
    const atendidoPor = String(body.atendido_por || 'Administrador').trim();

    if (!dbId) {
      return NextResponse.json({ error: 'ID de denuncia requerido.' }, { status: 400 });
    }

    const { data: row, error: fetchErr } = await supabase
      .from('auditoria')
      .select('id, detalles')
      .eq('id', dbId)
      .eq('categoria', CATEGORIA_DENUNCIA)
      .maybeSingle();

    if (fetchErr || !row) {
      return NextResponse.json({ error: 'Denuncia no encontrada.' }, { status: 404 });
    }

    let det: any = {};
    try {
      det = typeof row.detalles === 'string' ? JSON.parse(row.detalles) : (row.detalles || {});
    } catch {}

    const updatedDet = {
      ...det,
      ...(nuevoEstado ? { estado: nuevoEstado } : {}),
      ...(respuestaAdmin !== undefined ? { respuesta_admin: respuestaAdmin } : {}),
      atendido_por: atendidoPor,
      ...(nuevoEstado === 'Resuelto' || nuevoEstado === 'Cerrado'
        ? { fecha_resolucion: formatFechaVE(new Date().toISOString()) }
        : {}),
    };

    const { error: upErr } = await supabase
      .from('auditoria')
      .update({ detalles: updatedDet })
      .eq('id', dbId);

    if (upErr) {
      return NextResponse.json({ error: upErr.message }, { status: 500 });
    }

    return NextResponse.json({ success: true, detalles: updatedDet });
  } catch (err: any) {
    return NextResponse.json({ error: err.message || 'Error actualizando denuncia' }, { status: 500 });
  }
}
