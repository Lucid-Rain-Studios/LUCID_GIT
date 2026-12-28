import { StallProfiler } from '../util/stall-profiler'
import fs from 'fs'
import path from 'path'
import { readJson, writeJson, writeJsonAsync, isRecord } from '../util/json-store'
import { performance } from 'node:perf_hooks'
import { setInterval as setNodeInterval, clearInterval as clearNodeInterval } from 'node:timers'

export type LogLevel = 'INFO' | 'WARN' | 'ERROR'

interface LogEntry {
  ts: string
  level: LogLevel
  source: string
  message: string
}

interface LogSession {
  id: string
  startedAt: string
  endedAt?: string
  platform: string
  entries: LogEntry[]
  /** Older entries removed to keep the log within its size limit. */
  trimmed?: number
}

interface LogStore {
  sessions: LogSession[]
}

const MAX_SESSIONS = 5
/** Clear writes `<store>.cleared-<timestamp>.json` first; only the newest few are kept. */
const CLEARED_BACKUP_INFIX = '.cleared-'
const MAX_CLEARED_BACKUPS = 3
// The whole store is rewritten on every flush, so its size is a per-flush cost.
const MAX_SESSION_CHARS = 1_000_000
const MAX_MESSAGE_CHARS = 16_000
/** Entries kept from the start of a trimmed session: version, startup and first errors. */
const KEPT_HEAD_ENTRIES = 50
const FLUSH_MS = 2000
const PAD_TIME     = 12  // "HH:MM:SS.mmm"
const PAD_LEVEL    = 5   // "ERROR"
const PAD_SOURCE   = 20

// ── Event-loop monitor ────────────────────────────────────────────────────────
//
// A blocked main process is invisible in its own log. Nothing can write a line
// while the loop is stalled, so the gap left behind is indistinguishable from
// an idle app — and every deadline armed before the stall fires the moment it
// clears, arriving as a burst of unrelated-looking timeouts that name only the
// symptom. Sampling the drift of a fixed-period timer catches the stall
// itself: the tick that came due mid-block reports how long it waited, as soon
// as there is a loop free enough to report it.

const LAG_SAMPLE_MS = 500
/** Below this a late tick is ordinary scheduling jitter, not a stall. */
const LAG_REPORT_MS = 1000

const entrySize = (entry: LogEntry) => entry.message.length + 100

/** Drop the oldest entries after the head once a session is over its limit. */
function trimSession(session: LogSession, size: number): number {
  if (size <= MAX_SESSION_CHARS) return size
  const head = session.entries.slice(0, KEPT_HEAD_ENTRIES)
  const rest = session.entries.slice(KEPT_HEAD_ENTRIES)
  // Trim well below the limit so a busy session is not trimmed on every line.
  let dropped = 0
  while (dropped < rest.length && size > MAX_SESSION_CHARS * 0.8) size -= entrySize(rest[dropped++])
  if (dropped === 0) return size
  session.trimmed = (session.trimmed ?? 0) + dropped
  session.entries = [...head, ...rest.slice(dropped)]
  return size
}

class LogService {
  private storePath: string | null = null
  private pastSessions: LogSession[] = []
  private current: LogSession | null = null
  private currentSize = 0
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private readonly profiler = new StallProfiler(message => this.warn('perf.cpu', message))
  private lagTimer: ReturnType<typeof setNodeInterval> | null = null
  private lagDueAt = 0
  private worstLagMs = 0
  private activityProbes: { name: string; describe: () => string[] }[] = []
  private writes: Promise<void> = Promise.resolve()

  // ── Lifecycle ────────────────────────────────────────────────────────────────

  init(userDataPath: string, appVersion = 'unknown'): void {
    this.storePath = path.join(userDataPath, 'lucid-git-logs.json')
    this.load()
    this.current = {
      id:        new Date().toISOString(),
      startedAt: new Date().toISOString(),
      platform:  process.platform,
      entries:   [],
    }
    this.currentSize = 0
    this.add('INFO', 'app', `Session started — Lucid Git ${appVersion}  |  pid ${process.pid}  |  node ${process.versions.node}`)
  }

  endSession(): void {
    this.stopEventLoopMonitor()
    if (!this.current) return
    if (this.worstLagMs > 0) {
      this.add('INFO', 'perf.event-loop', `Worst main-process stall this session: ${(this.worstLagMs / 1000).toFixed(1)}s`)
    }
    this.add('INFO', 'app', 'Session ended')
    this.current.endedAt = new Date().toISOString()
    this.persist(true)
  }

  // ── Event-loop monitor ────────────────────────────────────────────────────────

