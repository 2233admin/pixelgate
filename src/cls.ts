import type { CDPSession, Page } from 'playwright';
import type { BrowserName } from './config.js';

/** Core Web Vitals "Good" CLS threshold (also the default gate threshold). */
export const DEFAULT_MAX_CLS = 0.1;
export const DEFAULT_CLS_MAX_ENTRIES = 10;
export const CLS_THROTTLES = ['slow-3g', 'fast-3g'] as const;

export type ClsThrottle = (typeof CLS_THROTTLES)[number] | false;

export interface ClsOptions {
  /** Maximum allowed session-window CLS score. Default `0.1`. */
  maxScore?: number;
  /** Optional Chromium CDP network throttling preset to reproduce cold-load shifts. Default `false`. */
  throttle?: ClsThrottle;
  /** Disable the browser HTTP cache via Chromium CDP before navigating. Default `false`. */
  disableCache?: boolean;
  /** Maximum number of individual layout-shift entries kept in the report. Default `10`. */
  maxEntries?: number;
}

export type ResolvedClsOptions = Required<ClsOptions>;

export interface ClsRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ClsSource {
  selector: string;
  prevRect: ClsRect;
  currRect: ClsRect;
  deltaX: number;
  deltaY: number;
}

export interface ClsEntry {
  value: number;
  startTimeMs: number;
  sources: ClsSource[];
}

export interface RawClsEntry extends ClsEntry {
  hadRecentInput?: boolean;
}

export interface RawClsMeasurement {
  supported: boolean;
  entries: RawClsEntry[];
}

export interface ClsFinding {
  /** Core Web Vitals maximum session-window CLS score (<= 1s gap, <= 5s span). */
  score: number;
  /** Total sum of unexpected layout-shift values during the capture. */
  totalScore: number;
  /** Configured maximum allowed CLS score. */
  threshold: number;
  /** True when `score > threshold` (gates when `'cls'` is in `failOn`). */
  exceeded: boolean;
  /** True on engines without `layout-shift` PerformanceObserver (never silently passed). */
  unsupported?: boolean;
  /** Top unexpected layout-shift entries, sorted by shift value descending. */
  entries: ClsEntry[];
  /** Unexpected shift entries omitted past `maxEntries`. */
  dropped?: number;
  expected: string;
  actual: string;
  fix: string;
}

const round = (n: number, digits: number) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

/**
 * Core Web Vitals session-window CLS: groups unexpected shifts separated by <= 1000 ms
 * within a maximum 5000 ms window, returning the maximum window score and total sum.
 */
export function computeSessionWindowCls(entries: RawClsEntry[]): {
  score: number;
  totalScore: number;
  unexpected: ClsEntry[];
} {
  const unexpected = entries
    .filter((e) => !e.hadRecentInput && Number.isFinite(e.value) && e.value > 0)
    .map((e) => ({
      value: round(e.value, 4),
      startTimeMs: round(e.startTimeMs, 1),
      sources: e.sources ?? [],
    }))
    .sort((a, b) => a.startTimeMs - b.startTimeMs);

  let maxWindow = 0;
  let windowSum = 0;
  let windowStart = 0;
  let prevTime = 0;
  let total = 0;

  for (const e of unexpected) {
    total += e.value;
    if (windowSum === 0 || e.startTimeMs - prevTime > 1000 || e.startTimeMs - windowStart > 5000) {
      windowStart = e.startTimeMs;
      windowSum = e.value;
    } else {
      windowSum += e.value;
    }
    prevTime = e.startTimeMs;
    if (windowSum > maxWindow) maxWindow = windowSum;
  }

  return {
    score: round(maxWindow, 4),
    totalScore: round(total, 4),
    unexpected,
  };
}

function summarizeTopShift(entries: ClsEntry[]): string {
  const top = entries[0];
  if (!top) return '';
  const src = top.sources[0];
  if (!src) return ` (largest shift ${top.value.toFixed(4)} at ${top.startTimeMs}ms)`;
  const dirs: string[] = [];
  if (src.deltaX !== 0) dirs.push(`dx=${src.deltaX > 0 ? '+' : ''}${src.deltaX}px`);
  if (src.deltaY !== 0) dirs.push(`dy=${src.deltaY > 0 ? '+' : ''}${src.deltaY}px`);
  const move = dirs.length ? ` moved ${dirs.join(', ')}` : '';
  return ` (largest: ${src.selector}${move}, shift ${top.value.toFixed(4)} at ${top.startTimeMs}ms)`;
}

