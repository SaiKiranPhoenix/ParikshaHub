import fs from 'node:fs';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import { verifyEd25519Jwt } from '@parikshahub/authz';
import {
  Bulkhead,
  BulkheadFullError,
  CircuitBreaker,
  CircuitOpenError
} from '@parikshahub/circuit';
import type { Clock } from '@parikshahub/clock';
import { constantTimeEqual, hmacSha256Hex, type Jwks } from '@parikshahub/crypto';
import { HttpProblemError, createHttpApp } from '@parikshahub/http';
import {
  InMemoryTokenBucketLimiter,
  RedisTokenBucketLimiter,
  type RateLimiter,
  type RedisEvalClient
} from '@parikshahub/ratelimit';
import type { Logger } from '@parikshahub/telemetry';
import { buildGatewayOpenApiSpec, renderDocsHtml } from './openapi.js';
import {
  matchRoutePolicy,
  requiresIdempotencyKey,
  type RateLimitClass,
  type UpstreamKey
} from './policies.js';

export interface GatewayFlags {
  maintenanceMode: boolean;
  readOnlyMode: boolean;
  reason?: string;
}

export interface RateLimitRuleConfig {
  capacity: number;
  refillPerSec: number;
}

export interface GatewayRedisClient extends RedisEvalClient {
  get?(key: string): Promise<string | null>;
}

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
  redisState?: GatewayRedisClient;
  rateLimitConfig?: Partial<Record<RateLimitClass, RateLimitRuleConfig>>;
  circuitBreakerOptions?: {
    failureThreshold?: number;
    cooldownMs?: number;
    maxConcurrentPerUpstream?: number;
  };
  getFlags?: () => Promise<GatewayFlags>;
  slowRequestMs?: number;
  accessLogSampleRate?: number;
}

class UpstreamHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'UpstreamHttpError';
  }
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

class FlagsCache {
  private cached: GatewayFlags = { maintenanceMode: false, readOnlyMode: false };
  private fetchedAtMs = -Infinity;

  constructor(
    private readonly controlUrl: string,
    private readonly clock: Clock,
    private readonly fetchImpl: typeof fetch,
    private readonly overrideFn?: () => Promise<GatewayFlags>
  ) {}

  async getFlags(): Promise<GatewayFlags> {
    const nowMs = this.clock.nowMs();
    if (nowMs - this.fetchedAtMs < 1_000) {
      return this.cached;
    }
    try {
      if (this.overrideFn) {
        this.cached = await this.overrideFn();
      } else {
        const res = await this.fetchImpl(`${this.controlUrl.replace(/\/$/, '')}/flags`, {
          signal: AbortSignal.timeout(1_000)
        });
        if (res.ok) {
          this.cached = (await res.json()) as GatewayFlags;
        }
      }
      this.fetchedAtMs = nowMs;
    } catch {
      // Preserve last known flags if control_svc is momentarily unreachable
      this.fetchedAtMs = nowMs;
    }
    return this.cached;
  }
}

const DEFAULT_RATE_LIMITS: Record<RateLimitClass, RateLimitRuleConfig> = {
  OTP: { capacity: 5, refillPerSec: 0.1 },
  LOOKUP: { capacity: 25, refillPerSec: 5 },
  PUBLIC: { capacity: 60, refillPerSec: 15 },
  AUTH_USER: { capacity: 120, refillPerSec: 30 },
  HUB: { capacity: 300, refillPerSec: 100 },
  DEPT: { capacity: 120, refillPerSec: 30 }
};

