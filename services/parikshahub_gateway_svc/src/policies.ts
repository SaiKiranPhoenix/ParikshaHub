import type { Role } from '@parikshahub/contracts';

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

export interface RoutePolicy {
  prefix: string;
  stripPrefix: string;
  upstream: UpstreamKey;
  authMode: AuthMode;
  roles?: readonly Role[];
  timeoutMs?: number;
}

/**
 * Declarative deny-by-default routing & RBAC policy table (GW-03, GW-06).
 * Ordered most-specific prefix first. Any path not matched here is denied (403/404).
 */
export const ROUTE_POLICIES: readonly RoutePolicy[] = [
  // Public auth & read-only lookup routes
  { prefix: '/api/public/auth', stripPrefix: '/api/public', upstream: 'identity', authMode: 'PUBLIC' },
  { prefix: '/api/public/results', stripPrefix: '/api/public', upstream: 'query', authMode: 'PUBLIC' },
  { prefix: '/api/public/verify', stripPrefix: '/api/public', upstream: 'query', authMode: 'PUBLIC' },
  { prefix: '/api/public/answerkeys', stripPrefix: '/api/public', upstream: 'answerkey', authMode: 'PUBLIC' },
  { prefix: '/api/public/catalogue', stripPrefix: '/api/public', upstream: 'control', authMode: 'PUBLIC' },
  { prefix: '/api/public/clock', stripPrefix: '/api/public', upstream: 'control', authMode: 'PUBLIC' },
  { prefix: '/api/public/payments/callback', stripPrefix: '/api/public', upstream: 'payments', authMode: 'PUBLIC' },

  // Candidate routes
  { prefix: '/api/candidate/applications', stripPrefix: '/api/candidate', upstream: 'registration', authMode: 'JWT', roles: ['candidate'] },
  { prefix: '/api/candidate/payments', stripPrefix: '/api/candidate', upstream: 'payments', authMode: 'JWT', roles: ['candidate'] },
  { prefix: '/api/candidate/admitcards', stripPrefix: '/api/candidate', upstream: 'admitcard', authMode: 'JWT', roles: ['candidate'] },
  { prefix: '/api/candidate/objections', stripPrefix: '/api/candidate', upstream: 'answerkey', authMode: 'JWT', roles: ['candidate'] },
  { prefix: '/api/candidate/status', stripPrefix: '/api/candidate', upstream: 'query', authMode: 'JWT', roles: ['candidate'] },

  // Hub routes (per-hub token or JWT hub role)
  { prefix: '/api/hub/scanning', stripPrefix: '/api/hub', upstream: 'scanning', authMode: 'HUB_TOKEN', roles: ['hub', 'scanning_ops'] },

  // Department routes
  { prefix: '/api/dept', stripPrefix: '/api', upstream: 'department', authMode: 'DEPT_KEY', roles: ['department', 'admin'] },

  // Staff routes (fine-grained per domain)
  { prefix: '/api/staff/control', stripPrefix: '/api/staff/control', upstream: 'control', authMode: 'JWT', roles: ['sysops', 'admin'] },
  { prefix: '/api/staff/allocation', stripPrefix: '/api/staff/allocation', upstream: 'allocation', authMode: 'JWT', roles: ['controller', 'admin'] },
  { prefix: '/api/staff/admitcards', stripPrefix: '/api/staff/admitcards', upstream: 'admitcard', authMode: 'JWT', roles: ['controller', 'admin'] },
  { prefix: '/api/staff/finance', stripPrefix: '/api/staff/finance', upstream: 'payments', authMode: 'JWT', roles: ['finance', 'admin'] },
  { prefix: '/api/staff/scanning', stripPrefix: '/api/staff/scanning', upstream: 'scanning', authMode: 'JWT', roles: ['scanning_ops', 'reviewer', 'admin'] },
  { prefix: '/api/staff/attendance', stripPrefix: '/api/staff/attendance', upstream: 'attendance', authMode: 'JWT', roles: ['controller', 'scanning_ops', 'admin'] },
  { prefix: '/api/staff/answerkeys', stripPrefix: '/api/staff/answerkeys', upstream: 'answerkey', authMode: 'JWT', roles: ['subject_expert', 'chairman', 'admin'] },
  { prefix: '/api/staff/scoring', stripPrefix: '/api/staff/scoring', upstream: 'scoring', authMode: 'JWT', roles: ['controller', 'admin'] },
  { prefix: '/api/staff/merit', stripPrefix: '/api/staff/merit', upstream: 'merit', authMode: 'JWT', roles: ['controller', 'chairman', 'admin'] },
  { prefix: '/api/staff/results', stripPrefix: '/api/staff/results', upstream: 'results', authMode: 'JWT', roles: ['chairman', 'controller', 'admin'] },
  { prefix: '/api/staff/notifications', stripPrefix: '/api/staff/notifications', upstream: 'notification', authMode: 'JWT', roles: ['sysops', 'controller', 'admin'] },
  { prefix: '/api/staff/helpdesk', stripPrefix: '/api/staff/helpdesk', upstream: 'query', authMode: 'JWT', roles: ['helpdesk', 'admin'] },
  { prefix: '/api/staff/audit', stripPrefix: '/api/staff/audit', upstream: 'audit', authMode: 'JWT', roles: ['sysops', 'chairman', 'admin'] }
];

export function matchRoutePolicy(path: string): RoutePolicy | undefined {
  return ROUTE_POLICIES.find(
    (p) => path === p.prefix || path.startsWith(`${p.prefix}/`)
  );
}
