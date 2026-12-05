import { z } from 'zod';
import { loadConfig } from '@parikshahub/config';

const EnvSchema = z.object({
  SERVICE_NAME: z.string().default('parikshahub_control_svc'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1),
  REDIS_STATE_URL: z.string().min(1).optional(),
  RABBITMQ_URL: z.string().min(1).optional(),
  ALLOW_VIRTUAL_CLOCK: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true')
});

export type ControlConfig = z.infer<typeof EnvSchema>;

export function getConfig(): ControlConfig {
  return loadConfig(EnvSchema);
}