/** Pure evaluation of collected layout-shift entries against `opts`. */
export function evaluateCls(raw: RawClsMeasurement, opts: ResolvedClsOptions): ClsFinding | undefined {
  const expected = `CLS <= ${opts.maxScore}`;
  if (!raw.supported) {
    return {
      score: 0,
      totalScore: 0,
      threshold: opts.maxScore,
      exceeded: false,
      unsupported: true,
      entries: [],
      expected,
      actual: 'layout-shift PerformanceObserver is not supported by this browser engine',
      fix: 'Run `checks.cls` on a Chromium target to measure Cumulative Layout Shift',
    };
  }
  const { score, totalScore, unexpected } = computeSessionWindowCls(raw.entries);
  if (score <= opts.maxScore) return undefined;

  const sorted = [...unexpected].sort((a, b) => b.value - a.value || a.startTimeMs - b.startTimeMs);
  const kept = sorted.slice(0, opts.maxEntries);
  const dropped = sorted.length - kept.length;

  return {
    score,
    totalScore,
    threshold: opts.maxScore,
    exceeded: true,
    entries: kept,
    ...(dropped > 0 ? { dropped } : {}),
    expected,
    actual: `CLS ${score.toFixed(4)} across ${unexpected.length} unexpected shift${unexpected.length === 1 ? '' : 's'}${summarizeTopShift(kept)}`,
    fix: 'Reserve explicit width/height or aspect-ratio on media/banners, pre-allocate skeleton height for async content, match fallback font metrics, or use font-variant-numeric: tabular-nums for dynamic numbers',
  };
}

const THROTTLE_PROFILES: Record<'slow-3g' | 'fast-3g', { latency: number; downloadThroughput: number; uploadThroughput: number }> = {
  'slow-3g': { latency: 400, downloadThroughput: (500 * 1024) / 8, uploadThroughput: (500 * 1024) / 8 },
  'fast-3g': { latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: (750 * 1024) / 8 },
};

/**
 * Installs a buffered `layout-shift` PerformanceObserver before navigation and
 * optionally enables Chromium CDP network throttling / cache disabling.
 */
export async function installClsObserver(
  page: Page,
  browser: BrowserName,
  opts: ResolvedClsOptions,
): Promise<{ cleanup: () => Promise<void> }> {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __pixelgateCls?: {
        supported: boolean;
        frozen: boolean;
        entries: RawClsEntry[];
        observer?: PerformanceObserver;
      };
    };
    const supported =
      typeof PerformanceObserver !== 'undefined' &&
      Array.isArray(PerformanceObserver.supportedEntryTypes) &&
      PerformanceObserver.supportedEntryTypes.includes('layout-shift');

    const state: NonNullable<typeof w.__pixelgateCls> = { supported, frozen: false, entries: [] };
    w.__pixelgateCls = state;
    if (!supported) return;

    const describe = (node: Node | null | undefined): string => {
      if (!node || node.nodeType !== 1) return '(detached)';
      const el = node as Element;
      const tag = el.tagName.toLowerCase();
      if (el.id) return `${tag}#${el.id}`;
      const cls =
        typeof el.className === 'string'
          ? el.className
              .trim()
              .split(/\s+/)
              .filter(Boolean)
              .slice(0, 2)
              .map((c) => `.${c}`)
              .join('')
          : '';
      const self = `${tag}${cls}`;
      const parent = el.parentElement;
      if (!parent || parent === document.body || parent === document.documentElement) return self;
      const pTag = parent.tagName.toLowerCase();
      const pId = parent.id ? `#${parent.id}` : '';
      return `${pTag}${pId} > ${self}`;
    };

    const rectOf = (r: DOMRectReadOnly | undefined): ClsRect => ({
      x: Math.round((r?.x ?? 0) * 10) / 10,
      y: Math.round((r?.y ?? 0) * 10) / 10,
      width: Math.round((r?.width ?? 0) * 10) / 10,
      height: Math.round((r?.height ?? 0) * 10) / 10,
    });

    const record = (list: PerformanceEntry[]) => {
      if (state.frozen) return;
      for (const raw of list) {
        const e = raw as PerformanceEntry & {
          value?: number;
          hadRecentInput?: boolean;
          sources?: Array<{ node?: Node | null; previousRect?: DOMRectReadOnly; currentRect?: DOMRectReadOnly }>;
        };
        if (e.hadRecentInput || !e.value || e.value <= 0) continue;
        const sources: ClsSource[] = [];
        for (const s of (e.sources ?? []).slice(0, 5)) {
          const prevRect = rectOf(s.previousRect);
          const currRect = rectOf(s.currentRect);
          sources.push({
            selector: describe(s.node),
            prevRect,
            currRect,
            deltaX: Math.round((currRect.x - prevRect.x) * 10) / 10,
            deltaY: Math.round((currRect.y - prevRect.y) * 10) / 10,
          });
        }
        state.entries.push({
          value: e.value,
          startTimeMs: e.startTime,
          hadRecentInput: false,
          sources,
        });
      }
    };

    try {
      const obs = new PerformanceObserver((list) => record(list.getEntries()));
      obs.observe({ type: 'layout-shift', buffered: true });
      state.observer = obs;
    } catch {
      state.supported = false;
    }
  });

  let cdp: CDPSession | undefined;
  if (browser === 'chromium' && (opts.throttle || opts.disableCache)) {
    cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    if (opts.disableCache) await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    if (opts.throttle) {
      const profile = THROTTLE_PROFILES[opts.throttle];
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: profile.latency,
        downloadThroughput: profile.downloadThroughput,
        uploadThroughput: profile.uploadThroughput,
      });
    }
  }

  return {
    cleanup: async () => {
      if (cdp) await cdp.detach().catch(() => {});
    },
  };
}

