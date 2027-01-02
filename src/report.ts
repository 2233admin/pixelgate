import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CheckName, FailOn, Impact, Status } from './config.js';
import { renderHtml } from './html.js';
import type { ClsFinding } from './cls.js';
import type { LayoutProblem } from './layout.js';
import type { StressFinding } from './stress.js';
import { safeName } from './names.js';
import { matchesAny } from './storybook.js';

/** Everything report/approve need: just the working directory. */
export interface OutDir {
  outDir: string;
}

/** One axe-core rule a snapshot violates. */
export interface A11yViolation {
  /** axe rule id, e.g. `image-alt`. */
  id: string;
  impact?: Impact;
  help: string;
  helpUrl: string;
  /** Elements that violate it. */
  nodes: number;
  /** Selectors of the first few of them. */
  targets: string[];
}

/** A snapshot's ARIA snapshot (`ariaSnapshot`), compared as text. */
export interface AriaResult {
  /** `removed`: a baseline with no ARIA snapshot this run (`approve --prune` deletes it). */
  status: 'unchanged' | 'changed' | 'added' | 'updated' | 'removed';
  /** Paths relative to `outDir`, forward slashes, like the screenshot's. */
  baseline?: string;
  current?: string;
  /** Unified diff baseline -> current (changed, updated). */
  patch?: string;
  /** `patch` was cut short (about 200 lines); the whole tree is in the `.aria.yml` file. */
  truncated?: boolean;
}

/** A request that got a status of 400 or more (`status`), or none at all (`failure`). */
export interface HttpError {
  url: string;
  method: string;
  /** Playwright's resource type: `document`, `image`, `fetch`, ... */
  resourceType: string;
  status?: number;
  /** The browser's error, e.g. `net::ERR_CONNECTION_REFUSED`. */
  failure?: string;
}

/** Per snapshot and check: how many distinct console errors / failed requests a result keeps. */
export const MAX_LOGGED = 20;

export interface SnapshotResult {
  target: string;
  name: string;
  status: Status;
  /** Paths relative to `outDir`, forward slashes. */
  baseline?: string;
  current?: string;
  diff?: string;
  diffPixels?: number;
  diffRatio?: number;
  sizeChanged?: boolean;
  /** Comparator's explanation, e.g. `SSIM 0.9731 < 0.99`. */
  message?: string;
  error?: string;
  pageErrors?: string[];
  /** Console errors while rendering (`checks.consoleErrors`), distinct, at most `MAX_LOGGED`. */
  consoleErrors?: string[];
  /** Distinct console errors past `MAX_LOGGED`. */
  consoleErrorsDropped?: number;
  /** Failed requests while rendering (`checks.httpErrors`), distinct, at most `MAX_LOGGED`. */
  httpErrors?: HttpError[];
  /** Distinct failed requests past `MAX_LOGGED`. */
  httpErrorsDropped?: number;
  /** Hostnames `allowedHostnames` blocked while rendering (why an asset may be missing). */
  blocked?: string[];
  /** Full size of a screenshot that `maxHeight`/`maxWidth` cut off (CSS px). */
  capped?: { width: number; height: number };
  /** Stylesheets `applyPseudoClasses` could not read, so their `:hover` etc. rules were not forced. */
  unreadableStylesheets?: string[];
  /** axe-core violations (`checks.a11y`). */
  a11y?: A11yViolation[];
  /** CSS pixels the page reaches past the right edge of the viewport (`checks.overflow`). */
  overflowPx?: number;
  /** Geometry findings (`checks.layout`): overlap, clipped, target. */
  layout?: LayoutProblem[];
  /** Findings past the cap. */
  layoutDropped?: number;
  /** Cumulative Layout Shift finding (`checks.cls`), when exceeded or unsupported. */
  cls?: ClsFinding;
  /** Worst-case content stress finding (`checks.stress`), when new overflow/layout issues appear. */
  stress?: StressFinding;
  /**
   * The ARIA snapshot (`ariaSnapshot`). Its status is folded into `status` (the more serious
   * of the two), so a row can be `changed` with identical pixels: then `current` is unset.
   */
  aria?: AriaResult;
}

export interface Report {
  version: 1;
  createdAt: string;
  failed: boolean;
  failOn: FailOn[];
  /** Per status, and per check: how many snapshots have that finding. */
  summary: Record<Status | CheckName, number> & { total: number };
  results: SnapshotResult[];
}

