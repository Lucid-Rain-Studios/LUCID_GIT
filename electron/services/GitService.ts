import { BINARY_EXTENSIONS } from '../util/binary-formats'
import type { PushLockCheck, PushLockOverride } from '../pushTypes'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { performance } from 'node:perf_hooks'
import { exec, execSafe, execWithProgress, execWithStdin, gitAuthArgs, withGitTimeout, gitOpActivity, waitForGitOpsToDrain, ProgressCallback } from '../util/dugite-exec'
import { nulPaths, parseNameStatus, parseNumstat } from '../util/git-paths'
import { pendingRefreshBarrier, withRepoSlot } from '../util/repo-gate'
import { restoreIndexSizes } from '../util/index-sizes'
import { beginStatusScan } from '../util/status-telemetry'
import { assertSafeMergeCommit, clearMergeGuardAfterAbort, guardedMergeCommit, guardedMergeOperation, isMergeWriteFailure, logLeftoverBlockedMerge, mergeBlockedOperation, mergeBlockingReason } from '../util/merge-safety'
import { authService } from './AuthService'
import { lockService } from './LockService'
import { prepareUnlockPermissions } from '../util/unlock-permissions'
import { runPull } from '../util/pull'
import { canScopeCheckout, reconcile as reconcilePermissions, switchWithPermissions } from '../util/checkout-permissions'
import { logService } from './LogService'
import { fastRefreshService } from './FastRefreshService'
import { logFailureContext } from '../util/diagnostics'
import { parseGitLog, GIT_LOG_FORMAT } from '../util/git-log-parse'
import { FileStatus, BranchInfo, CommitEntry, ChangelogEntry, ChangelogQuery, DiffContent, StashEntry, ContributorInfo, ConflictPreviewFile, PausedOperation, SyncStatus, LFSStatus, LfsLockCacheFile, LfsLocksMaintenanceResult, SizeBreakdown, CleanupResult, BranchActivity, BranchDiffSummary, BranchDiffFile, PotentialMergeConflictReport, RepoSearchResult, BranchHealth, BranchHealthReport } from '../types'

// Brief fallback delay for a genuinely concurrent repack. Persistent missing
// indexes are repaired directly before this delay is considered.
const STALE_PACK_RETRY_DELAY_MS = 2000
const STALE_INDEX_LOCK_S = 5
/** Below this, `git reset` with pathspecs is quick and also accepts directories. */
const EXACT_UNSTAGE_MIN_PATHS = 100
/** One full `git status` on a very large repository with a cold index can take minutes. */
const STATUS_TIMEOUT_MS = 300_000
/** Above this, one whole status is quicker than a status for every hundred paths. */
const WHOLE_STATUS_MIN_PATHS = 2000

// Every Git LFS pointer opens with this line, and the spec caps the whole file
// at 1 KB. Together they identify a pointer left on disk by a failed smudge
// without mistaking an edited asset for one.
const LFS_POINTER_MAGIC = 'version https://git-lfs.github.com/spec/v1'
const LFS_POINTER_MAX_BYTES = 1024

/**
 * Throw if `deadline` (epoch ms) has passed. Used to abandon a scan on our own
 * terms rather than leaving it running past the point anyone is still waiting.
 */
function assertWithinBudget(deadline: number, what: string): void {
  if (Date.now() <= deadline) return
  throw new Error(
    `${what} took too long and was abandoned. This repository is large enough that a full LFS `
    + `scan does not finish in the time the UI can wait for it.`
  )
}

// ── Diff helpers ──────────────────────────────────────────────────────────────

const BINARY_EXTS = new Set([...BINARY_EXTENSIONS].map(ext => '.' + ext))

function langFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  const map: Record<string, string> = {
    '.ts': 'typescript', '.tsx': 'typescript',
    '.js': 'javascript', '.jsx': 'javascript',
    '.json': 'json', '.md': 'markdown',
    '.css': 'css', '.html': 'html', '.htm': 'html',
    '.py': 'python', '.rs': 'rust', '.go': 'go',
    '.cpp': 'cpp', '.cc': 'cpp', '.cxx': 'cpp',
    '.c': 'c', '.h': 'cpp', '.hpp': 'cpp',
    '.cs': 'csharp', '.java': 'java', '.kt': 'kotlin',
    '.yaml': 'yaml', '.yml': 'yaml',
    '.xml': 'xml', '.sh': 'shell', '.bash': 'shell',
    '.ini': 'ini', '.toml': 'toml', '.cfg': 'ini',
    '.sql': 'sql', '.lua': 'lua', '.glsl': 'glsl',
    '.hlsl': 'hlsl', '.usf': 'hlsl', '.ush': 'hlsl',
  }
  return map[ext] ?? 'plaintext'
}

// ── Status parser ─────────────────────────────────────────────────────────────

function parseStatus(raw: string): FileStatus[] {
  if (!raw) return []

  const result: FileStatus[] = []
  // git status --porcelain=v1 -z: null-terminated records
  // Format: "XY path\0" or "XY new-path\0orig-path\0" for renames
  const entries = raw.split('\0')
  let i = 0

  while (i < entries.length) {
    const entry = entries[i]
    if (!entry || entry.length < 3) { i++; continue }

    const indexStatus  = entry[0]  // X: staged status
    const workingStatus = entry[1] // Y: working-tree status
    const path = entry.slice(3)

    if (!path) { i++; continue }

    result.push({
      path,
      ...(indexStatus === 'R' || indexStatus === 'C' ? { originalPath: entries[i + 1] } : {}),
      indexStatus,
      workingStatus,
      staged: indexStatus !== ' ' && indexStatus !== '?' && indexStatus !== '!',
    })

    // Renamed / copied files consume an extra entry (the original path)
    i += (indexStatus === 'R' || indexStatus === 'C') ? 2 : 1
  }

  return result
}

// Windows' CreateProcess caps the full command line at ~32 767 chars. Long UE
// asset paths plus a large changeset overflow that limit and surface as
// `spawn ENAMETOOLONG`. Run `fn` over `paths` split into safely-sized chunks.
const COMMAND_LINE_PATH_BUDGET = 7000
async function runInPathChunks(
  paths: string[],
  fn: (chunk: string[]) => Promise<unknown>,
  onChunkDone?: (processed: number, total: number) => void,
): Promise<void> {
  let chunk: string[] = []
  let chunkLen = 0
  let processed = 0
  for (const p of paths) {
    if (chunkLen + p.length + 1 > COMMAND_LINE_PATH_BUDGET && chunk.length > 0) {
      await fn(chunk)
      processed += chunk.length
      onChunkDone?.(processed, paths.length)
      chunk = []
      chunkLen = 0
    }
    chunk.push(p)
    chunkLen += p.length + 1
  }
  if (chunk.length > 0) {
    await fn(chunk)
    processed += chunk.length
    onChunkDone?.(processed, paths.length)
  }
}

/** Bounds the pathspec matching Git does for each batch against the whole index. */
const RESTORE_BATCH_PATHS = 1000

/**
 * `git restore` over any number of paths. Each command rereads the index, starts
 * Git LFS again and runs the post-checkout hook, about a second in a large
 * repository, so selections too long for one command line are passed on stdin
 * in much larger batches than runInPathChunks can use.
 */
async function restoreInBatches(
  paths: string[],
  run: (pathArgs: string[], stdin?: string) => Promise<unknown>,
  onBatchDone?: (processed: number) => void,
): Promise<void> {
  if (paths.reduce((length, p) => length + p.length + 1, 0) <= COMMAND_LINE_PATH_BUDGET) {
    if (paths.length > 0) await run(['--', ...paths])
    onBatchDone?.(paths.length)
    return
  }
  for (let start = 0; start < paths.length; start += RESTORE_BATCH_PATHS) {
    const batch = paths.slice(start, start + RESTORE_BATCH_PATHS)
    await run(['--pathspec-from-file=-', '--pathspec-file-nul'], batch.join('\0') + '\0')
    onBatchDone?.(start + batch.length)
  }
}

/**
 * Sum the `size` field of every Git LFS pointer in `raw`, which may be a
 * single pointer or a run of `git cat-file --batch` records.
 *
 * A pointer's keys are written in alphabetical order after the version line,
 * so `size` always follows `oid`. Anchoring on that pairing means a stray
 * "size N" line inside a blob that is not a pointer cannot inflate the total.
 */
function sumPointerSizes(raw: string): number {
  let total = 0
  let afterOid = false
  for (const line of raw.split('\n')) {
    if (line.startsWith('oid sha256:')) { afterOid = true; continue }
    if (!afterOid) continue
    const m = /^size (\d+)\r?$/.exec(line)
    if (m) { total += Number(m[1]); afterOid = false }
  }
  return total
}

// `git status` refreshes the on-disk index as a side effect, and that
// writeback takes `.git/index.lock` — briefly, but long enough to collide with
// a real write when the filesystem is slow (an antivirus scan over a UE
// project will do it). The watcher fires a status refresh on every working-tree
// change, so during a checkout or a conflict resolution that background poll
// is exactly what steals the lock from the write the user asked for. This read
// never needs the refreshed index written back.
//
// Only `status` honours the flag: `git diff` writes its refreshed index
// regardless (re-verified against the bundled Git 2.43.4), so adding it there would
// buy nothing. Mandatory locks — add, commit, checkout — are not optional
// locks and are unaffected either way.

interface MergeTreeReport {
  /** Paths git could not merge on its own. */
  conflicts: string[]
  /** Labels git attached to each path, e.g. "CONFLICT (binary)". */
  kindsByPath: Map<string, string[]>
}

/**
 * Parse `git merge-tree --write-tree -z --name-only`.
 *
 * NUL-separated, in three parts: the merged tree's OID, the conflicted paths,
 * an empty field, then one record per informational message shaped
 * `<path-count> <path>… <label> <message>`. A path can appear in several
 * records — a conflicted .umap collects "CONFLICT (binary)", "Auto-merging"
 * and "CONFLICT (contents)" — so labels accumulate per path.
 *
 * Returns null when the first field is not an object id: git exits 1 both for
 * "this merge conflicts" and for "that ref does not exist", and only the
 * presence of a tree tells the two apart.
 */
function parseMergeTree(stdout: string): MergeTreeReport | null {
  const fields = stdout.split('\0')
  if (!/^[0-9a-f]{40,64}$/.test(fields[0]?.trim() ?? '')) return null

  const conflicts: string[] = []
  let i = 1
  for (; i < fields.length; i++) {
    if (fields[i] === '') { i++; break }   // separator: messages follow
    conflicts.push(fields[i])
  }

  const kindsByPath = new Map<string, string[]>()
  while (i < fields.length) {
    const count = Number.parseInt(fields[i], 10)
    if (!Number.isFinite(count) || count < 0) break
    i++
    const paths = fields.slice(i, i + count)
    i += count
    const label = fields[i]; i++   // e.g. "CONFLICT (binary)", "Auto-merging"
    i++                            // the human-readable message itself
    if (!label) continue
    for (const p of paths) {
      const seen = kindsByPath.get(p)
      if (seen) seen.push(label)
      else kindsByPath.set(p, [label])
    }
  }

  return { conflicts, kindsByPath }
}

/**
 * Reduce git's conflict labels for one path to the three kinds the merge UI
 * draws. A path often carries several; the most specific wins, since "this
 * file was deleted on one side" is more useful to show than "contents differ".
 */
/** Commits come from the interface or are typed by hand; never let one become an option. */
function commitArgs(hashes: string | string[]): string[] {
  const list = [hashes].flat()
  if (!list.length || list.some(hash => !hash || hash.startsWith('-'))) throw new Error('Choose a valid commit.')
  return list
}

function conflictKindFrom(labels: string[] | undefined, filePath: string): ConflictPreviewFile['conflictType'] {
  const all = (labels ?? []).join(' ').toLowerCase()
  if (all.includes('delete')) return 'delete-modify'      // modify/delete, rename/delete

  // Git reports "contents" for a binary file whenever .gitattributes has not
  // told it the file is binary, and it will happily produce a text merge of a
  // .uasset. The extension is the authority for how the user can resolve it:
  // no one hand-edits conflict markers in a UE asset, whatever git attempted.
  if (all.includes('binary')) return 'binary'
  return BINARY_EXTS.has(path.extname(filePath).toLowerCase()) ? 'binary' : 'content'
}

interface LfsTotals {
  objects: number
  totalBytes: number
  /** Exact set of LFS-tracked paths; null when only the slow scan was available. */
  lfsPaths: Set<string> | null
}

// ── GitService ────────────────────────────────────────────────────────────────

class GitService {
  private _remoteQueue = new Map<string, Promise<void>>()
  private _fetchInFlight = new Map<string, Promise<void>>()

  /**
   * Local paths that should be committed or stashed before merging `mergeRef`.
   * A divergent merge also requires a clean index, even for staged files that
   * the incoming side does not touch. Unrelated unstaged edits can remain.
   */
  async mergeOverlapFiles(repoPath: string, mergeRef: string): Promise<string[]> {
    const [localFiles, incoming] = await Promise.all([
      this.status(repoPath, 'merge-overlap'),
      execSafe(['diff', '--name-only', '-z', 'HEAD', mergeRef], repoPath),
    ])
    if (incoming.exitCode !== 0) throw new Error(incoming.stderr || 'Unable to check incoming merge changes')
    if (localFiles.length === 0) return []
    const staged = localFiles.filter(file => file.staged)
    let divergent = false
    if (staged.length) {
      const [forward, integrated] = await Promise.all([
        execSafe(['merge-base', '--is-ancestor', 'HEAD', mergeRef], repoPath),
        execSafe(['merge-base', '--is-ancestor', mergeRef, 'HEAD'], repoPath),
      ])
      for (const result of [forward, integrated]) {
        if (result.exitCode !== 0 && result.exitCode !== 1) throw new Error(result.stderr || 'Unable to check merge ancestry')
      }
      divergent = forward.exitCode === 1 && integrated.exitCode === 1
    }
    const incomingSet = new Set(incoming.stdout.split('\0').filter(Boolean))
    return localFiles.filter(file => (divergent && file.staged) || incomingSet.has(file.path)
      || (file.originalPath && incomingSet.has(file.originalPath))).map(file => file.path)
  }

  /**
   * Preflight for `updateFromMain`: report uncommitted local files whose edits
   * overlap the incoming changes from the remote default branch. Callers MUST
   * fetch first so origin refs are current, and MUST NOT start the merge while
   * this returns a non-empty list — stash or commit the overlap instead.
   */
  async updateFromMainConflicts(repoPath: string): Promise<string[]> {
    const defaultBranch = await this.remoteDefaultBranch(repoPath)
    const check = await execSafe(['rev-parse', '--verify', defaultBranch.ref], repoPath)
    if (check.exitCode !== 0) return []
    return this.mergeOverlapFiles(repoPath, defaultBranch.ref)
  }

  private async remoteDefaultBranch(repoPath: string): Promise<{ name: string; ref: string }> {
    const key = path.resolve(repoPath).toLowerCase()
    const cached = this._defaultBranchCache.get(key)
    if (cached && Date.now() - cached.ts < GitService.DEFAULT_BRANCH_TTL) return cached.value

    const pending = this._defaultBranchInFlight.get(key)
    if (pending) return pending

    const request = this.resolveDefaultBranch(repoPath)
      .then(({ value, resolved }) => {
        // The main/master guess is what we return when nothing resolved.
        // Caching it would keep answering from a failure for the whole TTL.
        if (resolved) this._defaultBranchCache.set(key, { ts: Date.now(), value })
        return value
      })
      .finally(() => { this._defaultBranchInFlight.delete(key) })

    this._defaultBranchInFlight.set(key, request)
    return request
  }

  /** Cheapest-first resolution. `resolved` is false for the closing guess. */
  private async resolveDefaultBranch(
    repoPath: string,
  ): Promise<{ value: { name: string; ref: string }; resolved: boolean }> {
    const symbolic = await execSafe(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], repoPath)
    if (symbolic.exitCode === 0) {
      const ref = symbolic.stdout.trim()
      const name = ref.replace(/^origin\//, '')
      if (name) return { value: { name, ref }, resolved: true }
    }

    const remoteHead = await this.probeRemoteHead(repoPath)
    if (remoteHead) return { value: remoteHead, resolved: true }

    for (const name of ['main', 'master']) {
      const remote = await execSafe(['rev-parse', '--verify', `refs/remotes/origin/${name}`], repoPath)
      if (remote.exitCode === 0) return { value: { name, ref: `origin/${name}` }, resolved: true }
      const local = await execSafe(['rev-parse', '--verify', `refs/heads/${name}`], repoPath)
      if (local.exitCode === 0) return { value: { name, ref: name }, resolved: true }
    }

    return { value: { name: 'main', ref: 'origin/main' }, resolved: false }
  }

