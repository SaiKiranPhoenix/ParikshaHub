import { z } from 'zod';
import { loadConfig } from '@parikshahub/config';

const EnvSchema = z.object({
  SERVICE_NAME: z.string().default('parikshahub_notification_svc'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1),
  CONTROL_SVC_URL: z.string().url().optional(),
  REDIS_STATE_URL: z.string().optional(),
  SMS_SIM_URL: z.string().default('http://parikshahub-sim-sms-svc:3000'),
  WHATSAPP_SIM_URL: z.string().default('http://parikshahub-sim-whatsapp-svc:3000')
});

export function getConfig() {
  return loadConfig(EnvSchema);
}
