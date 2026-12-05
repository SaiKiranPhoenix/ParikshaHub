#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = new Set(process.argv.slice(2));
const rootDir = path.resolve(import.meta.dirname, '..', '..');
const candidates = ['COMPLETION_BOARD.md', 'PRODUCT_COMPLETION_BOARD.md'];
const boardFile = candidates
  .map((f) => path.join(rootDir, f))
  .find((p) => fs.existsSync(p));

if (!boardFile) {
  console.error('Could not find COMPLETION_BOARD.md or PRODUCT_COMPLETION_BOARD.md');
  process.exit(1);
}

const content = fs.readFileSync(boardFile, 'utf8');
const lines = content.split(/\r?\n/);

const sectionRe = /^##\s+(.+)$/;
const subSectionRe = /^###\s+(.+)$/;
const taskRe = /^- \[( |x)\]\s+\*\*([A-Z0-9-]+)\*\*\s+\[(P[0-3])\]\s+(.+)$/;
const blockedOrPartialRe = /^\s*>\s*(BLOCKED|PARTIAL):/i;

let currentSection = 'Header';
const sections = new Map();
const tiers = {
  P0: { done: 0, total: 0 },
  P1: { done: 0, total: 0 },
  P2: { done: 0, total: 0 },
  P3: { done: 0, total: 0 }
};
const violations = [];
let lastTask = null;

for (let i = 0; i < lines.length; i++) {
  const line = lines[i];
  const secMatch = line.match(sectionRe);
  if (secMatch) {
    currentSection = secMatch[1].trim();
    lastTask = null;
    continue;
  }
  const subMatch = line.match(subSectionRe);
  if (subMatch) {
    lastTask = null;
    continue;
  }

  const taskMatch = line.match(taskRe);
  if (taskMatch) {
    const [, mark, id, tier] = taskMatch;
    const done = mark === 'x';
    if (!sections.has(currentSection)) {
      sections.set(currentSection, { done: 0, total: 0 });
    }
    const sec = sections.get(currentSection);
    sec.total += 1;
    if (done) sec.done += 1;

    tiers[tier].total += 1;
    if (done) tiers[tier].done += 1;

    lastTask = { id, done, lineNo: i + 1 };
    continue;
  }

  if (lastTask && blockedOrPartialRe.test(line)) {
    if (lastTask.done) {
      violations.push(
        `Line ${i + 1}: Task ${lastTask.id} (line ${lastTask.lineNo}) is ticked [x] but has a BLOCKED/PARTIAL note.`
      );
    }
  } else if (line.trim() === '' || line.startsWith('---')) {
    lastTask = null;
  }
}

const pct = (done, total) => (total === 0 ? '0.0%' : `${((done / total) * 100).toFixed(1)}%`);

let totalDone = 0;
let totalAll = 0;
const mdRows = [];

console.log(`\nParikshaHub Board Progress (${path.basename(boardFile)})\n${'='.repeat(72)}`);
for (const [name, stats] of sections.entries()) {
  totalDone += stats.done;
  totalAll += stats.total;
  const p = pct(stats.done, stats.total);
  console.log(`${name.padEnd(54)} ${String(stats.done).padStart(3)}/${String(stats.total).padEnd(3)} (${p.padStart(6)})`);
  mdRows.push(`| ${name} | ${stats.done} | ${stats.total} | ${p} |`);
}

console.log(`${'-'.repeat(72)}`);
console.log(`${'TOTAL'.padEnd(54)} ${String(totalDone).padStart(3)}/${String(totalAll).padEnd(3)} (${pct(totalDone, totalAll).padStart(6)})`);
mdRows.push(`| **TOTAL** | **${totalDone}** | **${totalAll}** | **${pct(totalDone, totalAll)}** |`);

console.log('\nBy Tier:');
for (const [tier, stats] of Object.entries(tiers)) {
  console.log(`  ${tier}: ${stats.done}/${stats.total} (${pct(stats.done, stats.total)})`);
}

if (args.has('--write')) {
  const marker = '## 35. PROGRESS DASHBOARD (agent: paste the output of `tools/board_progress` here before each commit)';
  const idx = content.indexOf(marker);
  if (idx !== -1) {
    const updatedSection = `${marker}\n\n| Section | Done | Total | % |\n|---|---|---|---|\n${mdRows.join('\n')}\n`;
    const newContent = content.slice(0, idx) + updatedSection;
    fs.writeFileSync(boardFile, newContent, 'utf8');
    console.log('\nUpdated Section 35 Progress Dashboard in COMPLETION_BOARD.md.');
  }
}

if (violations.length > 0) {
  console.error('\nBOARD INTEGRITY VIOLATIONS:');
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}
