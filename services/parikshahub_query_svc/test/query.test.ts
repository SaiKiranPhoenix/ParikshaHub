import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { VirtualClock } from '@parikshahub/clock';
import { buildJwks, generateEd25519KeyPair, signEd25519 } from '@parikshahub/crypto';
import { buildEventEnvelope } from '@parikshahub/events';
import { createLogger } from '@parikshahub/telemetry';
import { buildApp } from '../src/app.js';
import { QueryService } from '../src/service.js';

describe('parikshahub_query_svc (SC-12, INV-06, INV-08, INV-10)', () => {
  it('SC-12: serves nothing at T-1s, exposes immediately at T, and gives identical 404 for wrong DOB vs unknown rollNo', async () => {
    const tBase = 1_765_000_000_000;
    const tPublish = tBase + 60_000;
    const clock = new VirtualClock(tBase, { frozen: true });
    const query = new QueryService({ clock });

    const examCycleId = '01950000-0000-7000-8000-000000000001';
    const revisionId = '01950000-0000-7000-8000-000000000777';
    const publishIso = new VirtualClock(tPublish).nowIso();

    query.prewarmStagedResults(examCycleId, revisionId, 1, publishIso, [
      {
        applicantId: '01950000-0000-7000-8000-000000000101',
        rollNo: 'SSRB26000001',
        dob: '1999-04-12',
        rawMarks: '112.00',
        normalisedMarks: '115.40',
        rank: 1,
        selectedPost: 'POST_0001'
      }
    ]);

    const app = buildApp({
      serviceName: 'parikshahub_query_svc',
      query,
      logger: createLogger({ service: 'qry', level: 'silent' }),
      isReady: async () => true
    });

    // At T - 1s (even if release pointer event arrives early, Clock blocks!)
    clock.set(tPublish - 1_000);
    query.applyEvent(
      buildEventEnvelope({
        type: 'results.result-set.published.v1',
        producer: 'parikshahub_results_svc',
        aggregateId: revisionId,
        aggregateVersion: 1,
        correlationId: 'c-pub',
        clock,
        payload: {
          revisionId,
          examCycleId,
          revisionNumber: 1,
          contentHash: 'h'.repeat(64),
          publishAt: publishIso,
          publishedAt: publishIso
        }
      })
    );

    const beforeT = await request(app)
      .post('/results/lookup')
      .send({ rollNo: 'SSRB26000001', dob: '1999-04-12' })
      .expect(200);
    expect(beforeT.body.published).toBe(false);
    expect(beforeT.body.normalisedMarks).toBeUndefined();

    // At T: visible immediately with zero calls to scoring/merit/results
    clock.set(tPublish);
    const atT = await request(app)
      .post('/results/lookup')
      .send({ rollNo: 'SSRB26000001', dob: '1999-04-12' })
      .expect(200);
    expect(atT.body.published).toBe(true);
    expect(atT.body.normalisedMarks).toBe('115.40');
    expect(atT.headers['x-parikshahub-projected-at']).toBeDefined();

    // D-20 / INV-10: identical 404 response for wrong DOB vs non-existent rollNo
    const wrongDob = await request(app)
      .post('/results/lookup')
      .send({ rollNo: 'SSRB26000001', dob: '2000-01-01' })
      .expect(404);
    const notFound = await request(app)
      .post('/results/lookup')
      .send({ rollNo: 'SSRB99999999', dob: '1999-04-12' })
      .expect(404);
    expect(wrongDob.body.title).toBe(notFound.body.title);
    expect(wrongDob.body.detail).toBe(notFound.body.detail);
  });

  it('INV-08: invalidates QR immediately upon admitcard.card.invalidated.v1 without exposing photo/DOB', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const query = new QueryService({ clock });
    const kp = generateEd25519KeyPair('admit-k1');
    query.setAdmitCardJwks(buildJwks([{ kid: kp.kid, publicKeyPem: kp.publicKeyPem }]));

    const cardId = '01950000-0000-7000-8000-000000000888';
    const payloadB64 = Buffer.from(
      JSON.stringify({ cardId, applicantId: '01950000-0000-7000-8000-000000000101', version: 1, kid: kp.kid }),
      'utf8'
    ).toString('base64url');
    const token = `${payloadB64}.${signEd25519(payloadB64, kp.privateKeyPem)}`;

    query.applyEvent(
      buildEventEnvelope({
        type: 'admitcard.card.generated.v1',
        producer: 'admitcard',
        aggregateId: cardId,
        aggregateVersion: 1,
        correlationId: 'c1',
        clock,
        payload: {
          cardId,
          applicantId: '01950000-0000-7000-8000-000000000101',
          examCycleId: '01950000-0000-7000-8000-000000000001',
          rollNo: 'SSRB26000001',
          version: 1,
          inputsHash: 'h'.repeat(64),
          objectKey: 'cards/x.pdf',
          qrToken: token,
          centreCode: 'D01-C01',
          shiftId: 'SHIFT_1',
          seatNo: 'S-1',
          issuedAt: clock.nowIso()
        }
      })
    );

    const app = buildApp({
      serviceName: 'parikshahub_query_svc',
      query,
      logger: createLogger({ service: 'qry', level: 'silent' }),
      isReady: async () => true
    });

    const validRes = await request(app).get(`/verify/${token}`).expect(200);
    expect(validRes.body.status).toBe('VALID');
    expect(validRes.body.dob).toBeUndefined();

    // Invalidation event arrives
    query.applyEvent(
      buildEventEnvelope({
        type: 'admitcard.card.invalidated.v1',
        producer: 'admitcard',
        aggregateId: cardId,
        aggregateVersion: 2,
        correlationId: 'c2',
        clock,
        payload: {
          cardId,
          applicantId: '01950000-0000-7000-8000-000000000101',
          examCycleId: '01950000-0000-7000-8000-000000000001',
          version: 1,
          status: 'SUPERSEDED',
          reason: 'photo_updated',
          invalidatedAt: clock.nowIso()
        }
      })
    );

    const invalidRes = await request(app).get(`/verify/${token}`).expect(200);
    expect(invalidRes.body.status).toBe('SUPERSEDED');
  });
});
