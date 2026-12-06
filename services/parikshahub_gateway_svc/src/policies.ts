import { RoleSchema, type Role } from '@parikshahub/contracts';

export type UpstreamKey =
  | 'identity'
  | 'control'
  | 'registration'
  | 'payments'
  | 'allocation'
  | 'admitcard'
  | 'scanning'
  | 'attendance'
  | 'answerkey'
  | 'scoring'
  | 'merit'
  | 'results'
  | 'notification'
  | 'department'
  | 'query'
  | 'audit';

export type AuthMode = 'PUBLIC' | 'JWT' | 'HUB_TOKEN' | 'DEPT_KEY';

export type RateLimitClass = 'OTP' | 'LOOKUP' | 'PUBLIC' | 'AUTH_USER' | 'HUB' | 'DEPT';

export interface RoutePolicy {
  prefix: string;
  stripPrefix: string;
  upstream: UpstreamKey;
  authMode: AuthMode;
  rateLimitClass: RateLimitClass;
  roles?: readonly Role[];
  timeoutMs?: number;
}

/**
 * Declarative deny-by-default routing & RBAC policy table (GW-03, GW-06, GW-08, GW-09).
 * Ordered most-specific prefix first. Any path not matched here is denied (403).
 * Read routes (results, admit status, QR verify) route strictly to query_svc.
 */
