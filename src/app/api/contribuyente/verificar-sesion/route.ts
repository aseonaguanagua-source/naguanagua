import { NextResponse } from "next/server";
import { esCondominioDoc, MENSAJE_CONDOMINIO_BLOQUEADO } from "@/lib/portalConfig";

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET() {
  return NextResponse.json({ bloqueado: false });
}

