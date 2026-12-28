import type { PullTrace } from './pull-trace'
import { GitProcess } from 'dugite'
import path from 'path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { performance } from 'node:perf_hooks'
import { execFile, type ChildProcess } from 'node:child_process'
import { OperationStep } from '../types'
import { logService } from '../services/LogService'
import { isReadOnlyCommand } from './git-command'
import type { RecoveryGitTask } from '../indexRecoveryTypes'

export type ProgressCallback = (step: OperationStep) => void

// ── Live git subprocess registry ─────────────────────────────────────────────
//
// A git process Lucid Git starts outlives us: on Windows a child is not in the
// parent's job object, so closing the app — or abandoning a read whose promise
// timed out — leaves `git.exe` running, and with it the `git-lfs.exe
// filter-process` git spawned to smudge content. Both then sit at 0% CPU
// forever waiting on a parent that is never coming back, which is how a
// session ends up with a dozen idle Git/Git LFS entries in Task Manager.
//
// Nothing in dugite exposes the child for `GitProcess.exec`, but its
// `processCallback` option hands it over, so every process we start is
// registered here and can be killed deliberately.

interface LiveGitProcess {
  child: ChildProcess
  args: string[]
  startedAt: number
  repoKey: string
  readOnly: boolean
  stopping?: Promise<void>
  /** Why Lucid Git asked for this process to be killed, when it did. */
  cancelReason?: string
  /** Shared with the recent-commands history so exit details land in both. */
  record: RecentGitCommand
}

/** One git process Lucid Git ran, kept briefly to explain a later failure. */
interface RecentGitCommand {
  command: string
  readOnly: boolean
  startedAt: number
  endedAt?: number
  exitCode?: number | null
  signal?: string | null
  cancelReason?: string
}

/**
 * A git command slower than this is logged when it exits. Commands that talk
 * to the network or move LFS data are legitimately slow, so they get a longer
 * allowance. Mutable only so tests do not have to sleep.
 */
export const gitLogThresholds = { slowMs: 10_000, slowNetworkMs: 60_000 }
const NETWORK_SUBCOMMANDS = new Set(['fetch', 'pull', 'push', 'clone', 'lfs', 'ls-remote'])

const RECENT_COMMANDS_PER_REPO = 40
const RECENT_COMMANDS_TTL_MS = 10 * 60_000
const recentGitCommands = new Map<string, RecentGitCommand[]>()

const liveGitProcesses = new Map<number, LiveGitProcess>()
let gitShuttingDown = false
let shutdownPromise: Promise<void> | null = null

/**
 * PIDs started inside the current `withGitTimeout` scope. AsyncLocalStorage
 * carries this across every `await` in the handler, so a timeout can kill the
 * processes that handler started without touching anyone else's.
 */
const readSignal = new AsyncLocalStorage<AbortSignal>()
export function withGitReadSignal<T>(signal: AbortSignal, run: () => Promise<T>) {
  return readSignal.run(signal, run)
}

const gitProcessScope = new AsyncLocalStorage<Set<number>[]>()

function rememberGitCommand(repoKey: string, record: RecentGitCommand): void {
  const cutoff = Date.now() - RECENT_COMMANDS_TTL_MS
  const list = (recentGitCommands.get(repoKey) ?? []).filter(entry => (entry.endedAt ?? Date.now()) >= cutoff)
  list.push(record)
  recentGitCommands.set(repoKey, list.slice(-RECENT_COMMANDS_PER_REPO))
}

/**
 * What Lucid Git itself was doing in a repository, for failure logs. Answers
 * "was one of our own commands running, or killed, around the failure?" so an
 * index-write failure can be told apart from an outside process interfering.
 * Argument values are never included, so tokens cannot reach a log.
 */
export function gitActivitySnapshot(repoPath: string, limit = 15): {
  running: Array<{ command: string; readOnly: boolean; ageMs: number }>
  recent: Array<{ command: string; readOnly: boolean; startedAgoMs: number; durationMs: number | null; exitCode?: number | null; signal?: string | null; cancelled?: string }>
} {
  const key = opsKey(repoPath)
  const now = Date.now()
  const history = (recentGitCommands.get(key) ?? []).filter(entry => (entry.endedAt ?? now) >= now - RECENT_COMMANDS_TTL_MS)
  return {
    running: history.filter(entry => entry.endedAt === undefined)
      .map(entry => ({ command: entry.command, readOnly: entry.readOnly, ageMs: now - entry.startedAt })),
    recent: history.filter(entry => entry.endedAt !== undefined).slice(-limit).map(entry => ({
      command: entry.command, readOnly: entry.readOnly, startedAgoMs: now - entry.startedAt,
      durationMs: entry.endedAt === undefined ? null : entry.endedAt - entry.startedAt,
      exitCode: entry.exitCode, signal: entry.signal, cancelled: entry.cancelReason,
    })),
  }
}

/**
 * Arguments for a log line. `-c` pairs are dropped entirely (gitAuthArgs puts
 * the GitHub token in one) and anything else that looks sensitive is redacted.
 */
