import { z } from 'zod';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import type { PaymentSimulator } from './simulator.js';

const CreateOrderDto = z.object({
  merchantOrderId: z.string().min(1),
  amountPaise: z.number().int().nonnegative()
});

const RefundDto = z.object({
  refundReference: z.string().min(1),
  gatewayTxnId: z.string().min(1),
  amountPaise: z.number().int().positive()
});

export function buildApp(deps: {
  serviceName: string;
  sim: PaymentSimulator;
  logger: Logger;
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.sim.getClock(),
    logger: deps.logger
  });

  registerRoutes((router) => {
    router.get('/__sim/switches', (_req, res) => {
      res.json(deps.sim.getSwitches());
    });

    router.post('/__sim/switches', (req, res) => {
      const updated = deps.sim.updateSwitches((req.body ?? {}) as Record<string, unknown>);
      res.json(updated);
    });

    router.post('/__sim/reset', (_req, res) => {
      deps.sim.reset();
      res.json({ ok: true });
    });

    router.get('/__sim/requests', (_req, res) => {
      res.json(deps.sim.getRequestsSummary());
    });

    router.post('/orders', validateBody(CreateOrderDto), (req, res) => {
      const body = req.body as z.infer<typeof CreateOrderDto>;
      const order = deps.sim.createOrder(body);
      res.status(201).json(order);
    });

    router.get('/orders/:merchantOrderId/status', (req, res) => {
      res.json(deps.sim.queryStatus(req.params.merchantOrderId));
    });

    router.post('/orders/:merchantOrderId/callback-payload', (req, res) => {
      const override = (req.body as { status?: 'SUCCESS' | 'FAILED' } | undefined)?.status;
      res.json(deps.sim.buildCallbackPayload(req.params.merchantOrderId, override));
    });

    router.post('/refunds', validateBody(RefundDto), (req, res) => {
      const body = req.body as z.infer<typeof RefundDto>;
      res.json(deps.sim.refund(body));
    });

    router.get('/refunds/:refundReference', (req, res) => {
      res.json(deps.sim.queryRefund(req.params.refundReference));
    });

    router.get('/settlements/report', (req, res) => {
      const date = typeof req.query.date === 'string' ? req.query.date : undefined;
      res.json(deps.sim.getSettlementReport(date));
    });
  });

  return app;
}
