import type { Request, Response } from 'express';
import { verifyEd25519Jwt } from '@parikshahub/authz';
import type { Clock } from '@parikshahub/clock';
import { constantTimeEqual, hmacSha256Hex, type Jwks } from '@parikshahub/crypto';
import { HttpProblemError, createHttpApp } from '@parikshahub/http';
import type { Logger } from '@parikshahub/telemetry';
import { matchRoutePolicy, type UpstreamKey } from './policies.js';

export interface GatewayDeps {
  serviceName: string;
  clock: Clock;
  logger: Logger;
  upstreams: Record<UpstreamKey, string>;
  jwtIssuer: string;
  jwtAudience: string;
  hubTokenSalt: string;
  fetchImpl?: typeof fetch;
  hubTokens?: Map<string, string>;
  deptKeys?: Map<string, string>;
}

class JwksCache {
  private cached: Jwks | null = null;
  private fetchedAtMs = 0;

  constructor(
    private readonly identityUrl: string,
    private readonly clock: Clock,
    private readonly fetchImpl: typeof fetch
  ) {}

  async getJwks(forceRefresh = false): Promise<Jwks> {
    const nowMs = this.clock.nowMs();
    if (!forceRefresh && this.cached && nowMs - this.fetchedAtMs < 60_000) {
      return this.cached;
    }
    const res = await this.fetchImpl(`${this.identityUrl}/.well-known/jwks.json`, {
      signal: AbortSignal.timeout(3_000)
    });
    if (!res.ok) {
      if (this.cached) return this.cached;
      throw new HttpProblemError({ status: 503, title: 'Auth Unavailable' });
    }
    const jwks = (await res.json()) as Jwks;
    this.cached = jwks;
    this.fetchedAtMs = nowMs;
    return jwks;
  }
}

export function buildApp(deps: GatewayDeps) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const jwksCache = new JwksCache(deps.upstreams.identity, deps.clock, fetchImpl);
  const hubTokens = deps.hubTokens ?? buildDefaultHubTokens(deps.hubTokenSalt);
  const deptKeys = deps.deptKeys ?? buildDefaultDeptKeys();

  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.clock,
    logger: deps.logger,
    readinessCheck: () => Promise.resolve(true)
  });

  registerRoutes((router) => {
    // Public QR verify shortcut /v/:token -> query_svc
    router.get('/v/:token', async (req, res) => {
      await proxyRequest(req, res, {
        targetBaseUrl: deps.upstreams.query,
        targetPath: `/verify/${encodeURIComponent(req.params.token)}`,
        timeoutMs: 3_000,
        fetchImpl
      });
    });

    router.use(async (req, res) => {
      const policy = matchRoutePolicy(req.path);
      if (!policy) {
        throw new HttpProblemError({
          status: 403,
          title: 'Forbidden',
          detail: 'Route is not permitted by gateway policy (deny-by-default)'
        });
      }

      const forwardHeaders: Record<string, string> = {};

      if (policy.authMode === 'JWT') {
        const auth = req.header('authorization');
        if (!auth?.startsWith('Bearer ')) {
          throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Missing Bearer token' });
        }
        const token = auth.slice('Bearer '.length).trim();
        let principal;
        try {
          const jwks = await jwksCache.getJwks(false);
          principal = verifyEd25519Jwt(token, {
            jwks,
            iss: deps.jwtIssuer,
            aud: deps.jwtAudience,
            clock: deps.clock
          });
        } catch {
          // Retry once with refreshed JWKS in case of key rotation
          const jwks = await jwksCache.getJwks(true);
          principal = verifyEd25519Jwt(token, {
            jwks,
            iss: deps.jwtIssuer,
            aud: deps.jwtAudience,
            clock: deps.clock
          });
        }

        if (policy.roles && !policy.roles.includes(principal.role)) {
          throw new HttpProblemError({ status: 403, title: 'Forbidden', detail: 'Insufficient role' });
        }
        forwardHeaders['x-principal-id'] = principal.sub;
        forwardHeaders['x-principal-role'] = principal.role;
      } else if (policy.authMode === 'HUB_TOKEN') {
        const hubId = req.header('x-hub-id');
        const hubToken = req.header('x-hub-token');
        if (hubId && hubToken) {
          const expected = hubTokens.get(hubId);
          if (!expected || !constantTimeEqual(hubToken, expected)) {
            throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Invalid hub credentials' });
          }
          forwardHeaders['x-principal-id'] = hubId;
          forwardHeaders['x-principal-role'] = 'hub';
        } else {
          // Also allow JWT with hub/scanning_ops role
          const auth = req.header('authorization');
          if (!auth?.startsWith('Bearer ')) {
            throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Hub credentials required' });
          }
          const jwks = await jwksCache.getJwks(false);
          const principal = verifyEd25519Jwt(auth.slice('Bearer '.length).trim(), {
            jwks,
            iss: deps.jwtIssuer,
            aud: deps.jwtAudience,
            clock: deps.clock
          });
          if (policy.roles && !policy.roles.includes(principal.role)) {
            throw new HttpProblemError({ status: 403, title: 'Forbidden' });
          }
          forwardHeaders['x-principal-id'] = principal.sub;
          forwardHeaders['x-principal-role'] = principal.role;
        }
      } else if (policy.authMode === 'DEPT_KEY') {
        const deptId = req.header('x-dept-id');
        const apiKey = req.header('x-dept-api-key');
        if (deptId && apiKey) {
          const expected = deptKeys.get(deptId);
          if (!expected || !constantTimeEqual(apiKey, expected)) {
            throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Invalid department API key' });
          }
          forwardHeaders['x-principal-id'] = deptId;
          forwardHeaders['x-principal-role'] = 'department';
        } else {
          const auth = req.header('authorization');
          if (!auth?.startsWith('Bearer ')) {
            throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Department auth required' });
          }
          const jwks = await jwksCache.getJwks(false);
          const principal = verifyEd25519Jwt(auth.slice('Bearer '.length).trim(), {
            jwks,
            iss: deps.jwtIssuer,
            aud: deps.jwtAudience,
            clock: deps.clock
          });
          if (policy.roles && !policy.roles.includes(principal.role)) {
            throw new HttpProblemError({ status: 403, title: 'Forbidden' });
          }
          forwardHeaders['x-principal-id'] = principal.sub;
          forwardHeaders['x-principal-role'] = principal.role;
        }
      }

      const stripped = req.path.slice(policy.stripPrefix.length) || '/';
      const queryStr = req.originalUrl.includes('?')
        ? req.originalUrl.slice(req.originalUrl.indexOf('?'))
        : '';

      await proxyRequest(req, res, {
        targetBaseUrl: deps.upstreams[policy.upstream],
        targetPath: `${stripped}${queryStr}`,
        timeoutMs: policy.timeoutMs ?? 5_000,
        extraHeaders: forwardHeaders,
        fetchImpl
      });
    });
  });

  return app;
}