function summarizeGitArgs(args: string[]): string {
  const kept: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-c') { i++; continue }
    kept.push(SENSITIVE_GIT_ARG.test(args[i]) ? '[REDACTED]' : args[i])
  }
  const text = kept.join(' ')
  return text.length > 100 ? text.slice(0, 100) + '…' : text
}

/** Pids of git processes Lucid Git started and that are still running. */
export function ownGitPids(): Set<number> {
  return new Set(liveGitProcesses.keys())
}

function reportSlowGit(repoPath: string, record: RecentGitCommand, args: string[]): void {
  if (record.endedAt === undefined) return
  const duration = record.endedAt - record.startedAt
  const subcommand = detectGitSubcommand(args)
  const limit = NETWORK_SUBCOMMANDS.has(subcommand) ? gitLogThresholds.slowNetworkMs : gitLogThresholds.slowMs
  if (!(duration >= limit)) return
  const outcome = record.cancelReason ? `cancelled (${record.cancelReason})` : record.signal ? `signal ${record.signal}` : `exit ${record.exitCode ?? '?'}`
  logService.warn('git.slow', `git ${subcommand} took ${(duration / 1000).toFixed(1)}s (${record.readOnly ? 'read' : 'write'}, ${outcome}) in ${repoPath || '(no repository)'}: ${summarizeGitArgs(args)}`)
}

/** Record a freshly spawned git process, and forget it once it exits. */
function registerGitProcess(child: ChildProcess, args: string[], repoPath = ''): void {
  const pid = child.pid
  if (pid === undefined) return

  const repoKey = repoPath ? path.resolve(repoPath).toLowerCase() : ''
  const startedAt = Date.now()
  const readOnly = isReadOnlyCommand(args)
  const record: RecentGitCommand = { command: `git ${detectGitSubcommand(args)}`, readOnly, startedAt }
  if (repoKey) rememberGitCommand(repoKey, record)
  liveGitProcesses.set(pid, { child, args, startedAt, repoKey, readOnly, record })
  // A nested asset deadline must still be cancellable by its IPC deadline.
  for (const scope of gitProcessScope.getStore() ?? []) scope.add(pid)

  child.once('exit', (code, signal) => {
    record.endedAt ??= Date.now()
    record.exitCode = code
    record.signal = signal
    try { reportSlowGit(repoPath, record, args) } catch { /* logging must never disturb a git command */ }
  })
  const signal = readOnly ? readSignal.getStore() : undefined
  const abort = () => {
    const entry = liveGitProcesses.get(pid)
    if (entry?.child === child) void stopGitProcess(pid, entry, 'superseded search').catch(() => {})
  }
  const forget = () => {
    signal?.removeEventListener('abort', abort)
    record.endedAt ??= Date.now()
    if (liveGitProcesses.get(pid)?.child === child) liveGitProcesses.delete(pid)
  }
  child.once('close', forget)
  child.once('exit', forget)
  child.once('error', forget)
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  // dugite may finish locating its executable after shutdown has started.
  // Keep that late child tracked and terminate it as part of the same drain.
  if (gitShuttingDown) void stopGitProcess(pid, liveGitProcesses.get(pid)!, 'app shutting down').catch(() => {})
}

/**
 * Kill a git process *and everything it spawned*. The child that actually
 * matters is `git-lfs filter-process`: killing only `git.exe` reparents it and
 * leaves it running, so the leak we are fixing would half-survive. Windows has
 * no process groups to signal, hence taskkill's /T.
 */
function killProcessTree(pid: number, child: ChildProcess): Promise<void> {
  if (process.platform === 'win32') {
    return new Promise((resolve, reject) => {
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 }, error => {
        if (error && child.exitCode === null && child.signalCode === null) reject(new Error(`Could not stop Git task ${pid}. Check Task Manager and try again.`, { cause: error }))
        else resolve()
      })
    })
  }
  try {
    if (!child.kill('SIGKILL') && child.exitCode === null && child.signalCode === null) return Promise.reject(new Error(`Could not stop Git task ${pid}.`))
    return Promise.resolve()
  } catch (error) { return Promise.reject(error) }
}

