import { z } from 'zod';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import type { SmsSimulator } from './simulator.js';

const SendDto = z.object({
  clientRef: z.string().min(1),
  to: z.string().min(4),
  body: z.string().min(1)
});

export function buildApp(deps: { serviceName: string; sim: SmsSimulator; logger: Logger }) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.sim.getClock(),
    logger: deps.logger,
    readinessCheck: () => Promise.resolve(true)
  });

  registerRoutes((router) => {
    router.post('/messages', validateBody(SendDto), (req, res) => {
      const body = req.body as z.infer<typeof SendDto>;
      const result = deps.sim.sendSms(body);
      res.status(202).json(result);
    });

    router.get('/receipts/due', (_req, res) => {
      res.json({ receipts: deps.sim.pollDueReceipts() });
    });

    router.get('/__sim/switches', (_req, res) => {
      res.json(deps.sim.getSwitches());
    });

    router.post('/__sim/switches', (req, res) => {
      const patch = req.body as Record<string, unknown>;
      res.json(deps.sim.updateSwitches(patch));
    });

    router.get('/__sim/log', (_req, res) => {
      res.json({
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
