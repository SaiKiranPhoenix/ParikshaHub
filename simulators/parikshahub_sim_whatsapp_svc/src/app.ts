import { z } from 'zod';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import type { WhatsappSimulator } from './simulator.js';

const SendDto = z.object({
  clientRef: z.string().min(1),
  to: z.string().min(4),
  body: z.string().min(1)
});

const OptInDto = z.object({
  to: z.string().min(4),
  optedIn: z.boolean()
});

export function buildApp(deps: { serviceName: string; sim: WhatsappSimulator; logger: Logger }) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.sim.getClock(),
    logger: deps.logger,
    readinessCheck: () => Promise.resolve(true)
  });

  registerRoutes((router) => {
    router.post('/messages', validateBody(SendDto), (req, res) => {
      const body = req.body as z.infer<typeof SendDto>;
      res.status(202).json(deps.sim.sendWhatsapp(body));
    });

    router.get('/opt-in/:to', (req, res) => {
      res.json({ to: req.params.to, optedIn: deps.sim.isOptedIn(req.params.to) });
    });

    router.post('/opt-in', validateBody(OptInDto), (req, res) => {
      const body = req.body as z.infer<typeof OptInDto>;
      deps.sim.setOptIn(body.to, body.optedIn);
      res.json({ to: body.to, optedIn: body.optedIn });
    });

    router.get('/receipts/due', (_req, res) => {
      res.json({ receipts: deps.sim.pollDueReceiptsOutOfOrder() });
    });

    router.get('/__sim/switches', (_req, res) => {
      res.json(deps.sim.getSwitches());
    });

    router.post('/__sim/switches', (req, res) => {
      res.json(deps.sim.updateSwitches(req.body as Record<string, unknown>));
    });

    router.get('/__sim/log', (_req, res) => {
      res.json({
        totalCostPaise: deps.sim.getTotalCostPaise(),
        entries: deps.sim.getSentLog(),
        clientRefCounts: Object.fromEntries(deps.sim.getClientRefCounts())
      });
    });

    router.post('/__sim/reset', (_req, res) => {
      deps.sim.reset();
      res.json({ reset: true });
    });
  });

  return app;
}