/** Keep a task visible until it exits; repeated cancellation shares one kill. */
function stopGitProcess(pid: number, entry: LiveGitProcess, reason = 'cancelled'): Promise<void> {
  entry.cancelReason ??= reason
  entry.record.cancelReason ??= reason
  if (entry.stopping) return entry.stopping
  const stopping = (async () => {
    await killProcessTree(pid, entry.child)
    const deadline = performance.now() + 5_000
    while (entry.child.exitCode == null && entry.child.signalCode == null) {
      if (performance.now() >= deadline) throw new Error(`Git task ${pid} has not exited. Recovery remains blocked.`)
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  })()
  entry.stopping = stopping
  // A deliberate later recovery action may retry a failed termination.
  void stopping.catch(() => { if (entry.stopping === stopping) entry.stopping = undefined })
  return stopping
}

/** Only processes this app owns; command labels never expose auth arguments. */
export function repoGitTasks(repoPath: string): RecoveryGitTask[] {
  const key = path.resolve(repoPath).toLowerCase()
  return [...liveGitProcesses.entries()]
    .filter(([, entry]) => entry.repoKey === key && entry.child.exitCode == null && entry.child.signalCode == null)
    .map(([pid, entry]) => ({ pid, startedAt: entry.startedAt, command: `git ${detectGitSubcommand(entry.args)}`,
      ageSeconds: Math.max(0, Math.floor((Date.now() - entry.startedAt) / 1000)), readOnly: entry.readOnly }))
    .sort((a, b) => a.startedAt - b.startedAt)
}

/** Cancellation bypasses the repository gate so it can stop its stuck holder.
 * Match both PID and start time; never stop tasks that arrived after review. */
export async function stopRepoGitTasks(repoPath: string, reviewed: Array<{ pid: number; startedAt: number }>): Promise<number> {
  if (!Array.isArray(reviewed) || reviewed.length > 100 || reviewed.some(task => !Number.isInteger(task?.pid)
    || task.pid <= 0 || !Number.isFinite(task.startedAt))) throw new Error('Invalid reviewed Git task list.')
  const key = path.resolve(repoPath).toLowerCase()
  const targets = [...new Map(reviewed.map(task => [task.pid, task])).values()].flatMap(task => {
    const entry = liveGitProcesses.get(task.pid)
    return entry && entry.repoKey === key && entry.startedAt === task.startedAt
      && entry.child.exitCode == null && entry.child.signalCode == null ? [{ pid: task.pid, entry }] : []
  })
  // Keep entries registered until actual exit. A failed taskkill must not make
  // a running writer disappear from recovery's safety checks.
  await Promise.all(targets.map(({ pid, entry }) => stopGitProcess(pid, entry, 'stopped from Index Recovery')))
  if (targets.length) logService.warn('git.recovery-stop', `Stopped ${targets.length} reviewed Lucid Git task(s) for ${repoPath}. Index locks were left intact.`)
  return targets.length
}

/**
 * An argument whose value must never reach a log file. Mirrors the redaction
 * `sanitizeForLog` applies to IPC arguments, and exists for the same reason:
 * `gitAuthArgs` passes the GitHub token inline as
 * `http.<origin>.extraheader=AUTHORIZATION: basic <token>`, and these logs are
 * written to disk and routinely pasted into bug reports.
 */
const SENSITIVE_GIT_ARG = /token|authorization|password|secret|credential|extraheader/i

/**
 * One line per git process currently running, oldest first.
 *
 * Fed to the event-loop monitor's stall report. A stall line on its own says
 * the main process froze but not what it was doing, and that is the only
 * question worth asking about one — a `status --untracked-files=all` sitting
 * at three minutes names the culprit immediately, where "blocked for 246.8s"
 * begins a fresh investigation every time.
 *
 * The subcommand leads because the arguments do not: `gitAuthArgs` prepends
 * four `-c` pairs to every authenticated command, so a plain join reads as a
 * run of config flags and truncates away the verb.
 */
export function describeLiveGitProcesses(): string[] {
  const now = Date.now()
  return [...liveGitProcesses.values()]
    .sort((a, b) => a.startedAt - b.startedAt)
    .map(p => {
      const age = Math.round((now - p.startedAt) / 1000)
      const detail = p.args
        .map(arg => (SENSITIVE_GIT_ARG.test(arg) ? '[REDACTED]' : arg))
        .join(' ')
      const shown = detail.length > 120 ? detail.slice(0, 120) + '…' : detail
      return `git ${detectGitSubcommand(p.args)} (${age}s) — ${shown}`
    })
}

/**
 * End read-only git processes running against `repoPath`.
 *
 * Called when a write has waited too long for the repository. These are UI
 * queries whose callers already handle failure and will ask again; a read that
 * has not finished in ten seconds is not about to, and the operation the user
 * asked for should not queue behind it indefinitely. Writes are never touched.
 */
export function preemptRepoReads(repoPath: string): number {
  const key = path.resolve(repoPath).toLowerCase()
  const doomed = [...liveGitProcesses.entries()]
    .filter(([, p]) => p.readOnly && p.repoKey === key)
    .map(([pid]) => pid)
  if (doomed.length === 0) return 0

  const killed = killGitProcesses(doomed, 'preempted so a waiting write could start')
  if (killed > 0) {
    logService.warn(
      'git.gate',
      `Requested cancellation of ${killed} read-only git process(es) holding ${repoPath} so a waiting write could start.`,
    )
  }
  return killed
}

/** Kill the given git processes. Returns how many were still alive. */
export function killGitProcesses(pids: Iterable<number>, reason = 'cancelled'): number {
  let killed = 0
  for (const pid of pids) {
    const entry = liveGitProcesses.get(pid)
    if (!entry) continue
    void stopGitProcess(pid, entry, reason).catch(error => {
      logService.warn('git.cancel', error instanceof Error ? error.message : String(error))
    })
    killed++
  }
  return killed
}

/**
 * Kill every git process Lucid Git currently has running. Called on quit: an
 * abandoned `git`/`git-lfs` pair has no one left to read its output, and
 * leaving it behind is what accumulates across app restarts. An index write
 * interrupted this way may leave `.git/index.lock`; automatic recovery uses
 * age/app-activity heuristics once app tasks have drained.
 */
export function killAllGitProcesses(): number {
  const pids = [...liveGitProcesses.keys()]
  if (pids.length === 0) return 0
  const detail = [...liveGitProcesses.values()]
    .map(p => `  git ${detectGitSubcommand(p.args)} (${Math.round((Date.now() - p.startedAt) / 1000)}s)`)
    .join('\n')
  const killed = killGitProcesses(pids, 'app shutdown')
  logService.warn('git.shutdown', `Requested termination of ${killed} git process(es):\n${detail}`)
  return killed
}

/** Stop admitting Git commands, then drain every owned child, including late
 * spawns and kills already requested by read preemption or an IPC deadline. */
export function shutdownGitProcesses(): Promise<void> {
  gitShuttingDown = true
  return shutdownPromise ??= (async () => {
    const deadline = performance.now() + 15_000
    let stopped = 0
    while (liveGitProcesses.size > 0 || [...repoGitOps.values()].some(entry => entry.inFlight > 0)) {
      const tasks = [...liveGitProcesses.entries()]
      const results = await Promise.allSettled(tasks.map(([pid, entry]) => stopGitProcess(pid, entry, 'app shutdown')))
      stopped += results.filter(result => result.status === 'fulfilled').length
      const failure = results.find(result => result.status === 'rejected')
      if (failure?.status === 'rejected') throw failure.reason
      if (liveGitProcesses.size === 0 && [...repoGitOps.values()].every(entry => entry.inFlight === 0)) break
      if (performance.now() >= deadline) throw new Error('Git work did not drain before the shutdown deadline. Check Task Manager before recovering index locks.')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    if (stopped) logService.warn('git.shutdown', `Terminated ${stopped} git process(es) and drained pending Git commands.`)
  })()
}

/** Env every git process we start shares. */
const GIT_BASE_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: 'echo',
} as const

// ── Git process bookkeeping ──────────────────────────────────────────────────
//
// Per-repository activity is useful for diagnostics and draining app work.
// Overlapping timestamps are not evidence of index-lock ownership.

/** Clock-granularity slack when matching a file mtime against a run window. */
const RUN_WINDOW_SLACK_MS = 1000
/** How long a finished run stays relevant for ownership questions. */
const RUN_WINDOW_TTL_MS = 5 * 60_000
const MAX_RUN_WINDOWS = 100

interface RepoGitOps {
  inFlight: number
  /** [start, end] of git processes we ran and that have since exited. */
  windows: { start: number; end: number }[]
}

const repoGitOps = new Map<string, RepoGitOps>()

export interface GitOpActivity {
  /** Git processes Lucid Git has running in this repo right now. */
  inFlight: number
  /** True when `at` falls inside a window where one of our git processes ran. */
  ranDuring: (at: number) => boolean
}

const opsKey = (repoPath: string): string => path.resolve(repoPath).toLowerCase()

/**
 * Snapshot of git-process activity for a repo. Take it BEFORE running any
 * further git command, or `inFlight` describes your own probe.
 *
 * `ranDuring` is diagnostic timing only. An external writer can create a lock
 * during the same window, so this never proves ownership or safe deletion.
 */
export function gitOpActivity(repoPath: string): GitOpActivity {
  const entry = repoGitOps.get(opsKey(repoPath))
  const windows = entry ? [...entry.windows] : []
  return {
    inFlight: entry?.inFlight ?? 0,
    ranDuring: (at: number) => windows.some(
      w => at >= w.start - RUN_WINDOW_SLACK_MS && at <= w.end + RUN_WINDOW_SLACK_MS,
    ),
  }
}

/**
 * Wait until this repo has no git process of ours running, or `timeoutMs`
 * passes. Resolves true if the repo went quiet.
 *
 * A `.git/index.lock` held by one of our own in-flight processes is in use,
 * not stale — and under heavy filesystem load (an antivirus scan over a UE
 * project) a background refresh can hold it for seconds. Waiting for our own
 * work to finish tells the two cases apart, where sampling `inFlight` once
 * reports a live lock of ours as an external writer's.
 */
export async function waitForGitOpsToDrain(repoPath: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while ((repoGitOps.get(opsKey(repoPath))?.inFlight ?? 0) > 0) {
    if (Date.now() >= deadline) return false
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return true
}

function entryFor(repoPath: string): RepoGitOps {
  const key = opsKey(repoPath)
  let entry = repoGitOps.get(key)
  if (!entry) {
    entry = { inFlight: 0, windows: [] }
    repoGitOps.set(key, entry)
  }
  return entry
}

const shutdownError = () => new Error('Lucid Git is shutting down. Git command was cancelled.')

/** Run `fn` with this repo counted as having a git process in flight. */
async function trackGitOp<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
  readSignal.getStore()?.throwIfAborted()
  if (gitShuttingDown) throw shutdownError()
  const entry = entryFor(repoPath)
  const start = Date.now()
  entry.inFlight++
  try {
    const result = await fn()
    // Closing the app kills running commands. Their exit code is ours, not Git's.
    if (gitShuttingDown && (result as { exitCode?: number } | undefined)?.exitCode) throw shutdownError()
    return result
  } catch (error) {
    throw gitShuttingDown ? shutdownError() : error
  } finally {
    entry.inFlight = Math.max(0, entry.inFlight - 1)
    const end = Date.now()
    entry.windows.push({ start, end })
    const cutoff = end - RUN_WINDOW_TTL_MS
    if (entry.windows.length > MAX_RUN_WINDOWS || entry.windows[0].end < cutoff) {
      entry.windows = entry.windows.filter(w => w.end >= cutoff).slice(-MAX_RUN_WINDOWS)
    }
  }
}

// ── Progress parser ───────────────────────────────────────────────────────────

interface ProgressPattern {
  regex: RegExp
  id: string
  label: string
}

function detectGitSubcommand(args: string[]): string {
  const topLevel = new Set(['clone', 'status', 'rev-parse', 'add', 'restore', 'commit', 'push', 'pull', 'fetch', 'branch', 'checkout', 'merge', 'rebase', 'log', 'diff', 'show', 'stash', 'reset', 'clean', 'remote', 'tag', 'lfs'])
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '-c') { i++; continue }
    if (a.startsWith('-')) continue
    if (topLevel.has(a)) return a
  }
  return args[0] ?? 'git'
}

