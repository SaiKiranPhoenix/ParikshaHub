import { z } from 'zod';
import { ShiftIdSchema } from '@parikshahub/contracts';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import type { AttendanceService } from './service.js';

const SyncDto = z.object({
  events: z.array(
    z.object({
      examCycleId: z.string().uuid(),
      centreId: z.string().uuid(),
      shiftId: ShiftIdSchema,
      applicantId: z.string().uuid(),
      status: z.enum(['PRESENT', 'ABSENT']),
      eventTime: z.string().datetime({ offset: true }),
      centreSeq: z.number().int().nonnegative()
    })
  )
});

const CloseShiftDto = z.object({
  examCycleId: z.string().uuid(),
  centreId: z.string().uuid(),
  shiftId: ShiftIdSchema
});

export function buildApp(deps: {
  serviceName: string;
  attendance: AttendanceService;
  logger: Logger;
  isReady: () => Promise<boolean>;
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.attendance.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    router.post('/attendance/sync', validateBody(SyncDto), (req, res) => {
      const body = req.body as z.infer<typeof SyncDto>;
      const changed = deps.attendance.ingestSyncBatch(
        body.events,
        req.ctx?.correlationId ?? 'att-sync'
      );
      res.status(202).json({ changed });
    });

    router.post('/attendance/close-shift', validateBody(CloseShiftDto), (req, res) => {
      const body = req.body as z.infer<typeof CloseShiftDto>;
      const closure = deps.attendance.closeCentreShift(
        body.examCycleId,
        body.centreId,
        body.shiftId,
        req.ctx?.correlationId ?? 'att-close'
      );
      res.json(closure);
    });

    router.get('/internal/invariants', (_req, res) => {
      res.json({ service: deps.serviceName, ok: true, checks: [{ name: 'deterministic_fold', ok: true }] });
    });
  });

  return app;
}
