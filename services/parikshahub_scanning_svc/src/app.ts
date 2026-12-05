import express from 'express';
import { z } from 'zod';
import { CreateBatchManifestDto } from '@parikshahub/contracts';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import type { ScanningService } from './service.js';

const InitUploadDto = z.object({
  batchId: z.string().uuid(),
  sheetSerial: z.string().min(1)
});

export function buildApp(deps: {
  serviceName: string;
  scanning: ScanningService;
  logger: Logger;
  isReady: () => Promise<boolean>;
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.scanning.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    router.post('/scanning/batches', validateBody(CreateBatchManifestDto), (req, res) => {
      const hubId = req.header('x-principal-id') ?? req.header('x-hub-id') ?? 'HUB_01';
      const body = req.body as z.infer<typeof CreateBatchManifestDto>;
      const batch = deps.scanning.createOrGetBatch({
        hubId,
        batchId: body.batchId,
        examCycleId: body.examCycleId,
        items: body.items
      });
      res.status(201).json(batch);
    });

    router.post('/scanning/uploads/init', validateBody(InitUploadDto), (req, res) => {
      const body = req.body as z.infer<typeof InitUploadDto>;
      const session = deps.scanning.initUploadSession(body);
      res.status(201).json({
        sessionId: session.id,
        receivedOffset: session.receivedOffset,
        expectedSizeBytes: session.expectedSizeBytes
      });
    });

    router.head('/scanning/uploads/:sessionId', (req, res) => {
      const session = deps.scanning.getUploadSession(req.params.sessionId);
      res.setHeader('Upload-Offset', String(session.receivedOffset));
      res.setHeader('Upload-Length', String(session.expectedSizeBytes));
      res.status(200).end();
    });

    router.get('/scanning/uploads/:sessionId', (req, res) => {
      const session = deps.scanning.getUploadSession(req.params.sessionId);
      res.json({
        sessionId: session.id,
        receivedOffset: session.receivedOffset,
        expectedSizeBytes: session.expectedSizeBytes,
        completed: session.completed
      });
    });

    router.patch(
      '/scanning/uploads/:sessionId',
      express.raw({ type: 'application/octet-stream', limit: '20mb' }),
      async (req, res) => {
        const offsetHeader = req.header('x-offset') ?? req.header('upload-offset') ?? '0';
        const offset = Number.parseInt(offsetHeader, 10);
        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body ?? ''));
        const updated = await deps.scanning.appendUploadChunk(
          req.params.sessionId,
          offset,
          buf
        );
        res.setHeader('Upload-Offset', String(updated.receivedOffset));
        res.json({
          sessionId: updated.id,
          receivedOffset: updated.receivedOffset,
          completed: updated.completed
        });
      }
    );

    router.post('/scanning/batches/:batchId/commit', async (req, res) => {
      const hubId = req.header('x-principal-id') ?? req.header('x-hub-id') ?? 'HUB_01';
      const batch = await deps.scanning.commitBatch(
        hubId,
        req.params.batchId,
        req.ctx?.correlationId ?? 'scn-commit'
      );
      res.json(batch);
    });

    router.get('/internal/invariants', (_req, res) => {
      res.json({ service: deps.serviceName, ...deps.scanning.checkInvariants() });
    });
  });

  return app;
}
