import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { signEd25519 } from '@parikshahub/crypto';

export type AdmitCardLanguage = 'en' | 'bilingual';

export interface RenderCardInput {
  cardId: string;
  applicantId: string;
  rollNo: string;
  fullName: string;
  centreCode: string;
  centreName: string;
  shiftId: string;
  seatNo: string;
  version: number;
  templateVersion?: number;
  language?: AdmitCardLanguage;
  kid: string;
  privateKeyPem: string;
  verifyBaseUrl?: string;
}

export function buildSignedQrToken(params: {
  cardId: string;
  applicantId: string;
  version: number;
  kid: string;
  privateKeyPem: string;
}): string {
  const payloadObj = {
    cardId: params.cardId,
    applicantId: params.applicantId,
    version: params.version,
    kid: params.kid
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = signEd25519(payloadB64, params.privateKeyPem);
  return `${payloadB64}.${sig}`;
}

export async function renderAdmitCardPdf(
  input: RenderCardInput
): Promise<{ pdfBuffer: Buffer; qrToken: string }> {
  const qrToken = buildSignedQrToken({
    cardId: input.cardId,
    applicantId: input.applicantId,
    version: input.version,
    kid: input.kid,
    privateKeyPem: input.privateKeyPem
  });

  const verifyUrl = `${input.verifyBaseUrl ?? 'https://parikshahub.local'}/v/${qrToken}`;
  const qrPngBuffer = await QRCode.toBuffer(verifyUrl, {
    width: 140,
    margin: 1,
    errorCorrectionLevel: 'M'
  });

  const templateVer = input.templateVersion ?? 1;
  const language = input.language ?? 'en';

  const pdfBuffer = await new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    doc.on('error', reject);

    doc.fontSize(18).text('SAPTAGIRI STATE RECRUITMENT BOARD', { align: 'center' });
    doc
      .fontSize(13)
      .text(
        language === 'bilingual'
          ? 'ADMIT CARD / PRAVESH PATRA — OFFICIAL HALL TICKET'
          : 'ADMIT CARD — OFFICIAL EXAMINATION HALL TICKET',
        { align: 'center' }
      );
    doc
      .fontSize(9)
      .text(`Template v${String(templateVer)} | Language: ${language.toUpperCase()}`, {
        align: 'center'
      });
    doc.moveDown();

    doc.fontSize(11);
    doc.text(`Roll Number: ${input.rollNo}`);
    doc.text(`Candidate Name: ${input.fullName}`);
    doc.text(`Card Version: v${String(input.version)}`);
    doc.text(`Centre: ${input.centreCode} — ${input.centreName}`);
    doc.text(`Shift: ${input.shiftId}`);
    doc.text(`Seat Number: ${input.seatNo}`);
    doc.moveDown();

    // Photo frame box placeholder + embedded QR
    doc.rect(400, 100, 120, 40).stroke();
    doc.fontSize(8).text('VERIFIED PHOTO', 420, 115);
    doc.image(qrPngBuffer, 400, 150, { width: 120 });

    doc.fontSize(10).text('Instructions:', 40, 290);
    doc.text('1. Bring a valid original government photo ID along with this admit card.');
    doc.text('2. Electronic devices are strictly prohibited inside the examination hall.');
    doc.text('3. QR code verifies live validity; superseded or withdrawn cards are invalid.');

    if (language === 'bilingual') {
      doc.moveDown(0.5);
      doc.fontSize(9).text('Nirdesh (Hindi/Regional):');
      doc.text('1. Pariksha kendra par mool Sarkari photo pehchan patra saath layein.');
      doc.text('2. Pariksha kaksha mein koi bhi electronic upkaran laana varjit hai.');
    }

    doc.end();
  });

  return { pdfBuffer, qrToken };
}
