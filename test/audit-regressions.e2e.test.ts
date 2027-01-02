import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { describe, it } from 'vitest';
import { captureAll, elementBox, forcePseudoClasses, settle } from '../src/capture.js';
import { createMatcher } from '../src/compare.js';
import { resolveConfig } from '../src/config.js';

const tmpBase = () => process.env.PIXELGATE_TEST_TMP ?? os.tmpdir();

describe('P0 real-browser capture regressions', () => {
  it('settle() does not hang on below-the-fold lazy images or stalled images, and cleanup() removes STABILIZE_CSS', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/slow.png') {
        // Intentionally never respond within timeout.
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html>
        <div style="height:2400px">top</div>
        <img id="lazy" loading="lazy" src="/slow.png" width="100" height="100">`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
      await page.goto(`http://127.0.0.1:${port}/`);
      const cfg = resolveConfig(
        { pages: [{ name: 'p', url: `http://127.0.0.1:${port}/` }], timeoutMs: 1_500 },
        '/tmp',
      );
      const beforeStyles = await page.locator('style').count();
      const t0 = Date.now();
      const { cleanup } = await settle(page, cfg.pages[0]!, cfg);
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 1_000, `lazy below-the-fold image should not block settle(), took ${elapsed}ms`);
      assert.equal(await page.locator('style').count(), beforeStyles + 1);
      await cleanup();
      assert.equal(await page.locator('style').count(), beforeStyles, 'STABILIZE_CSS style tag should be removed');
    } finally {
      await browser.close();
      server.close();
    }
  });

  it('forcePseudoClasses() is idempotent across repeated calls and leaves attribute selectors untouched', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(`<!doctype html>
        <style>
          .btn:hover { color: rgb(255, 0, 0); }
          a[data-tip="click:hover"] { color: rgb(0, 128, 0); }
          a[data-state=":active"]:active { color: rgb(0, 0, 255); }
        </style>
        <button class="btn" data-pixelgate-hover>Go</button>
        <a id="a1" data-tip="click:hover">Link 1</a>
        <a id="a2" data-state=":active" data-pixelgate-active>Link 2</a>`);

      await page.evaluate(forcePseudoClasses);
      const first = await page.evaluate(() => Array.from(document.styleSheets[0]!.cssRules).map((r) => (r as CSSStyleRule).selectorText));
      await page.evaluate(forcePseudoClasses);
      const second = await page.evaluate(() => Array.from(document.styleSheets[0]!.cssRules).map((r) => (r as CSSStyleRule).selectorText));

      assert.deepEqual(second, first, 'second call must not double-nest :is()');
      assert.equal(first[1], 'a[data-tip="click:hover"]', 'attribute selector containing :hover must not be mangled');
      assert.ok(first[2]!.startsWith('a[data-state=":active"]'), `attribute selector containing :active mangled: ${first[2]}`);
      const colors = await page.evaluate(() => [
        getComputedStyle(document.querySelector('.btn')!).color,
        getComputedStyle(document.querySelector('#a1')!).color,
        getComputedStyle(document.querySelector('#a2')!).color,
      ]);
      assert.deepEqual(colors, ['rgb(255, 0, 0)', 'rgb(0, 128, 0)', 'rgb(0, 0, 255)']);
    } finally {
      await browser.close();
    }
  });

  it('captureAll() isolates BrowserContext per snapshot (no cookie/localStorage cross-contamination)', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      if (req.url === '/writer') {
        res.end(`<!doctype html><script>localStorage.setItem('pg_leak', 'dirty'); document.cookie = 'pg_cookie=dirty; path=/';</script><p>writer</p>`);
      } else {
        res.end(`<!doctype html><script>
          if (localStorage.getItem('pg_leak') || document.cookie.includes('pg_cookie')) {
            throw new Error('STATE_LEAKED_ACROSS_SNAPSHOTS');
          }
        </script><p>reader</p>`);
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const tmp = await mkdtemp(path.join(tmpBase(), 'pg-ctx-iso-'));
    try {
      const cfg = resolveConfig(
        {
          outDir: tmp,
          concurrency: 1,
          platformSpecific: false,
          stabilize: { stableTimeoutMs: 0 },
          pages: [
            { name: 'writer', url: `http://127.0.0.1:${port}/writer` },
            { name: 'reader', url: `http://127.0.0.1:${port}/reader` },
          ],
        },
        tmp,
      );
      const captured: Array<{ name: string; pageErrors: string[]; error?: string }> = [];
      await captureAll(cfg, cfg.pages, createMatcher({}), {
        reference: async () => null,
        async onCapture(r) {
          captured.push({ name: r.name, pageErrors: r.pageErrors, error: r.error });
        },
      });
      const reader = captured.find((c) => c.name === 'reader')!;
      assert.equal(reader.error, undefined);
      assert.deepEqual(reader.pageErrors, [], 'cookies/localStorage leaked from writer to reader');
    } finally {
      server.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('elementBox() clamps off-screen elements strictly within document bounds', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
      await page.setContent(`<!doctype html>
        <body style="margin:0;overflow:hidden;width:400px;height:300px">
          <div id="off" style="position:fixed;left:9999px;top:9999px;width:50px;height:50px">x</div>
        </body>`);
      const box = await page.locator('#off').evaluate(elementBox, false);
      assert.ok(box.x >= 0 && box.x < 400, JSON.stringify(box));
      assert.ok(box.y >= 0 && box.y < 300, JSON.stringify(box));
      assert.ok(box.x + box.width <= 400, JSON.stringify(box));
      assert.ok(box.y + box.height <= 300, JSON.stringify(box));
    } finally {
      await browser.close();
    }
  });
});
