import { z } from 'zod';
import { loadConfig } from '@parikshahub/config';

const EnvSchema = z.object({
  SERVICE_NAME: z.string().default('parikshahub_sim_payment_svc'),
  PORT: z.coerce.number().int().positive().default(3000),
  CONTROL_SVC_URL: z.string().url().optional(),
  PAYMENT_WEBHOOK_SECRET: z.string().default('dev_payment_webhook_secret_change_in_prod')
});

export type SimPayConfig = z.infer<typeof EnvSchema>;

export function getConfig(): SimPayConfig {
  return loadConfig(EnvSchema);
}
