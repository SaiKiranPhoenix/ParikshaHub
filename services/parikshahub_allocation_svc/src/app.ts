import { z } from 'zod';
import { CancelCentreDto, ShiftIdSchema, TriggerAllocationDto, UuidSchema } from '@parikshahub/contracts';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { OutboxRelayMetrics } from '@parikshahub/outbox';
import type { QueueWorkerMetrics } from '@parikshahub/queue';
import type { Logger } from '@parikshahub/telemetry';
import type { AllocationService } from './service.js';

const RegisterCentreDto = z.object({
  examCycleId: UuidSchema,
  centreId: UuidSchema,
  centreCode: z.string().min(1),
  districtCode: z.string().min(1),
  name: z.string().min(1),
  shifts: z
    .array(
      z.object({
        shiftId: ShiftIdSchema,
        totalSeats: z.number().int().nonnegative(),
        groundSeats: z.number().int().nonnegative(),
        scribeSlots: z.number().int().nonnegative()
      })
    )
    .min(1)
});

const DistrictDistancesDto = z.object({
  examCycleId: UuidSchema,
  entries: z
    .array(
      z.object({
        sourceDistrict: z.string().min(1),
        targetDistrict: z.string().min(1),
        distanceRank: z.number().int().nonnegative()
      })
    )
    .min(1)
});

const FreezeDto = z.object({
  examCycleId: UuidSchema,
  reason: z.string().min(2).default('admit_card_release')
});

const ChangeRequestDto = z.object({
  examCycleId: UuidSchema,
  requestType: z.enum(['CANCEL_CENTRE', 'REDUCE_CAPACITY', 'RERUN']),
  centreId: UuidSchema.optional(),
  payload: z.record(z.unknown()).default({})
});

const ReduceCapacityDto = z.object({
  examCycleId: UuidSchema,
  newTotalSeats: z.number().int().nonnegative(),
  reason: z.string().min(2),
  changeRequestId: UuidSchema.optional()
});

const TriggerWithChangeDto = TriggerAllocationDto.extend({
  changeRequestId: UuidSchema.optional()
});

const CancelWithChangeDto = CancelCentreDto.extend({
  changeRequestId: UuidSchema.optional()
});

const ResolveWorklistDto = z.object({
  note: z.string().min(2)
});

function qStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function pStr(v: string | string[] | undefined): string {
  return typeof v === 'string' ? v : (Array.isArray(v) ? (v[0] ?? '') : '');
}

const DEFAULT_CYCLE = '01950000-0000-7000-8000-000000000001';

