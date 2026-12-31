import { createHash } from 'node:crypto'
import { boundedFetch } from '../util/network'
import { logService } from './LogService'

export interface PRCreateArgs {
  owner: string
  repo: string
  head: string
  base: string
  title: string
  body: string
  draft: boolean
}

export interface PRResult {
  number: number
  htmlUrl: string
  title: string
}

export interface PRDetails extends PRResult {
  body: string
  baseBranch: string
  state: 'open' | 'closed'
}

// Omitted fields keep their current value on GitHub.
export interface PRUpdateArgs {
  owner: string
  repo: string
  prNumber: number
  title?: string
  body?: string
  base?: string
}

export type PRCompareArgs = Pick<PRCreateArgs, 'owner' | 'repo' | 'head' | 'base'>
export interface PRCompareCommit {
  hash: string
  message: string
  author: string
  date: string
}

export interface PullRequest {
  number: number
  title: string
  htmlUrl: string
  author: string
  headSha: string
  baseSha: string
  headBranch: string
  headRepo: string | null   // owner/name; differs from the target repo for fork PRs
  fromFork: boolean         // comes from another repository; never merged by the app
  baseBranch: string
  draft: boolean
  createdAt: string
  updatedAt: string
}

type RepoName = { repo?: { full_name: string } | null }
type ForkCheck = { head: RepoName; base: RepoName }

/** A deleted source repository can only have been a fork. GitHub's own base name stays right after a rename. */
function isForkPR(pr: ForkCheck, target: { owner: string; repo: string }): boolean {
  const base = pr.base.repo?.full_name ?? target.owner + '/' + target.repo
  return pr.head.repo?.full_name.toLowerCase() !== base.toLowerCase()
}

export interface PRActionArgs {
  owner: string
  repo: string
  prNumber: number
  expectedSha?: string
}

export interface PRStatus {
  number: number
  state: 'open' | 'closed'
  merged: boolean
  title: string
}

export interface PRListArgs {
  owner: string
  repo: string
}

export interface GitHubRepo {
  fullName: string
  name: string
  owner: string
  private: boolean
  cloneUrl: string
  description: string | null
  updatedAt: string
}

// Error carrying the HTTP status so callers can tell transient failures
// (5xx outage, 429 rate limit, network unreachable → status undefined)
// apart from real ones (401/403/404/422).
export class GitHubApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message)
    this.name = 'GitHubApiError'
  }
  get isTransient(): boolean {
    return this.status === undefined || this.status >= 500 || this.status === 429
  }
}

const GH_READ_RETRY_DELAYS_MS = [1_000, 2_000, 4_000]
const GH_REQUEST_TIMEOUT_MS = 15_000

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function retryDelayMs(res: Response, attempt: number): number {
  const retryAfter = Number(res.headers.get('retry-after'))
  if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1_000
  // A little jitter prevents several independent clients retrying in lockstep.
  return GH_READ_RETRY_DELAYS_MS[attempt] + Math.floor(Math.random() * 250)
}

async function ghFetch(token: string, path: string, method = 'GET', body?: object): Promise<unknown> {
  const maxAttempts = method === 'GET' ? GH_READ_RETRY_DELAYS_MS.length + 1 : 1

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), GH_REQUEST_TIMEOUT_MS)
    let res: Response
    try {
      res = await boundedFetch(`https://api.github.com${path}`, {
        method,
        headers: {
          Authorization: `token ${token}`,
          Accept: 'application/vnd.github.v3+json',
          'Content-Type': 'application/json',
          'User-Agent': 'LucidGit',
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      })
    } catch (error) {
      if (attempt < maxAttempts - 1) {
        await sleep(GH_READ_RETRY_DELAYS_MS[attempt] + Math.floor(Math.random() * 250))
        continue
      }
      throw new GitHubApiError(
        `GitHub API unreachable: ${error instanceof Error ? error.message : String(error)}`,
      )
    } finally {
      clearTimeout(timeout)
    }

    if (res.ok) return res.json()

    const transient = res.status === 429 || res.status >= 500
    if (transient && attempt < maxAttempts - 1) {
      await sleep(retryDelayMs(res, attempt))
      continue
    }

    const err = await res.json().catch(() => ({})) as { message?: string; errors?: Array<{ message: string }> }
    const msg = err.errors?.[0]?.message ?? err.message ?? `GitHub API error ${res.status}`
    throw new GitHubApiError(msg, res.status)
  }

  throw new GitHubApiError('GitHub API unavailable')
}