  /**
   * Start sampling how late a fixed-period timer runs, and log any tick held
   * up past `LAG_REPORT_MS`. The reported figure is the length of the block
   * the tick sat through, so a line here dates the *end* of a stall — nothing
   * can be written during one.
   *
   * A value in the minutes on a laptop is worth reading twice: OS sleep also
   * stops timers firing, and looks identical from in here.
   */
  startEventLoopMonitor(): void {
    if (this.lagTimer) return
    this.profiler.start()
    let previousUsage = performance.eventLoopUtilization()
    this.lagDueAt = performance.now() + LAG_SAMPLE_MS
    this.lagTimer = setNodeInterval(() => {
      const now = performance.now()
      const usage = performance.eventLoopUtilization()
      const sample = performance.eventLoopUtilization(usage, previousUsage)
      previousUsage = usage
      const lag = now - this.lagDueAt
      this.lagDueAt = now + LAG_SAMPLE_MS
      // A late tick with an idle loop is the computer sleeping or starving the
      // app of CPU time. Nothing here was running, so there is nothing to profile.
      const idleGap = lag >= LAG_REPORT_MS && sample.active < lag / 2 && sample.idle >= lag / 2
      this.profiler.tick(lag >= LAG_REPORT_MS && !idleGap ? lag + LAG_SAMPLE_MS : 0)
      if (lag < LAG_REPORT_MS) return
      if (idleGap) {
        this.info('perf.event-loop', `Timer ran ${(lag / 1000).toFixed(1)}s late while the main process was idle `
          + `(active ${Math.round(sample.active)}ms) — the computer slept or was busy with other programs, not a Lucid Git stall.`)
        return
      }
      this.worstLagMs = Math.max(this.worstLagMs, lag)
      this.warn(
        'perf.event-loop',
        `Main process event loop blocked for ${(lag / 1000).toFixed(1)}s — timers, IPC replies and `
        + `git process exits were all held up for that long, and any deadline that came due is `
        + `about to fire late.`
        + ' Event loop active ' + Math.round(sample.active) + 'ms, idle ' + Math.round(sample.idle) + 'ms.'
        + this.describeActivity(),
      )
    }, LAG_SAMPLE_MS)
    // Never a reason to hold the process open on our account.
    this.lagTimer.unref()
  }

  /**
   * Register a source of "what was running" detail for stall reports.
   *
   * The monitor can say the loop froze; it cannot say what froze it, and that
   * is the only question a stall raises. The layers that do know — the git
   * subprocess registry, the IPC handler table — supply it through here.
   * Passing the probes in rather than importing them keeps this service free
   * of the dependency cycle that would otherwise form, since both of those
   * already log through it.
   */
  registerActivityProbe(name: string, describe: () => string[]): void {
    this.activityProbes.push({ name, describe })
  }

  /** What the probes report, as indented lines under a stall warning. */
  private describeActivity(): string {
    const sections: string[] = []
    for (const probe of this.activityProbes) {
      let lines: string[] = []
      // A probe must never be the reason a stall goes unreported.
      try { lines = probe.describe() } catch { continue }
      if (lines.length === 0) continue
      sections.push(`  ${probe.name}:`, ...lines.map(line => `    ${line}`))
    }
    return sections.length === 0
      ? '\n  Nothing was in flight — the block was synchronous work on the main thread itself.'
      : '\n' + sections.join('\n')
  }

  stopEventLoopMonitor(): void {
    if (!this.lagTimer) return
    this.profiler.stop()
    clearNodeInterval(this.lagTimer)
    this.lagTimer = null
  }

  /** Longest main-process stall observed this session, in ms (0 if none). */
  worstEventLoopLagMs(): number {
    return this.worstLagMs
  }

  // ── Logging API ───────────────────────────────────────────────────────────────

  info(source: string, message: string): void  { this.add('INFO',  source, message) }
  warn(source: string, message: string): void   { this.add('WARN',  source, message) }
  error(source: string, message: string): void  { this.add('ERROR', source, message) }

  // ── Persistence ───────────────────────────────────────────────────────────────

  private add(level: LogLevel, source: string, message: string): void {
    if (!this.current) return
    if (message.length > MAX_MESSAGE_CHARS) {
      message = `${message.slice(0, MAX_MESSAGE_CHARS)}\n… ${message.length - MAX_MESSAGE_CHARS} more characters not logged`
    }
    const entry = { ts: new Date().toISOString(), level, source, message }
    this.current.entries.push(entry)
    this.currentSize = trimSession(this.current, this.currentSize + entrySize(entry))
    this.schedulePersist()
  }

