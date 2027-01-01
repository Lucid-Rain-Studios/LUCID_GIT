import { isGitHubLockOwner } from '../util/github-login'
import { stat } from 'node:fs/promises'
import path from 'path'
import { app, ipcMain, dialog, shell, BrowserWindow, powerMonitor, type IpcMainInvokeEvent } from 'electron'
import { permissionService } from '../services/PermissionService'
import { watcherService } from '../services/WatcherService'
import { dependencyService } from '../services/DependencyService'
import { heatmapService } from '../services/HeatmapService'
import { forecastService } from '../services/ForecastService'
import { assetDiffService } from '../services/AssetDiffService'
import { previewLocalization } from '../services/LocalizationService'
import { blueprintRevisionService } from '../services/BlueprintRevisionService'
import { nativeSceneService } from '../services/NativeSceneService'
import { fastGeometryService } from '../services/FastGeometryService'
import type { AnimationMeshesRequest, AnimationRequest, BlueprintRequest, LevelMaterialsRequest, LevelRequest } from '../blueprintTypes'
import { presenceService } from '../services/PresenceService'
import { firebasePresenceService, validateFirebaseConfig } from '../services/FirebasePresenceService'
import { PresenceSession } from '../services/PresenceSession'
import type { PresenceEntry, FirebasePresenceConfig } from '../types'
import type { RecoveryGitTask } from '../indexRecoveryTypes'
import { CHANNELS } from './channels'
import { exec, execSafe, execWithStdin, withGitTimeout, withGitReadSignal, preemptRepoReads } from '../util/dugite-exec'
import { logFailureContext } from '../util/diagnostics'
import { parseNumstat } from '../util/git-paths'
import { withRepoSlot, repoSlotState, pendingRefreshBarrier } from '../util/repo-gate'
import { gitService } from '../services/GitService'
import { fastRefreshService } from '../services/FastRefreshService'
import { indexRecoveryService } from '../services/IndexRecoveryService'
import { authService } from '../services/AuthService'
import { logService } from '../services/LogService'
import { lockService } from '../services/LockService'
import { notificationService } from '../services/NotificationService'
import { desktopNotificationService } from '../services/DesktopNotificationService'
import { webhookService } from '../services/WebhookService'
import { unrealService } from '../services/UnrealService'
import { enginePluginService } from '../services/EnginePluginService'
import { unrealEditorLinkService } from '../services/UnrealEditorLinkService'
import type { EnginePluginProgress } from '../enginePluginTypes'
import { hookService } from '../services/HookService'
import { settingsService } from '../services/SettingsService'
import { terminalService } from '../services/TerminalService'
import { teamConfigService } from '../services/TeamConfigService'
import { gitHubService } from '../services/GitHubService'
import type { PRCreateArgs, PRUpdateArgs, PRListArgs, PRActionArgs, PRCompareArgs } from '../services/GitHubService'
import { prMonitorService } from '../services/PRMonitorService'
import type { WebhookConfig, AppSettings, TeamConfig } from '../types'

type IpcHandler<TArgs extends unknown[]> = (event: IpcMainInvokeEvent, ...args: TArgs) => unknown

// Ceiling for a read the UI waits on. Generous enough that a large repo on a
// slow disk still answers, short enough that a wedged process surfaces as an
// error instead of an endless spinner.
const READ_TIMEOUT_MS = 30_000
/** Cheap, argument-free-per-repo reads that many panels request at once. */
const COALESCED_READS = new Set<string>([
  CHANNELS.GIT_STATUS, CHANNELS.GIT_CURRENT_BRANCH, CHANNELS.GIT_BRANCH_LIST,
  CHANNELS.GIT_REMOTE_URL, CHANNELS.GIT_SYNC_STATUS, CHANNELS.GIT_DEFAULT_BRANCH,
])
const coalescedReads = new Map<string, Promise<unknown>>()

// Channels whose handlers stream operation progress to the renderer. When one
// of them throws, the progress it was drawing needs a terminal event or the
// bar is left mid-flight.
//
// The renderer's `opRun` already does this in its own catch, so for anything
// invoked that way this is belt-and-braces. It exists for the callers that are
// not, and because a bar that never resolves is indistinguishable from a hung
// app — which is exactly how a merge that failed on four conflicts came to be
// reported as a freeze.
//
// Previously this covered push and pull alone, and every other long operation
// here had no terminator at all.
const PROGRESS_CHANNELS = new Set<string>([
  CHANNELS.GIT_STASH_SAVE, CHANNELS.GIT_STASH_POP, CHANNELS.GIT_STASH_APPLY, CHANNELS.GIT_CHECKOUT,
  CHANNELS.GIT_PUBLISH_PR_BRANCH,
  CHANNELS.GIT_BRANCH_CREATE,
  CHANNELS.CLEANUP_GC, CHANNELS.CLEANUP_SHALLOW, CHANNELS.CLEANUP_SIZE,
  CHANNELS.CLEANUP_UNSHALLOW, CHANNELS.DEP_BUILD_GRAPH, CHANNELS.GIT_CLONE,
  CHANNELS.GIT_DISCARD, CHANNELS.GIT_DISCARD_ALL, CHANNELS.GIT_FETCH,
  CHANNELS.GIT_PULL, CHANNELS.GIT_PUSH, CHANNELS.GIT_STAGE, CHANNELS.GIT_UNSTAGE,
  CHANNELS.GIT_UPDATE_FROM_MAIN, CHANNELS.GIT_MERGE_ABORT_RETRY_UPDATE, CHANNELS.LFS_MIGRATE, CHANNELS.LFS_RESTORE,
  CHANNELS.LOCK_FILE, CHANNELS.LOCK_FOLDER, CHANNELS.LOCK_UNLOCK,
  CHANNELS.LOCK_UNLOCK_BATCH, CHANNELS.UNLOCK_FOLDER_MINE,
])

// Channels that must hold the repository exclusively while they run.
//
// Everything here rewrites the index or the working tree, so interleaving one
// with a background query is at best wasted work and at worst contention for
// `.git/index.lock`. Reads are not blocked outright — they run a few at a time
// and step aside for these.
const EXCLUSIVE_CHANNELS = new Set<string>([
  CHANNELS.GIT_PUBLISH_PR_BRANCH,
  CHANNELS.GIT_BRANCH_CREATE,
  CHANNELS.GIT_INDEX_REPAIR, CHANNELS.GIT_INDEX_UNDO,
  CHANNELS.GIT_DISCARD, CHANNELS.GIT_DISCARD_ALL, CHANNELS.GIT_STAGE,
  CHANNELS.GIT_UNSTAGE, CHANNELS.GIT_COMMIT, CHANNELS.GIT_PULL, CHANNELS.GIT_RESET_TO,
  CHANNELS.GIT_PUSH, CHANNELS.GIT_UPDATE_FROM_MAIN, CHANNELS.GIT_CHECKOUT,
  CHANNELS.GIT_MERGE, CHANNELS.LFS_MIGRATE, CHANNELS.LFS_RESTORE,
  CHANNELS.CLEANUP_GC,
  // Conflict resolution checks out and stages one file per call while the
  // watcher refreshes status after each — ungated, that refresh took
  // index.lock out from under the next checkout.
  CHANNELS.GIT_MERGE_RESOLVE_TEXT, CHANNELS.GIT_MERGE_CONTINUE, CHANNELS.GIT_MERGE_ABORT,
  CHANNELS.GIT_MERGE_ABORT_RETRY_UPDATE,
  CHANNELS.GIT_CHERRY_PICK, CHANNELS.GIT_PAUSED_CONTINUE, CHANNELS.GIT_PAUSED_ABORT,
  CHANNELS.GIT_REVERT, CHANNELS.GIT_REBASE_ABORT, CHANNELS.GIT_RESTORE_FILE,
  CHANNELS.GIT_STASH_SAVE, CHANNELS.GIT_STASH_POP, CHANNELS.GIT_STASH_APPLY, CHANNELS.GIT_STASH_DROP,
  CHANNELS.GIT_COMMIT_AMEND, CHANNELS.GIT_APPLY_PATCH,
  CHANNELS.GIT_BRANCH_RENAME, CHANNELS.GIT_BRANCH_DELETE, CHANNELS.GIT_BRANCH_DELETE_REMOTE,
  CHANNELS.GIT_SET_UPSTREAM, CHANNELS.GIT_SET_CONFIG,
  CHANNELS.LFS_TRACK, CHANNELS.LFS_UNTRACK, CHANNELS.CLEANUP_PRUNE_LFS,
])

// Fetch-only channels stay out of the set above on purpose: on a large
// project they run for minutes, and holding the repository that long would
// starve status refreshes and time out queued writes. They update refs, not
// the index, so GitService serializes them against other remote operations
// instead (see `withRemote`).

/**
 * The repository an IPC call operates on, when the first argument names one.
 *
 * Every handler in EXCLUSIVE_CHANNELS takes it first; anything else is not
 * gated, which is the safe direction to be wrong in.
 */
function repoArgOf(args: unknown[]): string | null {
  const first = args[0]
  return typeof first === 'string' && first.length > 0 ? first : null
}

/** Human label for the failure toast, derived from the channel name. */
function failureLabel(channel: string): string {
  const verb = channel.split(':').pop()?.replace(/-/g, ' ') ?? channel
  return `${verb.charAt(0).toUpperCase()}${verb.slice(1)} failed`
}

// ── In-flight IPC registry ───────────────────────────────────────────────────
//
// Which handlers are mid-call, for the event-loop monitor's stall report. A
// frozen main process cannot answer IPC, so the calls piled up behind a stall
// are the shortest description of what the app was trying to do when it
// stopped — and the handler that entered first is usually the one to blame.

interface InFlightCall {
  channel: string
  startedAt: number
}

const inFlightIpc = new Map<number, InFlightCall>()
let nextIpcCallId = 0

let presenceQuitTask: (() => Promise<void>) | null = null
let ipcShuttingDown = false

/** The main quit handler owns the final app.quit and session-end log. */
export function stopPresenceForQuit(): Promise<void> {
  ipcShuttingDown = true
  blueprintRevisionService.stop?.()
  return presenceQuitTask?.() ?? Promise.resolve()
}

/** One line per IPC call currently executing, oldest first. */
export function describeInFlightIpc(): string[] {
  const now = Date.now()
  return [...inFlightIpc.values()]
    .sort((a, b) => a.startedAt - b.startedAt)
    .map(c => `${c.channel} (${Math.round((now - c.startedAt) / 1000)}s)`)
}

