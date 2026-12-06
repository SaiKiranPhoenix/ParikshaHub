import { z } from 'zod';
import { assertOwnership, type AuthPrincipal } from '@parikshahub/authz';
import {
  CreateApplicationDto,
  DocumentCommitDto,
  DocumentPresignDto,
  DuplicateResolveDto,
  ReviewDecisionDto,
  RoleSchema,
  UpdateApplicationPreferencesDto,
  type Role
} from '@parikshahub/contracts';
import { HttpProblemError, createHttpApp, validateBody } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import type { OutboxRelayMetrics } from '@parikshahub/outbox';
import type { QueueWorkerMetrics } from '@parikshahub/queue';
import type { RegistrationService } from './service.js';

const PhotoPresignDto = z.object({
  contentType: z.enum(['image/jpeg', 'image/png']),
  sha256: z.string().length(64),
  sizeBytes: z.number().int().positive()
});

const PhotoCommitDto = z.object({
  objectKey: z.string().min(1),
  sha256: z.string().length(64),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  sizeBytes: z.number().int().positive()
});

function principalFromHeaders(req: { header: (name: string) => string | undefined }): AuthPrincipal {
  const id = req.header('x-principal-id');
  const roleParsed = RoleSchema.safeParse(req.header('x-principal-role'));
  if (!id || !roleParsed.success) {
    throw new HttpProblemError({
      status: 401,
      title: 'Unauthorized',
      detail: 'Missing principal context'
    });
  }
  return {
    sub: id,
    role: roleParsed.data,
    scopes: [],
    iss: '',
    aud: '',
    iat: 0,
    exp: 0
  };
}

function assertStaffRole(principal: AuthPrincipal, allowed: readonly Role[]): void {
  if (!allowed.includes(principal.role)) {
    throw new HttpProblemError({
      status: 403,
      title: 'Forbidden',
      detail: 'Insufficient staff role for registration review'
    });
  }
}

