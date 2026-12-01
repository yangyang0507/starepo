import { Octokit } from '@octokit/rest';
import { createOAuthDeviceAuth } from '@octokit/auth-oauth-device';
import { RepoInput } from './storage.js';
import { createInterface } from 'readline';
import { copyToClipboard, openUrl } from './system.js';
import { note, Spinner, style, warn } from './term.js';

// GitHub OAuth App client ID for device flow (public, non-secret)
const GITHUB_CLIENT_ID = 'Ov23liAWejDY5000tT9s';
const MAX_RATE_LIMIT_RETRIES = 2;
const MAX_RETRY_WAIT_SECONDS = 60;
const FETCH_CONCURRENCY = 5;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRateLimitWaitSeconds(err: unknown): number | null {
  if (!isRecord(err)) return null;
  const status = err.status;
  if (status !== 403 && status !== 429) return null;
  const response = isRecord(err.response) ? err.response : null;
  const headers = response && isRecord(response.headers) ? response.headers : null;
  if (!headers) return null;

  const retryAfter = headers['retry-after'];
  if (retryAfter !== undefined) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs, MAX_RETRY_WAIT_SECONDS);
  }

  if (String(headers['x-ratelimit-remaining']) === '0') {
    const reset = Number(headers['x-ratelimit-reset']);
    if (Number.isFinite(reset)) {
      const waitSec = Math.max(1, Math.ceil(reset - Date.now() / 1000));
      return Math.min(waitSec, MAX_RETRY_WAIT_SECONDS);
    }
  }

  return null;
}

export function createOctokit(token: string): Octokit {
  const octokit = new Octokit({ auth: token });
  octokit.hook.wrap('request', async (request, options) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await request(options);
      } catch (err) {
        const waitSec = attempt < MAX_RATE_LIMIT_RETRIES ? getRateLimitWaitSeconds(err) : null;
        if (waitSec === null) throw err;
        warn(`GitHub rate limit hit for ${options.method} ${options.url}. Waiting ${waitSec}s…`);
        await sleep(waitSec * 1000);
      }
    }
  });
  return octokit;
}

export interface DeviceFlowResult {
  token: string;
}

interface StarredRepoItem {
  repo: {
    id: number;
    full_name: string;
    name: string;
    description: string | null;
    html_url: string;
    homepage: string | null;
    language: string | null;
    topics?: string[];
    stargazers_count: number;
    forks_count: number;
    updated_at: string | null;
  };
  starred_at?: string;
}

export interface Verification {
  verification_uri: string;
  user_code: string;
  expires_in: number;
}

export interface VerificationIO {
  /** Whether a person is at the keyboard to press Enter. */
  interactive: boolean;
  copy: (text: string) => Promise<boolean>;
  open: (url: string) => Promise<boolean>;
  waitForEnter: () => Promise<void>;
}

function waitForEnter(): Promise<void> {
  // Cooked mode: Ctrl-C still raises SIGINT and ends the process as usual.
  const rl = createInterface({ input: process.stdin, terminal: false });
  return new Promise((resolve) => rl.once('line', () => {
    rl.close();
    resolve();
  }));
}

const defaultVerificationIO = (): VerificationIO => ({
  interactive: Boolean(process.stdin.isTTY && process.stderr.isTTY),
  copy: (text) => copyToClipboard(text, { stream: process.stderr }),
  open: openUrl,
  waitForEnter,
});

/**
 * Shows the device-flow code the way `gh auth login` does: code first (also
 * copied to the clipboard), then Enter opens the verification page.
 */
export async function presentVerification(
  verification: Verification,
  io: VerificationIO = defaultVerificationIO(),
): Promise<void> {
  const { verification_uri: url, user_code: code } = verification;
  const copied = io.interactive && await io.copy(code);
  const hint = copied ? style.gray(' (copied to clipboard)', process.stderr) : '';
  note();
  note(`${style.yellow('!', process.stderr)} One-time code: ${style.bold(code, process.stderr)}${hint}`);

  if (!io.interactive) {
    note(`  Open ${url} and enter the code (expires in ${Math.round(verification.expires_in / 60)} minutes).`);
    return;
  }
  note(`  Press Enter to open ${url} in your browser…`);
  await io.waitForEnter();
  if (!await io.open(url)) note(`  Could not launch a browser; open ${url} manually.`);
}

export async function runDeviceFlow(): Promise<DeviceFlowResult> {
  let waiting: Spinner | undefined;
  const auth = createOAuthDeviceAuth({
    clientType: 'oauth-app',
    clientId: GITHUB_CLIENT_ID,
    scopes: ['read:user'],
    // Awaited by the library: polling for the token starts once this returns.
    async onVerification(verification) {
      await presentVerification(verification);
      waiting = new Spinner('Waiting for you to authorize starepo in the browser…').start();
    },
  });

  try {
    const result = await auth({ type: 'oauth' });
    return { token: result.token };
  } finally {
    waiting?.stop();
  }
}

