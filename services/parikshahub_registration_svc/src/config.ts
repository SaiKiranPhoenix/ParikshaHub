import { z } from 'zod';
import { loadConfig } from '@parikshahub/config';

const EnvSchema = z.object({
  SERVICE_NAME: z.string().default('parikshahub_registration_svc'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1),
  CONTROL_SVC_URL: z.string().url().optional(),
  RABBITMQ_URL: z.string().min(1).optional(),
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default('ap-south-1'),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
  FIELD_ENCRYPTION_KEY: z.string().min(16).default('dev_reg_field_enc_key_32bytes_min'),
  PII_HMAC_SECRET: z.string().min(16).default('dev_reg_pii_hmac_secret_change_prod'),
  OUTBOX_POLL_MS: z.coerce.number().int().min(50).max(5000).default(250)
});

export type RegistrationConfig = z.infer<typeof EnvSchema>;

export function getConfig(): RegistrationConfig {
  return loadConfig(EnvSchema);
}
