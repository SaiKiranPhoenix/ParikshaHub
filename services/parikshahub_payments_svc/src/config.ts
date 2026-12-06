import { z } from 'zod';
import { loadConfig } from '@parikshahub/config';

const EnvSchema = z.object({
  SERVICE_NAME: z.string().default('parikshahub_payments_svc'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1),
  CONTROL_SVC_URL: z.string().url().optional(),
  RABBITMQ_URL: z.string().min(1).optional(),
  SIM_PAYMENT_URL: z.string().url().default('http://parikshahub-sim-payment-svc:3000'),
  PAYMENT_WEBHOOK_SECRET: z.string().default('dev_payment_webhook_secret_change_in_prod'),
  OUTBOX_POLL_MS: z.coerce.number().int().min(50).max(5000).default(250),
  RECONCILE_INTERVAL_MS: z.coerce.number().int().min(1000).max(60000).default(15_000),
  REFUND_INTERVAL_MS: z.coerce.number().int().min(500).max(60000).default(5_000)
});

export type PaymentsConfig = z.infer<typeof EnvSchema>;

export function getConfig(): PaymentsConfig {
  return loadConfig(EnvSchema);
}
