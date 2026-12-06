import { z } from 'zod';
import { loadConfig } from '@parikshahub/config';

const EnvSchema = z.object({
  SERVICE_NAME: z.string().default('parikshahub_admitcard_svc'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1),
  CONTROL_SVC_URL: z.string().url().optional(),
  RABBITMQ_URL: z.string().min(1).optional(),
  OUTBOX_POLL_MS: z.coerce.number().int().positive().default(500),
  LEASE_SWEEP_MS: z.coerce.number().int().positive().default(5_000),
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default('ap-south-1'),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional()
});

export type AdmitCardConfig = z.infer<typeof EnvSchema>;

export function getConfig(): AdmitCardConfig {
  return loadConfig(EnvSchema);
}