const PROGRESS_PATTERNS: ProgressPattern[] = [
  { regex: /Enumerating objects:\s+(\d+)/i,              id: 'enumerate',    label: 'Enumerating objects' },
  { regex: /Counting objects:\s+(\d+)/i,                 id: 'count',        label: 'Counting objects' },
  { regex: /Compressing objects:\s+(\d+)%/i,             id: 'compress',     label: 'Compressing objects' },
  { regex: /Receiving objects:\s+(\d+)%/i,               id: 'receive',      label: 'Receiving objects' },
  { regex: /Resolving deltas:\s+(\d+)%/i,                id: 'resolve',      label: 'Resolving deltas' },
  { regex: /Writing objects:\s+(\d+)%/i,                 id: 'write',        label: 'Writing objects' },
  { regex: /remote:\s+Counting objects:\s+(\d+)/i,       id: 'remote-count', label: 'Remote: counting objects' },
  { regex: /remote:\s+Compressing objects:\s+(\d+)%/i,   id: 'remote-zip',   label: 'Remote: compressing' },
  { regex: /Uploading LFS objects:\s+(\d+)%/i,           id: 'lfs-up',       label: 'Uploading LFS objects' },
  { regex: /Downloading LFS objects:\s+(\d+)%/i,         id: 'lfs-down',     label: 'Downloading LFS objects' },
  { regex: /Filtering content:\s+(\d+)%/i,               id: 'lfs-filter',   label: 'Downloading LFS content' },
  { regex: /Packing objects:\s+(\d+)%/i,                 id: 'pack',         label: 'Packing objects' },
  { regex: /Pruning loose objects:\s+(\d+)%/i,           id: 'prune-loose',  label: 'Pruning loose objects' },
  { regex: /Updating references:\s+(\d+)%/i,             id: 'update-refs',  label: 'Updating references' },
  { regex: /migrate:.*Rewriting commits:\s+(\d+)%/i,     id: 'lfs-rewrite',  label: 'Rewriting commits' },
  { regex: /Checking out files:\s+(\d+)%/i,              id: 'checkout',     label: 'Checking out files' },
  { regex: /Updating files:\s+(\d+)%/i,                  id: 'update-files', label: 'Updating files' },
]

