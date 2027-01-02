/**
 * Layout check (`checks.layout`): geometry findings computed from the boxes the browser
 * laid out, with no baseline. Three things that are arithmetic, not taste:
 *
 * - `overlap`   two siblings in normal flow whose boxes partly cover each other
 *               (one box inside the other is stacking, not a collision)
 * - `clipped`   a box that cuts its content off (`overflow: hidden | clip`) with no ellipsis
 * - `target`    an interactive element with a side shorter than `minTarget` (WCAG 2.2 2.5.8: 24px)
 *
 * Like `outcome.ts` and `aria.ts`, the maths is pure (`findLayoutProblems` takes measured
 * nodes), and the only browser code is `collectLayout`, which measures and nothing else.
 */
import type { Locator, Page } from 'playwright';
import { HIDE_ATTR } from './config.js';

export type LayoutKind = 'overlap' | 'clipped' | 'target';

/** `checks.layout` options. */
export interface LayoutOptions {
  /** Siblings in normal flow whose boxes partly cover each other. Default true. */
  overlap?: boolean;
  /** Boxes that cut content off (`overflow: hidden` or `clip`) with no `text-overflow: ellipsis` or line clamp. Default true. */
  clipped?: boolean;
  /** Shortest allowed side of a button, link, input or other control, in CSS px. Default 24; `false` turns it off. */
  minTarget?: number | false;
  /** Leave out these elements and everything inside them (CSS selectors), e.g. a carousel that clips on purpose. */
  ignore?: string[];
}

export interface ResolvedLayoutOptions {
  overlap: boolean;
  clipped: boolean;
  minTarget: number | false;
  ignore: string[];
}

export const DEFAULT_MIN_TARGET = 24;

/** A layout finding in the report. */
export interface LayoutProblem {
  kind: LayoutKind;
  /** Short path to the element, e.g. `section > div.card > button[data-slot=button]`. */
  selector: string;
  /** `overlap`: the sibling it collides with. */
  other?: string;
  /** What is wrong, in CSS px, e.g. `18x18px, under 24px`. */
  detail: string;
  /** Elements with the same finding (a list row repeated 40 times is one finding). */
  count?: number;
  /** Expected invariant (agent-friendly diagnostic triad). */
  expected?: string;
  /** Observed measurement (agent-friendly diagnostic triad). */
  actual?: string;
  /** Actionable CSS/layout remediation hint. */
  fix?: string;
}

/** One element as the browser measured it. Positions are CSS px in the viewport's frame. */
export interface LayoutNode {
  id: number;
  /** Id of the nearest measured ancestor, `null` for the root's children (or scoped root). */
  parent: number | null;
  selector: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** In normal flow: not `absolute`, `fixed` or `sticky`. */
  flow: boolean;
  /** `overflow-x` is `hidden` or `clip`. */
  clipX: boolean;
  /** `overflow-y` is `hidden` or `clip`. */
  clipY: boolean;
  scrollW: number;
  clientW: number;
  scrollH: number;
  clientH: number;
  /** `text-overflow: ellipsis`: deliberate horizontal cut. */
  ellipsis: boolean;
  /** `-webkit-line-clamp`: deliberate multi-line cut. */
  lineClamp: boolean;
  /** A control a person has to hit: enabled button, link, input, select, textarea, `[role=button]`. */
  interactive: boolean;
  /** A link inside running text, which WCAG 2.5.8 exempts. */
  inline: boolean;
}

/** Overlaps and spill under this (sub-pixel rounding, borders) are not findings. */
const TOLERANCE = 1;
/** Elements measured per snapshot; a page past this is measured only up to it. */
export const MAX_NODES = 20_000;
/** Findings kept per snapshot, after merging repeats. */
export const MAX_PROBLEMS = 50;

const fmt = (n: number) => String(Math.round(n * 10) / 10);

/** Partial overlap of two boxes: they intersect by more than the tolerance, and neither holds the other. */
export function partialOverlap(a: LayoutNode, b: LayoutNode): { w: number; h: number } | null {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (w <= TOLERANCE || h <= TOLERANCE) return null;
  const holds = (o: LayoutNode, i: LayoutNode) =>
    i.x >= o.x - TOLERANCE && i.y >= o.y - TOLERANCE && i.x + i.w <= o.x + o.w + TOLERANCE && i.y + i.h <= o.y + o.h + TOLERANCE;
  if (holds(a, b) || holds(b, a)) return null;
  return { w, h };
}

