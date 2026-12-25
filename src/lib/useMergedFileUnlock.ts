import { useEffect, useMemo, useRef, useState } from 'react'
import { useLockStore } from '@/stores/lockStore'
import { useOperationStore } from '@/stores/operationStore'

const normalize = (file: string) => file.replace(/\\/g, '/')

/** Unlock state shared by the merged-PR dialog and its notification card. */
export function useMergedFileUnlock(repoPath: string | null, targetKey: string | number | null) {
  const locks = useLockStore(s => s.locks)
  const unlockFile = useLockStore(s => s.unlockFile)
  const unlockFiles = useLockStore(s => s.unlockFiles)
  const [unlocking, setUnlocking] = useState<Set<string>>(new Set())
  const [unlocked, setUnlocked] = useState<Set<string>>(new Set())
  const [batching, setBatching] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const currentRepo = useRef(repoPath)
  currentRepo.current = repoPath

  useEffect(() => { setUnlocked(new Set()); setFailure(null) }, [repoPath, targetKey])
  // Closing the dialog does not stop a batch, so only a repository change clears it.
  useEffect(() => { setUnlocking(new Set()); setBatching(false) }, [repoPath])

  const lockIds = useMemo(() => new Map(locks.map(lock => [normalize(lock.path), lock.id])), [locks])
  // The store drops locks before the server confirms, so a file that is still
  // being unlocked must not count as done just because its lock left the list.
  const isDone = (file: string) => !unlocking.has(file) && (unlocked.has(file) || !lockIds.has(normalize(file)))

  const track = async (files: string[], work: (repo: string) => Promise<string[]>) => {
    if (!repoPath) return
    setFailure(null)
    setUnlocking(prev => new Set([...prev, ...files]))
    let done: string[] = [], error: string | null = null
    try { done = await work(repoPath) } catch (e) { error = String(e) }
    if (currentRepo.current !== repoPath) return
    if (error) setFailure(error)
    setUnlocked(prev => new Set([...prev, ...done]))
    setUnlocking(prev => { const next = new Set(prev); files.forEach(file => next.delete(file)); return next })
  }

  const unlockOne = async (file: string) => {
    if (unlocking.has(file) || isDone(file)) return
    await track([file], async repo => { await unlockFile(repo, file); return [file] })
  }

  // One batch reports a real total and avoids a separate queued request per file.
  const unlockAll = async (files: string[]) => {
    const pending = files.filter(file => !unlocking.has(file) && !isDone(file))
    if (batching || pending.length === 0) return
    setBatching(true)
    await track(pending, async repo => {
      const label = `Unlocking ${pending.length.toLocaleString()} file${pending.length === 1 ? '' : 's'}`
      const result = await useOperationStore.getState().run(label, () =>
        unlockFiles(repo, pending.map(file => ({ filePath: file, lockId: lockIds.get(normalize(file)) }))))
      if (result.failed.length > 0 && currentRepo.current === repo) {
        setFailure(`${result.failed.length.toLocaleString()} of ${pending.length.toLocaleString()} files failed to unlock. First error: ${result.failed[0].error}`)
      }
      const failed = new Set(result.failed.map(item => normalize(item.filePath)))
      return pending.filter(file => !failed.has(normalize(file)))
    })
    if (currentRepo.current === repoPath) setBatching(false)
  }

  return { unlocking, unlocked, batching, failure, isDone, unlockOne, unlockAll }
}
