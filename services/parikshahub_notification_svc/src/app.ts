import { z } from 'zod';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import type { NotificationService } from './service.js';

const ReceiptDto = z.object({
  clientRef: z.string().min(1),
  vendorRef: z.string().optional(),
  status: z.enum(['DELIVERED', 'FAILED'])
});

export function buildApp(deps: {
  serviceName: string;
  notification: NotificationService;
  logger: Logger;
  isReady: () => Promise<boolean>;
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.notification.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    router.post('/receipts', validateBody(ReceiptDto), (req, res) => {
      const body = req.body as z.infer<typeof ReceiptDto>;
      const updated = deps.notification.applyReceipt(
        body.clientRef,
        body.status,
        body.vendorRef,
        req.ctx?.correlationId ?? 'ntf-receipt'
      );
      res.status(200).json({ updated });
    });

    router.post('/campaigns/sweep', (_req, res) => {
      const escalated = deps.notification.sweepUnreached();
      res.json({ escalated });
    });

    router.post('/campaigns/pause', (_req, res) => {
      deps.notification.setPaused(true);
      res.json({ paused: true });
    });

    router.post('/campaigns/resume', (_req, res) => {
      deps.notification.setPaused(false);
      res.json({ paused: false });
    });

    router.get('/campaigns/stats', (_req, res) => {
      res.json(deps.notification.getCampaignStats());
    });

    router.get('/internal/invariants', (_req, res) => {
      res.json({ service: deps.serviceName, ...deps.notification.checkInvariants() });
    });
  });

  return app;
}
