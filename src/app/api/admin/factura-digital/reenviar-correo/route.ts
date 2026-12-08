import { NextResponse } from 'next/server';
import { TheFactoryHKA } from '@/lib/thefactoryhka';
import { supabaseAdmin as supabase } from '@/lib/supabaseAdmin';
import { getResendClient, DEFAULT_RESEND_FROM } from '@/lib/emailClient';
import { enviarDatosFacturaRetencion, portalRetencionesUrl } from '@/lib/retencionFlujo';

export const dynamic = 'force-dynamic';

function buildFacturaEmailHtml(data: {
  contribuyente: string;
  identidad: string;
  numeroControl: string;
  monto: number;
  fecha: string;
  url: string;
}): string {
  const BASE = 'https://naguanagua.globalgreenrec.com';
  return `
<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <title>Factura Fiscal Digital - IAMEC Naguanagua</title>
</head>
<body style="margin:0;padding:0;background:#f8fafc;font-family:Arial,Helvetica,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;padding:30px 0;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 20px rgba(0,0,0,0.08);max-width:600px;border:1px solid #e2e8f0;">
          
          <!-- HEADER -->
          <tr>
            <td style="background:linear-gradient(135deg,#0a4a2a 0%,#1a7a40 100%);padding:24px;text-align:center;">
              <h1 style="margin:0;color:#ffffff;font-size:18px;letter-spacing:1px;text-transform:uppercase;">
                ALCALDÍA DE NAGUANAGUA &bull; IAMEC
              </h1>
              <p style="margin:6px 0 0;color:#dcfce7;font-size:13px;font-weight:bold;">
                COMPROBANTE FISCAL DIGITAL (SENIAT / THE FACTORY HKA)
              </p>
            </td>
          </tr>

          <!-- BODY -->
          <tr>
            <td style="padding:28px;">
              <p style="margin:0 0 16px;font-size:15px;color:#1e293b;">
                Estimado(a) <strong>${data.contribuyente}</strong> (R.I.F. / Cédula: <strong>${data.identidad}</strong>),
              </p>
              <p style="margin:0 0 20px;font-size:14px;color:#475569;line-height:1.6;">
                Le informamos que su <strong>Factura Fiscal Digital</strong> correspondiente a las tasas del servicio de aseo urbano y saneamiento ambiental ha sido emitida exitosamente a través de la imprenta digital autorizada.
              </p>

              <!-- DETALLES FISCALES -->
              <table width="100%" cellpadding="10" cellspacing="0" style="background:#f8fafc;border-radius:8px;border:1px solid #e2e8f0;margin-bottom:24px;font-size:13px;">
                <tr>
                  <td style="color:#64748b;border-bottom:1px solid #e2e8f0;">N&uacute;mero de Control SENIAT:</td>
                  <td style="color:#0f172a;font-weight:bold;text-align:right;border-bottom:1px solid #e2e8f0;">${data.numeroControl}</td>
                </tr>
                <tr>
                  <td style="color:#64748b;border-bottom:1px solid #e2e8f0;">Fecha de Emisi&oacute;n:</td>
                  <td style="color:#0f172a;text-align:right;border-bottom:1px solid #e2e8f0;">${data.fecha}</td>
                </tr>
                <tr>
                  <td style="color:#64748b;font-size:14px;font-weight:bold;">Monto Total de la Factura:</td>
                  <td style="color:#166534;font-size:15px;font-weight:bold;text-align:right;">Bs ${data.monto.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                </tr>
              </table>

              <!-- PDF ADJUNTO (sin enlace al visor web de TFHKA) -->
              <div style="text-align:center;margin:28px 0;padding:14px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;color:#166534;font-size:14px;font-weight:bold;">
                &#128206; Su Factura Fiscal Digital va adjunta a este correo en formato PDF.
              </div>

              <p style="margin:20px 0 0;font-size:12px;color:#94a3b8;line-height:1.5;text-align:center;">
                Documento emitido conforme a las providencias administrativas del SENIAT sobre Facturaci&oacute;n Electr&oacute;nica. El documento cuenta con c&oacute;digo QR y firma digital v&aacute;lida.
              </p>
            </td>
          </tr>

          <!-- FOOTER -->
          <tr>
            <td style="background:#f1f5f9;padding:14px 24px;text-align:center;border-top:1px solid #e2e8f0;font-size:11px;color:#64748b;">
              Instituto Aut&oacute;nomo Municipal de Ecosocialismo Naguanagua (IAMEC) &bull; Alcald&iacute;a Bolivariana de Naguanagua
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `;
}

