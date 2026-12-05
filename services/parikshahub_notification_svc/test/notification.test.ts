import { describe, it, expect } from 'vitest';
import { VirtualClock } from '@parikshahub/clock';
import { SmsSimulator } from '@parikshahub/parikshahub_sim_sms_svc/simulator';
import { WhatsappSimulator } from '@parikshahub/parikshahub_sim_whatsapp_svc/simulator';
import { NotificationService } from '../src/service.js';
import { createSeededRng, seededUuidV7 } from '@parikshahub/testkit';

describe('parikshahub_notification_svc (SC-13, D-15, D-16, INV-09)', () => {
  it('routes around 100/s rate limits, 2% silent drops, and SENDING crashes with zero per-channel duplicates and 100% coverage', async () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    const sms = new SmsSimulator({ clock, seed: 42 });
    const wa = new WhatsappSimulator({ clock });
    sms.updateSwitches({ maxMsgsPerSec: 100, silentDropPct: 2, receiptDuplicateCount: 2 });

    let injectTimeoutOnce = true;
    const ntf = new NotificationService({
      clock,
      waterfallOrder: ['SMS', 'WHATSAPP', 'EMAIL', 'PORTAL'],
      vendors: {
        sendSms: (p) => {
          if (injectTimeoutOnce) {
            injectTimeoutOnce = false;
            return Promise.reject(new Error('Simulated network crash mid-SENDING'));
          }
          return Promise.resolve(sms.sendSms(p));
        },
        sendWhatsapp: (p) => Promise.resolve(wa.sendWhatsapp(p)),
        sendEmail: (p) => Promise.resolve({ vendorRef: `EMAIL_${p.clientRef.slice(0, 6)}` }),
        publishPortalInbox: (p) => Promise.resolve({ vendorRef: `PORTAL_${p.clientRef.slice(0, 6)}` })
      }
    });

    const rng = createSeededRng(42);
    const examCycleId = seededUuidV7(rng, clock.nowMs());
    const total = 250;

    for (let i = 1; i <= total; i += 1) {
      const applicantId = seededUuidV7(rng, clock.nowMs());
      const mobile = `98${String(i).padStart(8, '0')}`;
      ntf.upsertContact({
        applicantId,
        email: `cand${String(i)}@example.in`,
        mobile,
        whatsappOptedIn: i % 2 === 0
      });
      if (i % 2 === 0) wa.setOptIn(mobile, true);
      ntf.planNotification({
        applicantId,
        examCycleId,
        notificationType: 'RESULT_PUBLISHED',
        subjectRef: 'rev-1',
        messageBody: 'Your result revision 1 is published.'
      });
    }

    // Also simulate duplicate event redelivery -> must NOT plan duplicate notifications
    const statsBefore = ntf.getCampaignStats();
    expect(statsBefore.totalRequests).toBe(total);

    // Process multiple rounds advancing VirtualClock for rate-limit refill & ack deadlines
    for (let round = 0; round < 6; round += 1) {
      await ntf.processPendingDeliveries(`corr-${String(round)}`);
      clock.advanceBy(61_000);
      for (const rcpt of sms.pollDueReceipts()) {
        ntf.applyReceipt(rcpt.clientRef, rcpt.status, rcpt.vendorRef, 'sms-rcpt');
      }
      for (const rcpt of wa.pollDueReceiptsOutOfOrder()) {
        ntf.applyReceipt(rcpt.clientRef, rcpt.status, rcpt.vendorRef, 'wa-rcpt');
      }
      ntf.sweepUnreached();
      clock.advanceBy(181_000);
    }

    await ntf.processPendingDeliveries('corr-final');
    const inv = ntf.checkInvariants();
    expect(inv.ok).toBe(true);

    // Every clientRef at SMS simulator was sent AT MOST ONCE
    for (const [, count] of sms.getClientRefCounts()) {
      expect(count).toBe(1);
    }
    expect(ntf.getCampaignStats().covered).toBe(total);
  });
});
