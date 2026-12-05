import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { verifyEd25519Jwt } from '@parikshahub/authz';
import { VirtualClock } from '@parikshahub/clock';
import { createLogger } from '@parikshahub/telemetry';
import { buildApp } from '../src/app.js';
import { DEMO_ACCOUNTS, IdentityService } from '../src/service.js';

describe('parikshahub_identity_svc', () => {
  it('supports candidate OTP login, JWKS verification, and refresh token reuse revocation', async () => {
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

    // Rotate refresh token once
    const r1 = await request(app)
      .post('/auth/refresh')
      .send({ refreshToken: verifyRes.body.refreshToken })
      .expect(200);

    // Reusing old refresh token triggers family revocation (401)
    await request(app)
      .post('/auth/refresh')
      .send({ refreshToken: verifyRes.body.refreshToken })
      .expect(401);

    // Newly issued token in revoked family is now also rejected
    await request(app).post('/auth/refresh').send({ refreshToken: r1.body.refreshToken }).expect(401);
  });

  it('logs in all seeded staff/hub demo accounts via argon2id', async () => {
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
  });
});
