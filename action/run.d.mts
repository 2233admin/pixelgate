export function splitArgs(input: string): string[];
export function shellQuote(arg: string): string;
export function safeArtifactSlug(id: string): string;
export function buildAcceptCommand(opts: { wd: string; runId: string; repo: string; id: string; cmdArgs: string[] }): string;
export function runActionRun(env?: Record<string, string | undefined>, spawn?: unknown): { code: number; result: string };
export function runActionSummary(env?: Record<string, string | undefined>, spawn?: unknown): { file: string; markdown: string };
