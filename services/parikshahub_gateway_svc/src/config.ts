import { z } from 'zod';
import { loadConfig } from '@parikshahub/config';

const EnvSchema = z.object({
  SERVICE_NAME: z.string().default('parikshahub_gateway_svc'),
  PORT: z.coerce.number().int().positive().default(3000),
  JWT_ISSUER: z.string().default('https://parikshahub.local'),
  JWT_AUDIENCE: z.string().default('parikshahub-api'),
  CONTROL_SVC_URL: z.string().url().default('http://parikshahub-control-svc:3000'),
  IDENTITY_SVC_URL: z.string().url().default('http://parikshahub-identity-svc:3000'),
  REGISTRATION_SVC_URL: z.string().url().default('http://parikshahub-registration-svc:3000'),
  PAYMENTS_SVC_URL: z.string().url().default('http://parikshahub-payments-svc:3000'),
  ALLOCATION_SVC_URL: z.string().url().default('http://parikshahub-allocation-svc:3000'),
  ADMITCARD_SVC_URL: z.string().url().default('http://parikshahub-admitcard-svc:3000'),
  SCANNING_SVC_URL: z.string().url().default('http://parikshahub-scanning-svc:3000'),
  ATTENDANCE_SVC_URL: z.string().url().default('http://parikshahub-attendance-svc:3000'),
  ANSWERKEY_SVC_URL: z.string().url().default('http://parikshahub-answerkey-svc:3000'),
  SCORING_SVC_URL: z.string().url().default('http://parikshahub-scoring-svc:3000'),
  MERIT_SVC_URL: z.string().url().default('http://parikshahub-merit-svc:3000'),
  RESULTS_SVC_URL: z.string().url().default('http://parikshahub-results-svc:3000'),
  NOTIFICATION_SVC_URL: z.string().url().default('http://parikshahub-notification-svc:3000'),
  DEPARTMENT_SVC_URL: z.string().url().default('http://parikshahub-department-svc:3000'),
  QUERY_SVC_URL: z.string().url().default('http://parikshahub-query-svc:3000'),
  AUDIT_SVC_URL: z.string().url().default('http://parikshahub-audit-svc:3000'),
  REDIS_STATE_URL: z.string().min(1).optional(),
  HUB_SHARED_TOKEN_SALT: z.string().default('dev_hub_token_salt_change_in_prod'),
  SLOW_REQUEST_MS: z.coerce.number().int().positive().default(1_000),
  ACCESS_LOG_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0.1)
});

export type GatewayConfig = z.infer<typeof EnvSchema>;

export function getConfig(): GatewayConfig {
  return loadConfig(EnvSchema);
}
