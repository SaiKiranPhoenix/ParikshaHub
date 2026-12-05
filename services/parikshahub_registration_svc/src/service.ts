import type { Pool } from 'pg';
import type { Clock } from '@parikshahub/clock';
import type { CreateApplicationDto } from '@parikshahub/contracts';
import { buildEventEnvelope, type EventEnvelope } from '@parikshahub/events';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';
import { enqueueOutboxEvent } from '@parikshahub/outbox';
import { BUCKETS, StorageKeys, type ObjectStorage } from '@parikshahub/storage';
import type { z } from 'zod';

export type ApplicationStatus = 'DRAFT' | 'SUBMITTED' | 'FEE_PENDING' | 'COMPLETE';

const LEGAL_TRANSITIONS: Record<ApplicationStatus, readonly ApplicationStatus[]> = {
  DRAFT: ['SUBMITTED', 'FEE_PENDING'],
  SUBMITTED: ['FEE_PENDING', 'COMPLETE'],
  FEE_PENDING: ['COMPLETE'],
  COMPLETE: []
};

export interface ApplicationRecord {
  id: string;
  applicantId: string;
  examCycleId: string;
  fullName: string;
  dob: string;
  email: string;
  mobile: string;
  districtPreferences: [string, string, string];
  postPreferences: string[];
  needsGroundFloor: boolean;
  needsScribe: boolean;
  waiverClaimed: boolean;
  waiverApproved: boolean | null;
  status: ApplicationStatus;
  rollNo: string | null;
  submittedSeq: number | null;
  submittedAt: string | null;
  photoVersion: number;
  photoObjectKey: string | null;
  photoSha256: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface ApplicationWindow {
  openAtMs: number;
  closeAtMs: number;
  correctionCloseAtMs: number;
}

export function computeRollNoCheckDigit(digits: string): number {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const d = Number(digits[i] ?? '0');
    sum += i % 2 === 0 ? d * 3 : d;
  }
  return (10 - (sum % 10)) % 10;
}

export function generateDeterministicRollNo(cyclePrefix: string, seq: number): string {
  const padded = String(seq).padStart(7, '0');
  const digit = computeRollNoCheckDigit(padded);
  return `${cyclePrefix}${padded}${String(digit)}`;
}

export function isValidRollNo(rollNo: string): boolean {
  const match = /^[A-Z0-9]+(\d{7})(\d)$/.exec(rollNo);
  if (!match?.[1] || !match[2]) return false;
  return computeRollNoCheckDigit(match[1]) === Number(match[2]);
}

export function canTransitionStatus(from: ApplicationStatus, to: ApplicationStatus): boolean {
  return LEGAL_TRANSITIONS[from].includes(to);
}

export class RegistrationService {
  private readonly appsById = new Map<string, ApplicationRecord>();
  private readonly appIdByApplicantCycle = new Map<string, string>();
  private readonly seenEvents = new Set<string>();
  private readonly emittedEvents: EventEnvelope[] = [];
  private seqCounter = 0;
  private window: ApplicationWindow;

  constructor(
    private readonly options: {
      clock: Clock;
      pool?: Pool;
      storage?: ObjectStorage;
      window?: ApplicationWindow;
    }
  ) {
    const now = options.clock.nowMs();
    const day = 86_400_000;
    this.window = options.window ?? {
      openAtMs: now - 30 * day,
      closeAtMs: now + 30 * day,
      correctionCloseAtMs: now + 32 * day
    };
  }

  getClock(): Clock {
    return this.options.clock;
  }

  setWindow(w: ApplicationWindow): void {
    this.window = w;
  }

  getEmittedEvents(): readonly EventEnvelope[] {
    return this.emittedEvents;
  }

  private assertWithinApplicationWindow(): void {
    const now = this.options.clock.nowMs();
    if (now < this.window.openAtMs || now > this.window.closeAtMs) {
      throw new HttpProblemError({
        status: 409,
        title: 'Application Window Closed',
        detail: 'Applications are only accepted within the configured window'
      });
    }
  }