export function buildApp(deps: {
  serviceName: string;
  allocation: AllocationService;
  logger: Logger;
  isReady: () => Promise<boolean>;
  getInfraStats?: () => { outbox?: OutboxRelayMetrics; worker?: QueueWorkerMetrics };
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.allocation.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    router.post('/centres', validateBody(RegisterCentreDto), async (req, res) => {
      const body = req.body as z.infer<typeof RegisterCentreDto>;
      await deps.allocation.registerCentreWithShiftsPg(body);
      res.status(201).json({ centreId: body.centreId, registered: true });
    });

    router.post('/district-distances', validateBody(DistrictDistancesDto), async (req, res) => {
      const body = req.body as z.infer<typeof DistrictDistancesDto>;
      await deps.allocation.upsertDistrictDistances(body.examCycleId, body.entries);
      res.status(201).json({ examCycleId: body.examCycleId, count: body.entries.length });
    });

    const handleTriggerRun = async (req: Parameters<Parameters<typeof router.post>[1]>[0], res: Parameters<Parameters<typeof router.post>[1]>[1]) => {
      const body = req.body as z.infer<typeof TriggerWithChangeDto>;
      const run = await deps.allocation.triggerRun(body, req.ctx?.correlationId ?? 'alc-run');
      res.status(201).json(run);
    };

    router.post('/runs', validateBody(TriggerWithChangeDto), handleTriggerRun);
    router.post('/run', validateBody(TriggerWithChangeDto), handleTriggerRun);

    router.get('/runs', async (req, res) => {
      res.json({ runs: await deps.allocation.listRuns(qStr(req.query.examCycleId)) });
    });

    router.get('/runs/diff', async (req, res) => {
      const runA = qStr(req.query.runA) ?? '';
      const runB = qStr(req.query.runB) ?? '';
      if (!runA || !runB) {
        res.status(400).json({ title: 'runA and runB query params are required' });
        return;
      }
      res.json(await deps.allocation.diffRuns(runA, runB));
    });

    router.get('/runs/:runId', async (req, res) => {
      res.json(await deps.allocation.getRun(pStr(req.params.runId)));
    });

    router.get('/runs/:runId/fairness', async (req, res) => {
      const run = await deps.allocation.getRun(pStr(req.params.runId));
      res.json(await deps.allocation.getFairnessReport(run.examCycleId));
    });

    router.get('/fairness', async (req, res) => {
      const examCycleId = qStr(req.query.examCycleId) ?? DEFAULT_CYCLE;
      res.json(await deps.allocation.getFairnessReport(examCycleId));
    });

    router.get('/worklist', async (req, res) => {
      const examCycleId = qStr(req.query.examCycleId) ?? DEFAULT_CYCLE;
      res.json(await deps.allocation.getWorklist(examCycleId));
    });

    router.post(
      '/worklist/:applicantId/resolve',
      validateBody(ResolveWorklistDto),
      async (req, res) => {
        const body = req.body as z.infer<typeof ResolveWorklistDto>;
        const actorId = req.header('x-principal-id') ?? 'controller';
        await deps.allocation.resolveWorklistItem(pStr(req.params.applicantId), body.note, actorId);
        res.json({ resolved: true });
      }
    );

    router.get('/assignments', async (req, res) => {
      res.json({ assignments: await deps.allocation.listAssignments(qStr(req.query.examCycleId)) });
    });

    router.get('/assignments.csv', async (req, res) => {
      const csv = await deps.allocation.exportAssignmentsCsv(qStr(req.query.examCycleId));
      res.setHeader('content-type', 'text/csv; charset=utf-8');
      res.setHeader('content-disposition', 'attachment; filename="assignments.csv"');
      res.send(csv);
    });

    router.post('/centres/:id/cancel', validateBody(CancelWithChangeDto), async (req, res) => {
      const body = req.body as z.infer<typeof CancelWithChangeDto>;
      const result = await deps.allocation.cancelCentre(
        {
          examCycleId: body.examCycleId,
          centreId: pStr(req.params.id),
          reason: body.reason,
          changeRequestId: body.changeRequestId
        },
        req.ctx?.correlationId ?? 'alc-cancel'
      );
      res.json(result);
    });

    router.post(
      '/centres/:id/shifts/:shiftId/reduce-capacity',
      validateBody(ReduceCapacityDto),
      async (req, res) => {
        const body = req.body as z.infer<typeof ReduceCapacityDto>;
        const shiftParsed = ShiftIdSchema.safeParse(req.params.shiftId);
        if (!shiftParsed.success) {
          res.status(400).json({ title: 'Invalid shiftId' });
          return;
        }
        const result = await deps.allocation.reduceCapacity(
          {
            examCycleId: body.examCycleId,
            centreId: pStr(req.params.id),
            shiftId: shiftParsed.data,
            newTotalSeats: body.newTotalSeats,
            reason: body.reason,
            changeRequestId: body.changeRequestId
          },
          req.ctx?.correlationId ?? 'alc-reduce-cap'
        );
        res.json(result);
      }
    );

    router.post('/freeze', validateBody(FreezeDto), async (req, res) => {
      const body = req.body as z.infer<typeof FreezeDto>;
      await deps.allocation.freezeAllocation(
        body.examCycleId,
        body.reason,
        req.header('x-principal-id') ?? 'controller'
      );
      res.json({ examCycleId: body.examCycleId, frozen: true });
    });

    router.post('/change-requests', validateBody(ChangeRequestDto), async (req, res) => {
      const body = req.body as z.infer<typeof ChangeRequestDto>;
      const rec = await deps.allocation.submitChangeRequest({
        ...body,
        requestedBy: req.header('x-principal-id') ?? 'controller'
      });
      res.status(201).json(rec);
    });

    router.post('/change-requests/:id/approve', async (req, res) => {
      const rec = await deps.allocation.approveChangeRequest(
        pStr(req.params.id),
        req.header('x-principal-id') ?? 'controller'
      );
      res.json(rec);
    });

    router.get('/internal/invariants', async (_req, res) => {
      const inv = await deps.allocation.checkInvariants();
      res.json({
        service: deps.serviceName,
        ...inv,
        ...(deps.getInfraStats ? deps.getInfraStats() : {})
      });
    });
  });

  return app;
}
