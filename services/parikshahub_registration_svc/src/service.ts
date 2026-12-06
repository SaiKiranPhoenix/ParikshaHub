import type { Pool, PoolClient } from 'pg';
import type { Clock } from '@parikshahub/clock';
import type {
  CreateApplicationDto,
  DocumentCommitDto,
  DocumentPresignDto,
  DuplicateResolveDto,
  ExamConfigWindowDto,
  ReviewDecisionDto,
  UpdateApplicationPreferencesDto
} from '@parikshahub/contracts';
import {
  decryptAes256Gcm,
  encryptAes256Gcm,
  hmacSha256Hex
} from '@parikshahub/crypto';
import { buildEventEnvelope, type EventEnvelope } from '@parikshahub/events';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';
import { consumeIdempotently } from '@parikshahub/inbox';
import { enqueueOutboxEvent } from '@parikshahub/outbox';
import { BUCKETS, StorageKeys, type ObjectStorage } from '@parikshahub/storage';
import type { z } from 'zod';

export type ApplicationStatus = 'DRAFT' | 'SUBMITTED' | 'FEE_PENDING' | 'COMPLETE';
export type DocumentKind = 'PHOTO' | 'WAIVER_PROOF' | 'ACCESSIBILITY_EVIDENCE';
export type AccessibilityStatus = 'NONE' | 'PENDING' | 'APPROVED' | 'REJECTED';
export type DuplicateReviewStatus = 'OPEN' | 'CONFIRMED_DUPLICATE' | 'DISMISSED';

const LEGAL_TRANSITIONS: Record<ApplicationStatus, readonly ApplicationStatus[]> = {
  DRAFT: ['SUBMITTED', 'FEE_PENDING', 'COMPLETE'],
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
  waiverDecisionReason: string | null;
  waiverDecidedBy: string | null;
  waiverDecidedAt: string | null;
  accessibilityStatus: AccessibilityStatus;
  accessibilityDecisionReason: string | null;
  accessibilityDecidedBy: string | null;
  accessibilityDecidedAt: string | null;
  allocationLocked: boolean;
  activeFeeSettled: boolean;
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

export interface ApplicationDocumentRecord {
  id: string;
  applicationId: string;
  applicantId: string;
  kind: DocumentKind;
  version: number;
  objectKey: string;
  sha256: string;
  contentType: string;
  sizeBytes: number;
  createdAt: string;
}

export interface DuplicateReviewRecord {
  id: string;
  applicationId: string;
  matchedApplicationId: string;
  examCycleId: string;
  nameSimilarity: number;
  status: DuplicateReviewStatus;
  reviewedBy: string | null;
  resolutionNote: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ApplicationWindow {
  openAtMs: number;
  closeAtMs: number;
  correctionCloseAtMs: number;
}

interface ApplicationDbRow {
  id: string;
  applicant_id: string;
  exam_cycle_id: string;
  full_name: string;
  dob: string | null;
  email: string;
  mobile: string;
  email_enc: string | null;
  mobile_enc: string | null;
  dob_enc: string | null;
  mobile_hmac: string | null;
  dob_hmac: string | null;
  district_preferences: [string, string, string];
  post_preferences: string[];
  needs_ground_floor: boolean;
  needs_scribe: boolean;
  waiver_claimed: boolean;
  waiver_approved: boolean | null;
  waiver_decision_reason: string | null;
  waiver_decided_by: string | null;
  waiver_decided_at: string | null;
  accessibility_status: AccessibilityStatus;
  accessibility_decision_reason: string | null;
  accessibility_decided_by: string | null;
  accessibility_decided_at: string | null;
  allocation_locked: boolean;
  active_fee_settled: boolean;
  status: ApplicationStatus;
  roll_no: string | null;
  submitted_seq: number | string | null;
  submitted_at: string | null;
  photo_version: number;
  photo_object_key: string | null;
  photo_sha256: string | null;
  version: number;
  created_at: string;
  updated_at: string;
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

/**
 * Computes character-bigram Dice similarity between two names in [0, 1].
 */
export function computeNameSimilarity(a: string, b: string): number {
  const normA = a.toLowerCase().replace(/[^a-z0-9]/g, '');
  const normB = b.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  if (normA.length < 2 || normB.length < 2) {
    return normA === normB ? 1 : 0;
  }

  const bigramsA = new Map<string, number>();
  for (let i = 0; i < normA.length - 1; i++) {
    const bg = normA.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) ?? 0) + 1);
  }

  let matches = 0;
  for (let i = 0; i < normB.length - 1; i++) {
    const bg = normB.slice(i, i + 2);
    const count = bigramsA.get(bg) ?? 0;
    if (count > 0) {
      bigramsA.set(bg, count - 1);
      matches += 1;
    }
  }
  return (2 * matches) / (normA.length - 1 + (normB.length - 1));
}

export class RegistrationService {
  private readonly appsById = new Map<string, ApplicationRecord>();
  private readonly appIdByApplicantCycle = new Map<string, string>();
  private readonly documentsByAppId = new Map<string, ApplicationDocumentRecord[]>();
  private readonly duplicateReviews = new Map<string, DuplicateReviewRecord>();
  private readonly blindIndexToAppIds = new Map<string, Set<string>>();
  private readonly seenEvents = new Set<string>();
  private readonly emittedEvents: EventEnvelope[] = [];
  private seqCounter = 0;
  private window: ApplicationWindow;
  private readonly fieldEncryptionKey: string;
  private readonly piiHmacSecret: string;

  constructor(
    private readonly options: {
      clock: Clock;
      pool?: Pool;
      storage?: ObjectStorage;
      window?: ApplicationWindow;
      fieldEncryptionKey?: string;
      piiHmacSecret?: string;
    }
  ) {
    const now = options.clock.nowMs();
    const day = 86_400_000;
    this.window = options.window ?? {
      openAtMs: now - 30 * day,
      closeAtMs: now + 30 * day,
      correctionCloseAtMs: now + 32 * day
    };
    this.fieldEncryptionKey =
      options.fieldEncryptionKey ?? 'dev_reg_field_enc_key_32bytes_min';
    this.piiHmacSecret =
      options.piiHmacSecret ?? 'dev_reg_pii_hmac_secret_change_prod';
  }