function parseGitProgress(line: string): OperationStep | null {
  for (const { regex, id, label } of PROGRESS_PATTERNS) {
    if (!regex.test(line)) continue

    const progressMatch = line.match(/(\d+)%/)
    const isDone = /done\./i.test(line)

    // Counts come in two shapes:
    //   "Receiving objects: 35% (420/1200), …"   → current/total
    //   "Counting objects: 1234, done."          → current only
    let current: number | undefined
    let total: number | undefined
    const pairMatch = line.match(/\((\d+)\/(\d+)\)/)
    if (pairMatch) {
      current = parseInt(pairMatch[1], 10)
      total   = parseInt(pairMatch[2], 10)
    } else if (!progressMatch) {
      const soloMatch = line.match(/:\s+(\d+)(?:,|\s|$)/)
      if (soloMatch) current = parseInt(soloMatch[1], 10)
    }

    return {
      id,
      label,
      status: isDone ? 'done' : 'running',
      progress: progressMatch ? parseInt(progressMatch[1], 10) : undefined,
      current,
      total,
      detail: line.trim().replace(/\r/g, ''),
    }
  }
  return null
}

/** Drop "Updating files: 42% (…)" records, which pushed the real reason out of long error messages. */
function withoutProgress(output: string): string {
  const kept: string[] = []
  for (const line of output.split('\n')) {
    const text = line.split('\r').filter(part => !parseGitProgress(part)).join('\r')
    if (text.trim() || !line.trim()) kept.push(text)
  }
  return kept.join('\n').trim() ? kept.join('\n') : output
}

// ── execWithProgress (uses spawn for real-time stderr) ────────────────────────

