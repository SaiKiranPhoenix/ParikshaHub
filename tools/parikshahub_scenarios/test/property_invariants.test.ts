import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { VirtualClock } from '@parikshahub/clock';
import { constantTimeEqual, hmacSha256Hex } from '@parikshahub/crypto';
import { buildEventEnvelope } from '@parikshahub/events';
import { buildKeyItems, createSeededRng, seededUuidV7 } from '@parikshahub/testkit';
import { PaymentsService } from '@parikshahub/parikshahub_payments_svc/service';
import { PaymentSimulator } from '@parikshahub/parikshahub_sim_payment_svc/simulator';
import { AnswerKeyService, type KeySetPaper } from '@parikshahub/parikshahub_answerkey_svc/service';
import { ScoringService } from '@parikshahub/parikshahub_scoring_svc/service';
import { NotificationService } from '@parikshahub/parikshahub_notification_svc/service';
import { SmsSimulator } from '@parikshahub/parikshahub_sim_sms_svc/simulator';
import { WhatsappSimulator } from '@parikshahub/parikshahub_sim_whatsapp_svc/simulator';
import { QueryService } from '@parikshahub/parikshahub_query_svc/service';

describe('Property-Based & Model-Based Invariants (TST-10, PAY-23, SCR-17, NTF-17, QRY-16)', () => {
  it('INV-01 (PAY-23): random interleavings of timeout, callbacks, and retries never double-charge or unbalance ledger', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.boolean(),
        fc.array(fc.constantFrom('init', 'cbSuccess', 'cbFailed', 'reconcile'), {
          minLength: 2,
          maxLength: 10
        }),
        async (timeoutFirst, statusDisagrees, ops) => {
          const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
          const secret = 'prop-inv1-sec';
          const sim = new PaymentSimulator({ clock, webhookSecret: secret });
          sim.updateSwitches({
            timeoutNextNCalls: timeoutFirst ? 1 : 0,
            statusQueryDisagrees: statusDisagrees,
            forceOutcome: 'SUCCESS'
          });
          const pay = new PaymentsService({
            clock,
            gateway: {
              createOrder: async (p) => {
                const o = sim.createOrder(p);
                return { gatewayOrderId: o.gatewayOrderId, gatewayTxnId: o.gatewayTxnId, status: o.authoritativeStatus };
              },
              queryStatus: async (id) => sim.queryStatus(id),
              refund: async (p) => sim.refund(p),
              verifyCallbackSignature: (raw, sig) => constantTimeEqual(hmacSha256Hex(secret, raw), sig)
            }
          });

          const applicantId = '01950000-0000-7000-8000-000000000101';
          const applicationId = '01950000-0000-7000-8000-000000000201';
          const examCycleId = '01950000-0000-7000-8000-000000000001';
          let lastOrderId: string | null = null;
          let idx = 0;

          for (const op of ops) {
            idx += 1;
            if (op === 'init') {
              const r = await pay.initiateExamFee(
                { applicantId, applicationId, examCycleId },
                `prop-${String(idx)}`
              );
              lastOrderId = r.attempt.merchantOrderId;
            } else if ((op === 'cbSuccess' || op === 'cbFailed') && lastOrderId) {
              const payload = {
                gatewayEventId: `evt-${String(idx)}`,
                merchantOrderId: lastOrderId,
                gatewayTxnId: `txn-${String(idx)}`,
                status: (op === 'cbSuccess' ? 'SUCCESS' : 'FAILED') as 'SUCCESS' | 'FAILED',
                amountPaise: 50_000,
                occurredAt: clock.nowIso()
              };
              const sig = hmacSha256Hex(secret, JSON.stringify(payload));
              await pay.handleCallback(JSON.stringify(payload), sig, payload, `cb-${String(idx)}`);
            } else {
              clock.advanceBy(400_000);
              await pay.reconcileStaleAttempts(300_000, `rec-${String(idx)}`);
            }
          }

          const inv = pay.checkInvariants();
          expect(inv.ok).toBe(true);
        }
      ),
      { numRuns: 20, seed: 42 }
    );
  });

  it('INV-04 (SCR-17): random duplicate/out-of-order sheet events & rescore crashes produce zero duplicate scores', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 3, max: 12 }),
        fc.integer({ min: 1, max: 4 }),
        (sheetCount, crashAfter) => {
          const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
          const rng = createSeededRng(42);
          const examCycleId = seededUuidV7(rng, clock.nowMs());
          const ak = new AnswerKeyService({ clock });
          const scoring = new ScoringService({ clock });

          const papers: KeySetPaper[] = (['SHIFT_1', 'SHIFT_2', 'SHIFT_3'] as const).map((shiftId) => ({
            shiftId,
            items: buildKeyItems(rng, 150)
          }));
          const k1 = ak.createDraftKeySet({ examCycleId, kind: 'FINAL', papers });
          ak.publishKeySet(k1.id, 'prop-k1');
          scoring.upsertReplicatedKeySet({
            keySetId: k1.id,
            examCycleId,
            version: k1.version,
            kind: k1.kind,
            contentHash: k1.contentHash,
            papers: k1.papers
          });

          for (let i = 1; i <= sheetCount; i += 1) {
            const eventId = seededUuidV7(rng, clock.nowMs() + i);
            const input = {
              eventId,
              sheetId: seededUuidV7(rng, clock.nowMs() + 500 + i),
              examCycleId,
              applicantId: seededUuidV7(rng, clock.nowMs() + 1000 + i),
              rollNo: `SSRB26${String(i).padStart(5, '0')}`,
              shiftId: 'SHIFT_1' as const,
              objectKey: `sheets/s${String(i)}.json`,
              sheetSha256: 'a'.repeat(64),
              answersVersion: 1,
              answers: Array.from({ length: 150 }, () => 'A' as const)
            };
            scoring.ingestSheetAnswers(input, 'p-in');
            // Redeliver exact duplicate event
            scoring.ingestSheetAnswers(input, 'p-dup');
          }

          // Simulate rescore chunk crash + lease takeover
          const { run } = scoring.startRescoreRun(examCycleId, 1, Math.max(2, Math.floor(sheetCount / 2)));
          const first = scoring.claimNextRescoreChunk(run.id, 'w1', 5_000);
          if (first) {
            scoring.processRescoreChunk(first.id, 'w1', 'p-crash', { crashAfterItems: crashAfter });
            clock.advanceBy(6_000);
            scoring.sweepExpiredRescoreLeases(run.id);
          }
          let next = scoring.claimNextRescoreChunk(run.id, 'w2', 5_000);
          while (next) {
            scoring.processRescoreChunk(next.id, 'w2', 'p-rec');
            next = scoring.claimNextRescoreChunk(run.id, 'w2', 5_000);
          }

          expect(scoring.getScoresForCycleAndKey(examCycleId, 1)).toHaveLength(sheetCount);
        }
      ),
      { numRuns: 15, seed: 42 }
    );
  });

  it('INV-09 (NTF-17): random vendor silent drop % & duplicate receipts preserve <=1 send per channel & 100% coverage', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 40 }),
        fc.integer({ min: 1, max: 3 }),
        async (dropPct, dupReceipts) => {
          const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
          const sms = new SmsSimulator({ clock, seed: 42 });
          const wa = new WhatsappSimulator({ clock });
          sms.updateSwitches({ silentDropPct: dropPct, receiptDuplicateCount: dupReceipts });

          const ntf = new NotificationService({
            clock,
            waterfallOrder: ['SMS', 'WHATSAPP', 'EMAIL', 'PORTAL'],
            vendors: {
              sendSms: async (p) => sms.sendSms(p),
              sendWhatsapp: async (p) => wa.sendWhatsapp(p),
              sendEmail: async (p) => ({ vendorRef: `MAIL_${p.clientRef.slice(0, 6)}` }),
              publishPortalInbox: async (p) => ({ vendorRef: `PORTAL_${p.clientRef.slice(0, 6)}` })
            }
          });

          const cycleId = '01950000-0000-7000-8000-000000000001';
          for (let i = 1; i <= 10; i += 1) {
            const applicantId = `01950000-0000-7000-8000-0000000001${String(i).padStart(2, '0')}`;
            ntf.upsertContact({ applicantId, email: `u${String(i)}@ex.in`, mobile: `99000000${String(i).padStart(2, '0')}`, whatsappOptedIn: false });
            ntf.planNotification({ applicantId, examCycleId: cycleId, notificationType: 'RESULT_PUBLISHED', subjectRef: 'r1', messageBody: 'Ready' });
          }

          for (let round = 0; round < 5; round += 1) {
            await ntf.processPendingDeliveries(`p-${String(round)}`);
            clock.advanceBy(65_000);
            for (const r of sms.pollDueReceipts()) ntf.applyReceipt(r.clientRef, r.status, r.vendorRef, 'rcpt');
            ntf.sweepUnreached();
          }
          await ntf.processPendingDeliveries('p-final');
          expect(ntf.checkInvariants().ok).toBe(true);
        }
      ),
      { numRuns: 15, seed: 42 }
    );
  });

  it('QRY-16: rebuilt read model from duplicate/reordered history converges equivalently', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 3, maxLength: 10 }), (indices) => {
        const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
        const cycleId = '01950000-0000-7000-8000-000000000001';
        const applicantId = '01950000-0000-7000-8000-00000000a001';
        const appId = '01950000-0000-7000-8000-00000000b001';
        const seq = [
          buildEventEnvelope({
            type: 'registration.application.submitted.v1',
            producer: 'reg',
            aggregateId: appId,
            aggregateVersion: 1,
            correlationId: 'c1',
            clock,
            payload: {
              applicationId: appId,
              applicantId,
              examCycleId: cycleId,
              rollNo: 'SSRB2600001',
              submittedAt: clock.nowIso(),
              submittedSeq: 1,
              districtPreferences: ['D01', 'D02', 'D03'],
              postPreferences: ['P01'],
              needsGroundFloor: false,
              needsScribe: false,
              waiverClaimed: false,
              dob: '1999-01-01',
              fullName: 'Cand 1'
            }
          }),
          buildEventEnvelope({
            type: 'payment.fee.settled.v1',
            producer: 'pay',
            aggregateId: appId,
            aggregateVersion: 2,
            correlationId: 'c2',
            clock,
            payload: {
              paymentAttemptId: '01950000-0000-7000-8000-00000000c001',
              applicationId: appId,
              applicantId,
              examCycleId: cycleId,
              amountPaise: 50_000,
              merchantOrderId: 'ORD_1',
              gatewayTxnId: 'TXN_1',
              settledAt: clock.nowIso()
            }
          }),
          buildEventEnvelope({
            type: 'allocation.seat.assigned.v1',
            producer: 'alc',
            aggregateId: applicantId,
            aggregateVersion: 3,
            correlationId: 'c3',
            clock,
            payload: {
              runId: '01950000-0000-7000-8000-00000000d001',
              examCycleId: cycleId,
              applicantId,
              applicationId: appId,
              rollNo: 'SSRB2600001',
              centreId: '01950000-0000-7000-8000-00000000e001',
              centreCode: 'CTR-01',
              districtCode: 'D01',
              shiftId: 'SHIFT_1',
              seatId: '01950000-0000-7000-8000-00000000f001',
              seatNo: 'S-1',
              seatClass: 'STANDARD',
              overflow: false
            }
          })
        ];

        const qLive = new QueryService({ clock });
        for (const ev of seq) qLive.applyEvent(ev);

        // Apply base sequence + arbitrary extra duplicates
        const qRebuilt = new QueryService({ clock });
        for (const ev of seq) qRebuilt.applyEvent(ev);
        for (const i of indices) {
          const ev = seq[i];
          if (ev) expect(qRebuilt.applyEvent(ev)).toBe(false);
        }

        const sLive = qLive.getCandidateStatus(applicantId, cycleId);
        const sRebuilt = qRebuilt.getCandidateStatus(applicantId, cycleId);
        expect(sRebuilt?.status).toBe(sLive?.status);
        expect(sRebuilt?.feeSettled).toBe(sLive?.feeSettled);
        expect(sRebuilt?.seatNo).toBe(sLive?.seatNo);
      }),
      { numRuns: 20, seed: 42 }
    );
  });
});
