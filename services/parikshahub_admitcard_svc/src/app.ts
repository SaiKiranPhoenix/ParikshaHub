import { z } from 'zod';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import type { AdmitCardService } from './service.js';

const BulkRunDto = z.object({
  examCycleId: z.string().uuid(),
  chunkSize: z.number().int().positive().default(500),
  candidates: z.array(
    z.object({
      examCycleId: z.string().uuid(),
      applicantId: z.string().uuid(),
      rollNo: z.string().min(4),
      fullName: z.string().min(1),
      centreCode: z.string().min(1),
      centreName: z.string().min(1),
      shiftId: z.enum(['SHIFT_1', 'SHIFT_2', 'SHIFT_3']),
      seatNo: z.string().min(1),
      assignmentVersion: z.number().int().positive().default(1),
      photoVersion: z.number().int().nonnegative().default(1),
      detailsVersion: z.number().int().positive().default(1),
      templateVersion: z.number().int().positive().default(1)
    })
  )
});

export function buildApp(deps: {
  serviceName: string;
  admitCard: AdmitCardService;
  logger: Logger;
  isReady: () => Promise<boolean>;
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

    router.post('/runs', validateBody(BulkRunDto), (req, res) => {
      const body = req.body as z.infer<typeof BulkRunDto>;
      const { run, partitions } = deps.admitCard.startBulkRun(
        body.examCycleId,
        body.candidates,
        body.chunkSize
      );
      res.status(201).json({ run, partitionCount: partitions.length });
    });

    router.get('/runs/:runId', (req, res) => {
      res.json(deps.admitCard.getRun(req.params.runId));
    });

    router.get('/admitcards/me', (req, res) => {
      const applicantId = req.header('x-principal-id') ?? '';
      const examCycleId =
        req.header('x-exam-cycle-id') ?? '01950000-0000-7000-8000-000000000001';
      const card = deps.admitCard.getIssuedCardForCandidate(applicantId, examCycleId);
      if (!card) {
        res.json({ state: 'NOT_STARTED' });
        return;
      }
      res.json({ state: 'READY', card });
    });

    router.get('/internal/invariants', (_req, res) => {
      res.json({ service: deps.serviceName, ...deps.admitCard.checkInvariants() });
    });
  });

  return app;
}
