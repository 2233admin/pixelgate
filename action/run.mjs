// Safe runner for the pixelgate GitHub Action (replaces shell `eval`).
// Parses `PG_COMMAND` and `PG_ARGS` into argument vectors without shell evaluation,
// executes the CLI directly via spawnSync (shell: false), and writes GitHub Action outputs.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Split a POSIX-like command string into an argv array without executing shell
 * metacharacters (`$(...)`, backticks, pipes, redirects, semicolons).
 * Supports single quotes, double quotes, and backslash escaping.
 */
export function splitArgs(input) {
  const s = String(input ?? '');
  const args = [];
  let cur = '';
  let inToken = false;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < s.length && ['"', '\\', '$', '`'].includes(s[i + 1])) {
        cur += s[++i];
      } else {
        cur += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        args.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    inToken = true;
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '\\' && i + 1 < s.length) {
      cur += s[++i];
    } else {
      cur += ch;
    }
  }
  if (quote !== null) throw new Error(`Unterminated ${quote} quote in command/args`);
  if (inToken) args.push(cur);
  return args;
}

/** Single-quote a token for POSIX sh display (e.g., accept command in PR comments). */
export function shellQuote(arg) {
  const s = String(arg);
  if (/^[a-zA-Z0-9._/:=@+-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** Safe single-component filename slug for temp summary files (prevents `/` or `..` traversal). */
export function safeArtifactSlug(id) {
  return String(id || 'pixelgate').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'pixelgate';
}

export function buildAcceptCommand({ wd, runId, repo, id, cmdArgs }) {
  const cdPrefix = wd && wd !== '.' ? `cd ${shellQuote(wd)} && ` : '';
  const quotedCmd = cmdArgs.map(shellQuote).join(' ');
  return `${cdPrefix}d=$(mktemp -d) && gh run download ${shellQuote(runId)} -R ${shellQuote(repo)} -n ${shellQuote(id)} -D "$d" && ${quotedCmd} approve --from "$d"`;
}

export function runActionRun(env = process.env, spawn = spawnSync) {
  const cmdArgs = splitArgs(env.PG_COMMAND || 'npx --no -- pixelgate');
  if (!cmdArgs.length) throw new Error('PG_COMMAND is empty');
  const extraArgs = splitArgs(env.PG_ARGS || '');
  const out = env.PG_OUT || '.pixelgate';
  const r = spawn(cmdArgs[0], [...cmdArgs.slice(1), 'run', '--ci', ...extraArgs], {
    stdio: 'inherit',
    shell: false,
  });
  const code = r.error ? 2 : (r.status ?? 2);
  const result = code === 0 ? 'pass' : code === 1 ? 'fail' : 'error';
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `result=${result}\n`);
    if (existsSync(path.join(out, 'report', 'report.json'))) {
      appendFileSync(env.GITHUB_OUTPUT, `report=true\nout=${path.resolve(out)}\n`);
    }
  }
  return { code, result };
}

export function runActionSummary(env = process.env, spawn = spawnSync) {
  const cmdArgs = splitArgs(env.PG_COMMAND || 'npx --no -- pixelgate');
  if (!cmdArgs.length) throw new Error('PG_COMMAND is empty');
  const out = env.PG_OUT || '.pixelgate';
  const id = env.PG_ID || 'pixelgate';
  const server = env.GITHUB_SERVER_URL || 'https://github.com';
  const repo = env.GITHUB_REPOSITORY || '';
  const runId = env.GITHUB_RUN_ID || '';
  const runUrl = `${server}/${repo}/actions/runs/${runId}`;
  const accept = buildAcceptCommand({ wd: env.PG_WD || '.', runId, repo, id, cmdArgs });

  const args = ['summary', '--out-dir', out, '--id', id, '--run-url', runUrl, '--accept-command', accept];
  if (env.PG_ARTIFACT_URL) args.push('--report-url', env.PG_ARTIFACT_URL);
  if (env.PG_IMAGE_BASE) args.push('--image-base', env.PG_IMAGE_BASE);

  const r = spawn(cmdArgs[0], [...cmdArgs.slice(1), ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    shell: false,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`pixelgate summary exited with code ${r.status}`);

  const file = path.join(env.RUNNER_TEMP || os.tmpdir(), `pixelgate-${safeArtifactSlug(id)}.md`);
  writeFileSync(file, r.stdout ?? '');
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, r.stdout ?? '');
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `file=${file}\n`);
  return { file, markdown: r.stdout ?? '' };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const mode = process.argv[2];
  if (mode === 'run') runActionRun();
  else if (mode === 'summary') runActionSummary();
  else {
    console.error(`Usage: node action/run.mjs <run|summary>`);
    process.exit(2);
  }
}
