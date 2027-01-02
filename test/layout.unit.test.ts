import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { resolveChecks } from '../src/config.js';
import {
  DEFAULT_MIN_TARGET,
  MAX_PROBLEMS,
  findLayoutProblems,
  partialOverlap,
  type LayoutNode,
  type ResolvedLayoutOptions,
} from '../src/layout.js';
import { renderHtml } from '../src/html.js';
import { checkFindings, summarize, type Report, type SnapshotResult } from '../src/report.js';

const ALL: ResolvedLayoutOptions = { overlap: true, clipped: true, minTarget: DEFAULT_MIN_TARGET, ignore: [] };

let nextId = 0;
const box = (over: Partial<LayoutNode> = {}): LayoutNode => {
  const w = over.w ?? 100;
  const h = over.h ?? 20;
  return {
    id: nextId++,
    parent: null,
    selector: `div#n${nextId}`,
    x: 0,
    y: 0,
    w,
    h,
    flow: true,
    clipX: false,
    clipY: false,
    scrollW: w,
    clientW: w,
    scrollH: h,
    clientH: h,
    ellipsis: false,
    lineClamp: false,
    interactive: false,
    inline: false,
    ...over,
  };
};

describe('layout: overlap', () => {
  it('partly covering siblings in normal flow are a finding, with the size of the overlap', () => {
    const a = box({ selector: 'span.price', x: 0, y: 0, w: 100, h: 20 });
    const b = box({ selector: 'span.change', x: 80, y: 5, w: 100, h: 20 });
    const { problems } = findLayoutProblems([a, b], ALL);
    assert.equal(problems.length, 1);
    assert.deepEqual(problems[0], {
      kind: 'overlap',
      selector: 'span.price',
      other: 'span.change',
      detail: 'overlap 20x15px',
      expected: 'No normal-flow sibling overlap between span.price and span.change',
      actual: 'overlap 20x15px',
      fix: 'Adjust gap, margins, or wrapping on the parent container so normal-flow siblings do not collide',
    });
  });

  it('one box inside the other is stacking, not a collision; so are identical boxes', () => {
    const outer = box({ x: 0, y: 0, w: 100, h: 100 });
    const inner = box({ x: 10, y: 10, w: 20, h: 20 });
    const twin = box({ x: 0, y: 0, w: 100, h: 100 });
    assert.equal(partialOverlap(outer, inner), null);
    assert.equal(partialOverlap(outer, twin), null);
    assert.deepEqual(findLayoutProblems([outer, inner, twin], ALL).problems, []);
  });

  it('touching edges and sub-pixel rounding are not overlaps', () => {
    const a = box({ x: 0, y: 0, w: 100, h: 20 });
    const touching = box({ x: 100, y: 0, w: 100, h: 20 });
    const rounding = box({ x: 99.5, y: 0, w: 100, h: 20 });
    assert.deepEqual(findLayoutProblems([a, touching], ALL).problems, []);
    assert.deepEqual(findLayoutProblems([a, rounding], ALL).problems, []);
  });

  it('only siblings are compared; out-of-flow boxes (absolute, fixed, sticky) are left alone', () => {
    const p1 = box({ id: 100, parent: null, x: 0, y: 0, w: 50, h: 50 });
    const p2 = box({ id: 101, parent: null, x: 200, y: 0, w: 50, h: 50 });
    const a = box({ parent: 100, x: 0, y: 0, w: 100, h: 20 });
    const b = box({ parent: 101, x: 80, y: 5, w: 100, h: 20 });
    assert.deepEqual(findLayoutProblems([p1, p2, a, b], ALL).problems, []);
    const badge = box({ parent: 100, x: 80, y: 5, w: 100, h: 20, flow: false });
    assert.deepEqual(findLayoutProblems([a, badge], ALL).problems, []);
  });

  it('the option turns it off', () => {
    const a = box({ x: 0, y: 0, w: 100, h: 20 });
    const b = box({ x: 80, y: 5, w: 100, h: 20 });
    assert.deepEqual(findLayoutProblems([a, b], { ...ALL, overlap: false }).problems, []);
  });

  it('a long list is swept, not compared pairwise: 5000 rows finish at once and collide nowhere', () => {
    const rows = Array.from({ length: 5000 }, (_, i) => box({ y: i * 20, w: 300, h: 20 }));
    const started = Date.now();
    assert.deepEqual(findLayoutProblems(rows, ALL).problems, []);
    assert.ok(Date.now() - started < 1000);
  });

  it('a row that does collide in a long list is found', () => {
    const rows = Array.from({ length: 2000 }, (_, i) => box({ selector: `row${i}`, y: i * 20, w: 300, h: 20 }));
    rows[1000] = box({ selector: 'row1000', y: 1000 * 20 - 8, w: 300, h: 20, x: 150 });
    const { problems } = findLayoutProblems(rows, ALL);
    assert.deepEqual(problems.map((p) => [p.selector, p.other]), [['row999', 'row1000']]);
  });
});

