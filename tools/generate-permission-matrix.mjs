#!/usr/bin/env node
/**
 * Generates docs/permissions.md directly from gateway ROUTE_POLICIES and RoleSchema (ID-09).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RoleSchema } from '../packages/@parikshahub/contracts/dist/index.js';
import { ROUTE_POLICIES } from '../services/parikshahub_gateway_svc/dist/policies.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const roles = RoleSchema.options;

const lines = [
  '# ParikshaHub Permission Matrix (`ID-09`)',
  '',
  '> AUTO-GENERATED from `services/parikshahub_gateway_svc/src/policies.ts` (`ROUTE_POLICIES`) and `@parikshahub/contracts` (`RoleSchema`). Default posture: **deny by default** (`403 Forbidden`).',
  '',
  '## 1. Route Policy Summary',
  '',
  '| Route Prefix | Auth Mode | Upstream | Rate-Limit Class | Allowed Roles |',
  '|---|---|---|---|---|'
];

for (const p of ROUTE_POLICIES) {
  const allowed =
    p.authMode === 'PUBLIC'
      ? '*(Public)*'
      : p.roles && p.roles.length > 0
        ? p.roles.map((r) => `\`${r}\``).join(', ')
        : '*(Any authenticated)*';
  lines.push(
    `| \`${p.prefix}\` | \`${p.authMode}\` | \`${p.upstream}\` | \`${p.rateLimitClass}\` | ${allowed} |`
  );
}

lines.push('', '## 2. Role × Route Access Matrix', '');
lines.push(`| Route Prefix | ${roles.join(' | ')} |`);
lines.push(`|---|${roles.map(() => '---').join('|')}|`);

for (const p of ROUTE_POLICIES) {
  const cells = roles.map((r) => {
    if (p.authMode === 'PUBLIC') return '✅';
    if (p.roles?.includes(r)) return '✅';
    return '—';
  });
  lines.push(`| \`${p.prefix}\` | ${cells.join(' | ')} |`);
}

const outPath = path.join(ROOT, 'docs', 'permissions.md');
fs.writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
console.log(`Generated ${outPath} (${String(ROUTE_POLICIES.length)} policies x ${String(roles.length)} roles)`);
