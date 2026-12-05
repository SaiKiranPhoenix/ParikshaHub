import { z } from 'zod';
import { loadConfig } from '@parikshahub/config';

const EnvSchema = z.object({
  SERVICE_NAME: z.string().default('parikshahub_sim_department_svc'),
  PORT: z.coerce.number().int().positive().default(3000),
  CONTROL_SVC_URL: z.string().url().optional()
});

export function getConfig() {
  return loadConfig(EnvSchema);
}
