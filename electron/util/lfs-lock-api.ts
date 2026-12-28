import path from 'node:path'
import { execSafe } from './dugite-exec'
import { boundedFetch } from './network'

/** `done`: the server did it. `stale`: that lock no longer exists. `fallback`: let Git LFS decide. */
export type LockApiResult =
  | { kind: 'done'; lock?: { id: string; path: string; owner?: { name?: string } } }
  | { kind: 'stale' }
  | { kind: 'refused'; message: string }
  | { kind: 'fallback' }

export interface LockApi {
  unlock: (id: string, force: boolean) => Promise<LockApiResult>
  lock: (filePath: string) => Promise<LockApiResult>
}

const MEDIA_TYPE = 'application/vnd.git-lfs+json'
const MAX_RATE_LIMIT_RETRIES = 3
/** A longer pause than this is not worth waiting for: report it instead. */
const MAX_RATE_LIMIT_WAIT_S = 120
/** Settings that change where Git LFS sends lock requests, or what it sends with them. */
const CUSTOM_ROUTING = '^(http\\.(.*\\.)?(extraheader|proxy|cookiefile|sslcert|sslkey)|lfs\\.(.*\\.)?pushurl|remote\\..*\\.(proxy|pushurl|lfspushurl)|remote\\.pushdefault|branch\\..*\\.pushremote|url\\..*\\.pushinsteadof)$'

async function configLines(repoPath: string, args: string[]): Promise<string[] | null> {
  const { exitCode, stdout } = await execSafe(['config', ...args], repoPath)
  if (exitCode === 1) return []
  return exitCode === 0 ? stdout.split('\n').filter(Boolean) : null
}

/** The ref Git LFS names in a lock request, for servers that lock per branch. */
async function currentRemoteRef(repoPath: string): Promise<string | undefined> {
  const head = await execSafe(['symbolic-ref', '--quiet', 'HEAD'], repoPath)
  const local = head.stdout.trim()
  if (head.exitCode !== 0 || !local.startsWith('refs/heads/')) return undefined
  const pushDefault = (await configLines(repoPath, ['--get', 'push.default']))?.[0]?.trim() ?? ''
  if (!['', 'simple', 'upstream', 'tracking'].includes(pushDefault)) return local
  const merge = await configLines(repoPath, ['--get', `branch.${local.slice('refs/heads/'.length)}.merge`])
  return merge?.[0]?.trim() || local
}

/**
 * Talk to the Git LFS lock server without starting Git LFS for each file, which
 * costs a dozen processes per lock. Git LFS itself names the server, and only
 * the plain case is handled: anything that could change the destination or the
 * credentials returns null, and the caller uses Git LFS as before.
 *
 * `authArgs` is what gitAuthArgs built, so the token goes to the same single
 * origin that it allows and nowhere else.
 */
export async function openLockApi(repoPath: string, authArgs: string[]): Promise<LockApi | null> {
  try {
    const [env, custom, lfsconfig] = await Promise.all([
      execSafe(['lfs', 'env'], repoPath),
      configLines(repoPath, ['--name-only', '--get-regexp', CUSTOM_ROUTING]),
      configLines(repoPath, ['--file', path.join(repoPath, '.lfsconfig'), '--name-only', '--get-regexp', CUSTOM_ROUTING]),
    ])
    if (env.exitCode !== 0 || custom === null || custom.length > 0 || lfsconfig === null || lfsconfig.length > 0) return null
    const found = /^Endpoint=(\S+) \(auth=[^)]*\)\r?\n(\s+SSH=)?/m.exec(env.stdout)
    if (!found || found[2]) return null
    const endpoint = new URL(found[1])
    if (!/^https?:$/.test(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return null

    const headers: Record<string, string> = { Accept: MEDIA_TYPE, 'Content-Type': MEDIA_TYPE, 'User-Agent': 'git-lfs/3 (Lucid Git)' }
    for (const arg of authArgs) {
      const auth = /^http\.(https:\/\/[^/]+\/)\.extraheader=AUTHORIZATION: (.+)$/i.exec(arg)
      if (auth && `${endpoint.origin}/` === auth[1]) headers.Authorization = auth[2]
    }
    const ref = await currentRemoteRef(repoPath)
    const base = endpoint.href.replace(/\/+$/, '')

    // One refusal of our credentials, or a server we cannot reach, applies to
    // every file: stop asking and leave the rest to Git LFS.
    let usable = true
    let resumeAt = 0
    // Servers punish clients that keep asking while limited, so one long limit
    // ends the batch. Git LFS would meet the same limit.
    let limited: LockApiResult | null = null
    const post = async (route: string, body: object): Promise<LockApiResult> => {
      for (let attempt = 0; usable; attempt++) {
        while (!limited && resumeAt > Date.now()) await new Promise(resolve => setTimeout(resolve, resumeAt - Date.now()))
        if (limited) return limited
        let status: number, retryAfter: number, answer: { message?: string; lock?: { id: string; path: string } } = {}
        try {
          // A redirect could turn the request into a GET or carry the token elsewhere.
          const response = await boundedFetch(base + route, {
            method: 'POST', headers, redirect: 'error', body: JSON.stringify({ ...body, ...(ref ? { ref: { name: ref } } : {}) }),
          })
          status = response.status
          retryAfter = Number(response.headers.get('retry-after') ?? NaN)
          const text = await response.text()
          try { answer = JSON.parse(text) ?? {} } catch { /* Judged by its status below. */ }
        } catch {
          // The server may have acted before the connection broke. Git LFS then
          // finds no lock, which callers already check against a fresh listing.
          usable = false
          break
        }
        const message = typeof answer.message === 'string' ? answer.message : ''
        if (status === 429 || (status === 403 && (retryAfter > 0 || /rate limit/i.test(message)))) {
          const wait = retryAfter > 0 ? retryAfter : 15 * 2 ** attempt
          if (attempt >= MAX_RATE_LIMIT_RETRIES || wait > MAX_RATE_LIMIT_WAIT_S) {
            limited = { kind: 'refused', message: `The lock server is limiting requests. Try again in ${Math.max(1, Math.ceil(wait / 60))} minutes.${message ? ` Server: ${message}` : ''}` }
            return limited
          }
          resumeAt = Math.max(resumeAt, Date.now() + wait * 1000)
          continue
        }
        if (status === 401) { usable = false; break }
        if (status >= 200 && status < 300) return message && !answer.lock ? { kind: 'refused', message } : { kind: 'done', lock: answer.lock }
        if (status === 404 && /lock not found/i.test(message)) return { kind: 'stale' }
        if ((status === 403 || status === 409) && message) return { kind: 'refused', message }
        return { kind: 'fallback' }
      }
      return { kind: 'fallback' }
    }
    return {
      unlock: (id, force) => post(`/locks/${encodeURIComponent(id)}/unlock`, { force }),
      lock: filePath => post('/locks', { path: filePath }),
    }
  } catch {
    return null
  }
}