export async function execWithProgress(
  args: string[],
  repoPath: string,
  onProgress?: ProgressCallback,
  onSpawn?: (task: Pick<RecoveryGitTask, "pid" | "startedAt">) => void,
  onOutput?: () => void,
  trace?: PullTrace,
): Promise<{ stdout: string; stderr: string }> {
  return trackGitOp(repoPath, () => execWithProgressInner(args, repoPath, onProgress, onSpawn, onOutput, trace))
}

async function execWithProgressInner(
  args: string[],
  repoPath: string,
  onProgress?: ProgressCallback,
  onSpawn?: (task: Pick<RecoveryGitTask, "pid" | "startedAt">) => void,
  onOutput?: () => void,
  trace?: PullTrace,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // Git Trace2 includes argv. Keep the auth header out of those records.
    const env: Record<string, string> = {}
    const command = args.slice()
    if (trace) {
      env.GIT_TRACE2_EVENT = '2'
      env.GIT_TRACE2_EVENT_NESTING = '0'
      const index = args.findIndex(arg => /^http\..*extraheader=/i.test(arg))
      if (index > 0 && args[index - 1] === '-c') {
        const split = args[index].indexOf('=')
        env.LUCID_PULL_HEADER = args[index].slice(split + 1)
        command.splice(index - 1, 2, '--config-env=' + args[index].slice(0, split) + '=LUCID_PULL_HEADER')
      }
    }
    const proc = GitProcess.spawn(command, repoPath, {
      env: {
        ...process.env,
        ...GIT_BASE_ENV,
        ...env,
        // git-lfs checks isatty and silently drops its whole progress meter
        // (both the checkout-time "Filtering content" smudge line and
        // "Downloading LFS objects" from a plain `lfs pull`) when stdio isn't
        // a terminal — which a spawned child process never is. Without this,
        // LFS-heavy clones/pulls (e.g. Unreal projects) go silent for
        // minutes right after the last native git progress line.
        GIT_LFS_FORCE_PROGRESS: '1',
      },
    })
    registerGitProcess(proc, args, repoPath)
    if (onSpawn && proc.pid !== undefined) {
      const entry = liveGitProcesses.get(proc.pid)
      if (entry?.child === proc) {
        try { onSpawn({ pid: proc.pid, startedAt: entry.startedAt }) } catch { /* diagnostics only */ }
      }
    }

    const subcommand = detectGitSubcommand(args)
    let pullFilteringFinishedAt: number | undefined
    let stdout = ''
    let stderr = ''
    let lastProgressAt = 0
    let lastProgressId = ''
    let pendingProgress: OperationStep | null = null
    let progressTimer: ReturnType<typeof setTimeout> | undefined

    const emitProgress = (step: OperationStep, force = false) => {
      if (!onProgress) return
      const now = Date.now()
      pendingProgress = step
      // Phase changes and completion are delivered immediately. Repetitive
      // percentage updates are capped to reduce Electron IPC/render churn.
      if (force || step.id !== lastProgressId || step.status === 'done' || now - lastProgressAt >= 75) {
        clearTimeout(progressTimer)
        progressTimer = undefined
        onProgress(step)
        pendingProgress = null
        lastProgressAt = now
        lastProgressId = step.id
      } else if (!progressTimer) {
        progressTimer = setTimeout(() => {
          progressTimer = undefined
          if (pendingProgress) emitProgress(pendingProgress, true)
        }, 75 - (now - lastProgressAt))
      }
    }

    const remainder = { stdout: '', stderr: '' }
    const scanForProgress = (stream: 'stdout' | 'stderr', text: string, flush = false) => {
      if (!onProgress) return
      // Pipe chunks can end in the middle of a percentage or count. Keep
      // stdout/stderr separate and parse complete CR/LF-delimited records.
      const lines = (remainder[stream] + text).split(/[\r\n]+/)
      remainder[stream] = flush ? '' : lines.pop() ?? ''
      for (const line of lines) {
        const step = parseGitProgress(line)
        if (!step) continue
        emitProgress(step)
        if (!flush && subcommand === 'pull' && step.id === 'lfs-filter' && step.status === 'done') {
          pullFilteringFinishedAt = Date.now()
          emitProgress({ id: 'pull-finishing', label: 'Finishing pull', status: 'running' })
        }
      }
    }

    proc.stdout?.on('data', (chunk: Buffer) => {
      onOutput?.()
      const text = chunk.toString()
      stdout += text
      // git-lfs's forced progress meter (e.g. `lfs pull`) writes to stdout,
      // unlike git's own `--progress` output which goes to stderr.
      scanForProgress('stdout', text)
    })

    proc.stderr?.on('data', (chunk: Buffer) => {
      onOutput?.()
      const text = trace ? trace.stderr(chunk) : chunk.toString()
      if (!text) return
      stderr += text
      scanForProgress('stderr', text)
    })

    proc.on('error', error => {
      clearTimeout(progressTimer)
      reject(error)
    })

    proc.on('close', (code: number | null) => {
      if (trace) stderr += trace.stderr()
      scanForProgress('stdout', '', true)
      scanForProgress('stderr', '', true)
      clearTimeout(progressTimer)
      if (pendingProgress) emitProgress(pendingProgress, true)
      if (pullFilteringFinishedAt !== undefined) {
        const elapsed = Date.now() - pullFilteringFinishedAt
        if (elapsed >= 5_000) {
          logService.info('git.pull', `Git pull closed ${(elapsed / 1000).toFixed(1)}s after LFS filtering completed (exit ${code ?? 'interrupted'}) in ${repoPath}`)
        }
      }
      if (code === 0) {
        resolve({ stdout, stderr })
      } else if (code === null) {
        reject(new Error(`git ${detectGitSubcommand(args)} was interrupted before completing.`))
      } else {
        // LFS writes the blocking paths to stdout and its final error to stderr.
        const subCmd  = subcommand
        // `merge --progress` fills stderr with "Updating files" progress while the
        // CONFLICT lines go to stdout; dropping stdout hid real conflicts.
        const output = withoutProgress(/cannot update locked files/i.test(stderr) || (/^(?:merge|pull)$/.test(subCmd) && stderr && stdout)
          ? `${stderr}\n${stdout}` : stderr || stdout)
        const errText = output.slice(0, 1000)
        if (!gitShuttingDown) logService.error(`git.${subCmd}`, `git ${subCmd} failed (exit ${code}):\n${errText}`)
        reject(new Error(`git ${subCmd} failed (exit ${code}):\n${output}`))
      }
    })
  })
}

