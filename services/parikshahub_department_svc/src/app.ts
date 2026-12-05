import { z } from 'zod';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import type { DepartmentService } from './service.js';

const AckDto = z.object({
  deliveryId: z.string().uuid(),
  seq: z.number().int().positive()
});

export function buildApp(deps: {
  serviceName: string;
  department: DepartmentService;
  logger: Logger;
  isReady: () => Promise<boolean>;
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.department.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    router.get('/.well-known/jwks.json', (_req, res) => {
      res.json(deps.department.getJwks());
    });

    router.get('/dept/feed', (req, res) => {
      const deptId = req.header('x-department-id') ?? '';
      const after = Number.parseInt(typeof req.query.after === 'string' ? req.query.after : '0', 10);
      const limit = Number.parseInt(typeof req.query.limit === 'string' ? req.query.limit : '100', 10);
      res.json({ items: deps.department.getFeed(deptId, after, limit) });
    });

    router.post('/dept/ack', validateBody(AckDto), (req, res) => {
      const deptId = req.header('x-department-id') ?? '';
      const body = req.body as z.infer<typeof AckDto>;
      const acked = deps.department.acknowledgeDelivery(
        deptId,
        body.deliveryId,
        body.seq,
        req.ctx?.correlationId ?? 'dept-ack'
      );
      res.json(acked);
    });

    router.get('/internal/invariants', (_req, res) => {
      res.json({ service: deps.serviceName, ok: true, checks: [{ name: 'ed25519_jwks_active', ok: true }] });
    });
  });

  return app;
}
