import { logService } from './LogService'
import { isGitHubLockOwner } from '../util/github-login'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { BrowserWindow } from 'electron'
import { exec, execWithStdin, gitAuthArgs, withGitTimeout } from '../util/dugite-exec'
import { authService } from './AuthService'
import { CHANNELS } from '../ipc/channels'
import type { Lock, LockChange, OperationStep } from '../types'
import { notificationService } from './NotificationService'
import { desktopNotificationService } from './DesktopNotificationService'
import { webhookService } from './WebhookService'
import { heatmapService, type LockEventRecord } from './HeatmapService'
import { gitService } from './GitService'
import { performanceService } from './PerformanceService'
import { prepareUnlockPermissions } from '../util/unlock-permissions'
import { openLockApi } from '../util/lfs-lock-api'

// Window after a self-unlock during which a poll-detected lock removal is
// attributed to that unlock rather than to an external force-unlock. Generous
// because `git lfs unlock` + the next poll cycle can be slow.
const SELF_UNLOCK_GRACE_MS = 60_000

// Shared across one bulk unlock so a corrupt lock cache is repaired once for
// the whole batch rather than once per file: the repair deletes every local
// cache database and re-verifies against the server, so repeating it per file
// is pure cost.
interface CacheRepairState {
  attempted: boolean
}

export interface UnlockTarget {
  filePath: string
  force?: boolean
  lockId?: string
}

export interface BulkUnlockResult {
  unlocked: string[]
  failed: Array<{ filePath: string; error: string }>
  locks?: Lock[]
  refreshError?: string
}

// Large repositories can take over a minute to page through server locks.
const LOCK_LIST_TIMEOUT_MS = 180_000
const MAX_NAMED_BLOCKED = 20
/** Finding the lock server costs about as much as this many Git LFS unlocks. */
const LOCK_API_MIN_FILES = 8
/** Files checked together for local changes, shortly before they are unlocked. */
const DIRTY_CHECK_BATCH = 256
/** Every unlock is a Git LFS process that starts a dozen more, so spare small machines. */
const UNLOCK_WORKERS = Math.min(8, Math.max(4, Math.floor(os.availableParallelism() / 2)))
/** Lock-history rows written per SQLite transaction before yielding. */
const HISTORY_BATCH = 512
/** Longest rest a slow lock listing earns before the next scheduled poll. */
const MAX_POLL_REST_MS = 300_000

type ProgressCallback = (step: OperationStep) => void

class LockService {
  private pollTimers  = new Map<string, ReturnType<typeof setInterval>>()
  private prevLocks   = new Map<string, Lock[]>()
  private pendingReleaseAlerts = new Map<string, { login: string | null; paths: string[] }>()
  private watchedFiles: Array<{ repoPath: string; filePath: string }> = []
  // Server IDs distinguish separate lock intervals on the same file.
  private lockTimestamps = new Map<string, number>()  // `${repoPath}::${lockId}` → timestamp
  // Track recent self-initiated unlocks so the poller can tell external
  // unlocks (force-unlocks by an admin / teammate) apart from your own.
  private recentSelfUnlocks = new Map<string, number>()  // key → unlock timestamp

  // Git LFS rewrites `.git/lfs/lockcache.db` on every lock/unlock and reads it
  // on every listing, with no inter-process locking of its own. Two git-lfs
  // processes touching one repo can interleave writes and leave the file
  // structurally invalid ("gob: encoded unsigned integer out of range"), after
  // which every lock operation in that repo fails until the cache is deleted.
  // Shared-cache invocations run through this queue; bulk workers hold one
  // slot together and use separate temporary storage directories.
  private lfsQueues = new Map<string, Promise<void>>()

