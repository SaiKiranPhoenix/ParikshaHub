import { type ZodType, type ZodTypeDef } from 'zod';

const DEFAULT_SECRET_PATTERNS = [
  /password/i,
  /secret/i,
  /token/i,
  /key/i,
  /dsn/i,
  /database_url/i,
  /rabbitmq_url/i,
  /redis_.*url/i
];

export class ConfigValidationError extends Error {
  public readonly issues: string[];

  constructor(issues: string[]) {
    super(`Configuration validation failed:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.name = 'ConfigValidationError';
    this.issues = issues;
  }
}

export function loadConfig<TOut, TDef extends ZodTypeDef = ZodTypeDef, TIn = unknown>(
  schema: ZodType<TOut, TDef, TIn>,
  env: Record<string, string | undefined> = process.env
): TOut {
  const result = schema.safeParse(env);
  if (!result.success) {
    const issues = result.error.issues.map(
      (issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`
    );
    throw new ConfigValidationError(issues);
  }
  return result.data;
}

export function redactSecrets(
  input: Record<string, unknown>,
  extraSecretKeys: string[] = []
): Record<string, unknown> {
  const extraSet = new Set(extraSecretKeys.map((k) => k.toLowerCase()));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    const isSecret =
      extraSet.has(k.toLowerCase()) || DEFAULT_SECRET_PATTERNS.some((re) => re.test(k));
    out[k] = isSecret && v !== undefined && v !== '' ? '[REDACTED]' : v;
  }
  return out;
}
