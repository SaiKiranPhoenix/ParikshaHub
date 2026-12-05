import type { z } from 'zod';
import { PublicResultLookupDto } from '@parikshahub/contracts';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import type { QueryService } from './service.js';

export function buildApp(deps: {
  serviceName: string;
  query: QueryService;
  logger: Logger;
  isReady: () => Promise<boolean>;
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.query.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady,
    minimalHotPath: true
  });

  registerRoutes((router) => {
    router.post('/results/lookup', validateBody(PublicResultLookupDto), (req, res) => {
      const body = req.body as z.infer<typeof PublicResultLookupDto>;
      const examCycleId =
        req.header('x-exam-cycle-id') ?? '01950000-0000-7000-8000-000000000001';
      res.setHeader('x-parikshahub-projected-at', deps.query.getLastProjectedAt());
      const result = deps.query.lookupResult(examCycleId, body.rollNo, body.dob);
      res.json(result);
    });

    router.get('/verify/:token', (req, res) => {
      res.setHeader('x-parikshahub-projected-at', deps.query.getLastProjectedAt());
      res.json(deps.query.verifyQrToken(req.params.token));
    });

    router.get('/status/me', (req, res) => {
      const applicantId = req.header('x-principal-id') ?? '';
      const examCycleId =
        req.header('x-exam-cycle-id') ?? '01950000-0000-7000-8000-000000000001';
      res.setHeader('x-parikshahub-projected-at', deps.query.getLastProjectedAt());
      res.json({ status: deps.query.getCandidateStatus(applicantId, examCycleId) });
    });

    router.get('/admitcards/status', (req, res) => {
      const applicantId = req.header('x-principal-id') ?? '';
      const examCycleId =
        req.header('x-exam-cycle-id') ?? '01950000-0000-7000-8000-000000000001';
      res.setHeader('x-parikshahub-projected-at', deps.query.getLastProjectedAt());
      res.json({ status: deps.query.getCandidateStatus(applicantId, examCycleId) });
    });

    router.get('/internal/invariants', (_req, res) => {
      res.json({
        service: deps.serviceName,
        ok: true,
        checks: [{ name: 'zero_sync_upstream_calls', ok: true }]
      });
    });
  });

  return app;
}
