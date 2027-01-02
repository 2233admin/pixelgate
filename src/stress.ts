import type { Locator, Page } from 'playwright';
import { collectLayout, DEFAULT_MIN_TARGET, findLayoutProblems, type LayoutProblem, type ResolvedLayoutOptions } from './layout.js';

export const STRESS_PRESETS = ['worst-case', 'cjk-long', 'i18n-mix'] as const;
export type StressPreset = (typeof STRESS_PRESETS)[number];

export interface StressOptions {
  /** Built-in stress corpus preset. Default `'worst-case'`. */
  preset?: StressPreset;
  /** CSS selectors skipped during DOM text mutation. */
  ignore?: string[];
  /** Explicit selector -> replacement text overrides (e.g. `{ '.user': 'Jo', '.count': '0' }`). */
  custom?: Record<string, string>;
  /** Layout sub-check options applied during stress evaluation. */
  minTarget?: number | false;
}

export interface ResolvedStressOptions {
  preset: StressPreset;
  ignore: string[];
  custom: Record<string, string>;
  minTarget: number | false;
}

export interface StressFinding {
  preset: StressPreset;
  mutatedNodes: number;
  /** Horizontal overflow (px) newly introduced or worsened under stress. */
  overflowPx?: number;
  /** Layout problems newly triggered under stress (not already present in baseline DOM). */
  layout?: LayoutProblem[];
  layoutDropped?: number;
  expected: string;
  actual: string;
  fix: string;
}

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const NUM_RE = /^(\s*[$€¥£+-]?)(\d[\d,.\s]*)([%+]?\s*)$/;

const CJK_SUFFIX = '——多端同步协作与高密度数据审阅配置项（中文长度膨胀压测）';
const LONG_NAME = 'Aleksandra Wiśniewska-Kowalczyk';
const LONG_EMAIL = 'bartholomew.fitzgerald@northwind-industries-holdings.example.com';

/** Deterministic worst-case text generator for a single visible text node. */
export function stressTransformText(original: string, preset: StressPreset): string {
  const trimmed = original.trim();
  if (!trimmed) return original;

  const numMatch = NUM_RE.exec(trimmed);
  if (numMatch) {
    const [, prefix, digits, suffix] = numMatch;
    const hasDecimal = digits!.includes('.');
    return `${prefix}1,284,992${hasDecimal ? '.88' : ''}${suffix}`;
  }

  if (preset === 'cjk-long') {
    const targetLen = Math.max(24, Math.ceil(trimmed.length * 2.5));
    let out = trimmed;
    while (out.length < targetLen) out += CJK_SUFFIX;
    return out.slice(0, targetLen);
  }

  if (EMAIL_RE.test(trimmed)) return LONG_EMAIL;

  if (preset === 'i18n-mix') {
    if (CJK_RE.test(trimmed)) return `${trimmed}${CJK_SUFFIX} Benutzerberechtigungseinstellungen 🚀`;
    return `${LONG_NAME} · Benutzerberechtigungseinstellungen · ${CJK_SUFFIX.slice(2, 20)} 🚀`;
  }

  // Default: 'worst-case' (break-ui realistic horrors + V-07e Chinese inflation)
  if (CJK_RE.test(trimmed)) {
    const targetLen = Math.max(24, Math.ceil(trimmed.length * 2.5));
    let out = trimmed;
    while (out.length < targetLen) out += CJK_SUFFIX;
    return out.slice(0, targetLen);
  }
  if (trimmed.length <= 16) return LONG_NAME;
  return `${LONG_NAME} — ${LONG_EMAIL} 🚀 ${CJK_SUFFIX.slice(2, 18)}`;
}

const problemKey = (p: LayoutProblem) => `${p.kind}|${p.selector}|${p.other ?? ''}`;

