import { z } from 'zod';
import {
  ClockAdvanceDto,
  ClockSetDto,
  ExamConfigWindowDto,
  SeedTriggerDto
} from '@parikshahub/contracts';
import { createHttpApp, validateBody } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import type { ControlService } from './service.js';

const PublishConfigDto = z.object({
  examCycleId: z.string().uuid().optional(),
  name: z.string().min(2),
  feePaise: z.number().int().nonnegative(),
  objectionFeePaise: z.number().int().nonnegative(),
  windows: ExamConfigWindowDto
});

const FeatureFlagsDto = z.object({
  maintenanceMode: z.boolean().optional(),
  readOnlyMode: z.boolean().optional(),
  reason: z.string().max(300).optional()
});

export function buildApp(deps: {
  serviceName: string;
  control: ControlService;
  logger: Logger;
  isReady: () => Promise<boolean>;
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.control.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    router.get('/clock', (_req, res) => {
      res.json(deps.control.getClockSnapshot());
    });

    router.post('/clock/set', validateBody(ClockSetDto), async (req, res) => {
      const body = req.body as z.infer<typeof ClockSetDto>;
      const snap = await deps.control.setClock(body, req.ctx?.correlationId ?? 'clock-set');
      res.json(snap);
    });

    router.post('/clock/advance', validateBody(ClockAdvanceDto), async (req, res) => {
      const body = req.body as z.infer<typeof ClockAdvanceDto>;
      const snap = await deps.control.advanceClock(body, req.ctx?.correlationId ?? 'clock-adv');
      res.json(snap);
    });

    router.post('/clock/freeze', async (req, res) => {
      const snap = await deps.control.freezeClock(req.ctx?.correlationId ?? 'clock-freeze');
      res.json(snap);
    });

    router.post('/clock/resume', async (req, res) => {
      const snap = await deps.control.resumeClock(req.ctx?.correlationId ?? 'clock-resume');
      res.json(snap);
    });

    router.get('/flags', (_req, res) => {
      res.json(deps.control.getFeatureFlags());
    });

    router.post('/flags', validateBody(FeatureFlagsDto), async (req, res) => {
      const body = req.body as z.infer<typeof FeatureFlagsDto>;
      const updated = await deps.control.setFeatureFlags(body);
      res.json(updated);
    });

    router.get('/exam-configs/current', (_req, res) => {
      res.json(deps.control.getCurrentExamConfig());
    });

    router.post('/exam-configs', validateBody(PublishConfigDto), async (req, res) => {
      const body = req.body as z.infer<typeof PublishConfigDto>;
      const created = await deps.control.publishExamConfig(
        body,
        req.ctx?.correlationId ?? 'exam-config'
      );
      res.status(201).json(created);
    });

    router.get('/catalogue/districts', (_req, res) => {
      res.json({ districts: deps.control.getCatalogue().districts });
    });

    router.get('/catalogue/centres', (_req, res) => {
      res.json({ centres: deps.control.getCatalogue().centres });
    });

    router.get('/catalogue/departments', (_req, res) => {
      res.json({ departments: deps.control.getCatalogue().departments });
    });

    router.get('/catalogue/posts', (_req, res) => {
      res.json({
        total: deps.control.getCatalogue().posts.length,
        posts: deps.control.getCatalogue().posts
      });
    });

    router.post('/seed', validateBody(SeedTriggerDto), async (req, res) => {
      const body = req.body as z.infer<typeof SeedTriggerDto>;
      const summary = await deps.control.runDeterministicSeed(body);
      res.status(201).json(summary);
    });

    router.get('/internal/invariants', (_req, res) => {
      const cat = deps.control.getCatalogue();
      res.json({
        service: deps.serviceName,
        ok: cat.districts.length === 30 && cat.centres.length === 450 && cat.posts.length === 3200,
        checks: [
          { name: 'catalogue_districts_30', ok: cat.districts.length === 30 },
          { name: 'catalogue_centres_450', ok: cat.centres.length === 450 },
          { name: 'catalogue_posts_3200', ok: cat.posts.length === 3200 }
        ]
      });
    });
  });

  return app;
}
