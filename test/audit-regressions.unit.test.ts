import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FullConfig, FullResult, TestCase, TestResult } from '@playwright/test/reporter';
import { describe, it } from 'vitest';
import { createMatcher, pngCodec, ssimComparator, type DecodedImage } from '../src/compare.js';
import { parseViewport, resolveConfig } from '../src/config.js';
import { resolveEngine } from '../src/engine.js';
import { renderHtml } from '../src/html.js';
import PixelgatePlaywrightReporter from '../src/playwright-reporter.js';
import { approve, buildReport, readReport, reportDir, writeReport, type SnapshotResult } from '../src/report.js';
import { collectSnaps } from '../src/run.js';
import { fetchStorybookPages } from '../src/storybook.js';
import { classify, PixelgateReporter, pixelgateScreenshots } from '../src/vitest.js';

const tmpBase = () => process.env.PIXELGATE_TEST_TMP ?? os.tmpdir();
const cliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const runCli = (args: string[], cwd?: string) =>
  spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: 'utf8', timeout: 30_000 });

function solid(width: number, height: number, rgba: [number, number, number, number]): DecodedImage {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = rgba[0];
    data[i + 1] = rgba[1];
    data[i + 2] = rgba[2];
    data[i + 3] = rgba[3];
  }
  return { width, height, data };
}

describe('P0/P1 config validation regressions', () => {
  const base = { pages: [{ name: 'home', url: 'http://example.test/' }] };

  it('rejects safeName collisions in pages (a/b vs a_b)', () => {
    assert.throws(
      () =>
        resolveConfig(
          {
            pages: [
              { name: 'a/b', url: 'http://example.test/1' },
              { name: 'a_b', url: 'http://example.test/2' },
            ],
          },
          '/tmp',
        ),
      /Duplicate snapshot file name "a_b"/,
    );
  });

  it('rejects NaN / non-positive / non-integer concurrency, NaN threshold/maxDiffPixelRatio, 0x0 viewport, bad fixedTime', () => {
    for (const bad of [NaN, 0, -1, 1.5, Infinity]) {
      assert.throws(() => resolveConfig({ ...base, concurrency: bad }, '/tmp'), /concurrency/);
    }
    assert.throws(() => resolveConfig({ ...base, threshold: NaN }, '/tmp'), /threshold/);
    assert.throws(() => resolveConfig({ ...base, maxDiffPixelRatio: NaN }, '/tmp'), /maxDiffPixelRatio/);
    assert.throws(() => resolveConfig({ ...base, maxDiffPixelRatio: 1.5 }, '/tmp'), /maxDiffPixelRatio/);
    assert.throws(() => parseViewport('0x720'), /positive/);
    assert.throws(() => parseViewport('1280x0'), /positive/);
    assert.throws(() => resolveConfig({ ...base, timeoutMs: 0 }, '/tmp'), /timeoutMs/);
    assert.throws(() => resolveConfig({ ...base, stabilize: { fixedTime: 'not-a-date' } }, '/tmp'), /fixedTime/);
    assert.throws(() => resolveConfig({ ...base, stabilize: { waitMs: -10 } }, '/tmp'), /waitMs/);
    assert.throws(() => resolveConfig({ ...base, targets: { a: { deviceScaleFactor: 0 } } }, '/tmp'), /deviceScaleFactor/);
    assert.throws(
      () => resolveConfig({ ...base, checks: { a11y: { tags: [123 as unknown as string] } } }, '/tmp'),
      /a11y\.tags/,
    );
  });

  it('rejects unsafe target names containing path separators or traversal', () => {
    for (const bad of ['', '  ', '.', '..', '../evil', 'a/b', 'a\\b']) {
      assert.throws(() => resolveConfig({ ...base, targets: { [bad]: {} } }, '/tmp'), /invalid target name/);
    }
  });

  it('forwards top-level maxDiffPixelRatio to ssim when explicitly set, while explicit comparator options win', () => {
    const c1 = resolveConfig({ ...base, comparator: 'ssim', maxDiffPixelRatio: 0.05 }, '/tmp');
    assert.deepEqual(c1.comparator.options, { maxDiffPixelRatio: 0.05 });
    const c2 = resolveConfig(
      { ...base, comparator: { name: 'ssim', options: { minSimilarity: 0.9, maxDiffPixelRatio: 0.01 } }, maxDiffPixelRatio: 0.2 },
      '/tmp',
    );
    assert.deepEqual(c2.comparator.options, { minSimilarity: 0.9, maxDiffPixelRatio: 0.01 });
  });
});

