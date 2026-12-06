import { z } from 'zod';
import { IsoDateTimeSchema, ShiftIdSchema, UuidSchema } from '@parikshahub/contracts';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { OutboxRelayMetrics } from '@parikshahub/outbox';
import type { QueueWorkerMetrics } from '@parikshahub/queue';
import type { Logger } from '@parikshahub/telemetry';
import type { AttendanceService } from './service.js';

const SyncDto = z.object({
  events: z.array(
    z.object({
      examCycleId: UuidSchema,
      centreId: UuidSchema,
      shiftId: ShiftIdSchema,
      applicantId: UuidSchema,
      status: z.enum(['PRESENT', 'ABSENT']),
      eventTime: IsoDateTimeSchema,
      centreSeq: z.number().int().nonnegative()
    })
  )
});

const CloseShiftDto = z.object({
  examCycleId: UuidSchema,
  centreId: UuidSchema,
  shiftId: ShiftIdSchema,
  waive: z.boolean().optional(),
  waiverReason: z.string().min(2).optional()
});

const OverrideDto = z.object({
  examCycleId: UuidSchema,
  centreId: UuidSchema,
  shiftId: ShiftIdSchema,
  applicantId: UuidSchema,
  status: z.enum(['PRESENT', 'ABSENT']),
  reason: z.string().min(2)
});

const DEFAULT_CYCLE = '01950000-0000-7000-8000-000000000001';

function qStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

export function buildApp(deps: {
  serviceName: string;
  attendance: AttendanceService;
  logger: Logger;
  isReady: () => Promise<boolean>;
  getInfraStats?: () => { outbox?: OutboxRelayMetrics; worker?: QueueWorkerMetrics };
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.attendance.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    router.post('/attendance/sync', validateBody(SyncDto), async (req, res) => {
      const body = req.body as z.infer<typeof SyncDto>;
      const changed = await deps.attendance.ingestSyncBatchAsync(
        body.events,
        req.ctx?.correlationId ?? 'att-sync'
      );
      res.status(202).json({ changed });
    });

    router.post('/attendance/override', validateBody(OverrideDto), async (req, res) => {
      const body = req.body as z.infer<typeof OverrideDto>;
      const actorId = req.header('x-principal-id') ?? 'controller';
      const out = await deps.attendance.overrideAttendanceAsync(
        { ...body, actorId },
        req.ctx?.correlationId ?? 'att-override'
      );
      res.json(out);
    });

    router.post('/attendance/close-shift', validateBody(CloseShiftDto), async (req, res) => {
      const body = req.body as z.infer<typeof CloseShiftDto>;
      const closure = await deps.attendance.closeCentreShiftAsync(
        {
          ...body,
          actorId: req.header('x-principal-id') ?? 'controller'
        },
        req.ctx?.correlationId ?? 'att-close'
      );
      res.json(closure);
    });

    router.get('/attendance/stats', async (req, res) => {
      const examCycleId = qStr(req.query.examCycleId) ?? DEFAULT_CYCLE;
      res.json(await deps.attendance.getStatsAsync(examCycleId, qStr(req.query.centreId)));
    });

    router.get('/attendance/anomalies', async (req, res) => {
      const examCycleId = qStr(req.query.examCycleId) ?? DEFAULT_CYCLE;
      res.json({ anomalies: await deps.attendance.getAnomaliesAsync(examCycleId) });
    });

    // Aliases for /api/staff/attendance/* stripped prefix
    router.post('/sync', validateBody(SyncDto), async (req, res) => {
      const body = req.body as z.infer<typeof SyncDto>;
      const changed = await deps.attendance.ingestSyncBatchAsync(
        body.events,
        req.ctx?.correlationId ?? 'att-sync'
      );
      res.status(202).json({ changed });
    });

    router.post('/override', validateBody(OverrideDto), async (req, res) => {
      const body = req.body as z.infer<typeof OverrideDto>;
      const actorId = req.header('x-principal-id') ?? 'controller';
      const out = await deps.attendance.overrideAttendanceAsync(
        { ...body, actorId },
        req.ctx?.correlationId ?? 'att-override'
      );
      res.json(out);
    });

    router.post('/close-shift', validateBody(CloseShiftDto), async (req, res) => {
      const body = req.body as z.infer<typeof CloseShiftDto>;
      const closure = await deps.attendance.closeCentreShiftAsync(
        {
          ...body,
          actorId: req.header('x-principal-id') ?? 'controller'
        },
        req.ctx?.correlationId ?? 'att-close'
      );
      res.json(closure);
    });

    router.get('/stats', async (req, res) => {
      const examCycleId = qStr(req.query.examCycleId) ?? DEFAULT_CYCLE;
      res.json(await deps.attendance.getStatsAsync(examCycleId, qStr(req.query.centreId)));
    });

    router.get('/anomalies', async (req, res) => {
      const examCycleId = qStr(req.query.examCycleId) ?? DEFAULT_CYCLE;
      res.json({ anomalies: await deps.attendance.getAnomaliesAsync(examCycleId) });
    });

    router.get('/internal/invariants', async (_req, res) => {
      const inv = await deps.attendance.checkInvariantsAsync();
      res.json({
        service: deps.serviceName,
        ...inv,
        ...(deps.getInfraStats ? deps.getInfraStats() : {})
      });
    });
  });

  return app;
}