function sanitizeForLog(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[MaxDepth]'
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
    }
  }
  if (Array.isArray(value)) return value.map(item => sanitizeForLog(item, depth + 1))
  if (!value || typeof value !== 'object') return value

  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (/token|authorization|password|secret|credential|extraheader/i.test(key)) {
      out[key] = '[REDACTED]'
    } else {
      out[key] = sanitizeForLog(entry, depth + 1)
    }
  }
  return out
}

/**
 * One line per write operation. A failure log alone says what broke; the trail
 * says what the user was doing before it, how long it ran, and how long it sat
 * waiting for the repository. Arguments are sanitized and cut short.
 */
function trailLine(channel: string, repoPath: string | null, args: unknown[]): string {
  const rest = repoPath === null ? args : args.slice(1)
  let detail = ''
  try { detail = JSON.stringify(sanitizeForLog(rest)) ?? '' } catch { detail = '[unserializable]' }
  if (detail === '[]') detail = ''
  if (detail.length > 200) detail = detail.slice(0, 200) + '…'
  return `${channel}${repoPath ? ` in ${repoPath}` : ''}${detail ? ` ${detail}` : ''}`
}

// Mirrors electron/cancellation.ts, which the renderer imports. Not imported here:
// the handler tests substitute every sibling module, and a new import would be replaced too.
const errorMessage = (error: unknown): string => String((error as { message?: unknown } | null)?.message ?? error)
const isShutdownError = (error: unknown): boolean => /\bLucid Git is shutting down\. .{0,40} was cancelled\.\s*$/.test(errorMessage(error))
const isCancellation = (error: unknown): boolean =>
  isShutdownError(error) || /\b(?:Blueprint|Scene) review cancelled\.?\s*$/.test(errorMessage(error))
// Closing the app during a long queue cancels thousands of calls at once. One
// line per kind of call says it; a line each buried the rest of the log.
const loggedShutdownChannels = new Set<string>()

function formatIpcFailure(channel: string, args: unknown[], error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const stack = error instanceof Error && error.stack ? `\nStack:\n${error.stack}` : ''
  return [
    `IPC handler failed: ${channel}`,
    `Message: ${message}`,
    `Args: ${JSON.stringify(sanitizeForLog(args), null, 2)}`,
    stack.trimEnd(),
  ].filter(Boolean).join('\n')
}

async function requireAdmin(repoPath: string): Promise<void> {
  const cached = permissionService.getCachedPermission(repoPath)
  if (cached === 'admin') return
  if (cached === 'write' || cached === 'read') {
    throw new Error('PERMISSION_DENIED: Admin access required for this operation')
  }
  // Cache miss — fetch and check
  const perm = await permissionService.fetchPermission(repoPath)
  if (perm !== 'admin') throw new Error('PERMISSION_DENIED: Admin access required for this operation')
}

/**
 * Gate for operations any collaborator may perform — branch deletion included.
 * Only read-only users are turned away.
 *
 * `fetchPermission` fails open to 'write' on network or API trouble, so a
 * flaky connection leaves ordinary work unblocked; the remote is still the
 * final authority on anything that leaves the machine.
 */
async function requireWrite(repoPath: string): Promise<void> {
  const cached = permissionService.getCachedPermission(repoPath)
  if (cached === 'admin' || cached === 'write') return
  if (cached === 'read') {
    throw new Error('PERMISSION_DENIED: Write access required for this operation')
  }
  const perm = await permissionService.fetchPermission(repoPath)
  if (perm === 'read') throw new Error('PERMISSION_DENIED: Write access required for this operation')
}

function assertPresenceAccount(accountId: string | null): void {
  if (!accountId || authService.listAccounts().currentAccountId !== accountId) {
    throw new Error('PERMISSION_DENIED: Account changed. Retry with the current repository admin.')
  }
}

async function requirePresenceAdmin(repoPath: string): Promise<string | null> {
  const accountId = authService.listAccounts().currentAccountId
  await requireAdmin(repoPath)
  assertPresenceAccount(accountId)
  return accountId
}

