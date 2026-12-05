import { describe, it, expect } from 'vitest';
import { runScenarios } from '../src/scenarios.js';

describe('tools/parikshahub_scenarios (TST-04..06)', () => {
  it('runs all P0 & implemented P1 scenarios deterministically from a seed', async () => {
    const r1 = await runScenarios('all', { seed: 42, scale: 'small' });
    const r2 = await runScenarios('all', { seed: 42, scale: 'small' });

    expect(r1.allPassed).toBe(true);
    expect(r1.verdicts.map((v) => v.detail)).toEqual(r2.verdicts.map((v) => v.detail));
  });
});