  /**
   * Ask the remote which branch its HEAD points at, or null if it cannot say
   * in time. Reached only when the local `refs/remotes/origin/HEAD` is unset,
   * which is common enough — a shallow or mirrored clone never gets one.
   *
   * This was `git remote show origin`, and it is the one network call sitting
   * on a path the UI blocks on. Two things made it a hang rather than a slow
   * answer. It ran without `gitAuthArgs`, leaving git's configured credential
   * helper live, so a private repo could stop dead on a Git Credential Manager
   * dialog that GIT_TERMINAL_PROMPT cannot suppress. And nothing bounded it, so
   * a stalled connection simply never returned — `git:default-branch` left
   * unanswered with the panel spinning behind it.
   *
   * `ls-remote --symref` answers the same question without enumerating every
   * branch on the remote and diffing it against the local tracking refs, and
   * `withGitTimeout` ends the process instead of abandoning it.
   */
  private async probeRemoteHead(repoPath: string): Promise<{ name: string; ref: string } | null> {
    const remoteUrl = await this.getRemoteUrl(repoPath)
    if (!remoteUrl) return null
    const token = await authService.getCurrentToken()

    try {
      const res = await withGitTimeout(
        () => execSafe([...gitAuthArgs(token, remoteUrl), 'ls-remote', '--symref', 'origin', 'HEAD'], repoPath),
        GitService.REMOTE_HEAD_PROBE_MS,
        'git:remote-head',
      )
      if (res.exitCode !== 0) return null
      const name = res.stdout.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m)?.[1]
      return name ? { name, ref: `origin/${name}` } : null
    } catch {
      // Unreachable or out of time. The local probe that follows is a better
      // answer than none, and this is not an error the user needs to see.
      return null
    }
  }

  /** Returns the bundled git version string. */
  async version(): Promise<string> {
    const { stdout } = await exec(['version'], process.cwd())
    return stdout.trim()
  }

  /** True if `repoPath` is inside a git repository. */
  async isRepo(repoPath: string): Promise<boolean> {
    const { exitCode } = await execSafe(['rev-parse', '--git-dir'], repoPath)
    return exitCode === 0
  }

  /** Resolve a selected subfolder to its own worktree root (not the common gitdir). */
  async repoRoot(repoPath: string): Promise<string> {
    const { exitCode, stdout, stderr } = await execSafe(['rev-parse', '--show-toplevel'], repoPath)
    if (exitCode !== 0) throw new Error(stderr || 'This folder is not a Git repository.')
    const root = stdout.replace(/[\r\n]+$/, '')
    if (!root) throw new Error('This folder is not a Git working tree.')
    return path.normalize(root)
  }

  /** Clone a repository. Streams progress events if `onProgress` supplied. */
  async clone(
    args: { url: string; dir: string; depth?: number },
    onProgress?: ProgressCallback
  ): Promise<void> {
    const token = await authService.getCurrentToken()
    const cmdArgs = [...gitAuthArgs(token, args.url), 'clone', '--progress']
    if (args.depth) cmdArgs.push('--depth', String(args.depth))
    cmdArgs.push(args.url, args.dir)

    try {
      await execWithProgress(cmdArgs, process.cwd(), onProgress)
    } catch (error) {
      if (!this.isCloneHookProtectionError(error)) throw error
      // Git refuses to run a hook that becomes active mid-clone (its
      // CVE-2024-32002 hardening) — and git-lfs's own post-checkout hook
      // self-installs via exactly that path the first time an LFS-tracked
      // repo is cloned. The objects are already fetched at this point; only
      // the checkout step failed. Re-installing the hook through a trusted
      // command and replaying the checkout is git's own documented
      // recovery (see the error text), and leaves the protection intact
      // for anything that isn't git-lfs's known hook.
      await execSafe(['lfs', 'install', '--local'], args.dir)
      await execWithProgress(['restore', '--source=HEAD', ':/'], args.dir, onProgress)
    }
  }

  private isCloneHookProtectionError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error)
    return message.includes('active `post-checkout` hook found during `git clone`')
  }

  private lastUntrackedRepo?: string
  // Serialize full scans inside the gate. Each caller still takes a fresh
  // snapshot, including safety checks running under an exclusive write.
  private statusTails = new Map<string, Promise<void>>()
  private panelScans = new Map<string, Promise<FileStatus[]>>()

  /** A monitor may follow a fresh scan. Never let a safety check consume a
   * monitor result or await a read queued behind its own write slot. */
  status(repoPath: string, source = 'ipc', monitored = false): Promise<FileStatus[]> {
    const scan = this.scanStatus(repoPath, source, monitored)
    if (source === 'ipc' || source === 'merge-overlap') {
      const key = path.resolve(repoPath).toLowerCase()
      this.panelScans.set(key, scan)
      const clear = () => { if (this.panelScans.get(key) === scan) this.panelScans.delete(key) }
      scan.then(clear, clear)
    }
    return scan
  }

  private async scanStatus(repoPath: string, source: string, monitored = false): Promise<FileStatus[]> {
    // No `--no-optional-locks` here, deliberately. It stops git writing back
    // the index it just refreshed, so after a merge changes every file's stat
    // data each status re-hashes all of them through the LFS clean filter and
    // never gets to keep the result — measured repeating at 2658ms against
    // 31ms once the refresh is persisted, which is how this reached a 30s
    // timeout four times in a row. The lock is optional in git's own sense:
    // when it cannot be taken, git skips the write instead of failing.
    //
    // -uall lists every untracked file individually instead of collapsing a
    // new directory into one "dir/" entry. stage() feeds these paths to
    // `git update-index`, which takes literal file paths and cannot expand
    // directories, so file granularity here is load-bearing.
    //
    // That writeback takes index.lock, so a status from any caller — the IPC
    // handler, PR monitor, forecast — holds a read slot and never overlaps a
    // write. Inside a write it passes straight through.
    //
    // `source` and the scan record only feed the log (see status-telemetry):
    // what asked for this scan, how long it queued and how long it ran.
    const scan = beginStatusScan(repoPath, source)
    try {
      const { exitCode, stdout, stderr } = await withRepoSlot(repoPath, 'read', async () => {
        const key = path.resolve(repoPath).toLowerCase()
        const previous = this.statusTails.get(key)
        let release!: () => void
        const tail = new Promise<void>(resolve => { release = resolve })
        this.statusTails.set(key, tail)
        try {
          if (previous) await previous
          scan.started()
          // Armed here so the deadline measures this scan, not the scans it
          // queued behind. Killing a slow scan throws away the index refresh
          // that would have made the next one fast, so the limit is generous;
          // a waiting write still pre-empts the scan after ten seconds.
          const normal = () => execSafe(['status', '--porcelain=v1', '-z', '--untracked-files=all'], repoPath)
          // Only refreshes of what is shown may use a fast refresh. Checks
          // that guard an operation always look at every file.
          return await withGitTimeout(() => monitored ? fastRefreshService.status(repoPath, normal) : normal(),
            STATUS_TIMEOUT_MS, 'git:status')
        } finally {
          release()
          if (this.statusTails.get(key) === tail) this.statusTails.delete(key)
        }
      }, undefined, 'git:status')
      if (exitCode !== 0) throw new Error(stderr || `git status failed (exit ${exitCode}) in ${repoPath}. Git gave no reason.`)
      const files = parseStatus(stdout)
      // A positive hint can avoid a probe. Never use a cached negative to omit files.
      this.lastUntrackedRepo = files.some(f => f.indexStatus === '?') ? repoPath : undefined
      scan.finish(files)
      return files
    } catch (error) {
      scan.fail(error)
      throw error
    }
  }

  /** Fresh status for selected safety checks; never reuse a monitor's cached result. */
  async statusPaths(repoPath: string, paths: string[]): Promise<FileStatus[]> {
    if (!paths.length) return []
    return withRepoSlot(repoPath, 'read', async () => {
      const files = new Map<string, FileStatus>()
      const read = async (chunk: string[]) => {
        const { exitCode, stdout, stderr } = await execSafe([
          '--literal-pathspecs', 'status', '--porcelain=v1', '-z', '--untracked-files=all', ...(chunk.length ? ['--', ...chunk] : ['--no-renames']),
        ], repoPath)
        if (exitCode !== 0) throw new Error(stderr || `git status failed (exit ${exitCode}) in ${repoPath}. Git gave no reason.`)
        for (const file of parseStatus(stdout)) files.set(file.path, file)
      }
      const wanted = new Set(paths.map(p => p.replace(/\\/g, '/').replace(/\/+$/, '')))
      if (wanted.size <= WHOLE_STATUS_MIN_PATHS) {
        await runInPathChunks([...new Set(paths)], read)
        return [...files.values()]
      }
      await read([])
      return [...files.values()].filter(file => {
        for (let p = file.path.replace(/\/$/, ''); p; p = p.slice(0, Math.max(0, p.lastIndexOf('/')))) if (wanted.has(p)) return true
        return false
      })
    }, undefined, 'git:status-files')
  }

  /**
   * Which of these files have any local change. Takes no repository slot and
   * writes no index, so it is safe inside the lock queue, where a caller may
   * already hold the slot.
   */
  async changedPathsUnguarded(repoPath: string, paths: string[]): Promise<Set<string>> {
    const changed = new Set<string>()
    await runInPathChunks([...new Set(paths)], async chunk => {
      const { stdout } = await execWithStdin(
        ['--literal-pathspecs', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--', ...chunk],
        repoPath, '', { GIT_OPTIONAL_LOCKS: '0' })
      for (const file of parseStatus(stdout)) changed.add(file.path)
    })
    return changed
  }

  /** Read only selected tree entries; no asset downloads or working-tree scan. */
  async trackedPathsAtCommit(repoPath: string, commit: string, paths: string[]): Promise<string[]> {
    const tracked = new Set<string>()
    await runInPathChunks([...new Set(paths)], async chunk => {
      const { stdout } = await exec([
        '--literal-pathspecs', 'ls-tree', '-r', '--full-tree', '--name-only', '-z', commit, '--', ...chunk,
      ], repoPath)
      for (const file of nulPaths(stdout)) tracked.add(file)
    })
    return [...tracked]
  }

  async waitForFetch(repoPath: string): Promise<void> {
    const key = path.resolve(repoPath).toLowerCase()
    for (;;) {
      const fetch = this._fetchInFlight.get(key)
      if (!fetch) return
      // A failed or cancelled fetch must still release pending refreshes.
      await fetch.catch(() => undefined)
    }
  }

  /**
   * Status for background monitors only (PR monitor, conflict forecast).
   *
   * Shares one scan between callers and reuses it for a few seconds. Nothing the
   * user sees or acts on may use this: the Changes panel, commit, pull, push,
   * merge, stash and unlock all call status() for a fresh scan. A write dropping
   * the entry (invalidateStatusCache) means a monitor never reads a result that
   * started before it. Failures are never cached.
   */
  async cachedStatus(repoPath: string): Promise<FileStatus[]> {
    const key = path.resolve(repoPath).toLowerCase()
    const barrier = pendingRefreshBarrier(repoPath, true)
    if (barrier) await barrier
    const generation = this._statusGeneration.get(key) ?? 0
    const cached = this._statusCache.get(key)
    if (!barrier && cached && Date.now() - cached.ts < GitService.STATUS_TTL) return cached.value.slice()
    const pending = this._statusInFlight.get(key)
    if (pending && pending.generation === generation) return (await pending.request).slice()

    // Give a foreground scan dispatched in the same turn priority. The gate
    // still controls execution if no foreground scan can be shared.
    const request = Promise.resolve().then(async () => {
      const foreground = this.panelScans.get(key)
      if (foreground) return foreground
      if (this._fetchInFlight.has(key)) {
        await this.waitForFetch(repoPath)
        if ((this._statusGeneration.get(key) ?? 0) !== generation) return this.cachedStatus(repoPath)
      }
      return this.panelScans.get(key) ?? this.status(repoPath, 'monitor', true)
    }).then(value => {
      // A write finished while this scan ran, so its answer may predate that write.
      if ((this._statusGeneration.get(key) ?? 0) === generation) this._statusCache.set(key, { ts: Date.now(), value })
      return value
    }).finally(() => {
      if (this._statusInFlight.get(key)?.request === request) this._statusInFlight.delete(key)
    })
    this._statusInFlight.set(key, { generation, request })
    return (await request).slice()
  }

  /** Forget cached status after anything that can change the working tree or index. */
  invalidateStatusCache(repoPath: string): void {
    const key = path.resolve(repoPath).toLowerCase()
    this.panelScans.delete(key)
    this._syncInFlight.delete(key)
    this._statusCache.delete(key)
    this._statusGeneration.set(key, (this._statusGeneration.get(key) ?? 0) + 1)
  }

  /**
   * Paths still unmerged in the index. Reads index entries only: the previous
   * `git diff --diff-filter=U` stat-scanned the whole working tree (seconds on
   * a 50k-file Unreal repo) and polled via mergeInProgress on every refresh.
   * Records are `<mode> <sha> <stage>\t<path>`, one per conflict stage.
   */
  private unmergedPaths(repoPath: string): Promise<string[]> {
    return withRepoSlot(repoPath, 'read', () => execSafe(['ls-files', '-u', '-z'], repoPath), undefined, 'conflict check')
      .then(res => {
        const paths = new Set<string>()
        for (const record of res.stdout.split('\0')) {
          const tab = record.indexOf('\t')
          if (tab >= 0) paths.add(record.slice(tab + 1))
        }
        return [...paths]
      })
  }

  /** Absolute path to this repository's .git directory. */
  private async gitDirOf(repoPath: string): Promise<string | null> {
    const res = await execSafe(['rev-parse', '--git-dir'], repoPath)
    if (res.exitCode !== 0) return null
    return path.resolve(repoPath, res.stdout.trim())
  }

  /**
   * The operation git has left half-finished, if any.
   *
   * Read from marker files rather than inferred from status, so it costs a
   * few file checks instead of a walk of the working tree. It has to be cheap
   * because it runs before anything else a discard does.
   */
  private async inProgressOperation(
    repoPath: string,
  ): Promise<'merge' | 'rebase' | 'cherry-pick' | 'revert' | null> {
    const gitDir = await this.gitDirOf(repoPath)
    if (!gitDir) return null
    const exists = (name: string) =>
      fs.promises.access(path.join(gitDir, name)).then(() => true, () => false)

    if (await exists('MERGE_HEAD')) return 'merge'
    if (await exists('rebase-merge') || await exists('rebase-apply')) return 'rebase'
    if (await exists('CHERRY_PICK_HEAD')) return 'cherry-pick'
    if (await exists('REVERT_HEAD')) return 'revert'
    // Committing by hand clears the marker but leaves the rest of a series waiting.
    const todo = await fs.promises.readFile(path.join(gitDir, 'sequencer', 'todo'), 'utf8').catch(() => '')
    return /^(pick|p) /.test(todo) ? 'cherry-pick' : todo.startsWith('revert ') ? 'revert' : null
  }

  /**
   * Paths that exist in the index but not in HEAD — the files `reset --hard`
   * will leave behind on disk as untracked, and which a discard must delete.
   *
   * Compares the index against a tree, so it never touches the working tree.
   * That is the whole point: the walk this replaces was `git status
   * --untracked-files=all`, measured at over three minutes on an Unreal
   * project using One File Per Actor and routinely not finishing at all. It
   * ran first, so a discard could sit for an hour without reaching the reset.
   *
   * `--no-renames` because rename detection over a large changeset is its own
   * multi-second cost, and a rename reported as delete-plus-add is exactly the
   * answer wanted here anyway.
   */
  private async stagedAdditions(repoPath: string, headExists: boolean): Promise<string[]> {
    // With no commit yet there is no tree to compare against, and every entry
    // in the index is by definition an addition.
    const args = headExists
      ? ['diff', '--cached', '--name-only', '-z', '--diff-filter=A', '--no-renames']
      : ['ls-files', '-z']
    const res = await execSafe(args, repoPath)
    if (res.exitCode !== 0) return []
    return res.stdout.split('\0').filter(Boolean)
  }

  /**
   * Tracked files still differing from HEAD. Used only after something has
   * already failed, so the cost is paid on the unhappy path alone.
   *
   * `--untracked-files=no` skips the untracked-directory recursion, which is
   * the expensive half of a status on a repository of this shape.
   */
  private async dirtyTrackedPaths(repoPath: string): Promise<string[]> {
    const res = await execSafe(
      ['status', '--porcelain=v1', '-z', '--untracked-files=no'],
      repoPath,
    )
    if (res.exitCode !== 0) return []
    return parseStatus(res.stdout).map(f => f.path)
  }

  /** Returns the short name of HEAD (branch name, or "HEAD" if detached). */
  async currentBranch(repoPath: string): Promise<string> {
    const { exitCode, stdout } = await execSafe(
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      repoPath
    )
    return exitCode === 0 ? stdout.trim() : 'unknown'
  }

  /** Stage specific paths (handles additions, modifications, and deletions). */
  async stage(repoPath: string, paths: string[], onProgress?: ProgressCallback): Promise<void> {
    // update-index bypasses ignore rules. A stale selection must never stage
    // local activity, even if a previous client already tracked this filename.
    const eligible = paths.filter(p => !p.replace(/\\/g, '/').replace(/^\.\//, '').startsWith('.lucid-git/lucid-presence.json'))
    if (eligible.length !== paths.length) {
      logService.warn('git.stage', 'Skipped local presence activity files while staging.')
      paths = eligible
    }
    if (paths.length === 0) return

    const total = paths.length
    let processed = 0
    const startedAt = Date.now()
    const report = (status: 'running' | 'done' = 'running', detail?: string) =>
      onProgress?.({ id: 'stage', label: 'Staging files', status, current: processed, total, detail })

    report('running', 'Preparing one index update…')

    // `git update-index --stdin` takes literal paths, not pathspecs: nothing
    // is glob-matched, and a path that vanished between the last status
    // refresh and the click (assets renamed in Unreal / Explorer) is a silent
    // per-path no-op instead of the fatal "pathspec did not match any files"
    // that aborts an entire `git add` batch. --add stages new files, --remove
    // stages deletions, --replace resolves file↔directory swaps; unmerged
    // paths collapse to a resolved stage-0 entry, and unlike `add` it works
    // before the first commit. Stdin avoids Windows' command-line limit and
    // one process means one index rewrite. Literal paths cannot expand
    // directories, so status() must list untracked files with -uall.
    const heartbeat = setInterval(() => {
      const elapsed = Math.max(1, Math.floor((Date.now() - startedAt) / 1000))
      report('running', `Updating Git index… ${elapsed}s elapsed`)
    }, 2_000)

    // update-index aborts on the first path it cannot read — typically an
    // asset the game editor holds an exclusive write lock on mid-save. Paths
    // before the fatal one are already staged; drop the unreadable path, retry
    // the rest, and report skips instead of failing the whole batch. The cap
    // guards against systemic failures (e.g. an unreadable network mount)
    // degenerating into one retry per file.
    const MAX_SKIPS = 20
    const skipped: string[] = []
    let remaining = paths
    // Recover once using the restored stale-lock heuristics, retaining active
    // app tasks and fresh locks not associated with prior app work.
    let indexLockCleared = false
    try {
      while (remaining.length > 0) {
        try {
          await execWithStdin(
            ['update-index', '--add', '--remove', '--replace', '-z', '--stdin'],
            repoPath,
            `${remaining.join('\0')}\0`,
          )
          break
        } catch (err) {
          if (!indexLockCleared && this.isStaleIndexLockError(err)) {
            indexLockCleared = true
            if (await this.clearStaleIndexLock(repoPath)) continue
            throw err
          }
          const msg = err instanceof Error ? err.message : String(err)
          const bad = msg.match(/Unable to process path (.+?)\s*$/m)?.[1]
          if (bad === undefined || !remaining.includes(bad) || skipped.length >= MAX_SKIPS) throw err
          skipped.push(bad)
          remaining = remaining.filter(p => p !== bad)
        }
      }
    } finally {
      clearInterval(heartbeat)
    }

    processed = total - skipped.length
    if (skipped.length > 0) {
      logService.warn('git.stage', `Skipped ${skipped.length} unreadable path(s) while staging:\n${skipped.join('\n')}`)
      report('done', `Staged ${processed} of ${total} files — ${skipped.length} in use by another program`)
    } else {
      report('done', `Staged ${total} file${total === 1 ? '' : 's'}`)
    }
  }

  /** Unstage specific paths (moves them back to working tree). */
  async unstage(repoPath: string, paths: string[], onProgress?: ProgressCallback): Promise<void> {
    if (paths.length === 0) return
    const total = paths.length
    onProgress?.({ id: 'unstage', label: 'Unstaging files', status: 'running', current: 0, total })
    if (total > EXACT_UNSTAGE_MIN_PATHS && await this.unstageExact(repoPath, paths)) {
      await this.keepIndexSizes(repoPath)
      onProgress?.({ id: 'unstage', label: 'Unstaging files', status: 'done', current: total, total })
      return
    }
    // `git reset` silently skips pathspecs that no longer match anything and,
    // unlike `restore --staged`, works before the first commit (unborn HEAD).
    // :(literal) disables glob magic so paths with [ ] * ? are taken verbatim,
    // and pathspec file input keeps one process regardless of selection size.
    await execWithStdin(
      ['reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul'],
      repoPath,
      `${paths.map(p => `:(literal)${p}`).join('\0')}\0`,
    )
    await this.keepIndexSizes(repoPath)
    onProgress?.({ id: 'unstage', label: 'Unstaging files', status: 'done', current: total, total })
  }

  /** See restoreIndexSizes. It only makes later scans cheaper, so it never fails the operation. */
  private async keepIndexSizes(repoPath: string): Promise<void> {
    try { await restoreIndexSizes(repoPath) }
    catch (error) { logService.warn('git.index', `File sizes were not restored in the index; scans stay slower until the next commit. ${String(error).slice(0, 300)}`) }
  }

  /**
   * `git reset` compares every tracked file with every pathspec: 10,000 paths
   * in a 10,000-file repository took 88 seconds. Read HEAD once and write the
   * same entries in one index update, which has no pathspecs to match.
   * Returns false, having changed nothing, when HEAD is unborn or unreadable:
   * `git reset` must tell those apart.
   */
  private async unstageExact(repoPath: string, paths: string[]): Promise<boolean> {
    const wanted = new Set(paths.map(p => p.replace(/\\/g, '/')))
    const lines: string[] = []
    const head = await execSafe(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], repoPath)
    if (head.exitCode !== 0) return false
    const commit = head.stdout.trim()
    const { stdout } = await exec(['ls-tree', '-r', '-z', '--full-tree', commit], repoPath)
    for (const entry of stdout.split('\0')) {
      const tab = entry.indexOf('\t')
      if (tab < 0 || !wanted.delete(entry.slice(tab + 1))) continue
      const [mode, , hash] = entry.slice(0, tab).split(' ')
      lines.push(`${mode} ${hash}\t${entry.slice(tab + 1)}`)
    }
    // Not in HEAD: the file was added, so unstaging removes its index entry.
    const removals = [...wanted].map(p => `0 ${'0'.repeat(commit.length)}\t${p}`)
    await execWithStdin(['update-index', '-z', '--index-info'], repoPath, [...removals, ...lines].join('\0') + '\0')
    return true
  }

  /** Create a commit with the given message. Pass noVerify=true to skip hooks. */
  async commit(repoPath: string, message: string, noVerify = false): Promise<void> {
    const args = ['commit', '-m', message]
    if (noVerify) args.push('--no-verify')
    await guardedMergeCommit(repoPath, () => exec(args, repoPath))
  }

  /** Amend the last commit, keeping its parent. Pass noVerify=true to skip hooks. */
  async commitAmend(repoPath: string, message: string, noVerify = false): Promise<void> {
    if (await this.isHeadPushed(repoPath)) throw new Error('HEAD is already pushed. Create a new commit instead of amending shared history.')
    const args = ['commit', '--amend', '-m', message]
    if (noVerify) args.push('--no-verify')
    await exec(args, repoPath)
  }

  /** Full subject + body of HEAD, or null if there is no HEAD yet. */
  async lastCommitMessage(repoPath: string): Promise<string | null> {
    const res = await execSafe(['log', '-1', '--pretty=%B'], repoPath)
    if (res.exitCode !== 0) return null
    return res.stdout.replace(/\n+$/, '')
  }

  /** Full subject + body of an arbitrary commit, or null if it can't be read. */
  async commitMessage(repoPath: string, hash: string): Promise<string | null> {
    const res = await execSafe(['log', '-1', '--pretty=%B', hash], repoPath)
    if (res.exitCode !== 0) return null
    return res.stdout.replace(/\n+$/, '')
  }

  /**
   * True when HEAD is reachable from the upstream tracking branch — i.e.
   * the local HEAD commit was already pushed and amending would rewrite
   * shared history.
   */
  async isHeadPushed(repoPath: string): Promise<boolean> {
    const head = await execSafe(['rev-parse', '--verify', 'HEAD'], repoPath)
    const branch = await this.currentBranch(repoPath)
    if (head.exitCode !== 0 || !branch || branch === 'HEAD' || branch === 'unknown') throw new Error('Unable to verify whether HEAD was pushed. Switch to a valid branch and retry.')
    const upstreamRes = await execSafe(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], repoPath)
    if (upstreamRes.exitCode !== 0) {
      // A branch without upstream is local; other lookup failures are unknown.
      const config = await execSafe(['config', '--get', 'branch.' + branch + '.merge'], repoPath)
      if (config.exitCode === 1) return false
      throw new Error('Unable to verify whether HEAD was pushed. Refresh and retry.')
    }
    const upstream = upstreamRes.stdout.trim()
    if (!upstream) return false
    // ahead count: number of HEAD commits not in upstream. 0 means HEAD is pushed.
    const aheadRes = await execSafe(['rev-list', '--count', `${upstream}..HEAD`], repoPath)
    if (aheadRes.exitCode !== 0) throw new Error('Unable to verify whether HEAD was pushed. Refresh and retry.')
    return aheadRes.stdout.trim() === '0'
  }

  /** Publish the selected PR branch without switching HEAD or following another upstream. */
  async publishPRBranch(repoPath: string, branch: string, expectedRemoteUrl: string, onProgress?: ProgressCallback): Promise<void> {
    const ref = `refs/heads/${branch}`
    const valid = await execSafe(['check-ref-format', ref], repoPath)
    if (valid.exitCode !== 0) throw new Error('Invalid source branch name.')
    const local = await execSafe(['show-ref', '--verify', ref], repoPath)
    if (local.exitCode !== 0) throw new Error(`Source branch "${branch}" does not exist locally. Fetch it or select a local branch.`)
    const remote = await exec(['remote', 'get-url', '--push', '--all', 'origin'], repoPath)
    const urls = remote.stdout.trim().split(/\r?\n/)
    if (!expectedRemoteUrl || urls.length !== 1 || urls[0] !== expectedRemoteUrl) {
      throw new Error('The origin push destination differs from the PR repository. Reopen the PR dialog after checking the remote configuration.')
    }
    const token = await authService.getCurrentToken()
    const args = [...gitAuthArgs(token, urls[0]), 'push', '--progress', '--set-upstream', 'origin', `${ref}:${ref}`]
    onProgress?.({ id: 'pr-publish', label: `Pushing ${branch}`, status: 'running' })
    await this.withRemote(repoPath, () => this.withStalePackRetry(repoPath, () => execWithProgress(args, repoPath, onProgress), onProgress))
    onProgress?.({ id: 'pr-publish', label: `Pushed ${branch}`, status: 'done' })
  }

  /** Push current branch to its upstream. Streams progress and returns the pre-push metadata. */
  async push(repoPath: string, onProgress?: ProgressCallback, force = false, lockOverride?: PushLockOverride): Promise<{ branch: string; filesAhead: string[]; publishedHead?: string; unlockScanError?: string }> {
    if (lockOverride && force) throw new Error('Lock overrides cannot be combined with force push.')
    if (!force) {
      onProgress?.({ id: 'push-fetch', label: 'Fetching before push', status: 'running', progress: 4 })
      await this.fetch(repoPath, onProgress)
      const sync = await this.getSyncStatus(repoPath)
      // An unpublished branch may inherit origin/main as its upstream; it is
      // being published under its own name, not pushed to that inherited ref.
      if (sync.hasPublishedBranch && sync.behind > 0) {
        throw new Error('PUSH_REQUIRES_PULL: Remote updates were fetched. Pull the new updates or Update from main before pushing, then try Push again.')
      }
    }
    // These lookups are independent. Keeping them here means the push handler does
    // not repeat branch/upstream discovery before starting the real operation.
    const [token, remoteUrl, branch, upstreamRes] = await Promise.all([
      authService.getCurrentToken(),
      this.getRemoteUrl(repoPath),
      this.currentBranch(repoPath),
      execSafe(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], repoPath),
    ])
    if (!branch || branch === 'HEAD' || branch === 'unknown') {
      throw new Error('Cannot push from a detached HEAD. Switch to a branch first.')
    }
    const hasPublishedBranch = await this.hasPublishedBranch(repoPath, branch)
    onProgress?.({ id: 'push-scan', label: 'Scanning outgoing changes', status: 'running', progress: 8 })

    let filesAhead: string[] = []
    let unlockScanError: string | undefined
    let scannedHead: string | undefined
    const upstream = upstreamRes.stdout.trim()
    const destinationRef = `refs/remotes/origin/${branch}`
    if (!lockOverride) {
      try {
        scannedHead = (await exec(['rev-parse', '--verify', 'HEAD'], repoPath)).stdout.trim()
        if (hasPublishedBranch && upstreamRes.exitCode === 0 && upstream) {
          const base = (await exec(['rev-parse', destinationRef], repoPath)).stdout.trim()
          const range = `${base}..${scannedHead}`
          // Keep the final tree delta and include paths changed only in intermediate commits.
          const [net, outgoing] = await Promise.all([
            exec(['diff', '--name-only', '--no-renames', '-z', range], repoPath),
            force ? Promise.resolve([]) : this.changedPathsInCommits(repoPath, [range]),
          ])
          filesAhead = [...new Set([...nulPaths(net.stdout), ...outgoing])]
        }
      } catch (error) {
        unlockScanError = 'Could not check which pushed files are eligible to unlock. ' + String(error)
      }
    }

    const pushArgs = !hasPublishedBranch || upstreamRes.exitCode !== 0
      ? [...gitAuthArgs(token, remoteUrl), 'push', '--progress', '--set-upstream', 'origin', branch]
      : [...gitAuthArgs(token, remoteUrl), 'push', '--progress']
    if (force) pushArgs.push('--force-with-lease')

    if (lockOverride) {
      // Revalidate inside the push write gate, after fetch, and bind consent to
      // the exact branch, commit and destination the user reviewed.
      const check = await this.pushLockCheck(repoPath)
      if (check.overrideReason) throw new Error(check.overrideReason)
      if (['branch', 'head', 'remoteUrl', 'targetBranch'].some(key =>
        check[key as keyof PushLockOverride] !== lockOverride[key as keyof PushLockOverride])) {
        throw new Error('The branch, commit or push destination changed. Retry checks and confirm again.')
      }
      const env = await exec(['lfs', 'env'], repoPath)
      const endpoints = [...env.stdout.matchAll(/^Endpoint(?: \([^\r\n]+\))?=(\S+)/gm)].map(match => match[1])
      if (!endpoints.length) throw new Error('Could not determine the LFS endpoint. Lock verification remains enabled.')
      // URL-specific configuration takes precedence over lfs.locksverify.
      // -c is inherited by the LFS hook; no config file or lock is modified.
      const config = ['-c', 'lfs.locksverify=false', ...[...new Set(endpoints)].flatMap(url => ['-c', `lfs.${url}.locksverify=false`])]
      pushArgs.splice(0, pushArgs.length, ...config, ...gitAuthArgs(token, remoteUrl), 'push', '--progress', '--set-upstream',
        'origin', `refs/heads/${branch}:refs/heads/${check.targetBranch}`)
    }

    onProgress?.({ id: 'push-connect', label: 'Connecting to remote', status: 'running', progress: 12 })
    // Push is idempotent, so replaying a partially-completed push is safe.
    await this.withRemote(repoPath, () => this.withStalePackRetry(repoPath, () => execWithProgress(pushArgs, repoPath, onProgress), onProgress))
    let publishedHead: string | undefined
    if (scannedHead) {
      try {
        const [tips, urls] = await Promise.all([
          exec(['rev-parse', destinationRef, 'HEAD'], repoPath),
          exec(['remote', 'get-url', '--push', '--all', 'origin'], repoPath),
        ])
        const [published, current] = tips.stdout.trim().split(/\s+/)
        if (published !== scannedHead || current !== scannedHead || urls.stdout.trim() !== remoteUrl) {
          throw new Error('Could not confirm the scanned commit on the expected origin branch.')
        }
        publishedHead = scannedHead
      } catch (error) {
        filesAhead = []
        unlockScanError = String(error)
      }
    }
    return { branch, filesAhead, publishedHead, unlockScanError }
  }

  /**
   * Run a git operation, retrying once if a background repack pulled a pack
   * file out from under it. The operation itself was never wrong — it just ran
   * against a pack list that stopped being true mid-flight — so a plain re-run
   * against the settled object store succeeds.
   *
   * Only wrap operations that are safe to repeat: a failed attempt must not
   * leave state behind that a second attempt would trip over. `clone`, `gc` and
   * `lfs migrate` are deliberately excluded — see the call sites.
   */
  private async withStalePackRetry<T>(repoPath: string, fn: () => Promise<T>, onProgress?: ProgressCallback): Promise<T> {
    try {
      return await fn()
    } catch (error) {
      if (!this.isStalePackError(error)) throw error
      const repaired = await this.repairPackIndexesFromError(repoPath, error, onProgress)
      logService.warn(
        'git.pack-index-recovery',
        `${repaired ? 'Rebuilt a missing pack index' : 'Waiting for a possible background repack'} before retrying:\n${error instanceof Error ? error.message : String(error)}`,
      )
      if (!repaired) {
        onProgress?.({ id: 'repack-retry', label: 'Repository maintenance is still running — retrying', status: 'running' })
        await new Promise(resolve => setTimeout(resolve, STALE_PACK_RETRY_DELAY_MS))
      }
      return await fn()
    }
  }

  /** Absolute missing pack-index paths reported by Git/Git LFS. */
  private missingPackIndexPaths(error: unknown): string[] {
    const message = error instanceof Error ? error.message : String(error)
    const matches = message.match(/(?:[a-z]:[\\/]|\/)[^\r\n]*?objects[\\/]+pack[\\/]+pack-[0-9a-f]+\.idx/gi) ?? []
    return [...new Set(matches.map(candidate => path.resolve(candidate)))]
      .filter(candidate => (
        path.basename(path.dirname(candidate)).toLowerCase() === 'pack' &&
        path.basename(path.dirname(path.dirname(candidate))).toLowerCase() === 'objects' &&
        /^pack-[0-9a-f]+\.idx$/i.test(path.basename(candidate))
      ))
  }

  /**
   * Rebuild index files for otherwise intact pack files.
   *
   * `git gc` alone cannot reliably repair this state: an indexless pack is not
   * readable as part of the object database, so GC may leave it as garbage.
   * `git index-pack` verifies the pack contents and recreates the exact `.idx`
   * file that Git LFS needs for its pre-push object scan.
   */
  private async repairPackIndexes(
    repoPath: string,
    indexPaths: string[],
    onProgress?: ProgressCallback,
  ): Promise<boolean> {
    let repaired = false
    for (const indexPath of indexPaths) {
      if (fs.existsSync(indexPath)) {
        repaired = true
        continue
      }

      const packPath = indexPath.replace(/\.idx$/i, '.pack')
      if (!fs.existsSync(packPath)) continue

      onProgress?.({
        id: 'pack-index-repair',
        label: 'Rebuilding missing pack index',
        status: 'running',
        detail: path.basename(indexPath),
      })
      try {
        await exec(['index-pack', '--index-version=2', '-o', indexPath, packPath], repoPath)
        repaired = true
      } catch (repairError) {
        // Another process may have completed the same repair while index-pack
        // was starting. Treat the now-present index as success.
        if (fs.existsSync(indexPath)) {
          repaired = true
        } else {
          logService.warn(
            'git.pack-index-recovery',
            `Could not rebuild ${indexPath}:\n${repairError instanceof Error ? repairError.message : String(repairError)}`,
          )
        }
      }
    }
    return repaired
  }

  private async repairPackIndexesFromError(
    repoPath: string,
    error: unknown,
    onProgress?: ProgressCallback,
  ): Promise<boolean> {
    return this.repairPackIndexes(repoPath, this.missingPackIndexPaths(error), onProgress)
  }

  /** Find `.pack` files in the primary object store whose `.idx` is missing. */
  private async orphanedPackIndexPaths(repoPath: string): Promise<string[]> {
    let objectsDir = ''
    const absolute = await execSafe(['rev-parse', '--path-format=absolute', '--git-path', 'objects'], repoPath)
    if (absolute.exitCode === 0) objectsDir = absolute.stdout.trim()
    if (!objectsDir) {
      const fallback = await execSafe(['rev-parse', '--git-path', 'objects'], repoPath)
      if (fallback.exitCode === 0 && fallback.stdout.trim()) {
        objectsDir = path.resolve(repoPath, fallback.stdout.trim())
      }
    }
    if (!objectsDir) return []

    const packDir = path.join(objectsDir, 'pack')
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(packDir, { withFileTypes: true })
    } catch {
      return []
    }

    return entries
      .filter(entry => entry.isFile() && /^pack-[0-9a-f]+\.pack$/i.test(entry.name))
      .map(entry => path.join(packDir, entry.name.replace(/\.pack$/i, '.idx')))
      .filter(indexPath => !fs.existsSync(indexPath))
  }

  /**
   * True when Git/Git LFS could not open a pack or its index. This may be a
   * transient repack race, or a persistent indexless pack left by interrupted
   * maintenance. The retry path distinguishes them by checking the pack pair.
   */
  private isStalePackError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error)
    if (!/objects[\\/]+pack[\\/]+pack-[0-9a-f]+\.(idx|pack)/i.test(message)) return false
    return (
      /cannot find the file/i.test(message) ||
      /no such file or directory/i.test(message) ||
      /does not exist/i.test(message)
    )
  }

  /** Changed paths in outgoing commits, including first publication and reverted changes. */
  async aheadFilePaths(repoPath: string): Promise<string[]> {
    const branch = await this.currentBranch(repoPath)
    const upstreamRes = await execSafe(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], repoPath)
    const published = await this.hasPublishedBranch(repoPath, branch)
    const range = published && upstreamRes.exitCode === 0 && upstreamRes.stdout.trim()
      ? [`${upstreamRes.stdout.trim()}..HEAD`]
      : ['HEAD', '--not', '--remotes=origin']
    return this.changedPathsInCommits(repoPath, range)
  }

  private async changedPathsInCommits(repoPath: string, range: string[]): Promise<string[]> {
    const commits = await exec(['rev-list', '--max-count=10001', ...range], repoPath)
    const hashes = commits.stdout.trim().split(/\s+/).filter(Boolean)
    if (hashes.length > 10000) throw new Error('Too many outgoing commits to check locks. Fetch the destination and retry checks.')
    if (!hashes.length) return []
    // Combined merge diffs omit files merely inherited from a parent. Those
    // versions already exist in the destination's fetched history.
    const files = await execWithStdin(['diff-tree', '--stdin', '--root', '--no-commit-id', '--name-only', '--no-renames', '-r', '--cc', '-z'], repoPath, hashes.join('\n') + '\n')
    return [...new Set(nulPaths(files.stdout))]
  }

  async pushLockCheck(repoPath: string): Promise<PushLockCheck> {
    const branch = await this.currentBranch(repoPath)
    const [head, remoteUrl, defaultInfo, upstreamRemote, upstreamMerge, published, files, pushUrls, upstream] = await Promise.all([
      exec(['rev-parse', '--verify', 'HEAD'], repoPath), this.getRemoteUrl(repoPath),
      (async () => {
        const symbolic = await execSafe(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], repoPath)
        if (symbolic.exitCode === 0 && symbolic.stdout.trim().startsWith('origin/')) return symbolic.stdout.trim().slice(7)
        return (await this.probeRemoteHead(repoPath))?.name ?? null
      })(),
      execSafe(['config', '--get', `branch.${branch}.remote`], repoPath),
      execSafe(['config', '--get', `branch.${branch}.merge`], repoPath),
      this.hasPublishedBranch(repoPath, branch), this.aheadFilePaths(repoPath),
      exec(['remote', 'get-url', '--push', '--all', 'origin'], repoPath),
      execSafe(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], repoPath),
    ])
    const followsUpstream = published && upstream.exitCode === 0 && !!upstream.stdout.trim()
    const targetBranch = followsUpstream && upstreamMerge.exitCode === 0
      ? upstreamMerge.stdout.trim().replace(/^refs\/heads\//, '') : branch
    if (!remoteUrl) throw new Error('Could not determine the origin URL. Retry checks.')
    let overrideReason: string | null = null
    if (!branch || branch === 'HEAD' || branch === 'unknown') overrideReason = 'Switch to a feature branch before pushing.'
    else if (!defaultInfo) overrideReason = 'Could not determine the default branch. Retry checks before overriding locks.'
    else if (branch === defaultInfo || targetBranch === defaultInfo) overrideReason = 'Lock verification stays enabled for pushes to the default branch.'
    else if (followsUpstream && upstreamRemote.stdout.trim() !== 'origin') overrideReason = 'Lock overrides are available only for feature branches pushed to origin.'
    else if (pushUrls.stdout.trim() !== remoteUrl) overrideReason = 'Lock overrides require one origin push URL matching the reviewed remote.'
    return { branch, head: head.stdout.trim(), remoteUrl, targetBranch, files, overrideReason }
  }

  /**
   * How a pull should reconcile divergent branches.
   *
   * Since git 2.27 a `pull` that has to reconcile divergent branches aborts
   * with "Need to specify how to reconcile divergent branches" unless one of
   * `pull.rebase` / `pull.ff` is configured. Dugite runs its bundled git with
   * GIT_CONFIG_NOSYSTEM, so the system-level `pull.rebase = false` that Git
   * for Windows ships — the reason the same pull succeeds in a terminal — is
   * invisible to us and every such pull fails here.
   *
   * We honour an explicit user preference from any scope git can still see,
   * and otherwise default to a merge, which is the right default for the
   * binary-heavy Unreal branches this app is built around: rebasing them
   * replays every conflicting .uasset one commit at a time.
   */
  private async pullReconcileArgs(repoPath: string): Promise<string[]> {
    for (const key of ['pull.rebase', 'pull.ff']) {
      const res = await execSafe(['config', '--get', key], repoPath)
      if (res.exitCode === 0 && res.stdout.trim()) return []
    }
    return ['--no-rebase']
  }

  /** Pull current branch. Streams progress. */
  async pull(repoPath: string, onProgress?: ProgressCallback): Promise<void> {
    return guardedMergeOperation(repoPath, 'pull', async before => {
      onProgress?.({ id: 'pull-auth', label: 'Preparing credentials', status: 'running' })
      const token = await authService.getCurrentToken()
      const reconcile = await this.pullReconcileArgs(repoPath)
      try {
        const remoteUrl = await this.getRemoteUrl(repoPath)
        onProgress?.({ id: 'pull-connect', label: 'Preparing pull', status: 'running' })
        await this.withRemote(repoPath, () => this.withStalePackRetry(repoPath,
          () => runPull(repoPath, before, gitAuthArgs(token, remoteUrl), reconcile, onProgress),
          onProgress,
        ))
      } catch (error) {
        if (!await this.recoverForRetry(repoPath, error)) throw error
        const remoteUrl = await this.getRemoteUrl(repoPath)
        await this.withRemote(repoPath, () => runPull(repoPath, before, gitAuthArgs(token, remoteUrl), reconcile, onProgress))
      }
      onProgress?.({ id: 'pull-verifying', label: 'Checking pull result', status: 'running' })
    })
  }


  private shouldRunLfsRecovery(error: unknown): boolean {
    const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase()

    // Never recover (i.e. abort + retry) when git is reporting real merge
    // conflicts — those need user resolution, and aborting destroys the
    // conflict state so the user can never resolve them.
    const looksLikeConflict = (
      message.includes('automatic merge failed') ||
      message.includes('merge conflict') ||
      message.includes('conflict (') ||
      message.includes('cannot merge binary') ||
      message.includes('fix conflicts')
    )
    if (looksLikeConflict) return false

    // Only retry on signals that are unambiguously LFS-credential / smudge
    // failures. "unable to write index" was previously included here but is
    // far too broad — it fires on antivirus locks, OneDrive contention, etc.
    return (
      message.includes('smudge filter lfs failed') ||
      message.includes('batch response: bad credentials')
    )
  }

  private async recoverLfsAndMergeState(repoPath: string): Promise<void> {
    // `--local` on both: without it these edit the user's ~/.gitconfig, so a
    // failed fetch in one repository reconfigures Git LFS for every repository
    // on the machine. Git for Windows also writes the filters into the system
    // config, which masked the damage there — but where git-lfs was installed
    // on its own, the global entries are the only ones, and the window between
    // uninstall and install is one where LFS is simply not set up. Repo-local
    // entries take precedence over both scopes, so the repair still works.
    await execSafe(['lfs', 'uninstall', '--local'], repoPath)
    await execSafe(['lfs', 'install', '--local'], repoPath)
    await execSafe(['merge', '--abort'], repoPath)
  }

  /** Fetch all remotes. Streams progress. */
  private fetchSequence = 0
  async fetch(repoPath: string, onProgress?: ProgressCallback, onSpawn?: (task: { pid: number; startedAt: number }) => void, onHeartbeat?: () => void): Promise<void> {
    // A caller arriving while a fetch is queued or running joins it. Auto-fetch,
    // forecast and a manual click would otherwise race for the same
    // remote-tracking refs and fail with `cannot lock ref`.
    const key = path.resolve(repoPath).toLowerCase()
    const pending = this._fetchInFlight.get(key)
    if (pending) {
      logService.info('git.fetch', 'Joined an existing fetch')
      return pending
    }
    const id = ++this.fetchSequence
    const start = Date.now()
    let timer: NodeJS.Timeout | undefined
    let lastHeartbeat = 0
    let warned = false
    let pid = 0
    const watch = () => {
      warned = true
      logService.warn('git.fetch', '#' + id + ' pid=' + pid + ' no Git output for 60s; still waiting')
    }
    // Only a spawned fetch counts. Even unparsed stdout/stderr is a sign of life.
    const output = () => {
      if (!timer) return
      timer.refresh()
      if (warned) logService.info('git.fetch', '#' + id + ' output resumed')
      if (warned || Date.now() - lastHeartbeat >= 1000) {
        lastHeartbeat = Date.now()
        onHeartbeat?.()
      }
      warned = false
    }
    let phase = ''
    const report: ProgressCallback = step => {
      if (phase !== step.id) {
        phase = step.id
        logService.info('git.fetch', '#' + id + ' phase=' + phase)
      }
      onProgress?.(step)
    }
    logService.info('git.fetch', '#' + id + ' started')
    const request = (async () => {
      const token = await authService.getCurrentToken()
      const remoteUrl = await this.getRemoteUrl(repoPath)
      // --prune matters as much as the fetch itself: without it, remote-tracking
      // refs for branches someone else deleted linger indefinitely, so the branch
      // list keeps offering branches that no longer exist on the remote.
      await this.withRemote(repoPath, () => this.withStalePackRetry(repoPath,
        () => execWithProgress([...gitAuthArgs(token, remoteUrl), 'fetch', '--all', '--prune', '--progress'], repoPath, report, task => {
          pid = task.pid
          clearTimeout(timer)
          timer = setTimeout(watch, 60_000)
          timer.unref()
          logService.info('git.fetch', '#' + id + ' pid=' + task.pid)
          onSpawn?.(task)
        }, output).finally(() => { clearTimeout(timer); timer = undefined }),
        report,
      ))
      logService.info('git.fetch', '#' + id + ' complete in ' + (Date.now() - start) + 'ms')
    })().catch(error => {
      const locked = /cannot lock ref|unable to create [^\r\n]*\.lock.{0,4}file exists|another git process seems to be running/i.test(String(error))
      const reason = locked ? ' Lock conflict. Check for another Git operation before retrying.' : ''
      logService.warn('git.fetch', '#' + id + ' failed after ' + (Date.now() - start) + 'ms.' + reason)
      if (locked) throw new Error('Git lock conflict. Check for another Git operation before retrying.\n' + String(error))
      throw error
    }).finally(() => {
      if (this._fetchInFlight.get(key) === request) this._fetchInFlight.delete(key)
    })
    this._fetchInFlight.set(key, request)
    return request
  }

  /**
   * Run remote operations one at a time per repository.
   *
   * Fetch, pull, push and remote branch deletion all rewrite remote-tracking
   * refs. Fetch stays outside the repository write gate because it can run for
   * minutes without touching the index, so this queue is what keeps a
   * background fetch from colliding with a pull or push on the same ref.
   * Wrap leaf spawns only: it is not re-entrant, and work inside it must never
   * wait for a repository slot.
   */
  private withRemote<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
    const key = path.resolve(repoPath).toLowerCase()
    const previous = this._remoteQueue.get(key) ?? Promise.resolve()
    const run = previous.then(async () => {
      this._syncInFlight.delete(key)
      try { return await fn() } finally { this._syncInFlight.delete(key) }
    })
    const tail = run.then(() => undefined, () => undefined)
    this._remoteQueue.set(key, tail)
    void tail.then(() => { if (this._remoteQueue.get(key) === tail) this._remoteQueue.delete(key) })
    return run
  }

  /** List local AND remote-tracking branches with upstream tracking info. */
  async branchList(repoPath: string): Promise<BranchInfo[]> {
    const [refRes, currentRes] = await Promise.all([
      execSafe(
        [
          'for-each-ref',
          '--format=%(refname)\t%(refname:short)\t%(upstream:short)\t%(upstream:track)\t%(objectname)',
          'refs/heads/',
          'refs/remotes/origin/',
        ],
        repoPath
      ),
      execSafe(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath),
    ])

    if (refRes.exitCode !== 0) return []
    const current = currentRes.stdout.trim()

    const results: BranchInfo[] = []

    for (const line of refRes.stdout.trim().split('\n').filter(Boolean)) {
      const [refname, shortName, upstream, track, tipHash] = line.split('\t')

      // Skip the symbolic remote HEAD pointer. Match on the full refname:
      // git abbreviates refs/remotes/origin/HEAD to plain "origin", so a
      // short-name check misses it and admits a branch with an empty
      // displayName into the list.
      if (refname.endsWith('/HEAD')) continue

      const isRemote = refname.startsWith('refs/remotes/')
      const remoteName = isRemote ? shortName.split('/')[0] : undefined
      const displayName = isRemote && remoteName
        ? shortName.slice(remoteName.length + 1)   // strip "origin/"
        : shortName

      let ahead = 0, behind = 0
      if (track) {
        const a = track.match(/ahead (\d+)/);  if (a) ahead  = parseInt(a[1])
        const b = track.match(/behind (\d+)/); if (b) behind = parseInt(b[1])
      }

      results.push({
        name:        shortName,
        tipHash:     tipHash || undefined,
        displayName,
        current:     false,   // resolved below against HEAD
        upstream:    upstream || undefined,
        ahead,
        behind,
        isRemote,
        remoteName,
        // hasLocal is filled in below after we have all branches
      })
    }

    // HEAD can carry a casing the ref store does not hold — a repo left in
    // that state by an earlier case-collided checkout would otherwise show no
    // current branch at all. Prefer the exact match, fall back to case.
    const localsOnly = results.filter(b => !b.isRemote)
    const head =
      localsOnly.find(b => b.name === current) ??
      localsOnly.find(b => b.name.toLowerCase() === current.toLowerCase())
    if (head) head.current = true

    // Mark remote branches that have a corresponding local branch
    const localNames = new Set(localsOnly.map(b => b.name))
    for (const b of results) {
      if (b.isRemote) b.hasLocal = localNames.has(b.displayName)
    }

    return results
  }

  private async changedFilesSinceMergeBase(repoPath: string, targetRef: string, ourRef: string = 'HEAD'): Promise<string[]> {
    const baseRes = await execSafe(['merge-base', ourRef, targetRef], repoPath)
    if (baseRes.exitCode !== 0) return []
    const base = baseRes.stdout.trim()
    if (!base) return []

    const diffRes = await execSafe(['diff', '--name-only', '-z', base, targetRef], repoPath)
    if (diffRes.exitCode !== 0) return []
    return nulPaths(diffRes.stdout)
  }

  private async workingChangePaths(repoPath: string, fresh: boolean): Promise<string[]> {
    const [status, ahead] = await Promise.all([
      (fresh ? this.status(repoPath, 'working-changes') : this.cachedStatus(repoPath)).catch(() => [] as FileStatus[]),
      this.aheadFilePaths(repoPath).catch(() => [] as string[]),
    ])

    return [...new Set([
      ...status.map(file => file.path.replace(/\\/g, '/')),
      ...ahead.map(file => file.replace(/\\/g, '/')),
    ].filter(Boolean))].sort()
  }

  async potentialMergeConflicts(repoPath: string, mode: 'lightweight' | 'deep'): Promise<PotentialMergeConflictReport> {
    // The automatic check is a hint, so it shares the monitors' scan. The check
    // a user asks for reads the current state.
    const changedFiles = await this.workingChangePaths(repoPath, mode === 'deep')
    const changedSet = new Set(changedFiles)
    const current = await this.currentBranch(repoPath)
    const branches = await this.branchList(repoPath)
    const activity = await this.branchActivity(repoPath).catch(() => [] as BranchActivity[])
    const activityRank = new Map(activity.map((entry, index) => [entry.ref, index]))

    // Exclude the current branch's own upstream — those overlaps are exactly
    // what `git pull` is going to apply, not conflicts with a sibling branch.
    const currentUpstream = branches.find(b => b.current)?.upstream

    // Anchor merge-base on the upstream ref (already fresh from the fetch) rather
    // than local HEAD. If HEAD hasn't been pulled yet, merge-base(HEAD, target)
    // lands further back in history than merge-base(upstream, target), which
    // pulls in unrelated files that only changed in the commits we haven't
    // pulled yet — not real overlaps with our own changes.
    const ourRef = currentUpstream ?? 'HEAD'

    const candidates = branches
      .filter(branch =>
        !branch.current &&
        branch.name !== current &&
        branch.name !== currentUpstream &&
        branch.name !== 'origin/HEAD' &&
        !branch.name.endsWith('/HEAD')
      )
      .sort((a, b) => (activityRank.get(a.name) ?? 9999) - (activityRank.get(b.name) ?? 9999))
      .slice(0, mode === 'deep' ? 40 : 30)

    const branchesWithConflicts: PotentialMergeConflictReport['branchesWithConflicts'] = []

    if (changedFiles.length > 0) {
      for (const branch of candidates) {
        if (mode === 'deep') {
          const conflicts = await this.mergePreview(repoPath, branch.name).catch(() => [])
          let files = conflicts
            .map(conflict => conflict.path.replace(/\\/g, '/'))
            .filter(file => changedSet.has(file))
          if (files.length === 0) {
            const targetRef = await this.resolveBranchRef(repoPath, branch.name).catch(() => null)
            files = targetRef
              ? (await this.changedFilesSinceMergeBase(repoPath, targetRef, ourRef)).filter(file => changedSet.has(file))
              : []
          }
          const uniqueFiles = [...new Set(files)].sort()
          if (uniqueFiles.length > 0) {
            branchesWithConflicts.push({
              branch: branch.name,
              isRemote: branch.isRemote,
              files: uniqueFiles,
              conflictCount: uniqueFiles.length,
            })
          }
          continue
        }

        const targetRef = await this.resolveBranchRef(repoPath, branch.name).catch(() => null)
        if (!targetRef) continue
        const branchFiles = await this.changedFilesSinceMergeBase(repoPath, targetRef, ourRef)
        const overlap = branchFiles.filter(file => changedSet.has(file))
        const uniqueFiles = [...new Set(overlap)].sort()
        if (uniqueFiles.length > 0) {
          branchesWithConflicts.push({
            branch: branch.name,
            isRemote: branch.isRemote,
            files: uniqueFiles,
            conflictCount: uniqueFiles.length,
          })
        }
      }
    }

    return {
      checkedAt: Date.now(),
      mode,
      changedFiles,
      branchesChecked: candidates.length,
      branchesWithConflicts,
    }
  }

  /** Delete a remote branch via `git push <remote> --delete <branch>`. */
  async deleteRemoteBranch(repoPath: string, remoteName: string, branch: string): Promise<void> {
    const token = await authService.getCurrentToken()
    const remoteUrl = await this.getRemoteUrl(repoPath)
    await this.withRemote(repoPath, async () => {
      await exec([...gitAuthArgs(token, remoteUrl), 'push', remoteName, '--delete', branch], repoPath)
      // Ensure local remote-tracking refs are pruned immediately so branch lists
      // reflect the deletion without requiring a manual fetch.
      await execSafe([...gitAuthArgs(token, remoteUrl), 'fetch', remoteName, '--prune'], repoPath)
    })
  }

  /**
   * Ref short-names exactly as the ref store holds them.
   *
   * This is the only case-exact existence check available on Windows and
   * macOS. `rev-parse --verify` and `show-ref --verify` resolve loose refs
   * through the filesystem, so both report `refs/heads/dev_Ben2` as existing
   * when only `dev_ben2` is on disk.
   */
  private async refNames(repoPath: string, ...namespaces: string[]): Promise<string[]> {
    const res = await execSafe(
      ['for-each-ref', '--format=%(refname:short)', ...namespaces],
      repoPath
    )
    if (res.exitCode !== 0) return []
    return res.stdout.trim().split('\n').filter(Boolean)
  }

  /** An existing name that differs from `name` only by letter case, if any. */
  private caseVariantOf(name: string, existing: string[]): string | undefined {
    const lower = name.toLowerCase()
    return existing.find(e => e !== name && e.toLowerCase() === lower)
  }

  /** Create a new branch (and optionally check it out). */
  async createBranch(repoPath: string, name: string, from?: string, onProgress?: ProgressCallback): Promise<void> {
    // On a case-insensitive filesystem two branches differing only by case
    // are one loose ref file, so git rejects this with a message naming the
    // branch the user just typed ("a branch named 'dev_Ben2' already
    // exists"). Fail first, naming the branch that actually collides.
    const clash = this.caseVariantOf(name, await this.refNames(repoPath, 'refs/heads/'))
    if (clash) {
      throw new Error(
        `Branch "${clash}" already exists and differs from "${name}" only by letter case. ` +
        `Git stores both as the same ref on Windows and macOS, so they cannot coexist. ` +
        `Choose a different name, or rename "${clash}" first.`
      )
    }

    const args = from
      ? ['checkout', '-b', name, from]
      : ['checkout', '-b', name]
    onProgress?.({ id: 'branch-checkout', label: `Switching to ${name}`, status: 'running' })
    await switchWithPermissions(repoPath, from || 'HEAD', async options => this.runWithLfsRecovery(repoPath, await this.authenticatedArgs(repoPath, [...options, ...args, '--progress']), {
      alreadyDone: async () => (await this.currentBranch(repoPath)) === name,
      retryArgs: async () => {
        const exists = (await this.refNames(repoPath, 'refs/heads/')).includes(name)
        return this.authenticatedArgs(repoPath, exists ? ['checkout', name, '--progress'] : [...args, '--progress'])
      },
    }, onProgress), onProgress)
    this.invalidateLfsCache(repoPath)
    onProgress?.({ id: 'branch-checkout', label: `Switched to ${name}`, status: 'done' })
  }

  /** Rename a branch. Renames the current branch when oldName === HEAD. */
  async renameBranch(repoPath: string, oldName: string, newName: string): Promise<void> {
    // Case-only rename (dev_ben2 → dev_Ben2). `git branch -m` sees the
    // destination ref as already present and refuses; `-M` reports success
    // but leaves the old casing in place. Routing through a temporary name
    // makes the rename actually land.
    if (oldName !== newName && oldName.toLowerCase() === newName.toLowerCase()) {
      const tmp = `${newName}.lucid-case-rename-${Date.now()}`
      await exec(['branch', '-m', oldName, tmp], repoPath)
      try {
        await exec(['branch', '-m', tmp, newName], repoPath)
      } catch (err) {
        // Never leave the branch parked on the scratch name.
        await execSafe(['branch', '-m', tmp, oldName], repoPath)
        throw err
      }
      return
    }

    const clash = this.caseVariantOf(newName, await this.refNames(repoPath, 'refs/heads/'))
    if (clash && clash !== oldName) {
      throw new Error(
        `Branch "${clash}" already exists and differs from "${newName}" only by letter case. ` +
        `Git stores both as the same ref on Windows and macOS, so they cannot coexist. ` +
        `Choose a different name, or rename "${clash}" first.`
      )
    }

    await exec(['branch', '-m', oldName, newName], repoPath)
  }

  /** Delete a branch. Uses -D (force) when force=true. */
  async deleteBranch(repoPath: string, name: string, force: boolean): Promise<void> {
    await exec(['branch', force ? '-D' : '-d', name], repoPath)
  }

  /** Return the URL of the 'origin' remote, or null if not set. */
  async getRemoteUrl(repoPath: string): Promise<string | null> {
    const key = path.resolve(repoPath).toLowerCase()
    const cached = this._remoteUrlCache.get(key)
    if (cached && Date.now() - cached.ts < GitService.REMOTE_URL_TTL) return cached.value

    // The in-flight promise is cached, not just its result: a single Overview
    // refresh asks ten different callers for this URL at once, and without
    // sharing the promise each one spawns its own `git remote get-url`.
    const pending = this._remoteUrlInFlight.get(key)
    if (pending) return pending

    const request = execSafe(['remote', 'get-url', 'origin'], repoPath)
      .then(res => {
        const value = res.exitCode === 0 ? res.stdout.trim() : null
        this._remoteUrlCache.set(key, { ts: Date.now(), value })
        return value
      })
      .finally(() => { this._remoteUrlInFlight.delete(key) })

    this._remoteUrlInFlight.set(key, request)
    return request
  }

  /** Drop what we remember about origin — call if the remote is reconfigured. */
  invalidateRemoteUrl(repoPath: string): void {
    const key = path.resolve(repoPath).toLowerCase()
    this._remoteUrlCache.delete(key)
    // Derived from the same remote, so it goes stale for the same reason.
    this._defaultBranchCache.delete(key)
  }

  /** Return ahead/behind counts for HEAD vs its upstream. */
  private _syncInFlight = new Map<string, Promise<SyncStatus>>()

  /** UI callers share only concurrent work. Safety checks always call getSyncStatus directly. */
  async sharedSyncStatus(repoPath: string): Promise<SyncStatus> {
    const key = path.resolve(repoPath).toLowerCase()
    let request = this._syncInFlight.get(key)
    if (!request) {
      request = this.getSyncStatus(repoPath).finally(() => {
        if (this._syncInFlight.get(key) === request) this._syncInFlight.delete(key)
      })
      this._syncInFlight.set(key, request)
    }
    return { ...await request }
  }

  async getSyncStatus(repoPath: string): Promise<SyncStatus> {
    const branch = await this.currentBranch(repoPath)
    if (!branch || branch === 'HEAD' || branch === 'unknown') throw new Error('Switch to a branch to check its push status.')
    const hasPublishedBranch = await this.hasPublishedBranch(repoPath, branch)
    const upRes = await execSafe(
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
      repoPath
    )
    if (upRes.exitCode !== 0) {
      return { ahead: 0, behind: 0, remoteName: 'origin', remoteBranch: '', hasUpstream: false, hasPublishedBranch }
    }
    const remoteBranch = upRes.stdout.trim()
    const remoteName   = remoteBranch.split('/')[0]

    const counts = await execSafe(['rev-list', '--left-right', '--count', `HEAD...${remoteBranch}`], repoPath)
    const match = /^(\d+)\s+(\d+)$/.exec(counts.stdout.trim())
    if (counts.exitCode !== 0 || !match) {
      throw new Error(counts.stderr || 'Unable to check incoming and outgoing commits. Try again before pushing.')
    }

    return {
      ahead:        Number(match[1]),
      behind:       Number(match[2]),
      remoteName,
      remoteBranch,
      hasUpstream:  true,
      hasPublishedBranch,
    }
  }

  private async hasPublishedBranch(repoPath: string, branch: string): Promise<boolean> {
    const result = await execSafe(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`], repoPath)
    if (result.exitCode === 0) return true
    if (result.exitCode === 1) return false
    throw new Error(result.stderr || 'Unable to check whether the branch is published.')
  }

  /** Fetch origin then merge origin/main into HEAD. Streams progress. */
  async updateFromMain(repoPath: string, onProgress?: ProgressCallback): Promise<void> {
    return guardedMergeOperation(repoPath, 'update-from-main', async () => {
      const token = await authService.getCurrentToken()
      const remoteUrl = await this.getRemoteUrl(repoPath)

      // Synthetic stage events — guarantee the bar shows progression even when
      // git itself goes silent (already up-to-date fetch, pure ref-bump merge).
      onProgress?.({ id: 'stage', label: 'Fetching origin', status: 'running' })
      await this.withRemote(repoPath, () => this.withStalePackRetry(repoPath,
        () => execWithProgress([...gitAuthArgs(token, remoteUrl), 'fetch', 'origin', '--prune', '--progress'], repoPath, onProgress),
        onProgress,
      ))

      const defaultBranch = await this.remoteDefaultBranch(repoPath)
      const check = await execSafe(['rev-parse', '--verify', defaultBranch.ref], repoPath)
      if (check.exitCode !== 0) {
        throw new Error(`Could not find ${defaultBranch.ref}`)
      }

      // Only block when local edits overlap the incoming files — git would
      // refuse those anyway. Edits to unrelated files merge in cleanly, so the
      // user can keep working without first stashing or committing.
      const overlap = await this.mergeOverlapFiles(repoPath, defaultBranch.ref)
      if (overlap.length > 0) {
        const shown = overlap.slice(0, 10).join('\n')
        const more = overlap.length > 10 ? `\n…and ${overlap.length - 10} more` : ''
        throw new Error(
          `Your local changes would be overwritten by the update from ${defaultBranch.name}. ` +
          `Commit or stash ${overlap.length} file${overlap.length === 1 ? '' : 's'} that also changed upstream:\n${shown}${more}`
        )
      }

      await this.prefetchIncomingLfs(repoPath, defaultBranch.ref, gitAuthArgs(token, remoteUrl), onProgress)

      onProgress?.({
        id: 'stage',
        label: `Merging ${defaultBranch.ref}`,
        status: 'running',
      })
      // ort only enables checkout progress above verbosity 2. --progress alone
      // controls rename detection, leaving divergent merges silent. Scope this
      // setting to this command; let Git supply actual counts instead of a diff
      // estimate (which also includes changes belonging only to our branch).
      const mergeArgs = [...gitAuthArgs(token, remoteUrl), '-c', 'merge.verbosity=3', 'merge', '--no-edit', '--progress', defaultBranch.ref]
      try {
        await this.withStalePackRetry(repoPath, () => execWithProgress(mergeArgs, repoPath, onProgress), onProgress)
      } catch (error) {
        if (!await this.recoverForRetry(repoPath, error)) throw error
        await execWithProgress(mergeArgs, repoPath, onProgress)
      }
    })
  }

  /**
   * Run a git command, repairing the Git LFS state that most often makes an
   * otherwise-successful command exit non-zero, then retrying once.
   *
   * `options.alreadyDone` lets a caller declare the work complete without a
   * retry — a corrupt lock cache fails git-lfs *after* git finished its own
   * work, so the command's effect is already on disk and re-running the exact
   * same args can fail for a second, unrelated reason (`checkout --track -b`
   * on a branch that now exists). `options.retryArgs` supplies an idempotent
   * form of the command for the cases where a retry is still wanted.
   */
  private async runWithLfsRecovery(
    repoPath: string,
    args: string[],
    options: { retryArgs?: () => Promise<string[]>; alreadyDone?: () => Promise<boolean> } = {},
    onProgress?: ProgressCallback,
  ): Promise<void> {
    const run = (command: string[]) => onProgress
      ? execWithProgress(command, repoPath, onProgress)
      : exec(command, repoPath)
    try {
      // Wrapped here rather than at the call sites (checkout / merge / conflict
      // resolution) so they all get the retry without nesting two of them.
      await this.withStalePackRetry(repoPath, () => run(args), onProgress)
      return
    } catch (error) {
      if (!await this.recoverForRetry(repoPath, error)) throw error
      if (options.alreadyDone && await options.alreadyDone()) return
      await run(options.retryArgs ? await options.retryArgs() : args)
    }
  }

  /**
   * Repair the repository state behind `error` and report whether re-running
   * the command is worth it. Returns false for anything we cannot fix, so the
   * caller rethrows the original failure untouched.
   */
  private async recoverForRetry(repoPath: string, error: unknown): Promise<boolean> {
    // A failed merge write can leave MERGE_HEAD but the OLD index. Neither
    // removing its lock nor retrying a different Git command repairs that tree.
    if (isMergeWriteFailure(error) && await this.hasRef(repoPath, 'MERGE_HEAD')) {
      // Commit retries are separately guarded before and after lock recovery.
      // Only merge/pull callers have a running operation journal.
      const reason = await mergeBlockingReason(repoPath)
      if (reason) {
        logService.error('git.merge-safety', `Refused automatic retry after a failed merge write in ${repoPath}: ${String(error)}. ${reason}`)
        return false
      }
    }
    // Real conflicts are the caller's to resolve, and a second run of the same
    // command would report "you have not concluded your merge" instead, hiding
    // what actually needs attention.
    if (this.isMergeConflictError(error)) return false

    const lockCacheFailure = this.isLfsLockCacheError(error)
    const indexLockFailure = this.isStaleIndexLockError(error)

    if (lockCacheFailure) {
      // git-lfs cannot open its lock database, so every command it filters
      // exits non-zero even though git itself succeeded. The cache is a pure
      // rebuild-on-demand artefact — deleting it is safe, and is exactly what
      // the "Clear Lock Cache" maintenance action does.
      const cleared = await this.clearLfsLockCache(repoPath)
      logService.warn(
        'git.lfs-lock-cache-recovery',
        `Cleared ${cleared} unreadable Git LFS lock cache file(s) after:\n${error instanceof Error ? error.message : String(error)}`,
      )
    }

    if (lockCacheFailure || indexLockFailure) {
      // Retry only once, after the lock disappears. Never delete an opaque lock.
      const removed = await this.clearStaleIndexLock(repoPath)
      return !indexLockFailure || removed
    }

    if (this.shouldRunLfsRecovery(error)) {
      await this.recoverLfsAndMergeState(repoPath)
      return true
    }

    return false
  }

  /**
   * git-lfs failed to open `.git/lfs/lockcache.db`. This is reported on stderr
   * and turns the exit code non-zero, but git's own work (the checkout, the
   * merge) has already been written to disk by the time it fires.
   */
  private isLfsLockCacheError(error: unknown): boolean {
    const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase()
    return (
      message.includes('unable to create lock system') ||
      message.includes('init lock cache') ||
      message.includes('lockcache.db')
    )
  }

  /** `fatal: Unable to create '<path>/index.lock': File exists.` */
  private isStaleIndexLockError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error)
    return /unable to create '.*index\.lock'.*file exists/is.test(message)
  }

  /** Restore automatic orphan recovery. Age/activity are heuristics, not proof
   * of external ownership; the team explicitly accepts this tradeoff. */
  private async clearStaleIndexLock(repoPath: string): Promise<boolean> {
    // Snapshot before the Git-path probe, which itself records app activity.
    let ops = gitOpActivity(repoPath)
    if (ops.inFlight > 0) {
      await waitForGitOpsToDrain(repoPath, 5_000)
      ops = gitOpActivity(repoPath)
    }
    const info = await this.getIndexLockInfo(repoPath)
    if (!info) return true
    if (ops.inFlight > 0) return false
    const observed = await fs.promises.stat(info.path).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    })
    if (!observed) return true
    if (observed.mtimeMs !== info.mtimeMs) return false
    const deadline = performance.now() + 2_000
    // Resolve the Git path once. Poll only its metadata, yielding between
    // checks; no Git processes, repository scans or unbounded retries.
    while (performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100))
      try { await fs.promises.stat(info.path) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
        throw error
      }
    }
    const current = await fs.promises.stat(info.path).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    })
    if (!current) return true
    // Do not remove a lock replaced/refreshed during the bounded wait, or one
    // while another app command has started. No process scans or extra Git calls.
    if (current.ino !== observed.ino || current.dev !== observed.dev || current.size !== observed.size
      || current.mtimeMs !== info.mtimeMs || gitOpActivity(repoPath).inFlight > 0) return false
    const orphanedDuringAppWork = ops.ranDuring(info.mtimeMs)
    if (!orphanedDuringAppWork && (Date.now() - current.mtimeMs) / 1000 < STALE_INDEX_LOCK_S) return false
    await fs.promises.rm(info.path, { force: true })
    logService.warn('git.index-lock-recovery', `Automatically removed index lock using ${orphanedDuringAppWork ? 'app activity' : 'five-second age'} heuristic: ${info.path}; ageMs=${Math.max(0, Date.now() - info.mtimeMs)}; bytes=${current.size}; activeAppOperations=${gitOpActivity(repoPath).inFlight}; mergeInProgress=${await this.hasRef(repoPath, 'MERGE_HEAD')}. Lock removal does not validate or rebuild the index; merge completion is checked separately.`)
    try { logFailureContext('git.index-lock-recovery', repoPath, 'An index lock was removed automatically') } catch { /* diagnostics must never break lock recovery */ }
    return true
  }

  private async authenticatedArgs(repoPath: string, args: string[]): Promise<string[]> {
    const token = await authService.getCurrentToken()
    const remoteUrl = await this.getRemoteUrl(repoPath)
    return [...gitAuthArgs(token, remoteUrl), ...args]
  }

  private isMergeConflictError(error: unknown): boolean {
    const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase()
    return (
      message.includes('automatic merge failed') ||
      message.includes('fix conflicts') ||
      message.includes('merge conflict') ||
      message.includes('conflict (') ||
      message.includes('conflict:') ||
      message.includes('cannot merge binary')
    )
  }

  /** git log with parsed output. Pass filePath to filter to a single file, or refs to limit to specific branches.
   *
   *  Sorting: --author-date-order keeps the topology constraint git users
   *  expect (a parent never appears before its child), but otherwise orders
   *  commits by author timestamp — the same field surfaced as `commit.timestamp`
   *  in the UI. --topo-order would group by lines of history at the cost of
   *  showing commits out of date order, which surprises users who expect the
   *  Timeline / History to read top-to-bottom newest-to-oldest. */
  async log(
    repoPath: string,
    args: { limit?: number; all?: boolean; filePath?: string; refs?: string[]; since?: string; until?: string } = {}
  ): Promise<CommitEntry[]> {
    const cmdArgs = ['log', `--format=${GIT_LOG_FORMAT}`, '--author-date-order']
    if (args.all && !args.filePath && !args.refs?.length) cmdArgs.push('--all')
    if (args.limit) cmdArgs.push(`-${args.limit}`)
    // ISO dates only: the value goes straight onto the git command line.
    const isoDate = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}Z)?$/
    if (args.since && isoDate.test(args.since)) cmdArgs.push(`--since=${args.since}`)
    if (args.until && isoDate.test(args.until)) cmdArgs.push(`--until=${args.until}`)
    if (args.refs?.length) cmdArgs.push(...args.refs)
    if (args.filePath) cmdArgs.push('--follow', '--', args.filePath)

    const { exitCode, stdout, stderr } = await execSafe(cmdArgs, repoPath)
    if (exitCode !== 0) {
      if (!args.refs?.length && /does not have any commits yet/i.test(stderr)) return []
      throw new Error(stderr || 'Could not load Git history. Retry after checking the repository.')
    }
    return parseGitLog(stdout)
  }

  /**
   * Collect commits between two dates or two refs for a changelog.
   * Excludes merge commits (`--no-merges`) and returns commits in chronological
   * order (oldest first) so consumers can render them as a forward timeline.
   * Author identity is intentionally NOT returned.
   */
  async changelog(repoPath: string, q: ChangelogQuery): Promise<ChangelogEntry[]> {
    const SEP = '\x1f'
    const REC = '\x1e'
    const FMT = `${SEP}%H${SEP}%at${SEP}%s${SEP}%b${REC}`

    const args: string[] = ['log', '--no-merges', '--reverse', `--format=${FMT}`]

    const hasCommitRange = !!q.fromCommit
    if (hasCommitRange) {
      const to = q.toCommit?.trim() || 'HEAD'
      args.push(`${q.fromCommit!.trim()}..${to}`)
    } else {
      if (q.fromDate) args.push(`--since=${q.fromDate}`)
      // git --until is exclusive on its right edge for `YYYY-MM-DD`; bump to
      // end-of-day so the picker behaves inclusively for the user.
      if (q.toDate)   args.push(`--until=${q.toDate} 23:59:59`)
      if (q.ref)      args.push(q.ref)
    }

    const { exitCode, stdout } = await execSafe(args, repoPath)
    if (exitCode !== 0) return []

    return stdout
      .split(REC)
      .map(r => r.trim())
      .filter(r => r.includes(SEP))
      .map(r => {
        const parts = r.split(SEP).slice(1)
        const [hash = '', ts = '0', subject = '', body = ''] = parts
        return {
          hash:      hash.trim(),
          timestamp: parseInt(ts.trim(), 10) * 1000,
          subject:   subject.trim(),
          body:      body.replace(/\s+$/, ''),
        }
      })
      .filter(e => e.hash.length > 0)
  }

  /**
   * Measure every branch against the integration branch: how far it has
   * drifted, and whether merging it would actually conflict.
   *
   * Both halves need a Git newer than the one Lucid Git used to ship.
   * `%(ahead-behind:<base>)` (2.41) answers the drift question for every ref
   * in a single process — `%(upstream:track)`, which `branchList` uses, only
   * compares a branch to its own upstream and so can never say how far
   * `origin/dev_Ben` has fallen behind `main`. `merge-tree --write-tree`
   * (2.38) performs the merge entirely in memory: no checkout, no index, no
   * `index.lock`, nothing to clean up if it conflicts. Before it, answering
   * "would this merge cleanly?" meant actually merging and rolling back.
   *
   * A branch with nothing ahead of the base is already contained in it, so
   * merging is a no-op and the merge test is skipped — that prunes most refs
   * on a busy repo. The rest are capped by `maxChecks` so a repo with hundreds
   * of branches cannot run past the IPC deadline; whatever is left is reported
   * as skipped rather than silently dropped.
   */
  async branchHealth(
    repoPath: string,
    options: { base?: string; maxChecks?: number } = {},
  ): Promise<BranchHealthReport> {
    const base = options.base ?? (await this.remoteDefaultBranch(repoPath)).ref
    const maxChecks = options.maxChecks ?? 40
    const SEP = '\x1f'

    const refRes = await execSafe(
      [
        'for-each-ref',
        `--format=%(refname:short)${SEP}%(objectname)${SEP}%(ahead-behind:${base})${SEP}%(authordate:iso-strict)${SEP}%(authorname)`,
        '--sort=-authordate',
        'refs/heads/', 'refs/remotes/origin/',
      ],
      repoPath,
    )
    if (refRes.exitCode !== 0) return { base, branches: [], checked: 0, skipped: 0 }

    interface Candidate extends BranchHealth { oid: string }
    const candidates: Candidate[] = []

    for (const line of refRes.stdout.split('\n')) {
      if (!line.trim()) continue
      const [name, oid, aheadBehind, date, author] = line.split(SEP)
      // `origin` is refs/remotes/origin/HEAD, a pointer at the default branch
      // rather than a branch of its own, and the base is not news to anyone.
      if (!name || name === base || name === 'origin' || name.endsWith('/HEAD')) continue

      // "<ahead> <behind>", or empty when the ref has no path to the base.
      const [aheadRaw, behindRaw] = (aheadBehind ?? '').trim().split(/\s+/)
      const ahead = Number.parseInt(aheadRaw, 10)
      const behind = Number.parseInt(behindRaw, 10)
      const comparable = Number.isFinite(ahead) && Number.isFinite(behind)

      candidates.push({
        name,
        displayName: name.replace(/^origin\//, ''),
        isRemote: name.startsWith('origin/'),
        ahead: comparable ? ahead : 0,
        behind: comparable ? behind : 0,
        conflicts: [],
        status: !comparable ? 'error' : ahead === 0 ? 'merged' : 'skipped',
        lastCommitAt: date || undefined,
        lastAuthor: author || undefined,
        oid: oid ?? '',
      })
    }

    // A local branch and its remote copy at the same commit are one branch as
    // far as this view is concerned. Once they diverge they are genuinely two
    // different merges and both are worth showing.
    const byCommit = new Map<string, Candidate>()
    const deduped: Candidate[] = []
    for (const c of candidates) {
      const key = `${c.displayName}@${c.oid}`
      const seen = byCommit.get(key)
      if (seen) {
        // Prefer the local ref: it is the one the user can act on directly.
        if (seen.isRemote && !c.isRemote) Object.assign(seen, c)
        continue
      }
      byCommit.set(key, c)
      deduped.push(c)
    }

    let checked = 0
    let skipped = 0
    for (const branch of deduped) {
      if (branch.status !== 'skipped') continue      // merged or uncomparable
      if (checked >= maxChecks) { skipped++; continue }
      checked++
      const merge = await execSafe(
        ['merge-tree', '--write-tree', '-z', '--name-only', base, branch.name],
        repoPath,
      )
      const parsed = parseMergeTree(merge.stdout)?.conflicts
      if (!parsed) {
        // A missing ref exits 1 exactly like a conflict does, so the tree OID
        // on stdout — not the exit code — is what says the merge really ran.
        branch.status = 'error'
        continue
      }
      branch.conflicts = parsed
      branch.status = parsed.length > 0 ? 'conflicted' : 'clean'
    }

    const branches: BranchHealth[] = deduped.map(({ oid: _oid, ...rest }) => rest)
    return { base, branches, checked, skipped }
  }

  /** Returns the preferred branch label for update UX. */
  async defaultBranch(repoPath: string): Promise<string> {
    return (await this.remoteDefaultBranch(repoPath)).name
  }

  /** Default branch name + resolvable ref (e.g. "origin/main") for diffing against. */
  async defaultBranchRef(repoPath: string): Promise<{ name: string; ref: string }> {
    return this.remoteDefaultBranch(repoPath)
  }

  /** Paths of all Git-LFS-tracked files (the lockable set), forward-slashed. */
  async lfsTrackedFiles(repoPath: string): Promise<string[]> {
    const res = await execSafe(['lfs', 'ls-files', '--name-only', '-z'], repoPath)
    if (res.exitCode !== 0 || !res.stdout.trim()) return []
    return nulPaths(res.stdout)
  }

  /**
   * Global search for the command palette across commit messages/hashes,
   * branch names, and tracked file paths. Cheap, capped result sets.
   */
  async searchRepo(repoPath: string, query: string, tracked?: ReadonlySet<string>): Promise<RepoSearchResult> {
    const q = query.trim()
    const empty: RepoSearchResult = { commits: [], branches: [], files: [] }
    if (q.length < 2) return empty

    const SEP = '\x1f'
    const [commitsRes, branches, filesRes] = await Promise.all([
      execSafe(['log', '--all', '-i', `--grep=${q}`, `--format=%H${SEP}%an${SEP}%s`, '-n', '8'], repoPath),
      this.branchList(repoPath).catch(() => []),
      tracked ? null : execSafe(['ls-files', '-z'], repoPath),
    ])

    const commits = commitsRes.exitCode === 0 && commitsRes.stdout.trim()
      ? commitsRes.stdout.trim().split('\n').filter(Boolean).map(line => {
          const [hash, author, subject] = line.split(SEP)
          return { hash, author: author ?? '', subject: subject ?? '' }
        })
      : []

    // Also resolve a direct hash-prefix match if the query looks like one.
    if (/^[0-9a-f]{4,40}$/i.test(q) && !commits.some(c => c.hash.startsWith(q))) {
      const byHash = await execSafe(['log', '-1', `--format=%H${SEP}%an${SEP}%s`, q], repoPath)
      if (byHash.exitCode === 0 && byHash.stdout.trim()) {
        const [hash, author, subject] = byHash.stdout.trim().split(SEP)
        commits.unshift({ hash, author: author ?? '', subject: subject ?? '' })
      }
    }

    const ql = q.toLowerCase()
    const branchNames = Array.from(new Set(
      branches.map(b => b.displayName || b.name).filter(name => name && name.toLowerCase().includes(ql)),
    )).slice(0, 8)

    const files: string[] = []
    for (const file of tracked ?? (filesRes?.exitCode === 0 ? nulPaths(filesRes.stdout) : [])) {
      if (file.toLowerCase().includes(ql)) files.push(file)
      if (files.length === 12) break
    }

    return { commits, branches: branchNames, files }
  }

  /** Per-branch activity: last committer + timestamp for each local + remote branch. */
  async branchActivity(repoPath: string): Promise<BranchActivity[]> {
    const fmt = '%(refname:short)\t%(authorname)\t%(authoremail)\t%(authordate:iso-strict)\t%(subject)'
    const { exitCode, stdout } = await execSafe(
      ['for-each-ref', `--format=${fmt}`, '--sort=-authordate', 'refs/heads/', 'refs/remotes/origin/'],
      repoPath
    )
    if (exitCode !== 0) return []
    return stdout.trim().split('\n').filter(Boolean)
      .filter(line => !line.includes('HEAD'))
      .map(line => {
        const [ref, author, email, date, ...msg] = line.split('\t')
        return { ref: ref.trim(), author: author.trim(), email: email.trim(), date: date.trim(), message: msg.join('\t').trim() }
      })
  }

  /** Diff summary between two branches: commits ahead/behind + changed files with line counts. */
  async branchDiff(repoPath: string, base: string, compare: string): Promise<BranchDiffSummary> {
    const [baseRef, compareRef] = await Promise.all([
      this.resolveBranchRef(repoPath, base),
      this.resolveBranchRef(repoPath, compare),
    ])

    const [aheadR, behindR, numstatR, namestatR] = await Promise.all([
      execSafe(['log', '--format=%H\t%s\t%an\t%ai', `${baseRef}..${compareRef}`], repoPath),
      execSafe(['log', '--format=%H\t%s\t%an\t%ai', `${compareRef}..${baseRef}`], repoPath),
      execSafe(['diff', '--numstat', '-z', `${baseRef}...${compareRef}`], repoPath),
      execSafe(['diff', '--name-status', '-z', `${baseRef}...${compareRef}`], repoPath),
    ])
    for (const result of [aheadR, behindR, numstatR, namestatR]) {
      if (result.exitCode !== 0) throw new Error(result.stderr || 'Could not verify the branch comparison. Refresh and retry.')
    }

    const parseLog = (out: string) =>
      out.trim().split('\n').filter(Boolean).map(line => {
        const [hash, subject, author, date] = line.split('\t')
        return { hash: hash?.trim() ?? '', message: subject?.trim() ?? '', author: author?.trim() ?? '', date: date?.trim() ?? '' }
      })

    const statusMap = new Map(parseNameStatus(namestatR.stdout).map(file => [file.path, file]))
    let totalAdditions = 0
    let totalDeletions = 0
    const files = parseNumstat(numstatR.stdout).map(file => {
      totalAdditions += file.additions
      totalDeletions += file.deletions
      const named = statusMap.get(file.path)
      return { ...file, status: (named?.status ?? 'M') as BranchDiffFile['status'], ...(named?.oldPath ? { oldPath: named.oldPath } : {}) }
    })

    return {
      aheadCommits:  parseLog(aheadR.stdout),
      behindCommits: parseLog(behindR.stdout),
      files,
      totalAdditions,
      totalDeletions,
    }
  }

  /** Restore a single file to its state at a given commit. */
  async restoreFile(repoPath: string, filePath: string, fromHash: string): Promise<void> {
    await exec(['checkout', fromHash, '--', filePath], repoPath)
  }

  /** Revert commits in the given order, as one series Git can continue or abort (creates a new revert commit, or stages without committing). */
  async revert(repoPath: string, hashes: string | string[], noCommit = false): Promise<void> {
    const args = ['revert', ...commitArgs(hashes)]
    if (noCommit) args.push('--no-commit')
    await exec(args, repoPath)
  }

  /** Cherry-pick commits onto HEAD in the given order, as one series Git can continue or abort. noCommit=true stages changes without creating a commit. */
  async cherryPick(repoPath: string, hashes: string | string[], noCommit = false): Promise<void> {
    const args = ['cherry-pick', ...commitArgs(hashes)]
    if (noCommit) args.push('--no-commit')
    await exec(args, repoPath)
  }

  /** Reset HEAD to a given commit with the specified mode. */
  async resetTo(repoPath: string, hash: string, mode: 'soft' | 'mixed' | 'hard', expectedHead?: string): Promise<void> {
    if (expectedHead) {
      const head = await execSafe(['rev-parse', 'HEAD'], repoPath)
      if (head.exitCode !== 0 || head.stdout.trim() !== expectedHead) {
        throw new Error('Undo commit is only available for the current HEAD. Refresh history and try again.')
      }
    }
    await exec(['reset', `--${mode}`, hash], repoPath)
  }

  /** Files changed in a specific commit (uses diff-tree). */
  async commitFiles(
    repoPath: string,
    hash: string,
  ): Promise<Array<{ status: string; path: string; oldPath?: string }>> {
    // Root commits compare against the empty tree; merges compare with their first parent.
    const { stdout } = await exec(
      ['diff-tree', '--root', '--first-parent', '-m', '--no-commit-id', '-r', '--name-status', '-z', '-M', hash], repoPath,
    )
    return parseNameStatus(stdout)
  }

  /** Discard changes to the given paths. Untracked files are deleted from disk. */
  async discard(repoPath: string, paths: string[], isUntracked: boolean, onProgress?: ProgressCallback): Promise<void> {
    const total = paths.length
    const report = (current: number, status: 'running' | 'done' = 'running') =>
      onProgress?.({ id: 'discard', label: 'Discarding changes', status, current, total })

    report(0)
    if (isUntracked) {
      let processed = 0
      for (const p of paths) {
        try {
          const fullPath = path.join(repoPath, p)
          // Async throughout: the sync calls this replaced ran the whole
          // deletion on the main thread without ever yielding, so discarding a
          // large changeset froze the app for its full duration — no progress
          // event delivered, no window redraw, and the longer the list the
          // more certain it looked like a crash. These hand the filesystem
          // work to the threadpool and give the loop a turn per file.
          const stat = await fs.promises.lstat(fullPath)
          if (stat.isDirectory()) await fs.promises.rm(fullPath, { recursive: true, force: true })
          else await fs.promises.unlink(fullPath)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        processed++
        // Throttle: emit every 25 files (or on the final file) to avoid IPC flood on huge lists.
        if (processed === total || processed % 25 === 0) report(processed)
      }
    } else {
      // Restoring a tracked file runs it back through the Git LFS smudge
      // filter, which downloads any object missing from the local LFS cache —
      // a network operation that needs our token. Without it git-lfs falls
      // through to the system credential manager and the batch API answers
      // "Bad credentials", so the file stays dirty. Same auth as checkout/merge.
      const auth = await this.authenticatedArgs(repoPath, [])
      // Share one retry across both passes and all chunks. Retry only the
      // failed command, preserving authentication, batching and progress.
      let lockRetried = false
      const restore = async (args: string[], stdin?: string) => {
        const run = () => stdin === undefined ? exec(args, repoPath) : execWithStdin(args, repoPath, stdin)
        try { return await run() }
        catch (error) {
          if (lockRetried || !this.isStaleIndexLockError(error)) throw error
          lockRetried = true
          if (!await this.clearStaleIndexLock(repoPath)) throw error
          return run()
        }
      }
      // Unstage first (no-op if not staged), then restore working tree.
      // Two passes — each pass covers `total` files, so the bar fills in halves.
      // Even index-only restore invokes post-checkout. Git LFS's hook scans
      // the entire working tree for read-only flags, despite no working file
      // changing here. Custom hooks still execute on both passes.
      await restoreInBatches(paths, (pathArgs, stdin) => restore([...auth, '--literal-pathspecs', '-c', 'lfs.setlockablereadonly=false', 'restore', '--staged', ...pathArgs], stdin), p => report(Math.floor(p / 2)))
      const restoreWorkingFiles = (config: string[] = []) => restoreInBatches(paths,
        (pathArgs, stdin) => restore([...auth, '--literal-pathspecs', ...config, 'restore', ...pathArgs], stdin),
        p => report(Math.floor(total / 2) + Math.floor(p / 2)))
      if (await this.canScopeDiscardPermissions(repoPath, paths)) {
        await lockService.withCachedLockPaths(repoPath, async readLockedPaths => {
          let restoreError: unknown
          try { await restoreWorkingFiles(['-c', 'lfs.setlockablereadonly=false']) }
          catch (error) { restoreError = error }
          // Read policy/attributes and ownership AFTER custom hooks. Repair
          // even a partially failed restore, but never publish success for it.
          try {
            const permissions = await prepareUnlockPermissions(repoPath, paths)
            const owned = permissions.hasLockableFiles ? await readLockedPaths() : new Set<string>()
            for (const p of paths) await permissions.apply(p, owned.has(p.replace(/\\/g, '/')))
          } catch (error) {
            throw new Error(`${restoreError ? String(restoreError) + '\n' : ''}Could not reconcile restored file permissions: ${String(error)}`)
          }
          if (restoreError) throw restoreError
        })
      } else {
        // Attribute/config changes, directory selections, symlinks and
        // submodules can affect paths outside the selection: retain LFS's hook.
        await restoreWorkingFiles()
      }
    }
    report(total, 'done')
  }

  private async canScopeDiscardPermissions(repoPath: string, paths: string[]): Promise<boolean> {
    if (!paths.length || paths.some(p => ['.gitattributes', '.lfsconfig'].includes(path.basename(p.replace(/\\/g, '/')).toLowerCase()))) return false
    let exactFiles = true
    await runInPathChunks(paths, async chunk => {
      const wanted = new Set(chunk.map(p => p.replace(/\\/g, '/')))
      const { stdout } = await exec(['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', ...chunk], repoPath)
      const entries = stdout.split('\0').filter(Boolean)
      if (entries.length !== wanted.size) { exactFiles = false; return }
      for (const entry of entries) {
        const match = /^(100644|100755) [a-f0-9]+ 0\t([\s\S]+)$/.exec(entry)
        if (!match || !wanted.delete(match[2])) exactFiles = false
      }
      if (wanted.size) exactFiles = false
    })
    return exactFiles
  }

  /**
   * Discard every staged and working-tree change (does not delete untracked
   * files that were never staged).
   *
   * `restore --staged .` + `restore .` was not enough on its own: unstaging a
   * staged addition — or the new half of a staged rename — leaves an untracked
   * file behind, and `restore` will not remove it, so those rows survived
   * "Discard All" and had to be cleared one by one from the context menu.
   * `reset --hard` covers them. The verify/retry loop then mops up anything
   * git could not touch on the first pass, typically an asset the game editor
   * still holds an exclusive handle on, and the operation reports a real error
   * instead of silently leaving changes on disk.
   */
  async discardAll(repoPath: string, onProgress?: ProgressCallback): Promise<void> {
    const report = (status: 'running' | 'done' = 'running', detail?: string) =>
      onProgress?.({ id: 'discard-all', label: 'Discarding changes', status, detail })

    const headExists = (await execSafe(['rev-parse', '--verify', 'HEAD'], repoPath)).exitCode === 0

    // `reset --hard` rewrites tracked files through the Git LFS smudge filter,
    // which fetches any object that is not in the local LFS cache. That fetch
    // needs our token — unauthenticated it falls through to the system
    // credential manager, whose stale entry the LFS batch API rejects with
    // "Bad credentials", and every affected file survives the discard.
    const auth = await this.authenticatedArgs(repoPath, [])

    let lastError = ''
    const noteFailure = (res: { stdout: string; stderr: string; exitCode: number }) => {
      if (res.exitCode !== 0) lastError = (res.stderr || res.stdout).trim()
    }

    // ── 1. Undo whatever git left half-finished ──────────────────────────────
    //
    // A conflicted merge is the case that used to make this unusable. Its
    // thirteen thousand staged entries are one operation to git and thirteen
    // thousand separate problems to anything that works file by file, and an
    // unmerged index makes `reset --hard` reconcile every one of them. Asking
    // git to abort its own operation is a single index write.
    const inProgress = await this.inProgressOperation(repoPath)
    if (inProgress) {
      report('running', `Aborting ${inProgress}…`)
      // Aborting a series would also undo the commits it already made. Discarding
      // only concerns uncommitted work, so forget the series and let the reset clean up.
      const gitDir = await this.gitDirOf(repoPath)
      const series = inProgress !== 'merge' && inProgress !== 'rebase' && !!gitDir
        && await fs.promises.access(path.join(gitDir, 'sequencer')).then(() => true, () => false)
      const abort = await execSafe([...auth, inProgress, series ? '--quit' : '--abort'], repoPath)
      // Not fatal on its own: the reset below reaches the same end state, and
      // reporting an abort failure would hide the more useful error from it.
      if (abort.exitCode !== 0) lastError = (abort.stderr || abort.stdout).trim()
    }

    // ── 2. Note what only exists because it was staged ───────────────────────
    //
    // Read after the abort, so it describes the index the reset will act on,
    // and read from the index rather than the working tree — this is the query
    // that replaced the three-minute walk.
    const stagedAdditions = await this.stagedAdditions(repoPath, headExists)

    // ── 3. Reset ─────────────────────────────────────────────────────────────
    report('running', 'Restoring tracked files…')
    if (headExists) {
      // Clears the index, restores tracked files, and drops any remaining
      // merge state — one index rewrite for the whole tree.
      noteFailure(await execSafe([...auth, 'reset', '--hard', 'HEAD'], repoPath))
    } else {
      // No commits yet, so nothing to restore to and `reset --hard` cannot run.
      // Emptying the index turns every staged file into an untracked one, which
      // step 4 then deletes — the same net effect on a staged addition.
      noteFailure(await execSafe(['rm', '-r', '-f', '--cached', '--ignore-unmatch', '--', '.'], repoPath))
    }

    // ── 4. Delete what the reset left on disk ────────────────────────────────
    //
    // Unstaging an addition leaves the file behind as untracked; there is no
    // committed version to restore it from. Untracked files that were never
    // staged are not in this list and are deliberately left alone — the button
    // is offered on that basis and deleting them would be a surprise.
    if (stagedAdditions.length > 0) {
      report('running', `Removing ${stagedAdditions.length} staged addition${stagedAdditions.length === 1 ? '' : 's'}…`)
      for (const rel of stagedAdditions) {
        try {
          await fs.promises.rm(path.join(repoPath, rel), {
            recursive: true, force: true, maxRetries: 3, retryDelay: 100,
          })
        } catch (e) {
          lastError = e instanceof Error ? e.message : String(e)
        }
      }
    }

    // ── 5. Verify only if something complained ───────────────────────────────
    //
    // Git reports what it could not write, so a clean exit needs no proof and
    // the happy path never walks the tree at all. The retry exists for the one
    // failure that recurs here: an asset the Unreal editor still holds open,
    // which fails now and succeeds a moment later.
    if (!lastError) {
      report('done')
      return
    }

    report('running', 'Checking what could not be restored…')
    let leftover = await this.dirtyTrackedPaths(repoPath)
    if (leftover.length === 0) {
      report('done')
      return
    }

    // A git or git-lfs subprocess that died mid-write leaves .git/index.lock
    // behind, and every index write after that fails the same way however many
    // passes are made. Repair what is repairable before trying again.
    await this.recoverForRetry(repoPath, new Error(lastError)).catch(() => false)
    await new Promise(resolve => setTimeout(resolve, 200))

    if (headExists) {
      report('running', `Retrying ${leftover.length} file${leftover.length === 1 ? '' : 's'}…`)
      await runInPathChunks(leftover, c =>
        execSafe([...auth, 'restore', '--', ...c], repoPath).then(noteFailure))
      leftover = await this.dirtyTrackedPaths(repoPath)
    }

    if (leftover.length === 0) {
      report('done')
      return
    }

    report('done')
    const names = leftover.slice(0, 10)
    const more  = leftover.length > names.length ? `\n…and ${leftover.length - names.length} more` : ''
    throw new Error(
      `Could not discard ${leftover.length} file${leftover.length === 1 ? '' : 's'}:\n${names.join('\n')}${more}\n\n` +
      this.discardFailureHint(lastError) +
      (lastError ? `

Git reported:
${lastError}` : '')
    )
  }

  /**
   * Explain why a discard left files behind, based on what git actually said.
   *
   * "Held open by another program" used to be the only explanation offered,
   * and it is the wrong one for the most common failure on an LFS repo:
   * restoring a tracked file runs the smudge filter, which downloads any
   * object missing from the local cache, and a rejected token stops every
   * file dead. Blaming Unreal there sends the user hunting for a lock that
   * does not exist while the real fix is to sign in again.
   */
  private discardFailureHint(lastError: string): string {
    const message = lastError.toLowerCase()

    if (
      message.includes('batch response: bad credentials') ||
      message.includes('batch response: unauthorized') ||
      message.includes('authentication required')
    ) {
      return `Git LFS could not download the original file contents — the remote rejected the credentials. ` +
             `Sign in to GitHub again from the top bar, then discard again.`
    }

    if (message.includes('smudge filter lfs failed') || message.includes('git-lfs filter-process')) {
      return `Git LFS could not restore the original file contents. ` +
             `Check that you are online and that Git LFS is installed. ` +
             `If these files show as modified but you never edited them, an interrupted checkout ` +
             `left LFS pointers on disk — use LFS → Restore file contents, which repairs them ` +
             `from the local cache instead of re-downloading every file.`
    }

    if (this.isStaleIndexLockError(lastError)) {
      return `A Git operation or an interrupted write left index.lock present. ` +
             `Wait for running Git commands to finish, then retry. Lucid Git automatically clears eligible stale locks before retrying once.`
    }

    return `They are usually held open by another program (the Unreal editor, an IDE, or an antivirus scan). ` +
           `Close it and discard again.`
  }

  /** Append a pattern to .gitignore, creating the file if needed. */
  async addToGitignore(repoPath: string, pattern: string): Promise<void> {
    const p = path.join(repoPath, '.gitignore')
    let existing = ''
    try { existing = fs.readFileSync(p, 'utf8') } catch { /* new file */ }
    if (existing.split('\n').map(l => l.trim()).includes(pattern)) return
    const sep = existing && !existing.endsWith('\n') ? '\n' : ''
    fs.writeFileSync(p, existing + sep + pattern + '\n', 'utf8')
  }

  // ── Stash ─────────────────────────────────────────────────────────────────

  async stashList(repoPath: string): Promise<StashEntry[]> {
    const { exitCode, stdout } = await execSafe(
      ['stash', 'list', '--format=%gd\x1f%ci\x1f%H\x1f%P\x1f%gs'],
      repoPath
    )
    if (exitCode !== 0 || !stdout.trim()) return []
    return stdout
      .trim()
      .split('\n')
      .map((line, i) => {
        const [ref, date, hash, parents, ...subjectParts] = line.split('\x1f')
        const subject = subjectParts.join('\x1f')
        const [baseHash, , untrackedHash] = parents.trim().split(' ')
        const branchMatch = subject?.match(/(?:WIP on|On) ([^:]+):/)
        return {
          index:   i,
          ref:     ref?.trim()     ?? `stash@{${i}}`,
          hash,
          baseHash,
          untrackedHash,
          message: subject?.trim() ?? 'stash',
          branch:  branchMatch?.[1] ?? '',
          date:    date?.trim()    ?? '',
        }
      })
  }

  async stashSelectedStaged(repoPath: string, paths: string[], message?: string, phase?: (label: string) => void): Promise<void> {
    if (!paths.length) throw new Error('Select files with staged changes first.')
    const head = (await exec(['rev-parse', '--verify', 'HEAD'], repoPath)).stdout.trim()
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lucid-staged-stash-'))
    try {
      phase?.('Checking selected staged changes')
      const changes = await this.statusPaths(repoPath, paths)
      const hasWorktreeChanges = new Set(changes.filter(file => file.workingStatus.trim()).map(file => file.path))
      const indexEnv = { GIT_INDEX_FILE: path.join(dir, 'index') }
      const withIndex = (args: string[]) => execWithStdin(args, repoPath, '', indexEnv)
      await withIndex(['read-tree', head])
      const patches: { file: string; paths: string[]; dirty: boolean }[] = []
      const selected = [...new Set(paths)]
      for (const dirty of [false, true]) {
        await runInPathChunks(selected.filter(file => hasWorktreeChanges.has(file) === dirty), async chunk => {
          const file = path.join(dir, `selected-${patches.length}.patch`)
          const diff = ['--literal-pathspecs', 'diff', '--cached', '--no-renames', '--no-ext-diff', '--no-textconv']
          await exec([...diff, '--binary', '--src-prefix=a/', '--dst-prefix=b/', `--output=${file}`, head, '--', ...chunk], repoPath)
          if (!(await fs.promises.stat(file)).size) return
          const stats = await exec(['apply', '--numstat', '-z', file], repoPath)
          const changed = parseNumstat(stats.stdout).map(entry => entry.path)
          if (changed.some(name => !chunk.includes(name))) throw new Error('Select individual staged files to stash.')
          await withIndex(['apply', '--cached', '--whitespace=nowarn', file])
          if (dirty) {
            try {
              await exec(['apply', '--reverse', '--check', '--whitespace=nowarn', file], repoPath)
            } catch (error) {
              throw new Error(`Git could not separate the staged and unstaged edits. No stash was created. ${String(error)}`)
            }
          }
          patches.push({ file, paths: changed, dirty })
        })
      }
      if (!patches.length) throw new Error('The selected files no longer have staged changes.')

      // Native --staged can capture unrelated index entries even with a pathspec.
      // Build the standard two-parent stash using only the selected index delta.
      const tree = (await withIndex(['write-tree'])).stdout.trim()
      const subject = message?.trim() || 'Selected staged changes'
      const index = (await exec(['commit-tree', tree, '-p', head, '-m', 'Selected staged index'], repoPath)).stdout.trim()
      const stash = (await exec(['commit-tree', tree, '-p', head, '-p', index, '-m', subject], repoPath)).stdout.trim()
      for (const patch of patches) {
        await exec(['--literal-pathspecs', 'diff', '--cached', '--quiet', tree, '--', ...patch.paths], repoPath)
      }
      const clean = patches.filter(patch => !patch.dirty).flatMap(patch => patch.paths)
      if ((await this.statusPaths(repoPath, clean)).some(file => file.workingStatus.trim()) ||
          (await exec(['rev-parse', '--verify', 'HEAD'], repoPath)).stdout.trim() !== head) {
        throw new Error('The selected files or current commit changed while preparing the stash. Review the selection and try again.')
      }
      phase?.('Saving selected staged changes')
      await exec(['stash', 'store', '-m', subject, stash], repoPath)
      phase?.('Removing saved staged changes')
      try {
        if (clean.length) {
          const auth = await this.authenticatedArgs(repoPath, [])
          const input = clean.map(file => `:(literal)${file}\0`).join('')
          await execWithStdin(
            [...auth, 'restore', `--source=${head}`, '--staged', '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'],
            repoPath, input,
          )
        }
        for (const patch of patches.filter(patch => patch.dirty)) {
          await exec(['apply', '--reverse', '--whitespace=nowarn', patch.file], repoPath)
          await exec(['apply', '--cached', '--reverse', '--whitespace=nowarn', patch.file], repoPath)
        }
      } catch (error) {
        throw new Error(`Stash was saved as ${stash}, but cleanup failed. Review the stash before retrying. ${String(error)}`)
      }
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  async stashSave(repoPath: string, message?: string, paths?: string[], phase?: (label: string) => void): Promise<void> {
    // A failed stash can already have created its checkpoint. Never repeat that
    // operation blindly, including when Git reports only "could not write index".
    const stashRef = async () => {
      const result = await execSafe(['rev-parse', '--verify', '--quiet', 'refs/stash'], repoPath)
      if (result.exitCode !== 0 && result.exitCode !== 1) throw new Error(result.stderr || 'Unable to inspect the stash checkpoint.')
      return result.stdout.trim()
    }
    // Another tool may have unstaged these files.
    await this.keepIndexSizes(repoPath)
    phase?.('Checking stash checkpoint')
    const previous = await stashRef()
    const save = async (run: () => Promise<unknown>) => {
      try { await run() }
      catch (error) {
        const explicitLock = this.isStaleIndexLockError(error)
        const indexWrite = /\bcould not write index\b/i.test(String(error))
        if (!explicitLock && !indexWrite) throw error
        if (await stashRef() !== previous) {
          throw new Error(`Stash was saved, but cleanup failed. Review the latest stash before retrying. ${String(error)}`)
        }
        // The generic error also covers disk/permissions/index damage. Only
        // use lock recovery when there is actually a lock to recover.
        if (!explicitLock && !await this.getIndexLockInfo(repoPath)) throw error
        if (!await this.clearStaleIndexLock(repoPath)) throw error
        if (await stashRef() !== previous) throw new Error('The stash changed during lock recovery. Review the latest stash before retrying.')
        phase?.('Retrying after index recovery')
        await run() // One bounded retry; a second failure is returned unchanged.
      }
    }
    const args = ['stash', 'push']
    if (message?.trim()) args.push('-m', message.trim())
    if (paths?.length) {
      args.push('--pathspec-from-file=-', '--pathspec-file-nul')
      const input = paths.map(p => ':(literal)' + p).join('\0') + '\0'
      const selected = new Set(paths)
      phase?.('Checking selected files')
      const changes = await this.statusPaths(repoPath, paths)
      const untracked = changes.filter(file => selected.has(file.path) && file.indexStatus === '?').map(file => file.path)
      // Keep directory selections and ambiguous cases on the native path.
      const tracked = new Set(changes.filter(f => f.indexStatus !== '?').map(f => f.path))
      if (changes.some(f => f.indexStatus === '?') || paths.some(p => !tracked.has(p))) args.push('--include-untracked')
      phase?.('Saving selected changes')
      try {
        await save(() => execWithStdin(args, repoPath, input))
      } catch (error) {
        // Bundled Windows Git accepts stdin but expands paths again during its
        // cleanup. It has already saved ONE complete stash before that fails.
        // Finish only this known failure, after proving a new checkpoint exists.
        if (!/cannot spawn git: Filename too long/i.test(String(error))) throw error
        const saved = (await exec(['rev-parse', '--verify', 'refs/stash'], repoPath)).stdout.trim()
        if (saved === previous) throw error
        phase?.('Restoring saved paths')
        const isUntracked = new Set(untracked)
        const tracked = paths.filter(p => !isUntracked.has(p))
        if (tracked.length) {
          const scoped = await canScopeCheckout(repoPath).catch(() => false) && await this.canScopeDiscardPermissions(repoPath, tracked)
          const auth = await this.authenticatedArgs(repoPath, [])
          const options = scoped ? ['-c', 'lfs.setlockablereadonly=false'] : []
          try {
            await execWithStdin(
              [...auth, ...options, 'restore', '--source=HEAD', '--staged', '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'],
              repoPath, tracked.map(p => ':(literal)' + p).join('\0') + '\0',
            )
          } finally {
            if (scoped) await reconcilePermissions(repoPath, tracked)
          }
        }
        for (const file of untracked) {
          const savedBlob = (await exec(['rev-parse', `${saved}^3:${file}`], repoPath)).stdout.trim()
          const workingBlob = (await exec(['hash-object', '--', file], repoPath)).stdout.trim()
          if (savedBlob !== workingBlob) throw new Error(`Stash saved as ${saved}; ${file} changed during cleanup and was kept. Review the stash before retrying.`)
          // file came from Git status under this repository; reject traversal.
          const absolute = path.resolve(repoPath, file)
          if (!absolute.startsWith(path.resolve(repoPath) + path.sep)) throw new Error('Invalid stash cleanup path')
          await fs.promises.unlink(absolute)
        }
      }
    } else {
      // A tracked-only push avoids Git's repeated walks for saving and cleaning
      // untracked files. A stale positive merely takes the conservative path.
      phase?.('Checking for untracked files')
      const hasUntracked = this.lastUntrackedRepo === repoPath || await execSafe(
        ['ls-files', '-z', '--others', '--exclude-standard', '--directory', '--no-empty-directory'], repoPath,
      ).then(result => result.exitCode !== 0 || result.stdout.length > 0, () => true)
      if (hasUntracked) args.push('--include-untracked')
      phase?.(hasUntracked ? 'Saving tracked and untracked changes' : 'Saving tracked changes')
      await save(() => exec(args, repoPath))
      if (this.lastUntrackedRepo === repoPath) this.lastUntrackedRepo = undefined
    }
  }

  async stashPop(repoPath: string, ref: string): Promise<void> {
    try { await exec(['stash', 'pop', '--quiet', ref], repoPath) }
    finally { await this.keepIndexSizes(repoPath) }
  }

  async stashApply(repoPath: string, ref: string): Promise<void> {
    try { await exec(['stash', 'apply', '--quiet', ref], repoPath) }
    finally { await this.keepIndexSizes(repoPath) }
  }

  async stashDrop(repoPath: string, ref: string): Promise<void> {
    await exec(['stash', 'drop', ref], repoPath)
  }

  /** List the files captured by a stash entry, with their change status. */
  async stashShowFiles(
    repoPath: string,
    ref: string,
  ): Promise<Array<{ status: string; path: string; oldPath?: string; untracked?: boolean }>> {
    const { stdout } = await exec(['stash', 'show', '--include-untracked', '--name-status', '-z', ref], repoPath)
    const files = parseNameStatus(stdout)
    if (!files.some(file => file.status === 'A')) return files

    const untracked = await exec(['stash', 'show', '--only-untracked', '--name-only', '-z', ref], repoPath)
    const untrackedPaths = new Set(nulPaths(untracked.stdout))
    return files.map(file => file.status === 'A' && untrackedPaths.has(file.path) ? { ...file, untracked: true } : file)
  }

  /**
   * Old/new content of a single file inside a stash, for the Monaco diff
   * viewer. "old" is the parent commit's version; "new" is what the stash
   * captured.
   */
  async stashFileDiff(repoPath: string, ref: string, filePath: string): Promise<DiffContent> {
    const isBinary = BINARY_EXTS.has(path.extname(filePath).toLowerCase())
    const language = langFromPath(filePath)
    if (isBinary) return { oldContent: '', newContent: '', isBinary: true, language }

    const parentRes = await execSafe(['show', `${ref}^:${filePath}`], repoPath)
    const stashRes  = await execSafe(['show', `${ref}:${filePath}`],  repoPath)
    return {
      oldContent: parentRes.exitCode === 0 ? parentRes.stdout : '',
      newContent: stashRes.exitCode === 0  ? stashRes.stdout  : '',
      isBinary:   false,
      language,
    }
  }

  /** Switch to an existing branch. */
  async checkout(repoPath: string, branch: string, progress?: ProgressCallback): Promise<void> {
    // A git-lfs lock-cache failure surfaces *after* git has already moved HEAD,
    // so recovery must first ask whether the switch happened rather than blindly
    // re-running — `checkout --track -b` would then fail with "branch already
    // exists" and turn a recoverable hiccup into a hard stop.
    const checkout = async (args: string[], options: string[] = []) => this.runWithLfsRecovery(
      repoPath,
      await this.authenticatedArgs(repoPath, [...options, ...args]),
      {
        alreadyDone: async () => (await this.currentBranch(repoPath)) === branch,
        // If the branch was created before git-lfs failed, the plain switch is
        // the idempotent form. If it was not, the original command is still
        // the right one to repeat.
        retryArgs: async () => {
          const exists = (await this.refNames(repoPath, 'refs/heads/')).includes(branch)
          return this.authenticatedArgs(repoPath, exists ? ['checkout', branch] : args)
        },
      },
    )

    // Match against the ref store rather than `rev-parse --verify`, which
    // resolves through the filesystem and so confirms any casing of a name
    // that exists on disk.
    const locals = await this.refNames(repoPath, 'refs/heads/')
    if (locals.includes(branch)) {
      await switchWithPermissions(repoPath, 'refs/heads/' + branch, options => checkout(['checkout', branch], options), progress)
      return
    }

    // A local branch differing only by case is the same ref file. Git would
    // "succeed" here and point HEAD at a name the ref store does not hold:
    // the branch list loses its current marker, upstream tracking drops, and
    // commits meant for one branch land on the other.
    const localClash = this.caseVariantOf(branch, locals)
    if (localClash) {
      throw new Error(
        `Cannot switch to "${branch}": local branch "${localClash}" differs only by letter case. ` +
        `Git stores both as the same ref on Windows and macOS, so switching would move commits ` +
        `onto the wrong branch. Rename "${localClash}" first, or delete it and check this one out fresh.`
      )
    }

    const remoteRef = `origin/${branch}`
    const remotes = await this.refNames(repoPath, 'refs/remotes/origin/')
    if (remotes.includes(remoteRef)) {
      await switchWithPermissions(repoPath, 'refs/remotes/' + remoteRef, options => checkout(['checkout', '--track', '-b', branch, remoteRef], options), progress)
      return
    }

    await checkout(['checkout', branch])
  }

  /**
   * Dry-run merge: the files that would actually conflict. Nothing is checked
   * out, no index is written, no lock is taken.
   *
   * This used to approximate the answer — any path changed on both sides since
   * the merge base was reported as a conflict. On a project of binary assets
   * that approximation is usually right, because two edits to one `.uasset`
   * genuinely cannot merge. It is wrong in both directions elsewhere, and both
   * are covered by tests: two people editing different lines of one text file
   * merge cleanly yet were reported as conflicting, and a file both sides
   * renamed to different names conflicts for real but shares no path between
   * the two diffs, so it was reported as no conflict at all.
   *
   * `merge-tree --write-tree` (Git 2.38) runs the merge in memory instead, so
   * this now reports git's own outcome — including the rename, directory/file
   * and add/add cases the path intersection could never see — and labels each
   * conflict the way git classified it rather than guessing from the file
   * extension.
   */
  async mergePreview(repoPath: string, targetBranch: string, baseBranch?: string): Promise<ConflictPreviewFile[]> {
    const targetRef = await this.resolveBranchRef(repoPath, targetBranch)
    // "Ours" side: an explicit base branch (e.g. a PR's base branch) when one
    // is given, otherwise the working tree's current branch (HEAD). Passing a
    // base branch keeps the preview correct even when the user is checked out
    // on an unrelated branch.
    const ourRef = baseBranch ? await this.resolveBranchRef(repoPath, baseBranch) : 'HEAD'

    // Checked first purely for the error message: merge-tree also fails on
    // unrelated histories, but only says the merge could not be computed.
    const baseRes = await execSafe(['merge-base', ourRef, targetRef], repoPath)
    if (baseRes.exitCode !== 0) throw new Error(`Could not find merge base with "${targetBranch}"`)

    const mergeRes = await execSafe(
      ['merge-tree', '--write-tree', '-z', '--name-only', ourRef, targetRef],
      repoPath,
    )
    const report = parseMergeTree(mergeRes.stdout)
    if (!report) {
      // Exit 1 means "conflicts" and "bad ref" alike, so the absence of a tree
      // on stdout is what distinguishes a failure from a conflicted merge.
      const detail = (mergeRes.stderr || mergeRes.stdout).trim().split('\n')[0] ?? ''
      throw new Error(`Could not compute a merge with "${targetBranch}"${detail ? `: ${detail}` : ''}`)
    }

    const UE_EXTS = new Set(['.uasset', '.umap', '.udk', '.ubulk', '.uexp', '.ucas'])
    const ourLabel = baseBranch ?? await this.currentBranch(repoPath)

    const conflicts: ConflictPreviewFile[] = []
    for (const filePath of report.conflicts) {
      const ext = path.extname(filePath).toLowerCase()
      const type: ConflictPreviewFile['type'] = UE_EXTS.has(ext) ? 'ue-asset'
        : BINARY_EXTS.has(ext) ? 'binary' : 'text'

      const [oursInfo, theirsInfo] = await Promise.all([
        this._contributorInfo(repoPath, filePath, ourRef, ourLabel),
        this._contributorInfo(repoPath, filePath, targetRef, targetBranch),
      ])

      conflicts.push({
        path: filePath,
        type,
        conflictType: conflictKindFrom(report.kindsByPath.get(filePath), filePath),
        ours: oursInfo,
        theirs: theirsInfo,
      })
    }

    return conflicts
  }

  private async _contributorInfo(
    repoPath: string, filePath: string, ref: string, branch: string
  ): Promise<ContributorInfo> {
    const SEP = '\x1f'
    const [logRes, sizeRes] = await Promise.all([
      execSafe(['log', '-1', `--format=%an${SEP}%ae${SEP}%aI${SEP}%s`, ref, '--', filePath], repoPath),
      execSafe(['cat-file', '-s', `${ref}:${filePath}`], repoPath),
    ])
    const parts = logRes.stdout.trim().split(SEP)
    return {
      branch,
      lastContributor: { name: parts[0] ?? '', email: parts[1] ?? '' },
      lastEditedAt:    parts[2] ?? new Date().toISOString(),
      lastCommitMessage: parts[3]?.trim() ?? '',
      sizeBytes: sizeRes.exitCode === 0 ? (parseInt(sizeRes.stdout.trim(), 10) || 0) : 0,
    }
  }

  /** Merge targetBranch into HEAD. Throws if there are conflicts.
   *  Uses --no-ff to always create a merge commit, matching GitHub Desktop's
   *  default and the GitHub PR UI's "Create a merge commit" option. */
  async merge(repoPath: string, targetBranch: string, onProgress?: ProgressCallback): Promise<void> {
    const targetRef = await this.resolveBranchRef(repoPath, targetBranch)
    // As in updateFromMain: Git reports checkout counts only above verbosity 2.
    const args = onProgress ? ['-c', 'merge.verbosity=3', 'merge', '--no-ff', '--progress', targetRef] : ['merge', '--no-ff', targetRef]
    await guardedMergeOperation(repoPath, `merge ${targetRef}`, async () =>
      this.runWithLfsRecovery(repoPath, await this.authenticatedArgs(repoPath, args), {}, onProgress))
  }


  async getMergeConflictText(repoPath: string, filePath: string): Promise<{ ours: string; theirs: string }> {
    const oursRes = await execSafe(['show', `:2:${filePath}`], repoPath)
    const theirsRes = await execSafe(['show', `:3:${filePath}`], repoPath)
    return { ours: oursRes.stdout ?? '', theirs: theirsRes.stdout ?? '' }
  }

  async resolveMergeConflictText(repoPath: string, filePath: string, choice: 'ours' | 'theirs'): Promise<void> {
    logService.info('git.merge-safety', `Merge resolution requested: ${JSON.stringify({ repo: repoPath, filePath, choice })}`)
    const stage = choice === 'ours' ? '2' : '3'
    const stageRes = await execSafe(['ls-files', '-u', '--', filePath], repoPath)

    // The checkout immediately before these also writes the index, and a
    // git-lfs filter that dies during it leaves index.lock behind — so the
    // add/rm that follow need the same recovery, not a bare exec. Both are
    // idempotent, so re-running once the lock is cleared is safe.
    const stageResolved = () => this.runWithLfsRecovery(repoPath, ['add', '--', filePath])
    const removeResolved = () => this.runWithLfsRecovery(repoPath, ['rm', '-f', '--ignore-unmatch', '--', filePath], {
      alreadyDone: async () =>
        (await execSafe(['ls-files', '--error-unmatch', '--', filePath], repoPath)).exitCode !== 0,
    })

    // No unmerged stages: git auto-resolved this file (often a binary with a
    // `merge=ours` driver). Override by checking out the requested side from
    // the explicit ref. HEAD already holds our pre-merge version; MERGE_HEAD
    // (or the commit being picked, reverted or rebased) holds theirs. This lets
    // the user reverse git's auto-pick, and lets a resolution be retried after
    // a partial failure.
    if (!stageRes.stdout.trim()) {
      let incomingRef: string | null = await this.hasRef(repoPath, 'MERGE_HEAD') ? 'MERGE_HEAD' : null
      if (!incomingRef) {
        const paused = await this.pausedOperation(repoPath)
        if (paused?.head) incomingRef = paused.kind === 'revert' ? paused.head + '^' : paused.head
      }
      const ref = choice === 'ours' ? 'HEAD' : incomingRef

      // Without a merge or cherry-pick there is no ref to read "theirs"
      // from — a stash apply leaves conflicts but no such ref. Treating that
      // as "the chosen side deleted the file" would delete a file the user
      // asked to keep, so refuse instead. Files with real stages never reach
      // here; this branch is only for ones git already auto-resolved.
      if (!ref) {
        throw new Error(
          `Cannot take the incoming version of ${filePath}: it was already resolved and there is no `
          + `merge in progress to recover the other side from. Keep the current version, or re-apply `
          + `the change that conflicted.`,
        )
      }

      const showRes = await execSafe(['cat-file', '-e', `${ref}:${filePath}`], repoPath)
      if (showRes.exitCode !== 0) {
        // The chosen side deleted the file — remove it from the index/worktree.
        await removeResolved()
        return
      }
      await this.runWithLfsRecovery(
        repoPath,
        await this.authenticatedArgs(repoPath, ['checkout', ref, '--', filePath]),
      )
      await stageResolved()
      return
    }

    const hasChosenVersion = stageRes.stdout
      .split('\n')
      .some(line => line.trim().split(/\s+/)[2] === stage)

    if (hasChosenVersion) {
      await this.runWithLfsRecovery(
        repoPath,
        await this.authenticatedArgs(repoPath, ['checkout', choice === 'theirs' ? '--theirs' : '--ours', '--', filePath]),
      )
      await stageResolved()
      return
    }

    // The selected side deleted the file in a delete/modify conflict.
    await removeResolved()
  }

  async continueMerge(repoPath: string, targetBranch: string): Promise<void> {
    const unresolvedFiles = await this.unmergedPaths(repoPath)
    if (unresolvedFiles.length > 0) {
      throw new Error(`Resolve all merge conflicts before finalizing:\n${unresolvedFiles.join('\n')}`)
    }

    // Conflicts from a stash apply have no MERGE_HEAD and nothing to conclude:
    // resolving each file already staged the chosen side, and the result
    // belongs in the working tree as uncommitted work. Committing here would
    // silently turn an applied stash into a commit nobody asked for.
    const state = await this.mergeInProgress(repoPath)
    if (state === null || state.kind === 'conflict') return

    // Use git's prepared MERGE_MSG (matches GitHub Desktop's "Merge branch
    // 'X' into Y" format). The fallback only fires if MERGE_MSG is missing.
    // Recovery-wrapped: this is the write that finalizes a conflict resolution,
    // so it lands right after the checkout/add pair most likely to have left an
    // orphaned index.lock behind.
    await guardedMergeCommit(repoPath, () => this.runWithLfsRecovery(repoPath, ['commit', '--no-edit'], {
      retryArgs: async () => {
        await assertSafeMergeCommit(repoPath)
        return ['commit', '--no-edit']
      },
    }).catch(async (error) => {
      if (!/empty commit message|no commit message/i.test(String(error))) throw error
      await assertSafeMergeCommit(repoPath)
      const branchLabel = targetBranch.replace(/^origin\//, '')
      await exec(['commit', '-m', `Merge branch '${branchLabel}'`], repoPath)
    }))
  }

  /** True when `ref` resolves in this repository. */
  private async hasRef(repoPath: string, ref: string): Promise<boolean> {
    return (await execSafe(['rev-parse', '--verify', '--quiet', ref], repoPath)).exitCode === 0
  }

  async abortMerge(repoPath: string): Promise<void> {
    // `merge --abort` needs a merge. Conflicts from a stash apply have none,
    // and git's own error for that ("no merge to abort") tells the user
    // nothing about the state they are actually in.
    if (!(await this.hasRef(repoPath, 'MERGE_HEAD'))) {
      throw new Error(
        'There is no merge to abort. These conflicts came from applying changes into the working '
        + 'tree, so resolve each file instead — or use Discard All to return the branch to its '
        + 'last commit.',
      )
    }
    let res = await execSafe(['merge', '--abort'], repoPath)
    // Abort rewrites the index too, so it can hit the same orphaned lock that
    // broke the merge. Reuse the bounded, heuristic lock recovery once.
    const lockText = `${res.stderr}\n${res.stdout}`
    if (res.exitCode !== 0 && this.isStaleIndexLockError(lockText) && await this.clearStaleIndexLock(repoPath)) {
      res = await execSafe(['merge', '--abort'], repoPath)
    }
    if (res.exitCode !== 0) {
      const detail = res.stderr || res.stdout || 'No merge is currently in progress.'
      logService.error('git.merge-safety', `Abort merge failed in ${repoPath}: ${detail.slice(0, 1500)}`)
      try { logFailureContext('git.merge-safety', repoPath, 'Abort merge failed') } catch { /* diagnostics must never change the outcome */ }
      if (isMergeWriteFailure(detail)) {
        throw new Error(
          `The merge could not be aborted because Git could not write the index. Close Unreal Editor, other Git clients and `
          + `antivirus scans of this folder, then use Index Recovery → Check tasks and lock, and abort again. Git said: ${detail}`,
        )
      }
      throw new Error(detail)
    }
    await clearMergeGuardAfterAbort(repoPath)
  }

  /**
   * Abort a merge that failed during Update from main so the caller can run the
   * update again. Refuses anything else: a conflict being resolved by hand, or a
   * merge this app did not start, must not be aborted behind the user's back.
   */
  async abortMergeForRetry(repoPath: string): Promise<void> {
    const operation = await mergeBlockedOperation(repoPath)
    if (operation !== 'update-from-main') {
      throw new Error('Only a failed Update from main can be retried automatically. Abort the merge, then start the operation again.')
    }
    logService.info('git.merge-safety', `Abort and retry requested for a blocked update-from-main in ${repoPath}`)
    const incoming = (await execSafe(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], repoPath)).stdout.trim()
    await this.abortMerge(repoPath)
    if (incoming) await this.discardFailedMergeArtifacts(repoPath, incoming)
  }

  /** Split paths into groups whose joined length stays under a safe command-line size. */
  private chunkPaths(paths: string[], maxChars: number): string[][] {
    const chunks: string[][] = [[]]
    let size = 0
    for (const p of paths) {
      if (size + p.length + 1 > maxChars && chunks[chunks.length - 1].length) { chunks.push([]); size = 0 }
      chunks[chunks.length - 1].push(p); size += p.length + 1
    }
    return chunks
  }

  /**
   * A merge that failed while writing leaves incoming files in the working tree
   * with no index entry to explain them. After the abort they look like local
   * edits and make the retry stop with "local changes would be overwritten".
   * Remove only files whose content is byte-identical (same blob) to the
   * incoming commit's version — nothing a user wrote can match — and leave
   * everything else for the normal overlap check. Best effort; never throws.
   */
  private async discardFailedMergeArtifacts(repoPath: string, incoming: string): Promise<void> {
    const MAX_ARG_CHARS = 20_000
    const MAX_PATHS = 20_000
    try {
      const base = await execSafe(['merge-base', 'HEAD', incoming], repoPath)
      if (base.exitCode !== 0 || !base.stdout.trim()) return
      const diff = await execSafe(['diff', '--name-only', '-z', '--no-renames', '--diff-filter=d', base.stdout.trim(), incoming, '--'], repoPath)
      if (diff.exitCode !== 0) return
      const paths = nulPaths(diff.stdout).filter(p => !/[\r\n]/.test(p))
      if (!paths.length) return
      if (paths.length > MAX_PATHS) {
        logService.warn('git.merge-safety', `Skipped cleanup of failed-merge leftovers in ${repoPath}: ${paths.length} incoming files exceeds ${MAX_PATHS}.`)
        return
      }
      // Pathspec-limited metadata queries only: no repository-wide status scan.
      const untracked = new Set<string>(), modified = new Set<string>()
      for (const chunk of this.chunkPaths(paths, MAX_ARG_CHARS)) {
        const others = await execSafe(['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--', ...chunk], repoPath)
        if (others.exitCode === 0) for (const p of nulPaths(others.stdout)) untracked.add(p)
        const dirty = await execSafe(['--literal-pathspecs', 'diff', '--name-only', '-z', '--', ...chunk], repoPath)
        if (dirty.exitCode === 0) for (const p of nulPaths(dirty.stdout)) modified.add(p)
      }
      const candidates = [...untracked, ...modified]
      if (!candidates.length) return
      const wanted = new Map<string, string>()
      for (const chunk of this.chunkPaths(candidates, MAX_ARG_CHARS)) {
        const tree = await execSafe(['--literal-pathspecs', 'ls-tree', '-r', '-z', incoming, '--', ...chunk], repoPath)
        if (tree.exitCode !== 0) continue
        for (const entry of tree.stdout.split('\0')) {
          const tab = entry.indexOf('\t')
          if (tab > 0) wanted.set(entry.slice(tab + 1), entry.slice(0, tab).split(' ')[2])
        }
      }
      const toHash = candidates.filter(p => wanted.has(p))
      if (!toHash.length) return
      const hashed = (await execWithStdin(['hash-object', '--stdin-paths'], repoPath, toHash.join('\n') + '\n')).stdout.split('\n').filter(Boolean)
      if (hashed.length !== toHash.length) return
      const same = toHash.filter((p, i) => hashed[i] === wanted.get(p))
      const removeUntracked = same.filter(p => untracked.has(p))
      const restoreModified = same.filter(p => modified.has(p))
      for (const p of removeUntracked) await fs.promises.rm(path.join(repoPath, p), { force: true })
      if (restoreModified.length) {
        await execWithStdin(['--literal-pathspecs', 'restore', '--source=HEAD', '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'], repoPath, restoreModified.join('\0') + '\0')
      }
      logService.info('git.merge-safety', `Cleaned failed-merge leftovers in ${repoPath}: removed ${removeUntracked.length} untracked and restored ${restoreModified.length} modified file(s) identical to ${incoming}; ${candidates.length - same.length} differing file(s) were left alone.`)
    } catch (error) {
      logService.warn('git.merge-safety', `Could not clean failed-merge leftovers in ${repoPath}; the retry may ask you to stash overlapping files: ${String(error).slice(0, 1500)}`)
    }
  }

  /**
   * Download the LFS objects the incoming merge will need before Git starts
   * rewriting the index. Otherwise smudge downloads happen mid-merge, holding
   * the index open for minutes where antivirus or another client can interfere.
   * Best effort: a failure here only means the merge downloads them itself.
   */
  private async prefetchIncomingLfs(repoPath: string, ref: string, auth: string[], onProgress?: ProgressCallback): Promise<void> {
    const MAX_ARG_CHARS = 20_000
    const MAX_CHUNKS = 40
    try {
      const base = await execSafe(['merge-base', 'HEAD', ref], repoPath)
      if (base.exitCode !== 0 || !base.stdout.trim()) return
      // -G on the pointer's oid line selects only changed LFS pointers; this
      // reads incoming blobs but never scans the working tree or LFS payloads.
      const diff = await execSafe(['diff', '--name-only', '-z', '--no-renames', '--diff-filter=d', '-G^oid sha256:', base.stdout.trim(), ref, '--'], repoPath)
      if (diff.exitCode !== 0) return
      // --include is comma separated and gitignore-style; leave awkward names
      // to the merge itself rather than fetching the wrong thing.
      const paths = nulPaths(diff.stdout).filter(p => !/[,*?[\]\\!#]/.test(p))
      if (!paths.length) return
      const chunks = this.chunkPaths(paths, MAX_ARG_CHARS)
      if (chunks.length > MAX_CHUNKS) {
        logService.warn('git.lfs-prefetch', `Skipped LFS prefetch for ${ref} in ${repoPath}: ${paths.length} files need ${chunks.length} batches.`)
        return
      }
      onProgress?.({ id: 'stage', label: `Downloading ${paths.length} incoming large file${paths.length === 1 ? '' : 's'}`, status: 'running' })
      for (const chunk of chunks) {
        await this.withRemote(repoPath, () => execWithProgress([...auth, 'lfs', 'fetch', `--include=${chunk.join(',')}`, 'origin', ref], repoPath, onProgress))
      }
      logService.info('git.lfs-prefetch', `Prefetched LFS objects for ${paths.length} incoming file(s) from ${ref} in ${repoPath}`)
    } catch (error) {
      logService.warn('git.lfs-prefetch', `LFS prefetch for ${ref} in ${repoPath} failed; the merge will download what it needs: ${String(error).slice(0, 1500)}`)
    }
  }

  /**
   * Returns the in-progress merge state, or null if no merge is active.
   * - mergeHead: the commit being merged into HEAD
   * - mergedBranch: best-guess branch name for that commit (refs/heads/X if a
   *   branch points at it, otherwise the short SHA)
   * - unresolvedFiles: paths still listed by git status as unmerged (UU/AU/UD/...)
   * - autoResolvedFiles: paths that git auto-resolved as part of this merge but
   *   that the caller may want to confirm (currently empty — we report only
   *   files needing user input).
   */
  async mergeInProgress(repoPath: string): Promise<{
    kind: 'merge' | 'conflict'
    mergeHead: string | null
    mergedBranch: string
    unresolvedFiles: string[]
    blockingReason?: string
    /** Set when the blocked merge came from Update from main and can be aborted and re-run in one step. */
    retryOperation?: 'update-from-main'
  } | null> {
    const gitDirRes = await execSafe(['rev-parse', '--git-dir'], repoPath)
    if (gitDirRes.exitCode !== 0) return null
    const gitDir = path.resolve(repoPath, gitDirRes.stdout.trim())

    let mergeHead: string | null = null
    try {
      const raw = await fs.promises.readFile(path.join(gitDir, 'MERGE_HEAD'), 'utf8')
      mergeHead = raw.trim().split(/\s+/)[0] || null
    } catch {
      // No merge in progress. There may still be conflicts — see below.
    }

    const unresolvedFiles = await this.unmergedPaths(repoPath)

    // A conflict does not imply a merge. `git stash apply` merges the stashed
    // changes into the working tree and can conflict exactly as a merge does —
    // the same unmerged stages, the same resolution — but it writes no
    // MERGE_HEAD. Keyed off MERGE_HEAD alone, the resolver never opened for it
    // and the user was handed a raw "CONFLICT (content)" dump with nowhere to
    // go. A cherry-pick or revert left mid-flight has the same shape.
    if (!mergeHead) {
      if (unresolvedFiles.length === 0) return null
      return { kind: 'conflict', mergeHead: null, mergedBranch: 'the incoming changes', unresolvedFiles }
    }

    const branchRes = await execSafe(['for-each-ref', '--points-at', mergeHead, '--format=%(refname:short)', 'refs/heads/', 'refs/remotes/'], repoPath)
    const mergedBranch = branchRes.stdout.trim().split('\n').filter(Boolean)[0] ?? mergeHead.slice(0, 7)

    const blockingReason = await mergeBlockingReason(repoPath)
    if (blockingReason) void logLeftoverBlockedMerge(repoPath, 'detected')
    const retryOperation = blockingReason && (await mergeBlockedOperation(repoPath)) === 'update-from-main' ? 'update-from-main' as const : undefined
    return { kind: 'merge', mergeHead, mergedBranch, unresolvedFiles, blockingReason, retryOperation }
  }

  /**
   * Build ConflictPreviewFile records for every unmerged file in an in-progress
   * merge. Used when the UI is recovering from a failed `merge` / `pull` /
   * `updateFromMain` and needs to show conflicts without re-running the merge.
   *
   * Also surfaces *auto-resolved* binary files — files modified on both sides
   * since the merge base where git silently picked a side (typically because
   * of a `merge=ours` driver or LFS smudge merging). These never appear in
   * `git diff --diff-filter=U`, but the user almost always wants to review
   * which side won and possibly override it. Marked with `autoResolved: true`.
   */
  async listInProgressConflicts(repoPath: string): Promise<ConflictPreviewFile[]> {
    const merge = await this.mergeInProgress(repoPath)
    if (!merge) return []
    const unresolved = await this._buildConflictPreviews(repoPath, merge.unresolvedFiles, 'MERGE_HEAD', merge.mergedBranch)
    const autoResolved = await this._findAutoResolvedBinaryFiles(repoPath, merge.unresolvedFiles, merge.mergedBranch)
    return [...unresolved, ...autoResolved]
  }

  /**
   * Find binary/UE-asset files modified on both sides of an in-progress merge
   * that git auto-resolved (no stages in the index). Returns ConflictPreviewFile
   * records flagged `autoResolved` so the UI can offer a manual override.
   */
  private async _findAutoResolvedBinaryFiles(
    repoPath: string,
    unresolvedFiles: string[],
    mergedBranch: string,
  ): Promise<ConflictPreviewFile[]> {
    const baseRes = await execSafe(['merge-base', 'HEAD', 'MERGE_HEAD'], repoPath)
    if (baseRes.exitCode !== 0) return []
    const base = baseRes.stdout.trim()
    if (!base) return []

    const [oursRes, theirsRes] = await Promise.all([
      execSafe(['diff', '--name-only', '-z', base, 'HEAD'], repoPath),
      execSafe(['diff', '--name-only', '-z', base, 'MERGE_HEAD'], repoPath),
    ])

    const oursChanged = new Set(nulPaths(oursRes.stdout))
    const theirsChanged = nulPaths(theirsRes.stdout)
    const unresolvedSet = new Set(unresolvedFiles)

    // Both-sides-modified binaries that aren't already in the unresolved list.
    const candidates = theirsChanged.filter(f =>
      oursChanged.has(f) &&
      !unresolvedSet.has(f) &&
      BINARY_EXTS.has(path.extname(f).toLowerCase())
    )

    if (candidates.length === 0) return []
    const previews = await this._buildConflictPreviews(repoPath, candidates, 'MERGE_HEAD', mergedBranch)
    return previews.map(p => ({ ...p, autoResolved: true }))
  }

  /** Shared conflict-preview builder for a merge and the other paused operations. */
  private async _buildConflictPreviews(
    repoPath: string,
    unresolvedFiles: string[],
    theirRef: string,
    theirLabel: string,
    ourLabel?: string,
  ): Promise<ConflictPreviewFile[]> {
    const UE_EXTS = new Set(['.uasset', '.umap', '.udk', '.ubulk', '.uexp', '.ucas'])
    const currentBranch = ourLabel ?? await this.currentBranch(repoPath)
    const status = await this.status(repoPath, 'conflict-preview')
    const statusByPath = new Map(status.map(f => [f.path, f]))

    const out: ConflictPreviewFile[] = []
    for (const filePath of unresolvedFiles) {
      const ext = path.extname(filePath).toLowerCase()
      const isBin = BINARY_EXTS.has(ext)
      const type: ConflictPreviewFile['type'] = UE_EXTS.has(ext) ? 'ue-asset'
        : isBin ? 'binary' : 'text'

      // Porcelain XY for unmerged files:
      //   UD = modified by us, deleted by them   → delete-modify
      //   DU = deleted by us, modified by them   → delete-modify
      //   DD = both deleted                       → delete-modify (both sides agree)
      //   AA / UU = both added/modified           → content/binary conflict
      //   AU / UA = added on one side             → content/binary conflict
      const fileStatus = statusByPath.get(filePath)
      const xy = fileStatus ? `${fileStatus.indexStatus}${fileStatus.workingStatus}` : ''
      const isDeleteModify = xy === 'UD' || xy === 'DU' || xy === 'DD'
      const conflictType: ConflictPreviewFile['conflictType'] =
        isDeleteModify ? 'delete-modify'
        : isBin ? 'binary'
        : 'content'

      const [oursInfo, theirsInfo] = await Promise.all([
        this._contributorInfo(repoPath, filePath, 'HEAD', currentBranch).catch(() => ({
          branch: currentBranch, lastContributor: { name: '', email: '' }, lastEditedAt: '', lastCommitMessage: '', sizeBytes: 0,
        } as ContributorInfo)),
        this._contributorInfo(repoPath, filePath, theirRef, theirLabel).catch(() => ({
          branch: theirLabel, lastContributor: { name: '', email: '' }, lastEditedAt: '', lastCommitMessage: '', sizeBytes: 0,
        } as ContributorInfo)),
      ])

      out.push({ path: filePath, type, conflictType, ours: oursInfo, theirs: theirsInfo })
    }
    return out
  }

  /**
   * The cherry-pick, revert or rebase waiting for the user, or null. Merges have
   * their own resolver, see mergeInProgress. Reads marker files, so a repository
   * with nothing paused costs one rev-parse.
   */
  async pausedOperation(repoPath: string): Promise<PausedOperation | null> {
    const kind = await this.inProgressOperation(repoPath)
    const gitDir = kind && kind !== 'merge' ? await this.gitDirOf(repoPath) : null
    if (!kind || kind === 'merge' || !gitDir) return null
    const read = (name: string) => fs.promises.readFile(path.join(gitDir, name), 'utf8').then(text => text.trim(), () => '')

    let branch: string, remaining: number, head: string
    if (kind === 'rebase') {
      // Written by `git am`, which this app never starts and cannot continue.
      if (await fs.promises.access(path.join(gitDir, 'rebase-apply', 'applying')).then(() => true, () => false)) return null
      const [onto, step, total, applyOnto, next, last] = await Promise.all([
        read('rebase-merge/head-name'), read('rebase-merge/msgnum'), read('rebase-merge/end'),
        read('rebase-apply/head-name'), read('rebase-apply/next'), read('rebase-apply/last'),
      ])
      // HEAD is detached while rebasing, so the branch comes from Git's record.
      branch = (onto || applyOnto).replace(/^refs\/heads\//, '') || 'detached HEAD'
      remaining = Math.max(0, (Number(total || last) || 0) - (Number(step || next) || 0))
      head = await read('REBASE_HEAD') || await read('rebase-apply/original-commit')
    } else {
      branch = await this.currentBranch(repoPath)
      head = await read(kind === 'revert' ? 'REVERT_HEAD' : 'CHERRY_PICK_HEAD')
      // The list still includes the commit that is being resolved.
      const todo = (await read('sequencer/todo')).split('\n').filter(line => line && !line.startsWith('#'))
      remaining = Math.max(0, todo.length - 1)
    }
    const subject = head ? (await execSafe(['log', '-1', '--format=%s', head], repoPath)).stdout.trim() : ''
    return { kind, head: head || null, subject, branch, remaining, unresolvedFiles: await this.unmergedPaths(repoPath) }
  }

  async listPausedConflicts(repoPath: string, operation: PausedOperation): Promise<ConflictPreviewFile[]> {
    const label = operation.head ? `${operation.head.slice(0, 7)} ${operation.subject.slice(0, 60)}`.trim() : 'incoming'
    // Undoing a commit brings back the version before it.
    const theirRef = !operation.head ? 'HEAD' : operation.kind === 'revert' ? operation.head + '^' : operation.head
    return this._buildConflictPreviews(repoPath, operation.unresolvedFiles, theirRef,
      operation.kind === 'revert' ? 'before ' + label : label, operation.kind === 'rebase' ? 'updated base' : undefined)
  }

  /**
   * Finish the current commit and apply the rest. Returns the operation again
   * when Git stopped at a later commit, or null when everything is done.
   */
  async continuePausedOperation(repoPath: string): Promise<PausedOperation | null> {
    const operation = await this.pausedOperation(repoPath)
    if (!operation) throw new Error('No cherry-pick, revert or rebase is in progress.')
    if (operation.unresolvedFiles.length > 0) {
      throw new Error(`Resolve all conflicts before continuing the ${operation.kind}:\n${operation.unresolvedFiles.join('\n')}`)
    }
    // Keeping our side of every file can leave nothing to commit, which Git
    // rejects. Skipping moves on; with the index equal to HEAD it changes no
    // files. A rebase drops such a commit by itself.
    const empty = operation.kind !== 'rebase' && operation.head !== null
      && (await execSafe(['diff', '--cached', '--quiet', '--ignore-submodules=none', 'HEAD'], repoPath)).exitCode === 0
    // ':' keeps the prepared message without starting an editor.
    const res = await execSafe(await this.authenticatedArgs(repoPath,
      ['-c', 'core.editor=:', operation.kind, empty ? '--skip' : '--continue']), repoPath)
    const next = await this.pausedOperation(repoPath)
    // Git also exits with an error when the next commit conflicts. That is progress, not a failure.
    const advanced = next && (next.head !== operation.head || next.remaining !== operation.remaining)
    if (res.exitCode !== 0 && !advanced) throw new Error(res.stderr || res.stdout || `The ${operation.kind} could not continue.`)
    return next
  }

  /** Cancel the whole operation and return to where it started. */
  async abortPausedOperation(repoPath: string): Promise<void> {
    const operation = await this.pausedOperation(repoPath)
    if (!operation) throw new Error('No cherry-pick, revert or rebase is in progress.')
    const res = await execSafe(await this.authenticatedArgs(repoPath, [operation.kind, '--abort']), repoPath)
    if (res.exitCode !== 0) throw new Error(res.stderr || res.stdout || `The ${operation.kind} could not be aborted.`)
  }

  /**
   * Inspect .git/index.lock — git creates this during write operations and
   * removes it when done. Its presence alone cannot distinguish a live writer
   * from an interrupted write. Returns null only if no lock exists.
   */
  async getIndexLockInfo(repoPath: string): Promise<{ path: string; ageSeconds: number; mtimeMs: number } | null> {
    const result = await execSafe(['rev-parse', '--path-format=absolute', '--git-path', 'index.lock'], repoPath)
    if (result.exitCode !== 0) throw new Error(result.stderr || 'Unable to locate the Git index lock.')
    const lockPath = result.stdout.trim()
    if (!path.isAbsolute(lockPath)) throw new Error('Git did not return an absolute index lock path.')
    try {
      const stat = await fs.promises.stat(lockPath)
      const ageSeconds = Math.max(0, Math.floor((Date.now() - stat.mtimeMs) / 1000))
      return { path: lockPath, ageSeconds, mtimeMs: stat.mtimeMs }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  /** Refuse opaque locks whose owner cannot be proven absent. */
  async removeIndexLock(repoPath: string): Promise<boolean> {
    const info = await this.getIndexLockInfo(repoPath)
    if (!info) return false
    throw new Error('Cannot prove the owner of index.lock has stopped. Close other Git clients and verify no Git operation is running before manually removing ' + info.path)
  }

  /** Preserve the selected local/remote ref or full reviewed commit ID. */
  private async resolveBranchRef(repoPath: string, targetBranch: string): Promise<string> {
    const isCommitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(targetBranch)
    if (isCommitId) {
      const result = await execSafe(['rev-parse', '--verify', '--end-of-options', `${targetBranch}^{commit}`], repoPath)
      const commitId = result.stdout.trim()
      // Reject a missing object even if a branch happens to have that hex name.
      if (result.exitCode !== 0 || commitId !== targetBranch.toLowerCase()) {
        throw new Error(`Reviewed commit is unavailable locally: ${targetBranch}. Fetch and reopen the PR preview.`)
      }
      return commitId
    }
    const ref = targetBranch.startsWith('refs/') ? targetBranch
      : targetBranch.startsWith('origin/') ? `refs/remotes/${targetBranch}`
      : `refs/heads/${targetBranch}`
    const result = await execSafe(['rev-parse', '--verify', `${ref}^{commit}`], repoPath)
    if (result.exitCode !== 0) throw new Error(`Branch no longer exists: ${targetBranch}`)
    return ref
  }

  // ── Cleanup ───────────────────────────────────────────────────────────────

  // TTL caches so repeated callers (OverviewPanel refresh, GC before/after) don't re-scan
  // origin's URL is read on nearly every git operation (authenticatedArgs) and
  // by ~10 renderer call sites per refresh, at ~50ms a spawn, for a value that
  // nothing in the app ever changes. Short TTL so a remote reconfigured outside
  // Lucid Git is still picked up promptly.
  private _remoteUrlCache = new Map<string, { ts: number; value: string | null }>()
  private _statusCache = new Map<string, { ts: number; value: FileStatus[] }>()
  private _statusInFlight = new Map<string, { generation: number; request: Promise<FileStatus[]> }>()
  private _statusGeneration = new Map<string, number>()
  private static readonly STATUS_TTL = 3000
  private _remoteUrlInFlight = new Map<string, Promise<string | null>>()
  private static readonly REMOTE_URL_TTL = 5 * 60 * 1000 // 5 minutes

  private _sizeCache = new Map<string, { ts: number; result: SizeBreakdown }>()
  private readonly summaries = new Map<string, {
    expires: number
    result: Promise<{ inUse: boolean; untracked: string[] }>
  }>()

  // Sidebar detection can stop at a root rule. Overview needs effective
  // attributes, including nested overrides, but never pointer data or sizes.
  async lfsSummary(repoPath: string, detectionOnly = false) {
    const key = path.resolve(repoPath).toLowerCase()
    const attrs = await fs.promises.readFile(path.join(repoPath, '.gitattributes'), 'utf8').catch(() => '')
    const root = attrs.split('\n').some(line =>
      !line.trimStart().startsWith('#') && /\sfilter=lfs(?:\s|$)/.test(line))
    if (detectionOnly && root) return { inUse: true, untracked: [] }
    const cached = this.summaries.get(key)
    if (cached && cached.expires > Date.now()) return cached.result
    const entry = { expires: Infinity, result: this.scanCoverage(repoPath, root) }
    this.summaries.set(key, entry)
    entry.result.then(
      () => { entry.expires = Date.now() + GitService.LFS_TTL },
      () => { entry.expires = Date.now() + GitService.LFS_FAILURE_TTL },
    )
    return entry.result
  }

  private async scanCoverage(repoPath: string, inUse: boolean) {
    const deadline = Date.now() + GitService.LFS_SCAN_BUDGET_MS
    const uncovered = new Set<string>()
    const paths = nulPaths((await exec(['ls-files', '-z'], repoPath)).stdout)
    const candidates = inUse ? paths.filter(f => BINARY_EXTS.has(path.extname(f).toLowerCase())) : paths
    for (let i = 0; i < candidates.length; i += 8000) {
      assertWithinBudget(deadline, 'Checking LFS coverage')
      const batch = candidates.slice(i, i + 8000)
      const { stdout } = await execWithStdin(['check-attr', '-z', '--stdin', 'filter'], repoPath, batch.join('\0') + '\0')
      const fields = stdout.split('\0')
      if (fields.length !== batch.length * 3 + 1) throw new Error('Incomplete Git attribute response')
      for (let j = 0; j < batch.length; j++) {
        if (fields[j * 3 + 2] === 'lfs') inUse = true
        else {
          const ext = path.extname(batch[j]).toLowerCase()
          if (BINARY_EXTS.has(ext)) uncovered.add('*' + ext)
        }
      }
    }
    return { inUse, untracked: [...uncovered].sort() }
  }

  private _lfsCache  = new Map<string, { ts: number; result: LFSStatus }>()
  // Failures are cached too, and the in-flight promise is shared. See lfsStatus.
  private _lfsFailures = new Map<string, { ts: number; message: string }>()
  private _lfsInFlight = new Map<string, Promise<LFSStatus>>()
  private static readonly SIZE_TTL = 2  * 60 * 1000 // 2 minutes
  private static readonly LFS_TTL  = 5  * 60 * 1000 // 5 minutes
  // Shorter than the success TTL: a repo that failed deserves retrying sooner
  // than a good answer deserves expiring, and an explicit Refresh bypasses it.
  private static readonly LFS_FAILURE_TTL = 30 * 1000 // 30 seconds
  /**
   * Budget for a full LFS scan. Sits just inside the handler's 30s read
   * deadline rather than comfortably under it, and the margin is the whole
   * point of the number.
   *
   * The budget exists because when the handler's deadline wins, `lfsStatus` is
   * left running — nothing tells it its caller stopped waiting — and carries
   * on into the `git lfs ls-files` fallback for minutes with no one to receive
   * the result. Giving up on our own terms records the failure and leaves
   * nothing behind.
   *
   * But a budget shorter than it needs to be fails scans that used to finish:
   * at 20s, a repository answering in 25s went from working to broken purely
   * because of this constant. At 28s nothing that beat the handler's deadline
   * before loses now — the two-second margin only decides who reports the
   * failure, not whether there is one.
   */
  private static readonly LFS_SCAN_BUDGET_MS = 28_000

  // The default branch is asked for repeatedly and changes almost never, and
  // resolving it may have to go out to the network. See remoteDefaultBranch.
  private _defaultBranchCache = new Map<string, { ts: number; value: { name: string; ref: string } }>()
  private _defaultBranchInFlight = new Map<string, Promise<{ name: string; ref: string }>>()
  private static readonly DEFAULT_BRANCH_TTL = 5 * 60 * 1000 // 5 minutes
  /** Ceiling for the one network call on a read handler's path. */
  private static readonly REMOTE_HEAD_PROBE_MS = 8_000
  private static readonly SIZE_WALK_BUDGET_MS = 12_000 // cap LFS/logs walk — handler aborts at 30s

  /**
   * Walk a directory tree and sum file sizes, stopping early once `deadline`
   * (epoch ms) passes. Only for LFS/logs — NOT for .git/objects.
   *
   * A UE project's .git/lfs cache holds tens of thousands of objects, and an
   * unbounded recursive stat there is what pushed cleanupSize past its 30s
   * handler timeout. When the walk is cut short, `budget.truncated` is set and
   * the returned total is a lower bound rather than an error.
   */
  private async _dirBytes(
    dirPath: string,
    deadline: number,
    budget: { truncated: boolean },
  ): Promise<number> {
    if (budget.truncated) return 0
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dirPath, { withFileTypes: true })
    } catch {
      return 0
    }
    let total = 0
    // Process in batches of 32 to avoid exhausting OS file descriptors
    for (let i = 0; i < entries.length; i += 32) {
      if (Date.now() > deadline) { budget.truncated = true; return total }
      const batch = entries.slice(i, i + 32)
      const sizes = await Promise.all(batch.map(async entry => {
        const full = path.join(dirPath, entry.name)
        if (entry.isDirectory()) return this._dirBytes(full, deadline, budget)
        if (entry.isFile() || entry.isSymbolicLink()) {
          try { return (await fs.promises.stat(full)).size } catch { return 0 }
        }
        return 0
      }))
      for (const s of sizes) total += s
    }
    return total
  }

  /**
   * Measure repository disk usage.
   * Uses `git count-objects -v` for objects/packs (instant, even on huge repos)
   * and small directory walks for LFS cache and reflogs.
   * Results are cached for 2 minutes per repo.
   */
  async cleanupSize(repoPath: string, onProgress?: ProgressCallback): Promise<SizeBreakdown> {
    const cached = this._sizeCache.get(repoPath)
    if (cached && Date.now() - cached.ts < GitService.SIZE_TTL) return cached.result

    const gitDir  = path.join(repoPath, '.git')
    const lfsDir  = path.join(gitDir, 'lfs')
    const logsDir = path.join(gitDir, 'logs')

    onProgress?.({ id: 'size', label: 'Measuring repository', status: 'running', progress: 20, detail: 'Counting objects…' })

    // git count-objects -v is a native git builtin — milliseconds on any size repo
    let objectsBytes = 0
    let packsBytes   = 0
    try {
      const { stdout } = await exec(['count-objects', '-v'], repoPath)
      const kib = (key: string): number => {
        const m = stdout.match(new RegExp(`^${key}:\\s*(\\d+)`, 'm'))
        return m ? parseInt(m[1], 10) * 1024 : 0
      }
      objectsBytes = kib('size') + kib('size-garbage')
      packsBytes   = kib('size-pack')
    } catch { /* no objects yet */ }

    // Cap the directory walks well under the handler's 30s timeout so a giant
    // LFS cache yields an approximate size instead of failing outright.
    const budget = { truncated: false }
    const deadline = Date.now() + GitService.SIZE_WALK_BUDGET_MS

    onProgress?.({ id: 'size', label: 'Measuring repository', status: 'running', progress: 60, detail: 'Measuring LFS cache…' })
    const lfsCacheBytes = await this._dirBytes(lfsDir, deadline, budget)

    onProgress?.({ id: 'size', label: 'Measuring repository', status: 'running', progress: 85, detail: 'Scanning reflog…' })
    const logsBytes = await this._dirBytes(logsDir, deadline, budget)

    const totalBytes = objectsBytes + packsBytes + lfsCacheBytes + logsBytes
    onProgress?.({ id: 'size', label: 'Measuring repository', status: 'done', progress: 100, detail: 'Done' })

    const result: SizeBreakdown = { totalBytes, objectsBytes, packsBytes, lfsCacheBytes, logsBytes, approximate: budget.truncated }
    this._sizeCache.set(repoPath, { ts: Date.now(), result })
    return result
  }

  async cleanupGc(repoPath: string, aggressive = false, onProgress?: ProgressCallback): Promise<CleanupResult> {
    onProgress?.({ id: 'gc', label: 'Git GC', status: 'running', detail: 'Measuring current size…' })
    this._sizeCache.delete(repoPath)
    const orphanedIndexes = await this.orphanedPackIndexPaths(repoPath)
    if (orphanedIndexes.length > 0) {
      await this.repairPackIndexes(repoPath, orphanedIndexes, onProgress)
      const stillMissing = orphanedIndexes.filter(indexPath => !fs.existsSync(indexPath))
      if (stillMissing.length > 0) {
        throw new Error(
          `Could not rebuild ${stillMissing.length} missing Git pack index${stillMissing.length === 1 ? '' : 'es'}:\n` +
          stillMissing.join('\n'),
        )
      }
    }
    const before = await this.cleanupSize(repoPath)
    const args = ['gc']
    if (aggressive) args.push('--aggressive')
    await execWithProgress(args, repoPath, onProgress)
    onProgress?.({ id: 'gc', label: 'Git GC', status: 'running', detail: 'Recalculating size…' })
    this._sizeCache.delete(repoPath) // GC restructured objects — measure fresh
    const after = await this.cleanupSize(repoPath)
    return {
      beforeBytes: before.totalBytes,
      afterBytes:  after.totalBytes,
      savedBytes:  Math.max(0, before.totalBytes - after.totalBytes),
    }
  }

  async cleanupPruneLfs(repoPath: string): Promise<void> {
    await exec(['lfs', 'prune'], repoPath)
  }

  async cleanupShallow(repoPath: string, depth: number, onProgress?: ProgressCallback): Promise<void> {
    const token = await authService.getCurrentToken()
    const remoteUrl = await this.getRemoteUrl(repoPath)
    await this.withRemote(repoPath, () => this.withStalePackRetry(repoPath,
      () => execWithProgress([...gitAuthArgs(token, remoteUrl), 'fetch', '--depth', String(depth), '--progress'], repoPath, onProgress),
      onProgress,
    ))
  }

  async cleanupUnshallow(repoPath: string, onProgress?: ProgressCallback): Promise<void> {
    const token = await authService.getCurrentToken()
    const remoteUrl = await this.getRemoteUrl(repoPath)
    await this.withRemote(repoPath, () => this.withStalePackRetry(repoPath,
      () => execWithProgress([...gitAuthArgs(token, remoteUrl), 'fetch', '--unshallow', '--progress'], repoPath, onProgress),
      onProgress,
    ))
  }

  // ── LFS ───────────────────────────────────────────────────────────────────

  private async gitCommonDir(repoPath: string): Promise<string | null> {
    const commonDir = await execSafe(['rev-parse', '--git-common-dir'], repoPath)
    const raw = commonDir.exitCode === 0 ? commonDir.stdout.trim() : ''
    if (!raw) return null
    return path.resolve(repoPath, raw)
  }

  private async findLfsLockCacheFiles(repoPath: string): Promise<string[]> {
    const gitDir = await this.gitCommonDir(repoPath)
    if (!gitDir) return []

    const lfsDir = path.join(gitDir, 'lfs')
    const found: string[] = []

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 6) return
      let entries: fs.Dirent[]
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }

      for (const entry of entries) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          // Object storage can contain hundreds of thousands of fan-out
          // directories and never contains the lock database. Traversing it
          // made a cache repair scale with the entire LFS object store.
          if (depth === 0 && entry.name.toLowerCase() === 'objects') continue
          await walk(full, depth + 1)
        } else if (entry.isFile() && entry.name.toLowerCase() === 'lockcache.db') {
          found.push(full)
        }
      }
    }

    await walk(lfsDir, 0)
    return found.sort()
  }

  /**
   * Fast path for the "Clear Lock Cache" toolbar action: delete every Git LFS
   * `lockcache.db` without the Git LFS snapshot inspection / double directory
   * walk that `lfsLocksMaintenance` performs. Returns the number of files removed.
   */
  async clearLfsLockCache(repoPath: string): Promise<number> {
    const paths = await this.findLfsLockCacheFiles(repoPath)
    for (const filePath of paths) {
      await fs.promises.rm(filePath, { force: true })
    }
    return paths.length
  }

  private async inspectLfsLockCacheFile(repoPath: string, filePath: string): Promise<LfsLockCacheFile> {
    let snapshotDir: string | undefined
    let sizeBytes = 0
    try {
      const stat = await fs.promises.stat(filePath)
      sizeBytes = stat.size
      if (stat.size === 0) {
        return { path: filePath, sizeBytes: 0, exists: true, integrity: 'empty' }
      }

      // Git LFS uses Go gob, not SQLite. Let the installed Git LFS decode an
      // isolated copy, offline; never let a diagnostic rewrite the real cache.
      snapshotDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lucid-lock-check-'))
      await fs.promises.copyFile(filePath, path.join(snapshotDir, 'lockcache.db'))
      const check = await withGitTimeout(() => execSafe([
        '-c', `lfs.storage=${snapshotDir}`, 'lfs', 'locks', '--local', '--json',
      ], repoPath, { LC_ALL: 'C', LANG: 'C', GIT_OPTIONAL_LOCKS: '0' }), 10_000, 'Checking local LFS lock cache')
      const current = await fs.promises.stat(filePath)
      if (current.size !== stat.size || current.mtimeMs !== stat.mtimeMs || current.ctimeMs !== stat.ctimeMs || current.ino !== stat.ino) {
        return { path: filePath, sizeBytes: current.size, exists: true, integrity: 'unknown', error: 'Lock cache changed while it was being checked. Run Check Locks again.' }
      }
      if (check.exitCode === 0) {
        return { path: filePath, sizeBytes, exists: true, integrity: 'ok' }
      }
      const message = check.stderr.trim() || check.stdout.trim() || `Git LFS exited with code ${check.exitCode}.`
      // Permission, unsupported-tool and process failures do not prove damaged
      // bytes. Only the native decoder's explicit data errors mean corruption.
      const corrupt = /(?:problem checking version of key\/value data|problem reading updated key\/value data)[\s\S]*:\s*(?:gob:|(?:unexpected )?EOF\b)/i.test(message)
      return { path: filePath, sizeBytes, exists: true, integrity: corrupt ? 'corrupt' : 'unknown', error: message.split(snapshotDir).join(path.dirname(filePath)) }
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT' && !snapshotDir
      return { path: filePath, sizeBytes, exists: !missing, integrity: missing ? 'missing' : 'unknown', error: missing ? undefined : String(error) }
    } finally {
      if (snapshotDir) await fs.promises.rm(snapshotDir, { recursive: true, force: true })
    }
  }

  private async inspectLfsLockCaches(repoPath: string, paths: string[]): Promise<LfsLockCacheFile[]> {
    const files: LfsLockCacheFile[] = []
    // One offline decoder at a time, regardless of how many old caches exist.
    for (const filePath of paths) files.push(await this.inspectLfsLockCacheFile(repoPath, filePath))
    return files
  }

  private parseLfsLocksCount(stdout: string): number | null {
    if (!stdout.trim()) return 0
    try {
      const parsed = JSON.parse(stdout) as unknown
      if (Array.isArray(parsed)) return parsed.length
      if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { locks?: unknown[] }).locks)) {
        return (parsed as { locks: unknown[] }).locks.length
      }
      if (parsed && typeof parsed === 'object') {
        const lockGroups = parsed as { ours?: unknown[]; theirs?: unknown[] }
        if (Array.isArray(lockGroups.ours) || Array.isArray(lockGroups.theirs)) {
          return (lockGroups.ours?.length ?? 0) + (lockGroups.theirs?.length ?? 0)
        }
      }
    } catch {
      // Older Git LFS versions can emit plain text if --json is unavailable.
    }
    return null
  }

  private async runLfsLocksCheck(repoPath: string): Promise<{ stdout: string; stderr: string; exitCode: number; usedVerify: boolean }> {
    const token = await authService.getCurrentToken()
    const remoteUrl = await this.getRemoteUrl(repoPath)
    const verify = await execSafe([...gitAuthArgs(token, remoteUrl), 'lfs', 'locks', '--verify', '--json'], repoPath)
    if (verify.exitCode === 0 || !/unknown flag:\s*--verify/i.test(verify.stderr)) {
      return { ...verify, usedVerify: true }
    }

    const plain = await execSafe([...gitAuthArgs(token, remoteUrl), 'lfs', 'locks', '--json'], repoPath)
    return {
      ...plain,
      usedVerify: false,
      stderr: [plain.stderr.trim(), 'Note: this Git LFS version does not support locks --verify; used git lfs locks --json instead.'].filter(Boolean).join('\n'),
    }
  }

  async lfsLocksMaintenance(repoPath: string, repair: boolean): Promise<LfsLocksMaintenanceResult> {
    const beforePaths = await this.findLfsLockCacheFiles(repoPath)
    // A repair deletes every cache database, so inspecting it first only adds
    // work. Checks inspect the existing files; repairs validate
    // only the cache rebuilt by Git LFS below.
    const before = repair
      ? []
      : await this.inspectLfsLockCaches(repoPath, beforePaths)
    const deletedLockCacheFiles: string[] = []

    if (repair) {
      for (const filePath of beforePaths) {
        try {
          await fs.promises.rm(filePath, { force: true })
          deletedLockCacheFiles.push(filePath)
        } catch {
          // The verify step below will report any remaining cache issues.
        }
      }
    }

    const verify = await this.runLfsLocksCheck(repoPath)
    const afterPaths = repair ? await this.findLfsLockCacheFiles(repoPath) : beforePaths
    const after = repair
      ? await this.inspectLfsLockCaches(repoPath, afterPaths)
      : before

    const lockCount = this.parseLfsLocksCount(verify.stdout)
    const corruptCount = after.filter(file => file.integrity === 'corrupt').length
    const unknownCount = after.filter(file => file.integrity === 'unknown' || file.integrity === 'missing').length
    const staleCount = after.filter(file => file.integrity === 'stale').length
    const hasErrors = verify.exitCode !== 0 || corruptCount > 0 || unknownCount > 0
    const summaryText = hasErrors
      ? [
          verify.exitCode !== 0 ? 'Git LFS lock verification failed.' : '',
          corruptCount > 0 ? `${corruptCount} lock cache file${corruptCount === 1 ? '' : 's'} need attention.` : '',
          unknownCount > 0 ? `${unknownCount} lock cache file${unknownCount === 1 ? '' : 's'} could not be checked.` : '',
        ].filter(Boolean).join(' ')
      : [
          verify.usedVerify ? 'Git LFS locks verified' : 'Git LFS locks checked',
          lockCount === null ? '' : `(${lockCount} lock${lockCount === 1 ? '' : 's'})`,
          staleCount > 0 ? `${staleCount} stale cache file${staleCount === 1 ? '' : 's'} can be cleared.` : '',
        ].filter(Boolean).join(' ')
    const summary = /[.!?]$/.test(summaryText) ? summaryText : `${summaryText}.`

    return {
      lockCacheFiles: after,
      deletedLockCacheFiles,
      verifyExitCode: verify.exitCode,
      verifyOutput: verify.stdout.trim(),
      verifyError: verify.stderr.trim(),
      usedVerify: verify.usedVerify,
      lockCount,
      hasErrors,
      summary,
    }
  }

  /**
   * Count LFS-tracked files and sum their real sizes.
   *
   * `git lfs ls-files -s` is the obvious tool and the wrong one at UE scale:
   * it opens every object to report a size, which on a 40k-asset project runs
   * for over two minutes. Git answers both questions on its own in about a
   * second — `:(attr:filter=lfs)` selects exactly the files the LFS filter
   * applies to (honouring nested .gitattributes, which parsing the top-level
   * file alone does not), and the `size` line inside each pointer blob is the
   * true byte count. That size is also exact, where `-s` reports a value
   * git-lfs has already rounded to two decimal places.
   *
   * Falls back to `git lfs ls-files -s` if the attribute pathspec is
   * unavailable - dugite's bundled Git is well past the 2.18 that added
   * it, so this only covers the pin being moved backwards.
   */
  private async lfsObjectTotals(repoPath: string, deadline: number): Promise<LfsTotals> {
    const listed = await execSafe(['ls-files', '-z', ':(attr:filter=lfs)'], repoPath)
    if (listed.exitCode !== 0) {
      // Normally an old Git without attribute pathspecs — but a non-zero exit
      // is also what a killed process reports, and the fallback below is the
      // two-minute scan this method exists to avoid. Never start it on a
      // budget that is already spent.
      assertWithinBudget(deadline, 'Listing LFS-tracked files')
      return this.lfsObjectTotalsSlow(repoPath)
    }

    const paths = listed.stdout.split('\0').filter(Boolean)
    if (paths.length === 0) return { objects: 0, totalBytes: 0, lfsPaths: new Set() }

    // Pointer blobs are ~130 bytes plus a ~50-byte cat-file header, so this
    // keeps each batch's stdout near 2 MB - well inside dugite's 10 MB buffer.
    // `-z` takes NUL-separated revisions (Git 2.36+), so a path containing a
    // newline stays one revision rather than splitting into two bogus ones.
    // Output stays LF-delimited either way.
    const BATCH = 10_000
    let totalBytes = 0
    for (let i = 0; i < paths.length; i += BATCH) {
      assertWithinBudget(deadline, `Measuring ${paths.length} LFS objects`)
      const stdin = paths.slice(i, i + BATCH).map(p => `:${p}`).join('\0') + '\0'
      const batchRes = await execWithStdin(['cat-file', '--batch', '--buffer', '-z'], repoPath, stdin)
      totalBytes += sumPointerSizes(batchRes.stdout)
    }
    return { objects: paths.length, totalBytes, lfsPaths: new Set(paths) }
  }

  /** Fallback for a Git without attribute pathspecs: ask git-lfs, at the cost of a full scan. */
  private async lfsObjectTotalsSlow(repoPath: string): Promise<LfsTotals> {
    let objects = 0, totalBytes = 0
    const lsRes = await execSafe(['lfs', 'ls-files', '-s'], repoPath)
    if (lsRes.exitCode === 0 && lsRes.stdout.trim()) {
      for (const line of lsRes.stdout.trim().split('\n').filter(Boolean)) {
        objects++
        // Format: "oid * path (1.23 MB)"
        const m = line.match(/\(([\d.]+)\s*(B|KB|MB|GB|TB)\)$/)
        if (m) {
          const n = parseFloat(m[1])
          const u = m[2]
          totalBytes += u === 'TB' ? n * 1e12
            : u === 'GB' ? n * 1e9
            : u === 'MB' ? n * 1e6
            : u === 'KB' ? n * 1e3 : n
        }
      }
    }
    return { objects, totalBytes, lfsPaths: null }
  }

  /**
   * Parse .gitattributes + count LFS objects + suggest untracked binary exts.
   * Successes cached 5 min, failures 30s, and concurrent callers share one scan.
   *
   * All three matter at Unreal scale, where this is a whole-index `ls-files`
   * plus a `cat-file --batch` over every pointer in the repo. Three panels ask
   * for it on repo open — Sidebar, Overview and the LFS panel — so without a
   * shared in-flight promise the app runs that same scan three times at once
   * against one disk. And with only successes cached, a scan that blew its
   * deadline left nothing behind at all: every re-render started the full scan
   * again, so the repos slow enough to fail were the ones asked most often.
   *
   * `force` skips both caches — for a scan the user explicitly asked for,
   * where returning a remembered failure would make Refresh look broken.
   */
  async lfsStatus(repoPath: string, force = false): Promise<LFSStatus> {
    const key = path.resolve(repoPath).toLowerCase()

    if (force) {
      this.summaries.delete(key)
      this._lfsCache.delete(key)
      this._lfsFailures.delete(key)
    } else {
      const cached = this._lfsCache.get(key)
      if (cached && Date.now() - cached.ts < GitService.LFS_TTL) return cached.result

      const failed = this._lfsFailures.get(key)
      if (failed && Date.now() - failed.ts < GitService.LFS_FAILURE_TTL) throw new Error(failed.message)
    }

    // A forced scan still joins one already running: it is the same work, and
    // starting a second copy is what this map exists to prevent.
    const pending = this._lfsInFlight.get(key)
    if (pending) return pending

    const request = this.lfsStatusUncached(repoPath)
      .then(result => {
        this._lfsCache.set(key, { ts: Date.now(), result })
        this._lfsFailures.delete(key)
        return result
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this._lfsFailures.set(key, { ts: Date.now(), message })
        throw error
      })
      .finally(() => { this._lfsInFlight.delete(key) })

    this._lfsInFlight.set(key, request)
    return request
  }

  private async lfsStatusUncached(repoPath: string): Promise<LFSStatus> {
    const deadline = Date.now() + GitService.LFS_SCAN_BUDGET_MS

    // Tracked patterns from .gitattributes
    const tracked: string[] = []
    try {
      const content = fs.readFileSync(path.join(repoPath, '.gitattributes'), 'utf8')
      for (const line of content.split('\n')) {
        const trimmed = line.trim()
        if (trimmed && trimmed.includes('filter=lfs')) {
          const pattern = trimmed.split(/\s+/)[0]
          if (pattern) tracked.push(pattern)
        }
      }
    } catch { /* no .gitattributes */ }

    // Count LFS objects and total bytes
    const { objects, totalBytes, lfsPaths } = await this.lfsObjectTotals(repoPath, deadline)

    // Extensions named directly by a `filter=lfs` line. Only a fallback: a
    // .gitattributes that applies the filter through a macro — `[attr]lfs
    // filter=lfs` on one line, `*.uasset lfs` on another — carries no
    // extension on the `filter=lfs` line at all, so every "pattern" found
    // above is `[attr]lfs` and this set comes out empty. That is the standard
    // Unreal setup, and judging coverage by it alone reported 43k
    // already-tracked .uasset files as "not tracked in LFS".
    const trackedExts = new Set(
      tracked.map(p => path.extname(p.split('/').pop() ?? p).toLowerCase()).filter(Boolean)
    )

    // Flag binary extensions present in the repo but genuinely outside LFS.
    // `lfsPaths` is what git itself resolved the filter to, so an extension is
    // suggested only when a real file carrying it is not an LFS object. The
    // slow fallback cannot supply that set and matches on extension instead.
    const untrackedSet = new Set<string>()
    assertWithinBudget(deadline, 'Listing tracked files')
    const lsFiles = await execSafe(['ls-files', '-z'], repoPath)
    if (lsFiles.exitCode === 0) {
      for (const f of nulPaths(lsFiles.stdout)) {
        const ext = path.extname(f).toLowerCase()
        if (!ext || !BINARY_EXTS.has(ext)) continue
        const covered = lfsPaths ? lfsPaths.has(f) : trackedExts.has(ext)
        if (!covered) untrackedSet.add(`*${ext}`)
      }
    }

    return { tracked, untracked: [...untrackedSet].sort(), objects, totalBytes }
  }

  /**
   * Count LFS files whose working copy is still a pointer rather than content.
   *
   * `git status` cannot answer this. Git trusts the stat data it recorded when
   * it wrote the file, so a checkout that skipped or failed the smudge leaves a
   * tree full of 131-byte pointers that git reports as perfectly clean — it
   * never re-reads them to notice. `git lfs ls-files` marks each path `*` when
   * the content is present in the working tree and `-` when only the pointer
   * is, which is the state this repair actually cares about.
   */
  private async lfsPointerFiles(repoPath: string): Promise<{ path: string; size: number }[]> {
    const res = await execSafe(['lfs', 'ls-files'], repoPath)
    if (res.exitCode !== 0) return []

    // `-` marks a path whose working copy is not the tracked object. That
    // covers two very different files: one still holding its pointer, and one
    // the user has edited — an edit is not the tracked object either. Only the
    // first is repairable, and rewriting the second would destroy unsaved
    // work, so the mark on its own cannot be the test.
    const candidates = res.stdout.split('\n')
      .map(line => /^[0-9a-f]+ - (.+)$/.exec(line.trimEnd())?.[1])
      .filter((p): p is string => Boolean(p))

    const pointers: { path: string; size: number }[] = []
    for (const rel of candidates) {
      try {
        const full = path.join(repoPath, rel)
        // A pointer is ~130 bytes and the spec caps it at 1 KB, so size alone
        // rules out an edited asset without opening it — which on an Unreal
        // project is almost all of them.
        const stat = await fs.promises.lstat(full)
        if (!stat.isFile() || stat.size > LFS_POINTER_MAX_BYTES) continue

        const buf = await fs.promises.readFile(full)
        const text = buf.toString('utf8')
        if (!text.startsWith(LFS_POINTER_MAGIC)) continue

        // The pointer states the real byte count, so the download it stands
        // for can be priced without asking the remote anything.
        pointers.push({ path: rel, size: Number(/^size (\d+)$/m.exec(text)?.[1] ?? 0) })
      } catch {
        // Unreadable or already gone — not something this repair can fix.
      }
    }
    return pointers
  }

  /**
   * Rewrite working-tree files whose content never made it out of Git LFS,
   * without going near the index.
   *
   * A checkout killed partway — the app force-quit mid-fetch, a smudge filter
   * that died on a rejected token — leaves LFS *pointers* on disk where the
   * real content belongs. How that surfaces depends on whether git's stat
   * cache still matches: where it does, the repo reports clean while the
   * assets on disk are unusable 131-byte stubs; where an interrupted write
   * invalidated it, git re-hashes and the same files appear as thousands of
   * modified rows nobody edited. Both are the same damage and take the same
   * repair.
   *
   * Discard is the wrong repair and an expensive one: `git restore` re-runs
   * the smudge filter over every path and re-downloads anything absent from
   * the local cache. `lfs checkout` writes content for objects already cached
   * and costs nothing, so it always runs.
   *
   * `download` gates the part that is not free. What the cache cannot satisfy
   * has to come from the remote, and on an Unreal project that is readily tens
   * of gigabytes — so the first call reports the size instead of spending it,
   * and the caller comes back having asked.
   */
  async lfsRestore(
    repoPath: string,
    download = false,
    onProgress?: ProgressCallback,
  ): Promise<{ restored: number; remaining: number; remainingBytes: number }> {
    const done = (restored: number, remaining: { size: number }[]) => {
      onProgress?.({ id: 'lfs-restore', label: 'Restoring file contents', status: 'done' })
      this.invalidateLfsCache(repoPath)
      return {
        restored,
        remaining: remaining.length,
        remainingBytes: remaining.reduce((sum, f) => sum + f.size, 0),
      }
    }

    const before = await this.lfsPointerFiles(repoPath)
    if (before.length === 0) return done(0, [])

    onProgress?.({ id: 'lfs-restore', label: 'Restoring cached file contents', status: 'running' })
    await execWithProgress(['lfs', 'checkout'], repoPath, onProgress)

    let remaining = await this.lfsPointerFiles(repoPath)
    if (remaining.length > 0 && download) {
      // Whatever is left was never in the local cache, so it has to come down
      // from the remote — the one part of this that needs our token.
      onProgress?.({ id: 'lfs-restore', label: 'Downloading missing file contents', status: 'running' })
      const auth = await this.authenticatedArgs(repoPath, [])
      await execWithProgress([...auth, 'lfs', 'pull'], repoPath, onProgress)
      remaining = await this.lfsPointerFiles(repoPath)
    }

    return done(Math.max(0, before.length - remaining.length), remaining)
  }

  /** Invalidate the LFS cache for a repo (call after lfsTrack/Untrack). */
  invalidateLfsCache(repoPath: string): void {
    const key = path.resolve(repoPath).toLowerCase()
    this.summaries.delete(key)
    this._lfsCache.delete(key)
    // The remembered failure goes too: whatever just changed .gitattributes is
    // exactly the kind of event that makes a previous failure not worth keeping.
    this._lfsFailures.delete(key)
  }

  /** Run `git lfs track` for each pattern. */
  async lfsTrack(repoPath: string, patterns: string[]): Promise<void> {
    for (const p of patterns) {
      await exec(['lfs', 'track', p], repoPath)
    }
    this.invalidateLfsCache(repoPath)
  }

  /** Remove a pattern from LFS tracking (edits .gitattributes). */
  async lfsUntrack(repoPath: string, pattern: string): Promise<void> {
    await exec(['lfs', 'untrack', pattern], repoPath)
    this.invalidateLfsCache(repoPath)
  }

  /** Return binary-extension patterns present in the repo but not yet LFS-tracked. */
  async lfsAutodetect(repoPath: string): Promise<string[]> {
    const status = await this.lfsStatus(repoPath)
    return status.untracked
  }

  /**
   * Migrate existing committed files to LFS.
   * ⚠ Rewrites history — callers must warn the user and force-push afterward.
   */
  async lfsMigrate(repoPath: string, patterns: string[], onProgress?: ProgressCallback): Promise<void> {
    const include = patterns.join(',')
    await execWithProgress(['lfs', 'migrate', 'import', `--include=${include}`, '--everything'], repoPath, onProgress)
  }

  /**
   * Raw unified diff for a single file. Used by the hunk-staging UI to
   * parse the patch on the renderer side. `staged` selects between the
   * working tree (HEAD..worktree) and the index (HEAD..index).
   */
  async diffRaw(repoPath: string, filePath: string, staged: boolean): Promise<string> {
    const args = ['diff', '--no-color', '-U3']
    if (staged) args.push('--cached')
    args.push('--', filePath)
    const res = await execSafe(args, repoPath)
    return res.exitCode === 0 ? res.stdout : ''
  }

  /**
   * Apply a unified-diff patch to the index. `reverse=true` un-stages
   * the hunks instead of staging them. Errors bubble up so the UI can
   * surface conflicts (e.g. the working tree changed since the diff
   * was generated).
   */
  async applyPatch(
    repoPath: string,
    patch: string,
    options: { reverse?: boolean } = {},
  ): Promise<void> {
    const args = ['apply', '--cached', '--unidiff-zero', '--whitespace=nowarn']
    if (options.reverse) args.push('--reverse')
    args.push('-')
    // Patches generated from `git diff -U3` use 3 lines of context. The
    // --unidiff-zero flag tolerates partial hunks where the renderer-side
    // selection removed some lines from a hunk; without it, git rejects
    // patches whose context doesn't line up exactly.
    await execWithStdin(args, repoPath, patch)
  }

  /** Return old/new content for the Monaco diff viewer. */
  async diff(repoPath: string, filePath: string, staged: boolean): Promise<DiffContent> {
    const isBinary = BINARY_EXTS.has(path.extname(filePath).toLowerCase())
    const language = langFromPath(filePath)

    if (isBinary) return { oldContent: '', newContent: '', isBinary: true, language }

    // Staged changes compare HEAD to index; unstaged changes compare index to disk.
    const headRes = await execSafe(['show', staged ? `HEAD:${filePath}` : `:${filePath}`], repoPath)
    const oldContent = headRes.exitCode === 0 ? headRes.stdout : ''

    // Working/index content
    let newContent = ''
    if (staged) {
      const idxRes = await execSafe(['show', `:${filePath}`], repoPath)
      newContent = idxRes.exitCode === 0 ? idxRes.stdout : ''
    } else {
      try {
        newContent = fs.readFileSync(path.join(repoPath, filePath), 'utf8')
      } catch {
        // deleted in working tree
      }
    }

    return { oldContent, newContent, isBinary: false, language }
  }

  // ── Auto-fix helpers ────────────────────────────────────────────────────────

  async rebaseAbort(repoPath: string): Promise<void> {
    await exec(['rebase', '--abort'], repoPath)
  }

  async setUpstream(repoPath: string, branch: string): Promise<void> {
    const token = await authService.getCurrentToken()
    const remoteUrl = await this.getRemoteUrl(repoPath)
    await this.withStalePackRetry(repoPath,
      () => execWithProgress([...gitAuthArgs(token, remoteUrl), 'push', '--set-upstream', 'origin', branch], repoPath),
    )
  }

  async setGitConfig(repoPath: string, key: string, value: string): Promise<void> {
    await exec(['config', key, value], repoPath)
  }

  /**
   * Add `repoPath` to git's global `safe.directory` list, then confirm the
   * repository actually opens.
   *
   * Git 2.35.2 and later refuse to operate in a repository whose directory is
   * owned by a different user ("detected dubious ownership"), because the
   * repository's own config and hooks would otherwise run under this account.
   * Studio setups trip this constantly — a project drive, a network share, a
   * clone made by another Windows account.
   *
   * The exception has to be `--global`: while git distrusts the repository it
   * will not read that repository's config, so a local setting can never take
   * effect. For the same reason this runs from the home directory, so git
   * never attempts repository discovery inside the distrusted path.
   *
   * Only ever adds the one specific path. A wildcard would switch the
   * protection off for every repository on the machine.
   */
  async trustRepoDirectory(repoPath: string): Promise<{ trusted: boolean; alreadyTrusted: boolean; value: string }> {
    const home = os.homedir()
    // Git writes this path with forward slashes on Windows and compares
    // against the same normalised form, so match it rather than the
    // backslashed path the renderer holds.
    const value = path.resolve(repoPath).replace(/\\/g, '/')

    const existing = await execSafe(['config', '--global', '--get-all', 'safe.directory'], home)
    const entries = existing.exitCode === 0
      ? existing.stdout.trim().split('\n').filter(Boolean)
      : []
    const alreadyTrusted = entries.some(e => e === value || e === '*')

    if (!alreadyTrusted) {
      // --add: safe.directory is multi-valued, and plain `config` would
      // replace whatever exceptions the user already relies on.
      await exec(['config', '--global', '--add', 'safe.directory', value], home)
    }

    // Report what actually happened rather than assuming the write was enough:
    // the directory can be untrusted for a reason this does not address.
    const check = await execSafe(['rev-parse', '--git-dir'], repoPath)
    return { trusted: check.exitCode === 0, alreadyTrusted, value }
  }

  async getGitConfig(repoPath: string, key: string): Promise<string | null> {
    const { exitCode, stdout } = await execSafe(['config', '--get', key], repoPath)
    if (exitCode !== 0) return null
    return stdout.trim() || null
  }

  async getGlobalGitIdentity(): Promise<{ name: string; email: string }> {
    const home = os.homedir()
    const [nameRes, emailRes] = await Promise.all([
      execSafe(['config', '--global', 'user.name'],  home),
      execSafe(['config', '--global', 'user.email'], home),
    ])
    return { name: nameRes.stdout.trim(), email: emailRes.stdout.trim() }
  }

  async setGlobalGitIdentity(name: string, email: string): Promise<void> {
    const home = os.homedir()
    await Promise.all([
      exec(['config', '--global', 'user.name', name],  home),
      exec(['config', '--global', 'user.email', email], home),
    ])
  }

  async setGlobalDefaultBranch(defaultBranchName: string): Promise<void> {
    const home = os.homedir()
    await exec(['config', '--global', 'init.defaultBranch', defaultBranchName], home)
  }

  /**
   * Resolve the path to the user's global git config file (~/.gitconfig).
   * Creates an empty file if it does not yet exist so the OS can open it.
   */
  getGlobalGitConfigPath(): string {
    const home = os.homedir()
    const configPath = path.join(home, '.gitconfig')
    if (!fs.existsSync(configPath)) {
      fs.writeFileSync(configPath, '', 'utf8')
    }
    return configPath
  }

  /** Read the repo-local git identity (user.name + user.email). */
  async getIdentity(repoPath: string): Promise<{ name: string; email: string }> {
    const [nameRes, emailRes] = await Promise.all([
      execSafe(['config', 'user.name'],  repoPath),
      execSafe(['config', 'user.email'], repoPath),
    ])
    return {
      name:  nameRes.stdout.trim(),
      email: emailRes.stdout.trim(),
    }
  }

  /**
   * Write the GitHub login as the local git user.name so that LFS lock
   * owners created by Lucid Git and the GitSourceControl plugin reconcile correctly.
   * Also enables lfs.locksverify to block pushes on locked files.
   */
  async linkIdentity(repoPath: string, login: string, name: string): Promise<void> {
    // Use login as user.name — LFS lock owner.name is the GitHub login
    await exec(['config', '--local', 'user.name', login], repoPath)
    if (name && name !== login) {
      // Store display name in a custom key (non-standard but useful for UE attribution)
      await exec(['config', '--local', 'lucidgit.displayname', name], repoPath)
    }
    // Prevent pushing if you're modifying a file locked by someone else
    await exec(['config', '--local', 'lfs.locksverify', 'true'], repoPath)
  }

  /** List all tracked files in the working tree (includes untracked non-ignored). */
  async lsFiles(repoPath: string): Promise<string[]> {
    const res = await execSafe(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], repoPath)
    if (res.exitCode !== 0) return []
    return nulPaths(res.stdout)
  }

  /** Return per-line blame data for a file at a specific revision. */
  async blame(repoPath: string, filePath: string, rev: string): Promise<BlameEntry[]> {
    const { exitCode, stdout } = await execSafe(
      ['blame', '--line-porcelain', rev, '--', filePath],
      repoPath,
    )
    if (exitCode !== 0 || !stdout.trim()) return []
    return parsePorcelainBlame(stdout)
  }

  async diffCommit(repoPath: string, filePath: string, hash: string, baseHash?: string, oldPath?: string): Promise<DiffContent> {
    // Explicit two-revision reviews must not silently substitute HEAD, a parent,
    // or empty content when the reviewed commit cannot be read.
    if (baseHash !== undefined) {
      const read = async (ref: string, target: string) => {
        if (ref === 'ABSENT') return ''
        const verified = await this.resolveBranchRef(repoPath, ref)
        const listed = await execSafe(['ls-tree', '-z', verified, '--', `:(literal)${target}`], repoPath)
        if (listed.exitCode !== 0) throw new Error(listed.stderr || 'Could not read the reviewed file revision.')
        if (!listed.stdout) return ''
        const content = await execSafe(['show', `${verified}:${target}`], repoPath)
        if (content.exitCode !== 0) throw new Error(content.stderr || 'Could not read the reviewed file revision.')
        return content.stdout
      }
      const [oldContent, newContent] = await Promise.all([read(baseHash, oldPath ?? filePath), read(hash, filePath)])
      return { oldContent, newContent, isBinary: BINARY_EXTS.has(path.extname(filePath).toLowerCase()), language: langFromPath(filePath) }
    }
    const [newRes, oldRes] = await Promise.all([
      execSafe(['show', `${hash}:${filePath}`], repoPath),
      execSafe(['show', `${hash}^:${filePath}`], repoPath),
    ])
    const newContent = newRes.exitCode === 0 ? newRes.stdout : ''
    const oldContent = oldRes.exitCode === 0 ? oldRes.stdout : ''
    const isBinary = BINARY_EXTS.has(path.extname(filePath).toLowerCase())
    return { oldContent, newContent, isBinary, language: langFromPath(filePath) }
  }
}