  /**
   * Run `fn` once every git-lfs operation already queued for this repo has
   * settled. Code already holding the queue must call the `*Unguarded`
   * variants instead — re-entering here from inside `fn` deadlocks.
   */
  private withLfsLock<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
    const tail = this.lfsQueues.get(repoPath) ?? Promise.resolve()
    const run = tail.then(fn)
    // The stored tail settles either way: one failed operation must not reject
    // everything queued behind it, nor raise an unhandled rejection.
    const next = run.then(() => {}, () => {})
    this.lfsQueues.set(repoPath, next)
    next.then(() => {
      // Drop drained queues so the map doesn't grow one entry per repo forever.
      if (this.lfsQueues.get(repoPath) === next) this.lfsQueues.delete(repoPath)
    })
    return run
  }

  /** True while a git-lfs operation for this repo is queued or running. */
  private isLfsBusy(repoPath: string): boolean {
    return this.lfsQueues.has(repoPath)
  }

  /** Hold the cache queue through a local restore and its permission repair.
   * The caller reads after checkout hooks finish, so hook-created locks are
   * included. Both CLI queries are cache-only. Verification can put foreign
   * locks in lockcache.db too; remove those exact IDs using cached ownership,
   * without excluding a newly acquired local lock with a different ID.
   * Never re-enter listLocks from this callback. */
  async withCachedLockPaths<T>(repoPath: string, action: (readPaths: () => Promise<Set<string>>) => Promise<T>): Promise<T> {
    return this.withLfsLock(repoPath, () => action(async () => {
      const { stdout } = await exec(['lfs', 'locks', '--local', '--json'], repoPath)
      const locks: unknown = JSON.parse(stdout)
      if (!Array.isArray(locks) || locks.some(lock => !lock || typeof lock.id !== 'string' || typeof lock.path !== 'string')) {
        throw new Error('Cannot read local LFS ownership for restored file permissions')
      }
      if (!locks.length) return new Set<string>()
      const cached = JSON.parse((await exec(['lfs', 'locks', '--verify', '--cached', '--json'], repoPath)).stdout)
      // A repository that has never verified returns null for both lists.
      if (!cached || typeof cached !== 'object' || !('theirs' in cached) || (cached.theirs !== null &&
        (!Array.isArray(cached.theirs) || cached.theirs.some((lock: { id?: unknown } | null) => !lock || typeof lock.id !== 'string')))) {
        throw new Error('Cannot read cached foreign LFS ownership for restored file permissions')
      }
      const foreign = new Set<string>((cached.theirs ?? []).map((lock: { id: string }) => lock.id))
      return new Set(locks.filter(lock => !foreign.has(lock.id)).map(lock => lock.path.replace(/\\/g, '/')))
    }))
  }

  // ── Core LFS commands ───────────────────────────────────────────────────────

  private authoritative = new Map<string, { locks: Lock[]; at: number; accountId: string | null }>()
  private pendingLists = new Map<string, { accountId: string | null; promise: Promise<Lock[]> }>()

  async assertStageAllowed(repoPath: string, paths: string[]): Promise<void> {
    if (!paths.length) return
    // One literal, NUL-delimited attribute check covers the entire selection.
    const attrs = await execWithStdin(['check-attr', '-z', '--stdin', 'filter'], repoPath, paths.join('\0') + '\0')
    const fields = attrs.stdout.split('\0')
    const lfsPaths = new Set<string>()
    for (let i = 0; i + 2 < fields.length; i += 3) if (fields[i + 2] === 'lfs') lfsPaths.add(fields[i])
    if (!lfsPaths.size) return
    const accountId = authService.listAccounts().currentAccountId
    const cached = this.authoritative.get(repoPath)
    const locks = cached && cached.accountId === accountId && Date.now() - cached.at < 30_000 ? cached.locks : await this.listLocks(repoPath)
    const login = this.currentUserLogin()
    const blocked = locks.filter(lock => lfsPaths.has(lock.path) && !isGitHubLockOwner(lock, login))
    if (blocked.length) {
      // A redirector fix-up can hit thousands of locks. Name enough to act on.
      const named = blocked.slice(0, MAX_NAMED_BLOCKED).map(lock => lock.path + ' (' + lock.owner.name + ')').join(', ')
      const rest = blocked.length - MAX_NAMED_BLOCKED
      throw new Error('Cannot stage files locked by another owner: ' + named + (rest > 0 ? `, and ${rest.toLocaleString('en-US')} more` : ''))
    }
  }

  async listLocks(repoPath: string): Promise<Lock[]> {
    const accountId = authService.listAccounts().currentAccountId
    const pending = this.pendingLists.get(repoPath)
    if (pending && pending.accountId === accountId) return pending.promise
    // The deadline belongs to the listing, not time spent waiting for an
    // existing LFS operation. Share refreshes without reusing stale results.
    const list = () => withGitTimeout(
      () => this.listLocksUnguarded(repoPath, undefined, true), LOCK_LIST_TIMEOUT_MS, 'lock:list',
    )
    const promise = this.withLfsLock(repoPath, async () => {
      try {
        return await list()
      } catch (error) {
        // Only decoder errors justify clearing the cache. Network timeouts
        // and authentication failures must still block staging.
        if (!/lockcache\.db:\s*(?:(?:unexpected )?EOF\b|gob:)/i.test(String(error))) throw error
        this.authoritative.delete(repoPath)
        if (!await gitService.clearLfsLockCache(repoPath)) throw error
        return list()
      }
    })
    const entry = { accountId, promise }
    this.pendingLists.set(repoPath, entry)
    try {
      return await promise
    } finally {
      if (this.pendingLists.get(repoPath) === entry) this.pendingLists.delete(repoPath)
    }
  }

  private async listLocksUnguarded(repoPath: string, context?: { token: string | null; remoteUrl: string | null; verify: boolean }, repairOwnedPermissions = false): Promise<Lock[]> {
    const token = context ? context.token : await authService.getCurrentToken()
    const remoteUrl = context ? context.remoteUrl : await gitService.getRemoteUrl(repoPath)
    const accountId = authService.listAccounts().currentAccountId
    const verify = context?.verify || repairOwnedPermissions
    const { stdout } = await exec([...gitAuthArgs(token, remoteUrl), 'lfs', 'locks', '--json', ...(verify ? ['--verify'] : [])], repoPath)
    try {
      const parsed = JSON.parse(stdout)
      if (verify && !['ours', 'theirs'].every(side => parsed?.[side] === null || Array.isArray(parsed?.[side]))) {
        throw new Error('Invalid verified Git LFS lock response')
      }
      const ours = verify ? parsed.ours ?? [] : []
      const raw = (verify ? [...ours, ...(parsed.theirs ?? [])] : parsed) as Array<{
        id: string
        path: string
        owner: { name: string }
        locked_at: string
      }>
      if (!Array.isArray(raw) || raw.some(l => !l || typeof l.id !== 'string' || typeof l.path !== 'string' || typeof l.owner?.name !== 'string')) throw new Error('Invalid Git LFS lock response')
      const readOnlyOwned: string[] = []
      const locks: Lock[] = []
      // Limit outstanding filesystem work even for project-wide redirector edits.
      const inspect = async (l: typeof raw[number], index: number): Promise<Lock> => {
        const normalizedPath = l.path.replace(/\\/g, '/')
        const fullPath = path.join(repoPath, normalizedPath)
        const stat = await fs.promises.lstat(fullPath).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return undefined
          throw error
        })
        if (repairOwnedPermissions && index < ours.length && stat?.isFile() && !(stat.mode & 0o200)) {
          readOnlyOwned.push(normalizedPath)
        }
        return {
          id:       l.id,
          path:     normalizedPath,
          owner:    { name: l.owner.name, login: l.owner.name },
          lockedAt: l.locked_at,
          isGhost:  !stat,
        }
      }
      const batchSize = 32
      for (let start = 0; start < raw.length; start += batchSize) {
        const batch = raw.slice(start, start + batchSize)
        locks.push(...await Promise.all(batch.map((lock, offset) => inspect(lock, start + offset))))
      }
      if (readOnlyOwned.length) {
        const permissions = await prepareUnlockPermissions(repoPath, readOnlyOwned)
        for (const file of readOnlyOwned) await permissions.apply(file, true)
      }
      this.authoritative.set(repoPath, { locks, at: Date.now(), accountId })
      return locks
    } catch (error) {
      throw new Error('Unable to read authoritative locks: ' + String(error))
    }
  }

  async lockFile(repoPath: string, filePath: string, actorLogin = '', actorName = '', onProgress?: ProgressCallback): Promise<Lock> {
    return this.withLfsLock(repoPath, () => this.lockFileUnguarded(repoPath, filePath, actorLogin, actorName, onProgress))
  }

  private async lockFileUnguarded(repoPath: string, filePath: string, actorLogin = '', actorName = '', onProgress?: ProgressCallback): Promise<Lock> {
    const normalized = filePath.replace(/\\/g, '/')
    onProgress?.({ id: 'lock-auth', label: 'Preparing lock', status: 'running', progress: 10, detail: normalized })
    const token = await authService.getCurrentToken()
    const remoteUrl = await gitService.getRemoteUrl(repoPath)
    onProgress?.({ id: 'lock-file', label: 'Locking file', status: 'running', progress: 40, detail: normalized })
    await exec([...gitAuthArgs(token, remoteUrl), 'lfs', 'lock', normalized], repoPath)
    onProgress?.({ id: 'lock-refresh', label: 'Confirming lock', status: 'running', progress: 80, detail: normalized })
    const locks = await this.listLocksUnguarded(repoPath)
    const lock  = locks.find(l => l.path === normalized)
    if (!lock) throw new Error(`Lock not found for "${normalized}" after locking`)
    const now = Date.now()
    this.lockTimestamps.set(`${repoPath}::${lock.id}`, now)
    heatmapService.recordLockEvent({
      repoPath, filePath: normalized, eventType: 'locked', lockId: lock.id,
      actorLogin: actorLogin || lock.owner.login,
      actorName:  actorName  || lock.owner.name,
      timestamp: now, durationMs: 0,
    })
    onProgress?.({ id: 'lock-file', label: 'File locked', status: 'done', progress: 100, detail: normalized })
    return lock
  }

  async unlockFile(repoPath: string, filePath: string, force = false, lockId?: string, actorLogin = '', actorName = '', onProgress?: ProgressCallback): Promise<void> {
    const normalized = filePath.replace(/\\/g, '/')
    onProgress?.({ id: 'unlock-auth', label: 'Preparing unlock', status: 'running', progress: 10, detail: normalized })
    const token = await authService.getCurrentToken()
    const remoteUrl = await gitService.getRemoteUrl(repoPath)
    onProgress?.({ id: 'unlock-file', label: 'Unlocking file', status: 'running', progress: 40, detail: normalized })
    await this.withLfsLock(repoPath, () =>
      this.unlockFileWithToken(repoPath, filePath, force, lockId, token, actorLogin, actorName, { attempted: false }, remoteUrl))
    onProgress?.({ id: 'unlock-file', label: 'File unlocked', status: 'done', progress: 100, detail: normalized })
  }

  async unlockFiles(repoPath: string, targets: UnlockTarget[], actorLogin = '', actorName = '', onProgress?: ProgressCallback): Promise<BulkUnlockResult> {
    if (targets.length === 0) return { unlocked: [], failed: [] }

    onProgress?.({ id: 'unlock-batch', label: 'Preparing unlocks', status: 'running', progress: 5, current: 0, total: targets.length })
    const token = await authService.getCurrentToken()
    const remoteUrl = await gitService.getRemoteUrl(repoPath)
    return this.withLfsLock(repoPath, async () => {
      // Each worker owns its LFS storage, so concurrent CLIs never rewrite the
      // same lockcache.db. Keep the repository queue held through reconciliation.
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lucid-unlock-'))
      const result: BulkUnlockResult = { unlocked: [], failed: [] }
      const staleTargets: Array<{ target: UnlockTarget; stepId: string }> = []
      let next = 0, completed = 0
      try {
        const permissions = await prepareUnlockPermissions(repoPath, targets.map(target => target.filePath))
        const locks = targets.some(target => !target.lockId)
          ? await this.listLocksUnguarded(repoPath) : []
        const work = targets.map(target => ({ ...target, filePath: target.filePath.replace(/\\/g, '/'),
          lockId: target.lockId ?? locks.find(lock => lock.path === target.filePath.replace(/\\/g, '/'))?.id }))
        const authArgs = gitAuthArgs(token, remoteUrl)
        const api = work.length > LOCK_API_MIN_FILES ? await openLockApi(repoPath, authArgs) : null
        // Git LFS refuses to unlock a file with local changes unless forced. Do
        // the same check in small groups, so each answer is recent when used.
        const checks = new Map<number, Promise<Set<string>>>()
        const changedNear = (index: number) => {
          const group = Math.floor(index / DIRTY_CHECK_BATCH)
          let check = checks.get(group)
          if (!check) {
            const files = work.slice(group * DIRTY_CHECK_BATCH, (group + 1) * DIRTY_CHECK_BATCH)
            check = gitService.changedPathsUnguarded(repoPath, files.map(file => file.filePath))
            checks.set(group, check)
          }
          return check
        }
        /** False when Git LFS has to handle this file itself. */
        const unlockDirectly = async (index: number): Promise<boolean> => {
          const target = work[index]
          if (!api || !target.lockId) return false
          if (!target.force) {
            const changed = await changedNear(index).catch(() => null)
            if (!changed) return false
            if (changed.has(target.filePath)) throw new Error('Cannot unlock file with uncommitted changes')
          }
          const answer = await api.unlock(target.lockId, target.force ?? false)
          if (answer.kind === 'refused') throw new Error(answer.message)
          if (answer.kind === 'stale') throw new Error('Lock not found')
          return answer.kind === 'done'
        }
        const worker = async (number: number) => {
          const storage = path.join(root, String(number))
          await fs.promises.mkdir(storage)
          while (next < work.length) {
            const index = next++, target = work[index]
            const id = `unlock-batch-file-${index}`
            onProgress?.({ id, label: 'Unlocking file', status: 'running', detail: target.filePath })
            try {
              const args = [...authArgs, ...permissions.gitArgs, '-c', `lfs.storage=${storage}`,
                'lfs', 'unlock', ...(target.force ? ['--force'] : []),
                ...(target.lockId ? [`--id=${target.lockId}`] : [target.filePath])]
              try {
                // Git LFS checks file status; suppress optional index writes too.
                if (!await unlockDirectly(index)) await execWithStdin(args, repoPath, '', { GIT_OPTIONAL_LOCKS: '0' })
              } catch (error) {
                if (!/Lock not found/i.test(String(error))) throw error
                // The path may already have a new lock. Resolve the stale ID
                // against the single final verification before changing its mode.
                staleTargets.push({ target, stepId: id })
                completed++
                continue
              }
              await permissions.apply(target.filePath)
              this.recordUnlock(repoPath, target.filePath, target.force ?? false, target.lockId, actorLogin, actorName)
              result.unlocked.push(target.filePath)
              onProgress?.({ id, label: 'File unlocked', status: 'done', detail: target.filePath })
            } catch (error) {
              const message = String(error)
              result.failed.push({ filePath: target.filePath, error: message })
              onProgress?.({ id, label: 'Unlock failed', status: 'error', detail: `${target.filePath}: ${message}` })
            }
            completed++
            onProgress?.({ id: 'unlock-batch', label: 'Unlocking files', status: 'running',
              progress: Math.round(5 + completed / work.length * 85), current: completed, total: work.length })
          }
        }
        // allSettled drains every process before touching shared state or cleanup.
        const workers = await Promise.allSettled(Array.from({ length: Math.min(UNLOCK_WORKERS, work.length) }, (_, i) => worker(i)))
        const setupError = workers.find(worker => worker.status === 'rejected')
        if (setupError?.status === 'rejected') {
          for (const target of work.slice(next)) result.failed.push({ filePath: target.filePath, error: String(setupError.reason) })
        }
        onProgress?.({ id: 'unlock-batch', label: 'Refreshing locks', status: 'running', progress: 95, current: completed, total: work.length })
        this.authoritative.delete(repoPath)
        try {
          // Verification rebuilds the real local ownership cache as well as the
          // displayed list. A plain listing would leave stale owned lock IDs.
          const refreshed = await withGitTimeout(async () => {
            try {
              return await this.listLocksUnguarded(repoPath, { token, remoteUrl, verify: true })
            } catch (error) {
              // Repair an already damaged shared cache once, after every worker
              // has drained. Never delete a cache out from under a live process.
              if (!this.isLockCacheCorruptError(String(error))) throw error
              await gitService.lfsLocksMaintenance(repoPath, true)
              return this.listLocksUnguarded(repoPath, { token, remoteUrl, verify: true })
            }
          }, LOCK_LIST_TIMEOUT_MS, 'lock:batch-refresh')
          result.locks = refreshed
          const lockedPaths = new Set(refreshed.map(lock => lock.path))
          for (const { target, stepId } of staleTargets) {
            try {
              if (lockedPaths.has(target.filePath)) throw new Error('The file is still locked. Refresh and review its current lock.')
              await permissions.apply(target.filePath)
              result.unlocked.push(target.filePath)
              onProgress?.({ id: stepId, label: 'File unlocked', status: 'done', detail: target.filePath })
            } catch (error) {
              result.failed.push({ filePath: target.filePath, error: String(error) })
              onProgress?.({ id: stepId, label: 'Unlock failed', status: 'error', detail: String(error) })
            }
          }
          this.prevLocks.set(repoPath, refreshed)
          this.broadcastLocks(repoPath, refreshed)
        } catch (error) {
          result.refreshError = `Lock data is stale: ${String(error)}`
          for (const { target, stepId } of staleTargets) {
            result.failed.push({ filePath: target.filePath, error: result.refreshError })
            onProgress?.({ id: stepId, label: 'Unlock unconfirmed', status: 'error', detail: result.refreshError })
          }
          this.broadcastLocks(repoPath, this.prevLocks.get(repoPath) ?? [], result.refreshError)
        }
        onProgress?.({ id: 'unlock-batch', label: result.failed.length || result.refreshError ? 'Unlock batch needs attention' : 'Files unlocked',
          status: result.failed.length || result.refreshError ? 'error' : 'done', progress: 100,
          current: work.length, total: work.length, detail: result.refreshError ?? `${result.unlocked.length} unlocked, ${result.failed.length} failed` })
        this.logUnlockOutcome(repoPath, work.length, result)
        return result
      } finally {
        await fs.promises.rm(root, { recursive: true, force: true })
      }
    })
  }

  /** The call itself succeeds even when files fail, so the log has to say which and why. */
  private logUnlockOutcome(repoPath: string, total: number, result: BulkUnlockResult): void {
    const summary = `Batch unlock in ${repoPath}: ${result.unlocked.length} of ${total} unlocked, ${result.failed.length} failed`
    if (result.failed.length === 0 && !result.refreshError) { logService.info('lock.unlock-batch', summary); return }
    const reasons = new Map<string, { count: number; example: string }>()
    for (const { filePath, error } of result.failed) {
      const reason = error.split(filePath).join('<file>').replace(/\b\d{4,}\b/g, '<id>').slice(0, 400)
      const entry = reasons.get(reason)
      if (entry) entry.count++
      else reasons.set(reason, { count: 1, example: filePath })
    }
    const lines = [...reasons].sort((a, b) => b[1].count - a[1].count).slice(0, 10)
      .map(([reason, { count, example }]) => `${count} × ${reason} (for example ${example})`)
    if (reasons.size > lines.length) lines.push(`…and ${reasons.size - lines.length} other reasons`)
    if (result.refreshError) lines.push(result.refreshError)
    logService.warn('lock.unlock-batch', [summary, ...lines].join('\n'))
  }

  private async unlockFileWithToken(
    repoPath: string, filePath: string, force: boolean, lockId: string | undefined, token: string | null,
    actorLogin = '', actorName = '',
    // Defaults to a fresh allowance so a single unlock still gets one repair.
    cacheRepair: CacheRepairState = { attempted: false },
    remoteUrl?: string | null,
  ): Promise<void> {
    // Deleting every local lockcache.db and re-verifying against the server is
    // the only recovery from a corrupt cache, and it fixes the repo, not the
    // file — so it runs at most once per caller, not once per file.
    const repairLockCache = async (): Promise<void> => {
      if (cacheRepair.attempted) return
      cacheRepair.attempted = true
      await gitService.lfsLocksMaintenance(repoPath, true)
    }
    const normalized = filePath.replace(/\\/g, '/')
    const fullPath = path.join(repoPath, normalized)
    const permissions = await prepareUnlockPermissions(repoPath, [normalized])
    // Prefer --id when available: works even when the file no longer exists on disk (ghost file).
    // If the caller did not provide a lockId, resolve one from current LFS locks.
    let resolvedLockId = lockId
    if (!resolvedLockId) {
      const locks = await this.listLocksUnguarded(repoPath)
      resolvedLockId = locks.find(l => l.path === normalized)?.id
    }
    const fileExists = fs.existsSync(fullPath)
    if (!resolvedLockId && !fileExists) {
      await repairLockCache()
      const refreshedLocks = await this.listLocksUnguarded(repoPath)
      resolvedLockId = refreshedLocks.find(l => l.path === normalized)?.id
      if (!resolvedLockId) {
        throw new Error(`Unable to unlock deleted file "${normalized}": lock id could not be resolved after refreshing the Git LFS lock cache`)
      }
    }
    // Use --id=<id> form for maximum CLI compatibility across Git LFS versions.
    // This also allows owners to unlock deleted files without using admin-only force unlock.
    const unlockOpts: string[] = []
    if (force) unlockOpts.push('--force')
    const makeArgs = (id?: string) => [
      ...gitAuthArgs(token, remoteUrl),
      ...permissions.gitArgs,
      'lfs',
      'unlock',
      ...unlockOpts,
      ...(id ? [`--id=${id}`] : [normalized]),
    ]
    const confirmMissing = async () => {
      if (!fileExists) return
      const locks = await this.listLocksUnguarded(repoPath, { token, remoteUrl: remoteUrl ?? null, verify: true })
      if (locks.some(lock => lock.path === normalized)) throw new Error('The file is still locked. Refresh and review its current lock.')
    }
    try {
      await exec(makeArgs(resolvedLockId), repoPath)
    } catch (error) {
      const msg = String(error)
      // Treat stale lock records as already unlocked; Git LFS can return
      // "Lock not found" when another client has already released it.
      if (/Lock not found/i.test(msg)) {
        await confirmMissing()
      } else if (this.isLockCacheCorruptError(msg) || this.isMissingFileUnlockCacheError(msg)) {
        // Both failures mean the local lock cache is unusable. Rebuild it from
        // the server and retry once; if the retry fails too, the error carries
        // the original message so callers can recognise a corrupt cache.
        await repairLockCache()
        const refreshedLocks = await this.listLocksUnguarded(repoPath)
        const currentId = refreshedLocks.find(l => l.path === normalized)?.id
        if (resolvedLockId && currentId && currentId !== resolvedLockId) {
          throw new Error('The file has a new lock. Refresh and review its current lock.')
        }
        const refreshedLockId = currentId ?? resolvedLockId
        try {
          await exec(makeArgs(refreshedLockId), repoPath)
        } catch (retryError) {
          // The first attempt may have released the lock on the server before it
          // failed on the missing file, so the retry finds nothing left to release.
          if (!/Lock not found/i.test(String(retryError))) throw retryError
          await confirmMissing()
        }
        resolvedLockId = refreshedLockId
      } else {
        throw error
      }
    }
    await permissions.apply(normalized)
    this.recordUnlock(repoPath, normalized, force, resolvedLockId, actorLogin, actorName)
  }

  private recordUnlock(repoPath: string, normalized: string, force: boolean, resolvedLockId: string | undefined, actorLogin: string, actorName: string): void {
    const now = Date.now()
    const lockedAt = this.lockTimestamps.get(`${repoPath}::${resolvedLockId}`) ?? now
    this.lockTimestamps.delete(`${repoPath}::${resolvedLockId}`)
    this.recentSelfUnlocks.set(`${repoPath}::${normalized}`, now)
    heatmapService.recordLockEvent({
      repoPath, filePath: normalized, eventType: force ? 'force-unlocked' : 'unlocked', lockId: resolvedLockId,
      actorLogin, actorName, timestamp: now, durationMs: now - lockedAt,
    })
  }

  async watchFile(repoPath: string, filePath: string): Promise<void> {
    const already = this.watchedFiles.some(
      w => w.repoPath === repoPath && w.filePath === filePath
    )
    if (!already) this.watchedFiles.push({ repoPath, filePath })
  }

  // ── Polling ─────────────────────────────────────────────────────────────────

  private pollTokens = new Map<string, object>()
  private restUntil = new Map<string, number>()

  startPolling(repoPath: string, intervalMs = performanceService.get().lockPollSeconds * 1000): void {
    if (this.pollTimers.has(repoPath)) return
    for (const previous of this.pollTimers.keys()) this.stopPolling(previous)
    const token = {}
    this.pollTokens.set(repoPath, token)
    // Seed the previous-lock snapshot immediately so the first real poll
    // doesn't fire spurious "new lock" events for existing locks
    this.listLocks(repoPath).then(locks => {
      if (this.pollTokens.get(repoPath) === token) this.prevLocks.set(repoPath, locks)
    }).catch(() => {})
    const id = setInterval(() => this.tick(repoPath), intervalMs)
    this.pollTimers.set(repoPath, id)
  }

  // Polling only refreshes the lock display, so a hidden or minimized window
  // skips the tick instead of running git-lfs against nobody.
  private tick(repoPath: string): void {
    if (!performanceService.isActive()) return
    // A listing slower than the interval would otherwise run back to back.
    if (Date.now() < (this.restUntil.get(repoPath) ?? 0)) return
    // A tick that only waits behind other LFS work is skipped by poll() and
    // must not be mistaken for an expensive listing.
    if (this.isLfsBusy(repoPath)) return
    const startedAt = Date.now()
    void this.poll(repoPath).catch(() => {}).then(() => {
      if (!this.pollTimers.has(repoPath)) return
      const finishedAt = Date.now()
      this.restUntil.set(repoPath, finishedAt + Math.min(finishedAt - startedAt, MAX_POLL_REST_MS))
    })
  }

  /** Apply a changed Performance interval to repositories that are already polling. */
  reschedulePolling(): void {
    const intervalMs = performanceService.get().lockPollSeconds * 1000
    for (const [repoPath, id] of this.pollTimers) {
      clearInterval(id)
      this.pollTimers.set(repoPath, setInterval(() => this.tick(repoPath), intervalMs))
    }
  }

  stopPolling(repoPath: string): void {
    this.pollTokens.delete(repoPath)
    this.pendingReleaseAlerts.delete(repoPath)
    this.prevLocks.delete(repoPath)
    this.restUntil.delete(repoPath)
    const id = this.pollTimers.get(repoPath)
    if (id !== undefined) {
      clearInterval(id)
      this.pollTimers.delete(repoPath)
    }
  }

  async refresh(repoPath: string): Promise<Lock[]> {
    const locks = await this.listLocks(repoPath)
    this.prevLocks.set(repoPath, locks)
    this.broadcastLocks(repoPath, locks)
    return locks
  }

  // "Clear Lock Cache" toolbar action: drop the local Git LFS lock cache, then
  // re-list straight from the server (which rebuilds the cache) and broadcast
  // the fresh locks. Lean by design — no SQLite integrity inspection.
  async clearCacheAndRefresh(repoPath: string): Promise<Lock[]> {
    // Queued: deleting lockcache.db out from under a running lock/unlock is
    // exactly the interleaving that corrupts it in the first place.
    await this.withLfsLock(repoPath, () => gitService.clearLfsLockCache(repoPath))
    return this.refresh(repoPath)
  }

  // Check / repair from the Locks panel. Both walk and (for a repair) delete
  // the lock cache databases, so they queue behind any in-flight git-lfs work.
  async locksMaintenance(repoPath: string, repair: boolean) {
    return this.withLfsLock(repoPath, () => gitService.lfsLocksMaintenance(repoPath, repair))
  }

  // ── Folder-level locking ──────────────────────────────────────────────────────

  private filesUnderFolder(files: string[], folderPath: string): string[] {
    const prefix = folderPath.replace(/\\/g, '/').replace(/\/+$/, '') + '/'
    return files.filter(f => f.replace(/\\/g, '/').startsWith(prefix))
  }

  // Lock every LFS-tracked file under a folder that isn't already locked by anyone.
  async lockFolder(repoPath: string, folderPath: string, onProgress?: ProgressCallback): Promise<{ locked: number; skipped: number; failed: number }> {
    onProgress?.({ id: 'lock-folder-scan', label: 'Scanning folder', status: 'running', progress: 5 })
    // The scan and every lock share one queue slot, so a concurrent unlock
    // batch or poll can't interleave git-lfs processes with this one.
    let total = 0
    const acquired: string[] = []
    const token = await authService.getCurrentToken()
    const remoteUrl = await gitService.getRemoteUrl(repoPath)
    const result = await this.withLfsLock(repoPath, async () => {
      const [lfsFiles, currentLocks] = await Promise.all([
        gitService.lfsTrackedFiles(repoPath),
        this.listLocksUnguarded(repoPath),
      ])
      const lockedPaths = new Set(currentLocks.map(l => l.path.replace(/\\/g, '/')))
      const candidates = this.filesUnderFolder(lfsFiles, folderPath)
      total = candidates.length

      let locked = 0, skipped = 0, failed = 0
      const authArgs = gitAuthArgs(token, remoteUrl)
      const free = candidates.filter(file => !lockedPaths.has(file))
      const api = free.length > LOCK_API_MIN_FILES ? await openLockApi(repoPath, authArgs) : null
      const permissions = api ? await prepareUnlockPermissions(repoPath, free) : null
      // Git LFS processes share one lock cache, so they still run one by one.
      let cli: Promise<unknown> = Promise.resolve()
      const lockOne = async (filePath: string) => {
        const answer = await api?.lock(filePath)
        if (answer?.kind === 'done') return permissions?.apply(filePath, true)
        if (answer?.kind === 'refused') throw new Error(answer.message)
        const run = cli.then(() => exec([...authArgs, 'lfs', 'lock', filePath], repoPath))
        cli = run.catch(() => {})
        await run
      }
      let next = 0, completed = 0
      const worker = async () => { while (next < candidates.length) {
        const filePath = candidates[next++]
        if (lockedPaths.has(filePath)) {
          skipped++
        } else {
          try {
            await lockOne(filePath)
            acquired.push(filePath)
            locked++
          } catch {
            failed++
          }
        }
        completed++
        onProgress?.({
          id: 'lock-folder', label: 'Locking files', status: 'running',
          progress: Math.round(10 + (completed / Math.max(candidates.length, 1)) * 85),
          current: completed, total: candidates.length, detail: filePath,
        })
      } }
      await Promise.all(Array.from({ length: api ? UNLOCK_WORKERS : 1 }, worker))
      return { locked, skipped, failed }
    })
    // One listing after the batch confirms every new lock. Listing after each
    // file made a folder cost its size times every lock on the server.
    // Outside the queue slot: refresh takes one of its own.
    const listed = await this.refresh(repoPath).catch(() => null)
    // The server accepted each lock already; a failed listing only means their
    // IDs are unknown until the next refresh.
    if (!listed) {
      onProgress?.({ id: 'lock-folder', label: 'Folder locked, but the lock list could not be refreshed', status: 'error', progress: 100, current: total, total })
      return result
    }
    const byPath = new Map(listed.map(lock => [lock.path, lock]))
    const now = Date.now()
    const events: LockEventRecord[] = []
    for (const filePath of acquired) {
      const lock = byPath.get(filePath.replace(/\\/g, '/'))
      if (!lock) { result.locked--; result.failed++; continue }
      this.lockTimestamps.set(`${repoPath}::${lock.id}`, now)
      events.push({
        repoPath, filePath: lock.path, eventType: 'locked', lockId: lock.id,
        actorLogin: lock.owner.login, actorName: lock.owner.name, timestamp: now, durationMs: 0,
      })
    }
    for (let start = 0; start < events.length; start += HISTORY_BATCH) {
      if (start) await yieldToEventLoop()
      heatmapService.recordLockEvents(events.slice(start, start + HISTORY_BATCH))
    }
    onProgress?.({ id: 'lock-folder', label: 'Folder locked', status: 'done', progress: 100, current: total, total })
    return result
  }

  // Unlock only the files under a folder that the current user owns.
  async unlockFolderMine(repoPath: string, folderPath: string, onProgress?: ProgressCallback): Promise<{ unlocked: number; failed: number }> {
    onProgress?.({ id: 'unlock-folder-scan', label: 'Finding your locks', status: 'running', progress: 5 })
    const login = this.currentUserLogin()
    const currentLocks = await this.listLocks(repoPath)
    const mine = currentLocks.filter(l =>
      isGitHubLockOwner(l, login) && this.filesUnderFolder([l.path], folderPath).length > 0,
    )
    const result = await this.unlockFiles(
      repoPath,
      mine.map(lock => ({ filePath: lock.path, lockId: lock.id })),
      '',
      '',
      onProgress,
    )
    onProgress?.({ id: 'unlock-folder', label: 'Folder unlock finished', status: result.failed.length || result.refreshError ? 'error' : 'done', detail: result.refreshError ?? `${result.unlocked.length} unlocked, ${result.failed.length} failed`, progress: 100, current: mine.length, total: mine.length })
    return { unlocked: result.unlocked.length, failed: result.failed.length }
  }

  // ── Private ─────────────────────────────────────────────────────────────────

  /**
   * Git LFS cannot initialise its lock system at all: `.git/lfs/lockcache.db`
   * is structurally invalid. Typically the result of two git-lfs processes
   * writing it at once. Every lock operation in the repo fails until the cache
   * is deleted, so this is worth recognising wherever an unlock is attempted.
   *
   * Deliberately matches only failures of the cache itself. A bare mention of
   * `lockcache.db` is not enough: the per-file "missing cache file" error names
   * it too, and that one must not abort a whole batch.
   */
  private isLockCacheCorruptError(message: string): boolean {
    return /unable to create lock system|lock cache initialization|init lock cache/i.test(message)
      || /database disk image is malformed|file is not a database/i.test(message)
  }

  private isMissingFileUnlockCacheError(message: string): boolean {
    return /Unable to unlock/i.test(message)
      && /(CreateFile|open)\s+/i.test(message)
      && /(cannot find the (file|path)|no such file or directory)/i.test(message)
  }

  private async poll(repoPath: string): Promise<void> {
    // A bulk lock/unlock can hold the git-lfs queue for minutes. Ticking polls
    // would queue up behind it and then all run back to back against identical
    // state; skip instead and pick the change up on the next tick.
    if (this.isLfsBusy(repoPath)) return
    const token = this.pollTokens.get(repoPath)
    if (!token) return
    let current: Lock[]
    try { current = await this.listLocks(repoPath) }
    catch (error) {
      if (this.pollTokens.get(repoPath) === token) this.broadcastLocks(repoPath, this.prevLocks.get(repoPath) ?? [], String(error))
      return
    }
    if (this.pollTokens.get(repoPath) !== token) return
    const previous = this.prevLocks.get(repoPath) ?? []

    const previousIds = new Set(previous.map(lock => lock.id))
    const currentIds = new Set(current.map(lock => lock.id))
    const added = current.filter(lock => !previousIds.has(lock.id))
    const released = previous.filter(lock => !currentIds.has(lock.id))
    const events: LockEventRecord[] = []
    const now = Date.now()
    this.notifyLockChanges(repoPath, added, 'lock')
    // A file the user asked to hear about must be named even in a large release.
    const watched = new Set(this.watchedFiles.filter(w => w.repoPath === repoPath).map(w => w.filePath))
    this.notifyLockChanges(repoPath, released.filter(lock => watched.has(lock.path)), 'unlock', true)
    this.notifyLockChanges(repoPath, released.filter(lock => !watched.has(lock.path)), 'unlock')
    for (const lock of added) {
      this.lockTimestamps.set(`${repoPath}::${lock.id}`, now)
      events.push({
        repoPath, filePath: lock.path, eventType: 'locked', lockId: lock.id,
        actorLogin: lock.owner.login, actorName: lock.owner.name,
        timestamp: now, durationMs: 0,
      })
    }

    // Released locks since last poll
    const currentUserLogin = this.currentUserLogin()
    const ownedPaths = new Set(current.filter(lock => isGitHubLockOwner(lock, currentUserLogin)).map(lock => lock.path))
    const pending = this.pendingReleaseAlerts.get(repoPath)
    const externalUnlocksOfMine = pending && pending.login === currentUserLogin
      ? pending.paths.filter(file => !ownedPaths.has(file)) : []
    const missing: string[] = []
    for (const lock of released) {
      const lockedAt = this.lockTimestamps.get(`${repoPath}::${lock.id}`) ?? now
      this.lockTimestamps.delete(`${repoPath}::${lock.id}`)
      events.push({
        repoPath, filePath: lock.path, eventType: 'unlocked', lockId: lock.id,
        actorLogin: lock.owner.login, actorName: lock.owner.name,
        timestamp: now, durationMs: now - lockedAt,
      })

      // External-unlock-of-your-lock detection: if a lock you owned just
      // disappeared and you didn't initiate the unlock yourself within the
      // grace window, collect it for a single bundled toast below so a
      // batch force-unlock doesn't spam the OS notification center.
      if (isGitHubLockOwner(lock, currentUserLogin)) {
        const key = `${repoPath}::${lock.path}`
        const selfUnlockedAt = this.recentSelfUnlocks.get(key)
        if (selfUnlockedAt !== undefined && now - selfUnlockedAt < SELF_UNLOCK_GRACE_MS) {
          this.recentSelfUnlocks.delete(key)
        } else if (!ownedPaths.has(lock.path)) {
          missing.push(lock.path)
        }
      }
    }
    if (released.length && this.watchedFiles.length) {
      const paths = new Set(released.map(lock => lock.path))
      this.watchedFiles = this.watchedFiles.filter(w => w.repoPath !== repoPath || !paths.has(w.filePath))
    }

    // Confirm loss of ownership on the next scheduled successful poll. A
    // transient omission or replacement ID alone should not raise an OS alert.
    this.pendingReleaseAlerts.set(repoPath, { login: currentUserLogin, paths: missing })
    if (externalUnlocksOfMine.length === 1) {
      desktopNotificationService.notify({
        event:  'forceUnlock',
        title:  'Your lock was released',
        body:   `You no longer hold the lock on ${externalUnlocksOfMine[0]}`,
        urgent: true,
      })
    } else if (externalUnlocksOfMine.length > 1) {
      desktopNotificationService.notify({
        event:  'forceUnlock',
        title:  'Your locks were released',
        body:   `${externalUnlocksOfMine.length} of your files were unlocked`,
        urgent: true,
      })
    }

    // Garbage-collect stale self-unlock entries so the map doesn't grow
    // unbounded across long-running sessions.
    const cutoff = Date.now() - SELF_UNLOCK_GRACE_MS
    for (const [key, ts] of this.recentSelfUnlocks) {
      if (ts < cutoff) this.recentSelfUnlocks.delete(key)
    }

    this.prevLocks.set(repoPath, current)
    this.broadcastLocks(repoPath, current)

    // Publish the snapshot before yielding so a later poll sees the new baseline.
    for (let start = 0; start < events.length; start += HISTORY_BATCH) {
      if (start) await yieldToEventLoop()
      heatmapService.recordLockEvents(events.slice(start, start + HISTORY_BATCH))
    }
  }

  private currentUserLogin(): string | null {
    try {
      const { accounts, currentAccountId } = authService.listAccounts()
      return accounts.find(a => a.userId === currentAccountId)?.login ?? null
    } catch {
      return null
    }
  }

  private notifyLockChanges(repoPath: string, changes: Lock[], type: 'lock' | 'unlock', watched = false): void {
    const locked = type === 'lock'
    const send = (title: string, body: string, meta?: Record<string, unknown>, lockChanges?: LockChange[], webhookBody = body) => {
      const notification = notificationService.push(repoPath, type, title, body, meta)
      this.emitNotification(lockChanges ? { ...notification, lockChanges } : notification)
      webhookService.send(repoPath, locked ? 'fileLocked' : 'fileUnlocked', title, webhookBody).catch(() => {})
    }
    // Bound JSON writes, renderer updates and webhook requests per poll.
    if (changes.length > 5) {
      const title = `${changes.length} ${watched ? 'watched ' : ''}files ${locked ? 'locked' : 'unlocked'}`
      const sample = changes.slice(0, 3).map(lock => `${lock.path} (${lock.owner.name})`)
      const summary = `${sample.join(', ')} and ${changes.length - sample.length} more`
      if (watched) send(title, changes.map(lock => lock.path).join(', '), undefined, undefined, summary)
      // The renderer needs every path to warn about locks on locally changed
      // files. Attach them to the event only, never to the saved notification.
      else send(title, summary, undefined, locked
        ? changes.map(lock => ({ path: lock.path, ownerLogin: lock.owner.login, ownerName: lock.owner.name })) : undefined)
      return
    }
    for (const lock of changes) {
      if (locked) send(`${lock.owner.name} locked a file`, lock.path, { ownerLogin: lock.owner.login })
      else send('File unlocked', `${lock.path} released by ${lock.owner.name}`)
    }
  }

  private emitNotification(notification: import('../types').AppNotification): void {
    BrowserWindow.getAllWindows().forEach(win => {
      if (!win.webContents.isDestroyed()) {
        win.webContents.send(CHANNELS.EVT_NOTIFICATION, notification)
      }
    })
  }

  private broadcastLocks(repoPath: string, locks: Lock[], error?: string): void {
    BrowserWindow.getAllWindows().forEach(win => {
      if (!win.webContents.isDestroyed()) {
        win.webContents.send(CHANNELS.EVT_LOCK_CHANGED, { repoPath, locks, error })
      }
    })
  }


}

export const lockService = new LockService()
