import { setTimeout as delay } from 'node:timers/promises';

/**
 * One-shot idempotent demo seeder (INF-09).
 * Drives real HTTP APIs through parikshahub-gateway-svc (no DB backdoors).
 */
const GATEWAY_URL = (process.env.GATEWAY_URL ?? 'http://parikshahub-gateway-svc:3000').replace(
  /\/$/,
  ''
);
const SEED_SCALE = process.env.SEED_SCALE ?? 'small';
const SEED_VALUE = Number.parseInt(process.env.SEED_VALUE ?? '42', 10);
const DEFAULT_CYCLE_ID = '01950000-0000-7000-8000-000000000001';

async function fetchJson(path, init = {}) {
  const res = await globalThis.fetch(`${GATEWAY_URL}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init.headers ?? {})
    },
    signal: globalThis.AbortSignal.timeout(10_000)
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  return { ok: res.ok, status: res.status, data };
}

async function waitForGateway() {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await globalThis.fetch(`${GATEWAY_URL}/healthz`, {
        signal: globalThis.AbortSignal.timeout(3_000)
      });
      if (res.ok) return;
    } catch {
      // retry until healthy
    }
    await delay(1_500);
  }
  throw new Error(`Gateway ${GATEWAY_URL} did not become healthy in time`);
}

async function main() {
  console.log(`[seed] Waiting for gateway at ${GATEWAY_URL}...`);
  await waitForGateway();

  // 1. Login as sysops staff to seed deterministic reference dataset in control_svc
  const staffLogin = await fetchJson('/api/public/auth/staff/login', {
    method: 'POST',
    body: JSON.stringify({
      username: 'sysops',
      password: process.env.DEMO_STAFF_PASSWORD ?? 'Demo@Pass2026!'
    })
  });
  if (!staffLogin.ok || !staffLogin.data?.accessToken) {
    throw new Error(
      `Sysops login failed: ${String(staffLogin.status)} ${JSON.stringify(staffLogin.data)}`
    );
  }
  const sysopsToken = staffLogin.data.accessToken;

  const seedRes = await fetchJson('/api/staff/control/seed', {
    method: 'POST',
    headers: { authorization: `Bearer ${sysopsToken}` },
    body: JSON.stringify({
      examCycleId: DEFAULT_CYCLE_ID,
      seed: SEED_VALUE,
      scale: SEED_SCALE
    })
  });
  if (!seedRes.ok) {
    throw new Error(
      `Control seed failed: ${String(seedRes.status)} ${JSON.stringify(seedRes.data)}`
    );
  }
  console.log(
    `[seed] Control dataset seeded (${SEED_SCALE}, seed=${String(SEED_VALUE)}):`,
    seedRes.data
  );

  // 2. Demo candidate journey via real OTP + Registration + Fee APIs (idempotent)
  const otpReq = await fetchJson('/api/public/auth/otp/request', {
    method: 'POST',
    body: JSON.stringify({ identifier: '9000000001' })
  });
  if (!otpReq.ok) {
    throw new Error(
      `Candidate OTP request failed: ${String(otpReq.status)} ${JSON.stringify(otpReq.data)}`
    );
  }

  const inbox = await fetchJson('/api/public/auth/dev-inbox/9000000001');
  const latestOtp = inbox.data?.messages?.at(-1)?.otp;
  if (!latestOtp) {
    throw new Error('Could not read candidate dev-inbox OTP');
  }

  const otpVerify = await fetchJson('/api/public/auth/otp/verify', {
    method: 'POST',
    body: JSON.stringify({ identifier: '9000000001', otp: latestOtp })
  });
  if (!otpVerify.ok || !otpVerify.data?.accessToken) {
    throw new Error(`Candidate OTP verify failed: ${String(otpVerify.status)}`);
  }
  const candToken = otpVerify.data.accessToken;

  const existingApps = await fetchJson('/api/candidate/applications/me', {
    headers: { authorization: `Bearer ${candToken}` }
  });
  const appList = existingApps.data?.applications ?? [];
  if (appList.length === 0) {
    const draft = await fetchJson('/api/candidate/applications', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${candToken}`,
        'idempotency-key': `seed-app-${String(SEED_VALUE)}`
      },
      body: JSON.stringify({
        examCycleId: DEFAULT_CYCLE_ID,
        fullName: 'Aarav Sharma',
        dob: '1998-06-15',
        email: 'aarav.demo@example.in',
        mobile: '9000000001',
        districtPreferences: ['D-01', 'D-02', 'D-03'],
        postPreferences: ['POST_0001', 'POST_0002'],
        needsGroundFloor: false,
        needsScribe: false,
        waiverClaimed: false
      })
    });
    if (!draft.ok || !draft.data?.id) {
      throw new Error(
        `Draft creation failed: ${String(draft.status)} ${JSON.stringify(draft.data)}`
      );
    }

    const submitted = await fetchJson(`/api/candidate/applications/${draft.data.id}/submit`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${candToken}`,
        'idempotency-key': `seed-submit-${String(SEED_VALUE)}`
      }
    });
    if (!submitted.ok) {
      throw new Error(`Application submit failed: ${String(submitted.status)}`);
    }

    const payRes = await fetchJson('/api/candidate/payments/fee', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${candToken}`,
        'idempotency-key': `seed-fee-${String(SEED_VALUE)}`
      },
      body: JSON.stringify({
        applicationId: draft.data.id,
        examCycleId: DEFAULT_CYCLE_ID
      })
    });
    console.log('[seed] Demo candidate application + fee attempt created:', {
      applicationId: draft.data.id,
      paymentStatus: payRes.status
    });
  } else {
    console.log('[seed] Demo candidate application already exists; skipping duplicate creation.');
  }

  console.log('[seed] Demo seeding complete.');
}

main().catch((err) => {
  console.error('[seed] Failed:', err);
  process.exit(1);
});
