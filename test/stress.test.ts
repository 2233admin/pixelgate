import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveConfig } from '../src/config.js';
import { renderHtml } from '../src/html.js';
import { renderMarkdown } from '../src/markdown.js';
import { run } from '../src/run.js';
import { evaluateStressDiff, stressTransformText } from '../src/stress.js';

describe('stress pure helpers (worst-case + CJK 2.5x inflation)', () => {
  it('expands Chinese labels >= 2.5x, inflates numbers, and replaces emails with unbreakable addresses', () => {
    const zh = '提交订单';
    const expanded = stressTransformText(zh, 'cjk-long');
    expect(expanded.length).toBeGreaterThanOrEqual(24);
    expect(expanded).toContain('提交订单');

    expect(stressTransformText('jane@acme.com', 'worst-case')).toContain('northwind-industries-holdings');
    expect(stressTransformText('$12.50', 'worst-case')).toBe('$1,284,992.88');
    expect(stressTransformText('12', 'worst-case')).toBe('1,284,992');
  });

  it('reports only newly triggered layout/overflow problems relative to baseline', () => {
    const existing = { kind: 'clipped' as const, selector: '#old', detail: 'clipped', count: 1 };
    const fresh = { kind: 'clipped' as const, selector: '#title', detail: '60px taller', count: 1 };
    expect(
      evaluateStressDiff({
        preset: 'worst-case',
        mutatedNodes: 5,
        baselineOverflowPx: 0,
        stressOverflowPx: 0,
        baselineLayout: [existing],
        stressLayout: [existing],
        stressLayoutDropped: 0,
      }),
    ).toBeUndefined();

    const finding = evaluateStressDiff({
      preset: 'cjk-long',
      mutatedNodes: 5,
      baselineOverflowPx: 0,
      stressOverflowPx: 140,
      baselineLayout: [existing],
      stressLayout: [existing, fresh],
      stressLayoutDropped: 0,
    });
    expect(finding).toBeDefined();
    expect(finding!.overflowPx).toBe(140);
    expect(finding!.layout).toEqual([fresh]);
    expect(finding!.fix).toContain('min-width: 0');
  });

  it('validates checks.stress options strictly', () => {
    const base = { pages: [{ name: 'a', url: 'http://127.0.0.1:1/' }] };
    expect(() => resolveConfig({ ...base, checks: { stress: { preset: 'bad' as never } } }, '/tmp')).toThrow(/preset/);
    const ok = resolveConfig({ ...base, checks: { stress: { preset: 'cjk-long', ignore: ['.fixed'] } }, failOn: ['stress'] }, '/tmp');
    expect(ok.targets[0]!.checks.stress?.preset).toBe('cjk-long');
  });
});

describe('checks.stress real Chromium mutation tests', () => {
  let server: ReturnType<typeof createServer>;
  let baseUrl = '';
  let tmp = '';

  beforeAll(async () => {
    tmp = mkdtempSync(path.join(process.env.PIXELGATE_TEST_TMP || tmpdir(), 'pg-stress-'));
    server = createServer((req, res) => {
      if (req.url === '/resilient') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body style="margin:0;padding:16px;font-family:sans-serif;box-sizing:border-box">
          <div style="display:flex;gap:12px;max-width:340px;border:1px solid #cbd5e1;padding:12px;box-sizing:border-box">
            <div style="min-width:0;flex:1">
              <h2 style="margin:0;font-size:16px;overflow-wrap:anywhere">设置标题</h2>
              <p style="margin:4px 0 0;font-size:14px;overflow-wrap:anywhere">jane@acme.com</p>
            </div>
            <button style="flex-shrink:0;min-width:48px;min-height:32px;padding:6px 10px;max-width:140px;overflow-wrap:anywhere">保存</button>
          </div>
        </body></html>`);
        return;
      }
      if (req.url === '/fragile-cjk') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body style="margin:0;padding:16px;font-family:sans-serif">
          <div id="badge" style="width:120px;height:28px;overflow:hidden;border:1px solid #999;font-size:14px;line-height:24px">短标题</div>
        </body></html>`);
        return;
      }
      if (req.url === '/fragile-email') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body style="margin:0;padding:16px;font-family:sans-serif">
          <div id="card" style="width:260px;border:1px solid #999;padding:8px">
            <span id="email" style="white-space:nowrap">jane@acme.com</span>
          </div>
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

  it('passes resilient card, fails fragile CJK clipping & unbreakable email overflow without polluting baseline checks', async () => {
    const outDir = path.join(tmp, 'run1');
    const cfg = resolveConfig(
      {
        outDir,
        baseUrl,
        targets: { mobile: { viewport: '390x600' } },
        pages: [
          { name: 'resilient', url: '/resilient' },
          { name: 'fragile-cjk', url: '/fragile-cjk' },
          { name: 'fragile-email', url: '/fragile-email' },
        ],
        checks: { layout: true, overflow: true, stress: { preset: 'worst-case' } },
        failOn: ['layout', 'overflow', 'stress'],
        update: 'new',
      },
      tmp,
    );

    const report = await run(cfg);
    expect(report.failed).toBe(true);
    expect(report.summary.layout).toBe(0);
    expect(report.summary.overflow).toBe(0);
    expect(report.summary.stress).toBe(2);

    const resilient = report.results.find((r) => r.name === 'resilient')!;
    expect(resilient.stress).toBeUndefined();

    const cjk = report.results.find((r) => r.name === 'fragile-cjk')!;
    expect(cjk.layout).toBeUndefined(); // Clean on demo data!
    expect(cjk.stress?.layout?.some((p) => p.kind === 'clipped' && p.selector.includes('#badge'))).toBe(true);

    const email = report.results.find((r) => r.name === 'fragile-email')!;
    expect(email.overflowPx).toBeUndefined(); // Clean on demo data!
    expect(email.stress?.overflowPx).toBeGreaterThan(0);

    // Markdown & HTML render cleanly with 0 JS pageerrors.
    const md = renderMarkdown(report);
    expect(md).toContain('failing worst-case content stress');
    expect(md).toContain('| stress | `fragile-cjk` |');

    const html = renderHtml(report);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const errs: string[] = [];
      page.on('pageerror', (e) => errs.push(e.message));
      await page.setContent(html, { waitUntil: 'load' });
      expect(errs).toEqual([]);
      expect(await page.locator('main').innerText()).toContain('stress (worst-case)');
    } finally {
      await browser.close();
    }
  });
});
