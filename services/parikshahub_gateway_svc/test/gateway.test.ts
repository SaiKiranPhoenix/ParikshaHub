import { PassThrough } from 'node:stream';
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { signEd25519Jwt } from '@parikshahub/authz';
import { VirtualClock } from '@parikshahub/clock';
import { CreateApplicationDto, RoleSchema, type Role } from '@parikshahub/contracts';
import { buildJwks, generateEd25519KeyPair, hmacSha256Hex } from '@parikshahub/crypto';
import { createLogger } from '@parikshahub/telemetry';
import { buildApp, type GatewayFlags } from '../src/app.js';
import { ROUTE_POLICIES, type UpstreamKey } from '../src/policies.js';

function makeUpstreams(): Record<UpstreamKey, string> {
  return {
    identity: 'http://identity.local',
    control: 'http://control.local',
    registration: 'http://registration.local',
    payments: 'http://payments.local',
    allocation: 'http://allocation.local',
    admitcard: 'http://admitcard.local',
    scanning: 'http://scanning.local',
    attendance: 'http://attendance.local',
    answerkey: 'http://answerkey.local',
    scoring: 'http://scoring.local',
    merit: 'http://merit.local',
    results: 'http://results.local',
    notification: 'http://notification.local',
    department: 'http://department.local',
    query: 'http://query.local',
    audit: 'http://audit.local'
  };
}