  getClock(): Clock {
    return this.options.clock;
  }

  setWindow(w: ApplicationWindow): void {
    this.window = w;
  }

  applyExamConfigWindow(cfg: z.infer<typeof ExamConfigWindowDto>): void {
    this.window = {
      openAtMs: Date.parse(cfg.applicationOpenAt),
      closeAtMs: Date.parse(cfg.applicationCloseAt),
      correctionCloseAtMs: Date.parse(cfg.correctionCloseAt)
    };
  }

  getEmittedEvents(): readonly EventEnvelope[] {
    return this.emittedEvents;
  }

  private computeBlindHmacs(mobile: string, dob: string): {
    mobileHmac: string;
    dobHmac: string;
  } {
    const normMobile = mobile.replace(/\s+/g, '').replace(/^\+91/, '');
    const normDob = dob.trim();
    return {
      mobileHmac: hmacSha256Hex(this.piiHmacSecret, normMobile),
      dobHmac: hmacSha256Hex(this.piiHmacSecret, normDob)
    };
  }

  private encryptPii(email: string, mobile: string, dob: string): {
    emailEnc: string;
    mobileEnc: string;
    dobEnc: string;
  } {
    return {
      emailEnc: encryptAes256Gcm(email, this.fieldEncryptionKey),
      mobileEnc: encryptAes256Gcm(mobile, this.fieldEncryptionKey),
      dobEnc: encryptAes256Gcm(dob, this.fieldEncryptionKey)
    };
  }

