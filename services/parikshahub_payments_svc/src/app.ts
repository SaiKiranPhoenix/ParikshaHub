import { z } from 'zod';
import { CreateFeePaymentDto } from '@parikshahub/contracts';
import { HttpProblemError, createHttpApp, validateBody } from '@parikshahub/http';
import { InMemoryIdempotencyStore, idempotencyMiddleware } from '@parikshahub/idempotency';
import type { Logger } from '@parikshahub/telemetry';
import type { CallbackPayload, PaymentsService } from './service.js';

const CallbackDto = z.object({
  gatewayEventId: z.string().min(1),
  merchantOrderId: z.string().min(1),
  gatewayTxnId: z.string().min(1),
  status: z.enum(['SUCCESS', 'FAILED']),
  amountPaise: z.number().int().nonnegative(),
  occurredAt: z.string().min(1)
});

export function buildApp(deps: {
  serviceName: string;
  payments: PaymentsService;
  logger: Logger;
  isReady: () => Promise<boolean>;
}) {
  const clock = deps.payments.getClock();
  const idempStore = new InMemoryIdempotencyStore();

  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock,
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    router.post(
      '/payments/fee',
      idempotencyMiddleware({ store: idempStore, clock }),
      validateBody(CreateFeePaymentDto),
      async (req, res) => {
        const applicantId = req.header('x-principal-id');
        if (!applicantId) {
          throw new HttpProblemError({ status: 401, title: 'Unauthorized' });
        }
        const body = req.body as z.infer<typeof CreateFeePaymentDto>;
        const examCycleId =
          req.header('x-exam-cycle-id') ?? '01950000-0000-7000-8000-000000000001';
        const waived = req.header('x-waiver-approved') === 'true';

        const result = await deps.payments.initiateExamFee(
          {
            applicantId,
            applicationId: body.applicationId,
            examCycleId,
            waived
          },
          req.ctx?.correlationId ?? 'pay-fee'
        );

        res.status(result.gatewayTimedOut ? 202 : 201).json(result.attempt);
      }
    );

    router.get('/payments/:attemptId', (req, res) => {
      res.json(deps.payments.getAttempt(req.params.attemptId));
    });

    router.post('/payments/callback', validateBody(CallbackDto), async (req, res) => {
      const sig = req.header('x-gateway-signature') ?? '';
      const payload = req.body as CallbackPayload;
      const rawBody = JSON.stringify(payload);
      const result = await deps.payments.handleCallback(
        rawBody,
        sig,
        payload,
        req.ctx?.correlationId ?? 'pay-cb'
      );
      res.status(200).json(result);
    });

    router.post('/internal/reconcile', async (req, res) => {
      const updated = await deps.payments.reconcileStaleAttempts(
        5 * 60 * 1000,
        req.ctx?.correlationId ?? 'reconcile'
      );
      res.json({ reconciledCount: updated });
    });

    router.get('/internal/invariants', (_req, res) => {
      const inv = deps.payments.checkInvariants();
      res.json({ service: deps.serviceName, ...inv });
    });
  });

  return app;
}