function overlaps(nodes: LayoutNode[]): { a: LayoutNode; b: LayoutNode; w: number; h: number }[] {
  const byParent = new Map<number | null, LayoutNode[]>();
  for (const n of nodes) {
    if (!n.flow || n.w <= 0 || n.h <= 0) continue;
    const list = byParent.get(n.parent);
    if (list) list.push(n);
    else byParent.set(n.parent, [n]);
  }
  const out: { a: LayoutNode; b: LayoutNode; w: number; h: number }[] = [];
  for (const siblings of byParent.values()) {
    // Sweep from the top: a box only meets the ones still open at its top edge, so ten
    // thousand rows in a list cost one pass, not a hundred million comparisons.
    siblings.sort((p, q) => p.y - q.y || p.x - q.x);
    let open: LayoutNode[] = [];
    for (const n of siblings) {
      open = open.filter((o) => o.y + o.h > n.y + TOLERANCE);
      for (const o of open) {
        const hit = partialOverlap(o, n);
        if (hit) out.push({ a: o, b: n, ...hit });
      }
      open.push(n);
    }
  }
  return out;
}

/** All findings for a set of measured nodes, merged by what they say and capped. Pure. */
export function findLayoutProblems(nodes: LayoutNode[], opts: ResolvedLayoutOptions): { problems: LayoutProblem[]; dropped: number } {
  const found: LayoutProblem[] = [];
  if (opts.overlap) {
    for (const { a, b, w, h } of overlaps(nodes)) {
      const detail = `overlap ${fmt(w)}x${fmt(h)}px`;
      found.push({
        kind: 'overlap',
        selector: a.selector,
        other: b.selector,
        detail,
        expected: `No normal-flow sibling overlap between ${a.selector} and ${b.selector}`,
        actual: detail,
        fix: 'Adjust gap, margins, or wrapping on the parent container so normal-flow siblings do not collide',
      });
    }
  }
  for (const n of nodes) {
    if (n.w <= 0 || n.h <= 0) continue;
    if (opts.clipped) {
      const x = n.clipX && !n.ellipsis && !n.lineClamp && n.clientW > 0 && n.scrollW - n.clientW > TOLERANCE;
      const y = n.clipY && !n.lineClamp && n.clientH > 0 && n.scrollH - n.clientH > TOLERANCE;
      if (x || y) {
        const parts = [x && `${fmt(n.scrollW)}px wide in a ${fmt(n.clientW)}px box`, y && `${fmt(n.scrollH)}px tall in a ${fmt(n.clientH)}px box`];
        const detail = `cut off: ${parts.filter(Boolean).join(', ')}`;
        found.push({
          kind: 'clipped',
          selector: n.selector,
          detail,
          expected: `Content fits inside ${n.selector} without unintentional clipping`,
          actual: detail,
          fix: 'Allow wrapping (min-width: 0; overflow-wrap: anywhere), expand the box, or opt into intentional text-overflow: ellipsis / -webkit-line-clamp',
        });
      }
    }
    if (opts.minTarget !== false && n.interactive && !n.inline && Math.min(n.w, n.h) < opts.minTarget) {
      const detail = `${fmt(n.w)}x${fmt(n.h)}px, under ${opts.minTarget}px`;
      found.push({
        kind: 'target',
        selector: n.selector,
        detail,
        expected: `Interactive control >= ${opts.minTarget}x${opts.minTarget}px`,
        actual: detail,
        fix: `Increase min-width/min-height or padding on ${n.selector} to at least ${opts.minTarget}x${opts.minTarget}px`,
      });
    }
  }
  const merged = new Map<string, LayoutProblem>();
  for (const p of found) {
    const key = `${p.kind}|${p.selector}|${p.other ?? ''}|${p.detail}`;
    const seen = merged.get(key);
    if (seen) seen.count = (seen.count ?? 1) + 1;
    else merged.set(key, p);
  }
  const all = [...merged.values()];
  return { problems: all.slice(0, MAX_PROBLEMS), dropped: Math.max(0, all.length - MAX_PROBLEMS) };
}

/**
 * Measure the elements under `top` (the page's body unless a snapshot has a selector). It only
 * reads boxes and styles. Hidden, zero-size and `data-pixelgate-hide` elements are left
 * out, and so is everything inside an `svg`, `canvas`, `video` or `iframe`.
 */
export interface MeasureArgs {
  ignore: string[];
  hide: string;
  max: number;
}

