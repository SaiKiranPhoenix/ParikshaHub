import { describe, it, expect } from 'vitest';
import {
  newUuidV7,
  isValidUuidV7,
  parseUuidV7,
  extractUuidV7TimestampMs
} from '../src/index.js';

describe('@parikshahub/ids', () => {
  it('generates valid RFC 9562 UUIDv7 with extractable timestamp', () => {
    const ts = 1_765_000_000_123;
    const id = newUuidV7(ts);
    expect(isValidUuidV7(id)).toBe(true);
    expect(extractUuidV7TimestampMs(id)).toBe(ts);
  });

  it('produces lexicographically sortable IDs within the same millisecond and across milliseconds', () => {
    const t0 = 1_765_000_001_000;
    const a = newUuidV7(t0);
    const b = newUuidV7(t0);
    const c = newUuidV7(t0 + 1);
    expect(a < b).toBe(true);
    expect(b < c).toBe(true);
  });

  it('rejects non-v7 UUIDs in parseUuidV7', () => {
    expect(() => parseUuidV7('550e8400-e29b-41d4-a716-446655440000')).toThrow();
    expect(() => parseUuidV7('not-a-uuid')).toThrow();
  });
});