export const rel = (o: OutDir, p: string) => path.relative(o.outDir, p).split(path.sep).join('/');
/** `ext` includes the dot. Diffs are always `.png`. */
export const baselinePath = (o: OutDir, target: string, name: string, ext = '.png') =>
  path.join(o.outDir, 'baseline', target, `${safeName(name)}${ext}`);
export const currentPath = (o: OutDir, target: string, name: string, ext = '.png') =>
  path.join(o.outDir, 'current', target, `${safeName(name)}${ext}`);
export const diffPath = (o: OutDir, target: string, name: string) =>
  path.join(o.outDir, 'diff', target, `${safeName(name)}.png`);
export const reportDir = (o: OutDir) => path.join(o.outDir, 'report');

const ORDER: Status[] = ['error', 'changed', 'removed', 'added', 'updated', 'unchanged'];

export function sortResults(results: SnapshotResult[]): SnapshotResult[] {
  return results.sort(
    (a, b) =>
      ORDER.indexOf(a.status) - ORDER.indexOf(b.status) ||
      a.name.localeCompare(b.name) ||
      a.target.localeCompare(b.target),
  );
}

/** Check findings of a result. They come from the result's fields, never its status, so `approve` cannot clear them. */
export function checkFindings(r: SnapshotResult): CheckName[] {
  const found: CheckName[] = [];
  if (r.pageErrors?.length) found.push('pageErrors');
  if (r.a11y?.length) found.push('a11y');
  if (r.overflowPx) found.push('overflow');
  if (r.layout?.length) found.push('layout');
  if (r.cls?.exceeded) found.push('cls');
  if (r.stress) found.push('stress');
  if (r.consoleErrors?.length) found.push('consoleErrors');
  if (r.httpErrors?.length) found.push('httpErrors');
  return found;
}

export function summarize(results: SnapshotResult[], failOn: FailOn[]): Pick<Report, 'summary' | 'failed'> {
  const summary = {
    total: results.length,
    unchanged: 0,
    changed: 0,
    added: 0,
    updated: 0,
    removed: 0,
    error: 0,
    pageErrors: 0,
    a11y: 0,
    overflow: 0,
    layout: 0,
    cls: 0,
    stress: 0,
    consoleErrors: 0,
    httpErrors: 0,
  };
  for (const r of results) {
    summary[r.status]++;
    for (const c of checkFindings(r)) summary[c]++;
  }
  return { summary, failed: failOn.some((s) => summary[s] > 0) };
}

export function buildReport(results: SnapshotResult[], failOn: FailOn[]): Report {
  return { version: 1, createdAt: new Date().toISOString(), failOn, ...summarize(results, failOn), results: sortResults(results) };
}

export async function writeReport(o: OutDir, report: Report): Promise<void> {
  await mkdir(reportDir(o), { recursive: true });
  await writeFile(path.join(reportDir(o), 'report.json'), JSON.stringify(report, null, 2));
  await writeFile(path.join(reportDir(o), 'index.html'), renderHtml(report));
}

export async function readReport(o: OutDir): Promise<Report> {
  const file = path.join(reportDir(o), 'report.json');
  if (!existsSync(file)) throw new Error(`No report at ${file}. Run \`pixelgate run\` (or Vitest with the pixelgate reporter) first.`);
  return JSON.parse(await readFile(file, 'utf8')) as Report;
}

export interface ApproveOptions {
  only?: string[];
  /** Also delete baselines reported as `removed`. */
  prune?: boolean;
  /**
   * Out dir of another run to approve from, e.g. a CI artifact downloaded with
   * `gh run download`: its report and screenshots are read, baselines are written
   * to `o`. This is how a Windows/macOS machine accepts Linux CI baselines.
   */
  from?: string;
}

/** `rel` resolved under `dir`; throws if it points outside (the report may come from a download). */
function inside(dir: string, rel: string): string {
  const abs = path.resolve(dir, rel);
  const back = path.relative(dir, abs);
  if (!back || back.startsWith('..') || path.isAbsolute(back)) throw new Error(`Report path escapes ${dir}: ${rel}`);
  return abs;
}

/** Ensures `relPath` points strictly inside `<o>/baseline/`. */
function insideBaseline(o: OutDir, relPath: string): string {
  const baselineRoot = path.join(o.outDir, 'baseline');
  const abs = inside(o.outDir, relPath);
  const back = path.relative(baselineRoot, abs);
  if (!back || back.startsWith('..') || path.isAbsolute(back)) throw new Error(`Baseline path escapes ${baselineRoot}: ${relPath}`);
  return abs;
}

