import { z } from 'zod';
import { loadConfig } from '@parikshahub/config';

const EnvSchema = z.object({
  SERVICE_NAME: z.string().default('parikshahub_sim_sms_svc'),
  PORT: z.coerce.number().int().positive().default(3000),
  CONTROL_SVC_URL: z.string().url().optional(),
  SEED: z.coerce.number().int().default(42)
});

export function getConfig() {
  return loadConfig(EnvSchema);
}