export async function POST(request: Request) {
  const resend = getResendClient();

  try {
    const body = await request.json();
    const { pagoId, correoDestino, facturaUrl, numeroControl, contribuyente, identidad, monto, fecha } = body;

    // Agente de retención: la factura solo se envía después de aprobar su comprobante de retención
    let numeroDocumento: string | null = null;
    let montoFacturaDb = 0;
    if (pagoId) {
      const { data: pg } = await supabase.from('pagos_reportados').select('monto, detalles').eq('id', pagoId).maybeSingle();
      let dt: any = pg?.detalles || {};
      if (typeof dt === 'string') { try { dt = JSON.parse(dt); } catch { dt = {}; } }
      const est = dt?.factura_digital?.retencion?.estado;
      if (est && est !== 'aprobada') {
        const origin = new URL(request.url).origin;
        const retRes = await enviarDatosFacturaRetencion(pagoId, portalRetencionesUrl(origin));
        if (!retRes.ok) {
          return NextResponse.json(
            { error: retRes.error || 'No se pudo enviar el correo con los datos de retención al contribuyente.' },
            { status: 400 }
          );
        }
        return NextResponse.json({
          success: true,
          soloDatosRetencion: true,
          correoUtilizado: retRes.correo,
          message: `Datos de la factura para comprobante de retención reenviados a ${retRes.correo}. La factura fiscal completa se enviará automáticamente cuando se apruebe la planilla.`,
        });
      }
      numeroDocumento = dt?.factura_digital?.numero_documento || dt?.factura_digital?.raw_response?.resultado?.numeroDocumento || null;
      montoFacturaDb = parseFloat(String(dt?.factura_digital?.retencion?.total || dt?.factura_digital?.monto_total || dt?.monto_factura || 0)) || 0;
    }

    // PDF oficial adjunto: el contribuyente recibe SOLO su factura, sin acceso al visor de TFHKA
    const pdf = numeroDocumento ? await TheFactoryHKA.descargarPdf(numeroDocumento) : null;
    if (!pdf) {
      return NextResponse.json({ error: 'No se pudo descargar el PDF de esta factura desde The Factory HKA. Intente de nuevo en unos minutos.' }, { status: 502 });
    }
    const attachments = [{ filename: `Factura_${numeroControl || numeroDocumento}.pdf`, content: pdf }];

    const testMode = process.env.EMAIL_TEST_MODE === 'true';
    const defaultTestEmail = process.env.TEST_EMAIL || 'aseonaguanagua@globalgreenca.com';

    // Determinar destino: si está explícitamente en modo prueba o se especificó correo destino
    const targetEmail = testMode ? defaultTestEmail : String(correoDestino || '').trim();

    if (!targetEmail) {
      return NextResponse.json({ error: 'No se especificó correo destino' }, { status: 400 });
    }

    const htmlContent = buildFacturaEmailHtml({
      contribuyente: contribuyente || 'Contribuyente',
      identidad: identidad || 'N/A',
      numeroControl: numeroControl || 'PENDIENTE',
      monto: montoFacturaDb > 0 ? montoFacturaDb : parseFloat(monto || '0'),
      fecha: fecha ? new Date(fecha).toLocaleDateString('es-VE') : new Date().toLocaleDateString('es-VE'),
      url: facturaUrl || '#'
    });

    const subject = testMode
      ? `[PRUEBA FACTURA DIGITAL] Factura Fiscal ${numeroControl || ''} - ${contribuyente || ''}`
      : `Factura Fiscal Digital ${numeroControl || ''} - IAMEC Naguanagua`;

    let emailSent = false;
    let emailError: string | null = null;
    let resendId: string | null = null;
    const montoFinal = montoFacturaDb > 0 ? montoFacturaDb : parseFloat(monto || '0');
    const fechaFmt = fecha ? new Date(fecha).toLocaleDateString('es-VE') : new Date().toLocaleDateString('es-VE');
    const textContent = [
      `ALCALDÍA DE NAGUANAGUA - IAMEC (R.I.F. G-20008614-9)`,
      `COMPROBANTE FISCAL DIGITAL (SENIAT / THE FACTORY HKA)`,
      ``,
      `Estimado(a) ${contribuyente || 'Contribuyente'} (R.I.F./Cédula: ${identidad || 'N/A'}),`,
      `Adjunto a este correo encontrará su Factura Fiscal Digital en formato PDF.`,
      ``,
      `Número de Control SENIAT: ${numeroControl || 'N/A'}`,
      `Fecha de Emisión: ${fechaFmt}`,
      `Monto Total de la Factura: Bs ${montoFinal.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
    ].join('\n');

    try {
      // En modo prueba o cuentas nuevas de Resend, usar onboarding@resend.dev para entregar sin esperar DNS
      const fromEmail = process.env.RESEND_FROM || 'IAMEC Naguanagua <facturacion@globalgreenrec.com>';
        let sendResult = await resend.emails.send({
          from: fromEmail,
          to: [targetEmail],
          subject: subject,
          text: textContent,
          html: htmlContent,
          attachments
        });
        if (sendResult.error && sendResult.error.message.includes('only send testing emails')) {
          console.warn('[Resend Sandbox] Reenviando a cuenta verificada aseonaguanagua@globalgreenca.com');
          sendResult = await resend.emails.send({
            from: fromEmail,
            to: ['aseonaguanagua@globalgreenca.com'],
            subject: subject + ` (Destino original: ${targetEmail})`,
            text: textContent,
            html: htmlContent,
            attachments
          });
        }
        if (sendResult.error) {
          emailError = sendResult.error.message;
          console.warn('[Resend Error]:', sendResult.error);
        } else {
          emailSent = true;
          resendId = (sendResult as any)?.data?.id || null;
        }
      } catch (sendErr: any) {
        console.warn('Advertencia al enviar correo vía Resend:', sendErr.message);
        emailError = sendErr.message;
      }

    // Registrar en auditoría de pago
    if (pagoId) {
      const { data: pago } = await supabase.from('pagos_reportados').select('detalles').eq('id', pagoId).maybeSingle();
      let det = pago?.detalles || {};
      if (typeof det === 'string') {
        try { det = JSON.parse(det); } catch(e) { det = {}; }
      }
      det.factura_digital = det.factura_digital || {};
      if (!testMode && emailSent && targetEmail) {
        det.factura_digital.correo_utilizado = targetEmail;
      }
      det.factura_digital.ultimo_envio_correo = {
        destinatario: targetEmail,
        fecha: new Date().toISOString(),
        modo: testMode ? 'PRUEBA' : 'PRODUCCIÓN',
        exito: emailSent,
        resend_id: resendId,
        error: emailError
      };
      await supabase.from('pagos_reportados').update({ detalles: det }).eq('id', pagoId);
    }

    return NextResponse.json({
      success: true,
      destinatario: targetEmail,
      modoPrueba: testMode,
      correoEnviado: emailSent,
      mensaje: emailSent
        ? `Factura enviada exitosamente a ${targetEmail}`
        : (emailError || `Simulación de envío completada para ${targetEmail}`)
    });

  } catch (err: any) {
    console.error('Error reenviando factura:', err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