export function buildApp(deps: GatewayDeps) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const jwksCache = new JwksCache(deps.upstreams.identity, deps.clock, fetchImpl);
  const flagsCache = new FlagsCache(deps.upstreams.control, deps.clock, fetchImpl, deps.getFlags);
  const hubTokens = deps.hubTokens ?? buildDefaultHubTokens(deps.hubTokenSalt);
  const deptKeys = deps.deptKeys ?? buildDefaultDeptKeys();

  const limiters = createRateLimiters(deps);
  const upstreamGuards = createUpstreamGuards(deps);
  const openApiSpec = buildGatewayOpenApiSpec();
  const docsHtml = renderDocsHtml();
  const yamlText = loadYamlSpecFallback(openApiSpec);
  const slowRequestMs = deps.slowRequestMs ?? 1_000;
  const sampleRate = deps.accessLogSampleRate ?? 0.1;
  let sampleCounter = 0;

  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.clock,
    logger: deps.logger,
    readinessCheck: () => Promise.resolve(true)
  });

  registerRoutes((router) => {
    router.use(express.raw({ type: 'application/octet-stream', limit: '20mb' }));

    // GW-16: Sampled PII-free access logging + slow-request detection (mounted on apiRouter before routes)
    router.use((req, res, next) => {
      res.on('finish', () => {
        const startMs = req.ctx?.startMs ?? deps.clock.nowMs();
        const durationMs = Math.max(0, deps.clock.nowMs() - startMs);
        if (durationMs >= slowRequestMs) {
          deps.logger.warn(
            {
              method: req.method,
              path: req.path,
              status: res.statusCode,
              durationMs,
              correlationId: req.ctx?.correlationId
            },
            'slow gateway request'
          );
          return;
        }
        if (sampleRate > 0) {
          sampleCounter += 1;
          const interval = Math.max(1, Math.round(1 / sampleRate));
          if (sampleCounter % interval === 0) {
            deps.logger.info(
              {
                method: req.method,
                path: req.path,
                status: res.statusCode,
                durationMs,
                correlationId: req.ctx?.correlationId
              },
              'gateway access sample'
            );
          }
        }
      });
      next();
    });

    // GW-12: Aggregated OpenAPI docs
    router.get('/docs', (_req, res) => {
      res.type('text/html; charset=utf-8').send(docsHtml);
    });
    router.get('/docs/openapi.json', (_req, res) => {
      res.json(openApiSpec);
    });
    router.get('/docs/openapi.yaml', (_req, res) => {
      res.type('application/yaml; charset=utf-8').send(yamlText);
    });

    // GW-11: Minimal hot-path routes for QR verification and public result lookups (strictly -> query_svc)
    router.get('/v/:token', async (req, res) => {
      await enforceMaintenance(flagsCache, req, res);
      await enforceRateLimit(limiters.LOOKUP, `rl:lookup:${clientIp(req)}`, res);
      await proxyWithGuard(req, res, {
        upstream: 'query',
        guard: upstreamGuards.query,
        targetBaseUrl: deps.upstreams.query,
        targetPath: `/verify/${encodeURIComponent(req.params.token)}`,
        timeoutMs: 3_000,
        fetchImpl
      });
    });

    router.get('/api/public/verify/:token', async (req, res) => {
      await enforceMaintenance(flagsCache, req, res);
      await enforceRateLimit(limiters.LOOKUP, `rl:lookup:${clientIp(req)}`, res);
      await proxyWithGuard(req, res, {
        upstream: 'query',
        guard: upstreamGuards.query,
        targetBaseUrl: deps.upstreams.query,
        targetPath: `/verify/${encodeURIComponent(req.params.token)}`,
        timeoutMs: 3_000,
        fetchImpl
      });
    });

    router.post('/api/public/results/lookup', async (req, res) => {
      await enforceMaintenance(flagsCache, req, res);
      await enforceRateLimit(limiters.LOOKUP, `rl:lookup:${clientIp(req)}`, res);
      await proxyWithGuard(req, res, {
        upstream: 'query',
        guard: upstreamGuards.query,
        targetBaseUrl: deps.upstreams.query,
        targetPath: '/results/lookup',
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

      // GW-13: Honour maintenance & read-only flags from control_svc
      await enforceFlagsForPolicy(flagsCache, req, res);

      // GW-10: Require Idempotency-Key on mutating public/candidate POSTs
      if (requiresIdempotencyKey(req.path, req.method) && !req.header('idempotency-key')?.trim()) {
        throw new HttpProblemError({
          status: 400,
          title: 'Missing Idempotency-Key',
          detail: 'Idempotency-Key header is required for this mutating endpoint'
        });
      }

      const forwardHeaders: Record<string, string> = {};
      let rateKey = `rl:${policy.rateLimitClass.toLowerCase()}:${clientIp(req)}`;

      if (policy.authMode === 'JWT') {
        const principal = await authenticateJwt(req, jwksCache, deps);
        if (policy.roles && !policy.roles.includes(principal.role)) {
          throw new HttpProblemError({ status: 403, title: 'Forbidden', detail: 'Insufficient role' });
        }
        forwardHeaders['x-principal-id'] = principal.sub;
        forwardHeaders['x-principal-role'] = principal.role;
        rateKey = `rl:user:${principal.sub}`;
      } else if (policy.authMode === 'HUB_TOKEN') {
        const hubId = req.header('x-hub-id');
        const hubToken = req.header('x-hub-token');
        if (hubId && hubToken) {
          const expected = hubTokens.get(hubId);
          if (!expected || !constantTimeEqual(hubToken, expected)) {
            throw new HttpProblemError({
              status: 401,
              title: 'Unauthorized',
              detail: 'Invalid hub credentials'
            });
          }
          forwardHeaders['x-principal-id'] = hubId;
          forwardHeaders['x-principal-role'] = 'hub';
          rateKey = `rl:hub:${hubId}`;
        } else {
          const principal = await authenticateJwt(req, jwksCache, deps);
          if (policy.roles && !policy.roles.includes(principal.role)) {
            throw new HttpProblemError({ status: 403, title: 'Forbidden' });
          }
          forwardHeaders['x-principal-id'] = principal.sub;
          forwardHeaders['x-principal-role'] = principal.role;
          rateKey = `rl:hub:${principal.sub}`;
        }
      } else if (policy.authMode === 'DEPT_KEY') {
        const deptId = req.header('x-dept-id');
        const apiKey = req.header('x-dept-api-key');
        if (deptId && apiKey) {
          const expected = deptKeys.get(deptId);
          if (!expected || !constantTimeEqual(apiKey, expected)) {
            throw new HttpProblemError({
              status: 401,
              title: 'Unauthorized',
              detail: 'Invalid department API key'
            });
          }
          forwardHeaders['x-principal-id'] = deptId;
          forwardHeaders['x-principal-role'] = 'department';
          rateKey = `rl:dept:${deptId}`;
        } else {
          const principal = await authenticateJwt(req, jwksCache, deps);
          if (policy.roles && !policy.roles.includes(principal.role)) {
            throw new HttpProblemError({ status: 403, title: 'Forbidden' });
          }
          forwardHeaders['x-principal-id'] = principal.sub;
          forwardHeaders['x-principal-role'] = principal.role;
          rateKey = `rl:dept:${principal.sub}`;
        }
      }

      // GW-08 & GW-16: Token-bucket rate limit enforcement
      await enforceRateLimit(limiters[policy.rateLimitClass], rateKey, res);

      const stripped = req.path.slice(policy.stripPrefix.length) || '/';
      const queryStr = req.originalUrl.includes('?')
        ? req.originalUrl.slice(req.originalUrl.indexOf('?'))
        : '';

      await proxyWithGuard(req, res, {
        upstream: policy.upstream,
        guard: upstreamGuards[policy.upstream],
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

async function authenticateJwt(req: Request, jwksCache: JwksCache, deps: GatewayDeps) {
  const auth = req.header('authorization');
  if (!auth?.startsWith('Bearer ')) {
    throw new HttpProblemError({
      status: 401,
      title: 'Unauthorized',
      detail: 'Missing Bearer token'
    });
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
    const jwks = await jwksCache.getJwks(true);
    principal = verifyEd25519Jwt(token, {
      jwks,
      iss: deps.jwtIssuer,
      aud: deps.jwtAudience,
      clock: deps.clock
    });
  }

  // ID-10: Check Redis session revocation cutoff set by POST /auth/logout-all
  if (deps.redisState?.get) {
    const revokedAfterRaw = await deps.redisState.get(`id:revoked_after:${principal.sub}`);
    if (revokedAfterRaw !== null) {
      const revokedAfterSec = Number.parseInt(revokedAfterRaw, 10);
      if (Number.isFinite(revokedAfterSec) && principal.iat <= revokedAfterSec) {
        throw new HttpProblemError({
          status: 401,
          title: 'Session Revoked',
          detail: 'Session has been logged out; please re-authenticate'
        });
      }
    }
  }

  return principal;
}

function clientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

async function enforceRateLimit(
  limiter: RateLimiter,
  key: string,
  res: Response
): Promise<void> {
  const decision = await limiter.consume(key, 1);
  res.setHeader('x-ratelimit-remaining', String(Math.max(0, decision.remaining)));
  if (!decision.allowed) {
    const retrySec = Math.max(1, decision.retryAfterSec);
    res.setHeader('Retry-After', String(retrySec));
    throw new HttpProblemError({
      status: 429,
      title: 'Too Many Requests',
      detail: `Rate limit exceeded; retry after ${String(retrySec)}s`
    });
  }
}

async function enforceMaintenance(
  flagsCache: FlagsCache,
  _req: Request,
  res: Response
): Promise<void> {
  const flags = await flagsCache.getFlags();
  if (flags.maintenanceMode) {
    res.setHeader('Retry-After', '60');
    throw new HttpProblemError({
      status: 503,
      title: 'Service Under Maintenance',
      detail: flags.reason ?? 'Platform is temporarily in maintenance mode; retry shortly'
    });
  }
}

async function enforceFlagsForPolicy(
  flagsCache: FlagsCache,
  req: Request,
  res: Response
): Promise<void> {
  const flags = await flagsCache.getFlags();
  const isControlOrLogin =
    req.path.startsWith('/api/staff/control') ||
    req.path.startsWith('/api/public/auth/staff/login') ||
    req.path.startsWith('/api/public/clock');

  if (flags.maintenanceMode && !isControlOrLogin) {
    res.setHeader('Retry-After', '60');
    throw new HttpProblemError({
      status: 503,
      title: 'Service Under Maintenance',
      detail: flags.reason ?? 'Platform is temporarily in maintenance mode; retry shortly'
    });
  }

  const isMutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase());
  const readOnlyExempt =
    isControlOrLogin ||
    req.path === '/api/public/results/lookup' ||
    req.path.startsWith('/api/public/auth/');

  if (flags.readOnlyMode && isMutating && !readOnlyExempt) {
    res.setHeader('Retry-After', '60');
    throw new HttpProblemError({
      status: 503,
      title: 'Read-Only Maintenance Mode',
      detail: flags.reason ?? 'Platform is in read-only mode; mutations are temporarily paused'
    });
  }
}

interface UpstreamGuard {
  breaker: CircuitBreaker;
  bulkhead: Bulkhead;
}

function createUpstreamGuards(deps: GatewayDeps): Record<UpstreamKey, UpstreamGuard> {
  const keys: UpstreamKey[] = [
    'identity',
    'control',
    'registration',
    'payments',
    'allocation',
    'admitcard',
    'scanning',
    'attendance',
    'answerkey',
    'scoring',
    'merit',
    'results',
    'notification',
    'department',
    'query',
    'audit'
  ];
  const guards = {} as Record<UpstreamKey, UpstreamGuard>;
  for (const key of keys) {
    guards[key] = {
      breaker: new CircuitBreaker({
        name: key,
        clock: deps.clock,
        failureThreshold: deps.circuitBreakerOptions?.failureThreshold ?? 5,
        cooldownMs: deps.circuitBreakerOptions?.cooldownMs ?? 30_000
      }),
      bulkhead: new Bulkhead(
        key,
        deps.circuitBreakerOptions?.maxConcurrentPerUpstream ?? 64
      )
    };
  }
  return guards;
}

function createRateLimiters(deps: GatewayDeps): Record<RateLimitClass, RateLimiter> {
  const classes: RateLimitClass[] = ['OTP', 'LOOKUP', 'PUBLIC', 'AUTH_USER', 'HUB', 'DEPT'];
  const result = {} as Record<RateLimitClass, RateLimiter>;
  for (const cls of classes) {
    const rule = deps.rateLimitConfig?.[cls] ?? DEFAULT_RATE_LIMITS[cls];
    const cfg = {
      clock: deps.clock,
      capacity: rule.capacity,
      refillPerSec: rule.refillPerSec
    };
    result[cls] = deps.redisState
      ? new RedisTokenBucketLimiter(deps.redisState, cfg)
      : new InMemoryTokenBucketLimiter(cfg);
  }
  return result;
}

async function proxyWithGuard(
  req: Request,
  res: Response,
  opts: {
    upstream: UpstreamKey;
    guard: UpstreamGuard;
    targetBaseUrl: string;
    targetPath: string;
    timeoutMs: number;
    extraHeaders?: Record<string, string>;
    fetchImpl: typeof fetch;
  }
): Promise<void> {
  try {
    await opts.guard.bulkhead.execute(() =>
      opts.guard.breaker.execute(() => proxyRequest(req, res, opts))
    );
  } catch (err) {
    if (err instanceof CircuitOpenError) {
      const retrySec = Math.max(1, Math.ceil(err.retryAfterMs / 1_000));
      res.setHeader('Retry-After', String(retrySec));
      throw new HttpProblemError({
        status: 503,
        title: 'Upstream Circuit Open',
        detail: `Upstream "${opts.upstream}" circuit is open; retry after ${String(retrySec)}s`
      });
    }
    if (err instanceof BulkheadFullError) {
      res.setHeader('Retry-After', '2');
      throw new HttpProblemError({
        status: 503,
        title: 'Upstream Saturated',
        detail: `Upstream "${opts.upstream}" concurrency bulkhead reached; retry shortly`
      });
    }
    if (err instanceof HttpProblemError) throw err;
    res.setHeader('Retry-After', '5');
    throw new HttpProblemError({
      status: 503,
      title: 'Upstream Unavailable',
      detail: err instanceof Error ? err.message : 'Upstream request failed; retry shortly'
    });
  }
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
    ...(req.header('x-gateway-signature')
      ? { 'x-gateway-signature': req.header('x-gateway-signature') as string }
      : {}),
    ...(req.header('x-exam-cycle-id')
      ? { 'x-exam-cycle-id': req.header('x-exam-cycle-id') as string }
      : {}),
    ...(req.header('x-offset') ? { 'x-offset': req.header('x-offset') as string } : {}),
    ...(req.header('upload-offset')
      ? { 'upload-offset': req.header('upload-offset') as string }
      : {}),
    ...(req.header('x-hub-id') ? { 'x-hub-id': req.header('x-hub-id') as string } : {}),
    ...(req.header('accept') ? { accept: req.header('accept') as string } : {}),
    ...(req.header('content-type') ? { 'content-type': req.header('content-type') as string } : {}),
    ...opts.extraHeaders
  };

  const hasBody = !['GET', 'HEAD'].includes(req.method.toUpperCase());
  const body =
    !hasBody || req.body === undefined
      ? undefined
      : Buffer.isBuffer(req.body)
        ? new Uint8Array(req.body)
        : JSON.stringify(req.body);
  const maxAttempts = req.method.toUpperCase() === 'GET' ? 2 : 1;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => {
        controller.abort(new Error('Upstream timeout'));
      }, opts.timeoutMs);
      res.on('close', () => {
        if (!res.writableEnded) {
          controller.abort();
        }
      });

      const upstreamRes = await opts.fetchImpl(url, {
        method: req.method,
        headers,
        body,
        signal: controller.signal
      });
      clearTimeout(timeoutHandle);

      // Retry idempotent GET once on 502/503
      if (attempt < maxAttempts && (upstreamRes.status === 502 || upstreamRes.status === 503)) {
        continue;
      }

      if (upstreamRes.status >= 500) {
        throw new UpstreamHttpError(
          upstreamRes.status,
          `Upstream returned ${String(upstreamRes.status)}`
        );
      }

      const ct = upstreamRes.headers.get('content-type');
      // GW-14: Server-Sent Events streaming passthrough without buffering
      if (ct?.includes('text/event-stream') && upstreamRes.body) {
        res.status(upstreamRes.status);
        res.setHeader('content-type', 'text/event-stream');
        res.setHeader('cache-control', 'no-cache');
        res.setHeader('connection', 'keep-alive');
        res.setHeader('x-accel-buffering', 'no');
        res.flushHeaders();
        const reader = upstreamRes.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
        try {
          let step = await reader.read();
          while (!step.done) {
            res.write(step.value);
            step = await reader.read();
          }
        } finally {
          reader.releaseLock();
          res.end();
        }
        return;
      }

      res.status(upstreamRes.status);
      if (ct) res.setHeader('content-type', ct);
      for (const hName of [
        'x-idempotent-replay',
        'x-parikshahub-projected-at',
        'upload-offset',
        'upload-length',
        'retry-after',
        'content-disposition'
      ]) {
        const hv = upstreamRes.headers.get(hName);
        if (hv) res.setHeader(hName, hv);
      }

      const rawResp = Buffer.from(await upstreamRes.arrayBuffer());
      res.send(rawResp);
      return;
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error('Upstream request failed');
}

function loadYamlSpecFallback(spec: Record<string, unknown>): string {
  const candidates = [
    path.resolve(import.meta.dirname, '..', '..', '..', 'docs', 'openapi.yaml'),
    path.resolve(import.meta.dirname, '..', 'openapi.yaml')
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, 'utf8');
    }
  }
  return JSON.stringify(spec, null, 2);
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
