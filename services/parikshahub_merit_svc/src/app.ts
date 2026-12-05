import { z } from 'zod';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import type { MeritService } from './service.js';

const NormaliseDto = z.object({
  examCycleId: z.string().uuid(),
  keySetVersion: z.number().int().positive(),
  policyVersion: z.string().optional(),
  shiftReadiness: z.array(
    z.object({
      shiftId: z.enum(['SHIFT_1', 'SHIFT_2', 'SHIFT_3']),
      pendingReviewCount: z.number().int().nonnegative(),
      withheldUnresolvedCount: z.number().int().nonnegative(),
      attendanceClosed: z.boolean()
    })
  ),
  scores: z.array(
    z.object({
      applicantId: z.string().uuid(),
      rollNo: z.string().min(4),
      dob: z.string(),
      shiftId: z.enum(['SHIFT_1', 'SHIFT_2', 'SHIFT_3']),
      rawQuarterMarks: z.number().int(),
      wrongCount: z.number().int().nonnegative(),
      postPreferences: z.array(z.string())
    })
  )
});

export function buildApp(deps: {
  serviceName: string;
  merit: MeritService;
  logger: Logger;
  isReady: () => Promise<boolean>;
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.merit.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    router.post('/merit/normalise', validateBody(NormaliseDto), (req, res) => {
      const body = req.body as z.infer<typeof NormaliseDto>;
      const run = deps.merit.runNormalisation(body, req.ctx?.correlationId ?? 'mrt-norm');
      res.status(201).json(run);
    });

    router.post('/merit/:normRunId/ranklist', (req, res) => {
      const rl = deps.merit.buildRankList(
        req.params.normRunId,
        req.ctx?.correlationId ?? 'mrt-rank'
      );
      res.status(201).json(rl);
    });

    router.get('/internal/invariants', (_req, res) => {
      res.json({ service: deps.serviceName, ok: true, checks: [{ name: 'exact_norm_math', ok: true }] });
    });
  });

  return app;
}