export function registerHandlers(blocksMergeWrite?: (sender: Electron.WebContents, repoPath: string) => boolean): void {
  const blueprintReads = new Map<string, AbortController>()
  const handle = <TArgs extends unknown[]>(channel: string, fn: IpcHandler<TArgs>): void => {
    ipcMain.handle(channel, async (event, ...args) => {
      if (ipcShuttingDown) throw new Error('Lucid Git is shutting down. App action was cancelled.')
      const repoPath = EXCLUSIVE_CHANNELS.has(channel) ? repoArgOf(args) : null
      if (repoPath !== null && blocksMergeWrite?.(event.sender, repoPath)) {
        throw new Error('Finish or review the local merge before changing this repository.')
      }
      const callId = nextIpcCallId++
      const calledAt = Date.now()
      inFlightIpc.set(callId, { channel, startedAt: calledAt })
      const trailed = EXCLUSIVE_CHANNELS.has(channel) || PROGRESS_CHANNELS.has(channel)
      const trailRepo = repoPath ?? (PROGRESS_CHANNELS.has(channel) ? repoArgOf(args) : null)
      let startedWork = calledAt
      const trail = (level: 'info' | 'warn', message: string) => {
        // Logging must never change the outcome of the operation it describes.
        try { if (trailed) logService[level]('op', message) } catch { /* ignore */ }
      }
      const work = () => {
        startedWork = Date.now()
        trail('info', `Started ${trailLine(channel, trailRepo, args)}${startedWork - calledAt >= 1000 ? ` (waited ${((startedWork - calledAt) / 1000).toFixed(1)}s for the repository)` : ''}`)
        return Promise.resolve(fn(event, ...(args as TArgs)))
      }
      try {
        const result = repoPath === null
          ? await work()
          : await withRepoSlot(repoPath, 'write', work, preemptRepoReads, channel)
        trail('info', `Finished ${channel} in ${((Date.now() - startedWork) / 1000).toFixed(1)}s`)
        return result
      } catch (error) {
        // Read `message` directly: an error from another realm is not `instanceof Error`.
        const reason = (error as { message?: unknown } | null)?.message
        const firstLine = (typeof reason === 'string' ? reason : String(error)).split('\n')[0].slice(0, 200)
        if (isShutdownError(error)) {
          if (!loggedShutdownChannels.has(channel)) {
            loggedShutdownChannels.add(channel)
            logService.info(`ipc.${channel}`, 'Cancelled because Lucid Git is closing. Other cancelled calls of this kind are not listed.')
          }
          throw error
        }
        if (isCancellation(error)) {
          // Superseded by a newer request: not a failure, so no failure context and no error entry.
          trail('info', `Cancelled ${channel} after ${((Date.now() - startedWork) / 1000).toFixed(1)}s: ${firstLine}`)
          logService.info(`ipc.${channel}`, `Cancelled: ${firstLine}`)
          throw error
        }
        trail('warn', `Failed ${channel} after ${((Date.now() - startedWork) / 1000).toFixed(1)}s (queued ${((startedWork - calledAt) / 1000).toFixed(1)}s): ${firstLine}`)
        if (trailed && trailRepo) { try { logFailureContext(`ipc.${channel}`, trailRepo, `Context for failed ${channel}`) } catch { /* ignore */ } }
        logService.error(`ipc.${channel}`, formatIpcFailure(channel, args, error))
        if (PROGRESS_CHANNELS.has(channel) && !event.sender.isDestroyed()) {
          event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, {
            id: `${channel}-error`, label: failureLabel(channel),
            status: 'error', detail: error instanceof Error ? error.message : String(error),
          })
        }
        throw error
      } finally {
        // Exclusive operations are the ones that change the tree; drop the monitors' cached status.
        if (repoPath !== null) gitService.invalidateStatusCache(repoPath)
        inFlightIpc.delete(callId)
      }
    })
  }

  /**
   * Register a read-only handler the UI blocks on, bounded by a deadline.
   *
   * These are all sub-second in a healthy repo, so a hang is always
   * pathological — a stalled credential prompt, a disconnected network share,
   * a git process wedged behind an antivirus scan. Unbounded, the renderer's
   * promise simply never settles and the panel spins forever with no error to
   * act on; that is the failure mode that hid a slow `git lfs ls-files` behind
   * an empty Overview.
   *
   * Deliberately NOT applied to writes: a checkout that smudges 40k LFS
   * objects, a fetch, or an `lfs migrate` legitimately runs for many minutes,
   * and those already stream progress so the user can see they are alive.
   *
   * The timeout kills the git processes this handler started rather than
   * abandoning them: a wedged `git.exe` never exits on its own, and it holds a
   * `git-lfs.exe` filter process open with it, so abandoned reads used to
   * accumulate idle Git/Git LFS processes for the life of the session.
   */
  const handleRead = <TArgs extends unknown[]>(channel: string, fn: IpcHandler<TArgs>, ownDeadline = false): void => {
    handle(channel, async (event, ...args) => {
      const work = () => Promise.resolve(fn(event, ...(args as TArgs)))
      const run = () => ownDeadline ? work() : withGitTimeout(work, READ_TIMEOUT_MS, channel)
      const repoPath = repoArgOf(args)
      // Reads run a few at a time per repository and yield to a waiting write.
      // The deadline still belongs to the work, not to the queue, so it is
      // armed inside the slot rather than around the wait for one.
      if (repoPath === null) return run()
      // Silent watcher/focus reads wait outside both the repository gate and read timeout.
      if (channel === CHANNELS.GIT_STATUS && args[2] === true) await gitService.waitForFetch(repoPath)
      if (!COALESCED_READS.has(channel)) return withRepoSlot(repoPath, 'read', run, undefined, channel)
      // Wait outside the read queue so refreshes share a fresh result after long writes.
      const barrier = pendingRefreshBarrier(repoPath)
      if (barrier) await barrier
      // Startup asks for the same cheap answer from a dozen panels at once; sharing
      // one in-flight call keeps them from filling every read slot. Never join
      // once a write is active or queued, so no caller gets a pre-write answer.
      const key = `${channel} ${path.resolve(repoPath).toLowerCase()} ${JSON.stringify(args.slice(1))}`
      const state = repoSlotState(repoPath)
      const shared = coalescedReads.get(key)
      if (shared && !state.activeWrite && state.waiting === 0) return shared
      const request = withRepoSlot(repoPath, 'read', run, undefined, channel)
      coalescedReads.set(key, request)
      const clear = () => { if (coalescedReads.get(key) === request) coalescedReads.delete(key) }
      request.then(clear, clear)
      return request
    })
  }

  const runGitOp = async <T>(op: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn()
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      throw new Error(`${op} failed: ${msg}`)
    }
  }

  // ── Shell ──────────────────────────────────────────────────────────────────
  handle(CHANNELS.SHELL_OPEN_EXTERNAL, async (_event, url: string) => {
    await shell.openExternal(url)
  })

  handle(CHANNELS.SHELL_SHOW_IN_FOLDER, async (_event, fullPath: string, relativePath?: string) => {
    if (relativePath !== undefined) fullPath = path.join(fullPath, relativePath)
    shell.showItemInFolder(fullPath)
  })

  handle(CHANNELS.SHELL_OPEN_PATH, async (_event, fullPath: string, relativePath?: string) => {
    if (relativePath !== undefined) fullPath = path.join(fullPath, relativePath)
    const message = await shell.openPath(fullPath)
    if (message) throw new Error(`Could not open path "${fullPath}": ${message}`)
  })

  handle(CHANNELS.SHELL_LIST_TERMINALS, async () => terminalService.list())

  handle(CHANNELS.SHELL_OPEN_TERMINAL, async (_event, cwd?: string, terminalId?: string) => {
    const dir = cwd ?? process.cwd()
    // An explicit id (from the picker) wins; otherwise use the saved preference.
    const chosen = terminalId ?? settingsService.getAll().preferredTerminal ?? 'auto'
    await terminalService.open(dir, chosen)
  })

  // ── OS Dialogs ─────────────────────────────────────────────────────────────
  handle(CHANNELS.DIALOG_OPEN_DIRECTORY, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const result = await dialog.showOpenDialog(win ?? BrowserWindow.getFocusedWindow()!, {
      properties: ['openDirectory', 'createDirectory'],
      title: 'Select Repository Folder',
    })
    return result.canceled ? null : result.filePaths[0]
  })

  handle(CHANNELS.DIALOG_OPEN_FILE, async (event, defaultPath?: string) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const result = await dialog.showOpenDialog(win ?? BrowserWindow.getFocusedWindow()!, {
      properties: ['openFile'],
      title: 'Select File',
      defaultPath,
    })
    return result.canceled ? null : result.filePaths[0]
  })

  // ── Git — Phase 2 ──────────────────────────────────────────────────────────
  handleRead(CHANNELS.GIT_REPO_ROOT, async (_event, repoPath: string) => {
    return gitService.repoRoot(repoPath)
  })

  handleRead(CHANNELS.GIT_IS_REPO, async (_event, repoPath: string) => {
    return gitService.isRepo(repoPath)
  })

  handleRead(CHANNELS.GIT_STATUS, async (_event, repoPath: string, panel = false) => {
    const covered = panel ? watcherService.beginPanelRead(repoPath) : undefined
    const result = await gitService.status(repoPath, 'ipc', panel === true)
    covered?.()
    return result
    // Status calls queue behind one another, so each scan arms its own deadline.
  }, true)

  handle(CHANNELS.GIT_INDEX_DIAGNOSE, (_event, repoPath: string) => indexRecoveryService.diagnose(repoPath))
  handle(CHANNELS.GIT_INDEX_REPAIR, (_event, repoPath: string, token: string) => indexRecoveryService.repair(repoPath, token))
  handle(CHANNELS.GIT_INDEX_UNDO, (_event, repoPath: string, id: string) => indexRecoveryService.undo(repoPath, id))
  // Keep process inspection/cancellation outside the gate they need to unblock.
  // Lock recovery acquires its own exclusive slot after validating confirmation.
  handle(CHANNELS.GIT_INDEX_BLOCKERS, (_event, repoPath: string) => indexRecoveryService.checkBlockers(repoPath))
  handle(CHANNELS.GIT_INDEX_STOP_TASKS, (_event, repoPath: string, tasks: Array<Pick<RecoveryGitTask, 'pid' | 'startedAt'>>, confirmed: boolean) => indexRecoveryService.stopTasks(repoPath, tasks, confirmed))
  handle(CHANNELS.GIT_INDEX_RECOVER_LOCK, (_event, repoPath: string, token: string, confirmed: boolean) => indexRecoveryService.recoverLock(repoPath, token, confirmed))

  handleRead(CHANNELS.GIT_CURRENT_BRANCH, async (_event, repoPath: string) => {
    return gitService.currentBranch(repoPath)
  })

  handle(CHANNELS.GIT_CLONE, async (event, args: { url: string; dir: string; depth?: number }) => {
    await gitService.clone(args, (step) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
      }
    })
  })

  handle(CHANNELS.GIT_STAGE, async (event, repoPath: string, paths: string[]) => {
    await lockService.assertStageAllowed(repoPath, paths)
    return gitService.stage(repoPath, paths, (step) => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    })
  })

  handle(CHANNELS.GIT_UNSTAGE, async (event, repoPath: string, paths: string[]) => {
    return gitService.unstage(repoPath, paths, (step) => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    })
  })

  handle(CHANNELS.GIT_COMMIT, async (_event, repoPath: string, message: string, noVerify?: boolean) => {
    return gitService.commit(repoPath, message, noVerify)
  })

  handle(CHANNELS.GIT_PUSH_LOCK_CHECK, (_event, repoPath: string) => gitService.pushLockCheck(repoPath))

  handle(CHANNELS.GIT_PUSH, async (event, repoPath: string, force?: boolean, lockOverride?: import('../pushTypes').PushLockOverride) => {
    if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, { id: 'push-prepare', label: 'Preparing push', status: 'running', progress: 3 })
    const { branch, filesAhead, publishedHead, unlockScanError } = await gitService.push(repoPath, (step) => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    }, force === true, lockOverride)
    const reportUnlockFailure = (detail: string) => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, { id: 'push-unlock', label: 'Push succeeded; locks retained', status: 'error', detail })
      try {
        const notice = notificationService.push(repoPath, 'locks-retained', 'Push succeeded; review retained locks', detail)
        if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_NOTIFICATION, notice)
      } catch (error) { logService.error('push.unlock-notice', String(error)) }
    }

    if (!lockOverride && (filesAhead.length > 0 || publishedHead || unlockScanError)) {
      try {
        const defaultBranch = await gitService.defaultBranch(repoPath)
        if (branch.trim() === defaultBranch && unlockScanError) {
          reportUnlockFailure(unlockScanError)
        } else if (branch.trim() === defaultBranch) {
          const { accounts, currentAccountId } = authService.listAccounts()
          const currentLogin = accounts.find(a => a.userId === currentAccountId)?.login
          if (currentLogin) {
            const locks = await lockService.listLocks(repoPath)
            const pushedFiles = new Set(filesAhead)
            const owned = locks.filter(lock => isGitHubLockOwner(lock, currentLogin))
            const retained = owned.filter(lock => !pushedFiles.has(lock.path))
            // Reconsider retained/reacquired locks even on an up-to-date push.
            // Missing paths qualify only if this push actually published their deletion.
            if (publishedHead && retained.length) {
              const publishedPaths = await gitService.trackedPathsAtCommit(repoPath, publishedHead,
                retained.map(lock => lock.path))
              for (const file of publishedPaths) pushedFiles.add(file)
            }
            const candidates = owned.filter(lock => pushedFiles.has(lock.path))
            const dirty = new Set((await gitService.statusPaths(repoPath, candidates.map(lock => lock.path)))
              .flatMap(file => file.originalPath ? [file.path, file.originalPath] : [file.path]))
            const result = await lockService.unlockFiles(
              repoPath,
              candidates
                .filter(lock => !dirty.has(lock.path))
                .map(lock => ({ filePath: lock.path, lockId: lock.id })),
              currentLogin,
              currentLogin,
              step => {
                if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
              },
            )
            if (result.failed.length) reportUnlockFailure(result.failed.map(item => item.filePath + ': ' + item.error).join('\n'))
          }
        }
      } catch (error) {
        reportUnlockFailure(String(error))
      }
    }

    if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, { id: 'push-complete', label: 'Push complete', status: 'done', progress: 100, overallProgress: 100 })

  })

  handle(CHANNELS.GIT_PULL, async (event, repoPath: string) => {
    if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, { id: 'pull-checkpoint', label: 'Preparing pull', status: 'running', progress: 3 })
    const result = await gitService.pull(repoPath, (step) => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    })
    // After pulling, locked files whose work just landed in main can be unlocked.
    prMonitorService.checkMainMerges(repoPath).catch(() => {})
    if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, { id: 'pull-complete', label: 'Pull complete', status: 'done', progress: 100, overallProgress: 100 })
    return result
  })

  handle(CHANNELS.GIT_FETCH, async (event, repoPath: string, background = false) => {
    const activity = (data: unknown) => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_FETCH_ACTIVITY, repoPath, data)
    }
    const result = await gitService.fetch(repoPath, (step) => {
      activity({ step })
      if (!background && !event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    }, task => activity({ task }), () => activity({}))
    prMonitorService.checkNow(repoPath).catch(() => {})
    prMonitorService.checkMainMerges(repoPath).catch(() => {})
    return result
  })

  handleRead(CHANNELS.GIT_LOG, async (_event, repoPath: string, args?: { limit?: number; all?: boolean; filePath?: string; refs?: string[]; since?: string; until?: string }) => {
    return gitService.log(repoPath, args)
  })

  handleRead(CHANNELS.GIT_CHANGELOG, async (_event, repoPath: string, query: { fromDate?: string; toDate?: string; fromCommit?: string; toCommit?: string; ref?: string }) => {
    await requireAdmin(repoPath)
    return gitService.changelog(repoPath, query ?? {})
  })

  handleRead(CHANNELS.GIT_BRANCH_LIST, async (_event, repoPath: string) => {
    return gitService.branchList(repoPath)
  })

  handle(CHANNELS.GIT_BRANCH_CREATE, async (event, repoPath: string, name: string, from?: string) => {
    return gitService.createBranch(repoPath, name, from, step => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    })
  })

  handle(CHANNELS.GIT_BRANCH_RENAME, async (_event, repoPath: string, oldName: string, newName: string) => {
    return gitService.renameBranch(repoPath, oldName, newName)
  })

  handle(CHANNELS.GIT_BRANCH_DELETE, async (_event, repoPath: string, name: string, force: boolean) => {
    // Force-delete only discards local commits; any collaborator may clean up
    // their own branches. The UI still confirms before the unmerged-work case.
    if (force) await requireWrite(repoPath)
    return gitService.deleteBranch(repoPath, name, force)
  })

  handle(CHANNELS.GIT_BRANCH_DELETE_REMOTE, async (_event, repoPath: string, remoteName: string, branch: string) => {
    // Branch protection and push rules are enforced by the remote, which is the
    // authority here — a local admin check only hid the button from people the
    // remote would have allowed.
    await requireWrite(repoPath)
    return gitService.deleteRemoteBranch(repoPath, remoteName, branch)
  })

  handleRead(CHANNELS.GIT_REMOTE_URL, async (_event, repoPath: string) => {
    return gitService.getRemoteUrl(repoPath)
  })

  handleRead(CHANNELS.GIT_SYNC_STATUS, async (_event, repoPath: string) => {
    return gitService.sharedSyncStatus(repoPath)
  })

  const updateFromMain = (event: IpcMainInvokeEvent, repoPath: string) =>
    gitService.updateFromMain(repoPath, (step) => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    })

  handle(CHANNELS.GIT_UPDATE_FROM_MAIN, async (event, repoPath: string) => updateFromMain(event, repoPath))

  // One click for a blocked Update from main: abort, then run the update once.
  // The abort runs outside the undo checkpoint so it never snapshots mid-merge
  // state. A second failure leaves the guard in place; there is no retry loop.
  handle(CHANNELS.GIT_MERGE_ABORT_RETRY_UPDATE, async (event, repoPath: string) => {
    await runGitOp('Abort merge', () => gitService.abortMergeForRetry(repoPath))
    return updateFromMain(event, repoPath)
  })

  handle(CHANNELS.GIT_MERGE_OVERLAP, async (_event, repoPath: string, mergeRef: string) => {
    return gitService.mergeOverlapFiles(repoPath, mergeRef)
  })

  handle(CHANNELS.GIT_UPDATE_FROM_MAIN_CONFLICTS, async (_event, repoPath: string) => {
    return gitService.updateFromMainConflicts(repoPath)
  })

  handleRead(CHANNELS.GIT_DIFF, async (_event, repoPath: string, filePath: string, staged: boolean) => {
    return gitService.diff(repoPath, filePath, staged)
  })

  handle(CHANNELS.GIT_DISCARD, async (event, repoPath: string, paths: string[], isUntracked: boolean) => {
    return gitService.discard(repoPath, paths, isUntracked, (step) => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    })
  })

  handle(CHANNELS.GIT_DISCARD_ALL, async (event, repoPath: string) => {
    return gitService.discardAll(repoPath, (step) => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    })
  })

  handle(CHANNELS.GIT_COMMIT_FILES, async (_event, repoPath: string, hash: string) => {
    return gitService.commitFiles(repoPath, hash)
  })

  handle(CHANNELS.GIT_ADD_GITIGNORE, async (_event, repoPath: string, pattern: string) => {
    return gitService.addToGitignore(repoPath, pattern)
  })

  handle(CHANNELS.GIT_STASH_LIST, async (_event, repoPath: string) => {
    return gitService.stashList(repoPath)
  })

  const stashOperation = async (event: IpcMainInvokeEvent, repo: string, action: string,
    run: (phase: (label: string) => void) => Promise<void>) => {
    const started = Date.now()
    const phases: { label: string; atMs: number }[] = []
    let current = ''
    const send = (label: string, done = false) => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, {
        id: 'stash-' + action, label, status: done ? 'done' : 'running',
        ...(done ? { overallProgress: 100 } : {}),
      })
    }
    const phase = (label: string) => {
      current = label
      phases.push({ label, atMs: Date.now() - started })
      send(label)
    }
    // An ordinary stash writes refs/stash before cleaning up the worktree.
    // Sample just that marker. Missing/packed refs still get elapsed progress.
    let closed = false
    let checkpointMs: number | undefined
    const sample = async () => {
      if (action !== 'save' || checkpointMs !== undefined) return
      const stamp = (await stat(path.join(repo, '.git', 'refs', 'stash')).catch(() => null))?.mtimeMs
      if (stamp && stamp >= started) checkpointMs = Math.round(stamp - started)
    }
    const timer = setInterval(async () => {
      await sample()
      if (closed) return
      const label = checkpointMs !== undefined ? 'Finishing stash cleanup' : current
      send(label + ' (' + Math.floor((Date.now() - started) / 1000) + 's)')
    }, 2000)
    let success = false
    try {
      await run(phase)
      success = true
      send('Stash ' + action + ' complete', true)
    } finally {
      closed = true
      clearInterval(timer)
      const elapsedMs = Date.now() - started
      await sample()
      const cleanupMs = checkpointMs === undefined ? undefined : elapsedMs - checkpointMs
      try { logService.info('git.stash', JSON.stringify({ repo, action, success, phases, checkpointMs, cleanupMs, elapsedMs })) }
      catch { /* A diagnostics failure must not change a completed stash operation. */ }
    }
  }

  handle(CHANNELS.GIT_STASH_SAVE, async (event, repoPath: string, message?: string, paths?: string[], stagedOnly?: boolean) => {
    return stashOperation(event, repoPath, 'save', phase => stagedOnly
      ? gitService.stashSelectedStaged(repoPath, paths ?? [], message, phase)
      : gitService.stashSave(repoPath, message, paths, phase))
  })

  handle(CHANNELS.GIT_STASH_POP, async (event, repoPath: string, ref: string) => {
    return stashOperation(event, repoPath, 'pop', phase => {
      phase('Restoring changes and removing the stash on success')
      return runGitOp('Stash pop', () => gitService.stashPop(repoPath, ref))
    })
  })

  handle(CHANNELS.GIT_STASH_APPLY, async (event, repoPath: string, ref: string) => {
    return stashOperation(event, repoPath, 'apply', phase => {
      phase('Applying stashed changes')
      return gitService.stashApply(repoPath, ref)
    })
  })

  handle(CHANNELS.GIT_STASH_DROP, async (_event, repoPath: string, ref: string) => {
    return gitService.stashDrop(repoPath, ref)
  })

  handle(CHANNELS.GIT_STASH_SHOW_FILES, async (_event, repoPath: string, ref: string) => {
    return gitService.stashShowFiles(repoPath, ref)
  })

  handle(CHANNELS.GIT_STASH_FILE_DIFF, async (_event, repoPath: string, ref: string, filePath: string) => {
    return gitService.stashFileDiff(repoPath, ref, filePath)
  })

  handle(CHANNELS.GIT_COMMIT_AMEND, async (_event, repoPath: string, message: string, noVerify?: boolean) => {
    return gitService.commitAmend(repoPath, message, noVerify)
  })

  handle(CHANNELS.GIT_LAST_COMMIT_MESSAGE, async (_event, repoPath: string) => {
    return gitService.lastCommitMessage(repoPath)
  })

  handle(CHANNELS.GIT_COMMIT_MESSAGE, async (_event, repoPath: string, hash: string) => {
    return gitService.commitMessage(repoPath, hash)
  })

  handle(CHANNELS.GIT_IS_HEAD_PUSHED, async (_event, repoPath: string) => {
    return gitService.isHeadPushed(repoPath)
  })

  handleRead(CHANNELS.GIT_DIFF_RAW, async (_event, repoPath: string, filePath: string, staged: boolean) => {
    return gitService.diffRaw(repoPath, filePath, staged)
  })

  handle(CHANNELS.GIT_APPLY_PATCH, async (_event, repoPath: string, patch: string, reverse?: boolean) => {
    if (!reverse) {
      const parsed = await execWithStdin(['apply', '--numstat', '-z'], repoPath, patch)
      await lockService.assertStageAllowed(repoPath, parseNumstat(parsed.stdout).map(file => file.path))
    }
    return gitService.applyPatch(repoPath, patch, { reverse })
  })

  // ── Auth — Phase 3 ────────────────────────────────────────────────────────
  handle(CHANNELS.AUTH_CANCEL_DEVICE_FLOW, async (_event, code?: string) => authService.cancelDeviceFlow(code))

  handle(CHANNELS.AUTH_START_DEVICE_FLOW, async () => {
    return authService.startDeviceFlow()
  })

  handle(CHANNELS.AUTH_POLL_DEVICE_FLOW, async (_event, deviceCode: string) => {
    return authService.pollDeviceFlow(deviceCode)
  })

  handle(CHANNELS.AUTH_LIST_ACCOUNTS, async () => {
    return authService.listAccounts()
  })

  handle(CHANNELS.AUTH_LOGOUT, async (_event, userId: string) => {
    return authService.logout(userId)
  })

  handle(CHANNELS.AUTH_SET_CURRENT_ACCOUNT, async (_event, userId: string) => {
    return authService.setCurrentAccount(userId)
  })

  // ── Permissions — Phase 20 ────────────────────────────────────────────────
  handle(CHANNELS.AUTH_FETCH_REPO_PERMISSION, async (_event, repoPath: string) => {
    return permissionService.fetchPermission(repoPath)
  })

  handle(CHANNELS.AUTH_GET_REPO_PERMISSION, async (_event, repoPath: string) => {
    return permissionService.getCachedPermission(repoPath)
  })

  handle(CHANNELS.GIT_CHECKOUT, async (event, repoPath: string, branch: string) => {
    const send = (step: import('../types').OperationStep) => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    }
    send({ id: 'branch-checkout', label: 'Switching branches', status: 'running' })
    await runGitOp('Checkout', () => gitService.checkout(repoPath, branch, send))
    send({ id: 'branch-checkout', label: 'Switched branches', status: 'done', overallProgress: 100 })
  })

  handle(CHANNELS.GIT_MERGE_PREVIEW, async (_event, repoPath: string, targetBranch: string, baseBranch?: string) => {
    return gitService.mergePreview(repoPath, targetBranch, baseBranch)
  })

  handle(CHANNELS.GIT_POTENTIAL_MERGE_CONFLICTS, async (_event, repoPath: string, mode: 'lightweight' | 'deep') => {
    return gitService.potentialMergeConflicts(repoPath, mode)
  })

  handle(CHANNELS.GIT_MERGE, async (event, repoPath: string, targetBranch: string) => {
    try {
      await runGitOp('Merge', () => gitService.merge(repoPath, targetBranch, step => {
        if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
      }))
    } catch (error) {
      // Predictions never write history. Record only verified unmerged files
      // after Git reports a conflict from an actual merge attempt.
      if (/CONFLICT\s*\(|Automatic merge failed/i.test(String(error))) {
        try {
          const state = await gitService.mergeInProgress(repoPath)
          if (state?.kind === 'merge') {
            const ourBranch = await gitService.currentBranch(repoPath)
            for (const filePath of state.unresolvedFiles) heatmapService.recordConflictEvent({
              repoPath, filePath, ourBranch, theirBranch: targetBranch, conflictType: 'unmerged',
            })
          }
        } catch (recordError) { logService.warn('heatmap.conflict', String(recordError)) }
      }
      throw error
    }
    const ourBranch = await gitService.currentBranch(repoPath)
    heatmapService.markConflictsResolved(repoPath, ourBranch, targetBranch)
  })

  // Merge-state queries take a read slot so they wait out a resolve rather than
  // racing it: `git diff` writes back its refreshed index, taking index.lock.
  handle(CHANNELS.GIT_MERGE_GET_CONFLICT_TEXT, async (_event, repoPath: string, filePath: string) => {
    return withRepoSlot(repoPath, 'read', () => gitService.getMergeConflictText(repoPath, filePath), undefined, CHANNELS.GIT_MERGE_GET_CONFLICT_TEXT)
  })

  handle(CHANNELS.GIT_MERGE_RESOLVE_TEXT, async (_event, repoPath: string, filePath: string, choice: 'ours' | 'theirs') => {
    await runGitOp('Resolve conflict', () => gitService.resolveMergeConflictText(repoPath, filePath, choice))
  })

  handle(CHANNELS.GIT_MERGE_CONTINUE, async (_event, repoPath: string, targetBranch: string) => {
    await runGitOp('Finalize merge', () => gitService.continueMerge(repoPath, targetBranch))
    const ourBranch = await gitService.currentBranch(repoPath)
    heatmapService.markConflictsResolved(repoPath, ourBranch, targetBranch)
  })

  handle(CHANNELS.GIT_MERGE_ABORT, async (_event, repoPath: string) => {
    await runGitOp('Abort merge', () => gitService.abortMerge(repoPath))
  })

  handle(CHANNELS.GIT_MERGE_IN_PROGRESS, async (_event, repoPath: string) => {
    return withRepoSlot(repoPath, 'read', async () => {
      const state = await gitService.mergeInProgress(repoPath)
      if (!state) return null
      if (state.blockingReason) return { ...state, conflicts: [] }
      const conflicts = await gitService.listInProgressConflicts(repoPath)
      return { ...state, conflicts }
    }, undefined, CHANNELS.GIT_MERGE_IN_PROGRESS)
  })

// ── Locks — Phase 5 ───────────────────────────────────────────────────────
  handle(CHANNELS.LOCK_LIST, async (_event, repoPath: string) => {
    // LockService owns the deadline inside its LFS queue. An outer deadline
    // would abandon queued work and let it start after the caller timed out.
    // Let a running write finish first, but do not hold the slot while listing:
    // a listing can take minutes, cannot be pre-empted, and would time out writes.
    await withRepoSlot(repoPath, 'read', async () => {}, undefined, CHANNELS.LOCK_LIST)
    return lockService.listLocks(repoPath)
  })

  handle(CHANNELS.LOCK_FILE, async (event, repoPath: string, filePath: string) => {
    try {
      return await lockService.lockFile(repoPath, filePath, '', '', step => {
        if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
      })
    } catch (error) {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, { id: 'lock-file', label: 'Lock failed', status: 'error', detail: String(error) })
      throw error
    }
  })

  handle(CHANNELS.LOCK_UNLOCK, async (event, repoPath: string, filePath: string, force?: boolean, lockId?: string) => {
    if (force) await requireAdmin(repoPath)
    try {
      return await lockService.unlockFile(repoPath, filePath, force, lockId, '', '', step => {
        if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
      })
    } catch (error) {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, { id: 'unlock-file', label: 'Unlock failed', status: 'error', detail: String(error) })
      throw error
    }
  })

  handle(CHANNELS.LOCK_WATCH, async (_event, repoPath: string, filePath: string) => {
    return lockService.watchFile(repoPath, filePath)
  })

  handle(CHANNELS.LOCK_START_POLLING, async (_event, repoPath: string) => {
    lockService.startPolling(repoPath)
  })

  handle(CHANNELS.LOCK_STOP_POLLING, async (_event, repoPath: string) => {
    lockService.stopPolling(repoPath)
  })

  handle(CHANNELS.LOCK_CLEAR_CACHE, async (_event, repoPath: string) => {
    return lockService.clearCacheAndRefresh(repoPath)
  })

  handle(CHANNELS.LOCK_FOLDER, async (event, repoPath: string, folderPath: string) => {
    return lockService.lockFolder(repoPath, folderPath, step => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    })
  })

  handle(CHANNELS.UNLOCK_FOLDER_MINE, async (event, repoPath: string, folderPath: string) => {
    return lockService.unlockFolderMine(repoPath, folderPath, step => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    })
  })

  handleRead(CHANNELS.LFS_SUMMARY, (_event, repoPath: string, detectionOnly?: boolean) =>
    gitService.lfsSummary(repoPath, detectionOnly))
  handleRead(CHANNELS.LFS_STATUS, async (_event, repoPath: string, force?: boolean) => {
    return gitService.lfsStatus(repoPath, force ?? false)
  })

  handle(CHANNELS.LFS_TRACK, async (_event, repoPath: string, patterns: string[]) => {
    return gitService.lfsTrack(repoPath, patterns)
  })

  handle(CHANNELS.LFS_UNTRACK, async (_event, repoPath: string, pattern: string) => {
    return gitService.lfsUntrack(repoPath, pattern)
  })

  handle(CHANNELS.LFS_AUTODETECT, async (_event, repoPath: string) => {
    return gitService.lfsAutodetect(repoPath)
  })

  handle(CHANNELS.LFS_LOCKS_CHECK, async (_event, repoPath: string) => {
    return lockService.locksMaintenance(repoPath, false)
  })

  handle(CHANNELS.LFS_LOCKS_REPAIR, async (_event, repoPath: string) => {
    // The renderer reloads locks immediately after this returns. Avoid a
    // duplicate remote `git lfs locks --json` round trip here.
    return lockService.locksMaintenance(repoPath, true)
  })

  handle(CHANNELS.LOCK_UNLOCK_BATCH, async (event, repoPath: string, targets: Array<{ filePath: string; force?: boolean; lockId?: string }>) => {
    if (targets.some(target => target.force)) await requireAdmin(repoPath)
    const result = await lockService.unlockFiles(repoPath, targets, '', '', step => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    })
    if (result.failed.length > 0 && !event.sender.isDestroyed()) {
      event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, { id: 'unlock-batch', label: 'Some unlocks failed', status: 'error', detail: `${result.failed.length} of ${targets.length} files failed to unlock` })
    }
    return result
  })

  // Writes working-tree content from the local LFS cache (and downloads what
  // is missing). Nothing leaves this clone and no history is touched, so it
  // needs no permission gate — and no read deadline either: restoring a large
  // Unreal project legitimately runs for minutes, and it streams progress.
  handle(CHANNELS.LFS_RESTORE, async (event, repoPath: string, download?: boolean) => {
    return gitService.lfsRestore(repoPath, download ?? false, (step) => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    })
  })

  handle(CHANNELS.LFS_MIGRATE, async (event, repoPath: string, patterns: string[]) => {
    await requireAdmin(repoPath)
    return gitService.lfsMigrate(repoPath, patterns, (step) => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    })
  })

  handle(CHANNELS.CLEANUP_SIZE, async (event, repoPath: string) => {
    return withGitTimeout(
      () => gitService.cleanupSize(repoPath, (step) => {
        if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
      }),
      30_000,
      'cleanupSize'
    )
  })

  handle(CHANNELS.CLEANUP_GC, async (event, repoPath: string, aggressive?: boolean) => {
    // GC only repairs/optimizes this local clone's object database. It does
    // not modify the remote repository, so GitHub admin permission is neither
    // required nor relevant. This also allows collaborators to use the stale
    // pack recovery action offered after a failed push.
    return gitService.cleanupGc(repoPath, aggressive, (step) => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    })
  })

  handle(CHANNELS.CLEANUP_PRUNE_LFS, async (_event, repoPath: string) => {
    await requireAdmin(repoPath)
    return gitService.cleanupPruneLfs(repoPath)
  })

  handle(CHANNELS.CLEANUP_SHALLOW, async (event, repoPath: string, depth: number) => {
    await requireAdmin(repoPath)
    return gitService.cleanupShallow(repoPath, depth, (step) => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    })
  })

  handle(CHANNELS.CLEANUP_UNSHALLOW, async (event, repoPath: string) => {
    await requireAdmin(repoPath)
    return gitService.cleanupUnshallow(repoPath, (step) => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    })
  })

  handle(CHANNELS.NOTIFICATION_LIST, async (_event, repoPath: string) => {
    return notificationService.list(repoPath)
  })

  handle(CHANNELS.NOTIFICATION_MARK_READ, async (_event, id: number | number[]) => {
    notificationService.markRead(id)
  })
  handle(CHANNELS.NOTIFICATION_CLEAR_ALL, async () => notificationService.clearAll())

  handle(CHANNELS.NOTIFICATION_DESKTOP_NOTIFY, async (_event, request: {
    event: 'appUpdate' | 'prResolved' | 'forceUnlock' | 'operationComplete' | 'fatalError' | 'conflictForecast' | 'lockOnDirtyFile'
    title: string
    body:  string
    urgent?: boolean
  }) => {
    desktopNotificationService.notify({
      event:  request.event,
      title:  request.title,
      body:   request.body,
      urgent: request.urgent,
    })
  })

  handle(CHANNELS.WEBHOOK_TEST, async (_event, url: string) => {
    return webhookService.test(url)
  })
  handle(CHANNELS.WEBHOOK_LOAD, async (_event, repoPath: string) => {
    return webhookService.loadConfig(repoPath)
  })

  handle(CHANNELS.WEBHOOK_SAVE, async (_event, repoPath: string, config: WebhookConfig) => {
    await requireAdmin(repoPath)
    webhookService.saveConfig(repoPath, config)
  })

  // ── Auto-fix helpers — Phase 13 ───────────────────────────────────────────
  handle(CHANNELS.GIT_REBASE_ABORT, (_event, repoPath: string) =>
    gitService.rebaseAbort(repoPath)
  )

  handle(CHANNELS.GIT_SET_UPSTREAM, (_event, repoPath: string, branch: string) =>
    gitService.setUpstream(repoPath, branch)
  )

  handle(CHANNELS.GIT_SET_CONFIG, (_event, repoPath: string, key: string, value: string) =>
    gitService.setGitConfig(repoPath, key, value)
  )

  handle(CHANNELS.GIT_GET_CONFIG, (_event, repoPath: string, key: string) =>
    gitService.getGitConfig(repoPath, key)
  )

  // Writes a global git setting that relaxes a security check, so it stays a
  // plain handler the user reaches through an explicit fix button — never part
  // of any automatic recovery path.
  handle(CHANNELS.GIT_TRUST_DIR, (_event, repoPath: string) =>
    gitService.trustRepoDirectory(repoPath)
  )

  // Read-only, but one merge per unmerged branch, so it is the slowest thing
  // behind the deadline. `maxChecks` in the service keeps it inside that.
  handleRead(CHANNELS.GIT_BRANCH_HEALTH, (_event, repoPath: string, options?: { base?: string; maxChecks?: number }) =>
    gitService.branchHealth(repoPath, options ?? {})
  )

  handle(CHANNELS.GIT_GET_GLOBAL_IDENTITY, () =>
    gitService.getGlobalGitIdentity()
  )

  handle(CHANNELS.GIT_SET_GLOBAL_IDENTITY, (_event, name: string, email: string) =>
    gitService.setGlobalGitIdentity(name, email)
  )

  handle(CHANNELS.GIT_OPEN_GLOBAL_CONFIG, async () => {
    const configPath = gitService.getGlobalGitConfigPath()
    const message = await shell.openPath(configPath)
    if (message) throw new Error(`Could not open global git config "${configPath}": ${message}`)
  })

  // ── Hooks — Phase 12 ──────────────────────────────────────────────────────
  handle(CHANNELS.HOOK_LIST, (_event, repoPath: string) =>
    hookService.listHooks(repoPath)
  )

  handle(CHANNELS.HOOK_ENABLE, (_event, repoPath: string, name: string) =>
    hookService.enableHook(repoPath, name)
  )

  handle(CHANNELS.HOOK_DISABLE, (_event, repoPath: string, name: string) =>
    hookService.disableHook(repoPath, name)
  )

  handle(CHANNELS.HOOK_BUILTINS, () =>
    hookService.builtins()
  )

  handle(CHANNELS.HOOK_INSTALL_BUILTIN, async (_event, repoPath: string, id: string) => {
    await requireAdmin(repoPath)
    return hookService.installBuiltin(repoPath, id)
  })

  handle(CHANNELS.HOOK_RUN_PRECOMMIT, (_event, repoPath: string) =>
    hookService.runPreCommit(repoPath)
  )

  handle(CHANNELS.UE_DETECT, (_event, repoPath: string) =>
    unrealService.detect(repoPath)
  )

  handle(CHANNELS.UE_OPEN_IN_EDITOR, (_event, repoPath: string, filePath: string) =>
    unrealEditorLinkService.open(repoPath, filePath)
  )

  handle(CHANNELS.UE_SETUP_STATUS, (_event, repoPath: string) =>
    unrealService.setupStatus(repoPath)
  )

  handle(CHANNELS.UE_TEMPLATES, () =>
    unrealService.templates()
  )

  handle(CHANNELS.UE_WRITE_GITATTRIBUTES, async (_event, repoPath: string) => {
    await requireAdmin(repoPath)
    return unrealService.writeGitattributes(repoPath)
  })

  handle(CHANNELS.UE_WRITE_GITIGNORE, async (_event, repoPath: string) => {
    await requireAdmin(repoPath)
    return unrealService.writeGitignore(repoPath)
  })

  handle(CHANNELS.UE_PAK_SIZE, (_event, repoPath: string, stagedPaths: string[]) =>
    unrealService.pakSizeEstimate(repoPath, stagedPaths)
  )

  handle(CHANNELS.UE_PLUGIN_STATUS, (_event, repoPath: string) =>
    unrealService.pluginStatus(repoPath)
  )

  handle(CHANNELS.UE_CONFIG_STATUS, (_event, repoPath: string) =>
    unrealService.ueConfigStatus(repoPath)
  )

  handle(CHANNELS.UE_WRITE_EDITOR_CONFIG, async (_event, repoPath: string) => {
    await requireAdmin(repoPath)
    return unrealService.writeEditorConfig(repoPath)
  })

  handle(CHANNELS.UE_WRITE_ENGINE_CONFIG, async (_event, repoPath: string) => {
    await requireAdmin(repoPath)
    return unrealService.writeEngineConfig(repoPath)
  })

  // Engine plugins live outside the repository, so none of these hold a repo slot.
  const pluginProgress = (event: IpcMainInvokeEvent) => (progress: EnginePluginProgress) => {
    if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_ENGINE_PLUGINS_PROGRESS, progress)
  }

  handle(CHANNELS.UE_PLUGINS_OVERVIEW, (_event, repoPath: string) =>
    enginePluginService.overview(repoPath)
  )

  handle(CHANNELS.UE_PLUGINS_OFFERED, (_event, repoPath: string) =>
    enginePluginService.offered(repoPath)
  )

  handle(CHANNELS.UE_PLUGINS_SAVE_FOLDER, async (_event, repoPath: string, folderUrl: string) => {
    await requireAdmin(repoPath)
    return enginePluginService.saveFolder(repoPath, folderUrl)
  })

  handle(CHANNELS.UE_PLUGINS_LIST_ZIPS, async (_event, repoPath: string) => {
    await requireAdmin(repoPath)
    return enginePluginService.listZips(repoPath)
  })

  handle(CHANNELS.UE_PLUGINS_SHOW_IN_TOOLS, async (_event, repoPath: string, show: boolean) => {
    await requireAdmin(repoPath)
    return enginePluginService.setShowInTools(repoPath, show)
  })

  handle(CHANNELS.UE_PLUGINS_PUBLISH, async (event, repoPath: string, fileId: string) => {
    await requireAdmin(repoPath)
    return enginePluginService.publish(repoPath, fileId, pluginProgress(event))
  })

  handle(CHANNELS.UE_PLUGINS_CHOOSE_ENGINE, async (event, repoPath: string) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const result = await dialog.showOpenDialog(win ?? BrowserWindow.getFocusedWindow()!, {
      properties: ['openDirectory'],
      title: 'Select the Unreal Engine folder',
    })
    return result.canceled ? null : enginePluginService.chooseEngine(repoPath, result.filePaths[0])
  })

  handle(CHANNELS.UE_PLUGINS_CHECK, (_event, repoPath: string, fileId: string) =>
    enginePluginService.check(repoPath, fileId)
  )

  handle(CHANNELS.UE_PLUGINS_INSTALL, async (event, repoPath: string, request: { fileId: string; token: string; names: string[] }) => {
    if (!enginePluginService.isOpenToTeam(repoPath)) await requireAdmin(repoPath)
    return enginePluginService.install(repoPath, request, pluginProgress(event))
  })

  handle(CHANNELS.UE_PLUGINS_CANCEL, () =>
    enginePluginService.cancel()
  )

  handle(CHANNELS.GIT_GET_IDENTITY, (_event, repoPath: string) =>
    gitService.getIdentity(repoPath)
  )

  handle(CHANNELS.GIT_LINK_IDENTITY, (_event, repoPath: string, login: string, name: string) =>
    gitService.linkIdentity(repoPath, login, name)
  )

  // ── App Settings — Phase 15 ───────────────────────────────────────────────
  handle(CHANNELS.SETTINGS_GET, () =>
    settingsService.getAll()
  )

  let settingsWrites: Promise<unknown> = Promise.resolve()
  handle(CHANNELS.SETTINGS_SAVE, (_event, patch: Partial<AppSettings>) => {
    const pending = settingsWrites.then(async () => {
      if (patch.defaultBranchName === undefined || patch.defaultBranchName === settingsService.getAll().defaultBranchName) return settingsService.save(patch)
      const branch = patch.defaultBranchName.trim()
      if (!branch || (await execSafe(['check-ref-format', '--branch', branch], app.getPath('home'))).exitCode !== 0) throw new Error('Invalid default branch name')
      const previous = await execSafe(['config', '--global', '--get', 'init.defaultBranch'], app.getPath('home'))
      if (previous.exitCode !== 0 && previous.exitCode !== 1) throw new Error(previous.stderr || 'Could not read the global Git default branch')
      await exec(['config', '--global', 'init.defaultBranch', branch], app.getPath('home'))
      try { await settingsService.save({ ...patch, defaultBranchName: branch }) }
      catch (error) {
        try {
          if (previous.exitCode === 0) await exec(['config', '--global', 'init.defaultBranch', previous.stdout.trim()], app.getPath('home'))
          else await exec(['config', '--global', '--unset', 'init.defaultBranch'], app.getPath('home'))
        } catch (rollbackError) {
          throw new Error(`Settings save failed: ${String(error)}. Restoring the global Git default branch also failed: ${String(rollbackError)}`)
        }
        throw error
      }
    })
    settingsWrites = pending.catch(() => {})
    return pending
  })

  handle(CHANNELS.TEAM_CONFIG_LOAD, (_event, repoPath: string) =>
    teamConfigService.load(repoPath)
  )

  handle(CHANNELS.TEAM_CONFIG_SAVE, async (_event, repoPath: string, config: TeamConfig) => {
    await requireAdmin(repoPath)
    return teamConfigService.save(repoPath, config)
  })

  handle(CHANNELS.TEAM_CONFIG_APPLY, async (_event, repoPath: string, config: TeamConfig) => {
    await requireAdmin(repoPath)
    return withRepoSlot(repoPath, 'write', () => teamConfigService.apply(repoPath, config), undefined, CHANNELS.TEAM_CONFIG_APPLY)
  })

  // ── Git Tools ─────────────────────────────────────────────────────────────
  handle(CHANNELS.GIT_LS_FILES, (_event, repoPath: string) =>
    gitService.lsFiles(repoPath)
  )

  handle(CHANNELS.GIT_RESTORE_FILE, (_event, repoPath: string, filePath: string, fromHash: string) =>
    gitService.restoreFile(repoPath, filePath, fromHash)
  )

  handle(CHANNELS.GIT_REVERT, (_event, repoPath: string, hashes: string | string[], noCommit: boolean) =>
    runGitOp('Revert', () => gitService.revert(repoPath, hashes, noCommit))
  )

  handle(CHANNELS.GIT_CHERRY_PICK, (_event, repoPath: string, hashes: string | string[], noCommit?: boolean) =>
    runGitOp('Cherry-pick', () => gitService.cherryPick(repoPath, hashes, noCommit))
  )

  handle(CHANNELS.GIT_PAUSED_OPERATION, async (_event, repoPath: string, includeConflictDetails = true) => {
    return withRepoSlot(repoPath, 'read', async () => {
      const state = await gitService.pausedOperation(repoPath)
      if (!state) return null
      const conflicts = includeConflictDetails ? await gitService.listPausedConflicts(repoPath, state) : []
      return { ...state, conflicts }
    }, undefined, CHANNELS.GIT_PAUSED_OPERATION)
  })

  handle(CHANNELS.GIT_PAUSED_CONTINUE, async (_event, repoPath: string) =>
    runGitOp('Continue operation', () => gitService.continuePausedOperation(repoPath)))

  handle(CHANNELS.GIT_PAUSED_ABORT, async (_event, repoPath: string) => {
    await runGitOp('Abort operation', () => gitService.abortPausedOperation(repoPath))
  })

  handle(CHANNELS.GIT_INDEX_LOCK_INFO, async (_event, repoPath: string) => {
    return gitService.getIndexLockInfo(repoPath)
  })

  handle(CHANNELS.GIT_INDEX_LOCK_REMOVE, async (_event, repoPath: string) => {
    return gitService.removeIndexLock(repoPath)
  })

  handle(CHANNELS.GIT_AHEAD_FILE_PATHS, async (_event, repoPath: string) => {
    return gitService.aheadFilePaths(repoPath)
  })

  handle(CHANNELS.GIT_RESET_TO, async (_event, repoPath: string, hash: string, mode: 'soft' | 'mixed' | 'hard', expectedHead?: string) => {
    if (mode === 'hard') await requireAdmin(repoPath)
    return runGitOp('Reset', () => gitService.resetTo(repoPath, hash, mode, expectedHead))
  })

  handleRead(CHANNELS.GIT_FILE_LOG, (_event, repoPath: string, filePath: string, limit?: number) =>
    gitService.log(repoPath, { limit: limit ?? 100, filePath })
  )

  handleRead(CHANNELS.GIT_BRANCH_ACTIVITY, (_event, repoPath: string) =>
    gitService.branchActivity(repoPath)
  )

  handleRead(CHANNELS.GIT_BRANCH_DIFF, (_event, repoPath: string, base: string, compare: string) =>
    gitService.branchDiff(repoPath, base, compare)
  )

  handleRead(CHANNELS.GIT_DEFAULT_BRANCH, (_event, repoPath: string) =>
    gitService.defaultBranch(repoPath)
  )

  handle(CHANNELS.GIT_BLAME, (_event, repoPath: string, filePath: string, rev: string) =>
    gitService.blame(repoPath, filePath, rev)
  )

  handleRead(CHANNELS.GIT_DIFF_COMMIT, (_event, repoPath: string, filePath: string, hash: string, baseHash?: string, oldPath?: string) =>
    gitService.diffCommit(repoPath, filePath, hash, baseHash, oldPath)
  )

  // ── Asset diff previews — Phase 17 ───────────────────────────────────────
  handle(CHANNELS.BLUEPRINT_COMPARE, async (event, repoPath: string, request: BlueprintRequest) => {
    if (!request || typeof request.requestId !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(request.requestId)) throw new Error('Invalid Blueprint review request.')
    const key = event.sender.id + ':' + request.requestId
    if (blueprintReads.has(key)) throw new Error('Blueprint review request is already running.')
    // Obsolete subscriptions stop scheduling further work; shared extractions
    // retain their own deadline and remain useful to other review consumers.
    for (const [old, controller] of blueprintReads) if (old.startsWith(event.sender.id + ':')) controller.abort()
    const controller = new AbortController(); blueprintReads.set(key, controller)
    const destroyed = () => controller.abort()
    event.sender.once('destroyed', destroyed)
    try { return await blueprintRevisionService.compare(repoPath, request, controller.signal) }
    finally { event.sender.removeListener('destroyed', destroyed); blueprintReads.delete(key) }
  })
  handle(CHANNELS.BLUEPRINT_CANCEL, (event, requestId: string) => { for (const kind of ['', 'level:']) blueprintReads.get(kind + event.sender.id + ':' + requestId)?.abort() })
  handle(CHANNELS.BLUEPRINT_STAMP, (_event, repoPath: string, request: Pick<BlueprintRequest, 'filePath' | 'oldPath' | 'leftRef' | 'rightRef'>) => blueprintRevisionService.stamp(repoPath, request))
  // Only the level a window is showing is worth reading; BLUEPRINT_CANCEL ends it when the viewer moves on.
  const levelRead = async <T>(sender: Electron.WebContents, requestId: string | undefined, read: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const key = 'level:' + sender.id + ':' + requestId, controller = new AbortController(), destroyed = () => controller.abort()
    blueprintReads.set(key, controller); sender.once('destroyed', destroyed)
    try { return await read(controller.signal) }
    finally { sender.removeListener('destroyed', destroyed); blueprintReads.delete(key) }
  }
  handle(CHANNELS.LEVEL_OVERVIEW, (event, repoPath: string, request: LevelRequest) => levelRead(event.sender, request.requestId, signal => blueprintRevisionService.level(repoPath, request, signal)))
  handle(CHANNELS.LEVEL_MATERIALS, (event, repoPath: string, request: LevelMaterialsRequest) => levelRead(event.sender, request.requestId, signal => blueprintRevisionService.levelMaterials(repoPath, request, signal)))
  handle(CHANNELS.LEVEL_SHAPES, (_event, repoPath: string, filePath: string, packages: string[], limits: number[]) => fastGeometryService.shapes(repoPath, filePath, packages, limits))
  handle(CHANNELS.MESH_MATERIALS, (_event, repoPath: string, filePath: string, packages: string[], size?: number) => fastGeometryService.materials(repoPath, filePath, packages, size))
  handle(CHANNELS.ANIMATION_REVIEW, (event, repoPath: string, request: AnimationRequest) => levelRead(event.sender, request.requestId, signal => blueprintRevisionService.animation(repoPath, request, signal)))
  handle(CHANNELS.ANIMATION_MESHES, (event, repoPath: string, request: AnimationMeshesRequest) => levelRead(event.sender, request.requestId, signal => fastGeometryService.animationMeshes(repoPath, request.filePath, request.skeletons, signal)))
  handle(CHANNELS.NATIVE_SCENE_READ, (_event, key: string) => nativeSceneService.read(key))

  handle(CHANNELS.ASSET_DIFF_PREVIEW, (_event, repoPath: string, filePath: string, leftRef: string, rightRef: string, editorBinaryOverride?: string) =>
    assetDiffService.diff({ repoPath, filePath, leftRef, rightRef, editorBinaryOverride })
  )

  handle(CHANNELS.ASSET_RENDER_THUMBNAIL, (_event, repoPath: string, filePath: string, ref: string) =>
    assetDiffService.renderThumbnail(repoPath, filePath, ref)
  )

    handleRead(CHANNELS.LOCALIZATION_PREVIEW, (_event, repoPath: string, filePath: string, ref: string) =>
      previewLocalization(repoPath, filePath, ref)
    )

    handle(CHANNELS.ASSET_EXTRACT_METADATA, (_event, repoPath: string, filePath: string, ref: string) =>
    assetDiffService.extractMetadata(repoPath, filePath, ref)
  )

  // ── File-system watcher ───────────────────────────────────────────────────
  handle(CHANNELS.GIT_WATCH_STATUS, async (event, repoPath: string) => {
    const sender = event.sender
    fastRefreshService.keepOnly(repoPath)
    await watcherService.watch(repoPath, kind => {
      if (sender.isDestroyed()) return
      const win = BrowserWindow.fromWebContents(sender)
      if (win && !win.isDestroyed()) {
        win.webContents.send(CHANNELS.EVT_STATUS_CHANGED, kind, repoPath)
      }
    }, () => repoSlotState(repoPath).activeWrite, read => withRepoSlot(repoPath, 'read', read, undefined, 'watcher:index'))
  })

  handle(CHANNELS.GIT_UNWATCH_STATUS, (_event, repoPath: string) => {
    watcherService.unwatch(repoPath)
  })

  // ── Presence ─────────────────────────────────────────────────────────────
  handle(CHANNELS.PRESENCE_READ, async (_event, repoPath: string) => {
    const accountId = await requirePresenceAdmin(repoPath)
    assertPresenceAccount(accountId)
    const config = firebasePresenceService.load(repoPath)
    if (config?.enabled) return firebasePresenceService.read(config)
    return { ...presenceService.read(repoPath), source: 'local' }
  })

  handle(CHANNELS.PRESENCE_CONFIG_LOAD, async (_event, repoPath: string) => {
    const accountId = await requirePresenceAdmin(repoPath)
    assertPresenceAccount(accountId)
    return firebasePresenceService.load(repoPath)
  })
  handle(CHANNELS.PRESENCE_CONFIG_SAVE, async (_event, repoPath: string, config: FirebasePresenceConfig) => {
    const accountId = await requirePresenceAdmin(repoPath)
    assertPresenceAccount(accountId)
    const normalized = validateFirebaseConfig(config)
    // Finish writes for the old connection before replacing its routing.
    presenceSession?.stop()
    try {
      await firebasePresenceService.drain()
      assertPresenceAccount(accountId)
      await requirePresenceAdmin(repoPath)
      assertPresenceAccount(accountId)
      firebasePresenceService.save(repoPath, normalized)
    } finally {
      // A failed save must not leave the previously working session stopped.
      if (authService.listAccounts().currentAccountId === accountId) presenceSession?.start(repoPath)
    }
  })
  handle(CHANNELS.PRESENCE_CONFIG_TEST, async (_event, repoPath: string, config: FirebasePresenceConfig) => {
    const accountId = await requirePresenceAdmin(repoPath)
    assertPresenceAccount(accountId)
    return firebasePresenceService.test(config)
  })

  let presenceSession: PresenceSession | null = null
  const startPresenceTracking = () => {
    if (presenceSession) return presenceSession
    const session = new PresenceSession(
      () => {
        const { accounts, currentAccountId } = authService.listAccounts()
        return accounts.find(a => a.userId === currentAccountId) ?? null
      },
      () => powerMonitor.getSystemIdleState(60),
      (repoPath, login, entry) => {
        const config = firebasePresenceService.load(repoPath)
        if (config?.enabled) {
          void firebasePresenceService.publish(repoPath, entry).catch(() => {})
        } else presenceService.update(repoPath, login, entry)
      },
    )
    const tickPresence = () => { try { session.tick() } catch { /* Retry on the next heartbeat. */ } }
    const heartbeat = setInterval(tickPresence, 60_000)
    // State changes are sampled on the next heartbeat; closing still sends
    // Offline immediately instead of waiting for the publishing interval.
    powerMonitor.on('lock-screen', () => { session.setLocked(true) })
    powerMonitor.on('unlock-screen', () => { session.setLocked(false) })
    powerMonitor.on('suspend', () => { session.setLocked(true) })
    powerMonitor.on('resume', () => { session.setLocked(false) })
    let drain: Promise<void> | null = null
    presenceQuitTask = () => {
      if (drain) return drain
      clearInterval(heartbeat)
      try { session.stop() } catch { /* Expiration handles failed final writes. */ }
      // Offline is best effort; never hold application exit on a lost network.
      return drain = Promise.race([firebasePresenceService.drain(), new Promise<void>(resolve => setTimeout(resolve, 2_000))])
    }
    presenceSession = session
    return session
  }
  handle(CHANNELS.PRESENCE_UPDATE, (_event, repoPath: string, _login: string, _entry: PresenceEntry) => {
    if (!repoPath) { presenceSession?.stop(); return }
    startPresenceTracking().start(repoPath)
  })

  // ── Lock Heatmap & Conflict Forecasting — Phase 19 ───────────────────────
  handle(CHANNELS.HEATMAP_COMPUTE, (_event, repoPath: string, timeWindowDays: number, groupBy: 'folder' | 'type') =>
    heatmapService.computeHeatmap(repoPath, timeWindowDays, groupBy)
  )

  handle(CHANNELS.HEATMAP_TIMELINE, (_event, repoPath: string, filePath: string, timeWindowDays: number) =>
    heatmapService.getTimeline(repoPath, filePath, timeWindowDays)
  )

  handle(CHANNELS.HEATMAP_TOP, (_event, repoPath: string, timeWindowDays: number, limit?: number) =>
    heatmapService.topContended(repoPath, timeWindowDays, limit)
  )

  handle(CHANNELS.FORECAST_START, (_event, repoPath: string, intervalMinutes?: number) =>
    forecastService.start(repoPath, intervalMinutes)
  )

  handle(CHANNELS.FORECAST_STOP, (_event, repoPath: string) => {
    forecastService.stop(repoPath)
  })

  handle(CHANNELS.FORECAST_STATUS, (_event, repoPath: string) =>
    forecastService.getStatus(repoPath)
  )

  handle(CHANNELS.FORECAST_PAUSE, () => {
    forecastService.pause()
  })

  handle(CHANNELS.FORECAST_RESUME, () => {
    forecastService.resume()
  })

  // ── Dependency-Aware Blame — Phase 18 ────────────────────────────────────
  handle(CHANNELS.DEP_BUILD_GRAPH, (event, repoPath: string) =>
    dependencyService.buildGraph(repoPath, (step) => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    })
  )

  handle(CHANNELS.DEP_GRAPH_STATUS, (_event, repoPath: string) =>
    dependencyService.graphStatus(repoPath)
  )

  handle(CHANNELS.DEP_BLAME_ASSET, (_event, repoPath: string, filePath: string) =>
    dependencyService.blameWithDependencies(repoPath, filePath)
  )

  handle(CHANNELS.DEP_LOOKUP_REFERENCES, (_event, repoPath: string, packageName: string) =>
    dependencyService.findReferences(repoPath, packageName)
  )

  handle(CHANNELS.DEP_REFRESH_CACHE, (_event, repoPath: string) =>
    dependencyService.refreshCache(repoPath)
  )

  // ── Bug logs ─────────────────────────────────────────────────────────────────
  handle(CHANNELS.LOG_GET_TEXT, (_event, sessionCount = 1) =>
    logService.getFormattedText(typeof sessionCount === 'number' ? sessionCount : 1)
  )
  handle(CHANNELS.LOG_CLEAR, () => logService.clear())

  handle(CHANNELS.LOG_GET_SUGGESTION, () =>
    logService.getSuggestion()
  )

  handle(CHANNELS.LOG_SAVE_DIALOG, async (event, sessionCount = 1) => {
    const win     = BrowserWindow.fromWebContents(event.sender)
    const dateStr = new Date().toISOString().slice(0, 10)
    const result  = await dialog.showSaveDialog(win ?? BrowserWindow.getFocusedWindow()!, {
      title:       'Save Bug Log',
      defaultPath: `lucid-git-log-${dateStr}.txt`,
      filters:     [{ name: 'Text Files', extensions: ['txt'] }],
    })
    if (result.canceled || !result.filePath) return null
    logService.saveToFile(result.filePath, typeof sessionCount === 'number' ? sessionCount : 1)
    logService.info('app', `Log saved to: ${result.filePath}`)
    return result.filePath
  })


  handle(CHANNELS.LOG_RENDERER_EVENT, async (_event, source: string, message: string, detail?: unknown) => {
    const suffix = detail === undefined ? '' : `\nDetail: ${JSON.stringify(sanitizeForLog(detail), null, 2)}`
    logService.error(source || 'renderer', `${message || 'Renderer error'}${suffix}`)
  })
  // ── GitHub API ─────────────────────────────────────────────────────────────
  handle(CHANNELS.GIT_PUBLISH_PR_BRANCH, async (event, repoPath: string, branch: string, remoteUrl: string) => {
    return gitService.publishPRBranch(repoPath, branch, remoteUrl, step => {
      if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.EVT_OPERATION_PROGRESS, step)
    })
  })
  handle(CHANNELS.GITHUB_COMPARE_PR, async (_event, args: PRCompareArgs) => {
    const token = await authService.getCurrentToken()
    if (!token) throw new Error('Not authenticated with GitHub')
    return gitHubService.comparePRCommits(token, args)
  })
  handle(CHANNELS.GITHUB_CREATE_PR, async (_event, args: PRCreateArgs) => {
    const token = await authService.getCurrentToken()
    if (!token) throw new Error('Not authenticated with GitHub')
    return gitHubService.createPR(token, args)
  })

  handle(CHANNELS.GITHUB_GET_PR, async (_event, args: PRActionArgs) => {
    const token = await authService.getCurrentToken()
    if (!token) throw new Error('Not authenticated with GitHub')
    return gitHubService.getPR(token, args)
  })

  handle(CHANNELS.GITHUB_UPDATE_PR, async (_event, args: PRUpdateArgs) => {
    const token = await authService.getCurrentToken()
    if (!token) throw new Error('Not authenticated with GitHub')
    return gitHubService.updatePR(token, args)
  })

  handle(CHANNELS.GITHUB_LIST_PRS, async (_event, args: PRListArgs) => {
    const token = await authService.getCurrentToken()
    if (!token) throw new Error('Not authenticated with GitHub')
    return gitHubService.listPRs(token, args)
  })

  handle(CHANNELS.GITHUB_PR_FILES, async (_event, args: PRActionArgs) => {
    const token = await authService.getCurrentToken()
    if (!token) throw new Error('Not authenticated with GitHub')
    return gitHubService.getPRFiles(token, args)
  })

  handle(CHANNELS.GITHUB_MERGE_PR, async (_event, args: PRActionArgs & { repoPath: string }) => {
    const token = await authService.getCurrentToken()
    if (!token) throw new Error('Not authenticated with GitHub')
    try {
      await gitHubService.mergePR(token, args)
      // Auto-unlock only our own locks for files that were part of this accepted PR
      if (args.repoPath) {
        try {
          const { accounts, currentAccountId } = authService.listAccounts()
          const currentLogin = accounts.find(a => a.userId === currentAccountId)?.login
          if (!currentLogin) return
          const [prFiles, currentLocks] = await Promise.all([
            gitHubService.getPRFiles(token, args),
            lockService.listLocks(args.repoPath),
          ])
          const prFileSet = new Set(prFiles)
          await Promise.allSettled(
            currentLocks
              .filter(lock => prFileSet.has(lock.path) && isGitHubLockOwner(lock, currentLogin))
              .map(lock => lockService.unlockFile(args.repoPath, lock.path, false, lock.id))
          )
        } catch {
          // Best-effort — don't fail the merge if lock cleanup errors
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      logService.error('github', `PR merge failed for #${args.prNumber}: ${msg}`)
      throw error
    }
  })

  handle(CHANNELS.GITHUB_CLOSE_PR, async (_event, args: PRActionArgs) => {
    const token = await authService.getCurrentToken()
    if (!token) throw new Error('Not authenticated with GitHub')
    return gitHubService.closePR(token, args)
  })

  handle(CHANNELS.GITHUB_LIST_REPOS, async () => {
    const token = await authService.getCurrentToken()
    if (!token) throw new Error('Not authenticated with GitHub')
    return gitHubService.listRepos(token)
  })

  // ── PR Monitor ─────────────────────────────────────────────────────────────
  handle(CHANNELS.PR_MONITOR_START, async (_event, repoPath: string) => {
    return prMonitorService.start(repoPath)
  })

  handle(CHANNELS.PR_MONITOR_STOP, (_event, repoPath: string) => {
    prMonitorService.stop(repoPath)
  })

  handle(CHANNELS.PR_MONITOR_RECORD, (
    _event,
    repoPath: string,
    prNumber: number,
    owner: string,
    repo: string,
    lockedFiles: string[],
    title: string,
  ) => {
    prMonitorService.recordPR(repoPath, prNumber, owner, repo, lockedFiles, title)
  })

  handle(CHANNELS.PR_MONITOR_CHECK, async (_event, repoPath: string) => {
    return prMonitorService.checkNow(repoPath)
  })

  handle(CHANNELS.PR_MONITOR_STATUS, async (_event, repoPath: string) => {
    return prMonitorService.getStatus(repoPath)
  })

  handle(CHANNELS.PR_MONITOR_RESOLVE, (_event, repoPath: string, prNumber: number) => {
    prMonitorService.markResolved(repoPath, prNumber)
  })

  const searches = new Map<number, AbortController>()
  handle(CHANNELS.SEARCH_REPO, async (event, repoPath: string, query: string) => {
    const sender = event.sender
    const id = sender.id
    searches.get(id)?.abort()
    const empty = { commits: [], branches: [], files: [] }
    if (query.trim().length < 2) return empty
    const controller = new AbortController()
    searches.set(id, controller)
    const abort = () => controller.abort()
    sender.once('destroyed', abort)
    try {
      return await withRepoSlot(repoPath, 'read', () => withGitTimeout(async () => {
        if (controller.signal.aborted) return empty
        const tracked = await watcherService.searchPaths(repoPath)
        if (controller.signal.aborted) return empty
        return withGitReadSignal(controller.signal, () => gitService.searchRepo(repoPath, query, tracked))
      }, READ_TIMEOUT_MS, CHANNELS.SEARCH_REPO), undefined, CHANNELS.SEARCH_REPO)
    } catch (error) {
      if (controller.signal.aborted) return empty
      throw error
    } finally {
      sender.removeListener('destroyed', abort)
      if (searches.get(id) === controller) searches.delete(id)
    }
  })
}