// Successful PR-list responses are reused for this long. Several UI surfaces
// (sidebar, overview, dashboard, PR monitor, lock overlay) poll the same
// endpoint independently; this collapses them into ~2 requests/minute.
const PR_LIST_TTL_MS = 20 * 1000
// Repos change far less often than PRs; a longer TTL keeps re-opening the
// clone dialog's repo picker instant without hammering the API.
const REPO_LIST_TTL_MS = 5 * 60 * 1000
const REPO_LIST_MAX_PAGES = 5   // up to 500 repos

class GitHubService {
  private comparisonInFlight = new Map<string, Promise<PRCompareCommit[]>>()

  comparePRCommits(token: string, args: PRCompareArgs): Promise<PRCompareCommit[]> {
    const key = JSON.stringify([createHash('sha256').update(token).digest('hex'), args.owner, args.repo, args.base, args.head])
    const pending = this.comparisonInFlight.get(key)
    if (pending) return pending
    const request = this.fetchPRComparison(token, args).finally(() => this.comparisonInFlight.delete(key))
    this.comparisonInFlight.set(key, request)
    return request
  }

  private async fetchPRComparison(token: string, args: PRCompareArgs): Promise<PRCompareCommit[]> {
    const root = `/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repo)}`
    // Pin published tips before paginating: local main may be months behind,
    // and moving branch names can mix different comparisons between pages.
    const [base, head] = await Promise.all([args.base, args.head].map(async (ref, index) => {
      let data: { sha: string }
      try {
        data = await ghFetch(token, `${root}/commits/${encodeURIComponent(ref)}`) as { sha: string }
      } catch (error) {
        if (error instanceof GitHubApiError && (
          error.status === 404 ||
          (error.status === 422 && error.message === 'No commit found for SHA: ' + ref)
        )) {
          throw new GitHubApiError(index === 1
            ? `PR_HEAD_NOT_PUBLISHED: Source branch "${ref}" is not available on ${args.owner}/${args.repo}. Push this branch before creating its PR.`
            : `Target branch "${ref}" is not available on ${args.owner}/${args.repo}. Check the target branch and repository access.`, error.status)
        }
        throw error
      }
      if (!/^[a-f0-9]{40}$/i.test(data.sha)) throw new GitHubApiError('GitHub returned an invalid branch revision')
      return data.sha
    }))
    const commits = new Map<string, PRCompareCommit>()
    let expected: number | undefined
    for (let page = 1; page <= 100; page++) {
      const data = await ghFetch(token, `${root}/compare/${base}...${head}?per_page=100&page=${page}`) as {
        total_commits: number
        commits: Array<{ sha: string; commit: { message: string; author: { name: string; date: string } } }>
      }
      if (!Number.isInteger(data.total_commits) || data.total_commits < 0 || !Array.isArray(data.commits)) {
        throw new GitHubApiError('GitHub returned an invalid commit comparison')
      }
      if (expected === undefined) expected = data.total_commits
      if (data.total_commits !== expected || expected > 10000) {
        throw new GitHubApiError('Commit comparison completeness could not be verified; view the comparison on GitHub')
      }
      for (const entry of data.commits) commits.set(entry.sha, {
        hash: entry.sha, message: entry.commit.message.split(/\r?\n/)[0],
        author: entry.commit.author.name, date: entry.commit.author.date,
      })
      if (commits.size === expected) return [...commits.values()].reverse()
      if (data.commits.length < 100) break
    }
    throw new GitHubApiError('GitHub returned an incomplete commit comparison; retry the preview')
  }

  // `${owner}/${repo}` → last successfully fetched open-PR list. Serves two
  // purposes: a short-TTL response cache for the many independent pollers,
  // and a stale fallback when GitHub is temporarily down so the UI degrades
  // to old data instead of surfacing an error every cycle.
  private lastGoodPRs = new Map<string, { prs: PullRequest[]; fetchedAt: number }>()
  // `${owner}/${repo}` → in-flight request shared by concurrent callers
  private prListInFlight = new Map<string, Promise<PullRequest[]>>()

  async createPR(token: string, args: PRCreateArgs): Promise<PRResult> {
    const data = await ghFetch(token, `/repos/${args.owner}/${args.repo}/pulls`, 'POST', {
      head: args.head,
      base: args.base,
      title: args.title,
      body: args.body,
      draft: args.draft,
    }).finally(() => this.expirePRCache(args.owner, args.repo)) as { number: number; html_url: string; title: string }
    return { number: data.number, htmlUrl: data.html_url, title: data.title }
  }

