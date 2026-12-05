import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { VirtualClock, type Clock } from '@parikshahub/clock';
import { sha256Hex } from '@parikshahub/crypto';
import { buildEventEnvelope, type EventEnvelope } from '@parikshahub/events';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';
import { enqueueOutboxEvent } from '@parikshahub/outbox';
import { buildApplicant, createSeededRng } from '@parikshahub/testkit';
import { buildReferenceCatalogue, type ReferenceCatalogue } from './catalogue.js';

export const CLOCK_REDIS_KEY = 'ctl:clock:snapshot';
export const CLOCK_PUBSUB_CHANNEL = 'ctl:clock:updates';
export const FLAGS_REDIS_KEY = 'ctl:flags:snapshot';

export interface FeatureFlagsSnapshot {
  maintenanceMode: boolean;
  readOnlyMode: boolean;
  reason?: string;
  updatedAt: string;
}

export interface ExamWindows {
  applicationOpenAt: string;
  applicationCloseAt: string;
  correctionCloseAt: string;
  allocationFreezeAt: string;
  admitCardReleaseAt: string;
  objectionOpenAt: string;
  objectionCloseAt: string;
  resultPublishAt: string;
}

export interface ExamConfigRecord {
  id: string;
  examCycleId: string;
  version: number;
  name: string;
  feePaise: number;
  objectionFeePaise: number;
  windows: ExamWindows;
  publishedAt: string;
}

export interface SeedRunSummary {
  id: string;
  examCycleId: string;
  seed: number;
  scale: 'tiny' | 'small' | 'medium' | 'large';
  applicantCount: number;
  centreCount: number;
  datasetHash: string;
  createdAt: string;
}

const SCALE_COUNTS: Record<'tiny' | 'small' | 'medium' | 'large', number> = {
  tiny: 20,
  small: 1_000,
  medium: 10_000,
  large: 100_000
};

export class ControlService {
  private readonly virtualClock: VirtualClock;
  private currentConfig: ExamConfigRecord;
  private readonly catalogue: ReferenceCatalogue;
  private readonly emittedEvents: EventEnvelope[] = [];
  private featureFlags: FeatureFlagsSnapshot;

  constructor(
    private readonly options: {
      allowVirtualClock: boolean;
      initialClockMs?: number;
      pool?: Pool;
      redisState?: Redis;
    }
  ) {
    const startMs = options.initialClockMs ?? 1_796_464_800_000; // 2026-12-05T10:00:00Z
    this.virtualClock = new VirtualClock(startMs, { frozen: false });
    this.catalogue = buildReferenceCatalogue(42);
    this.currentConfig = this.buildDefaultExamConfig(startMs);
    this.featureFlags = {
      maintenanceMode: false,
      readOnlyMode: false,
      updatedAt: this.virtualClock.nowIso()
    };
  }

  getClock(): Clock {
    return this.virtualClock;
  }

  getCatalogue(): ReferenceCatalogue {
    return this.catalogue;
  }

  getEmittedEvents(): readonly EventEnvelope[] {
    return this.emittedEvents;
  }

  private buildDefaultExamConfig(baseMs: number): ExamConfigRecord {
    const day = 86_400_000;
    const cycleId = '01950000-0000-7000-8000-000000000001';
    const vClock = new VirtualClock(baseMs, { frozen: true });
    const isoAt = (offsetMs: number) => {
      vClock.set(baseMs + offsetMs);
      return vClock.nowIso();
    };
    return {
      id: newUuidV7(baseMs),
      examCycleId: cycleId,
      version: 1,
      name: 'SSRB Combined Recruitment 2026',
      feePaise: 50_000,
      objectionFeePaise: 10_000,
      windows: {
        applicationOpenAt: isoAt(-30 * day),
        applicationCloseAt: isoAt(10 * day),
        correctionCloseAt: isoAt(12 * day),
        allocationFreezeAt: isoAt(20 * day),
        admitCardReleaseAt: isoAt(22 * day),
        objectionOpenAt: isoAt(30 * day),
        objectionCloseAt: isoAt(35 * day),
        resultPublishAt: isoAt(45 * day)
      },
      publishedAt: isoAt(0)
    };
  }

