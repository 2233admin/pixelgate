import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'vitest';
import { commentMarker, runComment, shouldPostComment } from '../action/comment.mjs';
import { collectImageFiles, insideDir, redact, runImages } from '../action/images.mjs';
import { buildAcceptCommand, runActionRun, runActionSummary, safeArtifactSlug, shellQuote, splitArgs } from '../action/run.mjs';

const tmpBase = () => process.env.PIXELGATE_TEST_TMP ?? os.tmpdir();

describe('action/run.mjs: safe non-shell runner', () => {
  it('splitArgs parses quotes and escapes without executing shell metacharacters', () => {
    assert.deepEqual(splitArgs("npx --no -- pixelgate"), ['npx', '--no', '--', 'pixelgate']);
    assert.deepEqual(splitArgs("--only 'button--*' --config \"my dir/cfg.ts\""), ['--only', 'button--*', '--config', 'my dir/cfg.ts']);
    // Shell injection payloads stay inert literal arguments (no shell execution).
    assert.deepEqual(splitArgs("--only '$(touch /tmp/pwned)' ; rm -rf /"), ['--only', '$(touch /tmp/pwned)', ';', 'rm', '-rf', '/']);
    assert.throws(() => splitArgs("--only 'unterminated"), /Unterminated/);
  });

  it('safeArtifactSlug strips path separators and traversal segments', () => {
    assert.equal(safeArtifactSlug('pixelgate'), 'pixelgate');
    assert.equal(safeArtifactSlug('apps/web/../evil'), 'apps_web_.._evil');
    assert.equal(safeArtifactSlug('///'), 'pixelgate');
    assert.ok(!safeArtifactSlug('foo/bar').includes('/'));
  });

  it('shellQuote and buildAcceptCommand safely quote metacharacters', () => {
    assert.equal(shellQuote('simple-id_1'), 'simple-id_1');
    assert.equal(shellQuote("a'b $(id)"), `'a'\\''b $(id)'`);
    const cmd = buildAcceptCommand({
      wd: 'apps/my app',
      runId: '12345',
      repo: 'owner/repo',
      id: 'job $(evil)',
      cmdArgs: ['npx', '--no', '--', 'pixelgate'],
    });
    assert.match(cmd, /^cd 'apps\/my app' && /);
    assert.match(cmd, /-n 'job \$\(evil\)'/);
    assert.match(cmd, /npx --no -- pixelgate approve --from "\$d"$/);
  });

  it('runActionRun invokes spawn with shell:false and writes GITHUB_OUTPUT', async () => {
    const dir = await mkdtemp(path.join(tmpBase(), 'pg-act-run-'));
    try {
      const outDir = path.join(dir, '.pixelgate');
      await mkdir(path.join(outDir, 'report'), { recursive: true });
      await writeFile(path.join(outDir, 'report', 'report.json'), '{}');
      const ghOut = path.join(dir, 'github_output');
      await writeFile(ghOut, '');

      let captured: { cmd: string; args: string[]; opts: { shell?: boolean } } | undefined;
      const fakeSpawn = (cmd: string, args: string[], opts: { shell?: boolean }) => {
        captured = { cmd, args, opts };
        return { status: 1 };
      };
      const res = runActionRun(
        {
          PG_COMMAND: 'npx --no -- pixelgate',
          PG_ARGS: "--only 'home*'",
          PG_OUT: outDir,
          GITHUB_OUTPUT: ghOut,
        },
        fakeSpawn as unknown as typeof import('node:child_process').spawnSync,
      );
      assert.equal(res.result, 'fail');
      assert.equal(captured!.cmd, 'npx');
      assert.deepEqual(captured!.args, ['--no', '--', 'pixelgate', 'run', '--ci', '--only', 'home*']);
      assert.equal(captured!.opts.shell, false);
      const outText = await readFile(ghOut, 'utf8');
      assert.match(outText, /^result=fail$/m);
      assert.match(outText, /^report=true$/m);
      assert.match(outText, new RegExp(`^out=${path.resolve(outDir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('runActionSummary handles artifact-name with slashes safely without shell eval', async () => {
    const dir = await mkdtemp(path.join(tmpBase(), 'pg-act-sum-'));
    try {
      const ghOut = path.join(dir, 'gh_out');
      const ghSum = path.join(dir, 'gh_sum');
      await writeFile(ghOut, '');
      await writeFile(ghSum, '');
      const fakeSpawn = (_cmd: string, args: string[], opts: { shell?: boolean }) => {
        assert.equal(opts.shell, false);
        assert.ok(args.includes('summary'));
        assert.ok(args.includes('web/desktop'));
        return { status: 0, stdout: '<!-- web/desktop -->\n### pixelgate: passed\n' };
      };
      const { file } = runActionSummary(
        {
          PG_COMMAND: 'npx --no -- pixelgate',
          PG_OUT: '.pixelgate',
          PG_ID: 'web/desktop',
          PG_WD: '.',
          GITHUB_SERVER_URL: 'https://github.com',
          GITHUB_REPOSITORY: 'owner/repo',
          GITHUB_RUN_ID: '42',
          RUNNER_TEMP: dir,
          GITHUB_OUTPUT: ghOut,
          GITHUB_STEP_SUMMARY: ghSum,
        },
        fakeSpawn as unknown as typeof import('node:child_process').spawnSync,
      );
      assert.equal(path.dirname(file), dir);
      assert.equal(path.basename(file), 'pixelgate-web_desktop.md');
      assert.equal(existsSync(file), true);
      assert.match(await readFile(ghSum, 'utf8'), /pixelgate: passed/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('action/images.mjs: redaction, path safety, and conflict-free concurrent pushes', () => {
  it('redact does not corrupt strings when token or auth is empty', () => {
    assert.equal(redact('fatal: remote error', '', ''), 'fatal: remote error');
    assert.equal(redact('token=ghp_12345 hdr=AUTH', 'ghp_12345', 'AUTH'), 'token=*** hdr=***');
  });

  it('insideDir and collectImageFiles reject path traversal in report.json', async () => {
    const dir = await mkdtemp(path.join(tmpBase(), 'pg-act-img-'));
    try {
      assert.throws(() => insideDir(dir, '../etc/passwd'), /escapes/);
      assert.throws(() => insideDir(dir, '/etc/passwd'), /escapes/);
      assert.throws(
        () =>
          collectImageFiles(dir, {
            results: [{ status: 'changed', current: '../secret.png' }],
          }),
        /escapes/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('pushes two sequential/racing jobs to the same orphan branch without shallow-rebase conflict and cleans temp dir', async () => {
    const dir = await mkdtemp(path.join(tmpBase(), 'pg-act-git-'));
    try {
      const bare = path.join(dir, 'remote.git');
      const runnerTmp = path.join(dir, 'runner-tmp');
      await mkdir(bare, { recursive: true });
      await mkdir(runnerTmp, { recursive: true });
      execFileSync('git', ['init', '--bare', '-q', bare]);

      const makeJobOut = async (jobName: string, fileName: string, content: string) => {
        const out = path.join(dir, jobName);
        await mkdir(path.join(out, 'report'), { recursive: true });
        await mkdir(path.join(out, 'current', 'desktop'), { recursive: true });
        await writeFile(path.join(out, 'current', 'desktop', fileName), content);
        await writeFile(
          path.join(out, 'report', 'report.json'),
          JSON.stringify({ results: [{ status: 'changed', current: `current/desktop/${fileName}` }] }),
        );
        return out;
      };

      const out1 = await makeJobOut('job1', 'a.png', 'img-a');
      const out2 = await makeJobOut('job2', 'b.png', 'img-b');
      const ghOut = path.join(dir, 'gh_out');
      await writeFile(ghOut, '');

      const r1 = runImages({
        PG_OUT_ABS: out1,
        PG_BRANCH: 'pixelgate-images',
        PG_PREFIX: 'runs/100-1-job1',
        PG_TOKEN: '',
        PG_REMOTE: bare,
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_OUTPUT: ghOut,
        RUNNER_TEMP: runnerTmp,
      });
      assert.equal(r1.pushed, 1);

      const r2 = runImages({
        PG_OUT_ABS: out2,
        PG_BRANCH: 'pixelgate-images',
        PG_PREFIX: 'runs/100-1-job2',
        PG_TOKEN: '',
        PG_REMOTE: bare,
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_OUTPUT: ghOut,
        RUNNER_TEMP: runnerTmp,
      });
      assert.equal(r2.pushed, 1);

      // Both jobs' directories exist in the tip commit of pixelgate-images.
      const tree = execFileSync('git', ['--git-dir', bare, 'ls-tree', '-r', '--name-only', 'pixelgate-images'], {
        encoding: 'utf8',
      });
      assert.match(tree, /runs\/100-1-job1\/current\/desktop\/a\.png/);
      assert.match(tree, /runs\/100-1-job2\/current\/desktop\/b\.png/);

      // Temp directories were cleaned up in finally.
      const { readdir } = await import('node:fs/promises');
      assert.deepEqual(await readdir(runnerTmp), []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('action/comment.mjs: pass-silence contract, timeout signal, and token redaction', () => {
  it('shouldPostComment posts nothing on pass with no earlier comment, even if body has a status table', () => {
    assert.equal(shouldPostComment('pass', false), false);
    assert.equal(shouldPostComment('pass', true), true);
    assert.equal(shouldPostComment('fail', false), true);
    assert.equal(shouldPostComment('error', false), true);
  });

  it('runComment skips posting on pass without earlier comment, updates own comment, ignores others, and passes AbortSignal', async () => {
    const dir = await mkdtemp(path.join(tmpBase(), 'pg-act-cmt-'));
    try {
      const bodyFile = path.join(dir, 'body.md');
      const marker = commentMarker('job1');
      await writeFile(bodyFile, `${marker}\n### pixelgate: passed\n\n| Status | Snapshot | Target | Detail |\n| --- | --- | --- | --- |\n| removed | \`old\` | \`t\` | removed |\n`);

      let sawSignal = false;
      const calls: Array<{ method: string; url: string }> = [];
      const mockFetch = async (url: string, init: { method?: string; signal?: AbortSignal }) => {
        if (init.signal) sawSignal = true;
        calls.push({ method: init.method ?? 'GET', url });
        if (url.endsWith('/user')) return new Response(JSON.stringify({ login: 'github-actions[bot]' }), { status: 200 });
        if (url.includes('/comments?')) {
          return new Response(JSON.stringify([{ id: 1, user: { login: 'other-user' }, body: `${marker}\nspoofed` }]), { status: 200 });
        }
        return new Response(JSON.stringify({ html_url: 'https://github.com/o/r/pull/1#issuecomment-99' }), { status: 200 });
      };

      const envBase = {
        GITHUB_API_URL: 'https://api.example.test',
        GITHUB_REPOSITORY: 'o/r',
        PG_PR: '1',
        PG_ID: 'job1',
        PG_BODY_FILE: bodyFile,
        PG_TOKEN: 'super_secret_token',
      };

      // Passing run + no own earlier comment -> skips posting even though body contains "| Status |".
      const rPass = await runComment({ ...envBase, PG_RESULT: 'pass' }, mockFetch as unknown as typeof fetch);
      assert.equal(rPass.action, 'skipped');
      assert.equal(sawSignal, true);
      assert.ok(!calls.some((c) => c.method === 'POST' || c.method === 'PATCH'));

      // Failing run -> posts a new comment (does not hijack other-user's comment).
      const rFail = await runComment({ ...envBase, PG_RESULT: 'fail' }, mockFetch as unknown as typeof fetch);
      assert.equal(rFail.action, 'created');
      assert.ok(calls.some((c) => c.method === 'POST'));

      // Redacts token if API throws an error containing the token.
      const failingFetch = async () => {
        throw new Error('network failed with super_secret_token in trace');
      };
      const rErr = await runComment({ ...envBase, PG_RESULT: 'fail' }, failingFetch as unknown as typeof fetch);
      assert.equal(rErr.action, 'warning');
      assert.ok(!rErr.warning!.includes('super_secret_token'));
      assert.ok(rErr.warning!.includes('***'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