describe('P0 SSIM & matcher regressions', () => {
  it('ssimComparator detects differences on tiny images (< windowSize 11px) instead of silently passing', async () => {
    for (const [w, h] of [
      [5, 5],
      [2, 2],
      [1, 1],
      [12, 3],
    ]) {
      const a = solid(w, h, [255, 255, 255, 255]);
      const b = solid(w, h, [0, 0, 0, 255]);
      const res = await ssimComparator(a, b, { createDiff: true });
      assert.equal(res.pass, false, `expected ${w}x${h} white vs black to fail SSIM`);
      assert.ok(res.diffPixels > 0);
      assert.equal(res.diff?.width, w);
      assert.equal(res.diff?.height, h);
    }
  });

  it('ssimComparator detects alpha-channel-only differences', async () => {
    const opaqueBlack = solid(20, 20, [0, 0, 0, 255]);
    const transparent = solid(20, 20, [0, 0, 0, 0]);
    const res = await ssimComparator(opaqueBlack, transparent, { createDiff: true });
    assert.equal(res.pass, false, 'opaque black vs transparent must fail SSIM');
    assert.ok(res.diffPixels > 0);
  });

  it('createMatcher().compare() preserves decoded width/height even when custom comparator returns diff: null', async () => {
    const matcher = createMatcher({
      comparator: () => ({ pass: true, diffPixels: 0, diffRatio: 0, sizeChanged: false, diff: null, message: null }),
    });
    const buf = pngCodec.encode(solid(16, 12, [10, 20, 30, 255]));
    const res = await matcher.compare(buf, buf);
    assert.equal(res.width, 16);
    assert.equal(res.height, 12);
    assert.equal(res.diffPng, null);
  });
});

