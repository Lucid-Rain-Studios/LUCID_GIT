import type { AppNotification } from '@/ipc'
import { sameGitHubLogin } from '../../electron/util/github-login'

const normalize = (path: string): string => path.replace(/\\/g, '/')

/**
 * The desktop alert for teammates locking files you have uncommitted changes
 * on, or null when nothing overlaps. Locking your own file is normal workflow.
 * One poll raises at most one alert, however many files were locked.
 */
export function dirtyFileLockAlert(
  n: AppNotification, dirtyFiles: Array<{ path: string }>, myLogin: string | null,
): { title: string; body: string } | null {
  const changes = n.lockChanges ?? [{
    path: n.body,
    ownerLogin: (n.meta as { ownerLogin?: string } | undefined)?.ownerLogin,
    ownerName: n.title.replace(/ locked a file$/, ''),
  }]
  const dirty = new Set(dirtyFiles.map(file => normalize(file.path)))
  const conflicts = changes.filter(lock => dirty.has(normalize(lock.path)) && !sameGitHubLogin(lock.ownerLogin, myLogin))
  if (!conflicts.length) return null
  const first = `${normalize(conflicts[0].path)} was locked by ${conflicts[0].ownerName}`
  return conflicts.length === 1
    ? { title: 'Conflict ahead — file locked', body: first }
    : { title: 'Conflict ahead — files locked', body: `${conflicts.length} files you have changes on were locked. ${first}` }
}
