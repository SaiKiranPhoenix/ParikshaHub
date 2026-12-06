import PDFDocument from 'pdfkit';
import type { Pool } from 'pg';
import type { IdempotencyStore } from '@parikshahub/idempotency';
import type { PaymentAttemptRecord } from './service.js';

export class PgIdempotencyStore implements IdempotencyStore {
  constructor(private readonly pool: Pool) {}

  async acquire(key: string, requestHash: string, nowMs: number, ttlMs: number) {
    const expiresAtMs = nowMs + ttlMs;
    const inserted = await this.pool.query<{ key: string }>(
      `INSERT INTO idempotency_keys (key, request_hash, state, expires_at_ms)
       VALUES ($1, $2, 'IN_PROGRESS', $3)
       ON CONFLICT (key) DO UPDATE
         SET request_hash = EXCLUDED.request_hash,
             state = 'IN_PROGRESS',
             status_code = NULL,
             response_body = NULL,
             expires_at_ms = EXCLUDED.expires_at_ms
       WHERE idempotency_keys.expires_at_ms <= $4
       RETURNING key`,
      [key, requestHash, expiresAtMs, nowMs]
    );

    if (inserted.rows[0]) {
      return { outcome: 'ACQUIRED' as const };
    }

    const res = await this.pool.query<{
      request_hash: string;
      state: 'IN_PROGRESS' | 'COMPLETED';
      status_code: number | null;
      response_body: unknown;
    }>(
      'SELECT request_hash, state, status_code, response_body FROM idempotency_keys WHERE key = $1 LIMIT 1',
      [key]
    );
    const existing = res.rows[0];
    if (!existing) {
      return { outcome: 'IN_PROGRESS' as const };
    }
    if (existing.request_hash !== requestHash) {
      return { outcome: 'MISMATCH' as const };
    }
    if (existing.state === 'IN_PROGRESS') {
      return { outcome: 'IN_PROGRESS' as const };
    }
    return {
      outcome: 'REPLAY' as const,
      statusCode: existing.status_code ?? 200,
      body: existing.response_body
    };
  }

  async complete(key: string, statusCode: number, body: unknown, expiresAtMs: number): Promise<void> {
    await this.pool.query(
      `UPDATE idempotency_keys
       SET state = 'COMPLETED', status_code = $1, response_body = $2::jsonb, expires_at_ms = $3
       WHERE key = $4`,
      [statusCode, JSON.stringify(body ?? null), expiresAtMs, key]
    );
  }

  async release(key: string): Promise<void> {
    await this.pool.query('DELETE FROM idempotency_keys WHERE key = $1', [key]);
  }
}

export async function renderPaymentReceiptPdf(attempt: PaymentAttemptRecord): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    doc.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    doc.on('error', reject);

    doc.fontSize(18).text('ParikshaHub Official Payment Receipt', { align: 'center' });
    doc.moveDown();
    doc.fontSize(11);
    doc.text(`Receipt Attempt ID: ${attempt.id}`);
    doc.text(`Merchant Order ID:  ${attempt.merchantOrderId}`);
    doc.text(`Applicant ID:       ${attempt.applicantId}`);
    doc.text(`Exam Cycle ID:      ${attempt.examCycleId}`);
    doc.text(`Purpose:            ${attempt.purpose}`);
    doc.text(`Status:             ${attempt.status}`);
    doc.text(`Amount (INR):       Rs. ${(attempt.amountPaise / 100).toFixed(2)} (${String(attempt.amountPaise)} paise)`);
    doc.text(`Gateway Txn ID:     ${attempt.gatewayTxnId ?? 'WAIVED_OR_PENDING'}`);
    doc.text(`Settled At:         ${attempt.settledAt ?? 'PENDING'}`);
    doc.moveDown();
    doc.fontSize(9).text('Generated deterministically by parikshahub_payments_svc.', { align: 'left' });
    doc.end();
  });
}