  async createOrGetDraft(
    applicantId: string,
    dto: z.infer<typeof CreateApplicationDto>
  ): Promise<ApplicationRecord> {
    this.assertWithinApplicationWindow();
    const key = `${applicantId}:${dto.examCycleId}`;
    const existingId = this.appIdByApplicantCycle.get(key);
    if (existingId) {
      const existing = this.appsById.get(existingId);
      if (existing) return existing;
    }

    const nowIso = this.options.clock.nowIso();
    const record: ApplicationRecord = {
      id: newUuidV7(this.options.clock.nowMs()),
      applicantId,
      examCycleId: dto.examCycleId,
      fullName: dto.fullName,
      dob: dto.dob,
      email: dto.email,
      mobile: dto.mobile,
      districtPreferences: dto.districtPreferences,
      postPreferences: dto.postPreferences,
      needsGroundFloor: dto.needsGroundFloor,
      needsScribe: dto.needsScribe,
      waiverClaimed: dto.waiverClaimed,
      waiverApproved: null,
      status: 'DRAFT',
      rollNo: null,
      submittedSeq: null,
      submittedAt: null,
      photoVersion: 0,
      photoObjectKey: null,
      photoSha256: null,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    if (this.options.pool) {
      await this.options.pool.query(
        `INSERT INTO applications (
          id, applicant_id, exam_cycle_id, full_name, dob, email, mobile,
          district_preferences, post_preferences, needs_ground_floor, needs_scribe,
          waiver_claimed, status, version, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::timestamptz,$16::timestamptz)
        ON CONFLICT (applicant_id, exam_cycle_id) DO NOTHING`,
        [
          record.id,
          record.applicantId,
          record.examCycleId,
          record.fullName,
          record.dob,
          record.email,
          record.mobile,
          JSON.stringify(record.districtPreferences),
          JSON.stringify(record.postPreferences),
          record.needsGroundFloor,
          record.needsScribe,
          record.waiverClaimed,
          record.status,
          record.version,
          record.createdAt,
          record.updatedAt
        ]
      );
    }

    this.appsById.set(record.id, record);
    this.appIdByApplicantCycle.set(key, record.id);
    return record;
  }

  getById(id: string): ApplicationRecord {
    const app = this.appsById.get(id);
    if (!app) {
      throw new HttpProblemError({ status: 404, title: 'Application Not Found' });
    }
    return app;
  }

  listByApplicant(applicantId: string): ApplicationRecord[] {
    return Array.from(this.appsById.values()).filter((a) => a.applicantId === applicantId);
  }

  async submitApplication(
    applicationId: string,
    correlationId: string
  ): Promise<ApplicationRecord> {
    this.assertWithinApplicationWindow();
    const app = this.getById(applicationId);

    // Idempotent submit: if already submitted/fee_pending/complete, return current state
    if (app.status !== 'DRAFT') {
      return app;
    }

    const nextStatus: ApplicationStatus = app.waiverClaimed ? 'SUBMITTED' : 'FEE_PENDING';
    if (!canTransitionStatus(app.status, nextStatus)) {
      throw new HttpProblemError({ status: 409, title: 'Illegal State Transition' });
    }

    let seq: number;
    if (this.options.pool) {
      const seqRes = await this.options.pool.query<{ seq: string }>(
        "SELECT nextval('application_submitted_seq')::text AS seq"
      );
      seq = Number.parseInt(seqRes.rows[0]?.seq ?? '1', 10);
    } else {
      this.seqCounter += 1;
      seq = this.seqCounter;
    }

    const rollNo = generateDeterministicRollNo('SSRB26', seq);
    const submittedAt = this.options.clock.nowIso();

    app.status = nextStatus;
    app.submittedSeq = seq;
    app.rollNo = rollNo;
    app.submittedAt = submittedAt;
    app.version += 1;
    app.updatedAt = submittedAt;

    const env = buildEventEnvelope({
      type: 'registration.application.submitted.v1',
      producer: 'parikshahub_registration_svc',
      aggregateId: app.id,
      aggregateVersion: app.version,
      correlationId,
      clock: this.options.clock,
      payload: {
        applicationId: app.id,
        applicantId: app.applicantId,
        examCycleId: app.examCycleId,
        rollNo,
        submittedAt,
        submittedSeq: seq,
        districtPreferences: app.districtPreferences,
        postPreferences: app.postPreferences,
        needsGroundFloor: app.needsGroundFloor,
        needsScribe: app.needsScribe,
        waiverClaimed: app.waiverClaimed,
        dob: app.dob,
        fullName: app.fullName
      }
    });

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `UPDATE applications
           SET status = $1, roll_no = $2, submitted_seq = $3, submitted_at = $4::timestamptz,
               version = $5, updated_at = $6::timestamptz
           WHERE id = $7`,
          [app.status, app.rollNo, app.submittedSeq, app.submittedAt, app.version, app.updatedAt, app.id]
        );
        await enqueueOutboxEvent(client, env);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    this.emittedEvents.push(env);
    return app;
  }

