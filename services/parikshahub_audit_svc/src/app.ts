import { createHttpApp } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import type { AuditService } from './service.js';

export function buildApp(deps: {
  serviceName: string;
  audit: AuditService;
  logger: Logger;
  isReady: () => Promise<boolean>;
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.audit.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    router.get('/audit/verify', (_req, res) => {
      res.json(deps.audit.verifyChain());
    });

    router.get('/audit/replay', (req, res) => {
      const afterSeq = Number.parseInt(typeof req.query.afterSeq === 'string' ? req.query.afterSeq : '0', 10);
      const limit = Number.parseInt(typeof req.query.limit === 'string' ? req.query.limit : '500', 10);
      const typePrefix = typeof req.query.typePrefix === 'string' ? req.query.typePrefix : undefined;
      const aggregateId = typeof req.query.aggregateId === 'string' ? req.query.aggregateId : undefined;
      const items = deps.audit.replay({ afterSeq, limit, typePrefix, aggregateId });
      res.setHeader('content-type', 'application/x-ndjson');
      res.send(items.map((item) => JSON.stringify(item)).join('\n'));
    });

    router.get('/internal/invariants', (_req, res) => {
      const v = deps.audit.verifyChain();
      res.json({
        service: deps.serviceName,
        ok: v.ok,
        checks: [{ name: 'hash_chain_intact', ok: v.ok, detail: v.brokenAtSeq ? `broken at ${String(v.brokenAtSeq)}` : undefined }]
      });
    });
  });

  return app;
}