  async initFromRedis(): Promise<void> {
    if (!this.options.redisState) return;
    const raw = await this.options.redisState.get(CLOCK_REDIS_KEY);
    if (raw) {
      const snap = JSON.parse(raw) as { nowMs: number; frozen: boolean };
      this.virtualClock.set(snap.nowMs);
      if (snap.frozen) this.virtualClock.freeze();
      else this.virtualClock.resume();
    } else {
      await this.persistClockSnapshot();
    }
    const rawFlags = await this.options.redisState.get(FLAGS_REDIS_KEY);
    if (rawFlags) {
      this.featureFlags = JSON.parse(rawFlags) as FeatureFlagsSnapshot;
    }
  }

  getFeatureFlags(): FeatureFlagsSnapshot {
    return { ...this.featureFlags };
  }

  async setFeatureFlags(input: {
    maintenanceMode?: boolean;
    readOnlyMode?: boolean;
    reason?: string;
  }): Promise<FeatureFlagsSnapshot> {
    this.featureFlags = {
      maintenanceMode: input.maintenanceMode ?? this.featureFlags.maintenanceMode,
      readOnlyMode: input.readOnlyMode ?? this.featureFlags.readOnlyMode,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      updatedAt: this.virtualClock.nowIso()
    };
    if (this.options.redisState) {
      await this.options.redisState.set(FLAGS_REDIS_KEY, JSON.stringify(this.featureFlags));
    }
    return this.getFeatureFlags();
  }

  private async persistClockSnapshot(): Promise<void> {
    const payload = JSON.stringify({
      nowMs: this.virtualClock.nowMs(),
      frozen: this.virtualClock.isFrozen()
    });
    if (this.options.redisState) {
      await this.options.redisState.set(CLOCK_REDIS_KEY, payload);
      await this.options.redisState.publish(CLOCK_PUBSUB_CHANNEL, payload);
    }
  }

  private assertVirtualClockAllowed(): void {
    if (!this.options.allowVirtualClock) {
      throw new HttpProblemError({
        status: 403,
        title: 'Virtual Clock Disabled',
        detail: 'Virtual clock mutations are disabled in strict production mode'
      });
    }
  }

  getClockSnapshot() {
    return {
      nowMs: this.virtualClock.nowMs(),
      nowIso: this.virtualClock.nowIso(),
      frozen: this.virtualClock.isFrozen()
    };
  }

  async setClock(
    params: { nowMs: number; frozen?: boolean; reason?: string },
    correlationId: string
  ) {
    this.assertVirtualClockAllowed();
    this.virtualClock.set(params.nowMs);
    if (params.frozen === true) this.virtualClock.freeze();
    if (params.frozen === false) this.virtualClock.resume();
    await this.persistClockSnapshot();
    await this.recordClockEvent(correlationId, params.reason);
    return this.getClockSnapshot();
  }

  async advanceClock(params: { deltaMs: number; reason?: string }, correlationId: string) {
    this.assertVirtualClockAllowed();
    this.virtualClock.advanceBy(params.deltaMs);
    await this.persistClockSnapshot();
    await this.recordClockEvent(correlationId, params.reason);
    return this.getClockSnapshot();
  }

  async freezeClock(correlationId: string) {
    this.assertVirtualClockAllowed();
    this.virtualClock.freeze();
    await this.persistClockSnapshot();
    await this.recordClockEvent(correlationId, 'freeze');
    return this.getClockSnapshot();
  }

  async resumeClock(correlationId: string) {
    this.assertVirtualClockAllowed();
    this.virtualClock.resume();
    await this.persistClockSnapshot();
    await this.recordClockEvent(correlationId, 'resume');
    return this.getClockSnapshot();
  }