export function buildApp(deps: {
  serviceName: string;
  registration: RegistrationService;
  logger: Logger;
  isReady: () => Promise<boolean>;
  getOutboxMetrics?: () => OutboxRelayMetrics;
  getWorkerMetrics?: () => QueueWorkerMetrics;
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.registration.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    // Candidate APIs (/api/candidate/applications/*)
    router.get('/applications/me', async (req, res) => {
      const principal = principalFromHeaders(req);
      const applications = await deps.registration.listByApplicantAsync(principal.sub);
      res.json({ applications });
    });

    router.post('/applications', validateBody(CreateApplicationDto), async (req, res) => {
      const principal = principalFromHeaders(req);
      const body = req.body as z.infer<typeof CreateApplicationDto>;
      const record = await deps.registration.createOrGetDraft(principal.sub, body);
      res.status(201).json(record);
    });

    router.get('/applications/:id', async (req, res) => {
      const principal = principalFromHeaders(req);
      const record = await deps.registration.getByIdAsync(req.params.id);
      assertOwnership(principal, record.applicantId, ['admin', 'controller', 'reviewer', 'helpdesk', 'sysops']);
      res.json(record);
    });

    router.patch(
      '/applications/:id/preferences',
      validateBody(UpdateApplicationPreferencesDto),
      async (req, res) => {
        const principal = principalFromHeaders(req);
        const id = String(req.params.id);
        const existing = await deps.registration.getByIdAsync(id);
        assertOwnership(principal, existing.applicantId);
        const body = req.body as z.infer<typeof UpdateApplicationPreferencesDto>;
        const updated = await deps.registration.updatePreferences(
          id,
          body,
          req.ctx?.correlationId ?? 'reg-pref-update'
        );
        res.json(updated);
      }
    );

    router.post('/applications/:id/submit', async (req, res) => {
      const principal = principalFromHeaders(req);
      const id = req.params.id;
      const existing = await deps.registration.getByIdAsync(id);
      assertOwnership(principal, existing.applicantId);
      const updated = await deps.registration.submitApplication(
        id,
        req.ctx?.correlationId ?? 'reg-submit'
      );
      res.json(updated);
    });

    router.post('/applications/:id/photo/presign', validateBody(PhotoPresignDto), async (req, res) => {
      const principal = principalFromHeaders(req);
      const id = String(req.params.id);
      const existing = await deps.registration.getByIdAsync(id);
      assertOwnership(principal, existing.applicantId);
      const body = req.body as z.infer<typeof PhotoPresignDto>;
      const result = await deps.registration.createPhotoPresign(id, body);
      res.json(result);
    });

    router.post('/applications/:id/photo/commit', validateBody(PhotoCommitDto), async (req, res) => {
      const principal = principalFromHeaders(req);
      const id = String(req.params.id);
      const existing = await deps.registration.getByIdAsync(id);
      assertOwnership(principal, existing.applicantId);
      const body = req.body as z.infer<typeof PhotoCommitDto>;
      const updated = await deps.registration.commitPhoto(
        id,
        body,
        req.ctx?.correlationId ?? 'photo-commit'
      );
      res.json(updated);
    });

    router.post(
      '/applications/:id/documents/presign',
      validateBody(DocumentPresignDto),
      async (req, res) => {
        const principal = principalFromHeaders(req);
        const id = String(req.params.id);
        const existing = await deps.registration.getByIdAsync(id);
        assertOwnership(principal, existing.applicantId);
        const body = req.body as z.infer<typeof DocumentPresignDto>;
        const result = await deps.registration.createDocumentPresign(id, body);
        res.json(result);
      }
    );

    router.post(
      '/applications/:id/documents/commit',
      validateBody(DocumentCommitDto),
      async (req, res) => {
        const principal = principalFromHeaders(req);
        const id = String(req.params.id);
        const existing = await deps.registration.getByIdAsync(id);
        assertOwnership(principal, existing.applicantId);
        const body = req.body as z.infer<typeof DocumentCommitDto>;
        const doc = await deps.registration.commitDocument(id, body);
        res.status(201).json(doc);
      }
    );

    router.get('/applications/:id/documents', async (req, res) => {
      const principal = principalFromHeaders(req);
      const id = req.params.id;
      const existing = await deps.registration.getByIdAsync(id);
      assertOwnership(principal, existing.applicantId, ['admin', 'controller', 'reviewer']);
      const documents = await deps.registration.listDocumentsAsync(id);
      res.json({ documents });
    });

    // Staff APIs (/api/staff/registration/* -> stripped prefix)
    router.post('/waivers/:id/decide', validateBody(ReviewDecisionDto), async (req, res) => {
      const principal = principalFromHeaders(req);
      assertStaffRole(principal, ['controller', 'reviewer', 'admin']);
      const body = req.body as z.infer<typeof ReviewDecisionDto>;
      const updated = await deps.registration.decideWaiver(
        String(req.params.id),
        body,
        principal.sub,
        req.ctx?.correlationId ?? 'waiver-decide'
      );
      res.json(updated);
    });

    router.post('/accessibility/:id/decide', validateBody(ReviewDecisionDto), async (req, res) => {
      const principal = principalFromHeaders(req);
      assertStaffRole(principal, ['controller', 'admin']);
      const body = req.body as z.infer<typeof ReviewDecisionDto>;
      const updated = await deps.registration.decideAccessibility(
        String(req.params.id),
        body,
        principal.sub,
        req.ctx?.correlationId ?? 'accessibility-decide'
      );
      res.json(updated);
    });

    router.get('/duplicates', async (req, res) => {
      const principal = principalFromHeaders(req);
      assertStaffRole(principal, ['controller', 'reviewer', 'admin']);
      const reviews = await deps.registration.listDuplicateReviewsAsync();
      res.json({ reviews });
    });

    router.post('/duplicates/:id/resolve', validateBody(DuplicateResolveDto), async (req, res) => {
      const principal = principalFromHeaders(req);
      assertStaffRole(principal, ['controller', 'reviewer', 'admin']);
      const body = req.body as z.infer<typeof DuplicateResolveDto>;
      const updated = await deps.registration.resolveDuplicateReview(
        String(req.params.id),
        body,
        principal.sub
      );
      res.json(updated);
    });

    router.post('/cycles/:examCycleId/lock', async (req, res) => {
      const principal = principalFromHeaders(req);
      assertStaffRole(principal, ['controller', 'admin']);
      const lockedCount = await deps.registration.lockAllocationForExamCycle(
        req.params.examCycleId
      );
      res.json({ examCycleId: req.params.examCycleId, lockedCount });
    });

    router.get('/internal/invariants', async (_req, res) => {
      const inv = await deps.registration.checkInvariants();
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
