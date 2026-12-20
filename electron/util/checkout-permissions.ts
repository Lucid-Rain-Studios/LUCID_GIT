import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { lockService } from '../services/LockService'
import { logService } from '../services/LogService'
import { exec, execSafe, ProgressCallback } from './dugite-exec'
import { prepareUnlockPermissions } from './unlock-permissions'
import { nulPaths } from './git-paths'

// Stock Git LFS scripts, LF normalized. Unknown scripts keep their
// original environment, even if they also happen to invoke git-lfs.
const stockCommit = 'f3eb4d1f62924c09d481a0563a84b158c66eb2feb3431cfdb3e6760aab4d661d'
const stockMerge = 'cecb594e8fa65831654fc95e96db9f1249e09c52810c6fbb2b428280aac22158'
const stockCheckout = '8d606e58cce98604696a4abcf3ae1ebde6f9f31ac72bb0d44e2444cc39f26030'

export async function stockLfsHook(gitDir: string, kind: 'post-merge' | 'post-checkout' | 'post-commit') {
  const hook = path.join(gitDir, 'hooks', kind)
  const stat = await fs.lstat(hook)
  if (!stat.isFile() || stat.size > 1024 || (process.platform !== 'win32' && !(stat.mode & 0o111))) return
  const hash = createHash('sha256').update((await fs.readFile(hook, 'utf8')).replace(/\r\n/g, '\n')).digest('hex')
  return hash === (kind === 'post-merge' ? stockMerge : kind === 'post-commit' ? stockCommit : stockCheckout)
}

export async function canScopeCheckout(repo: string) {
  if (process.env.GIT_LFS_SET_LOCKABLE_READONLY !== undefined) return false
  // Only ordinary worktrees with stock hooks. Linked worktrees, sparse trees
  // and custom policy settings keep the native checkout path.
  if (!await stockLfsHook(path.join(repo, '.git'), 'post-checkout')) return false
  const config = await execSafe(['config', '--get-regexp', '^(core\\.(hookspath|sparsecheckout)|lfs\\.setlockablereadonly)$'], repo)
  return config.exitCode === 1
}

async function branchPlan(repo: string, ref: string) {
  // A native listing beat the extra Git processes on a 4,096-directory
  // fixture. Use index size as a cheap proxy for a large checkout. This is
  // only a performance hint, never a source of paths or ownership.
  if ((await fs.stat(path.join(repo, '.git', 'index'))).size < 1024 * 1024) return
  if (ref.startsWith('-') || !await canScopeCheckout(repo)) return
  const revisions = await execSafe(['rev-parse', '--revs-only', 'HEAD', ref + '^{commit}'], repo)
  const ids = revisions.stdout.trim().split(/\r?\n/)
  if (revisions.exitCode || ids.length !== 2 || !ids.every(id => /^[a-f0-9]{40,64}$/.test(id))) return
  const [head, target] = ids
  const files = head === target ? [] : await changedPaths(repo, head, target)
  if (files) return { head, target, files }
}

export async function switchWithPermissions(repo: string, ref: string, run: (options: string[]) => Promise<void>, progress?: ProgressCallback) {
  const plan = await branchPlan(repo, ref).catch(() => undefined)
  if (!plan) return run([])
  await run(['-c', 'lfs.setlockablereadonly=false'])
  const start = Date.now()
  const actual = (await exec(['rev-parse', '--verify', 'HEAD'], repo)).stdout.trim()
  try {
    if (actual !== plan.target) throw new Error('Checkout target changed')
    progress?.({ id: 'branch-permissions', label: 'Checking branch file permissions', status: 'running' })
    await reconcile(repo, plan.files)
    logService.info('git.checkout', 'Checked ' + plan.files.length + ' changed paths in ' + (Date.now() - start) + 'ms')
  } catch {
    logService.warn('git.checkout', 'Running native LFS permission recovery after checkout')
    await exec(['lfs', 'post-checkout', plan.head, actual, '1'], repo)
  }
}

export async function changedPaths(repo: string, head: string, target: string) {
  const files = nulPaths((await exec(['diff', '--no-renames', '--name-only', '-z', head, target, '--'], repo)).stdout)
  if (files.length > 4096 || files.some(p => /(^|\/)\.(gitattributes|lfsconfig)$|[\\\uFFFD]/i.test(p))) return
  return files
}

export async function reconcile(repo: string, files: string[], progress?: ProgressCallback) {
  if (!files.length) return
  await lockService.withCachedLockPaths(repo, async readOwned => {
    const permissions = await prepareUnlockPermissions(repo, files)
    if (!permissions.hasLockableFiles) return
    const owned = await readOwned()
    for (let i = 0; i < files.length; i += 16) {
      const batch = files.slice(i, i + 16)
      const results = await Promise.allSettled(batch.map(file => permissions.apply(file, owned.has(file))))
      for (const result of results) if (result.status === 'rejected') throw result.reason
      if (i % 256 === 0 || i + batch.length === files.length) {
        progress?.({ id: 'pull-permissions', label: 'Checking incoming file permissions', status: 'running',
          current: i + batch.length, total: files.length })
      }
    }
  })
}