export const ROUTE_POLICIES: readonly RoutePolicy[] = [
  // Public auth & read-only lookup routes
  {
    prefix: '/api/public/auth/otp',
    stripPrefix: '/api/public',
    upstream: 'identity',
    authMode: 'PUBLIC',
    rateLimitClass: 'OTP'
  },
  {
    prefix: '/api/public/auth',
    stripPrefix: '/api/public',
    upstream: 'identity',
    authMode: 'PUBLIC',
    rateLimitClass: 'PUBLIC'
  },
  {
    prefix: '/api/public/results',
    stripPrefix: '/api/public',
    upstream: 'query',
    authMode: 'PUBLIC',
    rateLimitClass: 'LOOKUP'
  },
  {
    prefix: '/api/public/verify',
    stripPrefix: '/api/public',
    upstream: 'query',
    authMode: 'PUBLIC',
    rateLimitClass: 'LOOKUP'
  },
  {
    prefix: '/api/public/answerkeys',
    stripPrefix: '/api/public',
    upstream: 'answerkey',
    authMode: 'PUBLIC',
    rateLimitClass: 'PUBLIC'
  },
  {
    prefix: '/api/public/catalogue',
    stripPrefix: '/api/public',
    upstream: 'control',
    authMode: 'PUBLIC',
    rateLimitClass: 'PUBLIC'
  },
  {
    prefix: '/api/public/clock',
    stripPrefix: '/api/public',
    upstream: 'control',
    authMode: 'PUBLIC',
    rateLimitClass: 'PUBLIC'
  },
  {
    prefix: '/api/public/payments/callback',
    stripPrefix: '/api/public',
    upstream: 'payments',
    authMode: 'PUBLIC',
    rateLimitClass: 'PUBLIC'
  },

  // Candidate routes (admit status & status strictly go to query_svc)
  {
    prefix: '/api/candidate/admitcards/status',
    stripPrefix: '/api/candidate',
    upstream: 'query',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['candidate']
  },
  {
    prefix: '/api/candidate/applications',
    stripPrefix: '/api/candidate',
    upstream: 'registration',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['candidate']
  },
  {
    prefix: '/api/candidate/payments',
    stripPrefix: '/api/candidate',
    upstream: 'payments',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['candidate']
  },
  {
    prefix: '/api/candidate/admitcards',
    stripPrefix: '/api/candidate',
    upstream: 'admitcard',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['candidate']
  },
  {
    prefix: '/api/candidate/objections',
    stripPrefix: '/api/candidate',
    upstream: 'answerkey',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['candidate']
  },
  {
    prefix: '/api/candidate/status',
    stripPrefix: '/api/candidate',
    upstream: 'query',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['candidate']
  },
  {
    prefix: '/api/candidate/sheets',
    stripPrefix: '/api/candidate',
    upstream: 'scanning',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['candidate']
  },

  // Authenticated session logout-all across any role (ID-10)
  {
    prefix: '/api/auth/logout-all',
    stripPrefix: '/api',
    upstream: 'identity',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: RoleSchema.options
  },

  // Hub routes (per-hub token or JWT hub role)
  {
    prefix: '/api/hub/scanning',
    stripPrefix: '/api/hub',
    upstream: 'scanning',
    authMode: 'HUB_TOKEN',
    rateLimitClass: 'HUB',
    roles: ['hub', 'scanning_ops']
  },

  // Department routes
  {
    prefix: '/api/dept',
    stripPrefix: '/api',
    upstream: 'department',
    authMode: 'DEPT_KEY',
    rateLimitClass: 'DEPT',
    roles: ['department', 'admin']
  },

  // Staff routes (fine-grained per domain)
  {
    prefix: '/api/staff/identity',
    stripPrefix: '/api/staff/identity',
    upstream: 'identity',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['sysops', 'admin']
  },
  {
    prefix: '/api/staff/control',
    stripPrefix: '/api/staff/control',
    upstream: 'control',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['sysops', 'admin']
  },
  {
    prefix: '/api/staff/registration',
    stripPrefix: '/api/staff/registration',
    upstream: 'registration',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['controller', 'reviewer', 'admin']
  },
  {
    prefix: '/api/staff/allocation',
    stripPrefix: '/api/staff/allocation',
    upstream: 'allocation',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['controller', 'admin']
  },
  {
    prefix: '/api/staff/admitcards',
    stripPrefix: '/api/staff/admitcards',
    upstream: 'admitcard',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['controller', 'admin']
  },
  {
    prefix: '/api/staff/finance',
    stripPrefix: '/api/staff/finance',
    upstream: 'payments',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['finance', 'admin']
  },
  {
    prefix: '/api/staff/scanning',
    stripPrefix: '/api/staff/scanning',
    upstream: 'scanning',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['scanning_ops', 'reviewer', 'admin']
  },
  {
    prefix: '/api/staff/attendance',
    stripPrefix: '/api/staff/attendance',
    upstream: 'attendance',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['controller', 'scanning_ops', 'admin']
  },
  {
    prefix: '/api/staff/answerkeys',
    stripPrefix: '/api/staff/answerkeys',
    upstream: 'answerkey',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['subject_expert', 'chairman', 'admin']
  },
  {
    prefix: '/api/staff/scoring',
    stripPrefix: '/api/staff/scoring',
    upstream: 'scoring',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['controller', 'admin']
  },
  {
    prefix: '/api/staff/merit',
    stripPrefix: '/api/staff/merit',
    upstream: 'merit',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['controller', 'chairman', 'admin']
  },
  {
    prefix: '/api/staff/results',
    stripPrefix: '/api/staff/results',
    upstream: 'results',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['chairman', 'controller', 'admin']
  },
  {
    prefix: '/api/staff/notifications',
    stripPrefix: '/api/staff/notifications',
    upstream: 'notification',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['sysops', 'controller', 'admin']
  },
  {
    prefix: '/api/staff/helpdesk',
    stripPrefix: '/api/staff/helpdesk',
    upstream: 'query',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['helpdesk', 'admin']
  },
  {
    prefix: '/api/staff/audit',
    stripPrefix: '/api/staff/audit',
    upstream: 'audit',
    authMode: 'JWT',
    rateLimitClass: 'AUTH_USER',
    roles: ['sysops', 'chairman', 'admin']
  }
];

export function matchRoutePolicy(path: string): RoutePolicy | undefined {
  return ROUTE_POLICIES.find(
    (p) => path === p.prefix || path.startsWith(`${p.prefix}/`)
  );
}

/**
 * Mutating public/candidate POSTs requiring Idempotency-Key (GW-10).
 * Excludes read-only POST lookup, OTP/login/refresh challenges, and signed third-party callbacks.
 */
export function requiresIdempotencyKey(path: string, method: string): boolean {
  if (method.toUpperCase() !== 'POST') return false;
  if (
    path.startsWith('/api/candidate/payments/') ||
    path.startsWith('/api/candidate/objections') ||
    path === '/api/candidate/applications' ||
    /^\/api\/candidate\/applications\/[^/]+\/submit$/.test(path)
  ) {
    return true;
  }
  if (
    path.startsWith('/api/public/') &&
    !path.startsWith('/api/public/auth/') &&
    !path.startsWith('/api/public/results/lookup') &&
    !path.startsWith('/api/public/payments/callback')
  ) {
    return true;
  }
  return false;
}
