// Collects a merged pull request from the GitHub event and git history, signs it with
// HMAC-SHA256 and POSTs it to an external service. Node built-ins only.
//
// Env: GITHUB_EVENT_PATH (set by Actions), UNDERSTOOD_WEBTRIGGER_URL, UNDERSTOOD_SECRET,
// GITHUB_TOKEN (optional, read-only: to list who reviewed the pull request).
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Keep in step with the receiving service's limits.
const LIMITS = { body: 20000, diff: 12000, files: 1000, commits: 250, commitMessage: 4000, labels: 50 };
const JIRA_KEY = /\b[A-Z][A-Z0-9]+-\d+\b/;
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const ATTEMPTS = 3;
const RETRY_DELAY_MS = 15_000;

const fail = (message) => {
  console.error(`::error::${message}`);
  process.exit(1);
};

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

// The head commit may live only on a deleted branch (e.g. after a squash merge);
// GitHub keeps it reachable as refs/pull/<n>/head.
function ensureCommit(sha, number) {
  try {
    git('cat-file', '-e', `${sha}^{commit}`);
  } catch {
    git('fetch', '--no-tags', '--quiet', 'origin', `+refs/pull/${number}/head:refs/remotes/origin/pr-${number}`);
  }
}

// One entry per changed file. -z keeps unusual paths intact; binary files report "-".
function changedFiles(range) {
  const fields = git('diff', '--numstat', '-z', '--no-renames', range).split('\0').filter(Boolean);
  return fields.slice(0, LIMITS.files).map((entry) => {
    const [additions, deletions, ...rest] = entry.split('\t');
    return { path: rest.join('\t'), additions: Number(additions) || 0, deletions: Number(deletions) || 0 };
  });
}

// Line counts of every tracked text file in the folders the change touched (at the merge commit),
// so the service can tell what share of a component the change rewrote. Files at the repository
// root are left out rather than scanning the whole repository.
function fileLines(files) {
  const dirs = [...new Set(files.map((f) => f.path).filter((p) => p.includes('/')).map((p) => p.slice(0, p.lastIndexOf('/') + 1)))];
  if (!dirs.length) return [];
  const tracked = git('ls-files', '-z', '--', ...dirs).split('\0').filter(Boolean).slice(0, LIMITS.files);
  return tracked.flatMap((path) => {
    try {
      const text = readFileSync(path, 'utf8');
      if (text.includes('\0')) return [];
      return [{ path, lines: text.split('\n').length - (text.endsWith('\n') ? 1 : 0) }];
    } catch {
      return [];
    }
  });
}

// Commit messages carry the trailers (e.g. Co-Authored-By) used to detect agents.
function commitMessages(base, head) {
  return git('log', '--format=%H%x1f%B%x1e', `${base}..${head}`)
    .split('\x1e')
    .map((record) => record.trim())
    .filter(Boolean)
    .slice(0, LIMITS.commits)
    .map((record) => {
      const [sha, message = ''] = record.split('\x1f');
      return { sha, message: message.trim().slice(0, LIMITS.commitMessage) };
    });
}

// Source changes first, so the truncated excerpt shows the code rather than docs or lockfiles.
function diffExcerpt(range) {
  const options = ['diff', '--no-color', '--no-ext-diff', range, '--'];
  const diff = git(...options, 'src/') + git(...options, '.', ':(exclude)src/');
  const marker = '\n[diff truncated]\n';
  return diff.length <= LIMITS.diff ? diff : diff.slice(0, LIMITS.diff - marker.length) + marker;
}

// Logins of people who reviewed the pull request or were asked to, without the author. Optional:
// any failure just sends no reviewers.
async function reviewersOf(event) {
  const pr = event.pull_request;
  const logins = (pr.requested_reviewers ?? []).map((u) => u.login);
  const token = process.env.GITHUB_TOKEN;
  if (token) {
    try {
      const response = await fetch(`${process.env.GITHUB_API_URL ?? 'https://api.github.com'}/repos/${event.repository.full_name}/pulls/${pr.number}/reviews?per_page=100`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok) logins.push(...(await response.json()).map((review) => review.user?.login).filter(Boolean));
      else console.log(`Could not list reviews: ${response.status}`);
    } catch (error) {
      console.log(`Could not list reviews: ${error.message}`);
    }
  }
  return [...new Set(logins)].filter((login) => login !== pr.user?.login).slice(0, 20);
}

function buildPayload(event) {
  const pr = event.pull_request;
  const number = pr.number;
  const baseSha = pr.base.sha;
  const headSha = pr.head.sha;
  ensureCommit(headSha, number);
  const range = `${baseSha}...${headSha}`;

  const title = pr.title ?? '';
  const body = (pr.body ?? '').slice(0, LIMITS.body);
  const branch = pr.head.ref;
  const files = changedFiles(range);
  const jiraKey = [branch, title, body].map((text) => JIRA_KEY.exec(text)?.[0]).find(Boolean) ?? null;

  return {
    schemaVersion: 1,
    repo: event.repository.full_name,
    number,
    title,
    body,
    url: pr.html_url,
    branch,
    author: pr.user?.login ?? 'unknown',
    mergedBy: pr.merged_by?.login ?? null,
    mergedAt: pr.merged_at,
    labels: (pr.labels ?? []).map((label) => label.name).slice(0, LIMITS.labels),
    baseSha,
    headSha,
    files,
    fileLines: fileLines(files),
    commits: commitMessages(baseSha, headSha),
    diff: diffExcerpt(range),
    jiraKey,
  };
}

async function post(url, body, signature) {
  for (let attempt = 1; ; attempt += 1) {
    let status;
    let text = '';
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-understood-signature': signature },
        body,
        signal: AbortSignal.timeout(30_000),
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      text = error.message;
    }
    console.log(`Attempt ${attempt}: ${status ?? 'network error'} ${text}`.trim());
    if (status >= 200 && status < 300) return;
    if (attempt === ATTEMPTS || (status && !RETRY_STATUSES.has(status))) {
      fail(`The service rejected the pull request (${status ?? 'network error'}).`);
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
  }
}

const url = process.env.UNDERSTOOD_WEBTRIGGER_URL;
const secret = process.env.UNDERSTOOD_SECRET;
if (!url || !secret) fail('Set the UNDERSTOOD_WEBTRIGGER_URL and UNDERSTOOD_SECRET repository secrets.');
const parsed = URL.canParse(url) ? new URL(url) : null;
const isLocal = parsed && ['localhost', '127.0.0.1'].includes(parsed.hostname);
if (!parsed || (parsed.protocol !== 'https:' && !isLocal)) fail('UNDERSTOOD_WEBTRIGGER_URL must be an https URL.');

const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
if (!event.pull_request?.merged) {
  console.log('Pull request was closed without merging; nothing to send.');
  process.exit(0);
}

const payload = { ...buildPayload(event), reviewers: await reviewersOf(event) };
const lines = payload.files.reduce((sum, f) => sum + f.additions + f.deletions, 0);
console.log(`Sending ${payload.repo}#${payload.number}: ${payload.files.length} files, ${lines} lines, ` +
  `${payload.commits.length} commits, ${payload.reviewers.length} reviewers, Jira key ${payload.jiraKey ?? 'none'}`);

const body = JSON.stringify(payload);
const signature = `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
await post(url, body, signature);
