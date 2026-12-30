import { create } from 'zustand'
import type { PullRequest } from '@/ipc'

interface PRDialogState {
  /** The create dialog is open. */
  open: boolean
  /** The open PR being edited; set instead of `open`. */
  editing: PullRequest | null
  repoPath: string | null
  headBranch: string | null
  remoteUrl: string | null
  /** Opens the edit dialog when the branch already has an open PR, otherwise the create dialog. */
  openDialog: (repoPath: string, headBranch: string, remoteUrl: string, existing?: PullRequest | null) => void
  closeDialog: () => void
}

export const usePRStore = create<PRDialogState>(set => ({
  open: false,
  editing: null,
  repoPath: null,
  headBranch: null,
  remoteUrl: null,
  openDialog: (repoPath, headBranch, remoteUrl, existing = null) =>
    set({ open: !existing, editing: existing, repoPath, headBranch, remoteUrl }),
  closeDialog: () => set({ open: false, editing: null }),
}))
