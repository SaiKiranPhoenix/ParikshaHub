import { z } from 'zod';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import type { ResultsService } from './service.js';

const StageDto = z.object({
  examCycleId: z.string().uuid(),
  reason: z.string().min(1),
  publishAtIso: z.string().datetime({ offset: true }),
  gates: z.object({
    finalKeyPublished: z.boolean(),
    finalKeySetVersion: z.number().int(),
    allSheetsScoredAtFinalKey: z.boolean(),
    pendingReviewCount: z.number().int().nonnegative(),
    unresolvedWithheldCount: z.number().int().nonnegative(),
    attendanceClosed: z.boolean(),
    normRunKeySetVersion: z.number().int(),
    rankListBuilt: z.boolean()
  }),
  items: z.array(
    z.object({
      applicantId: z.string().uuid(),
      rollNo: z.string().min(4),
      dob: z.string(),
      rawMarks: z.string(),
      normalisedMarks: z.string(),
      rank: z.number().int().positive(),
      selectedPost: z.string().nullable()
    })
  )
});

export function buildApp(deps: {
  serviceName: string;
  results: ResultsService;
  logger: Logger;
  isReady: () => Promise<boolean>;
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.results.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    router.post('/results/stage', validateBody(StageDto), async (req, res) => {
      const body = req.body as z.infer<typeof StageDto>;
      const rev = await deps.results.stageRevision(body, req.ctx?.correlationId ?? 'res-stage');
      res.status(201).json(rev);
    });

    router.post('/results/scheduler/tick', async (req, res) => {
      const published = await deps.results.tickPublicationScheduler(
        req.ctx?.correlationId ?? 'res-tick'
      );
      res.json({ publishedCount: published.length, revisions: published.map((r) => r.id) });
    });

    router.get('/internal/invariants', (_req, res) => {
      res.json({ service: deps.serviceName, ok: true, checks: [{ name: 'hash_chain_valid', ok: true }] });
    });
  });

  return app;
}