// ── exec (simple, awaitable, throws on non-zero exit) ─────────────────────────

export async function exec(
  args: string[],
  repoPath: string
): Promise<{ stdout: string; stderr: string }> {
  const result = await trackGitOp(repoPath, () => GitProcess.exec(args, repoPath, {
    env: { ...process.env, ...GIT_BASE_ENV },
    processCallback: child => registerGitProcess(child, args, repoPath),
  }))

  if (result.exitCode !== 0) {
    const combined = [result.stderr, result.stdout].filter(Boolean).join('\n')
    const errText  = combined.slice(0, 1000)
    const subCmd   = detectGitSubcommand(args)
    logService.error(`git.${subCmd}`, `git ${subCmd} failed (exit ${result.exitCode}):\n${errText}`)
    throw new Error(`git ${subCmd} failed (exit ${result.exitCode}):\n${combined}`)
  }

  return { stdout: result.stdout, stderr: result.stderr }
}

/**
 * Like `exec`, but pipes `stdin` into the git process. Used for commands
 * that read patches from standard input (e.g. `git apply --cached -`).
 */
export async function execWithStdin(
  args: string[],
  repoPath: string,
  stdin: string,
  environment: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string }> {
  const result = await trackGitOp(repoPath, () => GitProcess.exec(args, repoPath, {
    env: { ...process.env, ...GIT_BASE_ENV, ...environment },
    processCallback: child => registerGitProcess(child, args, repoPath),
    stdin,
    stdinEncoding: 'utf8',
  }))
  if (result.exitCode !== 0) {
    const combined = [result.stderr, result.stdout].filter(Boolean).join('\n')
    throw new Error(`git ${detectGitSubcommand(args)} failed (exit ${result.exitCode}):\n${combined}`)
  }
  return { stdout: result.stdout, stderr: result.stderr }
}

/** Shell-free binary output, with the same process tracking as text commands. */
export async function execBinary(args: string[], repoPath: string, stdin?: Buffer): Promise<Buffer> {
  return withGitTimeout(() => trackGitOp(repoPath, () => new Promise<Buffer>((resolve, reject) => {
    const proc = GitProcess.spawn(args, repoPath, { env: { ...process.env, ...GIT_BASE_ENV } })
    registerGitProcess(proc, args, repoPath)
    const chunks: Buffer[] = []
    let size = 0
    let stderr = ''
    let exceeded = false
    proc.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > 256 * 1024 * 1024) {
        exceeded = true
        if (proc.pid !== undefined) void killProcessTree(proc.pid, proc).catch(() => {})
      } else chunks.push(chunk)
    })
    proc.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8192) })
    proc.on('error', reject)
    proc.stdin?.on('error', () => { /* command exit reports failed input */ })
    proc.stdin?.end(stdin)
    proc.on('close', code => {
      if (exceeded) reject(new Error('Asset exceeds the 256 MB preview limit.'))
      else if (code !== 0) reject(new Error(`git ${detectGitSubcommand(args)} failed: ${stderr}`))
      else resolve(Buffer.concat(chunks))
    })
  })), 120_000, 'Asset extraction')
}

// ── withTimeout — races a promise against a deadline ─────────────────────────

/** Ordinary timer jitter. A deadline later than this was held up by the loop. */
const TIMER_OVERSHOOT_TOLERANCE_MS = 1000

const secs = (ms: number): string => (ms / 1000).toFixed(1).replace(/\.0$/, '')

/**
 * Message for an expired deadline, reporting how long the timer *actually*
 * took to fire rather than what it was set to.
 *
 * The nominal value is a misleading thing to log on its own. A `setTimeout`
 * runs only once the event loop is free, so a main process blocked by a long
 * synchronous scan defers every armed deadline until it recovers, then fires
 * them all in one burst — each still claiming the nominal figure. That is how
 * a single 7-minute stall came to look like eight independent 30s hangs,
 * `git rev-parse --abbrev-ref HEAD` among them, which cannot take 30s under
 * any circumstance. Naming the overshoot separates a genuinely slow git
 * command from one that was never given the chance to report back.
 */
