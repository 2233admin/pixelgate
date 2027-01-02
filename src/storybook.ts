import type { PageSnap, StorybookSource } from './config.js';

interface IndexEntry {
  id: string;
  type?: string;
  title?: string;
  name?: string;
}

/** Storybook 7+ `index.json` ({ entries }) or 6.x `stories.json` ({ stories }). */
export interface StorybookIndex {
  entries?: Record<string, IndexEntry>;
  stories?: Record<string, IndexEntry>;
}

export function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

export function matchesAny(value: string, globs: string[] | undefined): boolean {
  return (globs ?? []).some((g) => globToRegExp(g).test(value));
}

export function storiesFromIndex(index: StorybookIndex, source: StorybookSource): PageSnap[] {
  const base = source.url.replace(/\/+$/, '');
  const entries = Object.values(index.entries ?? index.stories ?? {});
  return entries
    .filter((e) => (e.type ?? 'story') === 'story')
    .filter((e) => !source.include?.length || matchesAny(e.id, source.include))
    .filter((e) => !matchesAny(e.id, source.exclude))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((e) => ({
      name: e.id,
      url: `${base}/iframe.html?id=${encodeURIComponent(e.id)}&viewMode=story`,
      selector: source.selector ?? '#storybook-root',
      fullPage: false,
      ...(source.mask?.length ? { mask: source.mask } : {}),
      ...(source.ariaSnapshot !== undefined ? { ariaSnapshot: source.ariaSnapshot } : {}),
      ...(source.includeOutlinesAndShadows !== undefined ? { includeOutlinesAndShadows: source.includeOutlinesAndShadows } : {}),
    }));
}

export async function fetchStorybookPages(source: StorybookSource, timeoutMs = 30_000): Promise<PageSnap[]> {
  const base = source.url.replace(/\/+$/, '');
  for (const file of ['index.json', 'stories.json']) {
    const res = await fetch(`${base}/${file}`, { signal: AbortSignal.timeout(timeoutMs) }).catch(() => undefined);
    if (!res?.ok) continue;
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      continue;
    }
    if (parsed && typeof parsed === 'object' && ('entries' in parsed || 'stories' in parsed)) {
      return storiesFromIndex(parsed as StorybookIndex, source);
    }
  }
  throw new Error(`Could not read ${base}/index.json or ${base}/stories.json. Is Storybook running?`);
}
