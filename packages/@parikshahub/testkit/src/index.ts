import type { VirtualClock } from '@parikshahub/clock';
import type { EventEnvelope } from '@parikshahub/events';
import type { AnswerOption, CandidateAnswer, KeyItemSpec } from '@parikshahub/marks';

export { VirtualClock } from '@parikshahub/clock';

export interface SeededRng {
  next: () => number;
  int: (minInclusive: number, maxInclusive: number) => number;
  pick: <T>(items: readonly T[]) => T;
  bool: (probTrue?: number) => boolean;
}

export function seededUuidV7(rng: SeededRng, timestampMs: number): string {
  const ts = Math.floor(timestampMs);
  const bytes = new Uint8Array(16);
  const high = Math.floor(ts / 0x10000);
  const low = ts & 0xffff;
  bytes[0] = (high >>> 24) & 0xff;
  bytes[1] = (high >>> 16) & 0xff;
  bytes[2] = (high >>> 8) & 0xff;
  bytes[3] = high & 0xff;
  bytes[4] = (low >>> 8) & 0xff;
  bytes[5] = low & 0xff;
  for (let i = 6; i < 16; i++) {
    bytes[i] = rng.int(0, 255);
  }
  bytes[6] = 0x70 | ((bytes[6] ?? 0) & 0x0f);
  bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Mulberry32 deterministic PRNG so any seed reproduces identical test datasets & fault schedules.
 */
export function createSeededRng(seed: number): SeededRng {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (minInclusive: number, maxInclusive: number): number => {
    return minInclusive + Math.floor(next() * (maxInclusive - minInclusive + 1));
  };
  const pick = <T>(items: readonly T[]): T => {
    const item = items[int(0, items.length - 1)];
    if (item === undefined) {
      throw new Error('Cannot pick from empty array');
    }
    return item;
  };
  const bool = (probTrue = 0.5): boolean => next() < probTrue;
  return { next, int, pick, bool };
}

export interface SyntheticApplicant {
  applicantId: string;
  applicationId: string;
  examCycleId: string;
  fullName: string;
  dob: string;
  email: string;
  mobile: string;
  rollNo: string;
  submittedSeq: number;
  districtPreferences: [string, string, string];
  postPreferences: string[];
  needsGroundFloor: boolean;
  needsScribe: boolean;
  waiverClaimed: boolean;
}

const DISTRICTS = Array.from({ length: 30 }, (_, i) => `D${String(i + 1).padStart(2, '0')}`);
const OPTIONS: readonly AnswerOption[] = ['A', 'B', 'C', 'D'];

export function buildApplicant(
  rng: SeededRng,
  seq: number,
  examCycleId: string,
  clockMs = 1_765_000_000_000
): SyntheticApplicant {
  const d1 = rng.pick(DISTRICTS);
  const d2 = rng.pick(DISTRICTS.filter((d) => d !== d1));
  const d3 = rng.pick(DISTRICTS.filter((d) => d !== d1 && d !== d2));
  const year = rng.int(1992, 2004);
  const month = String(rng.int(1, 12)).padStart(2, '0');
  const day = String(rng.int(1, 28)).padStart(2, '0');

  return {
    applicantId: seededUuidV7(rng, clockMs + seq),
    applicationId: seededUuidV7(rng, clockMs + seq),
    examCycleId,
    fullName: `Candidate ${String(seq)}`,
    dob: `${String(year)}-${month}-${day}`,
    email: `cand${String(seq)}@parikshahub.test`,
    mobile: `9${String(100000000 + seq).slice(0, 9)}`,
    rollNo: `SSRB26${String(seq).padStart(7, '0')}`,
    submittedSeq: seq,
    districtPreferences: [d1, d2, d3],
    postPreferences: [`POST_${String(rng.int(1, 20)).padStart(2, '0')}`],
    needsGroundFloor: rng.bool(0.03),
    needsScribe: rng.bool(0.01),
    waiverClaimed: rng.bool(0.1)
  };
}

export function buildKeyItems(rng: SeededRng, count = 150): KeyItemSpec[] {
  const items: KeyItemSpec[] = [];
  for (let q = 1; q <= count; q++) {
    items.push({
      questionNo: q,
      status: 'ACTIVE',
      accepted: [rng.pick(OPTIONS)]
    });
  }
  return items;
}

export function buildAnswers(rng: SeededRng, count = 150): CandidateAnswer[] {
  const out: CandidateAnswer[] = [];
  for (let i = 0; i < count; i++) {
    const r = rng.next();
    if (r < 0.1) out.push(null);
    else out.push(rng.pick(OPTIONS));
  }
  return out;
}

export class EventCapture {
  private readonly events: EventEnvelope[] = [];

  record(event: EventEnvelope): void {
    this.events.push(event);
  }

  all(): readonly EventEnvelope[] {
    return this.events;
  }

  byType(type: string): EventEnvelope[] {
    return this.events.filter((e) => e.type === type);
  }

  clear(): void {
    this.events.length = 0;
  }
}

export async function eventually(
  predicate: () => Promise<boolean> | boolean,
  options: { timeoutMs?: number; intervalMs?: number; clock?: VirtualClock } = {}
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 2_000;
  const intervalMs = options.intervalMs ?? 20;
  const maxSteps = Math.max(1, Math.ceil(timeoutMs / intervalMs));

  for (let i = 0; i < maxSteps; i++) {
    if (await predicate()) return;
    if (options.clock) {
      options.clock.advanceBy(intervalMs);
      await Promise.resolve();
    } else {
      await new Promise((resolve) => {
        setTimeout(resolve, intervalMs);
      });
    }
  }
  if (await predicate()) return;
  throw new Error(`eventually() timed out after ${String(timeoutMs)}ms`);
}

export interface InvariantCheckReport {
  service: string;
  ok: boolean;
  checks: Array<{ name: string; ok: boolean; detail?: string }>;
}

export function assertInvariantsPass(reports: readonly InvariantCheckReport[]): void {
  const failures: string[] = [];
  for (const rep of reports) {
    if (!rep.ok) {
      const bad = rep.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail ?? 'failed'}`);
      failures.push(`${rep.service} -> ${bad.join(', ')}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`Invariant violations detected:\n${failures.join('\n')}`);
  }
}
