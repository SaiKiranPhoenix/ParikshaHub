import { z } from 'zod';
import { IsoDateTimeSchema, ShiftIdSchema, UuidSchema } from '@parikshahub/contracts';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { OutboxRelayMetrics } from '@parikshahub/outbox';
import type { QueueWorkerMetrics } from '@parikshahub/queue';
import type { Logger } from '@parikshahub/telemetry';
import type { AdmitCardService } from './service.js';

const CandidateInputDto = z.object({
  examCycleId: UuidSchema,
  applicantId: UuidSchema,
  rollNo: z.string().min(4),
  fullName: z.string().min(1),
  centreCode: z.string().min(1),
  centreName: z.string().min(1),
  shiftId: ShiftIdSchema,
  seatNo: z.string().min(1),
  assignmentVersion: z.number().int().positive().default(1),
  photoVersion: z.number().int().nonnegative().default(1),
  detailsVersion: z.number().int().positive().default(1),
  templateVersion: z.number().int().positive().default(1),
  language: z.enum(['en', 'bilingual']).default('en'),
  missingPhoto: z.boolean().optional()
});

const BulkRunDto = z.object({
  examCycleId: UuidSchema,
  chunkSize: z.number().int().positive().default(500),
  scheduledStartAt: IsoDateTimeSchema.optional(),
  candidates: z.array(CandidateInputDto)
});

const UrgentCardDto = z.object({
  reason: z.string().min(2).default('manual_urgent'),
  candidate: CandidateInputDto
});

const WithdrawDto = z.object({
  examCycleId: UuidSchema,
  reason: z.string().min(2)
});

const DEFAULT_CYCLE = '01950000-0000-7000-8000-000000000001';

function qStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function pStr(v: string | string[] | undefined): string {
  return typeof v === 'string' ? v : (Array.isArray(v) ? (v[0] ?? '') : '');
}

export function buildApp(deps: {
  serviceName: string;
  admitCard: AdmitCardService;
  logger: Logger;
  isReady: () => Promise<boolean>;
  getInfraStats?: () => {
    outbox?: OutboxRelayMetrics;
    urgentWorker?: QueueWorkerMetrics;
    bulkWorker?: QueueWorkerMetrics;
    eventsWorker?: QueueWorkerMetrics;
  };
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.admitCard.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    router.get('/.well-known/jwks.json', (_req, res) => {
      res.json(deps.admitCard.getJwks());
    });

    router.post('/runs', validateBody(BulkRunDto), async (req, res) => {
      const body = req.body as z.infer<typeof BulkRunDto>;
      const { run, partitions } = await deps.admitCard.startBulkRunAsync(
        body.examCycleId,
        body.candidates,
        body.chunkSize,
        { scheduledStartAt: body.scheduledStartAt }
      );
      res.status(201).json({ run, partitionCount: partitions.length });
    });

    router.get('/runs/:runId', async (req, res) => {
      res.json(await deps.admitCard.getRunAsync(req.params.runId));
    });

    router.post('/runs/:runId/pause', async (req, res) => {
      res.json(await deps.admitCard.pauseRun(req.params.runId));
    });

    router.post('/runs/:runId/resume', async (req, res) => {
      res.json(await deps.admitCard.resumeRun(req.params.runId));
    });

    router.post('/runs/:runId/cancel', async (req, res) => {
      res.json(await deps.admitCard.cancelRun(req.params.runId));
    });

    router.post('/cards/urgent', validateBody(UrgentCardDto), async (req, res) => {
      const body = req.body as z.infer<typeof UrgentCardDto>;
      const job = await deps.admitCard.enqueueUrgentRender(
        body.candidate,
        body.reason,
        req.ctx?.correlationId ?? 'adm-urgent'
      );
      res.status(202).json({ queued: true, job });
    });

    router.post('/cards/:applicantId/withdraw', validateBody(WithdrawDto), async (req, res) => {
      const body = req.body as z.infer<typeof WithdrawDto>;
      const result = await deps.admitCard.invalidateCardImmediately(
        pStr(req.params.applicantId),
        body.examCycleId,
        'WITHDRAWN',
        body.reason,
        req.ctx?.correlationId ?? 'adm-withdraw'
      );
      res.json({ withdrawn: true, ...result });
    });

    router.get('/dlq', async (_req, res) => {
      res.json({ items: await deps.admitCard.getDlqJobsAsync() });
    });

    router.get('/admitcards/me', async (req, res) => {
      const applicantId = req.header('x-principal-id') ?? '';
      const examCycleId = req.header('x-exam-cycle-id') ?? DEFAULT_CYCLE;
      if (!applicantId) {
        res.status(401).json({ title: 'Unauthorized' });
        return;
      }
      const status = await deps.admitCard.getCandidateStatusAndUrl(applicantId, examCycleId);
      res.json(status);
    });

    router.get('/admitcards/:applicantId/download', async (req, res) => {
      const principalId = req.header('x-principal-id') ?? '';
      const targetId = req.params.applicantId;
      if (!principalId || principalId !== targetId) {
        res.status(403).json({ title: 'Forbidden: own admit card only' });
        return;
      }
      const examCycleId =
        qStr(req.query.examCycleId) ?? req.header('x-exam-cycle-id') ?? DEFAULT_CYCLE;
      const status = await deps.admitCard.getCandidateStatusAndUrl(targetId, examCycleId);
      res.json(status);
    });

    router.get('/metrics/lanes', (_req, res) => {
      res.json({
        service: deps.serviceName,
        ...deps.admitCard.getMetrics(),
        ...(deps.getInfraStats ? deps.getInfraStats() : {})
      });
    });

    router.get('/internal/invariants', async (_req, res) => {
      const inv = await deps.admitCard.checkInvariantsAsync();
      res.json({
        service: deps.serviceName,
        ...inv,
        metrics: deps.admitCard.getMetrics(),
        ...(deps.getInfraStats ? deps.getInfraStats() : {})
      });
    });
  });

  return app;
}
