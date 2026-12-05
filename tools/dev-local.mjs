#!/usr/bin/env node
/**
 * Zero-Docker local developer launcher for ParikshaHub.
 * Spins up all microservices in-process on 127.0.0.1 ephemeral ports behind
 * parikshahub_gateway_svc on http://127.0.0.1:3000 (paired with Vite UI on :5173).
 */
import http from 'node:http';
import { VirtualClock } from '../packages/@parikshahub/clock/dist/index.js';
import { constantTimeEqual, hmacSha256Hex } from '../packages/@parikshahub/crypto/dist/index.js';
import { buildEventEnvelope } from '../packages/@parikshahub/events/dist/index.js';
import { createLogger } from '../packages/@parikshahub/telemetry/dist/index.js';

import { ControlService } from '../services/parikshahub_control_svc/dist/service.js';
import { buildApp as buildControlApp } from '../services/parikshahub_control_svc/dist/app.js';
import { IdentityService } from '../services/parikshahub_identity_svc/dist/service.js';
import { buildApp as buildIdentityApp } from '../services/parikshahub_identity_svc/dist/app.js';
import { buildApp as buildGatewayApp } from '../services/parikshahub_gateway_svc/dist/app.js';
import { RegistrationService } from '../services/parikshahub_registration_svc/dist/service.js';
import { buildApp as buildRegistrationApp } from '../services/parikshahub_registration_svc/dist/app.js';
import { PaymentSimulator } from '../simulators/parikshahub_sim_payment_svc/dist/simulator.js';
import { PaymentsService } from '../services/parikshahub_payments_svc/dist/service.js';
import { buildApp as buildPaymentsApp } from '../services/parikshahub_payments_svc/dist/app.js';
import { AllocationService } from '../services/parikshahub_allocation_svc/dist/service.js';
import { buildApp as buildAllocationApp } from '../services/parikshahub_allocation_svc/dist/app.js';
import { AdmitCardService } from '../services/parikshahub_admitcard_svc/dist/service.js';
import { buildApp as buildAdmitCardApp } from '../services/parikshahub_admitcard_svc/dist/app.js';
import { ScanningService } from '../services/parikshahub_scanning_svc/dist/service.js';
import { buildApp as buildScanningApp } from '../services/parikshahub_scanning_svc/dist/app.js';
import { AnswerKeyService } from '../services/parikshahub_answerkey_svc/dist/service.js';
import { buildApp as buildAnswerKeyApp } from '../services/parikshahub_answerkey_svc/dist/app.js';
import { ScoringService } from '../services/parikshahub_scoring_svc/dist/service.js';
import { buildApp as buildScoringApp } from '../services/parikshahub_scoring_svc/dist/app.js';
import { MeritService } from '../services/parikshahub_merit_svc/dist/service.js';
import { buildApp as buildMeritApp } from '../services/parikshahub_merit_svc/dist/app.js';
import { ResultsService } from '../services/parikshahub_results_svc/dist/service.js';
import { buildApp as buildResultsApp } from '../services/parikshahub_results_svc/dist/app.js';
import { QueryService } from '../services/parikshahub_query_svc/dist/service.js';
import { buildApp as buildQueryApp } from '../services/parikshahub_query_svc/dist/app.js';
import { AttendanceService } from '../services/parikshahub_attendance_svc/dist/service.js';
import { buildApp as buildAttendanceApp } from '../services/parikshahub_attendance_svc/dist/app.js';
import { DepartmentService } from '../services/parikshahub_department_svc/dist/service.js';
import { buildApp as buildDepartmentApp } from '../services/parikshahub_department_svc/dist/app.js';
import { AuditService } from '../services/parikshahub_audit_svc/dist/service.js';
import { buildApp as buildAuditApp } from '../services/parikshahub_audit_svc/dist/app.js';

async function listen(app, port = 0) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const addr = server.address();
  return { server, url: `http://127.0.0.1:${String(addr.port)}` };
}