/** Runs in the page, so it uses nothing from this module: everything it needs comes in `a`. */
export function measureLayout(top: Element, a: MeasureArgs): LayoutNode[] {
  const ignoreSelectors = a.ignore.map((s) => s.trim()).filter(Boolean);
  for (const sel of ignoreSelectors) {
    try {
      top.matches(sel);
    } catch {
      throw new Error(`checks.layout.ignore: invalid CSS selector "${sel}"`);
    }
  }
  const ignoreSel = ignoreSelectors.join(',');

  const nodes: LayoutNode[] = [];
  const label = (el: Element): string => {
    const one = (e: Element): string => {
      const tag = e.tagName.toLowerCase();
      const id = e.getAttribute('id');
      const attr = ['data-testid', 'data-slot'].map((n) => [n, e.getAttribute(n)] as const).find(([, v]) => v);
      const cls = [...e.classList].filter((c) => c.length < 24 && !/\d{3,}|^[a-z]{1,2}-?[a-z0-9]{6,}$/i.test(c)).slice(0, 2);
      return tag + (id && !/\d{4,}/.test(id) ? `#${id}` : '') + cls.map((c) => `.${c}`).join('') + (attr ? `[${attr[0]}=${attr[1]}]` : '');
    };
    const path: string[] = [];
    for (let e: Element | null = el; e && path.length < 3 && e !== top.parentElement; e = e.parentElement) path.unshift(one(e));
    const text = path.join(' > ');
    return text.length > 140 ? '…' + text.slice(-139) : text;
  };
  const skipSubtree = new Set(['svg', 'canvas', 'video', 'iframe', 'script', 'style', 'noscript', 'template']);
  const isRootDoc = top === document.body || top === document.documentElement;
  const walk = (el: Element, parent: number | null): void => {
    if (nodes.length >= a.max) return;
    if (el.hasAttribute(a.hide) || (ignoreSel && el.matches(ignoreSel))) return;
    const tag = el.tagName.toLowerCase();
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || Number(cs.opacity) === 0) return;
    const clipX = cs.overflowX === 'hidden' || cs.overflowX === 'clip';
    const clipY = cs.overflowY === 'hidden' || cs.overflowY === 'clip';
    const r = el.getBoundingClientRect();
    // Collapsed overflow-clipped boxes and sr-only/visually-hidden clips hide their entire subtree.
    if (
      (cs.display !== 'contents' && ((clipX && r.width <= 0) || (clipY && r.height <= 0))) ||
      cs.clip === 'rect(0px, 0px, 0px, 0px)' ||
      cs.clipPath === 'inset(50%)'
    ) {
      return;
    }
    let id = parent;
    const shown = cs.visibility === 'visible' && r.width > 0 && r.height > 0;
    if (shown && (el !== top || !isRootDoc)) {
      const pos = cs.position;
      const clamp = (cs as CSSStyleDeclaration & { webkitLineClamp?: string }).webkitLineClamp;
      const lineClamp = !!clamp && clamp !== 'none' && clamp !== '0';
      const he = el as HTMLElement;
      const type = (el.getAttribute('type') ?? '').toLowerCase();
      const control =
        (tag === 'button' ||
          tag === 'select' ||
          tag === 'textarea' ||
          (tag === 'a' && el.hasAttribute('href')) ||
          (tag === 'input' && type !== 'hidden') ||
          el.getAttribute('role') === 'button' ||
          el.getAttribute('role') === 'link') &&
        !el.matches(':disabled') &&
        el.getAttribute('aria-disabled') !== 'true';
      const parentDisplay = el.parentElement ? getComputedStyle(el.parentElement).display : '';
      const inlineLink =
        tag === 'a' &&
        cs.display === 'inline' &&
        !!el.parentElement &&
        !['flex', 'inline-flex', 'grid', 'inline-grid'].includes(parentDisplay);
      id = nodes.length;
      nodes.push({
        id,
        parent,
        selector: label(el),
        x: r.left,
        y: r.top,
        w: r.width,
        h: r.height,
        flow: el !== top && (pos === 'static' || pos === 'relative'),
        clipX,
        clipY,
        scrollW: he.scrollWidth ?? 0,
        clientW: he.clientWidth ?? 0,
        scrollH: he.scrollHeight ?? 0,
        clientH: he.clientHeight ?? 0,
        ellipsis: cs.textOverflow === 'ellipsis',
        lineClamp,
        interactive: control,
        inline: inlineLink,
      });
    }
    if (skipSubtree.has(tag)) return;
    for (const child of el.children) walk(child, id);
  };
  if (isRootDoc) {
    for (const child of top.children) walk(child, null);
  } else {
    walk(top, null);
  }
  return nodes;
}

export function collectLayout(page: Page, root: Locator | undefined, opts: ResolvedLayoutOptions, timeout?: number): Promise<LayoutNode[]> {
  const args: MeasureArgs = { ignore: opts.ignore, hide: HIDE_ATTR, max: MAX_NODES };
  return (root ?? page.locator('body')).evaluate(measureLayout, args, { timeout });
}
