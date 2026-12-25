import { watch as fsWatch, realpathSync, promises as io } from 'node:fs'
import path from 'node:path'
import chokidar from 'chokidar'
import { exec } from '../util/dugite-exec'
import { logService } from './LogService'
import { performanceService } from './PerformanceService'
import { noteWatcherFire, statusScanPause } from '../util/status-telemetry'

const TRANSIENT_WATCH_ERRORS = /^(EPERM|ENOENT|EBUSY|EACCES)\b/
const IGNORED_SEGMENTS = /(?:^|\/)(?:node_modules|\.vs|Binaries|Intermediate|DerivedDataCache|Saved)(?:\/|$)/
// Dropping a stash changes refs/stash only. Save/apply/pop still notify through
// index and working-file changes; the stash panels reload their own lists.
const metadataRelevant = (file: string) => /^(HEAD|index|MERGE_HEAD|ORIG_HEAD|CHERRY_PICK_HEAD|REBASE_HEAD|packed-refs|config)$/.test(file) || (file.startsWith('refs/') && file !== 'refs/stash' && !file.endsWith('.lock'))

/** Continuous saves restart the debounce; past this the batch is delivered anyway. */
const MAX_BURST_MS = 10_000
/** A native watch that stopped is reopened after 1s, doubling up to this. */
const MAX_RESTART_DELAY_MS = 30_000

export type WatchChange = 'remote' | 'content' | 'full' | 'both'
interface Session {
  revision: number
  covered: number
  snapshot?: () => Promise<ReadonlySet<string> | undefined>
}

