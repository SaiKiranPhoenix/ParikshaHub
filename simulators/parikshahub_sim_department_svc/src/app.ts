import { createHttpApp } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import type { DepartmentSimulator } from './simulator.js';

export function buildApp(deps: { serviceName: string; sim: DepartmentSimulator; logger: Logger }) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.sim.getClock(),
    logger: deps.logger,
    readinessCheck: () => Promise.resolve(true)
  });

  registerRoutes((router) => {
    router.post('/webhooks/:departmentId', async (req, res) => {
      const result = await deps.sim.receiveWebhook({
        departmentId: req.params.departmentId,
        keyId: req.header('x-parikshahub-key-id') ?? '',
        timestampIso: req.header('x-parikshahub-timestamp') ?? '',
        deliveryId: req.header('x-parikshahub-delivery-id') ?? '',
        seq: Number.parseInt(req.header('x-parikshahub-seq') ?? '0', 10),
        signature: req.header('x-parikshahub-signature') ?? '',
        rawBody: JSON.stringify(req.body)
      });
      res.status(200).json(result);
    });

    router.get('/__sim/switches/:departmentId', (req, res) => {
      res.json(deps.sim.getSwitches(req.params.departmentId));
    });

    router.post('/__sim/switches/:departmentId', (req, res) => {
      res.json(deps.sim.updateSwitches(req.params.departmentId, req.body as Record<string, unknown>));
    });

    router.get('/__sim/log', (req, res) => {
      const deptId = typeof req.query.departmentId === 'string' ? req.query.departmentId : undefined;
      res.json({ deliveries: deps.sim.getDeliveries(deptId) });
    });
  });

  return app;
}
