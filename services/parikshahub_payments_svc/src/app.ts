import { z } from 'zod';
import { assertOwnership, type AuthPrincipal } from '@parikshahub/authz';
import { CreateFeePaymentDto, CreateObjectionPaymentDto, RoleSchema, type Role } from '@parikshahub/contracts';
import { HttpProblemError, createHttpApp, validateBody } from '@parikshahub/http';
import {
  InMemoryIdempotencyStore,
  idempotencyMiddleware,
  type IdempotencyStore
} from '@parikshahub/idempotency';
import type { OutboxRelayMetrics } from '@parikshahub/outbox';
import type { QueueWorkerMetrics } from '@parikshahub/queue';
import type { Logger } from '@parikshahub/telemetry';
import type { CallbackPayload, PaymentsService, PaymentStatus } from './service.js';
import { renderPaymentReceiptPdf } from './support.js';

const CallbackDto = z.object({
  gatewayEventId: z.string().min(1),
  merchantOrderId: z.string().min(1),
  gatewayTxnId: z.string().min(1),
  status: z.enum(['SUCCESS', 'FAILED']),
  amountPaise: z.number().int().nonnegative(),
  occurredAt: z.string().min(1)
});

function principalFromHeaders(req: { header: (name: string) => string | undefined }): AuthPrincipal {
  const id = req.header('x-principal-id');
  if (!id) {
    throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Missing principal' });
  }
  const parsed = RoleSchema.safeParse(req.header('x-principal-role') ?? 'candidate');
  const role: Role = parsed.success ? parsed.data : 'candidate';
  return {
    sub: id,
    role,
    scopes: [],
    iss: '',
    aud: '',
    iat: 0,
    exp: 0
  };
}

function assertFinanceRole(principal: AuthPrincipal): void {
  if (principal.role !== 'finance' && principal.role !== 'admin') {
    throw new HttpProblemError({
      status: 403,
      title: 'Forbidden',
      detail: 'Finance or admin role required'
    });
  }
}

