import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Infrastructure & Resilience Operations Helper (INF-03, INF-12, INF-18, INF-19).
 */
const GATEWAY_URL = (process.env.GATEWAY_URL ?? 'http://localhost:3000').replace(/\/$/, '');

function compose(args, opts = {}) {
  return execFileSync('docker', ['compose', ...args], {
    encoding: 'utf8',
    stdio: opts.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  });
}

async function waitHealthyGateway(timeoutMs = 60_000) {
  const attempts = Math.ceil(timeoutMs / 1_000);
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await globalThis.fetch(`${GATEWAY_URL}/healthz`, {
        signal: globalThis.AbortSignal.timeout(2_000)
      });
      if (res.ok) return true;
    } catch {
      // keep polling
    }
    await delay(1_000);
  }
  return false;
}

function verifyPgIsolation() {
  console.log('[ops] Verifying PostgreSQL per-service database role isolation (INF-03)...');
  // 1. svc_payments CAN connect to parikshahub_payments
  compose([
    'exec',
    '-T',
    '-e',
    'PGPASSWORD=dev_pw_payments',
    'postgres',
    'psql',
    '-U',
    'svc_payments',
    '-d',
    'parikshahub_payments',
    '-c',
    'SELECT 1;'
  ]);

  // 2. svc_payments MUST FAIL to connect to parikshahub_identity
  let crossDbDenied = false;
  try {
    compose(
      [
        'exec',
        '-T',
        '-e',
        'PGPASSWORD=dev_pw_payments',
        'postgres',
        'psql',
        '-U',
        'svc_payments',
        '-d',
        'parikshahub_identity',
        '-c',
        'SELECT 1;'
      ],
      { capture: true }
    );
  } catch {
    crossDbDenied = true;
  }

  if (!crossDbDenied) {
    throw new Error('ISOLATION BREACH: svc_payments was able to connect to parikshahub_identity');
  }
  console.log(
    '[ops] PASS: svc_payments allowed on parikshahub_payments, denied on parikshahub_identity.'
  );
}

async function verifyKillRestart(serviceName) {
  console.log(
    `[ops] Testing single-component kill/restart resilience for ${serviceName} (INF-12)...`
  );
  const beforeOk = await waitHealthyGateway(15_000);
  if (!beforeOk) throw new Error('Gateway not healthy before kill test');

  compose(['kill', serviceName]);
  await delay(1_500);

  // Gateway & unrelated routes must remain healthy while target service is down
  const duringOk = await waitHealthyGateway(5_000);
  if (!duringOk) throw new Error('Gateway became unhealthy when unrelated component was killed');

  compose(['start', serviceName]);
  for (let i = 0; i < 30; i++) {
    const out = compose(['ps', '--format', 'json', serviceName], { capture: true });
    if (out.includes('"healthy"') || out.includes('healthy')) {
      console.log(`[ops] PASS: ${serviceName} restarted cleanly and rejoined as healthy.`);
      return;
    }
    await delay(1_500);
  }
  throw new Error(`${serviceName} did not become healthy after restart`);
}

async function verifyRandomOrderBoot() {
  console.log('[ops] Verifying startup ordering resilience (INF-19)...');
  const services = [
    'parikshahub-query-svc',
    'parikshahub-scoring-svc',
    'parikshahub-payments-svc',
    'parikshahub-gateway-svc',
    'parikshahub-control-svc',
    'parikshahub-identity-svc'
  ];
  // Deterministic Fisher-Yates shuffle
  const shuffled = [...services];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = (i * 7 + 3) % (i + 1);
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  console.log(`[ops] Restarting services in shuffled order: ${shuffled.join(' -> ')}`);
  compose(['stop', ...shuffled]);
  for (const svc of shuffled) {
    compose(['start', svc]);
  }
  const converged = await waitHealthyGateway(90_000);
  if (!converged) throw new Error('Platform failed to converge after shuffled service startup');
  console.log('[ops] PASS: Platform converged cleanly after random-order service startup.');
}

async function main() {
  const cmd = process.argv[2] ?? 'help';
  const arg = process.argv[3];

  switch (cmd) {
    case 'verify-isolation':
      verifyPgIsolation();
      break;
    case 'kill-restart':
      await verifyKillRestart(arg ?? 'parikshahub-scoring-svc');
      break;
    case 'random-order-boot':
      await verifyRandomOrderBoot();
      break;
    case 'reset':
      compose(['down', '-v', '--remove-orphans']);
      break;
    default:
      console.log(
        'Usage: node tools/ops/compose-ops.mjs <verify-isolation|kill-restart <svc>|random-order-boot|reset>'
      );
  }
}

main().catch((err) => {
  console.error('[ops] Error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
