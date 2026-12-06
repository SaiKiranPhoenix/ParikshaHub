import { z } from 'zod';
import { loadConfig } from '@parikshahub/config';

const EnvSchema = z.object({
  SERVICE_NAME: z.string().default('parikshahub_allocation_svc'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1),
  CONTROL_SVC_URL: z.string().url().optional(),
  RABBITMQ_URL: z.string().min(1).optional(),
  OUTBOX_POLL_MS: z.coerce.number().int().positive().default(500)
});

export type AllocationConfig = z.infer<typeof EnvSchema>;

export function getConfig(): AllocationConfig {
  return loadConfig(EnvSchema);
}
