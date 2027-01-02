import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  classifyAnimatedProperties,
  formatInspectText,
  inspectPage,
  parseInspectStates,
  sanitizePageText,
  validateInspectUrl,
} from '../src/inspect.js';

describe('inspect pure helpers (sanitization, animation classification, URL safety)', () => {
  it('sanitizes control characters and truncates untrusted text', () => {
    expect(sanitizePageText('Hello\x00\x07   World\n\t!')).toBe('Hello World !');
    expect(sanitizePageText('a'.repeat(50), 10)).toBe('aaaaaaaaa…');
  });

  it('classifies compositor-only vs layout-triggering animated properties', () => {
    expect(classifyAnimatedProperties(['transform', 'opacity'])).toEqual({ compositorOnly: true, layoutProps: [] });
    expect(classifyAnimatedProperties(['width', 'transform'])).toEqual({ compositorOnly: false, layoutProps: ['width'] });
    expect(classifyAnimatedProperties(['backgroundColor'])).toEqual({ compositorOnly: false, layoutProps: [] });
  });

  it('validates URL schemes and pseudo-state lists strictly', () => {
    expect(() => validateInspectUrl('javascript:alert(1)')).toThrow(/unsupported URL protocol/);
    expect(() => validateInspectUrl('data:text/html,hi')).toThrow(/unsupported URL protocol/);
    expect(() => validateInspectUrl('file:///etc/passwd')).toThrow(/unsupported URL protocol/);
    expect(validateInspectUrl('http://127.0.0.1:3000/test')).toBe('http://127.0.0.1:3000/test');
    expect(parseInspectStates('hover, active')).toEqual(['hover', 'active']);
    expect(() => parseInspectStates('hover,bogus')).toThrow(/unknown state/);
  });
});

