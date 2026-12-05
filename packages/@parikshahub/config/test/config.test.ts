import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { ConfigValidationError, loadConfig, redactSecrets } from '../src/index.js';

describe('@parikshahub/config', () => {
  it('loads valid configuration with defaults', () => {
    const Schema = z.object({
      PORT: z.coerce.number().int().positive().default(3000),
      SERVICE_NAME: z.string().min(1)
    });
    const cfg = loadConfig(Schema, { SERVICE_NAME: 'payments' });
    expect(cfg).toEqual({ PORT: 3000, SERVICE_NAME: 'payments' });
  });

  it('throws ConfigValidationError with readable messages on missing fields', () => {
    const Schema = z.object({
      DATABASE_URL: z.string().min(1)
    });
    expect(() => loadConfig(Schema, {})).toThrowError(ConfigValidationError);
    try {
      loadConfig(Schema, {});
    } catch (err) {
      expect((err as ConfigValidationError).issues[0]).toContain('DATABASE_URL');
    }
  });

  it('redacts sensitive keys without mutating non-secrets', () => {
    const redacted = redactSecrets({
      PORT: 3000,
      DATABASE_URL: 'postgres://user:pass@host/db',
      JWT_SECRET: 'supersecret',
      CUSTOM_FLAG: 'abc'
    });
    expect(redacted).toEqual({
      PORT: 3000,
      DATABASE_URL: '[REDACTED]',
      JWT_SECRET: '[REDACTED]',
      CUSTOM_FLAG: 'abc'
    });
  });
});