/** Copies `srcRel` (under the source out dir) to `<o>/baseline/<target>/`; returns the new baseline path. */
async function promote(source: OutDir, o: OutDir, target: string, srcRel: string | undefined): Promise<string | undefined> {
  const src = srcRel && inside(source.outDir, srcRel);
  if (!src || !existsSync(src)) return undefined;
  const baselineRoot = path.join(o.outDir, 'baseline');
  const dest = inside(baselineRoot, path.join(target, path.basename(src)));
  await mkdir(path.dirname(dest), { recursive: true });
  await copyFile(src, dest);
  return rel(o, dest);
}

/** Promote current screenshots (and ARIA snapshots) to baseline for changed/added snapshots in the last report. */
export async function approve(o: OutDir, opts: ApproveOptions = {}): Promise<SnapshotResult[]> {
  const source: OutDir = opts.from ? { outDir: path.resolve(opts.from) } : o;
  const report = await readReport(source);
  const done: SnapshotResult[] = [];
  for (const r of report.results) {
    if (opts.only?.length && !matchesAny(r.name, opts.only)) continue;
    const take = r.status === 'changed' || r.status === 'added' || (opts.from !== undefined && r.status === 'updated');
    let acted = false;
    if (take) {
      // Paths come from the report, so the file format (png/jpg/...) is whatever the run wrote.
      // Mode `new` and Vitest write a brand-new reference straight to baseline; in place there is
      // nothing to copy then, but from another run that baseline is the screenshot to take.
      const shotSrc = r.current ?? (opts.from ? r.baseline : undefined);
      if (shotSrc) {
        const promoted = await promote(source, o, r.target, shotSrc);
        if (!promoted) throw new Error(`Cannot approve "${r.name}" (${r.target}): source file missing (${shotSrc})`);
        r.baseline = promoted;
        acted = true;
      } else if (!opts.from && r.status === 'added' && r.baseline) {
        if (!existsSync(insideBaseline(o, r.baseline))) {
          throw new Error(`Cannot approve "${r.name}" (${r.target}): baseline file missing (${r.baseline})`);
        }
        acted = true;
      }
      // The ARIA snapshot is approved with the screenshot, by the same rules.
      const a = r.aria;
      if (a && a.status !== 'unchanged' && a.status !== 'removed') {
        const ariaSrc = a.current ?? (opts.from ? a.baseline : undefined);
        if (ariaSrc) {
          const promoted = await promote(source, o, r.target, ariaSrc);
          if (!promoted) throw new Error(`Cannot approve "${r.name}" (${r.target}): source ARIA file missing (${ariaSrc})`);
          a.baseline = promoted;
          acted = true;
        } else if (!opts.from && a.status === 'added' && a.baseline) {
          if (!existsSync(insideBaseline(o, a.baseline))) {
            throw new Error(`Cannot approve "${r.name}" (${r.target}): ARIA baseline missing (${a.baseline})`);
          }
          acted = true;
        }
      }
    }
    if (opts.prune && r.status === 'removed' && r.baseline) {
      await unlink(insideBaseline(o, r.baseline)).catch(() => {});
      acted = true;
    }
    if (opts.prune && r.aria?.status === 'removed' && r.aria.baseline) {
      await unlink(insideBaseline(o, r.aria.baseline)).catch(() => {});
      acted = true;
    }
    if (acted) done.push(r);
  }
  // The source report belongs to the other run; leave it as downloaded.
  if (opts.from) return done;
  // Reflect the approval in the report so a re-opened review page is not stale.
  const key = (r: SnapshotResult) => `${r.target}\0${r.name}`;
  const approved = new Set(done.map(key));
  const settled = ({
    aria,
    current: _current,
    diff: _diff,
    diffPixels: _diffPixels,
    diffRatio: _diffRatio,
    sizeChanged: _sizeChanged,
    message: _message,
    ...r
  }: SnapshotResult): SnapshotResult => {
    const out: SnapshotResult = { ...r, status: 'unchanged' };
    // An approved ARIA snapshot now matches. A removed one stays reported until it is pruned,
    // so a later `approve --prune` still finds the stray `.aria.yml`.
    if (aria?.status === 'removed') {
      if (!opts.prune) out.aria = aria;
    } else if (aria) out.aria = { status: 'unchanged', baseline: aria.baseline };
    return out;
  };
  const results = report.results
    .filter((r) => !(r.status === 'removed' && approved.has(key(r))))
    .map((r) => (approved.has(key(r)) ? settled(r) : r));
  await writeReport(o, { ...report, ...summarize(results, report.failOn), results });
  return done;
}
