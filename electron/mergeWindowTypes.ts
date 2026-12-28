export interface MergeWindowContext {
  repoPath: string
  targetBranch: string
  currentBranch: string
}

/** What the Merge window is doing, shown on the main window's loading bar. */
export interface MergeWindowOperation {
  isRunning: boolean
  label: string
  latestStep: import('./types').OperationStep | null
  startedAt: number | null
  feedback: { kind: 'success' | 'error'; text: string; details?: string } | null
}

export interface MergeWindowProgress {
  stage: string
  phase: 'running' | 'attention' | 'complete'
  error?: string
  autoDismiss?: boolean
}