/** Pure evaluation comparing stress-state overflow/layout against baseline state. */
export function evaluateStressDiff(args: {
  preset: StressPreset;
  mutatedNodes: number;
  baselineOverflowPx: number;
  stressOverflowPx: number;
  baselineLayout: LayoutProblem[];
  stressLayout: LayoutProblem[];
  stressLayoutDropped: number;
}): StressFinding | undefined {
  const baseKeys = new Set(args.baselineLayout.map(problemKey));
  const newLayout = args.stressLayout.filter((p) => !baseKeys.has(problemKey(p)));
  const newOverflow = args.stressOverflowPx > args.baselineOverflowPx ? args.stressOverflowPx : 0;

  if (newOverflow === 0 && newLayout.length === 0) return undefined;

  const parts: string[] = [];
  if (newOverflow > 0) parts.push(`horizontal overflow ${newOverflow}px (baseline ${args.baselineOverflowPx}px)`);
  if (newLayout.length > 0) {
    const first = newLayout[0]!;
    parts.push(
      `${newLayout.length} new layout problem${newLayout.length === 1 ? '' : 's'} (e.g. ${first.kind} on ${first.selector}: ${first.detail})`,
    );
  }

  const fixes: string[] = [];
  if (newOverflow > 0 || newLayout.some((p) => p.kind === 'clipped')) {
    fixes.push('add `min-width: 0` on flex/grid children and `overflow-wrap: anywhere` or intentional `text-overflow: ellipsis` for long text/URLs');
  }
  if (newLayout.some((p) => p.kind === 'overlap')) {
    fixes.push('avoid fixed heights or negative margins that collide when labels wrap to multiple lines');
  }
  if (newLayout.some((p) => p.kind === 'target')) {
    fixes.push('keep interactive controls at >= 24x24px with `flex-shrink: 0`');
  }

  return {
    preset: args.preset,
    mutatedNodes: args.mutatedNodes,
    ...(newOverflow > 0 ? { overflowPx: newOverflow } : {}),
    ...(newLayout.length > 0 ? { layout: newLayout } : {}),
    ...(args.stressLayoutDropped > 0 && newLayout.length > 0 ? { layoutDropped: args.stressLayoutDropped } : {}),
    expected: `No new layout clipping, overlap, or horizontal overflow under "${args.preset}" content`,
    actual: parts.join('; '),
    fix: fixes.join('; ') || 'Ensure containers flex/wrap cleanly under worst-case strings and large counts',
  };
}

/**
 * Runs non-destructive in-memory DOM text stress testing on the already-captured page,
 * re-measures overflow and layout geometry, restores original DOM text in `finally`,
 * and returns any newly triggered failures.
 */
