import { PullTrace } from './pull-trace'
import { stockLfsHook, changedPaths, reconcile } from './checkout-permissions'
import fs from 'node:fs/promises'
import path from 'node:path'
import { logService } from '../services/LogService'
import { exec, execSafe, execWithProgress, ProgressCallback } from './dugite-exec'
interface Start { head: string; gitDir: string }

async function plan(repo: string, before: Start) {
  if (!before.head || process.env.GIT_LFS_SET_LOCKABLE_READONLY !== undefined) return
  if (!await stockLfsHook(before.gitDir, 'post-merge')) return
  const config = await execSafe(['config', '--get-regexp',
    '^(core\\.(hookspath|sparsecheckout)|pull\\..*|merge\\.(ff|autostash)|branch\\..*\\.(mergeoptions|rebase)|lfs\\.setlockablereadonly)$'], repo)
  if (config.exitCode !== 1 && (config.exitCode !== 0 || config.stdout.trim().split('\n').some(line =>
    !/^(pull\.rebase false|pull\.ff (true|only)|merge\.ff (true|only)|lfs\.setlockablereadonly true)$/i.test(line)))) return
  const upstream = await execSafe(['rev-parse', '--verify', '--quiet', '@{upstream}'], repo)
  if (upstream.exitCode !== 0) return
  const target = upstream.stdout.trim()
  if (target === before.head || (await execSafe(['merge-base', '--is-ancestor', before.head, target], repo)).exitCode !== 0) return
  const files = await changedPaths(repo, before.head, target)
  if (!files?.length) return
  return { target, files }
}

// Git writes FETCH_HEAD after transfer and logs/HEAD when the checkout lands.
// Measure these boundaries without recording command arguments or credentials.
// Checkout includes LFS smudging. Post-HEAD includes hooks and Git cleanup.
export async function runPull(repo: string, before: Start, auth: string[], reconcileArgs: string[], progress?: ProgressCallback) {
  const planning = Date.now()
  const scoped = await plan(repo, before).catch(() => undefined)
  const started = Date.now()
  // Sample the progress Git actually emitted. These windows may overlap
  // checkout, so don't add them to the wall-clock phase durations.
  const windows: Record<string, { firstMs: number; lastMs: number }> = {}
  const observe: ProgressCallback = step => {
    if (['receive', 'checkout', 'update-files', 'lfs-down', 'lfs-filter'].includes(step.id)) {
      const now = Date.now() - started
      const window = windows[step.id] ??= { firstMs: now, lastMs: now }
      window.lastMs = now
    }
    progress?.(step)
  }
  const marker = async (file: string) => {
    const stamp = (await fs.stat(path.join(before.gitDir, file)).catch(() => null))?.mtimeMs
    return stamp && stamp >= started ? Math.round(stamp - started) : undefined
  }
  const trace = new PullTrace(progress)
  let closed = false
  const timer = setInterval(async () => {
    const [fetch, head] = await Promise.all([marker('FETCH_HEAD'), marker('logs/HEAD')])
    if (closed) return
    if (head !== undefined) {
      clearInterval(timer)
      trace.headUpdated()
    } else if (fetch !== undefined) trace.fetched()
  }, 1500)
  let failure: { error: unknown } | undefined
  try {
    const options = scoped ? ['-c', 'lfs.setlockablereadonly=false'] : []
    await execWithProgress([...auth, ...options, 'pull', ...reconcileArgs, ...(scoped ? ['--ff-only'] : []), '--progress'], repo, observe, undefined, undefined, trace)
  } catch (error) {
    failure = { error }
  } finally {
    closed = true
    trace.close()
    clearInterval(timer)
  }
  const elapsed = Date.now() - started
  const [fetch, head] = await Promise.all([marker('FETCH_HEAD'), marker('logs/HEAD')])
  logService.info('git.pull', JSON.stringify({ repo, success: !failure, planningMs: started - planning, gitMs: elapsed, fetchMs: fetch, windows,
    mergeAndCheckoutMs: head !== undefined && fetch !== undefined && head >= fetch ? head - fetch : undefined,
    postHeadMs: head === undefined ? undefined : elapsed - head, permissions: scoped ? 'scoped' : 'native' }))
  if (scoped) {
    const start = Date.now()
    try {
      // The remote may have moved during the fetch. Never apply an obsolete list.
      const actual = (await exec(['rev-parse', '--verify', 'HEAD'], repo)).stdout.trim()
      // A refused merge must not change permissions on existing local edits.
      if (actual !== before.head) {
        if (actual !== scoped.target) throw new Error('Pull target changed')
        progress?.({ id: 'pull-permissions', label: 'Checking incoming file permissions', status: 'running' })
        await reconcile(repo, scoped.files, progress)
        logService.info('git.pull', 'Checked ' + scoped.files.length + ' incoming paths in ' + (Date.now() - start) + 'ms')
      }
    } catch {
      progress?.({ id: 'pull-permissions', label: 'Checking all LFS file permissions', status: 'running' })
      logService.warn('git.pull', 'Scoped check unavailable. Running native LFS permission check.')
      try {
        await exec(['lfs', 'post-merge', '0'], repo)
      } catch (error) {
        if (!failure) throw new Error('Pull updated HEAD but LFS permission recovery failed: ' + String(error))
        logService.warn('git.pull', 'LFS permission recovery also failed after the unsuccessful pull.')
      }
      logService.info('git.pull', 'Permission recovery took ' + (Date.now() - start) + 'ms')
    }
  }
  if (failure) throw failure.error
}
