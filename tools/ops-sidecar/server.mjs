import http from 'node:http';
import { Buffer } from 'node:buffer';
import { timingSafeEqual } from 'node:crypto';

/**
 * Restricted Docker Socket Ops Sidecar (INF-17).
 * DEMO/OPS FACILITY ONLY: permits sysops / scenario runner to inspect,
 * kill, stop, start, or restart ParikshaHub service containers without exposing
 * the Docker socket to application containers directly.
 */
const PORT = Number.parseInt(process.env.PORT ?? '3099', 10);
const DOCKER_SOCKET = process.env.DOCKER_SOCKET ?? '/var/run/docker.sock';
const OPS_TOKEN = process.env.OPS_SIDECAR_TOKEN ?? 'dev_ops_sidecar_token';
const ENABLED = (process.env.ENABLE_OPS_SIDECAR ?? 'true') === 'true';
const ALLOWED_PREFIX = 'parikshahub-';

function constantTimeTokenEqual(a, b) {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function dockerRequest(method, path) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: DOCKER_SOCKET,
        path,
        method,
        headers: { 'Content-Type': 'application/json' }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 500, body: text });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function isAllowedContainerName(name) {
  return /^[a-z0-9][a-z0-9_.-]+$/.test(name) && name.includes(ALLOWED_PREFIX);
}

async function resolveContainerId(serviceOrContainerName) {
  const res = await dockerRequest('GET', '/containers/json?all=1');
  if (res.status >= 400) {
    throw new Error(`Docker API error ${String(res.status)}: ${res.body}`);
  }
  const containers = JSON.parse(res.body);
  const match = containers.find((c) => {
    const names = (c.Names ?? []).map((n) => n.replace(/^\//, ''));
    const svc = c.Labels?.['com.docker.compose.service'] ?? '';
    return (
      names.includes(serviceOrContainerName) ||
      svc === serviceOrContainerName ||
      names.some((n) => n.startsWith(`${serviceOrContainerName}-`))
    );
  });
  if (!match) return null;
  const primaryName = (match.Names?.[0] ?? '').replace(/^\//, '');
  if (!isAllowedContainerName(primaryName)) return null;
  return { id: match.Id, name: primaryName, state: match.State, status: match.Status };
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url ?? '/').split('?')[0];
  if (req.method === 'GET' && urlPath === '/healthz') {
    sendJson(res, 200, { ok: true, enabled: ENABLED, mode: 'demo-ops-only' });
    return;
  }

  if (!ENABLED) {
    sendJson(res, 403, { title: 'Ops sidecar disabled in strict mode' });
    return;
  }

  const provided = String(req.headers['x-ops-token'] ?? '');
  if (!constantTimeTokenEqual(provided, OPS_TOKEN)) {
    sendJson(res, 401, { title: 'Unauthorized ops-sidecar request' });
    return;
  }

  try {
    if (req.method === 'GET' && urlPath === '/containers') {
      const listRes = await dockerRequest('GET', '/containers/json?all=1');
      const raw = JSON.parse(listRes.body);
      const filtered = raw
        .map((c) => ({
          id: c.Id.slice(0, 12),
          name: (c.Names?.[0] ?? '').replace(/^\//, ''),
          service: c.Labels?.['com.docker.compose.service'] ?? null,
          state: c.State,
          status: c.Status
        }))
        .filter((c) => isAllowedContainerName(c.name));
      sendJson(res, 200, { containers: filtered });
      return;
    }

    const actionMatch = /^\/containers\/([a-zA-Z0-9_.-]+)\/(restart|stop|start|kill)$/.exec(
      urlPath
    );
    if (req.method === 'POST' && actionMatch) {
      const target = actionMatch[1];
      const action = actionMatch[2];
      const resolved = await resolveContainerId(target);
      if (!resolved) {
        sendJson(res, 404, { title: 'Allowed ParikshaHub container not found', target });
        return;
      }
      const opRes = await dockerRequest('POST', `/containers/${resolved.id}/${action}`);
      sendJson(res, opRes.status >= 400 ? opRes.status : 200, {
        ok: opRes.status < 400,
        action,
        container: resolved.name
      });
      return;
    }

    sendJson(res, 404, { title: 'Not Found' });
  } catch (err) {
    sendJson(res, 500, {
      title: 'Ops sidecar error',
      detail: err instanceof Error ? err.message : String(err)
    });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(
    JSON.stringify({
      level: 'info',
      service: 'parikshahub_ops_sidecar',
      port: PORT,
      msg: 'ops sidecar listening (restricted demo/ops facility)'
    })
  );
});
