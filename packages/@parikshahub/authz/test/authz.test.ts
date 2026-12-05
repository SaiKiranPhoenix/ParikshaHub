import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { VirtualClock } from '@parikshahub/clock';
import { buildJwks, generateEd25519KeyPair } from '@parikshahub/crypto';
import { createHttpApp } from '@parikshahub/http';
import { createLogger } from '@parikshahub/telemetry';
import {
  assertOwnership,
  requireAuth,
  requireRole,
  signEd25519Jwt,
  verifyEd25519Jwt
} from '../src/index.js';

describe('@parikshahub/authz', () => {
  it('signs and verifies Ed25519 JWTs and enforces clock expiry', () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const kp = generateEd25519KeyPair('k1');
    const jwks = buildJwks([{ kid: kp.kid, publicKeyPem: kp.publicKeyPem }]);

    const token = signEd25519Jwt({
      sub: 'cand-1',
      role: 'candidate',
      iss: 'https://parikshahub.local',
      aud: 'parikshahub-api',
      ttlSeconds: 300,
      kid: kp.kid,
      privateKeyPem: kp.privateKeyPem,
      clock
    });

    const principal = verifyEd25519Jwt(token, {
      jwks,
      iss: 'https://parikshahub.local',
      aud: 'parikshahub-api',
      clock
    });
    expect(principal.sub).toBe('cand-1');
    expect(principal.role).toBe('candidate');

    // Tampered token fails
    const parts = token.split('.');
    const tampered = `${parts[0]}.${parts[1]}x.${parts[2]}`;
    expect(() => verifyEd25519Jwt(tampered, { jwks, clock })).toThrow();

    // Expired beyond clockSkewSeconds fails
    clock.advanceBy(360_000);
    expect(() => verifyEd25519Jwt(token, { jwks, clock })).toThrow();
  });

  it('enforces deny-by-default roles and candidate ownership (INV-10)', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const kp = generateEd25519KeyPair('k1');
    const jwks = buildJwks([{ kid: kp.kid, publicKeyPem: kp.publicKeyPem }]);
    const { app, registerRoutes } = createHttpApp({
      serviceName: 'authz_test',
      clock,
      logger: createLogger({ service: 'authz_test', level: 'silent' })
    });

    registerRoutes((r) => {
      r.get(
        '/staff/run',
        requireAuth(() => ({ jwks, clock })),
        requireRole('controller', 'admin'),
        (_req, res) => {
          res.json({ ok: true });
        }
      );
      r.get(
        '/candidates/:id',
        requireAuth(() => ({ jwks, clock })),
        requireRole('candidate', 'helpdesk'),
        (req, res) => {
          assertOwnership(req.principal, String(req.params.id));
          res.json({ id: req.params.id });
        }
      );
    });

    const candToken = signEd25519Jwt({
      sub: 'cand-1',
      role: 'candidate',
      iss: 'i',
      aud: 'a',
      ttlSeconds: 300,
      kid: 'k1',
      privateKeyPem: kp.privateKeyPem,
      clock
    });

    const staffRes = await request(app)
      .get('/staff/run')
      .set('Authorization', `Bearer ${candToken}`);
    expect(staffRes.status).toBe(403);

    const ownRes = await request(app)
      .get('/candidates/cand-1')
      .set('Authorization', `Bearer ${candToken}`);
    expect(ownRes.status).toBe(200);

    const idorRes = await request(app)
      .get('/candidates/cand-2')
      .set('Authorization', `Bearer ${candToken}`);
    expect(idorRes.status).toBe(403);
  });
});