export async function runStressCheck(
  page: Page,
  root: Locator | undefined,
  opts: ResolvedStressOptions,
  baseline: { overflowPx?: number; layout?: LayoutProblem[]; layoutOpts?: ResolvedLayoutOptions },
  timeoutMs: number,
): Promise<StressFinding | undefined> {
  const layoutOpts: ResolvedLayoutOptions = baseline.layoutOpts ?? {
    overlap: true,
    clipped: true,
    minTarget: opts.minTarget,
    ignore: opts.ignore,
  };

  // Ensure baseline measurements exist so stress only flags newly introduced regressions.
  const baseOverflow =
    baseline.overflowPx ??
    (await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)));
  const baseLayout =
    baseline.layout ??
    findLayoutProblems(await collectLayout(page, root, layoutOpts, timeoutMs), layoutOpts).problems;

  const scopeAttr = 'data-pixelgate-stress-scope';
  const scoped = root ? await root.evaluate((el, a) => el.setAttribute(a, ''), scopeAttr).then(() => true) : false;

  const mutatedNodes = await page.evaluate(
    ({ preset, ignore, custom, scopedAttr }) => {
      const w = window as unknown as {
        __pixelgateStressRestore?: Array<() => void>;
      };
      const restores: Array<() => void> = [];
      w.__pixelgateStressRestore = restores;

      const rootEl: Element = (scopedAttr ? document.querySelector(`[${scopedAttr}]`) : null) ?? document.body;
      if (!rootEl) return 0;

      const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'TEXTAREA', 'CODE', 'PRE', 'OPTION']);
      const CJK_RE_IN = /[\u3400-\u9fff\uf900-\ufaff]/;
      const EMAIL_RE_IN = /[^\s@]+@[^\s@]+\.[^\s@]+/;
      const NUM_RE_IN = /^(\s*[$€¥£+-]?)(\d[\d,.\s]*)([%+]?\s*)$/;
      const CJK_SFX = '——多端同步协作与高密度数据审阅配置项（中文长度膨胀压测）';
      const L_NAME = 'Aleksandra Wiśniewska-Kowalczyk';
      const L_EMAIL = 'bartholomew.fitzgerald@northwind-industries-holdings.example.com';

      const transform = (original: string): string => {
        const trimmed = original.trim();
        if (!trimmed) return original;
        const m = NUM_RE_IN.exec(trimmed);
        if (m) {
          const hasDec = m[2]!.includes('.');
          return `${m[1]}1,284,992${hasDec ? '.88' : ''}${m[3]}`;
        }
        if (preset === 'cjk-long') {
          const target = Math.max(24, Math.ceil(trimmed.length * 2.5));
          let out = trimmed;
          while (out.length < target) out += CJK_SFX;
          return out.slice(0, target);
        }
        if (EMAIL_RE_IN.test(trimmed)) return L_EMAIL;
        if (preset === 'i18n-mix') {
          if (CJK_RE_IN.test(trimmed)) return `${trimmed}${CJK_SFX} Benutzerberechtigungseinstellungen 🚀`;
          return `${L_NAME} · Benutzerberechtigungseinstellungen · ${CJK_SFX.slice(2, 20)} 🚀`;
        }
        if (CJK_RE_IN.test(trimmed)) {
          const target = Math.max(24, Math.ceil(trimmed.length * 2.5));
          let out = trimmed;
          while (out.length < target) out += CJK_SFX;
          return out.slice(0, target);
        }
        if (trimmed.length <= 16) return L_NAME;
        return `${L_NAME} — ${L_EMAIL} 🚀 ${CJK_SFX.slice(2, 18)}`;
      };

      const isIgnored = (el: Element | null): boolean => {
        let cur: Element | null = el;
        while (cur) {
          if (skipTags.has(cur.tagName)) return true;
          if (cur.hasAttribute('data-pixelgate-hide')) return true;
          for (const sel of ignore) {
            try {
              if (cur.matches(sel)) return true;
            } catch {
              // Invalid ignore selector guarded at config time.
            }
          }
          cur = cur.parentElement;
        }
        return false;
      };

      const customTouched = new Set<Element>();
      for (const [sel, val] of Object.entries(custom)) {
        try {
          for (const el of Array.from(rootEl.querySelectorAll(sel))) {
            if (isIgnored(el)) continue;
            const prev = el.textContent ?? '';
            el.textContent = val;
            customTouched.add(el);
            restores.push(() => {
              el.textContent = prev;
            });
          }
        } catch {
          // Ignore invalid selector.
        }
      }

      const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
      const textNodes: Text[] = [];
      let n = walker.nextNode();
      while (n) {
        const parent = n.parentElement;
        if (
          parent &&
          !isIgnored(parent) &&
          !customTouched.has(parent) &&
          (n.nodeValue?.trim().length ?? 0) > 0
        ) {
          const cs = getComputedStyle(parent);
          if (cs.display !== 'none' && cs.visibility !== 'hidden') textNodes.push(n as Text);
        }
        n = walker.nextNode();
      }

      for (const tn of textNodes) {
        const prev = tn.nodeValue ?? '';
        const next = transform(prev);
        if (next !== prev) {
          tn.nodeValue = next;
          restores.push(() => {
            tn.nodeValue = prev;
          });
        }
      }

      // Force layout reflow after mutations.
      void document.documentElement.scrollWidth;
      return restores.length;
    },
    { preset: opts.preset, ignore: opts.ignore, custom: opts.custom, scopedAttr: scoped ? scopeAttr : null },
  );

  try {
    const stressOverflow = await page.evaluate(() =>
      Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    );
    const stressNodes = await collectLayout(page, root, layoutOpts, timeoutMs);
    const { problems: stressLayout, dropped: stressDropped } = findLayoutProblems(stressNodes, layoutOpts);

    return evaluateStressDiff({
      preset: opts.preset,
      mutatedNodes,
      baselineOverflowPx: baseOverflow,
      stressOverflowPx: stressOverflow,
      baselineLayout: baseLayout,
      stressLayout,
      stressLayoutDropped: stressDropped,
    });
  } finally {
    await page
      .evaluate((attr) => {
        const w = window as unknown as { __pixelgateStressRestore?: Array<() => void> };
        const restores = w.__pixelgateStressRestore;
        if (restores) {
          for (let i = restores.length - 1; i >= 0; i--) restores[i]!();
          delete w.__pixelgateStressRestore;
        }
        if (attr) {
          document.querySelectorAll(`[${attr}]`).forEach((el) => el.removeAttribute(attr));
        }
      }, scoped ? scopeAttr : null)
      .catch(() => {});
  }
}
