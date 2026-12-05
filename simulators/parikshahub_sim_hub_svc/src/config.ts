import { z } from 'zod';
import { loadConfig } from '@parikshahub/config';

const EnvSchema = z.object({
  SERVICE_NAME: z.string().default('parikshahub_sim_hub_svc'),
  PORT: z.coerce.number().int().positive().default(3000),
  CONTROL_SVC_URL: z.string().url().optional(),
  SCANNING_SVC_URL: z.string().url().default('http://parikshahub-scanning-svc:3000')
});

export type SimHubConfig = z.infer<typeof EnvSchema>;

export function getConfig(): SimHubConfig {
  return loadConfig(EnvSchema);
}
