export function redact(s: unknown, token: string, auth: string): string;
export function insideDir(root: string, relPath: string): string;
export function collectImageFiles(outDir: string, report: { results?: Array<{ status: string; baseline?: string; current?: string; diff?: string }> }): Set<string>;
export function runImages(env?: Record<string, string | undefined>): { pushed: number; sha?: string; base?: string; warning?: string };