function csvEscape(val: string | number | null): string {
  const str = val === null ? '' : String(val);
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildApp(deps: {
  serviceName: string;
  payments: PaymentsService;
  logger: Logger;
  isReady: () => Promise<boolean>;
  idempotencyStore?: IdempotencyStore;
  getOutboxMetrics?: () => OutboxRelayMetrics;
  getWorkerMetrics?: () => QueueWorkerMetrics;
}) {
  const clock = deps.payments.getClock();
  const idempStore = deps.idempotencyStore ?? new InMemoryIdempotencyStore();

  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock,
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    // Candidate payment endpoints (/api/candidate/payments/* -> stripped /payments/*)
    router.post(
      '/payments/fee',
      idempotencyMiddleware({ store: idempStore, clock }),
      validateBody(CreateFeePaymentDto),
      async (req, res) => {
        const principal = principalFromHeaders(req);
        const body = req.body as z.infer<typeof CreateFeePaymentDto>;
        const examCycleId =
          req.header('x-exam-cycle-id') ?? '01950000-0000-7000-8000-000000000001';
        const waived = req.header('x-waiver-approved') === 'true';

        const result = await deps.payments.initiateExamFee(
          {
            applicantId: principal.sub,
            applicationId: body.applicationId,
            examCycleId,
            waived
          },
          req.ctx?.correlationId ?? 'pay-fee'
        );

        res.status(result.gatewayTimedOut ? 202 : 201).json(result.attempt);
      }
    );

    router.post(
      '/payments/objection-fee',
      idempotencyMiddleware({ store: idempStore, clock }),
      validateBody(CreateObjectionPaymentDto),
      async (req, res) => {
        const principal = principalFromHeaders(req);
        const body = req.body as z.infer<typeof CreateObjectionPaymentDto>;
        const result = await deps.payments.initiateObjectionFee(
          {
            applicantId: principal.sub,
            examCycleId: body.examCycleId,
            items: body.items
          },
          req.ctx?.correlationId ?? 'pay-objection'
        );
        res.status(result.gatewayTimedOut ? 202 : 201).json({
          attempt: result.attempt,
          lines: result.lines
        });
      }
    );

    router.get('/payments/:attemptId/receipt.pdf', async (req, res) => {
      const principal = principalFromHeaders(req);
      const attempt = await deps.payments.getAttemptAsync(req.params.attemptId);
      assertOwnership(principal, attempt.applicantId, ['finance', 'admin', 'helpdesk']);
      const pdf = await renderPaymentReceiptPdf(attempt);
      res.setHeader('content-type', 'application/pdf');
      res.setHeader(
        'content-disposition',
        `inline; filename="receipt-${attempt.merchantOrderId}.pdf"`
      );
      res.send(pdf);
    });

    router.get('/payments/:attemptId', async (req, res) => {
      const principal = principalFromHeaders(req);
      const attempt = await deps.payments.getAttemptAsync(req.params.attemptId);
      assertOwnership(principal, attempt.applicantId, ['finance', 'admin', 'helpdesk']);
      res.json(attempt);
    });

    // Public webhook callback (/api/public/payments/callback)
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

    // Staff Finance Console APIs (/api/staff/finance/*)
    router.get('/attempts', async (req, res) => {
      const principal = principalFromHeaders(req);
      assertFinanceRole(principal);
      const applicantId =
        typeof req.query.applicantId === 'string' ? req.query.applicantId : undefined;
      const status =
        typeof req.query.status === 'string' ? (req.query.status as PaymentStatus) : undefined;
      const attempts = await deps.payments.listAttempts({ applicantId, status });
      res.json({ attempts });
    });

    router.get('/attempts/:attemptId', async (req, res) => {
      const principal = principalFromHeaders(req);
      assertFinanceRole(principal);
      const attempt = await deps.payments.getAttemptAsync(req.params.attemptId);
      const lines = deps.payments.getObjectionLines(attempt.id);
      res.json({ attempt, objectionLines: lines });
    });

    router.post('/attempts/:attemptId/requery', async (req, res) => {
      const principal = principalFromHeaders(req);
      assertFinanceRole(principal);
      const updated = await deps.payments.forceRequeryAttempt(
        req.params.attemptId,
        principal.sub,
        req.ctx?.correlationId ?? 'finance-requery'
      );
      res.json(updated);
    });

    router.get('/mismatches', async (req, res) => {
      const principal = principalFromHeaders(req);
      assertFinanceRole(principal);
      const alerts = await deps.payments.listAlertsAsync();
      res.json({ alerts });
    });

    router.get('/reports/daily', async (req, res) => {
      const principal = principalFromHeaders(req);
      assertFinanceRole(principal);
      const date = typeof req.query.date === 'string' ? req.query.date : undefined;
      const summary = await deps.payments.getDailyCollectionSummary(date);
      res.json(summary);
    });

    router.get('/reports/daily.csv', async (req, res) => {
      const principal = principalFromHeaders(req);
      assertFinanceRole(principal);
      const date = typeof req.query.date === 'string' ? req.query.date : undefined;
      const summary = await deps.payments.getDailyCollectionSummary(date);
      const header = 'id,applicantId,examCycleId,purpose,merchantOrderId,amountPaise,status,gatewayTxnId,settledAt\n';
      const lines = summary.rows
        .map((r) =>
          [
            csvEscape(r.id),
            csvEscape(r.applicantId),
            csvEscape(r.examCycleId),
            csvEscape(r.purpose),
            csvEscape(r.merchantOrderId),
            csvEscape(r.amountPaise),
            csvEscape(r.status),
            csvEscape(r.gatewayTxnId),
            csvEscape(r.settledAt)
          ].join(',')
        )
        .join('\n');
      res.type('text/csv; charset=utf-8').send(`${header}${lines}`);
    });

    router.post('/reconcile/settlement-report', async (req, res) => {
      const principal = principalFromHeaders(req);
      assertFinanceRole(principal);
      const date = typeof req.query.date === 'string' ? req.query.date : undefined;
      const report = await deps.payments.reconcileWithSettlementReport(date);
      res.json(report);
    });

    router.post('/refunds/process', async (req, res) => {
      const principal = principalFromHeaders(req);
      assertFinanceRole(principal);
      const processedCount = await deps.payments.processPendingRefunds(
        req.ctx?.correlationId ?? 'manual-refund-run'
      );
      res.json({ processedCount });
    });

    router.post('/internal/reconcile', async (req, res) => {
      const updated = await deps.payments.reconcileStaleAttempts(
        5 * 60 * 1000,
        req.ctx?.correlationId ?? 'reconcile'
      );
      const sweptEvents = await deps.payments.processPendingGatewayEvents(
        req.ctx?.correlationId ?? 'reconcile-events'
      );
      const refundedCount = await deps.payments.processPendingRefunds(
        req.ctx?.correlationId ?? 'reconcile-refunds'
      );
      res.json({ reconciledCount: updated, sweptEvents, refundedCount });
    });

    router.get('/internal/invariants', async (_req, res) => {
      const inv = await deps.payments.checkInvariantsAsync();
      res.json({
        service: deps.serviceName,
        ...inv,
        outbox: deps.getOutboxMetrics?.(),
        worker: deps.getWorkerMetrics?.()
      });
    });
  });

  return app;
}