  private schedulePersist(): void {
    // Not a debounce: steady logging would postpone the write forever and lose
    // everything in a crash.
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.persist() }, FLUSH_MS)
  }

  private persist(sync = false): void {
    if (!this.storePath || !this.current) return
    const all     = [...this.pastSessions, this.current]
    const trimmed = all.slice(-MAX_SESSIONS)
    const snapshot: LogStore = { sessions: trimmed }
    try {
      if (sync) {
        writeJson(this.storePath, snapshot)
      } else {
        const file = this.storePath
        this.writes = this.writes.then(() => writeJsonAsync(file, snapshot)).catch(error => console.error('Log persistence failed:', error))
      }
    } catch { /* ignore — log write failure must never crash the app */ }
  }

  private load(): void {
    if (!this.storePath) return
    try {
      const store = readJson(this.storePath, (value): value is LogStore => isRecord(value) && Array.isArray(value.sessions) && value.sessions.every(session => isRecord(session) && Array.isArray(session.entries)), { sessions: [] })
      this.pastSessions = (store.sessions ?? []).slice(-MAX_SESSIONS)
      for (const session of this.pastSessions) trimSession(session, session.entries.reduce((sum, entry) => sum + entrySize(entry), 0))
    } catch (error) {
      console.error('Log history preserved for recovery:', error)
      this.storePath = this.storePath + '.recovery-' + Date.now() + '.json'
      this.pastSessions = []
    }
  }

  // ── Formatted output ──────────────────────────────────────────────────────────

  /**
   * Empty the log. The previous contents are first written to a sibling backup
   * file so a cleared log can still be recovered: a failure's evidence was lost
   * when a log was cleared before reproducing. If the backup cannot be written
   * nothing is cleared. Returns the backup path, or null when there was nothing
   * to keep.
   */
  async clear(): Promise<string | null> {
    if (!this.storePath || !this.current) throw new Error('Logging is not initialized')
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = null
    const past = this.pastSessions
    const entries = this.current.entries
    const trimmed = this.current.trimmed
    this.pastSessions = []
    this.current.entries = []
    this.current.trimmed = undefined
    this.currentSize = 0
    const file = this.storePath
    const snapshot: LogStore = { sessions: [{ ...this.current, entries: [] }] }
    const hasContent = past.some(session => session.entries.length > 0) || entries.length > 0
    const backupFile = hasContent
      ? path.join(path.dirname(file), `${path.basename(file, '.json')}${CLEARED_BACKUP_INFIX}${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
      : null
    const backup: LogStore = { sessions: [...past, { ...this.current, entries, trimmed }] }
    const write = this.writes.then(async () => {
      if (backupFile) {
        await writeJsonAsync(backupFile, backup)
        await this.pruneClearedBackups(path.dirname(file), path.basename(file, '.json'))
      }
      await writeJsonAsync(file, snapshot)
    })
    this.writes = write.catch(() => {})
    try {
      await write
      return backupFile
    } catch (error) {
      this.pastSessions = past
      this.current.entries = [...entries, ...this.current.entries]
      this.current.trimmed = trimmed
      this.currentSize = this.current.entries.reduce((sum, entry) => sum + entrySize(entry), 0)
      this.schedulePersist()
      throw new Error(`Logs were not cleared because the backup could not be saved: ${String(error)}`)
    }
  }

  /** Keep only the newest few cleared-log backups. Pruning problems never block a clear. */
  private async pruneClearedBackups(dir: string, stem: string): Promise<void> {
    try {
      const names = (await fs.promises.readdir(dir))
        .filter(name => name.startsWith(stem + CLEARED_BACKUP_INFIX) && name.endsWith('.json'))
        .sort()
      for (const name of names.slice(0, Math.max(0, names.length - MAX_CLEARED_BACKUPS))) {
        await fs.promises.unlink(path.join(dir, name)).catch(() => {})
      }
    } catch { /* best effort */ }
  }

  getFormattedText(sessionCount?: number): string {
    const all: LogSession[] = [...this.pastSessions]
    if (this.current) all.push(this.current)
    if (all.length === 0) return '(no sessions recorded)'
    const count = sessionCount === undefined ? all.length
      : Number.isFinite(sessionCount) ? Math.max(1, Math.min(MAX_SESSIONS, Math.floor(sessionCount))) : 1
    return all.slice(-count).map(s => this.formatSession(s)).join('\n\n')
  }

  private formatSession(s: LogSession): string {
    const divider  = '═'.repeat(64)
    const dateStr  = new Date(s.startedAt).toUTCString()
    const endStr   = s.endedAt
      ? `  →  ended ${new Date(s.endedAt).toUTCString()}`
      : '  (current session)'

    const header = [
      divider,
      ` SESSION  ${dateStr}${endStr}`,
      ` Platform: ${s.platform}`,
      ...(s.trimmed ? [` ${s.trimmed.toLocaleString('en-US')} older entries were removed to limit the log size`] : []),
      divider,
    ].join('\n')

    if (s.entries.length === 0) return header + '\n  (no entries)'

    const indent = ' '.repeat(2 + PAD_TIME + 1 + PAD_LEVEL + 1 + PAD_SOURCE + 1)

    const lines = s.entries.map(e => {
      const d    = new Date(e.ts)
      const time = [
        String(d.getUTCHours()).padStart(2, '0'),
        String(d.getUTCMinutes()).padStart(2, '0'),
        String(d.getUTCSeconds()).padStart(2, '0'),
      ].join(':') + '.' + String(d.getUTCMilliseconds()).padStart(3, '0')

      const level  = e.level.padEnd(PAD_LEVEL)
      const source = e.source.slice(0, PAD_SOURCE).padEnd(PAD_SOURCE)
      const msgLines = e.message.replace(/\r\n/g, '\n').split('\n')
      const first    = `  ${time} ${level} ${source} ${msgLines[0]}`
      const rest     = msgLines.slice(1).filter(Boolean).map(l => `${indent}${l}`)
      return [first, ...rest].join('\n')
    })

    return header + '\n' + lines.join('\n')
  }

  // ── Suggestion engine ─────────────────────────────────────────────────────────

  getSuggestion(): string | null {
    const session = this.current ?? this.pastSessions[this.pastSessions.length - 1]
    if (!session) return null

    const errors = session.entries.filter(e => e.level === 'ERROR')
    if (errors.length === 0) return null

    const combined = errors.map(e => e.message).join('\n')

    if (/authentication failed|EAUTH|Invalid credentials|bad credentials|401|403 Forbidden/i.test(combined))
      return 'Authentication failures detected. Sign out and back in from the account menu. If this repo is in a GitHub organization, authorize the app for SSO at: github.com → Settings → Applications → find Lucid Git → Grant.'

    if (/permission denied.*publickey|publickey.*permission denied|Could not read from remote repository/i.test(combined))
      return 'SSH key authentication is failing. Add your SSH public key to GitHub, or switch the remote to HTTPS:\n  git remote set-url origin https://github.com/org/repo.git'

    if (/no space left|ENOSPC|disk quota exceeded/i.test(combined))
      return 'Disk is full. Run Git GC from Admin → Cleanup to reclaim space from old pack files and LFS cache.'

    if (/lfs.*storage.*exceeded|lfs.*quota|bandwidth.*exceeded|storage quota/i.test(combined))
      return 'GitHub LFS quota exceeded. Ask the repository owner to review Git LFS storage and bandwidth in GitHub billing settings. Local pruning does not restore the remote quota.'

    if (/rejected.*non-fast-forward|fetch first|tip of your current branch is behind/i.test(combined))
      return 'Push rejected — the remote has newer commits. Pull (with rebase) before pushing again.'

    if (/CONFLICT|Automatic merge failed/i.test(combined))
      return 'Merge conflicts are present. Open the Branches panel and use the conflict resolver to resolve them manually.'

    if (/pack.*corrupt|object.*corrupt|index-pack failed/i.test(combined))
      return 'Git pack-file corruption detected. Run Git GC from Admin → Cleanup. If it persists, re-clone the repository.'

    if (/PERMISSION_DENIED.*Admin|Admin access required/i.test(combined))
      return 'Some operations require Admin role in Lucid Git. Ask your repository admin to grant you elevated permissions.'

    if (/(?<!\bgit:[\w-]+ )timed? ?out(?! waiting for repository)|Could not resolve host|SSL_connect/i.test(combined))
      return 'Network errors detected. Check your internet connection and ensure a firewall or proxy is not blocking GitHub traffic.'

    if (/GH001|exceeds.*file size limit|file is.*larger than/i.test(combined))
      return 'A file exceeds GitHub\'s size limit. Track large files with Git LFS via Admin → LFS.'

    return `${errors.length} error(s) logged this session. Check the [ERROR] lines above for details. Copy this log and paste it into Claude to identify the root cause.`
  }

  // ── File save ─────────────────────────────────────────────────────────────────

  saveToFile(filePath: string, sessionCount?: number): void {
    fs.writeFileSync(filePath, this.getFormattedText(sessionCount), 'utf8')
  }
}

export const logService = new LogService()
