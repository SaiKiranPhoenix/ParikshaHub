import { z } from 'zod';
import { loadConfig } from '@parikshahub/config';

const EnvSchema = z.object({
  SERVICE_NAME: z.string().default('parikshahub_identity_svc'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1),
  CONTROL_SVC_URL: z.string().url().optional(),
  REDIS_STATE_URL: z.string().min(1).optional(),
  JWT_ISSUER: z.string().default('https://parikshahub.local'),
  JWT_AUDIENCE: z.string().default('parikshahub-api'),
  HUB_SHARED_TOKEN_SALT: z.string().default('dev_hub_token_salt_change_in_prod'),
  OTP_DEV_ECHO: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true')
});

export type IdentityConfig = z.infer<typeof EnvSchema>;

export function getConfig(): IdentityConfig {
  return loadConfig(EnvSchema);
}
