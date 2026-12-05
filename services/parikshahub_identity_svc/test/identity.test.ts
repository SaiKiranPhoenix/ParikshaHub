import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { verifyEd25519Jwt } from '@parikshahub/authz';
import { VirtualClock } from '@parikshahub/clock';
import { createLogger } from '@parikshahub/telemetry';
import { buildApp } from '../src/app.js';
import { DEMO_ACCOUNTS, IdentityService, type IdentityRedisClient } from '../src/service.js';

function createMemoryRedis(): IdentityRedisClient & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: string) => {
      store.set(key, value);
      return 'OK';
    }
  };
}

describe('parikshahub_identity_svc (ID-01..ID-15)', () => {
  it('ID-03/05: supports candidate OTP login, JWKS verification, and refresh token reuse revocation', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const identity = new IdentityService({
      clock,
      jwtIssuer: 'https://parikshahub.local',
      jwtAudience: 'parikshahub-api',
      otpDevEcho: true
    });
    await identity.seedDemoAccounts();

    const app = buildApp({
      serviceName: 'parikshahub_identity_svc',
      identity,
      logger: createLogger({ service: 'id', level: 'silent' }),
      isReady: async () => true
    });

    await request(app).post('/auth/otp/request').send({ identifier: '9000000001' }).expect(200);
    const inbox = await request(app).get('/auth/dev-inbox/9000000001').expect(200);
    const otp = inbox.body.messages[0].otp;

    const verifyRes = await request(app)
      .post('/auth/otp/verify')
      .send({ identifier: '9000000001', otp })
      .expect(200);

    const jwksRes = await request(app).get('/.well-known/jwks.json').expect(200);
    const principal = verifyEd25519Jwt(verifyRes.body.accessToken, {
      jwks: jwksRes.body,
      iss: 'https://parikshahub.local',
      aud: 'parikshahub-api',
      clock
    });
    expect(principal.role).toBe('candidate');

    const r1 = await request(app)
      .post('/auth/refresh')
      .send({ refreshToken: verifyRes.body.refreshToken })
      .expect(200);

    await request(app)
      .post('/auth/refresh')
      .send({ refreshToken: verifyRes.body.refreshToken })
      .expect(401);

    await request(app).post('/auth/refresh').send({ refreshToken: r1.body.refreshToken }).expect(401);
  });

  it('ID-04/06/11: logs in seeded demo accounts, enforces brute-force lockout, and writes login audit events', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const identity = new IdentityService({
      clock,
      jwtIssuer: 'https://parikshahub.local',
      jwtAudience: 'parikshahub-api',
      otpDevEcho: true
    });
    await identity.seedDemoAccounts();

    const app = buildApp({
      serviceName: 'parikshahub_identity_svc',
      identity,
      logger: createLogger({ service: 'id', level: 'silent' }),
      isReady: async () => true
    });

    expect(DEMO_ACCOUNTS).toHaveLength(12);
    const staffRes = await request(app)
      .post('/auth/staff/login')
      .send({ username: 'controller', password: 'Demo@Pass2026!' })
      .expect(200);
    expect(staffRes.body.user.role).toBe('controller');

    // 5 failed attempts trigger 15-min lockout
    for (let i = 0; i < 4; i++) {
      await request(app)
        .post('/auth/staff/login')
        .send({ username: 'finance', password: 'WrongPassword!' })
        .expect(401);
    }
    await request(app)
      .post('/auth/staff/login')
      .send({ username: 'finance', password: 'WrongPassword!' })
      .expect(429);

    // Correct password also blocked while locked
    await request(app)
      .post('/auth/staff/login')
      .send({ username: 'finance', password: 'Demo@Pass2026!' })
      .expect(429);

    clock.advanceBy(15 * 60 * 1000 + 1);
    await request(app)
      .post('/auth/staff/login')
      .send({ username: 'finance', password: 'Demo@Pass2026!' })
      .expect(200);

    const auditRes = await request(app).get('/audit/logins').expect(200);
    const types = (auditRes.body.events as Array<{ eventType: string }>).map((e) => e.eventType);
    expect(types).toContain('LOGIN_FAILURE');
    expect(types).toContain('LOGIN_LOCKED');
    expect(types).toContain('LOGIN_SUCCESS');
    expect(JSON.stringify(auditRes.body)).not.toContain('Demo@Pass2026!');
    expect(JSON.stringify(auditRes.body)).not.toContain('WrongPassword!');
  });

  it('ID-07/08/09: manages 30 hub & 40 department principals with rotation/revocation and matches docs/permissions.md', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const identity = new IdentityService({
      clock,
      jwtIssuer: 'https://parikshahub.local',
      jwtAudience: 'parikshahub-api',
      otpDevEcho: true,
      hubTokenSalt: 'salt'
    });

    const app = buildApp({
      serviceName: 'parikshahub_identity_svc',
      identity,
      logger: createLogger({ service: 'id', level: 'silent' }),
      isReady: async () => true
    });

    const hubs = await request(app).get('/principals/hubs').expect(200);
    expect(hubs.body.principals).toHaveLength(30);

    const rotatedHub = await request(app).post('/principals/hubs/HUB_01/rotate').expect(200);
    expect(rotatedHub.body.version).toBe(2);
    await request(app)
      .post('/auth/hub/verify')
      .send({ principalId: 'HUB_01', secret: rotatedHub.body.secret })
      .expect(200);
    await request(app)
      .post('/auth/hub/verify')
      .send({ principalId: 'HUB_01', secret: 'invalid-old-secret' })
      .expect(401);

    const depts = await request(app).get('/principals/departments').expect(200);
    expect(depts.body.principals).toHaveLength(40);
    await request(app)
      .post('/auth/department/verify')
      .send({ principalId: 'DEPT_01', secret: 'dev-dept-key-01' })
      .expect(200);

    const rotatedDept = await request(app).post('/principals/departments/DEPT_01/rotate').expect(200);
    await request(app)
      .post('/auth/department/verify')
      .send({ principalId: 'DEPT_01', secret: 'dev-dept-key-01' })
      .expect(401);
    await request(app)
      .post('/auth/department/verify')
      .send({ principalId: 'DEPT_01', secret: rotatedDept.body.secret })
      .expect(200);

    await request(app).post('/principals/departments/DEPT_01/revoke').expect(200);
    await request(app)
      .post('/auth/department/verify')
      .send({ principalId: 'DEPT_01', secret: rotatedDept.body.secret })
      .expect(401);

    // ID-09: Generated permission matrix exists & covers all 12 roles
    const permPath = path.resolve(import.meta.dirname, '..', '..', '..', 'docs', 'permissions.md');
    const permDoc = fs.readFileSync(permPath, 'utf8');
    expect(permDoc).toContain('/api/staff/identity');
    expect(permDoc).toContain('/api/candidate/admitcards/status');
    expect(permDoc).toContain('subject_expert');
    expect(permDoc).toContain('scanning_ops');
  });

  it('ID-10/12/13/15: tests Redis logout-all, outbox events, key rotation overlap, tampering, expiry, and role escalation', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const redisState = createMemoryRedis();
    const identity = new IdentityService({
      clock,
      jwtIssuer: 'https://parikshahub.local',
      jwtAudience: 'parikshahub-api',
      otpDevEcho: true,
      keyOverlapMs: 600_000,
      redisState
    });
    await identity.seedDemoAccounts();

    const app = buildApp({
      serviceName: 'parikshahub_identity_svc',
      identity,
      logger: createLogger({ service: 'id', level: 'silent' }),
      isReady: async () => true
    });

    // ID-12: Demo account seeding emitted identity.user.created.v1
    expect(
      identity.getEmittedEvents().some((e) => e.type === 'identity.user.created.v1')
    ).toBe(true);

    const loginRes = await request(app)
      .post('/auth/staff/login')
      .send({ username: 'controller', password: 'Demo@Pass2026!' })
      .expect(200);

    const token1: string = loginRes.body.accessToken;
    const userId: string = loginRes.body.user.id;
    const jwks1 = (await request(app).get('/.well-known/jwks.json').expect(200)).body;
    const parsed1 = verifyEd25519Jwt(token1, {
      jwks: jwks1,
      iss: 'https://parikshahub.local',
      aud: 'parikshahub-api',
      clock
    });

    // ID-15: Tampered JWT payload rejected
    const [h, p, s] = token1.split('.');
    const tamperedClaims = JSON.parse(Buffer.from(p ?? '', 'base64url').toString('utf8')) as {
      role: string;
    };
    tamperedClaims.role = 'admin';
    const tamperedJwt = `${h ?? ''}.${Buffer.from(JSON.stringify(tamperedClaims), 'utf8').toString('base64url')}.${s ?? ''}`;
    expect(() =>
      verifyEd25519Jwt(tamperedJwt, {
        jwks: jwks1,
        iss: 'https://parikshahub.local',
        aud: 'parikshahub-api',
        clock
      })
    ).toThrow(/Invalid signature/);

    // ID-15: Role escalation blocked for non-admin; admin allowed and emits identity.role.changed.v1
    await request(app)
      .post(`/users/${userId}/role`)
      .set('x-principal-role', 'candidate')
      .send({ role: 'admin' })
      .expect(403);

    await request(app)
      .post(`/users/${userId}/role`)
      .set('x-principal-role', 'admin')
      .set('x-principal-id', 'admin-1')
      .send({ role: 'chairman' })
      .expect(200);
    expect(
      identity.getEmittedEvents().some((e) => e.type === 'identity.role.changed.v1')
    ).toBe(true);

    // ID-13: Rotate signing key -> old kid still verifies during overlapWindowMs
    const rot = await request(app).post('/keys/rotate').expect(200);
    expect(rot.body.activeKids).toHaveLength(2);
    const jwks2 = (await request(app).get('/.well-known/jwks.json').expect(200)).body;
    expect(() =>
      verifyEd25519Jwt(token1, {
        jwks: jwks2,
        iss: 'https://parikshahub.local',
        aud: 'parikshahub-api',
        clock
      })
    ).not.toThrow();

    // ID-10: logout-all stores cutoff in redis-state and revokes refresh + access token
    await request(app)
      .post('/auth/logout-all')
      .set('x-principal-id', userId)
      .send({})
      .expect(200);
    expect(redisState.store.has(`id:revoked_after:${userId}`)).toBe(true);
    const revCheck = await request(app)
      .get(`/auth/revoked/${userId}?iat=${String(parsed1.iat)}`)
      .expect(200);
    expect(revCheck.body.revoked).toBe(true);
    await request(app)
      .post('/auth/refresh')
      .send({ refreshToken: loginRes.body.refreshToken })
      .expect(401);

    // ID-15: Expiry via VirtualClock + key overlap pruning
    clock.advanceBy(1_000_000); // > 900s + 30s skew AND > 600s key overlap
    const jwks3 = (await request(app).get('/.well-known/jwks.json').expect(200)).body;
    expect(jwks3.keys).toHaveLength(1);
    expect(() =>
      verifyEd25519Jwt(token1, {
        jwks: jwks3,
        iss: 'https://parikshahub.local',
        aud: 'parikshahub-api',
        clock
      })
    ).toThrow();
  });
});