describe('pixelgate inspect real Chromium probe & mutation tests', () => {
  let server: ReturnType<typeof createServer>;
  let baseUrl = '';
  let tmp = '';

  beforeAll(async () => {
    tmp = mkdtempSync(path.join(process.env.PIXELGATE_TEST_TMP || tmpdir(), 'pg-inspect-'));
    server = createServer((req, res) => {
      if (req.url === '/good-motion') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Good UI</title><style>
          @keyframes pulse { from { opacity: 0.6; } to { opacity: 1; } }
          .cta {
            display: inline-block;
            padding: 10px 20px;
            font-size: 16px;
            border-radius: 8px;
            background: rgb(37, 99, 235);
            color: rgb(255, 255, 255);
            transform: translateY(0px);
            transition: transform 180ms cubic-bezier(0.2, 0, 0, 1), background-color 180ms ease-out;
            animation: pulse 1.2s ease-in-out infinite alternate;
          }
          .cta:hover {
            transform: translateY(-2px);
            background: rgb(29, 78, 216);
          }
          .cta:active {
            transform: translateY(1px);
          }
          @media (prefers-reduced-motion: reduce) {
            .cta { animation: none; transition: none; }
          }
        </style></head><body>
          <button class="cta" type="button">Deploy</button>
        </body></html>`);
        return;
      }
      if (req.url === '/bad-motion') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Bad Motion</title><style>
          @keyframes bounce { from { top: 0px; } to { top: 12px; } }
          .janky {
            position: relative;
            width: 120px;
            height: 40px;
            transition: width 250ms linear;
            animation: bounce 600ms linear infinite alternate;
          }
          .janky:hover { width: 180px; }
        </style></head><body>
          <button class="janky" type="button">Janky</button>
        </body></html>`);
        return;
      }
      if (req.url === '/focus-and-partial-rm') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Focus & Partial RM</title><style>
          @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
          @keyframes blink { from { opacity: 0.4; } to { opacity: 1; } }
          .a1 { width: 16px; height: 16px; animation: spin 1s linear infinite; }
          .a2 { width: 16px; height: 16px; animation: blink 1s ease infinite alternate; }
          @media (prefers-reduced-motion: reduce) { .a1 { animation: none; } }
          #ring-btn { padding: 8px 16px; }
          #ring-btn:focus-visible { outline: 3px solid rgb(37, 99, 235); outline-offset: 2px; }
        </style></head><body>
          <div class="a1"></div><div class="a2"></div>
          <button id="ring-btn" type="button">Focus Me</button>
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

  it('measures styles, hover/active displacement (V-01e), compositor-only motion, reduced-motion, ARIA and screenshots', async () => {
    const shotDir = path.join(tmp, 'shots');
    const report = await inspectPage({
      url: `${baseUrl}/good-motion`,
      selector: '.cta',
      states: ['hover', 'active'],
      screenshotsDir: shotDir,
      aria: true,
    });

    expect(report.provenance).toBe('measured');
    expect(report.untrustedPageData).toBe(true);
    expect(report.safetyNotice).toContain('untrusted data');
    expect(report.styles.fontSize).toBe('16px');
    expect(report.styles.borderRadius).toBe('8px');

    // Hover moves up by -2px; active moves down by +1px (design-pipeline V-01e)
    expect(report.states.hover?.deltaBox.dy).toBe(-2);
    expect(report.states.hover?.styleDiff.backgroundColor?.after).toBe('rgb(29, 78, 216)');
    expect(report.states.active?.deltaBox.dy).toBe(1);

    // Captures resting pulse keyframe + hover transition, and confirms prefers-reduced-motion stops resting animation
    const pulse = report.animations.find((a) => a.name === 'pulse');
    expect(pulse).toBeDefined();
    expect(pulse!.durationMs).toBe(1200);
    expect(pulse!.compositorOnly).toBe(true);
    expect(pulse!.layoutProps).toEqual([]);

    const hoverTrans = report.animations.find((a) => a.trigger === 'hover' && a.kind === 'transition');
    expect(hoverTrans).toBeDefined();
    expect(hoverTrans!.durationMs).toBe(180);

    expect(report.reducedMotion.restingAnimationsNormal).toBeGreaterThanOrEqual(1);
    expect(report.reducedMotion.restingAnimationsReduced).toBe(0);
    expect(report.reducedMotion.respectsReducedMotion).toBe(true);

    expect(report.aria).toContain('button "Deploy"');
    expect(existsSync(report.screenshots!.resting!)).toBe(true);
    expect(existsSync(report.screenshots!.states.hover!)).toBe(true);
  });

  it('catches layout-triggering animations and reduced-motion violations on a mutated bad-motion page', async () => {
    const report = await inspectPage({
      url: `${baseUrl}/bad-motion`,
      selector: '.janky',
      states: ['hover'],
    });

    const bounce = report.animations.find((a) => a.name === 'bounce');
    expect(bounce).toBeDefined();
    expect(bounce!.compositorOnly).toBe(false);
    expect(bounce!.layoutProps).toContain('top');

    const widthTrans = report.animations.find((a) => a.trigger === 'hover' && a.name === 'width');
    expect(widthTrans).toBeDefined();
    expect(widthTrans!.layoutProps).toContain('width');
    expect(report.states.hover?.deltaBox.dw).toBe(60);

    // Mutated page ignores prefers-reduced-motion
    expect(report.reducedMotion.respectsReducedMotion).toBe(false);
    expect(report.reducedMotion.restingAnimationsReduced).toBeGreaterThanOrEqual(1);
  });

  it('runs cleanly via built CLI with --json output', async () => {
    const cli = path.resolve(process.cwd(), 'dist/cli.js');
    const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [cli, 'inspect', `${baseUrl}/good-motion`, '--selector', '.cta', '--states', 'hover', '--json'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d.toString()));
      child.stderr.on('data', (d) => (err += d.toString()));
      child.on('close', (c) => resolve({ code: c, stdout: out, stderr: err }));
    });
    expect(stderr).toBe('');
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.provenance).toBe('measured');
    expect(parsed.states.hover.deltaBox.dy).toBe(-2);
  });

  it('detects :focus-visible outline diffs, flags partial reduced-motion, reports httpStatus, formats text with shots/aria, and fails cleanly on missing selector', async () => {
    const shotDir = path.join(tmp, 'shots-ring');
    const report = await inspectPage({
      url: `${baseUrl}/focus-and-partial-rm`,
      selector: '#ring-btn',
      states: ['focus-visible'],
      screenshotsDir: shotDir,
      aria: true,
    });
    expect(report.httpStatus).toBe(200);
    expect(report.states['focus-visible']?.styleDiff.outlineStyle?.before).toBe('none');
    expect(report.states['focus-visible']?.styleDiff.outlineStyle?.after).toBe('solid');
    expect(report.states['focus-visible']?.styleDiff.outlineColor?.after).toBe('rgb(37, 99, 235)');
    expect(report.states['focus-visible']?.styleDiff.outlineOffset?.after).toBe('2px');

    const text = formatInspectText(report);
    expect(text).toContain('outlineStyle');
    expect(text).toContain('screenshots: resting=');
    expect(text).toContain('focus-visible=');
    expect(text).toContain('aria:');
    expect(text).toContain('button "Focus Me"');

    // Partial prefers-reduced-motion (1 of 2 disabled) must still report respectsReducedMotion=false
    const fullReport = await inspectPage({ url: `${baseUrl}/focus-and-partial-rm` });
    expect(fullReport.reducedMotion.restingAnimationsNormal).toBe(2);
    expect(fullReport.reducedMotion.restingAnimationsReduced).toBe(1);
    expect(fullReport.reducedMotion.respectsReducedMotion).toBe(false);
    expect(fullReport.reducedMotion.remainingAnimations.length).toBe(1);
    expect(formatInspectText(fullReport)).toContain('remaining:');

    // HTTP 404 is explicitly surfaced in report + text output
    const notFound = await inspectPage({ url: `${baseUrl}/does-not-exist` });
    expect(notFound.httpStatus).toBe(404);
    expect(formatInspectText(notFound)).toContain('[HTTP 404]');

    // Missing selector throws a clean Node-side message without Playwright UtilityScript stack
    let errMsg = '';
    try {
      await inspectPage({ url: `${baseUrl}/focus-and-partial-rm`, selector: '#missing-node' });
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }
    expect(errMsg).toBe('inspect: selector "#missing-node" matched no element');
  });
});