  async getPR(token: string, args: PRActionArgs): Promise<PRDetails> {
    const data = await ghFetch(token, `/repos/${args.owner}/${args.repo}/pulls/${args.prNumber}`) as {
      number: number; html_url: string; title: string; body: string | null; state: 'open' | 'closed'; base: { ref: string }
    }
    return {
      number: data.number, htmlUrl: data.html_url, title: data.title,
      body: data.body ?? '', baseBranch: data.base.ref, state: data.state,
    }
  }

  async updatePR(token: string, args: PRUpdateArgs): Promise<PRResult> {
    const data = await ghFetch(token, `/repos/${args.owner}/${args.repo}/pulls/${args.prNumber}`, 'PATCH', {
      title: args.title,
      body: args.body,
      base: args.base,
    }) as { number: number; html_url: string; title: string }
    this.expirePRCache(args.owner, args.repo)
    return { number: data.number, htmlUrl: data.html_url, title: data.title }
  }

  // Mark the cached PR list stale (without discarding it — it stays available
  // as the outage fallback) so the next listPRs after a mutation refetches.
  private expirePRCache(owner: string, repo: string): void {
    for (const [key, entry] of this.lastGoodPRs) if (key.startsWith(`${owner}/${repo}::`)) entry.fetchedAt = 0
  }

  async listPRs(token: string, args: PRListArgs): Promise<PullRequest[]> {
    const cacheKey = `${args.owner}/${args.repo}::${createHash('sha256').update(token).digest('hex')}`

    const cached = this.lastGoodPRs.get(cacheKey)
    if (cached && Date.now() - cached.fetchedAt < PR_LIST_TTL_MS) return cached.prs

    let inFlight = this.prListInFlight.get(cacheKey)
    if (!inFlight) {
      inFlight = this.fetchPRs(token, args, cacheKey)
        .finally(() => this.prListInFlight.delete(cacheKey))
      this.prListInFlight.set(cacheKey, inFlight)
    }
    return inFlight
  }

  private async fetchPRs(token: string, args: PRListArgs, cacheKey: string): Promise<PullRequest[]> {
    let data: Array<{
      number: number; title: string; html_url: string; draft: boolean
      created_at: string; updated_at: string
      user: { login: string }
      head: { ref: string; sha: string; repo?: { full_name: string } | null }
      base: { ref: string; sha: string; repo?: { full_name: string } | null }
    }>
    try {
      data = []
      for (let page = 1; page <= 100; page++) {
        const batch = await ghFetch(token, '/repos/' + args.owner + '/' + args.repo + '/pulls?state=open&per_page=100&sort=updated&direction=desc&page=' + page) as typeof data
        data.push(...batch)
        if (batch.length < 100) break
        if (page === 100) throw new GitHubApiError('PR list exceeds 10,000 entries; completeness could not be verified', 422)
      }
    } catch (error) {
      // Transient failure (5xx outage, rate limit, network blip): serve the
      // last-known-good list so the UI degrades to stale data rather than an
      // error banner on every poll cycle. Real errors still propagate.
      const stale = this.lastGoodPRs.get(cacheKey)
      if (error instanceof GitHubApiError && error.isTransient && stale) {
        logService.warn('github.listPRs', `GitHub unavailable (${error.message}) — serving ${stale.prs.length} cached PRs for ${cacheKey}`)
        return stale.prs
      }
      throw error
    }
    const prs = data.map(pr => ({
      number: pr.number,
      title: pr.title,
      htmlUrl: pr.html_url,
      author: pr.user.login,
      headSha: pr.head.sha,
      baseSha: pr.base.sha,
      headBranch: pr.head.ref,
      headRepo: pr.head.repo?.full_name ?? null,
      fromFork: isForkPR(pr, args),
      baseBranch: pr.base.ref,
      draft: pr.draft,
      createdAt: pr.created_at,
      updatedAt: pr.updated_at,
    }))
    this.lastGoodPRs.set(cacheKey, { prs, fetchedAt: Date.now() })
    return prs
  }

  // token → last successfully fetched repo list, reused briefly since the
  // clone dialog's repo picker may be closed and reopened within a session.
  private lastGoodRepos = new Map<string, { repos: GitHubRepo[]; fetchedAt: number }>()
  private repoListInFlight = new Map<string, Promise<GitHubRepo[]>>()

  async listRepos(token: string): Promise<GitHubRepo[]> {
    const cached = this.lastGoodRepos.get(token)
    if (cached && Date.now() - cached.fetchedAt < REPO_LIST_TTL_MS) return cached.repos

    let inFlight = this.repoListInFlight.get(token)
    if (!inFlight) {
      inFlight = this.fetchRepos(token).finally(() => this.repoListInFlight.delete(token))
      this.repoListInFlight.set(token, inFlight)
    }
    return inFlight
  }

