import { create } from 'zustand'
import type { MergeWindowContext, MergeWindowOperation, MergeWindowProgress } from '../../electron/mergeWindowTypes'

interface MergeWindowState {
  task: (MergeWindowProgress & MergeWindowContext) | null
  /** Step running in the Merge window, drawn on this window's loading bar. */
  operation: MergeWindowOperation | null
}

export const useMergeWindowStore = create<MergeWindowState>(() => ({ task: null, operation: null }))

let clearTimer: ReturnType<typeof setTimeout> | undefined

/** The Merge window may be gone before its own result message expires. */
export function showMergeWindowOperation(operation: MergeWindowOperation | null): void {
  clearTimeout(clearTimer)
  useMergeWindowStore.setState({ operation })
  if (operation && !operation.isRunning) {
    clearTimer = setTimeout(() => useMergeWindowStore.setState({ operation: null }), operation.feedback?.kind === 'error' ? 10_000 : 2_000)
  }
}
