import { NextResponse } from 'next/server';

const disabled = () =>
  NextResponse.json({ error: 'Endpoint de depuración deshabilitado por seguridad.' }, { status: 410 });

export const GET = disabled;
export const POST = disabled;
export const PATCH = disabled;
export const DELETE = disabled;
