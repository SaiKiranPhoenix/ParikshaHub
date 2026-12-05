import { z } from 'zod';
import {
  RefreshTokenDto,
  RequestOtpDto,
  RoleSchema,
  StaffLoginDto,
  VerifyOtpDto
} from '@parikshahub/contracts';
import { createHttpApp, HttpProblemError, validateBody } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import { DEMO_ACCOUNTS, type IdentityService } from './service.js';

const PrincipalVerifyDto = z.object({
  principalId: z.string().min(2),
  secret: z.string().min(4)
});

const ChangeRoleDto = z.object({
  role: RoleSchema
});

const LogoutAllDto = z.object({
  userId: z.string().min(1).optional()
});

export function buildApp(deps: {
  serviceName: string;
  identity: IdentityService;
  logger: Logger;
  isReady: () => Promise<boolean>;
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.identity.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    router.get('/.well-known/jwks.json', (_req, res) => {
      res.json(deps.identity.getJwks());
    });

    router.post('/auth/otp/request', validateBody(RequestOtpDto), async (req, res) => {
      const body = req.body as z.infer<typeof RequestOtpDto>;
      const result = await deps.identity.requestOtp(
        body.identifier,
        req.ctx?.correlationId ?? 'otp-req'
      );
      res.json(result);
    });

    router.get('/auth/dev-inbox/:identifier', (req, res) => {
      const messages = deps.identity.getDevInbox(req.params.identifier);
      res.json({ identifier: req.params.identifier, messages });
    });

    router.post('/auth/otp/verify', validateBody(VerifyOtpDto), async (req, res) => {
      const body = req.body as z.infer<typeof VerifyOtpDto>;
      const tokens = await deps.identity.verifyOtp(
        body.identifier,
        body.otp,
        req.ctx?.correlationId ?? 'otp-verify'
      );
      res.json(tokens);
    });

    router.post('/auth/staff/login', validateBody(StaffLoginDto), async (req, res) => {
      const body = req.body as z.infer<typeof StaffLoginDto>;
      const tokens = await deps.identity.staffLogin(
        body.username,
        body.password,
        req.ctx?.correlationId ?? 'staff-login'
      );
      res.json(tokens);
    });

    router.post('/auth/refresh', validateBody(RefreshTokenDto), async (req, res) => {
      const body = req.body as z.infer<typeof RefreshTokenDto>;
      const tokens = await deps.identity.refresh(
        body.refreshToken,
        req.ctx?.correlationId ?? 'token-refresh'
      );
      res.json(tokens);
    });

    router.post('/auth/logout-all', validateBody(LogoutAllDto), async (req, res) => {
      const body = req.body as z.infer<typeof LogoutAllDto>;
      const principalId = req.header('x-principal-id');
      const targetUserId = principalId || body.userId;
      if (!targetUserId) {
        throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Missing principal' });
      }
      const out = await deps.identity.logoutAll(
        targetUserId,
        req.ctx?.correlationId ?? 'logout-all'
      );
      res.json(out);
    });

    router.get('/auth/revoked/:userId', async (req, res) => {
      const rawIat = typeof req.query.iat === 'string' ? req.query.iat : '0';
      const iatSec = Number.parseInt(rawIat, 10);
      const revoked = await deps.identity.isAccessTokenRevoked(req.params.userId, iatSec);
      res.json({ userId: req.params.userId, revoked });
    });

    router.post('/auth/hub/verify', validateBody(PrincipalVerifyDto), (req, res) => {
      const body = req.body as z.infer<typeof PrincipalVerifyDto>;
      const valid = deps.identity.verifyServicePrincipal('HUB', body.principalId, body.secret);
      if (!valid) {
        throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Invalid hub secret' });
      }
      res.json({ valid: true, principalId: body.principalId, kind: 'HUB' });
    });

    router.post('/auth/department/verify', validateBody(PrincipalVerifyDto), (req, res) => {
      const body = req.body as z.infer<typeof PrincipalVerifyDto>;
      const valid = deps.identity.verifyServicePrincipal(
        'DEPARTMENT',
        body.principalId,
        body.secret
      );
      if (!valid) {
        throw new HttpProblemError({
          status: 401,
          title: 'Unauthorized',
          detail: 'Invalid department secret'
        });
      }
      res.json({ valid: true, principalId: body.principalId, kind: 'DEPARTMENT' });
    });

    router.get('/auth/demo-accounts', (_req, res) => {
      res.json({ accounts: DEMO_ACCOUNTS });
    });

    // Staff/Admin principal, role, key rotation & login audit APIs
    router.get('/principals/hubs', (_req, res) => {
      res.json({ principals: deps.identity.listServicePrincipals('HUB') });
    });

    router.post('/principals/hubs/:hubId/rotate', async (req, res) => {
      const rotated = await deps.identity.rotateServicePrincipal(
        'HUB',
        req.params.hubId,
        req.ctx?.correlationId ?? 'hub-rotate'
      );
      res.json(rotated);
    });

    router.get('/principals/departments', (_req, res) => {
      res.json({ principals: deps.identity.listServicePrincipals('DEPARTMENT') });
    });

    router.post('/principals/departments/:deptId/rotate', async (req, res) => {
      const rotated = await deps.identity.rotateServicePrincipal(
        'DEPARTMENT',
        req.params.deptId,
        req.ctx?.correlationId ?? 'dept-rotate'
      );
      res.json(rotated);
    });

    router.post('/principals/departments/:deptId/revoke', async (req, res) => {
      const revoked = await deps.identity.revokeServicePrincipal(
        'DEPARTMENT',
        req.params.deptId,
        req.ctx?.correlationId ?? 'dept-revoke'
      );
      res.json(revoked);
    });

    router.post('/users/:userId/role', validateBody(ChangeRoleDto), async (req, res) => {
      const body = req.body as z.infer<typeof ChangeRoleDto>;
      const actorRole = req.header('x-principal-role');
      if (actorRole && actorRole !== 'admin' && actorRole !== 'sysops') {
        throw new HttpProblemError({
          status: 403,
          title: 'Forbidden',
          detail: 'Only admin or sysops may change user roles'
        });
      }
      const updated = await deps.identity.changeUserRole(
        String(req.params.userId ?? ''),
        body.role,
        req.header('x-principal-id') ?? 'system',
        req.ctx?.correlationId ?? 'role-change'
      );
      res.json({ id: updated.id, role: updated.role, displayName: updated.displayName });
    });

    router.post('/keys/rotate', async (req, res) => {
      const out = await deps.identity.rotateSigningKey(req.ctx?.correlationId ?? 'key-rotate');
      res.json(out);
    });

    router.get('/audit/logins', (_req, res) => {
      res.json({ events: deps.identity.getLoginAuditEvents() });
    });

    router.get('/internal/invariants', (_req, res) => {
      const jwks = deps.identity.getJwks();
      res.json({
        service: deps.serviceName,
        ok: jwks.keys.length >= 1,
        checks: [{ name: 'active_signing_key', ok: jwks.keys.length >= 1 }]
      });
    });
  });

  return app;
}
