import { randomBytes } from 'node:crypto';

declare const brandSymbol: unique symbol;
export type Brand<T, Name extends string> = T & { readonly [brandSymbol]: Name };

export type UuidV7 = Brand<string, 'UuidV7'>;
export type ApplicantId = Brand<string, 'ApplicantId'>;
export type ApplicationId = Brand<string, 'ApplicationId'>;
export type ExamCycleId = Brand<string, 'ExamCycleId'>;
export type PaymentAttemptId = Brand<string, 'PaymentAttemptId'>;
export type ObjectionLineId = Brand<string, 'ObjectionLineId'>;
export type CentreId = Brand<string, 'CentreId'>;
export type SeatId = Brand<string, 'SeatId'>;
export type AllocationRunId = Brand<string, 'AllocationRunId'>;
export type AdmitCardId = Brand<string, 'AdmitCardId'>;
export type BatchId = Brand<string, 'BatchId'>;
export type SheetId = Brand<string, 'SheetId'>;
export type KeySetId = Brand<string, 'KeySetId'>;
export type NormRunId = Brand<string, 'NormRunId'>;
export type RevisionId = Brand<string, 'RevisionId'>;
export type NotificationRequestId = Brand<string, 'NotificationRequestId'>;
export type DepartmentId = Brand<string, 'DepartmentId'>;
export type EventId = Brand<string, 'EventId'>;
export type CorrelationId = Brand<string, 'CorrelationId'>;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_V7_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

let lastTimestampMs = -1;
let monotonicSeq = 0;

/**
 * Generates an RFC 9562 UUIDv7 using caller-supplied timestamp (from Clock)
 * with 12-bit monotonic sub-millisecond counter so rapid calls remain strictly sortable.
 */
export function newUuidV7(timestampMs: number): UuidV7 {
  if (!Number.isFinite(timestampMs) || timestampMs < 0) {
    throw new Error(`Invalid timestampMs for UUIDv7: ${String(timestampMs)}`);
  }
  const ts = Math.floor(timestampMs);

  if (ts === lastTimestampMs) {
    monotonicSeq = (monotonicSeq + 1) & 0x0fff;
  } else {
    lastTimestampMs = ts;
    monotonicSeq = 0;
  }

  const bytes = randomBytes(16);
  // 48-bit big-endian Unix epoch ms
  const high = Math.floor(ts / 0x10000);
  const low = ts & 0xffff;
  bytes[0] = (high >>> 24) & 0xff;
  bytes[1] = (high >>> 16) & 0xff;
  bytes[2] = (high >>> 8) & 0xff;
  bytes[3] = high & 0xff;
  bytes[4] = (low >>> 8) & 0xff;
  bytes[5] = low & 0xff;

  // Version 7 (0111) + 12-bit monotonic seq in rand_a
  bytes[6] = 0x70 | ((monotonicSeq >>> 8) & 0x0f);
  bytes[7] = monotonicSeq & 0xff;

  // Variant RFC 4122/9562 (10xx)
  bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f);

  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}` as UuidV7;
}

export function isValidUuid(value: string): boolean {
  return UUID_REGEX.test(value);
}

export function isValidUuidV7(value: string): value is UuidV7 {
  return UUID_V7_REGEX.test(value);
}

export function parseUuidV7(value: string): UuidV7 {
  const normalized = value.trim().toLowerCase();
  if (!isValidUuidV7(normalized)) {
    throw new Error(`Invalid UUIDv7: ${value}`);
  }
  return normalized;
}

export function extractUuidV7TimestampMs(id: string): number {
  const normalized = parseUuidV7(id);
  const hex = normalized.replace(/-/g, '').slice(0, 12);
  return Number.parseInt(hex, 16);
}
