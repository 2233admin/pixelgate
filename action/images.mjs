// Push the screenshots worth a look (every snapshot that is not unchanged) to a branch, so
// the pull-request comment can show them. Images are a nice-to-have: any failure here is a
// warning, never a failed gate (fork pull requests, for one, get no `contents: write`).
import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GIT_TIMEOUT_MS = 60_000;

export function redact(s, token, auth) {
  let out = String(s);
  if (auth) out = out.split(auth).join('***');
  if (token) out = out.split(token).join('***');
  return out;
}

/** Resolve `relPath` strictly inside `root`; throws on path traversal or absolute paths. */
export function insideDir(root, relPath) {
  const base = path.resolve(root);
  const abs = path.resolve(base, relPath);
  const back = path.relative(base, abs);
  if (!back || back.startsWith('..') || path.isAbsolute(back)) {
    throw new Error(`Path escapes ${base}: ${relPath}`);
  }
  return abs;
}

/** Collect validated relative image paths for non-unchanged snapshots in `report`. */
export function collectImageFiles(outDir, report) {
  const files = new Set();
  for (const r of report.results ?? []) {
    if (r.status === 'unchanged') continue;
    for (const p of [r.baseline, r.current, r.diff]) {
      if (!p) continue;
      const abs = insideDir(outDir, p);
      if (existsSync(abs)) files.add(p);
    }
  }
  return files;
}

export function runImages(env = process.env) {
  const out = env.PG_OUT_ABS;
  const branch = env.PG_BRANCH;
  const prefix = env.PG_PREFIX;
  const token = env.PG_TOKEN ?? '';
  const repo = env.GITHUB_REPOSITORY;
  const server = env.GITHUB_SERVER_URL ?? 'https://github.com';
  const remoteOverride = env.PG_REMOTE;
  const auth = token ? `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` : '';

  let dir;
  try {
    const report = JSON.parse(readFileSync(path.join(out, 'report', 'report.json'), 'utf8'));
    const files = collectImageFiles(out, report);
    if (!files.size) {
      console.log('No screenshots to push.');
      return { pushed: 0 };
    }

    dir = mkdtempSync(path.join(env.RUNNER_TEMP ?? os.tmpdir(), 'pixelgate-images-'));
    const git = (...args) => {
      const fullArgs = auth ? ['-c', `http.extraheader=${auth}`, ...args] : args;
      return execFileSync('git', fullArgs, {
        cwd: dir,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: GIT_TIMEOUT_MS,
      })
        .toString()
        .trim();
    };
    const remote = remoteOverride || `${server}/${repo}.git`;
    const fetchBranch = () => {
      try {
        git('fetch', '-q', '--depth=1', remote, branch);
        return true;
      } catch {
        return false;
      }
    };

    git('init', '-q');
    git('config', 'user.name', 'github-actions[bot]');
    git('config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com');

    // Parallel jobs push to the same branch: on a race, reset cleanly to the latest remote tip,
    // copy this job's unique `prefix/` files fresh, commit, and retry (avoids shallow-clone rebase conflicts).
    for (let attempt = 1; ; attempt++) {
      if (fetchBranch()) {
        git('checkout', '-q', '-B', branch, 'FETCH_HEAD');
        git('clean', '-fdq');
      } else {
        git('checkout', '-q', '--orphan', branch);
        git('rm', '-rfq', '--ignore-unmatch', '.');
        git('clean', '-fdq');
      }
      const prefixRoot = insideDir(dir, prefix);
      for (const f of files) {
        const src = insideDir(out, f);
        const dest = insideDir(prefixRoot, f);
        mkdirSync(path.dirname(dest), { recursive: true });
        copyFileSync(src, dest);
      }
      git('add', '-A');
      git('commit', '-q', '-m', `pixelgate screenshots: ${prefix}`);
      try {
        git('push', '-q', remote, `HEAD:${branch}`);
        break;
      } catch (e) {
        if (attempt === 5) throw e;
      }
    }

    const sha = git('rev-parse', 'HEAD');
    const where = prefix.split('/').map(encodeURIComponent).join('/');
    const host = new URL(server).host;
    const base =
      host === 'github.com'
        ? `https://raw.githubusercontent.com/${repo}/${sha}/${where}`
        : `${server}/${repo}/raw/${sha}/${where}`;
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `base=${base}\n`);
    console.log(`Pushed ${files.size} screenshot(s) to ${branch} at ${sha.slice(0, 7)}.`);
    return { pushed: files.size, sha, base };
  } catch (e) {
    const msg = redact(e instanceof Error ? e.message : e, token, auth).split('\n')[0];
    console.log(`::warning title=pixelgate::Could not push screenshots to "${branch}" (${msg}). The comment will have no images.`);
    return { pushed: 0, warning: msg };
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) runImages();
