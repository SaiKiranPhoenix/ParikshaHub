import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

describe('tools/board_progress', () => {
  it('parses COMPLETION_BOARD.md and outputs section and tier summaries', () => {
    const script = path.resolve(import.meta.dirname, 'index.mjs');
    const out = execFileSync(process.execPath, [script], { encoding: 'utf8' });
    expect(out).toContain('ParikshaHub Board Progress');
    expect(out).toContain('By Tier:');
    expect(out).toContain('P0:');
  });
});