describe('layout: clipped', () => {
  it('overflow hidden with more content than box and no ellipsis is cut off', () => {
    const n = box({ selector: 'div.name', clipX: true, clipY: true, w: 100, h: 20, clientW: 100, scrollW: 160 });
    const { problems } = findLayoutProblems([n], ALL);
    assert.deepEqual(problems, [{
      kind: 'clipped',
      selector: 'div.name',
      detail: 'cut off: 160px wide in a 100px box',
      expected: 'Content fits inside div.name without unintentional clipping',
      actual: 'cut off: 160px wide in a 100px box',
      fix: 'Allow wrapping (min-width: 0; overflow-wrap: anywhere), expand the box, or opt into intentional text-overflow: ellipsis / -webkit-line-clamp',
    }]);
  });

  it('reports height too, and both together', () => {
    const tall = box({ clipX: true, clipY: true, clientH: 20, scrollH: 60 });
    assert.match(findLayoutProblems([tall], ALL).problems[0]!.detail, /60px tall in a 20px box/);
    const both = box({ clipX: true, clipY: true, clientW: 100, scrollW: 150, clientH: 20, scrollH: 60 });
    assert.match(findLayoutProblems([both], ALL).problems[0]!.detail, /150px wide.*60px tall/);
  });

  it('checks clip per axis: overflow-x hidden with overflow-y auto is not vertically clipped', () => {
    const scrollableY = box({ clipX: true, clipY: false, clientW: 100, scrollW: 100, clientH: 200, scrollH: 600 });
    assert.deepEqual(findLayoutProblems([scrollableY], ALL).problems, []);
    const scrollableX = box({ clipX: false, clipY: true, clientW: 100, scrollW: 400, clientH: 200, scrollH: 200 });
    assert.deepEqual(findLayoutProblems([scrollableX], ALL).problems, []);
  });

  it('an ellipsis exempts horizontal clip only; lineClamp exempts vertical clip; a scroll container and a box that fits are not clipped', () => {
    assert.deepEqual(findLayoutProblems([box({ clipX: true, clipY: true, ellipsis: true, clientW: 100, scrollW: 160 })], ALL).problems, []);
    const ellipsisButVertClip = findLayoutProblems(
      [box({ selector: 'div.wrap', clipX: true, clipY: true, ellipsis: true, clientW: 100, scrollW: 100, clientH: 20, scrollH: 60 })],
      ALL,
    ).problems;
    assert.deepEqual(ellipsisButVertClip, [{
      kind: 'clipped',
      selector: 'div.wrap',
      detail: 'cut off: 60px tall in a 20px box',
      expected: 'Content fits inside div.wrap without unintentional clipping',
      actual: 'cut off: 60px tall in a 20px box',
      fix: 'Allow wrapping (min-width: 0; overflow-wrap: anywhere), expand the box, or opt into intentional text-overflow: ellipsis / -webkit-line-clamp',
    }]);
    assert.deepEqual(findLayoutProblems([box({ clipX: true, clipY: true, lineClamp: true, clientH: 40, scrollH: 120 })], ALL).problems, []);
    assert.deepEqual(findLayoutProblems([box({ clipX: false, clipY: false, clientW: 100, scrollW: 160 })], ALL).problems, []);
    assert.deepEqual(findLayoutProblems([box({ clipX: true, clipY: true, clientW: 100, scrollW: 100.5 })], ALL).problems, []);
  });

  it('a collapsed box (zero height) hides its content on purpose', () => {
    assert.deepEqual(findLayoutProblems([box({ clipX: true, clipY: true, h: 0, clientH: 0, scrollH: 80 })], ALL).problems, []);
  });
});

describe('layout: target', () => {
  it('a control with a side under 24px is a finding; 24 and up passes', () => {
    const small = box({ selector: 'button.icon', interactive: true, w: 18, h: 18 });
    const thin = box({ selector: 'button.thin', interactive: true, w: 120, h: 20 });
    const ok = box({ selector: 'button.ok', interactive: true, w: 24, h: 24 });
    const { problems } = findLayoutProblems([small, thin, ok], { ...ALL, overlap: false });
    assert.deepEqual(problems.map((p) => [p.selector, p.detail]), [
      ['button.icon', '18x18px, under 24px'],
      ['button.thin', '120x20px, under 24px'],
    ]);
  });

  it('a link inside running text is exempt (WCAG 2.5.8), and a non-control is never a target', () => {
    assert.deepEqual(findLayoutProblems([box({ interactive: true, inline: true, w: 40, h: 14 })], ALL).problems, []);
    assert.deepEqual(findLayoutProblems([box({ interactive: false, w: 10, h: 10 })], ALL).problems, []);
  });

  it('minTarget is configurable (a dense terminal) and false turns it off', () => {
    const dense = box({ interactive: true, w: 22, h: 22 });
    assert.equal(findLayoutProblems([dense], ALL).problems.length, 1);
    assert.equal(findLayoutProblems([dense], { ...ALL, minTarget: 20 }).problems.length, 0);
    assert.equal(findLayoutProblems([dense], { ...ALL, minTarget: false }).problems.length, 0);
  });
});