async function proxyRequest(
  req: Request,
  res: Response,
  opts: {
    targetBaseUrl: string;
    targetPath: string;
    timeoutMs: number;
    extraHeaders?: Record<string, string>;
    fetchImpl: typeof fetch;
  }
): Promise<void> {
  const url = `${opts.targetBaseUrl.replace(/\/$/, '')}${opts.targetPath}`;
  const headers: Record<string, string> = {
    ...(req.ctx?.correlationId ? { 'x-request-id': req.ctx.correlationId } : {}),
    ...(req.ctx?.traceparent ? { traceparent: req.ctx.traceparent } : {}),
    ...(req.header('idempotency-key')
      ? { 'idempotency-key': req.header('idempotency-key') as string }
      : {}),
    ...(req.header('content-type') ? { 'content-type': req.header('content-type') as string } : {}),
    ...opts.extraHeaders
  };

  const hasBody = !['GET', 'HEAD'].includes(req.method.toUpperCase());
  const body = hasBody && req.body !== undefined ? JSON.stringify(req.body) : undefined;
  const maxAttempts = req.method.toUpperCase() === 'GET' ? 2 : 1;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const upstreamRes = await opts.fetchImpl(url, {
        method: req.method,
        headers,
        body,
        signal: AbortSignal.timeout(opts.timeoutMs)
      });

      // Retry idempotent GET once on 502/503
      if (attempt < maxAttempts && (upstreamRes.status === 502 || upstreamRes.status === 503)) {
        continue;
      }

      res.status(upstreamRes.status);
      const ct = upstreamRes.headers.get('content-type');
      if (ct) res.setHeader('content-type', ct);
      const replay = upstreamRes.headers.get('x-idempotent-replay');
      if (replay) res.setHeader('x-idempotent-replay', replay);

      const text = await upstreamRes.text();
      res.send(text);
      return;
    } catch (err) {
      lastErr = err;
    }
  }

  throw new HttpProblemError({
    status: 503,
    title: 'Upstream Unavailable',
    detail: lastErr instanceof Error ? lastErr.message : 'Upstream request failed'
  });
}

function buildDefaultHubTokens(salt: string): Map<string, string> {
  const m = new Map<string, string>();
  for (let i = 1; i <= 30; i++) {
    const hubId = `HUB_${String(i).padStart(2, '0')}`;
    m.set(hubId, hmacSha256Hex(salt, hubId).slice(0, 32));
  }
  return m;
}

function buildDefaultDeptKeys(): Map<string, string> {
  const m = new Map<string, string>();
  for (let i = 1; i <= 40; i++) {
    const deptId = `DEPT_${String(i).padStart(2, '0')}`;
    m.set(deptId, `dev-dept-key-${String(i).padStart(2, '0')}`);
  }
  return m;
}