async function indexIdentity(file: string) {
  const stat = io ? await io.stat(file, { bigint: true }).catch(() => null) : null
  return stat?.ino ? [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join('/') : undefined
}

class WatcherService {
  private disposers = new Map<string, () => void>()
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private sessions = new Map<string, Session>()

  /** Search hints only. Never use a watcher snapshot for a mutation. */
  async searchPaths(repoPath: string) {
    return this.sessions.get(repoPath)?.snapshot?.()
  }

  // Only a successful Changes-panel read can cover already pending asset
  // notifications. A later edit, even of the same file, has a newer revision.
  beginPanelRead(repoPath: string) {
    const session = this.sessions.get(repoPath)
    if (!session) return
    const revision = session.revision
    return () => { session.covered = Math.max(session.covered, revision) }
  }

  async watch(repoPath: string, onChange: (change: WatchChange) => void, isWriting = () => false,
    readIndex: (read: () => Promise<boolean>) => Promise<boolean> = read => read()): Promise<void> {
    this.unwatch(repoPath)
    const session: Session = { revision: 0, covered: 0 }
    this.sessions.set(repoPath, session)
    const current = () => this.sessions.get(repoPath) === session
    let tracked = new Set<string>(), indexSnapshot: string | undefined
    let loadingTracked: Promise<boolean> | null = null
    let inventoryIndex: string | undefined
    let verifiedIndex: string | undefined
    const actorDirectories = new Set<string>()
    const refreshTracked = (verify = false): Promise<boolean> => {
      if (loadingTracked) return loadingTracked
      loadingTracked = readIndex(async () => {
        if (!current()) return false
        // Duplicate native notifications for one atomic index replacement can
        // arrive in separate debounce windows. Never skip an uncertain read.
        const identity = await indexIdentity(path.join(verify ? gitDir : path.join(repoPath, '.git'), 'index'))
        if (verify && identity && identity === verifiedIndex) return false
        inventoryIndex = verifiedIndex = undefined
        // Include object IDs, modes, stages and assume-unchanged/skip-worktree
        // flags, but exclude stat-cache fields that status routinely rewrites.
        const { stdout } = await exec(['ls-files', '--stage', '-v', '-z'], repoPath)
        if (!current()) return false
        inventoryIndex = identity
        verifiedIndex = verify ? identity : undefined
        const changed = indexSnapshot !== undefined && indexSnapshot !== stdout
        if (indexSnapshot !== stdout) {
          indexSnapshot = stdout
          tracked = new Set(stdout.split('\0').filter(Boolean).map(entry => entry.slice(entry.indexOf('\t') + 1)))
          actorDirectories.clear()
          for (const file of tracked) {
            if (file.includes('/__ExternalActors__/')) actorDirectories.add(file.slice(0, file.lastIndexOf('/')))
          }
        }
        return changed
      }).finally(() => { loadingTracked = null })
      return loadingTracked
    }
    const [gitDirResult, commonResult] = await Promise.all([
      exec(['rev-parse', '--absolute-git-dir'], repoPath), exec(['rev-parse', '--git-common-dir'], repoPath), refreshTracked(),
    ])
    if (!current()) return
    const gitDir = path.resolve(repoPath, gitDirResult.stdout.trim())
    session.snapshot = async () => {
      const expected = inventoryIndex
      if (!expected || loadingTracked) return
      const actual = await indexIdentity(path.join(gitDir, 'index'))
      if (current() && !loadingTracked && expected === actual && expected === inventoryIndex) return tracked
    }
    const commonDir = path.resolve(repoPath, commonResult.stdout.trim())
    // Git canonicalizes casing and directory aliases (junctions/short paths).
    let localGitDir = path.relative(gitDir, path.join(repoPath, '.git')) === ''
    if (!localGitDir) {
      try { localGitDir = path.relative(realpathSync.native(gitDir), realpathSync.native(path.join(repoPath, '.git'))) === '' }
      catch { /* Uncertain paths retain conservative worktree-pointer handling. */ }
    }
    let trackedDirectories: Set<string> | undefined
    const refreshDirectories = () => {
      if (!trackedDirectories) return
      trackedDirectories.clear()
      for (const file of tracked) { const parts = file.split('/'); for (let i = 1; i < parts.length; i++) trackedDirectories.add(parts.slice(0, i).join('/')) }
    }
    const relevant = (relative: string) => {
      const file = relative.replace(/\\/g, '/')
      // A dedicated metadata watcher owns these events, including linked worktrees.
      if (file === '.git') return !localGitDir // linked-worktree pointer file
      if (file.startsWith('.git/')) return false
      return !IGNORED_SEGMENTS.test(file) || tracked.has(file)
    }
    // What the debounce window collected, so the status log can say which change
    // led to a refresh and how many events one refresh stood in for.
    let firstFile = '', pendingEvents = 0
    let rebuildTracked = false
    let batch: WatchChange = 'full', directoryOnly = false, started = 0
    const deliver = () => {
      this.timers.delete(repoPath)
      if (!current()) return
      if (isWriting()) {
        this.timers.set(repoPath, setTimeout(deliver, performanceService.get().watcherDelayMs))
        return
      }
      // Let a running scan finish and rest in proportion to what it cost. The
      // batch keeps collecting meanwhile, so nothing is dropped, and a refresh
      // the user asks for in between can still cover it.
      const pause = batch === 'remote' ? 0 : statusScanPause(repoPath)
      if (pause > 0) {
        this.timers.set(repoPath, setTimeout(deliver, pause))
        return
      }
      if (rebuildTracked) {
        rebuildTracked = false
        void refreshTracked().then(refreshDirectories).catch(error => logService.warn('watcher.tracked', String(error)))
      }
      const covered = batch === 'content' && session.covered === session.revision
      if (!covered && batch !== 'remote') noteWatcherFire(repoPath, firstFile, pendingEvents)
      firstFile = ''
      pendingEvents = 0
      if (!covered) onChange(batch)
    }
    const fire = (refreshIndex = false, file = '', directory = false) => {
      if (!current()) return
      const normalized = file.replace(/\\/g, '/')
      const kind: WatchChange = normalized.startsWith('[git dir] refs/remotes/') || normalized === '[git dir] refs/remotes'
        ? 'remote' : directory || /\.(uasset|umap)$/i.test(normalized) ? 'content' : 'full'
      session.revision++
      rebuildTracked ||= refreshIndex
      if (pendingEvents++ === 0) {
        firstFile = file
        batch = kind
        directoryOnly = directory
        started = Date.now()
      } else {
        if (kind !== batch) batch = kind === 'remote' || batch === 'remote' || batch === 'both' ? 'both' : 'full'
        directoryOnly &&= directory
      }
      const previous = this.timers.get(repoPath)
      if (previous) clearTimeout(previous)
      const delay = performanceService.get().watcherDelayMs
      // Fold directory mtime noise into a bounded trailing refresh. A real
      // filename, rename or unknown event immediately restores normal latency.
      // Without the burst limit a steady stream of saves would postpone the
      // refresh for as long as it lasted.
      const wait = directoryOnly ? Math.min(Math.max(1200, delay), Math.max(0, started + Math.max(2000, delay) - Date.now()))
        : Math.min(delay, Math.max(0, started + MAX_BURST_MS - Date.now()))
      this.timers.set(repoPath, setTimeout(deliver, wait))
    }
    let indexTimer: ReturnType<typeof setTimeout> | undefined
    const verifyIndex = () => {
      if (!current()) return
      if (indexTimer) clearTimeout(indexTimer)
      indexTimer = setTimeout(() => {
        indexTimer = undefined
        if (!current()) return
        if (isWriting()) { fire(true, '[index during write]'); return }
        // A later index event must get a new snapshot, not join a read that
        // may already have observed the previous index.
        if (loadingTracked) { void loadingTracked.then(verifyIndex, verifyIndex); return }
        void refreshTracked(true).then(changed => {
          if (changed) { refreshDirectories(); fire(false, '[index content]') }
        }).catch(error => {
          logService.warn('watcher.index', String(error))
          // An uncertain index is never treated as unchanged.
          fire(false, '[index check failed]')
        })
      }, performanceService.get().watcherDelayMs)
    }
    const disposers: Array<() => void> = []
    const onError = (error: Error) => { if (!TRANSIENT_WATCH_ERRORS.test(error.message)) logService.warn('watcher', error.message) }
    const addWatcher = (root: string, metadata: boolean) => {
      const accepts = (file: string) => metadata ? metadataRelevant(file.replace(/\\/g, '/')) : relevant(file)
      // A separate git directory (worktree) is reported relative to itself.
      const label = (file: string) => file && metadata ? `[git dir] ${file}` : file
      if (process.platform === 'win32' || process.platform === 'darwin') {
        let restartTimer: ReturnType<typeof setTimeout> | undefined
        let close = () => {}
        const open = (failures: number) => {
          const openedAt = Date.now()
          const watcher = fsWatch(root, { recursive: true }, (_event, filename) => {
            // Directory mtime changes (e.g. LFS cache/index.lock) are not edits.
            // A rename of .git itself may mean metadata was replaced or removed.
            if (!metadata && filename === '.git' && _event === 'rename') { fire(true, '.git'); return }
            if (metadata && filename === 'index') { verifyIndex(); return }
            if (filename === null || accepts(String(filename))) {
              const name = filename === null ? '' : String(filename)
              fire(filename === null, label(name), !metadata && _event === 'change' && actorDirectories.has(name.replace(/\\/g, '/')))
            }
          })
          close = () => watcher.close()
          // Node closes a native watcher before reporting its error, so without
          // a replacement every later change would go unnoticed.
          watcher.on('error', (error: Error) => {
            onError(error)
            watcher.close()
            restart(Date.now() - openedAt > 60_000 ? 0 : failures)
          })
        }
        const restart = (failures: number) => {
          if (restartTimer || !current()) return
          restartTimer = setTimeout(() => {
            restartTimer = undefined
            if (!current()) return
            try { open(failures + 1) } catch { restart(failures + 1); return }
            logService.info('watcher', `Watching ${metadata ? 'Git metadata' : 'files'} again after the native watch stopped`)
            // Changes made while nothing was watching are unknown.
            fire(true, '[watch restarted]')
          }, Math.min(MAX_RESTART_DELAY_MS, 1000 * 2 ** failures))
        }
        try {
          open(0)
          disposers.push(() => { if (restartTimer) clearTimeout(restartTimer); close() })
          return
        } catch (error) { logService.warn('watcher', 'Native watch unavailable: ' + String(error)) }
      }
      if (!metadata && !trackedDirectories) {
        trackedDirectories = new Set<string>()
        refreshDirectories()
      }
      const watcher = chokidar.watch(root, {
        ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 100 },
        ignored: (absolute: string) => {
          const file = path.relative(root, absolute).replace(/\\/g, '/')
          if (!file) return false
          if (metadata) return !metadataRelevant(file) && file !== 'refs'
          if (file === '.git') return localGitDir
          if (file.startsWith('.git/')) return true
          return IGNORED_SEGMENTS.test(file) && !tracked.has(file) && !trackedDirectories?.has(file)
        },
      })
      watcher.on('all', (_event, absolute) => { const file = path.relative(root, absolute); if (metadata && file === 'index') { verifyIndex(); return }; if (accepts(file)) fire(false, label(file)) }).on('error', onError)
      disposers.push(() => { void watcher.close() })
    }
    addWatcher(repoPath, false)
    for (const dir of new Set([gitDir, commonDir])) addWatcher(dir, true)
    this.disposers.set(repoPath, () => { if (indexTimer) clearTimeout(indexTimer); disposers.forEach(dispose => dispose()) })
  }

  unwatch(repoPath: string): void {
    this.sessions.delete(repoPath)
    const timer = this.timers.get(repoPath)
    if (timer) clearTimeout(timer)
    this.timers.delete(repoPath)
    this.disposers.get(repoPath)?.()
    this.disposers.delete(repoPath)
  }
  unwatchAll(): void { for (const repo of this.sessions.keys()) this.unwatch(repo) }
}
export const watcherService = new WatcherService()