describe('P0 report.approve() and html.ts regressions', () => {
  it('approve() fails closed when source screenshot is missing and clears stale diff fields on valid approve', async () => {
    const outDir = await mkdtemp(path.join(tmpBase(), 'pg-approve-reg-'));
    try {
      const o = { outDir };
      const badRow: SnapshotResult = {
        target: 'desktop',
        name: 'missing-cur',
        status: 'changed',
        baseline: 'baseline/desktop/missing-cur.png',
        current: 'current/desktop/missing-cur.png',
        diff: 'diff/desktop/missing-cur.png',
        diffPixels: 42,
        diffRatio: 0.25,
        sizeChanged: true,
        message: 'Size changed',
      };
      await writeReport(o, buildReport([badRow], ['changed']));
      await assert.rejects(() => approve(o), /source file missing/);
      // Report remains unchanged because approve failed closed.
      assert.equal((await readReport(o)).results[0]!.status, 'changed');

      // Now place the real file and approve: stale diff fields must be cleared.
      await mkdir(path.join(outDir, 'current', 'desktop'), { recursive: true });
      await writeFile(path.join(outDir, 'current', 'desktop', 'missing-cur.png'), 'png-bytes');
      const done = await approve(o);
      assert.equal(done.length, 1);
      const after = (await readReport(o)).results[0]!;
      assert.equal(after.status, 'unchanged');
      assert.equal(after.current, undefined);
      assert.equal(after.diff, undefined);
      assert.equal(after.diffPixels, undefined);
      assert.equal(after.diffRatio, undefined);
      assert.equal(after.sizeChanged, undefined);
      assert.equal(after.message, undefined);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it('approve() blocks target traversal escaping baseline/ directory', async () => {
    const outDir = await mkdtemp(path.join(tmpBase(), 'pg-approve-esc-'));
    try {
      const o = { outDir };
      await mkdir(path.join(outDir, 'current', 't'), { recursive: true });
      await writeFile(path.join(outDir, 'current', 't', 'a.png'), 'x');
      await writeReport(
        o,
        buildReport([{ target: '../escape', name: 'a', status: 'changed', current: 'current/t/a.png' }], ['changed']),
      );
      await assert.rejects(() => approve(o), /escapes/);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it('renderHtml encodes path segments and includes added in Needs review when added is in failOn', () => {
    const report = buildReport(
      [{ target: 't', name: 'a#b', status: 'added', current: 'current/t/a#b.png' }],
      ['changed', 'error', 'added'],
    );
    const html = renderHtml(report);
    assert.match(html, /encodeURIComponent/);
    assert.match(html, /report\.failOn\.includes\('added'\)/);
  });
});

describe('P1 storybook, collectSnaps, engine, vitest, playwright-reporter, and CLI regressions', () => {
  it('fetchStorybookPages falls back to stories.json when index.json returns HTML 200, and collectSnaps catches cross-source collisions', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/index.json') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><html><body>SPA fallback</body></html>');
        return;
      }
      if (req.url === '/stories.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ stories: { 'btn--primary': { id: 'btn--primary', type: 'story' } } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}`;
    try {
      const stories = await fetchStorybookPages({ url }, 5_000);
      assert.equal(stories.length, 1);
      assert.equal(stories[0]!.name, 'btn--primary');

      const cfg = resolveConfig(
        {
          pages: [{ name: 'btn--primary', url: `${url}/home` }],
          storybook: { url },
        },
        '/tmp',
      );
      await assert.rejects(() => collectSnaps(cfg), /Duplicate snapshot file name "btn--primary"/);
    } finally {
      server.close();
    }
  });

  it('resolveEngine rejects directory paths passed as engine binary', async () => {
    const dir = await mkdtemp(path.join(tmpBase(), 'pg-eng-dir-'));
    try {
      await assert.rejects(() => resolveEngine({ engine: dir }), /not a file/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('vitest adapter respects data.ext and clears stale report/ on 0-snapshot runs', async () => {
    const dir = await mkdtemp(path.join(tmpBase(), 'pg-vitest-ext-'));
    try {
      const hooks = pixelgateScreenshots({ outDir: '.pixelgate', platformSpecific: false });
      const basePath = hooks.resolveScreenshotPath({
        arg: 'hero',
        ext: '.jpg',
        root: dir,
        browserName: 'chromium',
        platform: 'linux',
        testFileDirectory: 'src',
        testFileName: 'App.test.ts',
      });
      assert.ok(basePath.endsWith('src_App.test.ts_hero.jpg'), basePath);
      const curPath = hooks.resolveDiffPath({
        arg: 'hero-actual',
        ext: '.jpg',
        root: dir,
        browserName: 'chromium',
        platform: 'linux',
        testFileDirectory: 'src',
        testFileName: 'App.test.ts',
      });
      assert.ok(curPath.endsWith('src_App.test.ts_hero.jpg'), curPath);

      await mkdir(path.dirname(basePath), { recursive: true });
      await writeFile(basePath, 'jpg-bytes');
      const row = await classify({
        outDir: path.join(dir, '.pixelgate'),
        target: 'chromium',
        name: 'src/App.test.ts/hero',
        ext: '.jpg',
        baselineExisted: true,
      });
      assert.equal(row.status, 'unchanged');
      assert.equal(row.baseline, 'baseline/chromium/src_App.test.ts_hero.jpg');

      // Stale report cleared on test run start when 0 snapshots run.
      const rep = new PixelgateReporter({ outDir: '.pixelgate' });
      rep.onInit({ config: { root: dir } } as unknown as import('vitest/node').Vitest);
      await writeReport({ outDir: path.join(dir, '.pixelgate') }, buildReport([row], ['changed']));
      assert.equal(existsSync(path.join(reportDir({ outDir: path.join(dir, '.pixelgate') }), 'report.json')), true);
      await rep.onTestRunStart();
      await rep.onTestRunEnd();
      assert.equal(existsSync(path.join(reportDir({ outDir: path.join(dir, '.pixelgate') }), 'report.json')), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('playwright reporter clears resolved clashes after test retry and clears stale report/ on 0-snapshot runs', async () => {
    const outDir = await mkdtemp(path.join(tmpBase(), 'pg-pw-retry-'));
    try {
      const rep = new PixelgatePlaywrightReporter();
      await writeReport({ outDir }, buildReport([], ['changed']));
      rep.onBegin({
        projects: [{ use: { pixelgateOptions: { outDir } } }],
        configFile: path.join(outDir, 'playwright.config.ts'),
      } as unknown as FullConfig);
      assert.equal(existsSync(path.join(reportDir({ outDir }), 'report.json')), false);

      const att = (name: string) => ({
        name: 'pixelgate-result',
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify({ outDir, failOn: ['changed', 'error'], result: { target: 'desktop', name, status: 'unchanged' } })),
      });
      const tc = (id: string) => ({ id, titlePath: () => ['', 'a.spec.ts', id] }) as unknown as TestCase;

      // Attempt 1: t1 and t2 both claim "shared".
      rep.onTestEnd(tc('t1'), { attachments: [att('shared')] } as unknown as TestResult);
      rep.onTestEnd(tc('t2'), { attachments: [att('shared')] } as unknown as TestResult);
      // Retry of t2 uses "unique" instead -> clash is resolved!
      rep.onTestEnd(tc('t2'), { attachments: [att('unique')] } as unknown as TestResult);

      const res = await rep.onEnd({ status: 'passed' } as FullResult);
      assert.equal(res, undefined);
      const report = await readReport({ outDir });
      assert.equal(report.failed, false);
      assert.equal(report.summary.error, 0);
      assert.equal(report.summary.unchanged, 2);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it('CLI rejects invalid cross-subcommand flags with exit code 2', () => {
    assert.equal(runCli(['run', '--out-dir', 'foo']).status, 2);
    assert.equal(runCli(['run', '--prune']).status, 2);
    assert.equal(runCli(['approve', '--ci']).status, 2);
    assert.equal(runCli(['skill', '--dir', 'foo']).status, 2);
    assert.equal(runCli(['--unknown-flag']).status, 2);
  });
});
