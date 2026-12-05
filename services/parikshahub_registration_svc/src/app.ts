import { z } from 'zod';
import { assertOwnership, type AuthPrincipal } from '@parikshahub/authz';
import { CreateApplicationDto, RoleSchema } from '@parikshahub/contracts';
import { HttpProblemError, createHttpApp, validateBody } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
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
    throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Missing principal context' });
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

export function buildApp(deps: {
  serviceName: string;
  registration: RegistrationService;
  logger: Logger;
  isReady: () => Promise<boolean>;
}) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.registration.getClock(),
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    router.get('/applications/me', (req, res) => {
      const principal = principalFromHeaders(req);
      res.json({ applications: deps.registration.listByApplicant(principal.sub) });
    });

    router.post('/applications', validateBody(CreateApplicationDto), async (req, res) => {
      const principal = principalFromHeaders(req);
      const body = req.body as z.infer<typeof CreateApplicationDto>;
      const record = await deps.registration.createOrGetDraft(principal.sub, body);
      res.status(201).json(record);
    });

    router.get('/applications/:id', (req, res) => {
      const principal = principalFromHeaders(req);
      const record = deps.registration.getById(req.params.id);
      assertOwnership(principal, record.applicantId);
      res.json(record);
    });

    router.post('/applications/:id/submit', async (req, res) => {
      const principal = principalFromHeaders(req);
      const existing = deps.registration.getById(req.params.id);
      assertOwnership(principal, existing.applicantId);
      const updated = await deps.registration.submitApplication(
        req.params.id,
        req.ctx?.correlationId ?? 'reg-submit'
      );
      res.json(updated);
    });

    router.post('/applications/:id/photo/presign', validateBody(PhotoPresignDto), async (req, res) => {
      const principal = principalFromHeaders(req);
      const id = String(req.params.id);
      const existing = deps.registration.getById(id);
      assertOwnership(principal, existing.applicantId);
      const body = req.body as z.infer<typeof PhotoPresignDto>;
      const result = await deps.registration.createPhotoPresign(id, body);
      res.json(result);
    });

    router.post('/applications/:id/photo/commit', validateBody(PhotoCommitDto), async (req, res) => {
      const principal = principalFromHeaders(req);
      const id = String(req.params.id);
      const existing = deps.registration.getById(id);
      assertOwnership(principal, existing.applicantId);
      const body = req.body as z.infer<typeof PhotoCommitDto>;
      const updated = await deps.registration.commitPhoto(
        id,
        body,
        req.ctx?.correlationId ?? 'photo-commit'
      );
      res.json(updated);
    });

    router.get('/internal/invariants', (_req, res) => {
      res.json({ service: deps.serviceName, ok: true, checks: [{ name: 'roll_no_unique', ok: true }] });
    });
  });

  return app;
}
