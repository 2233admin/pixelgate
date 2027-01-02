export function commentMarker(id?: string): string;
export function shouldPostComment(result: string | undefined, hasExisting: boolean): boolean;
export function runComment(env?: Record<string, string | undefined>, fetchFn?: unknown): Promise<{ action: string; url?: string; warning?: string }>;