  private hydrateRow(row: ApplicationDbRow): ApplicationRecord {
    const email = row.email_enc
      ? decryptAes256Gcm(row.email_enc, this.fieldEncryptionKey)
      : row.email;
    const mobile = row.mobile_enc
      ? decryptAes256Gcm(row.mobile_enc, this.fieldEncryptionKey)
      : row.mobile;
    const dob = row.dob_enc
      ? decryptAes256Gcm(row.dob_enc, this.fieldEncryptionKey)
      : (row.dob ?? '');

    const submittedSeq =
      row.submitted_seq === null ? null : Number(row.submitted_seq);

    const record: ApplicationRecord = {
      id: row.id,
      applicantId: row.applicant_id,
      examCycleId: row.exam_cycle_id,
      fullName: row.full_name,
      dob,
      email,
      mobile,
      districtPreferences: row.district_preferences,
      postPreferences: row.post_preferences,
      needsGroundFloor: row.needs_ground_floor,
      needsScribe: row.needs_scribe,
      waiverClaimed: row.waiver_claimed,
      waiverApproved: row.waiver_approved,
      waiverDecisionReason: row.waiver_decision_reason,
      waiverDecidedBy: row.waiver_decided_by,
      waiverDecidedAt: row.waiver_decided_at,
      accessibilityStatus: row.accessibility_status,
      accessibilityDecisionReason: row.accessibility_decision_reason,
      accessibilityDecidedBy: row.accessibility_decided_by,
      accessibilityDecidedAt: row.accessibility_decided_at,
      allocationLocked: row.allocation_locked,
      activeFeeSettled: row.active_fee_settled,
      status: row.status,
      rollNo: row.roll_no,
      submittedSeq,
      submittedAt: row.submitted_at,
      photoVersion: row.photo_version,
      photoObjectKey: row.photo_object_key,
      photoSha256: row.photo_sha256,
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };

    this.appsById.set(record.id, record);
    this.appIdByApplicantCycle.set(`${record.applicantId}:${record.examCycleId}`, record.id);
    return record;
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

  private assertEditable(app: ApplicationRecord): void {
    if (app.allocationLocked) {
      throw new HttpProblemError({
        status: 409,
        title: 'Preferences Locked After Allocation',
        detail: 'Preferences cannot be modified after seat allocation'
      });
    }
    const now = this.options.clock.nowMs();
    if (now > this.window.correctionCloseAtMs) {
      throw new HttpProblemError({
        status: 409,
        title: 'Correction Window Closed',
        detail: 'Preferences can no longer be edited after the correction deadline'
      });
    }
  }

  async createOrGetDraft(
    applicantId: string,
    dto: z.infer<typeof CreateApplicationDto>
  ): Promise<ApplicationRecord> {
    this.assertWithinApplicationWindow();
    const key = `${applicantId}:${dto.examCycleId}`;

    if (this.options.pool) {
      const existingRes = await this.options.pool.query<ApplicationDbRow>(
        'SELECT * FROM applications WHERE applicant_id = $1 AND exam_cycle_id = $2 LIMIT 1',
        [applicantId, dto.examCycleId]
      );
      const existingRow = existingRes.rows[0];
      if (existingRow) {
        return this.hydrateRow(existingRow);
      }
    } else {
      const existingId = this.appIdByApplicantCycle.get(key);
      if (existingId) {
        const existing = this.appsById.get(existingId);
        if (existing) return existing;
      }
    }

    const nowIso = this.options.clock.nowIso();
    const accessibilityStatus: AccessibilityStatus =
      dto.needsGroundFloor || dto.needsScribe ? 'PENDING' : 'NONE';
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
      waiverDecisionReason: null,
      waiverDecidedBy: null,
      waiverDecidedAt: null,
      accessibilityStatus,
      accessibilityDecisionReason: null,
      accessibilityDecidedBy: null,
      accessibilityDecidedAt: null,
      allocationLocked: false,
      activeFeeSettled: false,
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

    const { emailEnc, mobileEnc, dobEnc } = this.encryptPii(dto.email, dto.mobile, dto.dob);
    const { mobileHmac, dobHmac } = this.computeBlindHmacs(dto.mobile, dto.dob);

    if (this.options.pool) {
      const insertRes = await this.options.pool.query<ApplicationDbRow>(
        `INSERT INTO applications (
          id, applicant_id, exam_cycle_id, full_name, dob, email, mobile,
          email_enc, mobile_enc, dob_enc, mobile_hmac, dob_hmac,
          district_preferences, post_preferences, needs_ground_floor, needs_scribe,
          waiver_claimed, accessibility_status, status, version, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,NULL,'[ENCRYPTED]','[ENCRYPTED]',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::timestamptz,$19::timestamptz)
        ON CONFLICT (applicant_id, exam_cycle_id) DO NOTHING
        RETURNING *`,
        [
          record.id,
          record.applicantId,
          record.examCycleId,
          record.fullName,
          emailEnc,
          mobileEnc,
          dobEnc,
          mobileHmac,
          dobHmac,
          JSON.stringify(record.districtPreferences),
          JSON.stringify(record.postPreferences),
          record.needsGroundFloor,
          record.needsScribe,
          record.waiverClaimed,
          record.accessibilityStatus,
          record.status,
          record.version,
          record.createdAt,
          record.updatedAt
        ]
      );

      let persisted: ApplicationRecord;
      if (insertRes.rows[0]) {
        persisted = this.hydrateRow(insertRes.rows[0]);
        await this.detectDuplicateApplicantsPg(persisted, mobileHmac, dobHmac);
      } else {
        const refetch = await this.options.pool.query<ApplicationDbRow>(
          'SELECT * FROM applications WHERE applicant_id = $1 AND exam_cycle_id = $2 LIMIT 1',
          [applicantId, dto.examCycleId]
        );
        const row = refetch.rows[0];
        if (!row) {
          throw new HttpProblemError({ status: 500, title: 'Draft persistence failed' });
        }
        persisted = this.hydrateRow(row);
      }
      return persisted;
    }

    this.appsById.set(record.id, record);
    this.appIdByApplicantCycle.set(key, record.id);
    this.detectDuplicateApplicantsMemory(record, mobileHmac, dobHmac);
    return record;
  }

  private async detectDuplicateApplicantsPg(
    app: ApplicationRecord,
    mobileHmac: string,
    dobHmac: string
  ): Promise<void> {
    if (!this.options.pool) return;
    const candidates = await this.options.pool.query<{ id: string; full_name: string }>(
      `SELECT id, full_name
       FROM applications
       WHERE exam_cycle_id = $1
         AND mobile_hmac = $2
         AND dob_hmac = $3
         AND id <> $4`,
      [app.examCycleId, mobileHmac, dobHmac, app.id]
    );
    const nowIso = this.options.clock.nowIso();
    for (const candidate of candidates.rows) {
      const similarity = computeNameSimilarity(app.fullName, candidate.full_name);
      if (similarity >= 0.75) {
        await this.options.pool.query(
          `INSERT INTO duplicate_reviews (
            id, application_id, matched_application_id, exam_cycle_id,
            name_similarity, status, created_at, updated_at
          ) VALUES ($1,$2,$3,$4,$5,'OPEN',$6::timestamptz,$6::timestamptz)
          ON CONFLICT (application_id, matched_application_id) DO NOTHING`,
          [
            newUuidV7(this.options.clock.nowMs()),
            app.id,
            candidate.id,
            app.examCycleId,
            Number(similarity.toFixed(4)),
            nowIso
          ]
        );
      }
    }
  }

  private detectDuplicateApplicantsMemory(
    app: ApplicationRecord,
    mobileHmac: string,
    dobHmac: string
  ): void {
    const idxKey = `${app.examCycleId}:${mobileHmac}:${dobHmac}`;
    const existingIds = this.blindIndexToAppIds.get(idxKey) ?? new Set<string>();
    const nowIso = this.options.clock.nowIso();

    for (const matchId of existingIds) {
      if (matchId === app.id) continue;
      const matched = this.appsById.get(matchId);
      if (!matched) continue;
      const similarity = computeNameSimilarity(app.fullName, matched.fullName);
      if (similarity >= 0.75) {
        const revId = newUuidV7(this.options.clock.nowMs());
        this.duplicateReviews.set(revId, {
          id: revId,
          applicationId: app.id,
          matchedApplicationId: matched.id,
          examCycleId: app.examCycleId,
          nameSimilarity: Number(similarity.toFixed(4)),
          status: 'OPEN',
          reviewedBy: null,
          resolutionNote: null,
          createdAt: nowIso,
          updatedAt: nowIso
        });
      }
    }

    existingIds.add(app.id);
    this.blindIndexToAppIds.set(idxKey, existingIds);
  }

  getById(id: string): ApplicationRecord {
    const app = this.appsById.get(id);
    if (!app) {
      throw new HttpProblemError({ status: 404, title: 'Application Not Found' });
    }
    return app;
  }

  async getByIdAsync(id: string): Promise<ApplicationRecord> {
    if (this.options.pool) {
      const res = await this.options.pool.query<ApplicationDbRow>(
        'SELECT * FROM applications WHERE id = $1 LIMIT 1',
        [id]
      );
      const row = res.rows[0];
      if (!row) {
        throw new HttpProblemError({ status: 404, title: 'Application Not Found' });
      }
      return this.hydrateRow(row);
    }
    return this.getById(id);
  }

  listByApplicant(applicantId: string): ApplicationRecord[] {
    return Array.from(this.appsById.values()).filter((a) => a.applicantId === applicantId);
  }

  async listByApplicantAsync(applicantId: string): Promise<ApplicationRecord[]> {
    if (this.options.pool) {
      const res = await this.options.pool.query<ApplicationDbRow>(
        'SELECT * FROM applications WHERE applicant_id = $1 ORDER BY created_at DESC',
        [applicantId]
      );
      return res.rows.map((r) => this.hydrateRow(r));
    }
    return this.listByApplicant(applicantId);
  }

  async submitApplication(
    applicationId: string,
    correlationId: string
  ): Promise<ApplicationRecord> {
    this.assertWithinApplicationWindow();

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        const lockedRes = await client.query<ApplicationDbRow>(
          'SELECT * FROM applications WHERE id = $1 FOR UPDATE',
          [applicationId]
        );
        const lockedRow = lockedRes.rows[0];
        if (!lockedRow) {
          throw new HttpProblemError({ status: 404, title: 'Application Not Found' });
        }
        const app = this.hydrateRow(lockedRow);
        if (app.status !== 'DRAFT') {
          await client.query('COMMIT');
          return app;
        }

        const nextStatus: ApplicationStatus = app.activeFeeSettled
          ? 'COMPLETE'
          : app.waiverClaimed
            ? 'SUBMITTED'
            : 'FEE_PENDING';
        if (!canTransitionStatus(app.status, nextStatus)) {
          throw new HttpProblemError({ status: 409, title: 'Illegal State Transition' });
        }

        const seqRes = await client.query<{ seq: string }>(
          "SELECT nextval('application_submitted_seq')::text AS seq"
        );
        const seq = Number.parseInt(seqRes.rows[0]?.seq ?? '1', 10);
        const rollNo = generateDeterministicRollNo('SSRB26', seq);
        const submittedAt = this.options.clock.nowIso();
        const nextVersion = app.version + 1;

        const updatedRes = await client.query<ApplicationDbRow>(
          `UPDATE applications
           SET status = $1, roll_no = $2, submitted_seq = $3, submitted_at = $4::timestamptz,
               version = $5, updated_at = $6::timestamptz
           WHERE id = $7
           RETURNING *`,
          [nextStatus, rollNo, seq, submittedAt, nextVersion, submittedAt, app.id]
        );
        const updatedRow = updatedRes.rows[0];
        if (!updatedRow) {
          throw new HttpProblemError({ status: 500, title: 'Failed to update submitted application' });
        }

        const env = buildEventEnvelope({
          type: 'registration.application.submitted.v1',
          producer: 'parikshahub_registration_svc',
          aggregateId: app.id,
          aggregateVersion: nextVersion,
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
        await enqueueOutboxEvent(client, env);
        await client.query('COMMIT');

        const hydrated = this.hydrateRow(updatedRow);
        this.emittedEvents.push(env);
        return hydrated;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    const app = this.getById(applicationId);
    if (app.status !== 'DRAFT') {
      return app;
    }
    const nextStatus: ApplicationStatus = app.activeFeeSettled
      ? 'COMPLETE'
      : app.waiverClaimed
        ? 'SUBMITTED'
        : 'FEE_PENDING';
    if (!canTransitionStatus(app.status, nextStatus)) {
      throw new HttpProblemError({ status: 409, title: 'Illegal State Transition' });
    }
    this.seqCounter += 1;
    const seq = this.seqCounter;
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
    this.emittedEvents.push(env);
    return app;
  }

  async updatePreferences(
    applicationId: string,
    dto: z.infer<typeof UpdateApplicationPreferencesDto>,
    correlationId: string
  ): Promise<ApplicationRecord> {
    const app = await this.getByIdAsync(applicationId);
    this.assertEditable(app);

    const nextDistrictPrefs = dto.districtPreferences ?? app.districtPreferences;
    const nextPostPrefs = dto.postPreferences ?? app.postPreferences;
    const nextNeedsGround = dto.needsGroundFloor ?? app.needsGroundFloor;
    const nextNeedsScribe = dto.needsScribe ?? app.needsScribe;
    const nowIso = this.options.clock.nowIso();
    const nextVersion = app.version + 1;
    const nextAccessibilityStatus: AccessibilityStatus =
      nextNeedsGround || nextNeedsScribe
        ? app.accessibilityStatus === 'NONE'
          ? 'PENDING'
          : app.accessibilityStatus
        : 'NONE';

    const env = buildEventEnvelope({
      type: 'registration.application.updated.v1',
      producer: 'parikshahub_registration_svc',
      aggregateId: app.id,
      aggregateVersion: nextVersion,
      correlationId,
      clock: this.options.clock,
      payload: {
        applicationId: app.id,
        applicantId: app.applicantId,
        examCycleId: app.examCycleId,
        districtPreferences: nextDistrictPrefs,
        postPreferences: nextPostPrefs,
        needsGroundFloor: nextNeedsGround,
        needsScribe: nextNeedsScribe,
        version: nextVersion,
        updatedAt: nowIso
      }
    });

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        const lockedRes = await client.query<ApplicationDbRow>(
          'SELECT * FROM applications WHERE id = $1 FOR UPDATE',
          [applicationId]
        );
        const lockedRow = lockedRes.rows[0];
        if (!lockedRow) {
          throw new HttpProblemError({ status: 404, title: 'Application Not Found' });
        }
        const lockedApp = this.hydrateRow(lockedRow);
        this.assertEditable(lockedApp);

        const res = await client.query<ApplicationDbRow>(
          `UPDATE applications
           SET district_preferences = $1, post_preferences = $2, needs_ground_floor = $3,
               needs_scribe = $4, accessibility_status = $5, version = $6, updated_at = $7::timestamptz
           WHERE id = $8
           RETURNING *`,
          [
            JSON.stringify(nextDistrictPrefs),
            JSON.stringify(nextPostPrefs),
            nextNeedsGround,
            nextNeedsScribe,
            nextAccessibilityStatus,
            nextVersion,
            nowIso,
            applicationId
          ]
        );
        await enqueueOutboxEvent(client, env);
        await client.query('COMMIT');
        this.emittedEvents.push(env);
        const updatedRow = res.rows[0];
        if (!updatedRow) {
          throw new HttpProblemError({ status: 500, title: 'Failed to update preferences' });
        }
        return this.hydrateRow(updatedRow);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    app.districtPreferences = nextDistrictPrefs;
    app.postPreferences = nextPostPrefs;
    app.needsGroundFloor = nextNeedsGround;
    app.needsScribe = nextNeedsScribe;
    app.accessibilityStatus = nextAccessibilityStatus;
    app.version = nextVersion;
    app.updatedAt = nowIso;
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
    const app = await this.getByIdAsync(applicationId);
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

    const app = await this.getByIdAsync(applicationId);
    if (this.options.storage) {
      const head = await this.options.storage.exists(BUCKETS.PHOTOS, params.objectKey);
      if (!head.exists) {
        throw new HttpProblemError({
          status: 400,
          title: 'Photo Object Missing',
          detail: 'Uploaded photo object was not found in storage before commit'
        });
      }
    }

    const nextPhotoVersion = app.photoVersion + 1;
    const nextVersion = app.version + 1;
    const nowIso = this.options.clock.nowIso();

    const env = buildEventEnvelope({
      type: 'registration.application.photo-updated.v1',
      producer: 'parikshahub_registration_svc',
      aggregateId: app.id,
      aggregateVersion: nextVersion,
      correlationId,
      clock: this.options.clock,
      payload: {
        applicationId: app.id,
        applicantId: app.applicantId,
        examCycleId: app.examCycleId,
        photoVersion: nextPhotoVersion,
        objectKey: params.objectKey,
        sha256: params.sha256,
        updatedAt: nowIso
      }
    });

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        const updatedRes = await client.query<ApplicationDbRow>(
          `UPDATE applications
           SET photo_version = $1, photo_object_key = $2, photo_sha256 = $3,
               version = $4, updated_at = $5::timestamptz
           WHERE id = $6
           RETURNING *`,
          [nextPhotoVersion, params.objectKey, params.sha256, nextVersion, nowIso, app.id]
        );
        await client.query(
          `INSERT INTO application_documents (
            id, application_id, applicant_id, kind, version, object_key, sha256, content_type, size_bytes, created_at
          ) VALUES ($1,$2,$3,'PHOTO',$4,$5,$6,'image/jpeg',$7,$8::timestamptz)`,
          [
            newUuidV7(this.options.clock.nowMs()),
            app.id,
            app.applicantId,
            nextPhotoVersion,
            params.objectKey,
            params.sha256,
            params.sizeBytes,
            nowIso
          ]
        );
        await enqueueOutboxEvent(client, env);
        await client.query('COMMIT');
        this.emittedEvents.push(env);
        const updatedRow = updatedRes.rows[0];
        if (!updatedRow) {
          throw new HttpProblemError({ status: 500, title: 'Failed to commit photo' });
        }
        return this.hydrateRow(updatedRow);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    app.photoVersion = nextPhotoVersion;
    app.photoObjectKey = params.objectKey;
    app.photoSha256 = params.sha256;
    app.version = nextVersion;
    app.updatedAt = nowIso;
    this.recordDocumentMemory(app, {
      kind: 'PHOTO',
      version: nextPhotoVersion,
      objectKey: params.objectKey,
      sha256: params.sha256,
      contentType: 'image/jpeg',
      sizeBytes: params.sizeBytes,
      createdAt: nowIso
    });
    this.emittedEvents.push(env);
    return app;
  }

  async createDocumentPresign(
    applicationId: string,
    dto: z.infer<typeof DocumentPresignDto>
  ): Promise<{ objectKey: string; uploadUrl: string }> {
    if (dto.sizeBytes > 5_242_880) {
      throw new HttpProblemError({
        status: 400,
        title: 'Document Too Large',
        detail: 'Document must not exceed 5 MB'
      });
    }
    const app = await this.getByIdAsync(applicationId);
    const objectKey = StorageKeys.applicationDocument(
      app.examCycleId,
      app.applicantId,
      dto.kind,
      dto.sha256
    );
    const uploadUrl = this.options.storage
      ? await this.options.storage.getPresignedPutUrl(BUCKETS.PHOTOS, objectKey, dto.contentType, 300)
      : `http://minio.local/${BUCKETS.PHOTOS}/${objectKey}?presigned=1`;
    return { objectKey, uploadUrl };
  }

  async commitDocument(
    applicationId: string,
    dto: z.infer<typeof DocumentCommitDto>
  ): Promise<ApplicationDocumentRecord> {
    if (dto.sizeBytes > 5_242_880) {
      throw new HttpProblemError({
        status: 400,
        title: 'Document Too Large',
        detail: 'Document must not exceed 5 MB'
      });
    }
    const app = await this.getByIdAsync(applicationId);
    if (this.options.storage) {
      const head = await this.options.storage.exists(BUCKETS.PHOTOS, dto.objectKey);
      if (!head.exists) {
        throw new HttpProblemError({
          status: 400,
          title: 'Document Object Missing',
          detail: 'Uploaded document was not found in storage before commit'
        });
      }
    }

    const nowIso = this.options.clock.nowIso();
    const existingDocs = await this.listDocumentsAsync(applicationId);
    const nextDocVersion = existingDocs.filter((d) => d.kind === dto.kind).length + 1;
    const docRecord: ApplicationDocumentRecord = {
      id: newUuidV7(this.options.clock.nowMs()),
      applicationId: app.id,
      applicantId: app.applicantId,
      kind: dto.kind,
      version: nextDocVersion,
      objectKey: dto.objectKey,
      sha256: dto.sha256,
      contentType: dto.contentType,
      sizeBytes: dto.sizeBytes,
      createdAt: nowIso
    };

    if (this.options.pool) {
      await this.options.pool.query(
        `INSERT INTO application_documents (
          id, application_id, applicant_id, kind, version, object_key, sha256, content_type, size_bytes, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz)`,
        [
          docRecord.id,
          docRecord.applicationId,
          docRecord.applicantId,
          docRecord.kind,
          docRecord.version,
          docRecord.objectKey,
          docRecord.sha256,
          docRecord.contentType,
          docRecord.sizeBytes,
          docRecord.createdAt
        ]
      );
      if (dto.kind === 'ACCESSIBILITY_EVIDENCE' && app.accessibilityStatus === 'NONE') {
        await this.options.pool.query(
          "UPDATE applications SET accessibility_status = 'PENDING', updated_at = $1::timestamptz WHERE id = $2",
          [nowIso, app.id]
        );
      }
      return docRecord;
    }

    this.recordDocumentMemory(app, docRecord);
    if (dto.kind === 'ACCESSIBILITY_EVIDENCE' && app.accessibilityStatus === 'NONE') {
      app.accessibilityStatus = 'PENDING';
      app.updatedAt = nowIso;
    }
    return docRecord;
  }

  private recordDocumentMemory(
    app: ApplicationRecord,
    doc: Omit<ApplicationDocumentRecord, 'id' | 'applicationId' | 'applicantId'> & { id?: string }
  ): void {
    const list = this.documentsByAppId.get(app.id) ?? [];
    list.push({
      id: doc.id ?? newUuidV7(this.options.clock.nowMs()),
      applicationId: app.id,
      applicantId: app.applicantId,
      kind: doc.kind,
      version: doc.version,
      objectKey: doc.objectKey,
      sha256: doc.sha256,
      contentType: doc.contentType,
      sizeBytes: doc.sizeBytes,
      createdAt: doc.createdAt
    });
    this.documentsByAppId.set(app.id, list);
  }

  async listDocumentsAsync(applicationId: string): Promise<ApplicationDocumentRecord[]> {
    if (this.options.pool) {
      const res = await this.options.pool.query<{
        id: string;
        application_id: string;
        applicant_id: string;
        kind: DocumentKind;
        version: number;
        object_key: string;
        sha256: string;
        content_type: string;
        size_bytes: number;
        created_at: string;
      }>(
        'SELECT * FROM application_documents WHERE application_id = $1 ORDER BY created_at ASC',
        [applicationId]
      );
      return res.rows.map((r) => ({
        id: r.id,
        applicationId: r.application_id,
        applicantId: r.applicant_id,
        kind: r.kind,
        version: r.version,
        objectKey: r.object_key,
        sha256: r.sha256,
        contentType: r.content_type,
        sizeBytes: r.size_bytes,
        createdAt: r.created_at
      }));
    }
    return [...(this.documentsByAppId.get(applicationId) ?? [])];
  }

  async decideWaiver(
    applicationId: string,
    dto: z.infer<typeof ReviewDecisionDto>,
    decidedBy: string,
    correlationId: string
  ): Promise<ApplicationRecord> {
    const app = await this.getByIdAsync(applicationId);
    if (!app.waiverClaimed) {
      throw new HttpProblemError({
        status: 400,
        title: 'No Waiver Claimed',
        detail: 'Application did not claim a fee waiver'
      });
    }

    const nowIso = this.options.clock.nowIso();
    const nextStatus: ApplicationStatus =
      dto.approved && (app.status === 'SUBMITTED' || app.status === 'FEE_PENDING')
        ? 'COMPLETE'
        : !dto.approved && app.status === 'SUBMITTED' && !app.activeFeeSettled
          ? 'FEE_PENDING'
          : app.status;
    const nextVersion = app.version + 1;

    const env = buildEventEnvelope({
      type: 'registration.waiver.decided.v1',
      producer: 'parikshahub_registration_svc',
      aggregateId: app.id,
      aggregateVersion: nextVersion,
      correlationId,
      clock: this.options.clock,
      payload: {
        applicationId: app.id,
        applicantId: app.applicantId,
        examCycleId: app.examCycleId,
        approved: dto.approved,
        reason: dto.reason,
        decidedAt: nowIso
      }
    });

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        const res = await client.query<ApplicationDbRow>(
          `UPDATE applications
           SET waiver_approved = $1, waiver_decision_reason = $2, waiver_decided_by = $3,
               waiver_decided_at = $4::timestamptz, status = $5, version = $6, updated_at = $4::timestamptz
           WHERE id = $7
           RETURNING *`,
          [
            dto.approved,
            dto.reason ?? null,
            decidedBy,
            nowIso,
            nextStatus,
            nextVersion,
            app.id
          ]
        );
        await enqueueOutboxEvent(client, env);
        await client.query('COMMIT');
        this.emittedEvents.push(env);
        const updatedRow = res.rows[0];
        if (!updatedRow) throw new HttpProblemError({ status: 404, title: 'Application Not Found' });
        return this.hydrateRow(updatedRow);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    app.waiverApproved = dto.approved;
    app.waiverDecisionReason = dto.reason ?? null;
    app.waiverDecidedBy = decidedBy;
    app.waiverDecidedAt = nowIso;
    app.status = nextStatus;
    app.version = nextVersion;
    app.updatedAt = nowIso;
    this.emittedEvents.push(env);
    return app;
  }

  async decideAccessibility(
    applicationId: string,
    dto: z.infer<typeof ReviewDecisionDto>,
    decidedBy: string,
    correlationId: string
  ): Promise<ApplicationRecord> {
    const app = await this.getByIdAsync(applicationId);
    const nowIso = this.options.clock.nowIso();
    const nextAccStatus: AccessibilityStatus = dto.approved ? 'APPROVED' : 'REJECTED';
    const nextGroundFloor = dto.approved ? app.needsGroundFloor : false;
    const nextScribe = dto.approved ? app.needsScribe : false;
    const nextVersion = app.version + 1;

    const env = buildEventEnvelope({
      type: 'registration.accessibility.decided.v1',
      producer: 'parikshahub_registration_svc',
      aggregateId: app.id,
      aggregateVersion: nextVersion,
      correlationId,
      clock: this.options.clock,
      payload: {
        applicationId: app.id,
        applicantId: app.applicantId,
        examCycleId: app.examCycleId,
        approved: dto.approved,
        needsGroundFloor: nextGroundFloor,
        needsScribe: nextScribe,
        reason: dto.reason,
        decidedAt: nowIso
      }
    });

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        const res = await client.query<ApplicationDbRow>(
          `UPDATE applications
           SET accessibility_status = $1, accessibility_decision_reason = $2,
               accessibility_decided_by = $3, accessibility_decided_at = $4::timestamptz,
               needs_ground_floor = $5, needs_scribe = $6, version = $7, updated_at = $4::timestamptz
           WHERE id = $8
           RETURNING *`,
          [
            nextAccStatus,
            dto.reason ?? null,
            decidedBy,
            nowIso,
            nextGroundFloor,
            nextScribe,
            nextVersion,
            app.id
          ]
        );
        await enqueueOutboxEvent(client, env);
        await client.query('COMMIT');
        this.emittedEvents.push(env);
        const updatedRow = res.rows[0];
        if (!updatedRow) throw new HttpProblemError({ status: 404, title: 'Application Not Found' });
        return this.hydrateRow(updatedRow);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    app.accessibilityStatus = nextAccStatus;
    app.accessibilityDecisionReason = dto.reason ?? null;
    app.accessibilityDecidedBy = decidedBy;
    app.accessibilityDecidedAt = nowIso;
    app.needsGroundFloor = nextGroundFloor;
    app.needsScribe = nextScribe;
    app.version = nextVersion;
    app.updatedAt = nowIso;
    this.emittedEvents.push(env);
    return app;
  }

  async lockAllocationForExamCycle(examCycleId: string): Promise<number> {
    const nowIso = this.options.clock.nowIso();
    if (this.options.pool) {
      const res = await this.options.pool.query(
        'UPDATE applications SET allocation_locked = TRUE, updated_at = $1::timestamptz WHERE exam_cycle_id = $2 AND allocation_locked = FALSE',
        [nowIso, examCycleId]
      );
      for (const app of this.appsById.values()) {
        if (app.examCycleId === examCycleId) {
          app.allocationLocked = true;
          app.updatedAt = nowIso;
        }
      }
      return res.rowCount ?? 0;
    }

    let locked = 0;
    for (const app of this.appsById.values()) {
      if (app.examCycleId === examCycleId && !app.allocationLocked) {
        app.allocationLocked = true;
        app.updatedAt = nowIso;
        locked += 1;
      }
    }
    return locked;
  }

  async listDuplicateReviewsAsync(): Promise<DuplicateReviewRecord[]> {
    if (this.options.pool) {
      const res = await this.options.pool.query<{
        id: string;
        application_id: string;
        matched_application_id: string;
        exam_cycle_id: string;
        name_similarity: string;
        status: DuplicateReviewStatus;
        reviewed_by: string | null;
        resolution_note: string | null;
        created_at: string;
        updated_at: string;
      }>('SELECT * FROM duplicate_reviews ORDER BY created_at DESC');
      return res.rows.map((r) => ({
        id: r.id,
        applicationId: r.application_id,
        matchedApplicationId: r.matched_application_id,
        examCycleId: r.exam_cycle_id,
        nameSimilarity: Number(r.name_similarity),
        status: r.status,
        reviewedBy: r.reviewed_by,
        resolutionNote: r.resolution_note,
        createdAt: r.created_at,
        updatedAt: r.updated_at
      }));
    }
    return Array.from(this.duplicateReviews.values());
  }

  async resolveDuplicateReview(
    reviewId: string,
    dto: z.infer<typeof DuplicateResolveDto>,
    reviewedBy: string
  ): Promise<DuplicateReviewRecord> {
    const nowIso = this.options.clock.nowIso();
    if (this.options.pool) {
      const res = await this.options.pool.query<{
        id: string;
        application_id: string;
        matched_application_id: string;
        exam_cycle_id: string;
        name_similarity: string;
        status: DuplicateReviewStatus;
        reviewed_by: string | null;
        resolution_note: string | null;
        created_at: string;
        updated_at: string;
      }>(
        `UPDATE duplicate_reviews
         SET status = $1, reviewed_by = $2, resolution_note = $3, updated_at = $4::timestamptz
         WHERE id = $5
         RETURNING *`,
        [dto.status, reviewedBy, dto.note ?? null, nowIso, reviewId]
      );
      const row = res.rows[0];
      if (!row) {
        throw new HttpProblemError({ status: 404, title: 'Duplicate Review Not Found' });
      }
      return {
        id: row.id,
        applicationId: row.application_id,
        matchedApplicationId: row.matched_application_id,
        examCycleId: row.exam_cycle_id,
        nameSimilarity: Number(row.name_similarity),
        status: row.status,
        reviewedBy: row.reviewed_by,
        resolutionNote: row.resolution_note,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      };
    }

    const existing = this.duplicateReviews.get(reviewId);
    if (!existing) {
      throw new HttpProblemError({ status: 404, title: 'Duplicate Review Not Found' });
    }
    existing.status = dto.status;
    existing.reviewedBy = reviewedBy;
    existing.resolutionNote = dto.note ?? null;
    existing.updatedAt = nowIso;
    return existing;
  }

  handleFeeSettled(event: { id: string; applicationId: string }): { applied: boolean } {
    if (this.seenEvents.has(event.id)) {
      return { applied: false };
    }
    this.seenEvents.add(event.id);
    const app = this.appsById.get(event.applicationId);
    if (!app) {
      return { applied: false };
    }
    app.activeFeeSettled = true;
    if (app.status === 'COMPLETE') {
      return { applied: false };
    }
    if (canTransitionStatus(app.status, 'COMPLETE')) {
      app.status = 'COMPLETE';
    }
    app.version += 1;
    app.updatedAt = this.options.clock.nowIso();
    return { applied: true };
  }

  private async applyFeeSettledTx(
    client: PoolClient,
    applicationId: string
  ): Promise<{ applied: boolean }> {
    const res = await client.query<ApplicationDbRow>(
      'SELECT * FROM applications WHERE id = $1 FOR UPDATE',
      [applicationId]
    );
    const row = res.rows[0];
    if (!row) {
      return { applied: false };
    }
    const nowIso = this.options.clock.nowIso();
    if (row.status === 'COMPLETE') {
      if (!row.active_fee_settled) {
        await client.query(
          'UPDATE applications SET active_fee_settled = TRUE, updated_at = $1::timestamptz WHERE id = $2',
          [nowIso, applicationId]
        );
      }
      return { applied: false };
    }

    const nextStatus: ApplicationStatus = canTransitionStatus(row.status, 'COMPLETE')
      ? 'COMPLETE'
      : row.status;
    const updatedRes = await client.query<ApplicationDbRow>(
      `UPDATE applications
       SET active_fee_settled = TRUE, status = $1, version = version + 1, updated_at = $2::timestamptz
       WHERE id = $3
       RETURNING *`,
      [nextStatus, nowIso, applicationId]
    );
    if (updatedRes.rows[0]) {
      this.hydrateRow(updatedRes.rows[0]);
    }
    return { applied: true };
  }

  async handleBrokerEvent(raw: unknown): Promise<{ processed: boolean; duplicate: boolean }> {
    const env = raw as EventEnvelope | null | undefined;
    if (!env?.id || !env.type) {
      throw new Error('Malformed event envelope');
    }

    const extractStringField = (key: string): string => {
      const val = env.payload[key];
      return typeof val === 'string' ? val : '';
    };

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        const inboxRes = await consumeIdempotently(
          client,
          {
            eventId: env.id,
            consumer: 'parikshahub_registration_svc',
            clock: this.options.clock
          },
          async () => {
            if (env.type === 'payment.fee.settled.v1') {
              const appId = extractStringField('applicationId');
              if (appId) {
                await this.applyFeeSettledTx(client, appId);
              }
            } else if (env.type === 'allocation.run.completed.v1') {
              const cycleId = extractStringField('examCycleId');
              if (cycleId) {
                await client.query(
                  'UPDATE applications SET allocation_locked = TRUE, updated_at = $1::timestamptz WHERE exam_cycle_id = $2',
                  [this.options.clock.nowIso(), cycleId]
                );
              }
            } else if (env.type === 'control.exam-config.published.v1') {
              const windowRaw = env.payload.window as z.infer<typeof ExamConfigWindowDto> | undefined;
              if (windowRaw?.applicationOpenAt) {
                this.applyExamConfigWindow(windowRaw);
              }
            }
          }
        );
        await client.query('COMMIT');
        return { processed: inboxRes.processed, duplicate: inboxRes.duplicate };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    if (this.seenEvents.has(env.id)) {
      return { processed: false, duplicate: true };
    }
    if (env.type === 'payment.fee.settled.v1') {
      const appId = extractStringField('applicationId');
      this.handleFeeSettled({
        id: env.id,
        applicationId: appId
      });
    } else if (env.type === 'allocation.run.completed.v1') {
      this.seenEvents.add(env.id);
      await this.lockAllocationForExamCycle(extractStringField('examCycleId'));
    } else if (env.type === 'control.exam-config.published.v1') {
      this.seenEvents.add(env.id);
      const windowRaw = env.payload.window as z.infer<typeof ExamConfigWindowDto> | undefined;
      if (windowRaw?.applicationOpenAt) {
        this.applyExamConfigWindow(windowRaw);
      }
    }
    return { processed: true, duplicate: false };
  }

  async migratePlaintextPiiRows(): Promise<number> {
    if (!this.options.pool) return 0;
    const res = await this.options.pool.query<{
      id: string;
      email: string;
      mobile: string;
      dob: string | null;
    }>(
      `SELECT id, email, mobile, dob::text AS dob
       FROM applications
       WHERE email_enc IS NULL OR mobile_enc IS NULL OR dob_enc IS NULL OR dob IS NOT NULL`
    );
    let updated = 0;
    for (const row of res.rows) {
      if (row.email === '[ENCRYPTED]' && row.mobile === '[ENCRYPTED]' && row.dob === null) {
        continue;
      }
      const { emailEnc, mobileEnc, dobEnc } = this.encryptPii(
        row.email,
        row.mobile,
        row.dob ?? '1990-01-01'
      );
      const { mobileHmac, dobHmac } = this.computeBlindHmacs(row.mobile, row.dob ?? '1990-01-01');
      await this.options.pool.query(
        `UPDATE applications
         SET email = '[ENCRYPTED]', mobile = '[ENCRYPTED]', dob = NULL,
             email_enc = COALESCE(email_enc, $1),
             mobile_enc = COALESCE(mobile_enc, $2),
             dob_enc = COALESCE(dob_enc, $3),
             mobile_hmac = COALESCE(mobile_hmac, $4),
             dob_hmac = COALESCE(dob_hmac, $5)
         WHERE id = $6`,
        [emailEnc, mobileEnc, dobEnc, mobileHmac, dobHmac, row.id]
      );
      updated += 1;
    }
    return updated;
  }

  async checkInvariants(): Promise<{
    ok: boolean;
    checks: Array<{ name: string; ok: boolean; detail?: string }>;
  }> {
    if (!this.options.pool) {
      const rollNos = Array.from(this.appsById.values())
        .map((a) => a.rollNo)
        .filter((r): r is string => r !== null);
      const uniqueOk = new Set(rollNos).size === rollNos.length;
      return {
        ok: uniqueOk,
        checks: [{ name: 'roll_no_unique', ok: uniqueOk }]
      };
    }

    const dupRolls = await this.options.pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM (
         SELECT roll_no FROM applications WHERE roll_no IS NOT NULL GROUP BY roll_no HAVING COUNT(*) > 1
       ) t`
    );
    const rollUniqueOk = Number(dupRolls.rows[0]?.count ?? '0') === 0;

    const plainLeak = await this.options.pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM applications
       WHERE dob IS NOT NULL OR email <> '[ENCRYPTED]' OR mobile <> '[ENCRYPTED]' OR email_enc IS NULL`
    );
    const piiEncryptedOk = Number(plainLeak.rows[0]?.count ?? '0') === 0;

    return {
      ok: rollUniqueOk && piiEncryptedOk,
      checks: [
        { name: 'roll_no_unique', ok: rollUniqueOk },
        { name: 'pii_fields_encrypted', ok: piiEncryptedOk }
      ]
    };
  }
}