/** Flushes pending layout-shift records, freezes the observer, and evaluates CLS against `opts`. */
export async function collectCls(page: Page, opts: ResolvedClsOptions): Promise<ClsFinding | undefined> {
  const raw = await page.evaluate((): RawClsMeasurement => {
    const w = window as unknown as {
      __pixelgateCls?: {
        supported: boolean;
        frozen: boolean;
        entries: RawClsEntry[];
        observer?: PerformanceObserver;
      };
    };
    const state = w.__pixelgateCls;
    if (state) {
      if (state.supported && state.observer && !state.frozen) {
        try {
          const pending = state.observer.takeRecords();
          for (const rawEntry of pending) {
            const e = rawEntry as PerformanceEntry & {
              value?: number;
              hadRecentInput?: boolean;
              sources?: Array<{ node?: Node | null; previousRect?: DOMRectReadOnly; currentRect?: DOMRectReadOnly }>;
            };
            if (e.hadRecentInput || !e.value || e.value <= 0) continue;
            const sources: ClsSource[] = (e.sources ?? []).slice(0, 5).map((s) => {
              const prevRect: ClsRect = {
                x: Math.round((s.previousRect?.x ?? 0) * 10) / 10,
                y: Math.round((s.previousRect?.y ?? 0) * 10) / 10,
                width: Math.round((s.previousRect?.width ?? 0) * 10) / 10,
                height: Math.round((s.previousRect?.height ?? 0) * 10) / 10,
              };
              const currRect: ClsRect = {
                x: Math.round((s.currentRect?.x ?? 0) * 10) / 10,
                y: Math.round((s.currentRect?.y ?? 0) * 10) / 10,
                width: Math.round((s.currentRect?.width ?? 0) * 10) / 10,
                height: Math.round((s.currentRect?.height ?? 0) * 10) / 10,
              };
              const el = s.node && s.node.nodeType === 1 ? (s.node as Element) : null;
              const selector = el
                ? el.id
                  ? `${el.tagName.toLowerCase()}#${el.id}`
                  : el.tagName.toLowerCase()
                : '(detached)';
              return {
                selector,
                prevRect,
                currRect,
                deltaX: Math.round((currRect.x - prevRect.x) * 10) / 10,
                deltaY: Math.round((currRect.y - prevRect.y) * 10) / 10,
              };
            });
            state.entries.push({ value: e.value, startTimeMs: e.startTime, hadRecentInput: false, sources });
          }
          state.observer.disconnect();
        } catch {
          // Ignore disconnect errors on navigating frames.
        }
      }
      state.frozen = true;
      return { supported: state.supported, entries: state.entries };
    }
    const supported =
      typeof PerformanceObserver !== 'undefined' &&
      Array.isArray(PerformanceObserver.supportedEntryTypes) &&
      PerformanceObserver.supportedEntryTypes.includes('layout-shift');
    return { supported, entries: [] };
  });

  return evaluateCls(raw, opts);
}