describe('layout: findings are merged and capped', () => {
  it('forty identical rows with the same problem are one finding with a count', () => {
    const rows = Array.from({ length: 40 }, (_, i) => box({ selector: 'li.row > button', interactive: true, w: 16, h: 16, y: i * 30 }));
    const { problems, dropped } = findLayoutProblems(rows, ALL);
    assert.equal(dropped, 0);
    assert.deepEqual(problems, [{
      kind: 'target',
      selector: 'li.row > button',
      detail: '16x16px, under 24px',
      expected: 'Interactive control >= 24x24px',
      actual: '16x16px, under 24px',
      fix: 'Increase min-width/min-height or padding on li.row > button to at least 24x24px',
      count: 40,
    }]);
  });

  it('past the cap the rest is only counted', () => {
    const many = Array.from({ length: MAX_PROBLEMS + 7 }, (_, i) => box({ selector: `button#b${i}`, interactive: true, w: 10, h: 10 }));
    const { problems, dropped } = findLayoutProblems(many, { ...ALL, overlap: false });
    assert.equal(problems.length, MAX_PROBLEMS);
    assert.equal(dropped, 7);
  });

  it('a clean page has no findings', () => {
    assert.deepEqual(findLayoutProblems([box(), box({ y: 40 })], ALL), { problems: [], dropped: 0 });
  });
});

describe('layout: config and report', () => {
  it('checks.layout is off by default; true gives the defaults; a target overrides the global setting', () => {
    assert.equal(resolveChecks('t', {}, undefined).layout, undefined);
    assert.deepEqual(resolveChecks('t', { layout: true }, undefined).layout, ALL);
    assert.deepEqual(resolveChecks('t', { layout: { minTarget: 32, ignore: ['.marquee'] } }, undefined).layout, {
      overlap: true,
      clipped: true,
      minTarget: 32,
      ignore: ['.marquee'],
    });
    assert.equal(resolveChecks('t', { layout: true }, { layout: false }).layout, undefined);
  });

  it('bad options are rejected with the key named', () => {
    assert.throws(() => resolveChecks('t', { layout: { minTarget: -1 } }, undefined), /minTarget/);
    assert.throws(() => resolveChecks('t', { layout: { minTarget: Number.POSITIVE_INFINITY } }, undefined), /minTarget/);
    assert.throws(() => resolveChecks('t', { layout: { minTarget: Number.NaN } }, undefined), /minTarget/);
    assert.throws(() => resolveChecks('t', { layout: { minTarget: '24' as unknown as number } }, undefined), /minTarget/);
    assert.throws(() => resolveChecks('t', { layout: { ignore: [1] as unknown as string[] } }, undefined), /ignore/);
    assert.throws(() => resolveChecks('t', { layout: { ignore: ['   '] } }, undefined), /ignore/);
    assert.throws(() => resolveChecks('t', { layout: { overlap: 'yes' as unknown as boolean } }, undefined), /overlap/);
    assert.throws(() => resolveChecks('t', { layout: { clipped: 1 as unknown as boolean } }, undefined), /clipped/);
  });

  it('renderHtml emits syntactically valid inline JavaScript for layout findings', () => {
    const r: SnapshotResult = {
      target: 'desktop',
      name: 'home',
      status: 'unchanged',
      layout: [{ kind: 'target', selector: 'button.tiny', detail: '16x16px, under 24px', count: 2 }],
      layoutDropped: 1,
    } as SnapshotResult;
    const report: Report = {
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      failOn: ['changed', 'error'],
      ...summarize([r], ['changed', 'error']),
      results: [r],
    };
    const html = renderHtml(report);
    const scripts = [...html.matchAll(/<script(?:[^>]*)>([\s\S]*?)<\/script>/g)];
    const inlineJs = scripts[scripts.length - 1]?.[1];
    assert.ok(inlineJs, 'expected inline script in HTML report');
    // Must compile cleanly with no SyntaxError (e.g. unescaped raw newline in string literal).
    assert.doesNotThrow(() => new Function(inlineJs));
  });

  it('a layout finding is counted in the summary and gates only when listed in failOn', () => {
    const r: SnapshotResult = {
      target: 'desktop',
      name: 'home',
      status: 'unchanged',
      layout: [{ kind: 'target', selector: 'button', detail: '10x10px, under 24px' }],
    } as SnapshotResult;
    assert.deepEqual(checkFindings(r), ['layout']);
    assert.equal(summarize([r], ['changed', 'error']).failed, false);
    assert.equal(summarize([r], ['layout']).failed, true);
    assert.equal(summarize([r], ['layout']).summary.layout, 1);
  });
});