function mapToRepoInput(item: StarredRepoItem): RepoInput {
  return {
    id: item.repo.id,
    full_name: item.repo.full_name,
    name: item.repo.name,
    description: item.repo.description ?? '',
    html_url: item.repo.html_url,
    homepage: item.repo.homepage ?? '',
    language: item.repo.language ?? '',
    topics: item.repo.topics ?? [],
    stars_count: item.repo.stargazers_count,
    forks_count: item.repo.forks_count,
    starred_at: item.starred_at ?? '',
    updated_at: item.repo.updated_at ?? '',
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isNullableString(value: unknown): value is string | null {
  return typeof value === 'string' || value === null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isStarredRepoItem(value: unknown): value is StarredRepoItem {
  if (!isRecord(value) || !isRecord(value.repo)) return false;
  const { repo } = value;

  return (
    typeof repo.id === 'number' &&
    typeof repo.full_name === 'string' &&
    typeof repo.name === 'string' &&
    isNullableString(repo.description) &&
    typeof repo.html_url === 'string' &&
    isNullableString(repo.homepage) &&
    isNullableString(repo.language) &&
    (repo.topics === undefined || isStringArray(repo.topics)) &&
    typeof repo.stargazers_count === 'number' &&
    typeof repo.forks_count === 'number' &&
    isNullableString(repo.updated_at) &&
    (value.starred_at === undefined || typeof value.starred_at === 'string')
  );
}

function starredResponseItems(data: unknown): StarredRepoItem[] {
  if (!Array.isArray(data) || !data.every(isStarredRepoItem)) {
    throw new Error('Unexpected GitHub starred repository response. Expected application/vnd.github.star+json items.');
  }
  return data;
}

const STARS_PER_PAGE = 100;

function lastPageFromLink(link: string | undefined): number | undefined {
  const match = link?.match(/[?&]page=(\d+)[^>]*>;\s*rel="last"/);
  return match ? Number(match[1]) : undefined;
}

function dedupByFullName(repos: RepoInput[]): RepoInput[] {
  const seen = new Set<string>();
  return repos.filter((repo) => {
    if (seen.has(repo.full_name)) return false;
    seen.add(repo.full_name);
    return true;
  });
}

/**
 * `onPage` receives a running count and the expected total: an upper bound
 * taken from the first page's `rel="last"` link, made exact on the last page.
 * When the first page advertises a last page, remaining pages are fetched with
 * bounded concurrency to speed up large star collections.
 */
export async function fetchAllStars(
  octokit: Octokit,
  onPage?: (count: number, total?: number) => void
): Promise<RepoInput[]> {
  const headers = { Accept: 'application/vnd.github.star+json' };
  const fetchPage = (page: number) =>
    octokit.activity.listReposStarredByAuthenticatedUser({
      per_page: STARS_PER_PAGE,
      page,
      headers,
    });

  const first = await fetchPage(1);
  const firstItems = starredResponseItems(first.data).map(mapToRepoInput);
  const firstLink: string | undefined = first.headers?.link;

  if (!firstLink?.includes('rel="next"')) {
    onPage?.(firstItems.length, firstItems.length);
    return firstItems;
  }

  const lastPage = lastPageFromLink(firstLink);
  if (lastPage === undefined || lastPage <= 1) {
    // Fallback to sequential pagination if GitHub omits rel="last".
    const results: RepoInput[] = [...firstItems];
    let total: number | undefined;
    onPage?.(results.length, total);

    for (let page = 2; ; page++) {
      const response = await fetchPage(page);
      const items = starredResponseItems(response.data).map(mapToRepoInput);
      results.push(...items);
      const link: string | undefined = response.headers?.link;
      if (!link?.includes('rel="next"')) {
        total = results.length;
        onPage?.(results.length, total);
        break;
      }
      onPage?.(results.length, total);
    }

    return dedupByFullName(results);
  }

  const estimatedTotal = lastPage * STARS_PER_PAGE;
  const pages: RepoInput[][] = new Array(lastPage);
  pages[0] = firstItems;
  let fetchedCount = firstItems.length;
  onPage?.(fetchedCount, estimatedTotal);

  let nextPage = 2;
  let completedPages = 1;
  const workerCount = Math.min(FETCH_CONCURRENCY, lastPage - 1);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const page = nextPage++;
        if (page > lastPage) return;
        const response = await fetchPage(page);
        const items = starredResponseItems(response.data).map(mapToRepoInput);
        pages[page - 1] = items;
        fetchedCount += items.length;
        completedPages++;
        const isDone = completedPages === lastPage;
        onPage?.(fetchedCount, isDone ? fetchedCount : estimatedTotal);
      }
    }),
  );

  return dedupByFullName(pages.flat());
}

export async function fetchStarsSince(
  octokit: Octokit,
  since: Date,
  onPage?: (count: number) => void
): Promise<RepoInput[]> {
  const results: RepoInput[] = [];

  for await (const response of octokit.paginate.iterator(
    octokit.activity.listReposStarredByAuthenticatedUser,
    { per_page: STARS_PER_PAGE, sort: 'created', direction: 'desc', headers: { Accept: 'application/vnd.github.star+json' } }
  )) {
    const items = starredResponseItems(response.data);
    let done = false;

    for (const item of items) {
      const starredAt = item.starred_at ? new Date(item.starred_at) : null;
      if (starredAt && starredAt < since) {
        done = true;
        break;
      }
      results.push(mapToRepoInput(item));
    }

    onPage?.(results.length);
    if (done) break;
  }

  return results;
}

export async function getAuthenticatedUser(octokit: Octokit): Promise<string> {
  const { data } = await octokit.users.getAuthenticated();
  return data.login;
}