  private async fetchRepos(token: string): Promise<GitHubRepo[]> {
    type RawRepo = {
      full_name: string; name: string; private: boolean; clone_url: string
      description: string | null; updated_at: string; owner: { login: string }
    }
    const repos: GitHubRepo[] = []
    for (let page = 1; page <= REPO_LIST_MAX_PAGES; page++) {
      const data = await ghFetch(
        token,
        `/user/repos?per_page=100&page=${page}&sort=updated&direction=desc&affiliation=owner,collaborator,organization_member`,
      ) as RawRepo[]
      repos.push(...data.map(r => ({
        fullName:    r.full_name,
        name:        r.name,
        owner:       r.owner.login,
        private:     r.private,
        cloneUrl:    r.clone_url,
        description: r.description,
        updatedAt:   r.updated_at,
      })))
      if (data.length < 100) break
    }
    this.lastGoodRepos.set(token, { repos, fetchedAt: Date.now() })
    return repos
  }

  async mergePR(token: string, args: PRActionArgs): Promise<void> {
    // 'merge' creates a merge commit and preserves every commit on the source
    // branch — matching GitHub Desktop's default and the local merge() path
    // (which uses --no-ff). 'squash' would collapse the source branch into a
    // single commit on main, hiding the original commit history.
    if (!args.expectedSha || !/^[0-9a-f]{40,64}$/i.test(args.expectedSha)) throw new Error('A verified PR head revision is required. Refresh and review the PR again.')
    // The team only merges its own branches. Checked here, not only in the
    // review window, so no caller can merge code from another repository.
    const pr = await ghFetch(token, `/repos/${args.owner}/${args.repo}/pulls/${args.prNumber}`) as ForkCheck
    if (isForkPR(pr, args)) throw new Error(`PR #${args.prNumber} comes from another repository${pr.head.repo ? ` (${pr.head.repo.full_name})` : ''}. Only branches of ${args.owner}/${args.repo} can be merged.`)
    const result = await ghFetch(token, `/repos/${args.owner}/${args.repo}/pulls/${args.prNumber}/merge`, 'PUT', {
      merge_method: 'merge', sha: args.expectedSha,
    }) as { merged?: boolean; message?: string }
    if (result.merged !== true) throw new Error(result.message || 'GitHub did not merge this PR')
    this.expirePRCache(args.owner, args.repo)
  }

  async closePR(token: string, args: PRActionArgs): Promise<void> {
    await ghFetch(token, `/repos/${args.owner}/${args.repo}/pulls/${args.prNumber}`, 'PATCH', {
      state: 'closed',
    })
    this.expirePRCache(args.owner, args.repo)
  }

  private fileCache = new Map<string, { files: string[]; at: number }>()
  private fileRequests = new Map<string, Promise<string[]>>()

  async getPRFiles(token: string, args: PRActionArgs): Promise<string[]> {
    const key = `${args.owner}/${args.repo}/${args.prNumber}/${args.expectedSha ?? ''}::${createHash('sha256').update(token).digest('hex')}`
    const cached = this.fileCache.get(key)
    if (cached && Date.now() - cached.at < PR_LIST_TTL_MS) return cached.files
    let pending = this.fileRequests.get(key)
    if (!pending) {
      pending = this.fetchPRFiles(token, args).then(files => { this.fileCache.set(key, { files, at: Date.now() }); return files }).finally(() => this.fileRequests.delete(key))
      this.fileRequests.set(key, pending)
    }
    return pending
  }

  private async fetchPRFiles(token: string, args: PRActionArgs): Promise<string[]> {
    const files: string[] = []
    for (let page = 1; page <= 30; page++) {
      const batch = await ghFetch(token, '/repos/' + args.owner + '/' + args.repo + '/pulls/' + args.prNumber + '/files?per_page=100&page=' + page) as Array<{ filename: string }>
      files.push(...batch.map(file => file.filename))
      if (batch.length < 100) return files
    }
    throw new GitHubApiError('PR has at least 3,000 files; GitHub file-list completeness is unknown', 422)
  }

  async getPRStatus(token: string, args: PRActionArgs): Promise<PRStatus> {
    const data = await ghFetch(token, `/repos/${args.owner}/${args.repo}/pulls/${args.prNumber}`) as {
      number: number; state: string; merged: boolean; title: string
    }
    return {
      number: data.number,
      state:  data.state as 'open' | 'closed',
      merged: !!data.merged,
      title:  data.title,
    }
  }
}

export const gitHubService = new GitHubService()
