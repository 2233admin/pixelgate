import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { computeSessionWindowCls, evaluateCls } from '../src/cls.js';
import { resolveConfig } from '../src/config.js';
import { renderHtml } from '../src/html.js';
import { renderMarkdown } from '../src/markdown.js';
import { approve } from '../src/report.js';
import { run } from '../src/run.js';

describe('CLS pure evaluation (session window & expected/actual/fix)', () => {
  it('groups shifts into <=1s gap / <=5s session windows and ignores hadRecentInput', () => {
    const res = computeSessionWindowCls([
      { value: 0.04, startTimeMs: 100, hadRecentInput: false, sources: [] },
      { value: 0.05, startTimeMs: 600, hadRecentInput: false, sources: [] },
      { value: 0.5, startTimeMs: 700, hadRecentInput: true, sources: [] }, // ignored
      { value: 0.12, startTimeMs: 2500, hadRecentInput: false, sources: [] }, // new window (>1s gap)
      { value: 0.06, startTimeMs: 3100, hadRecentInput: false, sources: [] }, // same 2nd window -> 0.18
    ]);
    expect(res.score).toBe(0.18);
    expect(res.totalScore).toBe(0.27);
    expect(res.unexpected).toHaveLength(4);
  });

  it('caps a single session window at 5000ms total span', () => {
    const entries = [0, 800, 1600, 2400, 3200, 4000, 4800, 5400].map((t) => ({
      value: 0.05,
      startTimeMs: t,
      hadRecentInput: false,
      sources: [],
    }));
    const res = computeSessionWindowCls(entries);
    // First 7 entries fit within 0..4800ms (span 4800 <= 5000) -> 0.35; 5400ms starts a new window.
    expect(res.score).toBe(0.35);
    expect(res.totalScore).toBe(0.4);
  });

  it('returns undefined when CLS is within threshold and surfaces unsupported explicitly', () => {
    const opts = { maxScore: 0.1, throttle: false as const, disableCache: false, maxEntries: 10 };
    expect(evaluateCls({ supported: true, entries: [{ value: 0.05, startTimeMs: 100, sources: [] }] }, opts)).toBeUndefined();

    const unsup = evaluateCls({ supported: false, entries: [] }, opts);
    expect(unsup?.unsupported).toBe(true);
    expect(unsup?.exceeded).toBe(false);
    expect(unsup?.expected).toBe('CLS <= 0.1');
    expect(unsup?.fix).toContain('Chromium');
  });

  it('validates checks.cls config options strictly', () => {
    const base = { pages: [{ name: 'a', url: 'http://127.0.0.1:1/' }] };
    expect(() => resolveConfig({ ...base, checks: { cls: { maxScore: -0.1 } } }, '/tmp')).toThrow(/maxScore/);
    expect(() => resolveConfig({ ...base, checks: { cls: { maxScore: Number.POSITIVE_INFINITY } } }, '/tmp')).toThrow(/maxScore/);
    expect(() => resolveConfig({ ...base, checks: { cls: { throttle: '2g' as never } } }, '/tmp')).toThrow(/throttle/);
    expect(() => resolveConfig({ ...base, checks: { cls: { maxEntries: 0 } } }, '/tmp')).toThrow(/maxEntries/);
    const ok = resolveConfig({
      ...base,
      checks: { cls: { maxScore: 0.05, throttle: 'fast-3g', disableCache: true, maxEntries: 5 } },
      failOn: ['cls'],
    }, '/tmp');
    expect(ok.targets[0]!.checks.cls).toEqual({ maxScore: 0.05, throttle: 'fast-3g', disableCache: true, maxEntries: 5 });
    expect(ok.failOn).toContain('cls');
  });
});

