import { z } from 'zod';
import { KeySetPaperSchema } from '@parikshahub/contracts';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import type { AnswerKeyService } from './service.js';

const CreateKeySetDto = z.object({
  examCycleId: z.string().uuid(),
  kind: z.enum(['PROVISIONAL', 'REVISED', 'FINAL']),
  papers: z.array(KeySetPaperSchema).length(3)
});

export function buildApp(deps: {
  serviceName: string;
  answerKey: AnswerKeyService;
  logger: Logger;
  isReady: () => Promise<boolean>;
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.answerKey.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    router.post('/answerkeys', validateBody(CreateKeySetDto), (req, res) => {
      const body = req.body as z.infer<typeof CreateKeySetDto>;
      const created = deps.answerKey.createDraftKeySet({
        examCycleId: body.examCycleId,
        kind: body.kind,
        papers: body.papers
      });
      res.status(201).json(created);
    });

    router.post('/answerkeys/:id/publish', (req, res) => {
      const published = deps.answerKey.publishKeySet(
        req.params.id,
        req.ctx?.correlationId ?? 'key-pub'
      );
      res.json(published);
    });

    router.post('/answerkeys/:id/finalise', (req, res) => {
      const finalised = deps.answerKey.finaliseKeySet(
        req.params.id,
        req.ctx?.correlationId ?? 'key-fin'
      );
      res.json(finalised);
    });

    router.get('/answerkeys/cycle/:examCycleId', (req, res) => {
      res.json({ keySets: deps.answerKey.listPublishedForCycle(req.params.examCycleId) });
    });

    router.get('/internal/invariants', (_req, res) => {
      res.json({ service: deps.serviceName, ...deps.answerKey.checkInvariants() });
    });
  });

  return app;
}
