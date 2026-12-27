// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Claude Code work done in the cloud. Those sessions run
 * where no hook of the owner's is installed, but their commits carry a
 * "Claude-Session:" line. Two commits of one session within an hour
 * bound a stretch of work; the later commit's subject says what came of
 * it. Work that never became a commit stays unknown and is not guessed.
 */

const GITHUB_API = 'https://api.github.com';
const SESSION_RE = /^Claude-Session: \S*\/(session_\w+)\s*$/m;
/** The same break that splits a stretch of work in the diary. */
const BREAK_MS = 60 * 60_000;
/** Pushes can come long after the commits. */
export const LOOK_BACK_MS = 48 * 3600_000;
/** Within the free tier's 50 subrequests. */
const MAX_REQUESTS = 45;

export const CLOUD_DEVICE = 'claude-cloud';

/**
 * Turns commits into records, one per pair of neighbouring commits, so
 * that a record never changes once its later commit exists.
 * @param {!Array<{repo: string, sha: string, atMs: number,
 *     message: string}>} commits
 * @return {!Array<!Object>} Records for the ingest pipeline.
 */
export function recordsFromCommits(commits) {
  const sessions = new Map();
  for (const commit of commits) {
    const session = SESSION_RE.exec(commit.message)?.[1];
    if (!session) continue;
    const key = `${session}:${commit.repo}`;
    if (!sessions.has(key)) sessions.set(key, new Map());
    // By time, not hash: a rebase keeps the author date.
    sessions.get(key).set(commit.atMs, {...commit, session});
  }
  const records = [];
  for (const byTime of sessions.values()) {
    const list = [...byTime.values()].sort((a, b) => a.atMs - b.atMs);
    for (let i = 1; i < list.length; i++) {
      const {session, repo, atMs, message} = list[i];
      const startMs = list[i - 1].atMs;
      if (atMs - startMs > BREAK_MS) continue;
      const subject = message.split('\n')[0].trim().slice(0, 60);
      records.push({
        source: 'github', kind: 'session', app: 'Claude Code',
        start_ms: startMs, end_ms: atMs,
        title: subject, project: repo,
        passive: true, input_active: false,
        idempotency_key: `${CLOUD_DEVICE}:${session}:${repo}:${atMs}`,
        meta: {session_id: session, context: {result: subject}},
      });
    }
  }
  return records;
}

/**
 * Reads the commits the owner pushed lately, on every branch: GitHub's
 * commit search only knows default branches.
 * @param {string} token Read-only token (Contents).
 * @param {number} fromMs
 * @param {function(string, !Object=): !Promise<!Response>} fetchFn
 * @return {!Promise<!Array<!Object>>} Input of recordsFromCommits.
 */
export async function pushedCommits(token, fromMs, fetchFn) {
  let left = MAX_REQUESTS;
  const get = async (path) => {
    left--;
    const response = await fetchFn(GITHUB_API + path, {headers: {
      'authorization': 'Bearer ' + token,
      'accept': 'application/vnd.github+json',
      'user-agent': 'activity-log',
    }});
    if (!response.ok) {
      const error = new Error('github: HTTP ' + response.status);
      error.status = response.status;
      throw error;
    }
    return response.json();
  };
  // A repository the token cannot open must not hide the others.
  const orNone = (promise) => promise.catch((e) => {
    if (e.status === 401 || e.status === 429) throw e;
    return [];
  });
  const {login} = await get('/user');
  const repos = (await get('/user/repos?sort=pushed&per_page=30'))
      .filter((r) => Date.parse(r.pushed_at) >= fromMs);
  const commits = [];
  for (const repo of repos) {
    if (left < 2) break;
    const pushes = await orNone(get(`/repos/${repo.full_name}/activity` +
        `?time_period=week&per_page=100&actor=${login}`));
    // Newest first: the first push of a branch is where it stands.
    const heads = new Map();
    for (const push of pushes) {
      if (Date.parse(push.timestamp) >= fromMs &&
          push.activity_type !== 'branch_deletion' && !heads.has(push.ref)) {
        heads.set(push.ref, push.after);
      }
    }
    for (const sha of new Set(heads.values())) {
      if (left < 1) break;
      const list = await orNone(get(`/repos/${repo.full_name}/commits` +
          `?sha=${sha}&since=${new Date(fromMs).toISOString()}&per_page=100`));
      commits.push(...list.map((c) => ({
        repo: repo.name, sha: c.sha,
        atMs: Date.parse(c.commit.author.date), message: c.commit.message,
      })));
    }
  }
  return commits;
}
