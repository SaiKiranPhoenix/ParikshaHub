import type { z } from 'zod';
import {
  RefreshTokenDto,
  RequestOtpDto,
  StaffLoginDto,
  VerifyOtpDto
} from '@parikshahub/contracts';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import { DEMO_ACCOUNTS, type IdentityService } from './service.js';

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

    router.post('/auth/otp/request', validateBody(RequestOtpDto), (req, res) => {
      const body = req.body as z.infer<typeof RequestOtpDto>;
      const result = deps.identity.requestOtp(body.identifier);
      res.json(result);
    });

    router.get('/auth/dev-inbox/:identifier', (req, res) => {
      const messages = deps.identity.getDevInbox(req.params.identifier);
      res.json({ identifier: req.params.identifier, messages });
    });

    router.post('/auth/otp/verify', validateBody(VerifyOtpDto), async (req, res) => {
      const body = req.body as z.infer<typeof VerifyOtpDto>;
      const tokens = await deps.identity.verifyOtp(body.identifier, body.otp);
      res.json(tokens);
    });

    router.post('/auth/staff/login', validateBody(StaffLoginDto), (req, res) => {
      const body = req.body as z.infer<typeof StaffLoginDto>;
      const tokens = deps.identity.staffLogin(body.username, body.password);
      res.json(tokens);
    });

    router.post('/auth/refresh', validateBody(RefreshTokenDto), (req, res) => {
      const body = req.body as z.infer<typeof RefreshTokenDto>;
      const tokens = deps.identity.refresh(body.refreshToken);
      res.json(tokens);
    });

    router.get('/auth/demo-accounts', (_req, res) => {
      res.json({ accounts: DEMO_ACCOUNTS });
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
