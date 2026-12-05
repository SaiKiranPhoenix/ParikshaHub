import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { signEd25519Jwt } from '@parikshahub/authz';
import { VirtualClock } from '@parikshahub/clock';
import { buildJwks, generateEd25519KeyPair, hmacSha256Hex } from '@parikshahub/crypto';
import { createLogger } from '@parikshahub/telemetry';
import { buildApp } from '../src/app.js';
import type { UpstreamKey } from '../src/policies.js';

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

describe('parikshahub_gateway_svc', () => {
  it('enforces deny-by-default RBAC, propagates trace headers, and retries idempotent GETs', async () => {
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

    // Unmatched route denied by default
    await request(app).get('/api/unknown/secret').expect(403);

    // Candidate accessing staff allocation denied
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

    // Candidate GET retried once on 503 and receives propagated headers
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

  it('authenticates hub and department credentials', async () => {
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
});
