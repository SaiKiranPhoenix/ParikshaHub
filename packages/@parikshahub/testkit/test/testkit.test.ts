import { describe, it, expect } from 'vitest';
import {
  EventCapture,
  VirtualClock,
  assertInvariantsPass,
  buildAnswers,
  buildApplicant,
  buildKeyItems,
  createSeededRng,
  eventually
} from '../src/index.js';

describe('@parikshahub/testkit', () => {
  it('generates identical applicants and key items from the same seed', () => {
    const r1 = createSeededRng(42);
    const r2 = createSeededRng(42);

    const a1 = buildApplicant(r1, 1, '01950000-0000-7000-8000-000000000001');
    const a2 = buildApplicant(r2, 1, '01950000-0000-7000-8000-000000000001');
    expect(a1).toEqual(a2);

    expect(buildKeyItems(r1, 150)).toEqual(buildKeyItems(r2, 150));
    expect(buildAnswers(r1, 150)).toEqual(buildAnswers(r2, 150));
  });

  it('supports eventually() with VirtualClock and invariant assertions', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const target = clock.nowMs() + 100;
    await eventually(() => clock.nowMs() >= target, { clock, timeoutMs: 500, intervalMs: 25 });
    expect(clock.nowMs()).toBeGreaterThanOrEqual(target);

    const cap = new EventCapture();
    expect(cap.all()).toHaveLength(0);

    expect(() =>
      assertInvariantsPass([
        { service: 'payments', ok: true, checks: [{ name: 'INV-01', ok: true }] }
      ])
    ).not.toThrow();
    expect(() =>
      assertInvariantsPass([
        {
          service: 'payments',
          ok: false,
          checks: [{ name: 'INV-01', ok: false, detail: 'duplicate charge' }]
        }
      ])
    ).toThrow(/INV-01/);
  });
});
