// Create or update this job's pixelgate comment on the pull request. The comment is found by
// its author (this token's identity) and its first line, the marker
// `pixelgate summary --id <artifact-name>` writes. Failures are
// warnings: a fork pull request's token cannot comment, and the gate result stands anyway.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FETCH_TIMEOUT_MS = 30_000;

export function commentMarker(id = 'pixelgate') {
  return `<!-- ${String(id).replace(/-->/g, '')} -->`;
}

/** A passing run with no earlier comment posts nothing (matches action.yml & README). */
export function shouldPostComment(result, hasExisting) {
  return hasExisting || result !== 'pass';
}

export async function runComment(env = process.env, fetchFn = fetch) {
  const api = env.GITHUB_API_URL ?? 'https://api.github.com';
  const repo = env.GITHUB_REPOSITORY;
  const pr = env.PG_PR;
  const token = env.PG_TOKEN ?? '';
  const marker = commentMarker(env.PG_ID ?? 'pixelgate');
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'content-type': 'application/json',
  };

  const redactToken = (s) => (token ? String(s).split(token).join('***') : String(s));

  async function gh(method, url, data) {
    const res = await fetchFn(url, {
      method,
      headers,
      body: data && JSON.stringify(data),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res.json();
  }

  // Who this token comments as. GITHUB_TOKEN may not call /user; it always posts as github-actions[bot].
  async function self() {
    try {
      return (await gh('GET', `${api}/user`)).login;
    } catch {
      return 'github-actions[bot]';
    }
  }

  try {
    const body = readFileSync(env.PG_BODY_FILE, 'utf8');
    const me = await self();
    let existing;
    for (let page = 1; ; page++) {
      const list = await gh('GET', `${api}/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`);
      // Our own comment only: someone quoting the marker must not take over the report.
      for (const c of list) if (c.user?.login === me && c.body?.startsWith(marker)) existing = c;
      if (list.length < 100) break;
    }
    if (existing) {
      const c = await gh('PATCH', `${api}/repos/${repo}/issues/comments/${existing.id}`, { body });
      console.log(`Updated ${c.html_url}`);
      return { action: 'updated', url: c.html_url };
    }
    if (shouldPostComment(env.PG_RESULT, false)) {
      const c = await gh('POST', `${api}/repos/${repo}/issues/${pr}/comments`, { body });
      console.log(`Commented ${c.html_url}`);
      return { action: 'created', url: c.html_url };
    }
    console.log('Gate passed and there is no earlier comment: nothing to post.');
    return { action: 'skipped' };
  } catch (e) {
    const msg = redactToken(e instanceof Error ? e.message : e);
    console.log(`::warning title=pixelgate::Could not comment on the pull request: ${msg}`);
    return { action: 'warning', warning: msg };
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) await runComment();