function timeoutMessage(label: string, deadlineMs: number, elapsedMs: number): string {
  const overshoot = elapsedMs - deadlineMs
  if (overshoot <= TIMER_OVERSHOOT_TOLERANCE_MS) {
    return `${label} timed out after ${secs(elapsedMs)}s`
  }
  return `${label} timed out after ${secs(elapsedMs)}s — its ${secs(deadlineMs)}s deadline fired `
    + `${secs(overshoot)}s late, so the main process event loop was blocked and the git command `
    + `may have finished on time`
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  // Monotonic: a wall-clock read would fold an NTP step into the elapsed time.
  const armedAt = performance.now()
  const deadline = new Promise<T>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(timeoutMessage(label, ms, performance.now() - armedAt))),
      ms,
    )
  })
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    deadline,
  ])
}

/**
 * `withTimeout`, but the git processes the work started are killed when the
 * deadline passes instead of being abandoned.
 *
 * Racing a promise only frees the *caller* — the git process it is waiting on
 * keeps running, and a wedged one (stalled LFS transfer, disconnected share)
 * never exits, so every timed-out read used to leak a `git.exe` plus its
 * `git-lfs.exe` filter for the rest of the session. The scope is carried by
 * AsyncLocalStorage, so only processes this call started are killed; anything
 * another operation is legitimately running is left alone.
 */
export async function withGitTimeout<T>(fn: () => Promise<T>, ms: number, label: string): Promise<T> {
  const scope = new Set<number>()
  return gitProcessScope.run([...(gitProcessScope.getStore() ?? []), scope], async () => {
    try {
      return await withTimeout(Promise.resolve(fn()), ms, label)
    } catch (error) {
      // Only a timeout leaves processes behind with nobody to collect them; a
      // command that failed on its own has already exited.
      if (error instanceof Error && error.message.includes('timed out after')) {
        // Count with care when reading this line back: a process is dropped
        // from the registry by its `close` handler, which cannot run while the
        // loop is blocked. Under a stall, processes that already exited are
        // still listed here and get counted as killed.
        const killed = killGitProcesses(scope, 'deadline exceeded: ' + label)
        if (killed > 0) {
          logService.warn('git.timeout', `${error.message}; killed ${killed} orphaned git process(es)`)
        }
      }
      throw error
    }
  })
}

// ── gitAuthArgs — injects token via git http extraheader (avoids credential manager) ──

export function gitAuthArgs(token: string | null, remoteUrl?: string | null): string[] {
  // Commands such as fetch and pull may start automatic repository
  // maintenance after writing objects. Git normally detaches that work, which
  // lets the command return while a repack is still replacing pack indexes.
  // A push started immediately afterwards (especially its Git LFS pre-push
  // scan) can then try to open an index that disappeared mid-scan. Keep
  // maintenance started by Lucid Git in the foreground so the operation does
  // not report completion until the object store is stable.
  //
  // `gc.autoDetach` is retained as the fallback used by older Git versions;
  // newer versions prefer `maintenance.autoDetach`.
  const foregroundMaintenance = [
    '-c', 'maintenance.autoDetach=false',
    '-c', 'gc.autoDetach=false',
  ]

  // Always reset git's cumulative credential-helper list (an empty value
  // clears it). Without this, a missing/expired token falls through to the
  // system credential manager (GCM), which pops a GUI login dialog that
  // GIT_TERMINAL_PROMPT/GIT_ASKPASS cannot suppress — and password auth is
  // dead on GitHub anyway, so that dialog can never succeed. This -c setting
  // also reaches `git lfs` subprocesses via GIT_CONFIG_PARAMETERS.
  const noCredentialHelper = [...foregroundMaintenance, '-c', 'credential.helper=']
  if (!token) return noCredentialHelper
  const b64 = Buffer.from(`x-access-token:${token}`).toString('base64')

  // Scope auth header to the git remote host so it is not forwarded to signed
  // LFS storage URLs (for example github-cloud.s3.amazonaws.com).
  if (remoteUrl) {
    try {
      const u = new URL(remoteUrl)
      if (u.protocol !== 'https:' || u.hostname !== 'github.com' || (u.port && u.port !== '443') || u.username || u.password) return noCredentialHelper
      const origin = `${u.protocol}//${u.host}/`
      return [...noCredentialHelper, '-c', `http.${origin}.extraheader=AUTHORIZATION: basic ${b64}`]
    } catch {
      // Invalid or non-HTTP remotes never receive this token.
    }
  }

  return noCredentialHelper
}

// ── execSafe (never throws — returns exitCode instead) ────────────────────────

export async function execSafe(
  args: string[],
  repoPath: string,
  environment: Record<string, string> = {}
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const result = await trackGitOp(repoPath, () => GitProcess.exec(args, repoPath, {
    env: { ...process.env, ...GIT_BASE_ENV, ...environment },
    processCallback: child => registerGitProcess(child, args, repoPath),
  }))
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
  }
}
