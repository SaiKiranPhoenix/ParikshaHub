import { createHttpApp } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import type { HubSimulator } from './simulator.js';

export function buildApp(deps: {
  serviceName: string;
  sim: HubSimulator;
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
      res.json(deps.sim.updateSwitches((req.body ?? {}) as Record<string, unknown>));
    });

    router.get('/__sim/expected/:sheetSerial', (req, res) => {
      const expected = deps.sim.getExpectedAnswers(req.params.sheetSerial);
      if (!expected) {
        res.status(404).json({ error: 'Unknown sheet serial' });
        return;
      }
      res.json({ sheetSerial: req.params.sheetSerial, answers: expected });
    });
  });

  return app;
}
