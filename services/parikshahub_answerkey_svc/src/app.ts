import { z } from 'zod';
import {
  AnswerOptionSchema,
  IsoDateTimeSchema,
  KeySetPaperSchema,
  ShiftIdSchema,
  UuidSchema
} from '@parikshahub/contracts';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { OutboxRelayMetrics } from '@parikshahub/outbox';
import type { QueueWorkerMetrics } from '@parikshahub/queue';
import type { Logger } from '@parikshahub/telemetry';
import type { AnswerKeyService } from './service.js';

const CreateKeySetDto = z.object({
  examCycleId: UuidSchema,
  kind: z.enum(['PROVISIONAL', 'REVISED', 'FINAL']),
  papers: z.array(KeySetPaperSchema).length(3),
  scheduledPublishAt: IsoDateTimeSchema.optional(),
  requireFourEyes: z.boolean().optional()
});

const DecideQuestionDto = z.object({
  examCycleId: UuidSchema,
  shiftId: ShiftIdSchema,
  questionNo: z.number().int().min(1).max(150),
  mode: z.enum(['UPHOLD_ACCEPTED', 'DROP_QUESTION', 'REJECT']),
  newAccepted: z.array(AnswerOptionSchema).optional()
});

const PostFinalCorrectionDto = z.object({
  examCycleId: UuidSchema,
  papers: z.array(KeySetPaperSchema).length(3),
  reason: z.string().min(4)
});

