#!/usr/bin/env node
import { runScenarios, type ScaleMode } from './scenarios.js';

function parseArgs(argv: string[]) {
  const args = [...argv];
  const cmd = args[0] === 'run' ? args.slice(1) : args;
  const selector = cmd[0] ?? 'all';
  let seed = 42;
  let scale: ScaleMode = 'small';
  let targetUrl: string | undefined;
  let json = false;

  for (let i = 1; i < cmd.length; i++) {
    const cur = cmd[i];
    if (cur === '--seed' && cmd[i + 1]) {
      seed = Number.parseInt(cmd[i + 1] ?? '42', 10);
      i += 1;
    } else if (cur === '--scale' && cmd[i + 1]) {
      scale = (cmd[i + 1] ?? 'small') as ScaleMode;
      i += 1;
    } else if (cur === '--target' && cmd[i + 1]) {
      targetUrl = cmd[i + 1];
      i += 1;
    } else if (cur === '--json') {
      json = true;
    }
  }

  return { selector, seed, scale, targetUrl, json };
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const report = await runScenarios(parsed.selector, {
    seed: parsed.seed,
    scale: parsed.scale,
    targetUrl: parsed.targetUrl
  });

  if (parsed.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `\nParikshaHub Scenario Runner (seed=${String(report.seed)}, scale=${report.scale})\n${'='.repeat(72)}`
    );
    for (const v of report.verdicts) {
      const tag = v.passed ? 'PASS' : 'FAIL';
      console.log(
        `[${tag}] ${v.id} [${v.tier}] ${v.title} (${String(v.durationMs)}ms)\n       -> ${v.detail}`
      );
    }
    console.log('-'.repeat(72));
    console.log(
      `Summary: ${String(report.verdicts.filter((v) => v.passed).length)}/${String(report.verdicts.length)} passed`
    );
  }

  if (!report.allPassed) {
    process.exit(1);
  }
}

void main();
