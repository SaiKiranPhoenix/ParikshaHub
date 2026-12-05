import { z } from 'zod';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import type { ScoringService } from './service.js';

const RescoreDto = z.object({
  examCycleId: z.string().uuid(),
  keySetVersion: z.number().int().positive(),
  chunkSize: z.number().int().positive().default(500)
});

export function buildApp(deps: {
  serviceName: string;
  scoring: ScoringService;
  logger: Logger;
  isReady: () => Promise<boolean>;
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.scoring.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    router.post('/scoring/rescore', validateBody(RescoreDto), (req, res) => {
      const body = req.body as z.infer<typeof RescoreDto>;
      const { run, chunks } = deps.scoring.startRescoreRun(
        body.examCycleId,
        body.keySetVersion,
        body.chunkSize
      );
      res.status(201).json({ run, chunkCount: chunks.length });
    });

    router.get('/scoring/provenance/:applicantId', (req, res) => {
      res.json(deps.scoring.getProvenance(req.params.applicantId));
    });

    router.get('/internal/invariants', (_req, res) => {
      res.json({ service: deps.serviceName, ...deps.scoring.checkInvariants() });
    });
  });

  return app;
}