describe('parikshahub_gateway_svc (GW-01..GW-16)', () => {
  it('GW-03/04/05: enforces deny-by-default RBAC, propagates trace headers, and retries idempotent GETs', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const kp = generateEd25519KeyPair('k1');
    const jwks = buildJwks([{ kid: 'k1', publicKeyPem: kp.publicKeyPem }]);
    let getCalls = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/.well-known/jwks.json')) {
        return new Response(JSON.stringify(jwks), { status: 200 });
      }
      if (url.startsWith('http://registration.local/applications')) {
        getCalls += 1;
        if (getCalls === 1) {
          return new Response('unavailable', { status: 503 });
        }
        return new Response(
          JSON.stringify({
            proxiedRole: (init?.headers as Record<string, string>)['x-principal-role'],
            reqId: (init?.headers as Record<string, string>)['x-request-id']
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const app = buildApp({
      serviceName: 'parikshahub_gateway_svc',
      clock,
      logger: createLogger({ service: 'gw', level: 'silent' }),
      upstreams: makeUpstreams(),
      jwtIssuer: 'iss',
      jwtAudience: 'aud',
      hubTokenSalt: 'salt',
      fetchImpl
    });

    await request(app).get('/api/unknown/secret').expect(403);

    const candJwt = signEd25519Jwt({
      sub: 'cand-1',
      role: 'candidate',
      iss: 'iss',
      aud: 'aud',
      ttlSeconds: 300,
      kid: 'k1',
      privateKeyPem: kp.privateKeyPem,
      clock
    });
    await request(app)
      .post('/api/staff/allocation/run')
      .set('Authorization', `Bearer ${candJwt}`)
      .expect(403);

    const ok = await request(app)
      .get('/api/candidate/applications/me')
      .set('Authorization', `Bearer ${candJwt}`)
      .set('x-request-id', 'trace-99')
      .expect(200);
    expect(ok.body.proxiedRole).toBe('candidate');
    expect(ok.body.reqId).toBe('trace-99');
    expect(ok.headers['x-request-id']).toBe('trace-99');
    expect(getCalls).toBe(2);
  });

  it('GW-07: authenticates hub and department credentials', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const app = buildApp({
      serviceName: 'parikshahub_gateway_svc',
      clock,
      logger: createLogger({ service: 'gw', level: 'silent' }),
      upstreams: makeUpstreams(),
      jwtIssuer: 'iss',
      jwtAudience: 'aud',
      hubTokenSalt: 'salt',
      fetchImpl: async (_url, init) =>
        new Response(
          JSON.stringify({ role: (init?.headers as Record<string, string>)['x-principal-role'] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    });

    const validHubToken = hmacSha256Hex('salt', 'HUB_01').slice(0, 32);
    const hubRes = await request(app)
      .post('/api/hub/scanning/batches')
      .set('x-hub-id', 'HUB_01')
      .set('x-hub-token', validHubToken)
      .send({})
      .expect(200);
    expect(hubRes.body.role).toBe('hub');

    await request(app)
      .post('/api/hub/scanning/batches')
      .set('x-hub-id', 'HUB_01')
      .set('x-hub-token', 'wrong')
      .send({})
      .expect(401);

    const deptRes = await request(app)
      .get('/api/dept/feed')
      .set('x-dept-id', 'DEPT_01')
      .set('x-dept-api-key', 'dev-dept-key-01')
      .expect(200);
    expect(deptRes.body.role).toBe('department');
  });

  it('GW-15: verifies complete authZ matrix across every protected route and all 12 roles', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const kp = generateEd25519KeyPair('k1');
    const jwks = buildJwks([{ kid: 'k1', publicKeyPem: kp.publicKeyPem }]);
    const roles: readonly Role[] = RoleSchema.options;

    const app = buildApp({
      serviceName: 'parikshahub_gateway_svc',
      clock,
      logger: createLogger({ service: 'gw', level: 'silent' }),
      upstreams: makeUpstreams(),
      jwtIssuer: 'iss',
      jwtAudience: 'aud',
      hubTokenSalt: 'salt',
      rateLimitConfig: {
        AUTH_USER: { capacity: 1000, refillPerSec: 1000 },
        HUB: { capacity: 1000, refillPerSec: 1000 },
        DEPT: { capacity: 1000, refillPerSec: 1000 }
      },
      fetchImpl: async (input) => {
        if (String(input).endsWith('/.well-known/jwks.json')) {
          return new Response(JSON.stringify(jwks), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
    });

    const tokens = new Map<Role, string>();
    for (const role of roles) {
      tokens.set(
        role,
        signEd25519Jwt({
          sub: `user-${role}`,
          role,
          iss: 'iss',
          aud: 'aud',
          ttlSeconds: 3600,
          kid: 'k1',
          privateKeyPem: kp.privateKeyPem,
          clock
        })
      );
    }

    const protectedPolicies = ROUTE_POLICIES.filter((p) => p.authMode !== 'PUBLIC');
    for (const policy of protectedPolicies) {
      for (const role of roles) {
        const expectedAllowed = policy.roles ? policy.roles.includes(role) : true;
        const res = await request(app)
          .get(`${policy.prefix}/ping`)
          .set('Authorization', `Bearer ${tokens.get(role) ?? ''}`);
        expect(res.status, `${role} -> ${policy.prefix}`).toBe(expectedAllowed ? 200 : 403);
      }
    }
  });

  it('GW-08 & GW-16: enforces token-bucket rate limits with 429 + Retry-After and per-hub quota isolation', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const app = buildApp({
      serviceName: 'parikshahub_gateway_svc',
      clock,
      logger: createLogger({ service: 'gw', level: 'silent' }),
      upstreams: makeUpstreams(),
      jwtIssuer: 'iss',
      jwtAudience: 'aud',
      hubTokenSalt: 'salt',
      rateLimitConfig: {
        OTP: { capacity: 2, refillPerSec: 0.1 },
        LOOKUP: { capacity: 2, refillPerSec: 1 },
        HUB: { capacity: 2, refillPerSec: 0.5 }
      },
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    });

    // Strict OTP rate limit
    await request(app).post('/api/public/auth/otp/request').send({ identifier: '9000000001' }).expect(200);
    await request(app).post('/api/public/auth/otp/request').send({ identifier: '9000000001' }).expect(200);
    const otpBlocked = await request(app)
      .post('/api/public/auth/otp/request')
      .send({ identifier: '9000000001' })
      .expect(429);
    expect(Number(otpBlocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    clock.advanceBy(10_000);
    await request(app).post('/api/public/auth/otp/request').send({ identifier: '9000000001' }).expect(200);

    // Per-hub quota isolation (HUB_01 throttled does not block HUB_02)
    const hub1Tok = hmacSha256Hex('salt', 'HUB_01').slice(0, 32);
    const hub2Tok = hmacSha256Hex('salt', 'HUB_02').slice(0, 32);
    await request(app).post('/api/hub/scanning/batches').set('x-hub-id', 'HUB_01').set('x-hub-token', hub1Tok).send({}).expect(200);
    await request(app).post('/api/hub/scanning/batches').set('x-hub-id', 'HUB_01').set('x-hub-token', hub1Tok).send({}).expect(200);
    await request(app).post('/api/hub/scanning/batches').set('x-hub-id', 'HUB_01').set('x-hub-token', hub1Tok).send({}).expect(429);
    await request(app).post('/api/hub/scanning/batches').set('x-hub-id', 'HUB_02').set('x-hub-token', hub2Tok).send({}).expect(200);
  });

  it('GW-09 & GW-11: routes all read paths strictly to query_svc and guards with circuit breaker + bulkhead', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const kp = generateEd25519KeyPair('k1');
    const jwks = buildJwks([{ kid: 'k1', publicKeyPem: kp.publicKeyPem }]);
    const candJwt = signEd25519Jwt({
      sub: 'cand-1',
      role: 'candidate',
      iss: 'iss',
      aud: 'aud',
      ttlSeconds: 300,
      kid: 'k1',
      privateKeyPem: kp.privateKeyPem,
      clock
    });

    let hitUrls: string[] = [];
    let failQuery = false;
    let releaseSlow: (() => void) | undefined;
    let notifyEnteredSlow: (() => void) | undefined;
    let holdSlow = false;
    const enteredSlow = new Promise<void>((resolve) => {
      notifyEnteredSlow = resolve;
    });

    const app = buildApp({
      serviceName: 'parikshahub_gateway_svc',
      clock,
      logger: createLogger({ service: 'gw', level: 'silent' }),
      upstreams: makeUpstreams(),
      jwtIssuer: 'iss',
      jwtAudience: 'aud',
      hubTokenSalt: 'salt',
      circuitBreakerOptions: { failureThreshold: 2, cooldownMs: 10_000, maxConcurrentPerUpstream: 1 },
      getFlags: async () => ({ maintenanceMode: false, readOnlyMode: false }),
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/.well-known/jwks.json')) {
          return new Response(JSON.stringify(jwks), { status: 200 });
        }
        hitUrls.push(url);
        if (holdSlow) {
          notifyEnteredSlow?.();
          await new Promise<void>((resolve) => {
            releaseSlow = resolve;
          });
        }
        if (failQuery && url.startsWith('http://query.local')) {
          return new Response('down', { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
    });

    // Verify all read endpoints route strictly to query_svc
    await request(app).post('/api/public/results/lookup').send({ rollNo: 'SSRB26000017', dob: '1998-06-15' }).expect(200);
    await request(app).get('/api/public/verify/qr-tok').expect(200);
    await request(app).get('/v/qr-tok').expect(200);
    await request(app).get('/api/candidate/admitcards/status').set('Authorization', `Bearer ${candJwt}`).expect(200);
    await request(app).get('/api/candidate/status/me').set('Authorization', `Bearer ${candJwt}`).expect(200);
    expect(hitUrls.every((u) => u.startsWith('http://query.local'))).toBe(true);

    // Circuit breaker opens after 2 upstream failures and recovers after cooldown
    failQuery = true;
    const beforeCalls = hitUrls.length;
    await request(app).post('/api/public/results/lookup').send({ rollNo: 'R1', dob: '1998-06-15' }).expect(503);
    await request(app).post('/api/public/results/lookup').send({ rollNo: 'R1', dob: '1998-06-15' }).expect(503);
    const openCalls = hitUrls.length;
    const openRes = await request(app)
      .post('/api/public/results/lookup')
      .send({ rollNo: 'R1', dob: '1998-06-15' })
      .expect(503);
    expect(openRes.body.title).toBe('Upstream Circuit Open');
    expect(Number(openRes.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(hitUrls.length).toBe(openCalls);
    expect(openCalls - beforeCalls).toBe(2);

    clock.advanceBy(10_000);
    failQuery = false;
    await request(app).post('/api/public/results/lookup').send({ rollNo: 'R1', dob: '1998-06-15' }).expect(200);

    // Bulkhead saturation returns 503 with Retry-After
    holdSlow = true;
    const firstReq = request(app)
      .get('/v/slow-1')
      .expect(200)
      .then((r) => r);
    await enteredSlow;
    const satRes = await request(app).get('/v/slow-2').expect(503);
    expect(satRes.body.title).toBe('Upstream Saturated');
    expect(satRes.headers['retry-after']).toBe('2');
    releaseSlow?.();
    await firstReq;
    hitUrls = [];
  });

  it('GW-10, GW-12, GW-13, GW-14, GW-16: enforces Idempotency-Key, serves /docs OpenAPI, honors flags, streams SSE, and logs without PII', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const kp = generateEd25519KeyPair('k1');
    const jwks = buildJwks([{ kid: 'k1', publicKeyPem: kp.publicKeyPem }]);
    const candJwt = signEd25519Jwt({
      sub: 'cand-1',
      role: 'candidate',
      iss: 'iss',
      aud: 'aud',
      ttlSeconds: 300,
      kid: 'k1',
      privateKeyPem: kp.privateKeyPem,
      clock
    });

    const logChunks: string[] = [];
    const logStream = new PassThrough();
    logStream.on('data', (chunk: Buffer) => {
      logChunks.push(chunk.toString('utf8'));
    });

    let currentFlags: GatewayFlags = { maintenanceMode: false, readOnlyMode: false };
    let forwardedIdempKey: string | undefined;

    const app = buildApp({
      serviceName: 'parikshahub_gateway_svc',
      clock,
      logger: createLogger({ service: 'gw', level: 'info', destination: logStream }),
      upstreams: makeUpstreams(),
      jwtIssuer: 'iss',
      jwtAudience: 'aud',
      hubTokenSalt: 'salt',
      getFlags: async () => currentFlags,
      rateLimitConfig: { LOOKUP: { capacity: 100, refillPerSec: 100 } },
      slowRequestMs: 10,
      accessLogSampleRate: 1,
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/.well-known/jwks.json')) {
          return new Response(JSON.stringify(jwks), { status: 200 });
        }
        if (url.includes('/admitcards/stream')) {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('data: {"pct":50}\n\n'));
              controller.enqueue(new TextEncoder().encode('data: {"pct":100}\n\n'));
              controller.close();
            }
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' }
          });
        }
        if (url.includes('/payments/fee')) {
          forwardedIdempKey = (init?.headers as Record<string, string>)['idempotency-key'];
        }
        if (url.includes('/results/lookup')) {
          clock.advanceBy(25);
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
    });

    // GW-10: Idempotency-Key required and passed through
    await request(app)
      .post('/api/candidate/payments/fee')
      .set('Authorization', `Bearer ${candJwt}`)
      .send({ applicationId: '01950000-0000-7000-8000-000000000001' })
      .expect(400);

    await request(app)
      .post('/api/candidate/payments/fee')
      .set('Authorization', `Bearer ${candJwt}`)
      .set('Idempotency-Key', 'pay-key-1')
      .send({ applicationId: '01950000-0000-7000-8000-000000000001' })
      .expect(200);
    expect(forwardedIdempKey).toBe('pay-key-1');

    // GW-12: /docs OpenAPI contract parity against @parikshahub/contracts & docs/openapi.yaml
    await request(app).get('/docs').expect(200);
    const specRes = await request(app).get('/docs/openapi.json').expect(200);
    expect(specRes.body.openapi).toBe('3.1.0');
    expect(specRes.body.components.schemas.CreateApplicationDto.required).toEqual(
      expect.arrayContaining(['examCycleId', 'fullName', 'dob'])
    );
    const yamlRes = await request(app).get('/docs/openapi.yaml').expect(200);
    expect(yamlRes.text).toContain('CreateApplicationDto');
    expect(yamlRes.text).toContain('PublicResultLookupDto');
    expect(CreateApplicationDto).toBeDefined();

    // GW-11: Hot-path lookup latency measurement (50 calls)
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) {
      await request(app)
        .post('/api/public/results/lookup')
        .send({ rollNo: 'SSRB26000017', dob: '1998-06-15' })
        .expect(200);
    }
    const avgMs = (performance.now() - t0) / 50;
    expect(avgMs).toBeLessThan(20);

    // GW-14: SSE streaming passthrough
    const sseRes = await request(app)
      .get('/api/candidate/admitcards/stream')
      .set('Authorization', `Bearer ${candJwt}`)
      .expect(200);
    expect(sseRes.headers['content-type']).toContain('text/event-stream');
    expect(sseRes.headers['x-accel-buffering']).toBe('no');
    expect(sseRes.text).toContain('data: {"pct":50}');
    expect(sseRes.text).toContain('data: {"pct":100}');

    // GW-16: Slow request logged without PII
    await request(app)
      .post('/api/public/results/lookup')
      .send({ rollNo: 'SSRB26000017', dob: '1998-06-15' })
      .expect(200);
    const logsCombined = logChunks.join('');
    expect(logsCombined).toContain('slow gateway request');
    expect(logsCombined).not.toContain('1998-06-15');

    // GW-13: Read-only mode blocks mutations but allows lookups; maintenance mode blocks lookups
    currentFlags = { maintenanceMode: false, readOnlyMode: true, reason: 'Read-only check' };
    clock.advanceBy(1_500);
    await request(app)
      .post('/api/candidate/payments/fee')
      .set('Authorization', `Bearer ${candJwt}`)
      .set('Idempotency-Key', 'pay-key-2')
      .send({})
      .expect(503);
    await request(app)
      .post('/api/public/results/lookup')
      .send({ rollNo: 'SSRB26000017', dob: '1998-06-15' })
      .expect(200);

    currentFlags = { maintenanceMode: true, readOnlyMode: false, reason: 'Maintenance window' };
    clock.advanceBy(1_500);
    await request(app)
      .post('/api/public/results/lookup')
      .send({ rollNo: 'SSRB26000017', dob: '1998-06-15' })
      .expect(503);
    await request(app).get('/healthz').expect(200);
  });
});