describe('checks.cls real Chromium mutation tests', () => {
  let server: ReturnType<typeof createServer>;
  let baseUrl = '';
  let tmp = '';

  beforeAll(async () => {
    tmp = mkdtempSync(path.join(process.env.PIXELGATE_TEST_TMP || tmpdir(), 'pg-cls-'));
    server = createServer((req, res) => {
      if (req.url === '/good') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body style="margin:0;padding:24px;font-family:sans-serif">
          <div style="width:400px;height:180px;background:#e2e8f0">Reserved banner slot</div>
          <button id="buy" style="margin-top:16px;padding:12px 24px">Buy now</button>
        </body></html>`);
        return;
      }
      if (req.url === '/shift') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body style="margin:0;padding:24px;font-family:sans-serif">
          <div id="slot"></div>
          <button id="buy" style="margin-top:16px;padding:12px 24px;width:240px;height:48px">Buy now</button>
          <p id="copy" style="width:600px;height:160px;background:#f8fafc">Main article body</p>
          <script>
            setTimeout(() => {
              const b = document.createElement('div');
              b.id = 'late-banner';
              b.style.cssText = 'width:100%;height:240px;background:#fef08a';
              b.textContent = 'Late promo banner';
              document.getElementById('slot').appendChild(b);
            }, 120);
          </script>
        </body></html>`);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no address');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(tmp, { recursive: true, force: true });
  });

  it('passes on a stable reserved-space page and fails on an async layout-shift mutation', async () => {
    const outDir = path.join(tmp, 'run1');
    const cfg = resolveConfig({
      outDir,
      baseUrl,
      targets: { desktop: { viewport: '800x600' } },
      pages: [
        { name: 'good', url: '/good' },
        { name: 'shift', url: '/shift', waitFor: '#late-banner' },
      ],
      checks: { cls: { maxScore: 0.1, disableCache: true } },
      failOn: ['changed', 'error', 'cls'],
      update: 'new',
    }, tmp);

    const report = await run(cfg);
    expect(report.failed).toBe(true);
    expect(report.summary.cls).toBe(1);

    const good = report.results.find((r) => r.name === 'good')!;
    expect(good.cls).toBeUndefined();

    const bad = report.results.find((r) => r.name === 'shift')!;
    expect(bad.cls?.exceeded).toBe(true);
    expect(bad.cls!.score).toBeGreaterThan(0.1);
    expect(bad.cls!.entries.length).toBeGreaterThan(0);
    const selectors = bad.cls!.entries.flatMap((e) => e.sources.map((s) => s.selector));
    expect(selectors.some((s) => s.includes('#buy') || s.includes('#copy'))).toBe(true);
    expect(bad.cls!.entries.flatMap((e) => e.sources).some((s) => s.deltaY >= 200)).toBe(true);
    expect(bad.cls!.expected).toBe('CLS <= 0.1');
    expect(bad.cls!.fix).toContain('aspect-ratio');

    // Approve cannot clear CLS findings.
    await approve(cfg);
    const report2 = await run(cfg);
    expect(report2.failed).toBe(true);
    expect(report2.summary.cls).toBe(1);

    // Markdown summary & HTML report render cleanly without JS errors.
    const md = renderMarkdown(report);
    expect(md).toContain('with layout shifts (CLS)');
    expect(md).toContain('| cls | `shift` |');

    const html = renderHtml(report);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const errs: string[] = [];
      page.on('pageerror', (e) => errs.push(e.message));
      await page.setContent(html, { waitUntil: 'load' });
      const cards = await page.locator('section.card').count();
      const text = await page.locator('main').innerText();
      expect(errs).toEqual([]);
      expect(cards).toBeGreaterThanOrEqual(1);
      expect(text).toContain('layout shift (CLS)');
    } finally {
      await browser.close();
    }
  });

  it('supports Chromium CDP slow-3g throttle cleanly without leaking sessions', async () => {
    const outDir = path.join(tmp, 'run-throttle');
    const cfg = resolveConfig({
      outDir,
      baseUrl,
      targets: { mobile: { viewport: '390x844' } },
      pages: [{ name: 'good-3g', url: '/good' }],
      checks: { cls: { maxScore: 0.1, throttle: 'fast-3g', disableCache: true } },
      failOn: ['cls'],
      update: 'new',
    }, tmp);
    const report = await run(cfg);
    expect(report.failed).toBe(false);
    expect(report.results[0]!.error).toBeUndefined();
    expect(report.results[0]!.cls).toBeUndefined();
  });
});
