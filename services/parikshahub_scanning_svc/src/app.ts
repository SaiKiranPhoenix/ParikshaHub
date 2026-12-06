import express from 'express';
import { z } from 'zod';
import { CandidateAnswerSchema, CreateBatchManifestDto, ShiftIdSchema, UuidSchema } from '@parikshahub/contracts';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { OutboxRelayMetrics } from '@parikshahub/outbox';
import type { QueueWorkerMetrics } from '@parikshahub/queue';
import type { Logger } from '@parikshahub/telemetry';
import type { ScanningService } from './service.js';

const InitUploadDto = z.object({
  batchId: UuidSchema,
  sheetSerial: z.string().min(1)
});

const ClaimTaskDto = z.object({
  taskId: UuidSchema.optional(),
  examCycleId: UuidSchema.optional(),
  leaseMs: z.number().int().positive().default(60_000)
});

const SubmitReviewDto = z.object({
  answers: z.array(CandidateAnswerSchema).length(150),
  doubleEntry: z.boolean().optional()
});

const BulkAssignDto = z.object({
  examCycleId: UuidSchema,
  reviewerIds: z.array(z.string().min(1)).min(1),
  shiftId: ShiftIdSchema.optional(),
  leaseMs: z.number().int().positive().optional()
});

const PrioritizeDto = z.object({
  examCycleId: UuidSchema,
  shiftId: ShiftIdSchema
});