const WindowDto = z.object({
  examCycleId: UuidSchema,
  openAt: IsoDateTimeSchema,
  closeAt: IsoDateTimeSchema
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
  answerKey: AnswerKeyService;
  logger: Logger;
  isReady: () => Promise<boolean>;
  getInfraStats?: () => { outbox?: OutboxRelayMetrics; worker?: QueueWorkerMetrics };
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.answerKey.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    const handleCreateKeySet = async (
      req: Parameters<Parameters<typeof router.post>[1]>[0],
      res: Parameters<Parameters<typeof router.post>[1]>[1]
    ) => {
      const body = req.body as z.infer<typeof CreateKeySetDto>;
      const actorId = req.header('x-principal-id');
      const created = await deps.answerKey.createDraftKeySetAsync({
        examCycleId: body.examCycleId,
        kind: body.kind,
        papers: body.papers,
        draftBy: body.requireFourEyes ? (actorId ?? 'expert-1') : undefined,
        scheduledPublishAt: body.scheduledPublishAt
      });
      res.status(201).json(created);
    };

    const handleApprove = async (
      req: Parameters<Parameters<typeof router.post>[1]>[0],
      res: Parameters<Parameters<typeof router.post>[1]>[1]
    ) => {
      const approverId = req.header('x-principal-id') ?? 'expert-2';
      res.json(await deps.answerKey.approveDraftKeySetAsync(pStr(req.params.id), approverId));
    };

    const handlePublish = async (
      req: Parameters<Parameters<typeof router.post>[1]>[0],
      res: Parameters<Parameters<typeof router.post>[1]>[1]
    ) => {
      const published = await deps.answerKey.publishKeySetAsync(
        pStr(req.params.id),
        req.ctx?.correlationId ?? 'key-pub'
      );
      res.json(published);
    };

    const handleFinalise = async (
      req: Parameters<Parameters<typeof router.post>[1]>[0],
      res: Parameters<Parameters<typeof router.post>[1]>[1]
    ) => {
      const finalised = await deps.answerKey.finaliseKeySetAsync(
        pStr(req.params.id),
        req.ctx?.correlationId ?? 'key-fin'
      );
      res.json(finalised);
    };

    const handlePostFinal = async (
      req: Parameters<Parameters<typeof router.post>[1]>[0],
      res: Parameters<Parameters<typeof router.post>[1]>[1]
    ) => {
      const body = req.body as z.infer<typeof PostFinalCorrectionDto>;
      const role = req.header('x-principal-role') ?? 'anonymous';
      const chairmanId = req.header('x-principal-id') ?? 'chairman';
      const ks = await deps.answerKey.createPostFinalCorrectionAsync(
        {
          examCycleId: body.examCycleId,
          papers: body.papers,
          reason: body.reason,
          callerRole: role,
          chairmanId
        },
        req.ctx?.correlationId ?? 'key-post-final'
      );
      res.status(201).json(ks);
    };

    const handleWindow = async (
      req: Parameters<Parameters<typeof router.post>[1]>[0],
      res: Parameters<Parameters<typeof router.post>[1]>[1]
    ) => {
      const body = req.body as z.infer<typeof WindowDto>;
      await deps.answerKey.setObjectionWindowAsync(body.examCycleId, body.openAt, body.closeAt);
      res.json({ updated: true });
    };

    const handleListCycle = async (
      req: Parameters<Parameters<typeof router.get>[1]>[0],
      res: Parameters<Parameters<typeof router.get>[1]>[1]
    ) => {
      res.json({
        keySets: await deps.answerKey.listPublishedForCycleAsync(pStr(req.params.examCycleId))
      });
    };

    const handleListQuery = async (
      req: Parameters<Parameters<typeof router.get>[1]>[0],
      res: Parameters<Parameters<typeof router.get>[1]>[1]
    ) => {
      const examCycleId = qStr(req.query.examCycleId) ?? DEFAULT_CYCLE;
      res.json({ keySets: await deps.answerKey.listPublishedForCycleAsync(examCycleId) });
    };

    // Public/direct (/answerkeys/*) AND stripped staff aliases (/api/staff/answerkeys/* -> /*)
    router.post('/answerkeys', validateBody(CreateKeySetDto), handleCreateKeySet);
    router.post('/', validateBody(CreateKeySetDto), handleCreateKeySet);
    router.post('/answerkeys/:id/approve', handleApprove);
    router.post('/:id/approve', handleApprove);
    router.post('/answerkeys/:id/publish', handlePublish);
    router.post('/:id/publish', handlePublish);
    router.post('/answerkeys/:id/finalise', handleFinalise);
    router.post('/:id/finalise', handleFinalise);
    router.post('/answerkeys/post-final', validateBody(PostFinalCorrectionDto), handlePostFinal);
    router.post('/post-final', validateBody(PostFinalCorrectionDto), handlePostFinal);
    router.post('/answerkeys/window', validateBody(WindowDto), handleWindow);
    router.post('/window', validateBody(WindowDto), handleWindow);
    router.get('/answerkeys/cycle/:examCycleId', handleListCycle);
    router.get('/cycle/:examCycleId', handleListCycle);
    router.get('/answerkeys', handleListQuery);
    router.get('/', handleListQuery);

    // Staff objections & question-level decision (stripped /api/staff/answerkeys/* & direct)
    router.get('/objections/grouped', async (req, res) => {
      const examCycleId = qStr(req.query.examCycleId) ?? DEFAULT_CYCLE;
      res.json({ groups: await deps.answerKey.getGroupedObjectionsAsync(examCycleId) });
    });

    router.post('/objections/decide-question', validateBody(DecideQuestionDto), async (req, res) => {
      const body = req.body as z.infer<typeof DecideQuestionDto>;
      const out = await deps.answerKey.decideQuestionAsync(
        {
          ...body,
          decidedBy: req.header('x-principal-id') ?? 'expert'
        },
        req.ctx?.correlationId ?? 'key-decide-q'
      );
      res.json(out);
    });

    // Candidate own objections (/api/candidate/objections/* stripped /api/candidate -> /objections/*)
    router.get('/objections/me', async (req, res) => {
      const applicantId = req.header('x-principal-id') ?? '';
      if (!applicantId) {
        res.status(401).json({ title: 'Unauthorized' });
        return;
      }
      const examCycleId = qStr(req.query.examCycleId);
      res.json({
        objections: await deps.answerKey.listCandidateObjectionsAsync(applicantId, examCycleId)
      });
    });

    router.get('/internal/invariants', async (_req, res) => {
      const inv = await deps.answerKey.checkInvariantsAsync();
      res.json({
        service: deps.serviceName,
        ...inv,
        ...(deps.getInfraStats ? deps.getInfraStats() : {})
      });
    });
  });

  return app;
}