export interface BlameEntry {
  hash: string
  author: string
  timestamp: number
  summary: string
  lineNo: number
  line: string
}

function parsePorcelainBlame(output: string): BlameEntry[] {
  const lines = output.split('\n')
  const result: BlameEntry[] = []
  let i = 0

  while (i < lines.length) {
    const header = lines[i]
    if (!header || !/^[0-9a-f]{40} /.test(header)) { i++; continue }

    const parts = header.split(' ')
    const hash = parts[0]
    const resultLineNo = parseInt(parts[2], 10)

    const meta: Record<string, string> = {}
    i++
    while (i < lines.length && !lines[i].startsWith('\t')) {
      const ln = lines[i]
      const sp = ln.indexOf(' ')
      if (sp > 0) meta[ln.slice(0, sp)] = ln.slice(sp + 1)
      i++
    }

    const content = lines[i]?.startsWith('\t') ? lines[i].slice(1) : ''
    result.push({
      hash,
      author: meta['author'] ?? 'Unknown',
      timestamp: parseInt(meta['author-time'] ?? '0', 10) * 1000,
      summary: meta['summary'] ?? '',
      lineNo: isNaN(resultLineNo) ? result.length + 1 : resultLineNo,
      line: content,
    })
    i++
  }

  return result
}

export const gitService = new GitService()