  private async recordClockEvent(correlationId: string, reason?: string): Promise<void> {
    const env = buildEventEnvelope({
      type: 'control.clock.changed.v1',
      producer: 'parikshahub_control_svc',
      aggregateId: 'global-clock',
      aggregateVersion: 1,
      correlationId,
      clock: this.virtualClock,
      payload: {
        nowMs: this.virtualClock.nowMs(),
        frozen: this.virtualClock.isFrozen(),
        ...(reason ? { reason } : {}),
        changedAt: this.virtualClock.nowIso()
      }
    });
    this.emittedEvents.push(env);
    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        await enqueueOutboxEvent(client, env);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }
  }

  getCurrentExamConfig(): ExamConfigRecord {
    return this.currentConfig;
  }

  async publishExamConfig(
    input: {
      examCycleId?: string;
      name: string;
      feePaise: number;
      objectionFeePaise: number;
      windows: ExamWindows;
    },
    correlationId: string
  ): Promise<ExamConfigRecord> {
    const examCycleId = input.examCycleId ?? this.currentConfig.examCycleId;
    const nextVersion =
      examCycleId === this.currentConfig.examCycleId ? this.currentConfig.version + 1 : 1;
    const record: ExamConfigRecord = {
      id: newUuidV7(this.virtualClock.nowMs()),
      examCycleId,
      version: nextVersion,
      name: input.name,
      feePaise: input.feePaise,
      objectionFeePaise: input.objectionFeePaise,
      windows: input.windows,
      publishedAt: this.virtualClock.nowIso()
    };

    const env = buildEventEnvelope({
      type: 'control.exam-config.published.v1',
      producer: 'parikshahub_control_svc',
      aggregateId: examCycleId,
      aggregateVersion: nextVersion,
      correlationId,
      clock: this.virtualClock,
      payload: {
        examCycleId,
        version: nextVersion,
        name: record.name,
        feePaise: record.feePaise,
        objectionFeePaise: record.objectionFeePaise,
        windows: record.windows
      }
    });

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO exam_configs (id, exam_cycle_id, version, name, fee_paise, objection_fee_paise, windows, published_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)`,
          [
            record.id,
            record.examCycleId,
            record.version,
            record.name,
            record.feePaise,
            record.objectionFeePaise,
            JSON.stringify(record.windows),
            record.publishedAt
          ]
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

    this.currentConfig = record;
    this.emittedEvents.push(env);
    return record;
  }

  async runDeterministicSeed(params: {
    examCycleId?: string;
    scale: 'tiny' | 'small' | 'medium' | 'large';
    seed: number;
  }): Promise<SeedRunSummary> {
    const examCycleId = params.examCycleId ?? this.currentConfig.examCycleId;
    const applicantCount = SCALE_COUNTS[params.scale];
    const rng = createSeededRng(params.seed);

    // Hash the deterministic sample stream incrementally without holding large arrays in RAM
    let rollingHash = sha256Hex(`${examCycleId}:${String(params.seed)}:${params.scale}`);
    const sampleSize = Math.min(applicantCount, 200);
    for (let i = 1; i <= sampleSize; i++) {
      const app = buildApplicant(rng, i, examCycleId, 1_765_000_000_000);
      rollingHash = sha256Hex(`${rollingHash}:${app.rollNo}:${app.districtPreferences.join(',')}`);
    }

    const summary: SeedRunSummary = {
      id: newUuidV7(this.virtualClock.nowMs()),
      examCycleId,
      seed: params.seed,
      scale: params.scale,
      applicantCount,
      centreCount: this.catalogue.centres.length,
      datasetHash: rollingHash,
      createdAt: this.virtualClock.nowIso()
    };

    if (this.options.pool) {
      await this.options.pool.query(
        `INSERT INTO seed_runs (id, exam_cycle_id, seed, scale, applicant_count, centre_count, dataset_hash, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)`,
        [
          summary.id,
          summary.examCycleId,
          summary.seed,
          summary.scale,
          summary.applicantCount,
          summary.centreCount,
          summary.datasetHash,
          summary.createdAt
        ]
      );
    }

    return summary;
  }
}