  async createPhotoPresign(
    applicationId: string,
    params: { contentType: 'image/jpeg' | 'image/png'; sha256: string; sizeBytes: number }
  ): Promise<{ objectKey: string; uploadUrl: string }> {
    if (params.sizeBytes < 10_240 || params.sizeBytes > 2_097_152) {
      throw new HttpProblemError({
        status: 400,
        title: 'Invalid Photo Size',
        detail: 'Photo must be between 10 KB and 2 MB'
      });
    }
    const app = this.getById(applicationId);
    const objectKey = StorageKeys.photo(app.examCycleId, app.applicantId, params.sha256);
    const uploadUrl = this.options.storage
      ? await this.options.storage.getPresignedPutUrl(BUCKETS.PHOTOS, objectKey, params.contentType, 300)
      : `http://minio.local/${BUCKETS.PHOTOS}/${objectKey}?presigned=1`;

    return { objectKey, uploadUrl };
  }

  async commitPhoto(
    applicationId: string,
    params: {
      objectKey: string;
      sha256: string;
      width: number;
      height: number;
      sizeBytes: number;
    },
    correlationId: string
  ): Promise<ApplicationRecord> {
    if (
      params.width < 200 ||
      params.height < 200 ||
      params.width > 2000 ||
      params.height > 2000 ||
      params.sizeBytes < 10_240 ||
      params.sizeBytes > 2_097_152
    ) {
      throw new HttpProblemError({
        status: 400,
        title: 'Photo Validation Failed',
        detail: 'Dimensions must be 200x200..2000x2000 px and size 10KB..2MB'
      });
    }

    const app = this.getById(applicationId);
    app.photoVersion += 1;
    app.photoObjectKey = params.objectKey;
    app.photoSha256 = params.sha256;
    app.version += 1;
    app.updatedAt = this.options.clock.nowIso();

    const env = buildEventEnvelope({
      type: 'registration.application.photo-updated.v1',
      producer: 'parikshahub_registration_svc',
      aggregateId: app.id,
      aggregateVersion: app.version,
      correlationId,
      clock: this.options.clock,
      payload: {
        applicationId: app.id,
        applicantId: app.applicantId,
        examCycleId: app.examCycleId,
        photoVersion: app.photoVersion,
        objectKey: params.objectKey,
        sha256: params.sha256,
        updatedAt: app.updatedAt
      }
    });

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `UPDATE applications
           SET photo_version = $1, photo_object_key = $2, photo_sha256 = $3,
               version = $4, updated_at = $5::timestamptz
           WHERE id = $6`,
          [app.photoVersion, app.photoObjectKey, app.photoSha256, app.version, app.updatedAt, app.id]
        );
        await enqueueOutboxEvent(client, env);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    this.emittedEvents.push(env);
    return app;
  }

  handleFeeSettled(event: { id: string; applicationId: string }): { applied: boolean } {
    if (this.seenEvents.has(event.id)) {
      return { applied: false };
    }
    this.seenEvents.add(event.id);
    const app = this.appsById.get(event.applicationId);
    if (!app || app.status === 'COMPLETE') {
      return { applied: false };
    }
    if (app.status === 'DRAFT') {
      // Out-of-order safety: promote through SUBMITTED -> COMPLETE
      app.status = 'COMPLETE';
    } else if (canTransitionStatus(app.status, 'COMPLETE')) {
      app.status = 'COMPLETE';
    }
    app.version += 1;
    app.updatedAt = this.options.clock.nowIso();
    return { applied: true };
  }
}