async function main() {
  const clock = new VirtualClock(1_765_000_000_000, { frozen: false });
  const logger = createLogger({ service: 'dev_local', level: 'info' });
  const ready = async () => true;
  const jwtIssuer = 'https://parikshahub.local';
  const jwtAudience = 'parikshahub-api';
  const webhookSecret = 'dev_payment_webhook_secret';
  const defaultCycleId = '01950000-0000-7000-8000-000000000001';

  const control = new ControlService({ clock, allowVirtualClock: true });
  const identity = new IdentityService({ clock, jwtIssuer, jwtAudience, otpDevEcho: true });
  await identity.seedDemoAccounts();

  const registration = new RegistrationService({ clock });
  const simPay = new PaymentSimulator({ clock, webhookSecret });
  const payments = new PaymentsService({
    clock,
    gateway: {
      createOrder: async (p) => {
        const ord = simPay.createOrder(p);
        return { gatewayOrderId: ord.gatewayOrderId, gatewayTxnId: ord.gatewayTxnId, status: ord.authoritativeStatus };
      },
      queryStatus: async (id) => simPay.queryStatus(id),
      refund: async (p) => simPay.refund(p),
      verifyCallbackSignature: (raw, sig) => constantTimeEqual(hmacSha256Hex(webhookSecret, raw), sig)
    }
  });
  const allocation = new AllocationService({ clock });
  const admitCard = new AdmitCardService({ clock });
  const scanning = new ScanningService({ clock });
  const answerKey = new AnswerKeyService({ clock });
  const scoring = new ScoringService({ clock });
  const merit = new MeritService({ clock });
  const results = new ResultsService({ clock });
  const query = new QueryService({ clock });
  const attendance = new AttendanceService({ clock });
  const department = new DepartmentService({ clock });
  const audit = new AuditService({ clock });

  // Seed a sample published result (Roll: SSRB26000017, DOB: 1998-06-15) for instant lookup testing
  const revId = '01950000-0000-7000-8000-00000000f001';
  const publishAtIso = clock.nowIso();
  query.prewarmStagedResults(defaultCycleId, revId, 1, publishAtIso, [
    {
      applicantId: '01950000-0000-7000-8000-00000000a017',
      rollNo: 'SSRB26000017',
      dob: '1998-06-15',
      rawMarks: '124.25',
      normalisedMarks: '132.45',
      rank: 12,
      selectedPost: 'POST-01'
    }
  ]);
  query.applyEvent(
    buildEventEnvelope({
      type: 'results.result-set.published.v1',
      producer: 'parikshahub_results_svc',
      aggregateId: revId,
      aggregateVersion: 1,
      correlationId: 'dev-seed',
      clock,
      payload: {
        revisionId: revId,
        examCycleId: defaultCycleId,
        revisionNumber: 1,
        contentHash: '0123456789abcdef0123456789abcdef',
        publishAt: publishAtIso,
        publishedAt: publishAtIso
      }
    })
  );

  const upstreams = {
    control: (await listen(buildControlApp({ serviceName: 'control', control, logger, isReady: ready }))).url,
    identity: (await listen(buildIdentityApp({ serviceName: 'identity', identity, logger, isReady: ready }))).url,
    registration: (await listen(buildRegistrationApp({ serviceName: 'registration', registration, logger, isReady: ready }))).url,
    payments: (await listen(buildPaymentsApp({ serviceName: 'payments', payments, logger, isReady: ready }))).url,
    allocation: (await listen(buildAllocationApp({ serviceName: 'allocation', allocation, logger, isReady: ready }))).url,
    admitcard: (await listen(buildAdmitCardApp({ serviceName: 'admitcard', admitCard, logger, isReady: ready }))).url,
    scanning: (await listen(buildScanningApp({ serviceName: 'scanning', scanning, logger, isReady: ready }))).url,
    answerkey: (await listen(buildAnswerKeyApp({ serviceName: 'answerkey', answerKey, logger, isReady: ready }))).url,
    scoring: (await listen(buildScoringApp({ serviceName: 'scoring', scoring, logger, isReady: ready }))).url,
    merit: (await listen(buildMeritApp({ serviceName: 'merit', merit, logger, isReady: ready }))).url,
    results: (await listen(buildResultsApp({ serviceName: 'results', results, logger, isReady: ready }))).url,
    query: (await listen(buildQueryApp({ serviceName: 'query', query, logger, isReady: ready }))).url,
    attendance: (await listen(buildAttendanceApp({ serviceName: 'attendance', attendance, logger, isReady: ready }))).url,
    department: (await listen(buildDepartmentApp({ serviceName: 'department', department, logger, isReady: ready }))).url,
    notification: 'http://127.0.0.1:3999',
    audit: (await listen(buildAuditApp({ serviceName: 'audit', audit, logger, isReady: ready }))).url
  };

  const gatewayApp = buildGatewayApp({
    serviceName: 'parikshahub_gateway_svc',
    clock,
    logger,
    upstreams,
    jwtIssuer,
    jwtAudience,
    hubTokenSalt: 'dev_hub_token_salt_change_in_prod'
  });

  await listen(gatewayApp, Number(process.env.PORT ?? 3000));
  console.log('\nParikshaHub Local Backend Gateway running at http://127.0.0.1:3000');
  console.log('Sample published result lookup -> Roll No: SSRB26000017 | DOB: 1998-06-15');
  console.log('Now open UI dev server (pnpm --filter @parikshahub/parikshahub_ui dev -> http://localhost:5173)\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
