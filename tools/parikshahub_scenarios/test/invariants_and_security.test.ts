import { Writable } from 'node:stream';
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { VirtualClock } from '@parikshahub/clock';
import { CreateApplicationDto, EVENT_SCHEMAS } from '@parikshahub/contracts';
import { buildEventEnvelope } from '@parikshahub/events';
import { createLogger } from '@parikshahub/telemetry';
import { RegistrationService } from '@parikshahub/parikshahub_registration_svc/service';
import { buildApp as buildRegApp } from '../../../services/parikshahub_registration_svc/src/app.js';
import { QueryService } from '@parikshahub/parikshahub_query_svc/service';
import { buildApp as buildQueryApp } from '../../../services/parikshahub_query_svc/src/app.js';
import { AuditService } from '@parikshahub/parikshahub_audit_svc/service';
import { buildApp as buildAuditApp } from '../../../services/parikshahub_audit_svc/src/app.js';

describe('Security, Contracts, PII Redaction & Cross-Service Invariants (TST-03, TST-09, XC-17, XC-20)', () => {
  it('TST-03: validates DTOs and rejects malformed contracts deterministically', () => {
    expect(Object.keys(EVENT_SCHEMAS).length).toBeGreaterThanOrEqual(42);
    const bad = CreateApplicationDto.safeParse({
      examCycleId: '01950000-0000-7000-8000-000000000001',
      fullName: 'Aarav',
      dob: '1999-01-01',
      email: 'a@example.in',
      mobile: '9876543210',
      districtPreferences: ['D01', 'D01', 'D02'], // non-distinct districts must fail!
      postPreferences: ['POST_1']
    });
    expect(bad.success).toBe(false);
  });

  it('XC-17 / INV-10: blocks horizontal IDOR access across candidates', async () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    const reg = new RegistrationService({ clock });
    const app = buildRegApp({
      serviceName: 'parikshahub_registration_svc',
      registration: reg,
      logger: createLogger({ service: 'reg-idor', level: 'silent' }),
      isReady: async () => true
    });

    const candA = '01950000-0000-7000-8000-00000000a001';
    const candB = '01950000-0000-7000-8000-00000000b002';

    const created = await request(app)
      .post('/applications')
      .set('x-principal-id', candA)
      .set('x-principal-role', 'candidate')
      .send({
        examCycleId: '01950000-0000-7000-8000-000000000001',
        fullName: 'Candidate A',
        dob: '1998-06-15',
        email: 'a@example.in',
        mobile: '9876543210',
        districtPreferences: ['D01', 'D02', 'D03'],
        postPreferences: ['POST_01']
      })
      .expect(201);

    // Candidate B attempts to read or submit Candidate A's application -> 403 Forbidden
    await request(app)
      .get(`/applications/${String(created.body.id)}`)
      .set('x-principal-id', candB)
      .set('x-principal-role', 'candidate')
      .expect(403);

    await request(app)
      .post(`/applications/${String(created.body.id)}/submit`)
      .set('x-principal-id', candB)
      .set('x-principal-role', 'candidate')
      .expect(403);
  });

  it('XC-20: PII log-scraper confirms dob, mobile, email, password, and otp never appear in emitted logs', () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString('utf8'));
        cb();
      }
    });
    const logger = createLogger({ service: 'pii-audit', level: 'info', destination: sink });
    logger.info(
      {
        correlationId: 'corr-pii-1',
        dob: '1998-06-15',
        mobile: '9876543210',
        email: 'secret-candidate@example.in',
        otp: '654321',
        password: 'SuperSecretPassword!',
        nested: { dob: '1999-12-31', email: 'nested@example.in' }
      },
      'candidate request processed'
    );

    const dump = lines.join('\n');
    expect(dump).not.toContain('1998-06-15');
    expect(dump).not.toContain('1999-12-31');
    expect(dump).not.toContain('9876543210');
    expect(dump).not.toContain('secret-candidate@example.in');
    expect(dump).not.toContain('654321');
    expect(dump).not.toContain('SuperSecretPassword!');
    expect(dump).toContain('[REDACTED]');
    expect(dump).toContain('corr-pii-1');
  });

  it('TST-09: exposes green /internal/invariants health across HTTP services', async () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    const logger = createLogger({ service: 'inv-check', level: 'silent' });
    const queryApp = buildQueryApp({
      serviceName: 'parikshahub_query_svc',
      query: new QueryService({ clock }),
      logger,
      isReady: async () => true
    });
    const auditSvc = new AuditService({ clock });
    auditSvc.appendEvent(
      buildEventEnvelope({
        type: 'control.clock.changed.v1',
        producer: 'control',
        aggregateId: 'clock',
        aggregateVersion: 1,
        correlationId: 'inv-1',
        clock,
        payload: { nowMs: clock.nowMs(), frozen: true, changedAt: clock.nowIso() }
      })
    );
    const auditApp = buildAuditApp({
      serviceName: 'parikshahub_audit_svc',
      audit: auditSvc,
      logger,
      isReady: async () => true
    });

    const qRes = await request(queryApp).get('/internal/invariants').expect(200);
    expect(qRes.body.ok).toBe(true);
    const aRes = await request(auditApp).get('/internal/invariants').expect(200);
    expect(aRes.body.ok).toBe(true);
  });
});
