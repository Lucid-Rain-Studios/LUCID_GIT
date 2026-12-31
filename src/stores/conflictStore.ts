import { create } from 'zustand'
import { ipc } from '@/ipc'

/**
 * Requests to open the conflict resolver, from anywhere in the tree.
 *
 * AppShell opens the resolver in a dedicated desktop window. Conflicts surface far from it — the
 * stash panel is nested two levels inside History and Timeline, and a stash
 * apply conflicts as readily as a merge does. Threading a callback down every
 * one of those paths would be a lot of prop drilling for one rare event, and
 * the next caller would have to do it again.
 */
interface ConflictState {
  /**
   * Label for what was being merged in — a branch name for a real merge, or a
   * description like "the stashed changes". Null when the resolver is closed.
   */
  target: string | null
  open: (target: string) => void
  close: () => void
  /** Repository whose paused cherry-pick, revert or rebase is being resolved. */
  pausedRepo: string | null
  openPaused: (repoPath: string) => void
  closePaused: () => void
}

export const useConflictStore = create<ConflictState>(set => ({
  target: null,
  open: (target: string) => set({ target }),
  close: () => set({ target: null }),
  pausedRepo: null,
  openPaused: repoPath => set(s => ({ pausedRepo: s.pausedRepo ?? repoPath })),
  closePaused: () => set({ pausedRepo: null }),
}))

/**
 * Open the resolver if `error` is git reporting a conflict.
 *
 * Returns true when it took responsibility for the error, so the caller can
 * skip showing its own message — the resolver is a better answer than a raw
 * "CONFLICT (content): Merge conflict in ..." dump.
 */
export function routeConflictToResolver(error: unknown, target: string): boolean {
  const message = error instanceof Error ? error.message : String(error)
  if (!/conflict/i.test(message)) return false
  useConflictStore.getState().open(target)
  return true
}

/**
 * Open the recovery dialog when a failed command left a cherry-pick, revert or
 * rebase waiting. Asks Git instead of matching the error text, so an operation
 * that stopped for another reason, such as an empty commit, is found too.
 * Returns true when the caller should not show its own error.
 */
export async function routePausedOperation(repoPath: string): Promise<boolean> {
  const paused = await ipc.pausedOperation(repoPath, false).catch(() => null)
  if (!paused) return false
  useConflictStore.getState().openPaused(repoPath)
  return true
}