const ResolveReconcileDto = z.object({
  examCycleId: UuidSchema,
  centreId: UuidSchema,
  shiftId: ShiftIdSchema,
  note: z.string().min(2)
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
  scanning: ScanningService;
  logger: Logger;
  isReady: () => Promise<boolean>;
  getInfraStats?: () => { outbox?: OutboxRelayMetrics; worker?: QueueWorkerMetrics };
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.scanning.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    router.post('/scanning/batches', validateBody(CreateBatchManifestDto), async (req, res) => {
      const hubId = req.header('x-principal-id') ?? req.header('x-hub-id') ?? 'HUB_01';
      const rl = await deps.scanning.enforceHubRateLimit(hubId);
      if (rl) {
        res.setHeader('Retry-After', String(rl.retryAfterSec));
        res.status(429).json({ title: 'Hub Upload Rate Limit Exceeded', retryAfterSec: rl.retryAfterSec });
        return;
      }
      const body = req.body as z.infer<typeof CreateBatchManifestDto>;
      const batch = await deps.scanning.createOrGetBatchAsync({
        hubId,
        batchId: body.batchId,
        examCycleId: body.examCycleId,
        items: body.items
      });
      res.status(201).json(batch);
    });

    router.get('/scanning/batches/:batchId/status', async (req, res) => {
      const hubId = req.header('x-principal-id') ?? req.header('x-hub-id') ?? 'HUB_01';
      res.json(await deps.scanning.getBatchStatus(hubId, pStr(req.params.batchId)));
    });

    router.post('/scanning/uploads/init', validateBody(InitUploadDto), async (req, res) => {
      const body = req.body as z.infer<typeof InitUploadDto>;
      const session = await deps.scanning.initUploadSessionAsync(body);
      res.status(201).json({
        sessionId: session.id,
        receivedOffset: session.receivedOffset,
        expectedSizeBytes: session.expectedSizeBytes
      });
    });

    router.head('/scanning/uploads/:sessionId', async (req, res) => {
      const session = await deps.scanning.getUploadSessionAsync(pStr(req.params.sessionId));
      res.setHeader('Upload-Offset', String(session.receivedOffset));
      res.setHeader('Upload-Length', String(session.expectedSizeBytes));
      res.status(200).end();
    });

    router.get('/scanning/uploads/:sessionId', async (req, res) => {
      const session = await deps.scanning.getUploadSessionAsync(pStr(req.params.sessionId));
      res.json({
        sessionId: session.id,
        receivedOffset: session.receivedOffset,
        expectedSizeBytes: session.expectedSizeBytes,
        completed: session.completed
      });
    });

    router.patch(
      '/scanning/uploads/:sessionId',
      express.raw({ type: 'application/octet-stream', limit: '20mb' }),
      async (req, res) => {
        const hubId = req.header('x-principal-id') ?? req.header('x-hub-id') ?? 'HUB_01';
        const rl = await deps.scanning.enforceHubRateLimit(hubId);
        if (rl) {
          res.setHeader('Retry-After', String(rl.retryAfterSec));
          res.status(429).json({ title: 'Hub Upload Rate Limit Exceeded', retryAfterSec: rl.retryAfterSec });
          return;
        }
        const offsetHeader = req.header('x-offset') ?? req.header('upload-offset') ?? '0';
        const offset = Number.parseInt(offsetHeader, 10);
        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body ?? ''));
        const updated = await deps.scanning.appendUploadChunk(pStr(req.params.sessionId), offset, buf);
        res.setHeader('Upload-Offset', String(updated.receivedOffset));
        res.json({
          sessionId: updated.id,
          receivedOffset: updated.receivedOffset,
          completed: updated.completed
        });
      }
    );

    router.post('/scanning/batches/:batchId/commit', async (req, res) => {
      const hubId = req.header('x-principal-id') ?? req.header('x-hub-id') ?? 'HUB_01';
      const batch = await deps.scanning.commitBatch(
        hubId,
        pStr(req.params.batchId),
        req.ctx?.correlationId ?? 'scn-commit'
      );
      res.json(batch);
    });

    // Staff review queue APIs (/api/staff/scanning/*)
    router.get('/review/tasks', (_req, res) => {
      res.json({ tasks: deps.scanning.getReviewTasks() });
    });

    router.post('/review/tasks/claim', validateBody(ClaimTaskDto), async (req, res) => {
      const body = req.body as z.infer<typeof ClaimTaskDto>;
      const reviewerId = req.header('x-principal-id') ?? 'reviewer-1';
      const task = await deps.scanning.claimReviewTask({
        taskId: body.taskId,
        reviewerId,
        leaseMs: body.leaseMs,
        examCycleId: body.examCycleId
      });
      res.json({ task });
    });

    router.post('/review/tasks/:taskId/submit', validateBody(SubmitReviewDto), async (req, res) => {
      const body = req.body as z.infer<typeof SubmitReviewDto>;
      const reviewerId = req.header('x-principal-id') ?? 'reviewer-1';
      const result = await deps.scanning.submitReviewDecision(
        {
          taskId: pStr(req.params.taskId),
          reviewerId,
          answers: body.answers,
          doubleEntry: body.doubleEntry
        },
        req.ctx?.correlationId ?? 'scn-review'
      );
      res.json(result);
    });

    router.post('/review/prioritize-shift', validateBody(PrioritizeDto), async (req, res) => {
      const body = req.body as z.infer<typeof PrioritizeDto>;
      const count = await deps.scanning.prioritizeShiftClosureReviews(body.examCycleId, body.shiftId);
      res.json({ prioritizedCount: count });
    });

    router.post('/review/bulk-assign', validateBody(BulkAssignDto), async (req, res) => {
      const body = req.body as z.infer<typeof BulkAssignDto>;
      const assigned = await deps.scanning.bulkAssignReviewTasks(body);
      res.json({ assignedCount: assigned });
    });

    router.get('/review/sla', async (req, res) => {
      const examCycleId = qStr(req.query.examCycleId) ?? DEFAULT_CYCLE;
      res.json(await deps.scanning.getReviewSlaMetrics(examCycleId));
    });

    router.get('/reconcile/:centreId/:shiftId', async (req, res) => {
      const shiftParsed = ShiftIdSchema.safeParse(pStr(req.params.shiftId));
      if (!shiftParsed.success) {
        res.status(400).json({ title: 'Invalid shiftId' });
        return;
      }
      const examCycleId = qStr(req.query.examCycleId) ?? DEFAULT_CYCLE;
      res.json(
        await deps.scanning.reconcileCentreShift({
          examCycleId,
          centreId: pStr(req.params.centreId),
          shiftId: shiftParsed.data
        })
      );
    });

    router.post('/reconcile/resolve', validateBody(ResolveReconcileDto), async (req, res) => {
      const body = req.body as z.infer<typeof ResolveReconcileDto>;
      await deps.scanning.resolveReconciliation(body);
      res.json({ resolved: true });
    });

    router.get('/alerts', (_req, res) => {
      res.json({ alerts: deps.scanning.getOpsAlerts() });
    });

    router.get('/dlq', async (_req, res) => {
      res.json({ items: await deps.scanning.getDlqItems() });
    });

    router.post('/dlq/:id/replay', async (req, res) => {
      res.json(
        await deps.scanning.replayDlqItem(pStr(req.params.id), req.ctx?.correlationId ?? 'scn-dlq-replay')
      );
    });

    // Image access control (SCN-18, INV-10): staff/reviewer OR candidate own sheet only
    router.get('/sheets/:sheetId/image-url', async (req, res) => {
      const role = req.header('x-principal-role') ?? 'anonymous';
      const principalId = req.header('x-principal-id') ?? '';
      res.json(
        await deps.scanning.getSignedSheetImageUrl({
          callerRole: role,
          callerPrincipalId: principalId,
          sheetId: pStr(req.params.sheetId)
        })
      );
    });

    router.get('/sheets/me/:applicantId', async (req, res) => {
      const role = req.header('x-principal-role') ?? 'candidate';
      const principalId = req.header('x-principal-id') ?? '';
      res.json(
        await deps.scanning.getSignedSheetImageUrl({
          callerRole: role,
          callerPrincipalId: principalId,
          applicantId: pStr(req.params.applicantId)
        })
      );
    });

    router.get('/internal/invariants', async (_req, res) => {
      const inv = await deps.scanning.checkInvariantsAsync();
      res.json({
        service: deps.serviceName,
        ...inv,
        ...(deps.getInfraStats ? deps.getInfraStats() : {})
      });
    });
  });

  return app;
}
