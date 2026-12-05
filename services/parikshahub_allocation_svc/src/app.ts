import type { z } from 'zod';
import { CancelCentreDto, TriggerAllocationDto } from '@parikshahub/contracts';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import type { AllocationService } from './service.js';

export function buildApp(deps: {
  serviceName: string;
  allocation: AllocationService;
  logger: Logger;
  isReady: () => Promise<boolean>;
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.allocation.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    router.post('/runs', validateBody(TriggerAllocationDto), async (req, res) => {
      const body = req.body as z.infer<typeof TriggerAllocationDto>;
      const run = await deps.allocation.triggerRun(body, req.ctx?.correlationId ?? 'alc-run');
      res.status(201).json(run);
    });

    router.get('/assignments', (_req, res) => {
      res.json({ assignments: deps.allocation.getCurrentAssignments() });
    });

    router.post('/centres/:id/cancel', validateBody(CancelCentreDto), (req, res) => {
      const body = req.body as z.infer<typeof CancelCentreDto>;
      const result = deps.allocation.cancelCentre(
        { examCycleId: body.examCycleId, centreId: String(req.params.id), reason: body.reason },
        req.ctx?.correlationId ?? 'alc-cancel'
      );
      res.json(result);
    });

    router.get('/internal/invariants', (_req, res) => {
      res.json({ service: deps.serviceName, ...deps.allocation.checkInvariants() });
    });
  });

  return app;
}
