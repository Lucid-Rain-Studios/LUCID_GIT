import { useBackgroundRepoTaskStore } from '@/stores/backgroundRepoTaskStore'
import { useMergeWindowStore } from '@/stores/mergeWindowStore'
import { usePRReviewStore } from '@/stores/prReviewStore'
import { useDialogOverlayDismiss } from '@/lib/useDialogOverlayDismiss'
import React, { useState, useEffect, useCallback, useRef } from 'react'
import lucidGitIcon from '@/lib/icons/lucid_git.svg'
import { ipc, SyncStatus, UpdateInfo, PresenceEntry } from '@/ipc'
import { useRepoStore } from '@/stores/repoStore'
import { useAuthStore } from '@/stores/authStore'
import { useOperationStore } from '@/stores/operationStore'
import { useErrorStore } from '@/stores/errorStore'
import { usePRStore } from '@/stores/prStore'
import { NotificationBell } from '@/components/notifications/NotificationBell'
import { ClearLockCacheButton } from '@/components/locks/ClearLockCacheButton'
import { useFetchBusy } from '@/lib/fetchActivity'
import { getLastFetch, markFetchPerformed, onFetchPerformed } from '@/lib/fetchState'
import {
  canCreatePR,
  canPush,
  createPRDisabledReason,
  fetchButtonLabel,
  fetchDisabledReason,
  pullButtonLabel,
  pullDisabledReason,
  pushButtonLabel,
  pushDisabledReason,
} from '@/lib/syncButtonLogic'
import { useStatusToastStore } from '@/stores/statusToastStore'
import { useDialogStore } from '@/stores/dialogStore'
import { setTopBarSyncHandlers, updateTopBarSyncSnapshot, hasBranchIntegrated, markBranchIntegrated } from '@/lib/topBarSyncBridge'
import { ActionBtn } from '@/components/ui/ActionBtn'
import { RepositoryRefreshWarning } from './RepositoryRefreshWarning'
import { RepositoryErrorIndicator } from './RepositoryErrorIndicator'
import { usePerformanceStore } from '@/stores/performanceStore'
import { pollWhileVisible } from '@/lib/visiblePolling'
import { findBranchPR, useOpenPRs } from '@/lib/useOpenPRs'

interface TopBarProps {
  onOpen:           () => void
  onClone:          () => void
  onAddAccount:     () => void
  onSynced?:        (repoPath: string) => void
  onMergeConflict?: (branch: string) => void
  /** Called when a push is rejected by GitHub LFS strict locking. */
  onPushBlockedByLocks?: (errorMessage: string) => void
  onOpenIndexRecovery?: () => void
}

const CONFIRM_BRANCH_KEY = 'lucid-git:confirm-branch-switch'
const sessionTopBarFetched = new Set<string>()

function parseGitHubSlug(url: string): string | null {
  const m1 = url.match(/^git@github\.com:([^/]+)\/(.+?)(?:\.git)?$/)
  if (m1) return `${m1[1]}/${m1[2]}`
  const m2 = url.match(/^https?:\/\/github\.com\/([^/]+)\/(.+?)(?:\.git)?$/)
  if (m2) return `${m2[1]}/${m2[2]}`
  return null
}

export function TopBar({ onOpen, onClone, onAddAccount, onSynced, onMergeConflict, onPushBlockedByLocks, onOpenIndexRecovery }: TopBarProps) {
  const panelPollMs = usePerformanceStore(s => s.settings.panelPollSeconds) * 1000
  const repoPath = useRepoStore(s => s.repoPath)
  const currentBranch = useRepoStore(s => s.currentBranch)
  const refreshStatus = useRepoStore(s => s.refreshStatus)
  const loadBranches = useRepoStore(s => s.loadBranches)
  const recentRepos = useRepoStore(s => s.recentRepos)
  const openRepo = useRepoStore(s => s.openRepo)
  const removeRecentRepo = useRepoStore(s => s.removeRecentRepo)
  const clearRepo = useRepoStore(s => s.clearRepo)
  const branches = useRepoStore(s => s.branches)
  const checkout = useRepoStore(s => s.checkout)
  const fileStatus = useRepoStore(s => s.fileStatus)
  const syncTick = useRepoStore(s => s.syncTick)
  const bumpSyncTick = useRepoStore(s => s.bumpSyncTick)
  const { accounts, currentAccountId, permissionErrors, fetchRepoPermission, viewAsRole, setViewAsRole } = useAuthStore()
  const opRun   = useOperationStore(s => s.run)
  const pushErr = useErrorStore(s => s.pushRaw)
  const openPRDialog = usePRStore(s => s.openDialog)
  const showStatusToast = useStatusToastStore(s => s.show)

  const [sync, setSync]       = useState<SyncStatus | null>(null)
  const [syncOp, setSyncOp]   = useState<'idle' | 'fetching' | 'pulling' | 'pushing'>('idle')
  const [syncErr, setSyncErr] = useState<string | null>(null)
  const [updatingFromMain, setUpdatingFromMain] = useState(false)
  const [defaultBranch, setDefaultBranch] = useState<string>('main')
  const [hasFetched, setHasFetched] = useState(() => repoPath ? sessionTopBarFetched.has(repoPath) : false)
  const [isMaximized, setIsMaximized] = useState(false)
  const [remoteUrl, setRemoteUrl] = useState<string | null>(null)
  const [repoMenuOpen, setRepoMenuOpen] = useState(false)
  const [branchMenuOpen, setBranchMenuOpen] = useState(false)
  const [branchConfirm, setBranchConfirm] = useState<string | null>(null)
  const pushRunning = useRef(false)

  const localBranches  = branches.filter(b => !b.isRemote)
  const remoteBranches = branches.filter(b => b.isRemote)

  const hasChanges = fileStatus.length > 0

  const handleBranchSelect = (branchName: string) => {
    setBranchMenuOpen(false)
    if (branchName === currentBranch) return
    // Always show dialog when there are uncommitted changes (stash choice)
    // Otherwise respect "don't ask again" preference
    if (!hasChanges && localStorage.getItem(CONFIRM_BRANCH_KEY) === 'false') {
      checkout(branchName)
    } else {
      setBranchConfirm(branchName)
    }
  }

  const [updateInfo, setUpdateInfo]       = useState<UpdateInfo | null>(null)
  const [updateReady, setUpdateReady]     = useState(false)
  const [updateDismissed, setUpdateDismissed] = useState(false)
  const [downloading, setDownloading]     = useState(false)

  const loadSync = useCallback(async (): Promise<SyncStatus | null> => {
    if (!repoPath) return null
    try {
      const next = await ipc.getSyncStatus(repoPath)
      setSync(next)
      return next
    } catch {
      return null
    }
  }, [repoPath])

  const refreshRevisionState = async (workingTree = true) => {
    if (!repoPath || useRepoStore.getState().repoPath !== repoPath) return
    // Fetch only updates refs. Pull/push/merge still refresh working-file state.
    await (workingTree ? refreshStatus() : loadBranches())
    if (useRepoStore.getState().repoPath !== repoPath) return
    bumpSyncTick(true)
    onSynced?.(repoPath)
  }

  useEffect(() => {
    setSync(null); setSyncErr(null)
    setHasFetched(repoPath ? sessionTopBarFetched.has(repoPath) : false)
    if (repoPath) {
      loadSync().then(next => {
        if (!next?.hasUpstream) return
        sessionTopBarFetched.add(repoPath)
        setHasFetched(true)
      })
    }
  }, [repoPath, currentBranch, syncTick, loadSync])

  useEffect(() => {
    return onFetchPerformed((path) => {
      sessionTopBarFetched.add(path)
      if (path === repoPath) {
        setHasFetched(true)
      }
    })
  }, [repoPath])

  // Pick up auto-fetches performed by ForecastService. It fetches every
  // few minutes on its own; mirror its `lastPolledAt` into our renderer-
  // side last-fetch state so the badge and timestamp stay accurate.
  useEffect(() => {
    if (!repoPath) return
    let cancelled = false
    const poll = async () => {
      try {
        const st = await ipc.forecastStatus(repoPath)
        if (!cancelled && st?.lastPolledAt) {
          const stored = getLastFetch(repoPath) ?? 0
          if (st.lastPolledAt > stored) {
            markFetchPerformed(repoPath, st.lastPolledAt)
            await loadSync()
          }
        }
      } catch { /* forecast not started — ignore */ }
    }
    poll()
    const stop = pollWhileVisible(poll, panelPollMs)
    return () => { cancelled = true; stop() }
  }, [repoPath, loadSync, panelPollMs])

  useEffect(() => {
    ipc.windowIsMaximized().then(setIsMaximized).catch(() => {})
  }, [])

  useEffect(() => {
    if (!repoPath) return
    ipc.gitDefaultBranch(repoPath).then(b => setDefaultBranch(b)).catch(() => {})
  }, [repoPath])

  useEffect(() => {
    if (!repoPath) { setRemoteUrl(null); return }
    ipc.getRemoteUrl(repoPath).then(setRemoteUrl).catch(() => setRemoteUrl(null))
  }, [repoPath])

  useEffect(() => {
    const unsubAvail = ipc.onUpdateAvailable((info: UpdateInfo) => { setUpdateInfo(info); setUpdateDismissed(false) })
    const unsubReady = ipc.onUpdateReady(() => { setUpdateReady(true); setDownloading(false) })
    const unsubError = ipc.onUpdateError(message => { setDownloading(false); useStatusToastStore.getState().show('Update failed: ' + message + '. Retry the download or check Settings.') })
    return () => { unsubAvail(); unsubReady(); unsubError() }
  }, [])

  const doPush = async (force = false) => {
    if (!repoPath || syncOp !== 'idle' || updatingFromMain || pushRunning.current) return
    if (!force && !canPushNow) return
    if (force) {
      const approved = await useDialogStore.getState().confirm({
        title: 'Force push?',
        message: `Replace the remote history of ${currentBranch} with your local branch?`,
        detail: 'This can remove commits from the remote branch. Force with lease will reject the push if the remote has changed since your last fetch.',
        confirmLabel: 'Force push',
        danger: true,
      })
      const current = useRepoStore.getState()
      if (!approved || current.repoPath !== repoPath || current.currentBranch !== currentBranch) return
    }
    if (pushRunning.current) return
    pushRunning.current = true
    setSyncOp('pushing'); setSyncErr(null)
    try {
      await opRun(force ? 'Force pushing…' : 'Pushing…', () => ipc.push(repoPath, force))
      if (!force) {
        markFetchPerformed(repoPath)
        sessionTopBarFetched.add(repoPath)
        setHasFetched(true)
      }
      if (!hasPublishedBranch) markBranchIntegrated(repoPath, currentBranch, false)
      await refreshRevisionState(); showStatusToast('Push successful.')
    }
    catch (e) {
      const s = String(e)
      if (s.includes('PUSH_REQUIRES_PULL:')) {
        markFetchPerformed(repoPath)
        sessionTopBarFetched.add(repoPath)
        setHasFetched(true)
        await refreshRevisionState()
        showStatusToast('Push blocked. Pull the new updates or Update from main first.')
        setSyncErr(s)
        await useDialogStore.getState().alert({
          title: 'Pull updates before pushing',
          message: `Fetch found new remote updates. Pull them or Update from ${defaultBranch}, then try Push again.`,
        })
        return
      }
      if (s.toLowerCase().includes('everything up-to-date') || s.toLowerCase().includes('up to date')) {
        showStatusToast('No files to push.')
        return
      }
      // GitHub LFS strict-mode rejection: surface a recovery dialog that lists
      // the locks blocking this push and lets the user unlock or coordinate.
      if (/cannot update locked files/i.test(s) && onPushBlockedByLocks) {
        showStatusToast('Push blocked by LFS locks.')
        onPushBlockedByLocks(s)
        return
      }
      showStatusToast('Push failed.')
      setSyncErr(s); pushErr(s, repoPath)
    }
    finally { pushRunning.current = false; setSyncOp('idle') }
  }

  /**
   * A merge that was started but never concluded (MERGE_HEAD on disk) blocks
   * every pull / update — git aborts with "You have not concluded your merge".
   * Detect that up front and send the user to the conflict resolver instead of
   * failing with a raw git error. Returns true when sync must not proceed.
   */
  const routeIfMergeInProgress = async (verb: string): Promise<boolean> => {
    if (!repoPath) return false
    const existingMerge = await ipc.mergeInProgress(repoPath).catch(() => null)
    if (!existingMerge) return false
    showStatusToast(existingMerge.blockingReason
      ? 'The unfinished merge requires recovery before you can continue.'
      : `Finish the in-progress merge before ${verb}.`)
    onMergeConflict?.(existingMerge.mergedBranch)
    return true
  }

  const doUpdateFromMain = async () => {
    if (!repoPath || updatingFromMain || syncOp !== 'idle') return
    setUpdatingFromMain(true)
    try {
      // An unconcluded merge blocks the update — resolve it first.
      if (await routeIfMergeInProgress(`updating from ${defaultBranch}`)) return
      // FIRST: fetch, then check whether any uncommitted edits touch files
      // that also changed upstream. No merge starts until this is clear —
      // if it isn't, the user is prompted to stash the overlapping files.
      await opRun(`Checking ${defaultBranch} for conflicts…`, () => ipc.fetch(repoPath))
      const overlap = await ipc.updateFromMainConflicts(repoPath)
      let stashed = false
      if (overlap.length > 0) {
        const stashAndUpdate = await useDialogStore.getState().confirm({
          title: `Stash changes before updating from ${defaultBranch}`,
          message: `${overlap.length} local file${overlap.length === 1 ? '' : 's'} must be committed or stashed before this merge. Staged changes can block a merge even when incoming commits touch different files.`,
          detail: 'Stash your changes to update safely — restore them anytime from the Stash panel.',
          confirmLabel: 'Stash & Update',
          cancelLabel: 'Cancel',
        })
        if (!stashAndUpdate) return
        await opRun('Stashing local changes…', () => ipc.stashSave(repoPath, `Auto-stash before update from ${defaultBranch}`))
        stashed = true
      }
      await opRun(`Updating from ${defaultBranch}…`, () => ipc.updateFromMain(repoPath))
      markBranchIntegrated(repoPath, currentBranch)
      markFetchPerformed(repoPath)
      sessionTopBarFetched.add(repoPath)
      setHasFetched(true)
      await refreshRevisionState()
      showStatusToast(stashed
        ? `Update from ${defaultBranch} successful — your changes are in the stash.`
        : `Update from ${defaultBranch} successful.`)
    } catch (e) {
      const s = String(e)
      // Always surface the underlying git error (file lock, conflict, etc.)
      // so the user can see *why* the update failed. If git also left us
      // mid-merge (MERGE_HEAD with unresolved files), additionally open the
      // merge dialog so the user can pick ours/theirs per file.
      let inProgressBranch: string | null = null
      let mergeNeedsRecovery = false
      try {
        const inProgress = await ipc.mergeInProgress(repoPath)
        if (inProgress) {
          inProgressBranch = inProgress.mergedBranch
          mergeNeedsRecovery = !!inProgress.blockingReason
        }
      } catch {
        // ignore — error panel still shows below
      }
      if (inProgressBranch) {
        showStatusToast(mergeNeedsRecovery
          ? `Update from ${defaultBranch} failed; merge recovery is required.`
          : `Update from ${defaultBranch} hit conflicts.`)
      } else {
        showStatusToast(`Update from ${defaultBranch} failed.`)
      }
      pushErr(s, repoPath)
      if (inProgressBranch && onMergeConflict) {
        onMergeConflict(inProgressBranch)
      }
    } finally {
      setUpdatingFromMain(false)
    }
  }

  const prBusy = usePRReviewStore(s => s.busy)
  const localMergeBusy = useMergeWindowStore(s => !!s.task && s.task.phase !== 'complete')
  const taskBusy = useBackgroundRepoTaskStore(s => !!repoPath && s.repoPath === repoPath)
  const mergeBusy = prBusy || localMergeBusy || taskBusy
  const fetching = useFetchBusy(repoPath)
  const isIdle    = syncOp === 'idle' && !mergeBusy && !fetching
  const hasBehind = (sync?.behind ?? 0) > 0
  const ghSlug = remoteUrl ? parseGitHubSlug(remoteUrl) : null
  const busyState = syncOp === 'idle' ? (fetching ? 'fetch' : 'idle') : syncOp === 'fetching' ? 'fetch' : syncOp === 'pulling' ? 'pull' : 'push'
  const hasUpstream = sync?.hasUpstream ?? true
  const hasPublishedBranch = sync?.hasPublishedBranch ?? hasUpstream
  const hasIntegrated = !!repoPath && hasBranchIntegrated(repoPath, currentBranch)
  const canPushNow = !mergeBusy && !updatingFromMain && canPush(hasFetched, sync?.behind ?? 0, sync?.ahead ?? 0, busyState, hasPublishedBranch, hasIntegrated)
  const canCreatePRNow = !mergeBusy && canCreatePR(!!ghSlug, currentBranch, busyState)
  const pushReason = updatingFromMain ? 'Update in progress' : pushDisabledReason(hasFetched, sync?.behind ?? 0, sync?.ahead ?? 0, busyState, hasPublishedBranch, hasIntegrated)
  const branchPR = findBranchPR(useOpenPRs(ghSlug), ghSlug, currentBranch)
  const createPRReason = createPRDisabledReason(!!ghSlug, currentBranch, busyState)

  const doFetch = async () => {
    if (fetching || !repoPath || syncOp !== 'idle') return
    setSyncOp('fetching'); setSyncErr(null)
    try {
      await opRun('Fetching…', () => ipc.fetch(repoPath))
      markFetchPerformed(repoPath)
      sessionTopBarFetched.add(repoPath)
      setHasFetched(true)
      await refreshRevisionState(false)
      showStatusToast('Fetch successful.')
    } catch (e) {
      const s = String(e)
      showStatusToast('Fetch failed.')
      setSyncErr(s); pushErr(s, repoPath)
    }
    finally { setSyncOp('idle') }
  }

  const doTopBarPull = async () => {
    if (!repoPath || syncOp !== 'idle') return
    setSyncOp('pulling'); setSyncErr(null)

    try {
      // An unconcluded merge blocks the pull — resolve it first.
      if (await routeIfMergeInProgress('pulling')) return
      // FIRST: fetch, then check whether local edits overlap the incoming
      // changes. The pull only proceeds once that is clear — if it isn't, the
      // user is prompted to stash the overlapping files first. Edits to
      // unrelated files merge in cleanly with no prompt.
      let willStash = false
      if (hasChanges) {
        await opRun('Checking for conflicts…', () => ipc.fetch(repoPath))
        const overlap = await ipc.mergeOverlapFiles(repoPath, '@{u}')
        if (overlap.length > 0) {
          const stashAndPull = await useDialogStore.getState().confirm({
            title: 'Commit or stash before pulling',
            message: `${overlap.length} local file${overlap.length === 1 ? '' : 's'} must be committed or stashed before this pull. Staged changes can block a merge even when incoming commits touch different files.`,
            detail: 'Commit your changes in the Changes panel, or stash them and pull now.',
            confirmLabel: 'Stash & Pull',
            cancelLabel: 'Cancel',
          })
          if (!stashAndPull) return
          willStash = true
        }
      }

      const stashed = willStash && useRepoStore.getState().fileStatus.length > 0
      if (stashed) {
        await opRun('Stashing local changes…', () => ipc.stashSave(repoPath, 'Auto-stash before pull'))
      }
      await opRun('Pulling…', () => ipc.pull(repoPath))
      markBranchIntegrated(repoPath, currentBranch)
      markFetchPerformed(repoPath)
      sessionTopBarFetched.add(repoPath)
      setHasFetched(true)
      await refreshRevisionState()
      showStatusToast(stashed ? 'Pull successful — your changes are in the stash.' : 'Pull successful.')
    } catch (e) {
      const s = String(e)
      // Any pull failure that leaves MERGE_HEAD behind needs the conflict
      // resolver — git reports a variety of strings here ("Automatic merge
      // failed", "CONFLICT (content)", "not concluded your merge", binary
      // conflict warnings, etc.) so don't try to match all of them. If a
      // merge is in progress, route to the dialog unconditionally — that's
      // always the right next step regardless of what git printed.
      if (await routeIfMergeInProgress('pulling')) return
      if (s.toLowerCase().includes('please commit') || s.toLowerCase().includes('local changes')) {
        showStatusToast('Please commit your local changes before pulling.')
        return
      }
      showStatusToast('Pull failed.')
      setSyncErr(s); pushErr(s, repoPath)
    }
    finally { setSyncOp('idle') }
  }



  useEffect(() => {
    updateTopBarSyncSnapshot({
      repoPath: repoPath ?? null,
      sync,
      syncOp,
      hasFetched,
      canPushNow,
      canCreatePRNow,
      defaultBranch,
      updatingFromMain,
    })
  }, [repoPath, sync, syncOp, hasFetched, canPushNow, canCreatePRNow, defaultBranch, updatingFromMain])

  useEffect(() => {
    setTopBarSyncHandlers(repoPath ? {
      fetch: doFetch,
      pull: doTopBarPull,
      push: doPush,
      createPR: () => {
        if (remoteUrl && canCreatePRNow) openPRDialog(repoPath, currentBranch, remoteUrl, branchPR)
      },
      updateFromMain: doUpdateFromMain,
    } : null)
    return () => setTopBarSyncHandlers(null)
  }, [repoPath, remoteUrl, canCreatePRNow, branchPR, currentBranch, doFetch, doTopBarPull, doPush, doUpdateFromMain, openPRDialog])

  const repoName = repoPath
    ? (repoPath.replace(/\\/g, '/').split('/').pop() ?? repoPath)
    : null

  const currentAccount = accounts.find(a => a.userId === currentAccountId)

  // Presence is private to the Admin Team view.
  const branchPresence: Record<string, PresenceEntry[]> = {}

  const showBanner = !updateDismissed && (updateReady || !!updateInfo)
  const [permWarnDismissed, setPermWarnDismissed] = useState(false)
  const permError = repoPath ? permissionErrors[repoPath] : false

  useEffect(() => { setPermWarnDismissed(false) }, [repoPath])

  return (
    <>
      {/* Permission warning banner */}
      {repoPath && permError && !permWarnDismissed && (
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          padding: '0 16px', height: 28, fontSize: 11,
          fontFamily: 'var(--lg-font-mono)', flexShrink: 0,
          background: 'rgba(245,168,50,0.08)',
          borderBottom: '1px solid rgba(245,168,50,0.2)',
          color: '#f5a832',
        }}>
          <span>Permission check unavailable — operating in collaborator mode. Admin features are restricted.</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              onClick={() => fetchRepoPermission(repoPath)}
              style={{ padding: '0 8px', height: 20, borderRadius: 4, border: '1px solid currentColor',
                background: 'transparent', color: 'inherit', fontFamily: 'inherit', fontSize: 10, cursor: 'pointer' }}
            >Retry</button>
            <button onClick={() => setPermWarnDismissed(true)}
              style={{ background: 'none', border: 'none', color: 'inherit', opacity: 0.4, cursor: 'pointer', fontSize: 14 }}>
              ✕
            </button>
          </div>
        </div>
      )}

      {/* Role preview banner — visible whenever an admin is viewing as another role */}
      {viewAsRole && (
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          padding: '0 16px', height: 28, fontSize: 11,
          fontFamily: 'var(--lg-font-mono)', flexShrink: 0,
          background: 'rgba(167,139,250,0.08)',
          borderBottom: '1px solid rgba(167,139,250,0.2)',
          color: '#a78bfa',
        }}>
          <span>
            Previewing as {viewAsRole === 'write' ? 'Collaborator' : 'Read-only'} — admin features are restricted.
          </span>
          <button
            onClick={() => setViewAsRole(null)}
            style={{
              padding: '0 8px', height: 20, borderRadius: 4,
              border: '1px solid currentColor', background: 'transparent',
              color: 'inherit', fontFamily: 'inherit', fontSize: 10,
              fontWeight: 600, cursor: 'pointer',
            }}
          >
            Switch back to Admin
          </button>
        </div>
      )}

      {/* Update banner */}
      {showBanner && (
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          padding: '0 16px', height: 28, fontSize: 11,
          fontFamily: 'var(--lg-font-mono)', flexShrink: 0,
          background: updateReady ? 'rgba(45,189,110,0.1)' : 'rgba(74,158,255,0.1)',
          borderBottom: `1px solid ${updateReady ? 'rgba(45,189,110,0.2)' : 'rgba(74,158,255,0.2)'}`,
          color: updateReady ? '#2dbd6e' : '#4a9eff',
        }}>
          <span>
            {updateReady
              ? `Update v${updateInfo?.version ?? ''} downloaded — ready to install`
              : `Update v${updateInfo?.version ?? ''} available`}
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {!updateReady && (
              <button onClick={() => { setDownloading(true); ipc.updateDownload().catch(() => setDownloading(false)) }}
                disabled={downloading}
                style={{ padding: '0 8px', height: 20, borderRadius: 4, border: '1px solid currentColor',
                  background: 'transparent', color: 'inherit', fontFamily: 'inherit', fontSize: 10, cursor: 'pointer' }}>
                {downloading ? 'Downloading…' : 'Download'}
              </button>
            )}
            {updateReady && (
              <button onClick={() => ipc.updateInstall()}
                style={{ padding: '0 8px', height: 20, borderRadius: 4, border: '1px solid currentColor',
                  background: 'transparent', color: 'inherit', fontFamily: 'inherit', fontSize: 10,
                  fontWeight: 700, cursor: 'pointer' }}>
                Restart &amp; Install
              </button>
            )}
            <button onClick={() => setUpdateDismissed(true)}
              style={{ background: 'none', border: 'none', color: 'inherit', opacity: 0.4, cursor: 'pointer', fontSize: 14 }}>
              ✕
            </button>
          </div>
        </div>
      )}

      {/* Branch switch confirmation */}
      {branchConfirm && (
        <BranchConfirmDialog
          from={currentBranch}
          to={branchConfirm}
          hasChanges={hasChanges}
          onConfirm={async ({ dontAskAgain, stash }) => {
            if (dontAskAgain) localStorage.setItem(CONFIRM_BRANCH_KEY, 'false')
            if (stash && repoPath) await ipc.stashSave(repoPath, `Auto-stash before switching to ${branchConfirm}`)
            checkout(branchConfirm)
            setBranchConfirm(null)
          }}
          onCancel={() => setBranchConfirm(null)}
        />
      )}

      {/* Main bar */}
      <header className="drag-region" style={{
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        height: 46, paddingLeft: 14, paddingRight: 0,
        background: 'var(--lg-bg-secondary)',
        borderBottom: '1px solid var(--lg-border)',
        boxShadow: '0 1px 0 rgba(0,0,0,0.3), 0 4px 20px rgba(0,0,0,0.2)',
        flexShrink: 0, gap: 12, zIndex: 20, position: 'relative',
      }}>
        {/* Left: wordmark + repo + branch */}
        <div className="no-drag-region" style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          {/* Logo mark + wordmark — clickable when repo is open to return to welcome */}
          <LogoWordmark hasRepo={!!repoPath} onClick={() => repoPath && clearRepo()} />

          {repoName ? (
            <>
              <span style={{ color: '#283047', fontSize: 14, flexShrink: 0, userSelect: 'none' }}>›</span>

              {/* Repo name — clickable dropdown trigger */}
              <div style={{ position: 'relative', flexShrink: 0 }}>
                <RepoSwitcherBtn
                  repoName={repoName}
                  repoPath={repoPath!}
                  open={repoMenuOpen}
                  onToggle={() => setRepoMenuOpen(o => !o)}
                />
                {repoMenuOpen && (
                  <>
                    <div
                      onClick={() => setRepoMenuOpen(false)}
                      style={{ position: 'fixed', inset: 0, zIndex: 90 }}
                    />
                    <div style={{
                      position: 'absolute', top: 'calc(100% + 6px)', left: 0, zIndex: 100,
                      background: 'var(--lg-bg-elevated)',
                      border: '1px solid var(--lg-border)',
                      borderRadius: 8,
                      boxShadow: '0 12px 36px rgba(0,0,0,0.6), 0 2px 8px rgba(0,0,0,0.4), inset 0 1px 0 rgba(255,255,255,0.04)',
                      minWidth: 210, overflow: 'hidden',
                      animation: 'slide-down 0.14s ease both',
                    }}>
                      {/* Current repo path label */}
                      <div style={{
                        padding: '9px 12px 7px',
                        borderBottom: '1px solid var(--lg-border)',
                      }}>
                        <div style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 10, fontWeight: 700, color: '#7b8499', letterSpacing: '0.1em', textTransform: 'uppercase', marginBottom: 3 }}>
                          Current repository
                        </div>
                        <div style={{
                          fontFamily: 'var(--lg-font-mono)', fontSize: 10.5,
                          color: '#4a566a',
                          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                          maxWidth: 230,
                        }} title={repoPath!}>
                          {repoPath!.replace(/\\/g, '/')}
                        </div>
                      </div>

                      {/* Actions */}
                      <div style={{ padding: '4px 0' }}>
                        <RepoMenuItem
                          icon={<FolderOpenIcon />}
                          label="Open Repository…"
                          shortcut="⌘O"
                          onClick={() => { setRepoMenuOpen(false); onOpen() }}
                        />
                        <RepoMenuItem
                          icon={<CloneIcon />}
                          label="Clone Repository…"
                          onClick={() => { setRepoMenuOpen(false); onClone() }}
                        />
                      </div>

                      {/* Recent repos (excluding current) */}
                      {recentRepos.filter(p => p !== repoPath).length > 0 && (
                        <>
                          <div style={{ height: 1, background: 'var(--lg-border)' }} />
                          <div style={{ padding: '7px 12px 3px', fontFamily: 'var(--lg-font-ui)', fontSize: 10, fontWeight: 700, color: '#7b8499', letterSpacing: '0.1em', textTransform: 'uppercase' }}>
                            Recent
                          </div>
                          <div style={{ padding: '2px 0 4px' }}>
                            {recentRepos.filter(p => p !== repoPath).map(p => {
                              const name = p.replace(/\\/g, '/').split('/').pop() ?? p
                              return (
                                <RepoMenuItemWithRemove
                                  key={p}
                                  name={name}
                                  path={p}
                                  onClick={() => { setRepoMenuOpen(false); openRepo(p) }}
                                  onRemove={() => removeRecentRepo(p)}
                                />
                              )
                            })}
                          </div>
                        </>
                      )}
                    </div>
                  </>
                )}
              </div>

              {currentBranch && (
                <div style={{ position: 'relative', flexShrink: 0 }}>
                  <button
                    onClick={() => setBranchMenuOpen(o => !o)}
                    disabled={mergeBusy}
                    title={mergeBusy ? 'Finish the repository operation before switching branches' : 'Switch branch'}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 5,
                      background: branchMenuOpen ? 'rgba(74,158,255,0.18)' : 'rgba(74,158,255,0.1)',
                      border: '1px solid rgba(74,158,255,0.2)',
                      borderRadius: 20, paddingLeft: 8, paddingRight: 7, height: 22,
                      cursor: 'pointer', transition: 'background 0.12s',
                    }}
                    onMouseEnter={e => { if (!branchMenuOpen) e.currentTarget.style.background = 'rgba(74,158,255,0.16)' }}
                    onMouseLeave={e => { if (!branchMenuOpen) e.currentTarget.style.background = 'rgba(74,158,255,0.1)' }}
                  >
                    <BranchIconSm />
                    <span style={{
                      fontFamily: 'var(--lg-font-mono)', fontSize: 11.5,
                      color: '#4a9eff', fontWeight: 500, letterSpacing: '0.01em',
                    }}>
                      {currentBranch}
                    </span>
                    <svg width="9" height="9" viewBox="0 0 10 10" fill="none" style={{ color: '#4a9eff', opacity: 0.7, transform: branchMenuOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s' }}>
                      <path d="M2 3.5L5 6.5L8 3.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </button>

                  {branchMenuOpen && (
                    <>
                      <div onClick={() => setBranchMenuOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 90 }} />
                      <div style={{
                        position: 'absolute', top: 'calc(100% + 6px)', left: 0, zIndex: 100,
                        background: 'var(--lg-bg-elevated)', border: '1px solid var(--lg-border)',
                        borderRadius: 8, boxShadow: '0 12px 36px rgba(0,0,0,0.6), 0 2px 8px rgba(0,0,0,0.4)',
                        minWidth: 240, maxHeight: 380, overflowY: 'auto',
                        animation: 'slide-down 0.14s ease both',
                      }}>
                        {/* Local */}
                        <BranchGroupHeader label="Local" />
                        {localBranches.length === 0 ? (
                          <div style={{ padding: '6px 12px 8px', fontFamily: 'var(--lg-font-ui)', fontSize: 12, color: '#4a566a' }}>No local branches</div>
                        ) : (
                          <div style={{ padding: '2px 0 4px' }}>
                            {localBranches.map(b => (
                              <BranchMenuItem
                                key={b.name}
                                name={b.displayName}
                                current={b.current}
                                presence={branchPresence[b.displayName] ?? []}
                                onClick={() => handleBranchSelect(b.displayName)}
                              />
                            ))}
                          </div>
                        )}

                        {/* Remote (origin) */}
                        {remoteBranches.length > 0 && (
                          <>
                            <div style={{ height: 1, background: 'var(--lg-border)' }} />
                            <BranchGroupHeader label="Origin" />
                            <div style={{ padding: '2px 0 6px' }}>
                              {remoteBranches.map(b => (
                                <BranchMenuItem
                                  key={b.name}
                                  name={b.displayName}
                                  current={false}
                                  remote
                                  hasLocal={b.hasLocal}
                                  presence={branchPresence[b.displayName] ?? []}
                                  onClick={() => handleBranchSelect(b.displayName)}
                                />
                              ))}
                            </div>
                          </>
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}
            </>
          ) : (
            <span style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 13, color: '#7b8499' }}>
              No repository open
            </span>
          )}
        </div>

        {/* Right: sync + notifs + account + window controls */}
        <div className="no-drag-region" style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>

          {/* Welcome buttons when no repo */}
          {!repoPath && (
            <>
              <TopBtn onClick={onOpen} label="Open" />
              <TopBtn onClick={onClone} label="Clone" accent />
            </>
          )}

          {/* Git flow: Fetch|Pull → Update from main → Push → Create/Edit PR */}
          {repoPath && (
            <>
              <RepositoryRefreshWarning key={repoPath} />
              <RepositoryErrorIndicator key={`error:${repoPath}`} />
              <FetchPullSplitBtn
                fetchLabel={fetchButtonLabel(busyState)}
                pullLabel={pullButtonLabel(busyState)}
                behindCount={hasBehind && isIdle ? (sync?.behind ?? 0) : 0}
                aheadCount={isIdle && hasUpstream ? (sync?.ahead ?? 0) : 0}
                hasFetched={hasFetched}
                allowUpToDatePull={hasPublishedBranch && !hasIntegrated}
                error={!!syncErr}
                disabled={!isIdle}
                fetchDisabledReason={fetchDisabledReason(busyState)}
                pullDisabledReason={pullDisabledReason(hasFetched, sync?.behind ?? 0, busyState, hasPublishedBranch && !hasIntegrated)}
                onFetch={doFetch}
                onPull={doTopBarPull}
              />

              <FlowArrow />

              <UpdateFromMainBtn
                defaultBranch={defaultBranch}
                currentBranch={currentBranch ?? ''}
                busy={updatingFromMain}
                disabled={mergeBusy || syncOp !== 'idle'}
                onClick={doUpdateFromMain}
              />

              <FlowArrow />

              <PushDropdown disabled={!isIdle || updatingFromMain} onForcePush={() => doPush(true)} contextKey={`${repoPath}:${currentBranch}`}>
              <SyncBtn
                label={pushButtonLabel(busyState, hasPublishedBranch)}
                icon={<ArrowUp />}
                count={canPushNow && hasUpstream ? (sync?.ahead ?? 0) : 0}
                countColor="#2dbd6e"
                active={canPushNow}
                error={false}
                disabled={!canPushNow}
                disabledReason={pushReason}
                onClick={() => doPush()}
              />
              </PushDropdown>

              <FlowArrow />

              <SyncBtn
                label={branchPR ? 'Edit PR' : 'Create PR'}
                icon={<PullRequestIcon />}
                count={0}
                countColor="#a78bfa"
                active={canCreatePRNow}
                error={false}
                disabled={!canCreatePRNow}
                disabledReason={createPRReason}
                onClick={() => {
                  if (!repoPath || !remoteUrl || !currentBranch || !canCreatePRNow) return
                  openPRDialog(repoPath, currentBranch, remoteUrl, branchPR)
                }}
              />
            </>
          )}

          {repoPath && <div style={{ width: 1, height: 18, background: 'var(--lg-border)', flexShrink: 0, marginLeft: 2, marginRight: 2 }} />}

          {/* Clear lock cache */}
          {repoPath && <ClearLockCacheButton repoPath={repoPath} onOpenIndexRecovery={onOpenIndexRecovery} />}

          {/* Notification bell */}
          <NotificationBell />

          {/* Account */}
          {currentAccount ? (
            <AccountMenu
              account={currentAccount}
              onSignOut={() => useAuthStore.getState().logout(currentAccount.userId)}
            />
          ) : (
            <ActionBtn onClick={onAddAccount}>
              Sign in
            </ActionBtn>
          )}

          {/* Window controls */}
          <WindowControls isMaximized={isMaximized} onMaximizeToggle={() => setIsMaximized(m => !m)} />
        </div>
      </header>
    </>
  )
}

// ── Avatar helpers ─────────────────────────────────────────────────────────────

/** Pulsing glow, bounded to a few cycles, and off entirely under the Low performance preset. */
function useGlowAnimation(active: boolean): string {
  const mode = usePerformanceStore(s => s.settings.animations)
  return active && mode !== 'off' ? 'glow-pulse 2.5s ease-in-out 3' : 'none'
}

function avatarColor(login: string): string {
  const palette = ['#4d9dff', '#a27ef0', '#2ec573', '#f5a832', '#e8622f', '#1abc9c', '#e91e63']
  let h = 0
  for (let i = 0; i < login.length; i++) h = (h * 31 + login.charCodeAt(i)) >>> 0
  return palette[h % palette.length]
}

function AccountAvatar({ login, avatarUrl, size = 24 }: { login: string; avatarUrl: string; size?: number }) {
  const [failed, setFailed] = React.useState(false)
  if (failed) {
    return (
      <span style={{
        width: size, height: size, borderRadius: '50%',
        background: 'linear-gradient(135deg, #4a9eff, #a27ef0)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        fontFamily: 'var(--lg-font-mono)', fontSize: Math.round(size * 0.37), fontWeight: 700, color: '#fff',
        flexShrink: 0, boxShadow: '0 0 0 1.5px rgba(74,158,255,0.3)',
      }}>
        {login.slice(0, 2).toUpperCase()}
      </span>
    )
  }
  return (
    <img
      src={avatarUrl}
      alt={login}
      onError={() => setFailed(true)}
      style={{
        width: size, height: size, borderRadius: '50%', objectFit: 'cover',
        flexShrink: 0, boxShadow: '0 0 0 1.5px rgba(74,158,255,0.3)',
      }}
    />
  )
}

function GhAvatar({ login, size = 20 }: { login: string; size?: number }) {
  const [failed, setFailed] = React.useState(false)
  const col = avatarColor(login)
  if (failed) {
    return (
      <div
        title={login}
        style={{
          width: size, height: size, borderRadius: '50%', flexShrink: 0,
          background: `linear-gradient(135deg, ${col}88, ${col}44)`,
          border: `1.5px solid var(--lg-bg-elevated)`,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          fontFamily: 'var(--lg-font-mono)', fontSize: Math.round(size * 0.38), fontWeight: 700, color: col,
        }}
      >
        {login.slice(0, 2).toUpperCase()}
      </div>
    )
  }
  return (
    <img
      src={`https://github.com/${login}.png?size=${size * 2}`}
      alt={login}
      title={login}
      onError={() => setFailed(true)}
      style={{
        width: size, height: size, borderRadius: '50%', objectFit: 'cover',
        flexShrink: 0, border: '1.5px solid var(--lg-bg-elevated)',
      }}
    />
  )
}

// ── Logo + wordmark (clickable when repo open) ────────────────────────────────

function LogoWordmark({ hasRepo, onClick }: { hasRepo: boolean; onClick: () => void }) {
  const [hover, setHover] = React.useState(false)
  return (
    <div
      onClick={onClick}
      onMouseEnter={() => hasRepo && setHover(true)}
      onMouseLeave={() => setHover(false)}
      title={hasRepo ? 'Close repository' : undefined}
      style={{
        display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0,
        cursor: hasRepo ? 'pointer' : 'default',
        borderRadius: 6, padding: '2px 5px', margin: '-2px -5px',
        background: hover ? 'rgba(255,255,255,0.04)' : 'transparent',
        transition: 'background 0.12s',
      }}
    >
      <img
        src={lucidGitIcon}
        alt="Lucid Git"
        width={22}
        height={22}
        style={{ display: 'block', flexShrink: 0, opacity: hover ? 1 : 0.85, transition: 'opacity 0.12s' }}
      />
    </div>
  )
}

// ── Branch group header ────────────────────────────────────────────────────────

function BranchGroupHeader({ label }: { label: string }) {
  return (
    <div style={{ padding: '7px 12px 3px', fontFamily: 'var(--lg-font-ui)', fontSize: 10, fontWeight: 700, color: '#7b8499', letterSpacing: '0.1em', textTransform: 'uppercase' }}>
      {label}
    </div>
  )
}

// ── Branch menu item ───────────────────────────────────────────────────────────

function BranchMenuItem({ name, current, remote, hasLocal, presence = [], onClick }: {
  name: string
  current: boolean
  remote?: boolean
  hasLocal?: boolean
  presence?: PresenceEntry[]
  onClick: () => void
}) {
  const [hover, setHover] = React.useState(false)
  return (
    <button
      onClick={onClick}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      disabled={current}
      style={{
        display: 'flex', alignItems: 'center', gap: 8,
        width: '100%', height: 32, paddingLeft: 12, paddingRight: 10,
        background: current ? 'rgba(74,158,255,0.08)' : hover ? 'rgba(255,255,255,0.05)' : 'transparent',
        border: 'none',
        color: current ? '#4a9eff' : hover ? '#e2e6f4' : '#7b8499',
        cursor: current ? 'default' : 'pointer',
        transition: 'background 0.1s, color 0.1s',
      }}
    >
      <span style={{ flexShrink: 0, display: 'flex', color: current ? '#4a9eff' : remote ? '#4a566a' : hover ? '#7b8499' : '#344057' }}>
        <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
          <circle cx="5" cy="4" r="1.6" stroke="currentColor" strokeWidth="1.3" />
          <circle cx="5" cy="12" r="1.6" stroke="currentColor" strokeWidth="1.3" />
          <circle cx="11" cy="5" r="1.6" stroke="currentColor" strokeWidth="1.3" />
          <path d="M5 5.6V10.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          <path d="M5 5.6C5 7.2 11 7.2 11 5.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        </svg>
      </span>
      <span style={{ fontFamily: 'var(--lg-font-mono)', fontSize: 11.5, flex: 1, textAlign: 'left', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {name}
      </span>

      {/* Teammate avatars on this branch */}
      {presence.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', marginRight: 2 }}>
          {presence.slice(0, 4).map((p, i) => (
            <div key={p.login} style={{ marginLeft: i === 0 ? 0 : -5, zIndex: presence.length - i }}>
              <GhAvatar login={p.login} size={16} />
            </div>
          ))}
          {presence.length > 4 && (
            <span style={{ fontFamily: 'var(--lg-font-mono)', fontSize: 9, color: '#4a566a', marginLeft: 3 }}>
              +{presence.length - 4}
            </span>
          )}
        </div>
      )}

      {/* Remote-only indicator */}
      {remote && !hasLocal && (
        <span style={{ fontFamily: 'var(--lg-font-mono)', fontSize: 9, color: '#7b8499', flexShrink: 0 }}>
          remote
        </span>
      )}

      {current && (
        <svg width="11" height="11" viewBox="0 0 12 12" fill="none" style={{ flexShrink: 0 }}>
          <path d="M2 6l3 3 5-5" stroke="#4a9eff" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
    </button>
  )
}

// ── Branch confirmation dialog ─────────────────────────────────────────────────

function BranchConfirmDialog({ from, to, hasChanges, onConfirm, onCancel }: {
  from: string; to: string; hasChanges: boolean
  onConfirm: (opts: { dontAskAgain: boolean; stash: boolean }) => void
  onCancel: () => void
}) {
  const [dontAsk, setDontAsk] = React.useState(false)
  const [stash, setStash]     = React.useState(false)
  const modal = useDialogOverlayDismiss(onCancel, true, 'Switch branch')
  return (
    <div {...modal} style={{
      position: 'fixed', inset: 0, zIndex: 500,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(2px)',
    }}>
      <div style={{
        background: 'var(--lg-bg-elevated)',
        border: '1px solid var(--lg-border)',
        borderRadius: 10,
        boxShadow: '0 20px 60px rgba(0,0,0,0.7), 0 4px 16px rgba(0,0,0,0.4)',
        width: 380, padding: '20px 20px 16px',
        animation: 'slide-down 0.16s ease both',
      }}>
        <div style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 14, fontWeight: 600, color: 'var(--lg-text-primary)', marginBottom: 10 }}>
          Switch Branch
        </div>
        <div style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 12.5, color: 'var(--lg-text-secondary)', lineHeight: 1.5, marginBottom: 16 }}>
          Switch from{' '}
          <code style={{ fontFamily: 'var(--lg-font-mono)', fontSize: 11.5, background: 'rgba(255,255,255,0.06)', borderRadius: 4, padding: '1px 5px', color: '#f5a832' }}>{from}</code>
          {' '}to{' '}
          <code style={{ fontFamily: 'var(--lg-font-mono)', fontSize: 11.5, background: 'rgba(255,255,255,0.06)', borderRadius: 4, padding: '1px 5px', color: '#4a9eff' }}>{to}</code>
          ?
        </div>

        {/* Stash choice — only when uncommitted changes exist */}
        {hasChanges && (
          <div style={{ marginBottom: 16, borderRadius: 7, border: '1px solid var(--lg-border)', overflow: 'hidden' }}>
            {[
              { value: false, label: 'Bring changes over', desc: 'Carry uncommitted changes to the new branch' },
              { value: true,  label: 'Stash changes',      desc: 'Save changes to the stash, switch cleanly' },
            ].map(opt => (
              <label
                key={String(opt.value)}
                style={{
                  display: 'flex', alignItems: 'flex-start', gap: 10, padding: '10px 12px',
                  cursor: 'pointer', borderBottom: opt.value ? 'none' : '1px solid var(--lg-border)',
                  background: stash === opt.value ? 'rgba(74,158,255,0.06)' : 'transparent',
                  transition: 'background 0.1s',
                }}
              >
                <input
                  type="radio"
                  checked={stash === opt.value}
                  onChange={() => setStash(opt.value)}
                  style={{ accentColor: 'var(--lg-accent)', marginTop: 2, cursor: 'pointer' }}
                />
                <div>
                  <div style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 12.5, color: 'var(--lg-text-primary)', fontWeight: 500 }}>{opt.label}</div>
                  <div style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 11, color: 'var(--lg-text-secondary)', marginTop: 2 }}>{opt.desc}</div>
                </div>
              </label>
            ))}
          </div>
        )}

        <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 18, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={dontAsk}
            onChange={e => setDontAsk(e.target.checked)}
            style={{ accentColor: 'var(--lg-accent)', width: 13, height: 13, cursor: 'pointer' }}
          />
          <span style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 11.5, color: 'var(--lg-text-secondary)' }}>
            Don't ask again
          </span>
        </label>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button
            onClick={onCancel}
            style={{
              height: 30, paddingLeft: 14, paddingRight: 14, borderRadius: 5,
              background: 'transparent', border: '1px solid var(--lg-border)',
              color: 'var(--lg-text-secondary)', fontFamily: 'var(--lg-font-ui)', fontSize: 12.5,
              cursor: 'pointer',
            }}
            onMouseEnter={e => e.currentTarget.style.background = 'rgba(255,255,255,0.04)'}
            onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
          >
            Cancel
          </button>
          <button
            onClick={() => onConfirm({ dontAskAgain: dontAsk, stash })}
            style={{
              height: 30, paddingLeft: 14, paddingRight: 14, borderRadius: 5,
              background: 'rgba(74,158,255,0.15)', border: '1px solid rgba(74,158,255,0.4)',
              color: '#4a9eff', fontFamily: 'var(--lg-font-ui)', fontSize: 12.5, fontWeight: 600,
              cursor: 'pointer',
            }}
            onMouseEnter={e => e.currentTarget.style.background = 'rgba(74,158,255,0.25)'}
            onMouseLeave={e => e.currentTarget.style.background = 'rgba(74,158,255,0.15)'}
          >
            Switch Branch
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Repo switcher button ───────────────────────────────────────────────────────

function RepoSwitcherBtn({
  repoName, repoPath, open, onToggle,
}: {
  repoName: string; repoPath: string; open: boolean; onToggle: () => void
}) {
  const [hover, setHover] = React.useState(false)
  const active = open || hover
  return (
    <button
      onClick={onToggle}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      title={`${repoPath}\nClick to switch repository`}
      style={{
        display: 'flex', alignItems: 'center', gap: 5,
        height: 26, paddingLeft: 8, paddingRight: active ? 7 : 8,
        borderRadius: 6,
        background: active ? 'rgba(255,255,255,0.06)' : 'transparent',
        border: `1px solid ${active ? '#283047' : 'transparent'}`,
        cursor: 'pointer',
        transition: 'background 0.12s, border-color 0.12s',
      }}
    >
      <span style={{
        fontFamily: 'var(--lg-font-ui)', fontSize: 13.5, fontWeight: 600,
        color: active ? '#e2e6f4' : '#c8cdd8', letterSpacing: '-0.01em',
        transition: 'color 0.12s',
      }}>
        {repoName}
      </span>
      {/* Chevron — always visible but dim when not hovered */}
      <svg
        width="10" height="10" viewBox="0 0 10 10" fill="none"
        style={{
          color: active ? '#7b8499' : '#344057',
          transform: open ? 'rotate(180deg)' : 'rotate(0deg)',
          transition: 'transform 0.15s ease, color 0.12s',
          flexShrink: 0,
        }}
      >
        <path d="M2 3.5L5 6.5L8 3.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  )
}

function RepoMenuItem({
  icon, label, shortcut, onClick,
}: {
  icon: React.ReactNode; label: string; shortcut?: string; onClick: () => void
}) {
  const [hover, setHover] = React.useState(false)
  return (
    <button
      onClick={onClick}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: 'flex', alignItems: 'center', gap: 9,
        width: '100%', height: 34,
        paddingLeft: 12, paddingRight: 12,
        background: hover ? 'rgba(255,255,255,0.05)' : 'transparent',
        border: 'none',
        color: hover ? '#e2e6f4' : '#7b8499',
        cursor: 'pointer',
        transition: 'background 0.1s, color 0.1s',
      }}
    >
      <span style={{ flexShrink: 0, display: 'flex', color: hover ? '#e8622f' : '#4a566a', transition: 'color 0.1s' }}>
        {icon}
      </span>
      <span style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 12.5, flex: 1, textAlign: 'left', letterSpacing: '-0.01em' }}>
        {label}
      </span>
      {shortcut && (
        <span className="lg-toolbar-badge lg-count-badge" style={{
          fontFamily: 'var(--lg-font-mono)', fontSize: 10, color: '#7b8499',
          background: 'rgba(255,255,255,0.04)', border: '1px solid #1d2535',
          borderRadius: 4, padding: '1px 5px',
        }}>
          {shortcut}
        </span>
      )}
    </button>
  )
}

function RepoMenuItemWithRemove({
  name, onClick, onRemove,
}: {
  name: string; path: string; onClick: () => void; onRemove: () => void
}) {
  const [hover, setHover] = React.useState(false)
  const [removeHover, setRemoveHover] = React.useState(false)
  return (
    <div
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{ display: 'flex', alignItems: 'center', background: hover ? 'rgba(255,255,255,0.05)' : 'transparent', transition: 'background 0.1s' }}
    >
      <button
        onClick={onClick}
        style={{
          flex: 1, display: 'flex', alignItems: 'center', gap: 9,
          height: 34, paddingLeft: 12, paddingRight: 6,
          background: 'transparent', border: 'none', cursor: 'pointer',
        }}
      >
        <span style={{ flexShrink: 0, display: 'flex', color: hover ? '#e8622f' : '#4a566a', transition: 'color 0.1s' }}>
          <FolderOpenIcon />
        </span>
        <span style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 12.5, flex: 1, textAlign: 'left', letterSpacing: '-0.01em', color: hover ? '#e2e6f4' : '#7b8499', transition: 'color 0.1s', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {name}
        </span>
      </button>
      <button
        onClick={e => { e.stopPropagation(); onRemove() }}
        onMouseEnter={() => setRemoveHover(true)}
        onMouseLeave={() => setRemoveHover(false)}
        title="Remove from recent"
        style={{
          width: 28, height: 34, flexShrink: 0,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: 'transparent', border: 'none', cursor: 'pointer',
          color: removeHover ? '#e84040' : '#344057',
          transition: 'color 0.1s',
          opacity: hover || removeHover ? 1 : 0,
        }}
      >
        <svg width="8" height="8" viewBox="0 0 10 10" fill="none">
          <path d="M2 2l6 6M8 2l-6 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  )
}

// ── Update-from-main button ────────────────────────────────────────────────────

function UpdateFromMainBtn({
  defaultBranch, currentBranch, busy, disabled, onClick,
}: {
  defaultBranch: string; currentBranch: string; busy: boolean; disabled: boolean; onClick: () => void
}) {
  const [hover, setHover] = React.useState(false)
  const onDefault = currentBranch === defaultBranch
  const isDisabled = onDefault || busy || disabled
  const active = !isDisabled

  return (
    <div style={{ position: 'relative' }}>
      <button
        className="lg-toolbar-control"
        onClick={onClick}
        disabled={isDisabled}
        onMouseEnter={() => !isDisabled && setHover(true)}
        onMouseLeave={() => setHover(false)}
        title={onDefault ? `Already on ${defaultBranch}` : `Fetch and merge ${defaultBranch} into this branch`}
        style={{
          display: 'flex', alignItems: 'center', gap: 6,
          height: 28, paddingLeft: 10, paddingRight: 10,
          borderRadius: 5,
          border: `1px solid ${onDefault
            ? 'var(--lg-border)'
            : active
              ? hover ? 'var(--lg-accent)' : 'rgba(var(--lg-accent-rgb), 0.5)'
              : 'var(--lg-border)'}`,
          background: onDefault
            ? 'transparent'
            : active
              ? hover ? 'rgba(var(--lg-accent-rgb), 0.18)' : 'rgba(var(--lg-accent-rgb), 0.08)'
              : 'rgba(255,255,255,0.03)',
          color: onDefault ? 'var(--lg-text-secondary)' : busy ? 'var(--lg-text-secondary)' : active ? 'var(--lg-accent)' : 'var(--lg-text-secondary)',
          fontFamily: 'var(--lg-font-ui)', fontSize: 12.5, fontWeight: 500,
          cursor: isDisabled ? 'not-allowed' : 'pointer',
          opacity: busy ? 0.6 : 1,
          boxShadow: active ? '0 0 12px rgba(var(--lg-accent-rgb), 0.18)' : 'none',
          transition: 'border-color 0.12s, background 0.12s, color 0.12s',
          whiteSpace: 'nowrap',
        }}
      >
        <MergeDownIcon color={onDefault ? '#283047' : busy ? '#7b8499' : active ? 'var(--lg-accent)' : '#4a566a'} />
        <span>
          {busy
            ? `Updating…`
            : onDefault
              ? `On ${defaultBranch}`
              : `Update from ${defaultBranch}`}
        </span>
      </button>
    </div>
  )
}

function MergeDownIcon({ color = 'currentColor' }: { color?: string }) {
  return (
    <svg width="12" height="12" viewBox="0 0 14 14" fill="none">
      <circle cx="4" cy="3"  r="1.5" stroke={color} strokeWidth="1.3" />
      <circle cx="4" cy="11" r="1.5" stroke={color} strokeWidth="1.3" />
      <circle cx="10" cy="3" r="1.5" stroke={color} strokeWidth="1.3" />
      <path d="M4 4.5v5" stroke={color} strokeWidth="1.3" strokeLinecap="round" />
      <path d="M10 4.5v2a3 3 0 0 1-3 3H4" stroke={color} strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M4 8.5L2.5 10l1.5 1.5" stroke={color} strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// ── Small inline components ─────────────────────────────────────────────────────

// ── Sync button (Fetch & Pull / Push) ─────────────────────────────────────────

function PushDropdown({ children, disabled, onForcePush, contextKey }: {
  children: React.ReactNode; disabled: boolean; onForcePush: () => void; contextKey: string
}) {
  const [open, setOpen] = useState(false)
  const menuRef = React.useRef<HTMLDivElement>(null)
  const triggerRef = React.useRef<HTMLButtonElement>(null)
  const itemRef = React.useRef<HTMLButtonElement>(null)
  useEffect(() => { setOpen(false) }, [contextKey, disabled])
  useEffect(() => {
    if (!open) return
    itemRef.current?.focus()
    const dismiss = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', dismiss)
    return () => document.removeEventListener('mousedown', dismiss)
  }, [open])
  return (
    <div ref={menuRef} style={{ position: 'relative', display: 'flex', gap: 2 }}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false) }}
      onKeyDown={event => {
        if (event.key === 'Escape') { setOpen(false); triggerRef.current?.focus() }
        if (event.key === 'ArrowDown' && !disabled) { event.preventDefault(); setOpen(true); itemRef.current?.focus() }
      }}>
      {children}
      <button ref={triggerRef} className="lg-toolbar-control lg-icon-control" aria-label="Push options"
        aria-haspopup="menu" aria-expanded={open} disabled={disabled}
        onClick={() => setOpen(value => !value)}
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 0, height: 28, width: 23, borderRadius: 5, border: '1px solid var(--lg-border)', background: 'transparent', color: 'var(--lg-text-primary)', cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.5 : 1 }}>
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true"><path d="m2 3.5 3 3 3-3" stroke="currentColor" strokeWidth="1.4" /></svg>
      </button>
      {open && !disabled && (
        <div role="menu" aria-label="Push options" style={{ position: 'absolute', top: 33, right: 0, zIndex: 100, minWidth: 150, padding: 4, borderRadius: 6, border: '1px solid var(--lg-border)', background: 'var(--lg-bg-secondary)', boxShadow: '0 8px 24px #0006' }}>
          <button ref={itemRef} role="menuitem" className="lg-toolbar-control"
            onClick={() => { setOpen(false); triggerRef.current?.focus(); onForcePush() }}
            style={{ width: '100%', padding: '8px 10px', textAlign: 'left', border: 0, borderRadius: 4, background: 'transparent', color: '#e84040', fontSize: 12.5, cursor: 'pointer' }}>
            Force push…
          </button>
        </div>
      )}
    </div>
  )
}

function SyncBtn({
  label, icon, count, countColor, active, error, disabled, disabledReason, onClick,
}: {
  label: string; icon: React.ReactNode; count: number; countColor: string
  active: boolean; error: boolean; disabled: boolean; disabledReason?: string | null; onClick: () => void
}) {
  const [hover, setHover] = React.useState(false)
  const borderColor = error ? '#e84040' : active ? countColor : 'var(--lg-border)'
  const bgColor     = error ? 'rgba(232,64,64,0.1)' : active ? `${countColor}18` : 'transparent'
  const textColor   = error ? '#e84040' : active ? countColor : '#7b8499'
  const button = (
    <button
      className="lg-toolbar-control"
      onClick={disabled ? undefined : onClick}
      onMouseEnter={() => !disabled && setHover(true)}
      onMouseLeave={() => setHover(false)}
      disabled={disabled}
      data-disabled-reason={disabled ? disabledReason ?? undefined : undefined}
      style={{
        display: 'flex', alignItems: 'center', gap: 6,
        height: 28, paddingLeft: 10, paddingRight: 10,
        borderRadius: 5, border: `1px solid ${hover && !disabled ? borderColor + 'cc' : borderColor}`,
        background: hover && !disabled ? `${bgColor}` : bgColor,
        color: textColor,
        fontFamily: 'var(--lg-font-ui)', fontSize: 12.5, fontWeight: 500,
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled && !active ? 0.5 : 1,
        boxShadow: active && !disabled ? `0 0 12px ${countColor}25` : 'none',
        animation: useGlowAnimation(active && !disabled),
        transition: 'border-color 0.12s, background 0.12s',
      }}
    >
      {icon}
      <span>{label}</span>
      {count > 0 && (
        <span style={{
          background: `${countColor}28`, color: countColor,
          fontFamily: 'var(--lg-font-mono)', fontSize: 10.5, fontWeight: 700,
          borderRadius: 9, paddingLeft: 5, paddingRight: 5, lineHeight: '17px',
          border: `1px solid ${countColor}40`,
        }}>{count}</span>
      )}
    </button>
  )

  return button
}

// ── Account menu (avatar + dropdown: git config + sign out) ───────────────────

function AccountMenu({ account, onSignOut }: { account: { userId: string; login: string; avatarUrl: string }; onSignOut: () => void }) {
  const [open, setOpen] = React.useState(false)
  const [gitName, setGitName]   = React.useState('')
  const [gitEmail, setGitEmail] = React.useState('')
  const [saving, setSaving]     = React.useState(false)
  const [saved, setSaved]       = React.useState(false)
  const menuRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    if (!open) return
    ipc.getGlobalGitIdentity().then(id => {
      setGitName(id.name)
      setGitEmail(id.email)
      setSaved(false)
    }).catch(() => {})
  }, [open])

  React.useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  const handleSave = async () => {
    if (!gitName.trim() || !gitEmail.trim()) return
    setSaving(true)
    try {
      await ipc.setGlobalGitIdentity(gitName.trim(), gitEmail.trim())
      setSaved(true)
    } catch { } finally { setSaving(false) }
  }

  const handleOpenConfig = async () => {
    try {
      await ipc.openGlobalGitConfig()
    } catch { }
  }

  return (
    <div ref={menuRef} style={{ position: 'relative' }}>
      <button
        onClick={() => setOpen(o => !o)}
        style={{
          display: 'flex', alignItems: 'center', gap: 7,
          height: 32, paddingLeft: 6, paddingRight: 10,
          borderRadius: 6, border: `1px solid ${open ? '#283047' : 'transparent'}`,
          background: open ? 'rgba(255,255,255,0.05)' : 'transparent', cursor: 'pointer',
        }}
        onMouseEnter={e => { if (!open) { e.currentTarget.style.background = 'rgba(255,255,255,0.05)'; e.currentTarget.style.borderColor = '#1d2535' } }}
        onMouseLeave={e => { if (!open) { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.borderColor = 'transparent' } }}
      >
        <AccountAvatar login={account.login} avatarUrl={account.avatarUrl} size={24} />
        <span style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 12.5, color: '#7b8499', fontWeight: 500, letterSpacing: '-0.01em' }}>
          {account.login}
        </span>
        <svg width="9" height="9" viewBox="0 0 10 10" fill="none" style={{ color: '#344057', transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s' }}>
          <path d="M2 3.5L5 6.5L8 3.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      {open && (
        <div style={{
          position: 'absolute', top: 'calc(100% + 6px)', right: 0, zIndex: 200,
          background: 'var(--lg-bg-elevated)', border: '1px solid var(--lg-border)',
          borderRadius: 9, boxShadow: '0 12px 36px rgba(0,0,0,0.6), 0 2px 8px rgba(0,0,0,0.4)',
          width: 240, overflow: 'hidden',
          animation: 'slide-down 0.14s ease both',
        }}>
          {/* Git config section */}
          <div style={{ padding: '10px 12px 12px', borderBottom: '1px solid var(--lg-border)' }}>
            <div style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 10, fontWeight: 700, color: '#7b8499', letterSpacing: '0.1em', textTransform: 'uppercase', marginBottom: 8 }}>
              Global Git Config
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <input
                value={gitName}
                onChange={e => { setGitName(e.target.value); setSaved(false) }}
                placeholder="user.name"
                style={{
                  height: 28, paddingLeft: 9, paddingRight: 9, borderRadius: 5,
                  background: 'rgba(255,255,255,0.04)', border: '1px solid #1d2535',
                  color: '#c8d0e8', fontFamily: 'var(--lg-font-ui)', fontSize: 12,
                  outline: 'none', width: '100%', boxSizing: 'border-box',
                }}
                onFocus={e => e.target.style.borderColor = '#4a9eff55'}
                onBlur={e => e.target.style.borderColor = '#1d2535'}
              />
              <input
                value={gitEmail}
                onChange={e => { setGitEmail(e.target.value); setSaved(false) }}
                placeholder="user.email"
                style={{
                  height: 28, paddingLeft: 9, paddingRight: 9, borderRadius: 5,
                  background: 'rgba(255,255,255,0.04)', border: '1px solid #1d2535',
                  color: '#c8d0e8', fontFamily: 'var(--lg-font-ui)', fontSize: 12,
                  outline: 'none', width: '100%', boxSizing: 'border-box',
                }}
                onFocus={e => e.target.style.borderColor = '#4a9eff55'}
                onBlur={e => e.target.style.borderColor = '#1d2535'}
              />
              <button
                onClick={handleSave}
                disabled={saving || !gitName.trim() || !gitEmail.trim()}
                style={{
                  height: 27, borderRadius: 5, cursor: 'pointer',
                  background: saved ? 'rgba(45,189,110,0.12)' : 'rgba(74,158,255,0.1)',
                  border: `1px solid ${saved ? 'rgba(45,189,110,0.35)' : 'rgba(74,158,255,0.3)'}`,
                  color: saved ? '#2dbd6e' : '#4a9eff',
                  fontFamily: 'var(--lg-font-ui)', fontSize: 12, fontWeight: 600,
                  opacity: saving || !gitName.trim() || !gitEmail.trim() ? 0.5 : 1,
                }}
              >
                {saving ? 'Saving…' : saved ? '✓ Saved' : 'Save'}
              </button>
              <button
                onClick={handleOpenConfig}
                title="Open ~/.gitconfig in your default text or code editor"
                style={{
                  height: 27, borderRadius: 5, cursor: 'pointer',
                  background: 'rgba(255,255,255,0.04)', border: '1px solid #1d2535',
                  color: '#7b8499', fontFamily: 'var(--lg-font-ui)', fontSize: 12, fontWeight: 500,
                  display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
                }}
                onMouseEnter={e => { e.currentTarget.style.background = 'rgba(255,255,255,0.07)'; e.currentTarget.style.borderColor = '#283047'; e.currentTarget.style.color = '#c8d0e8' }}
                onMouseLeave={e => { e.currentTarget.style.background = 'rgba(255,255,255,0.04)'; e.currentTarget.style.borderColor = '#1d2535'; e.currentTarget.style.color = '#7b8499' }}
              >
                <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
                  <path d="M9 2H3a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                  <path d="M10.5 1.5h4v4M14.5 1.5L7 9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                Open in editor
              </button>
            </div>
          </div>

          {/* Sign out */}
          <button
            onClick={() => { setOpen(false); onSignOut() }}
            style={{
              display: 'flex', alignItems: 'center', gap: 8,
              width: '100%', height: 38, paddingLeft: 12, paddingRight: 12,
              background: 'transparent', border: 'none', cursor: 'pointer',
              color: '#5a6880', fontFamily: 'var(--lg-font-ui)', fontSize: 12.5,
              textAlign: 'left',
            }}
            onMouseEnter={e => { e.currentTarget.style.background = 'rgba(232,69,69,0.08)'; e.currentTarget.style.color = '#e84545' }}
            onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = '#5a6880' }}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
              <path d="M6 2H3a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
              <path d="M11 5l3 3-3 3M14 8H7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            Sign Out
          </button>
        </div>
      )}
    </div>
  )
}

function TopBtn({ onClick, label, accent }: { onClick: () => void; label: string; accent?: boolean }) {
  if (accent) {
    return (
      <button className="lg-toolbar-control" onClick={onClick} style={{
        height: 28, paddingLeft: 13, paddingRight: 13, borderRadius: 5,
        background: 'var(--lg-accent)', border: '1px solid var(--lg-accent)',
        color: '#fff', fontFamily: 'var(--lg-font-ui)', fontSize: 12.5,
        fontWeight: 600, cursor: 'pointer',
        boxShadow: '0 0 12px rgba(var(--lg-accent-rgb), 0.3)',
      }}
      onMouseEnter={e => { e.currentTarget.style.background = 'var(--lg-accent-hover)'; e.currentTarget.style.boxShadow = '0 0 18px rgba(var(--lg-accent-rgb), 0.45)' }}
      onMouseLeave={e => { e.currentTarget.style.background = 'var(--lg-accent)'; e.currentTarget.style.boxShadow = '0 0 12px rgba(var(--lg-accent-rgb), 0.3)' }}
      >{label}</button>
    )
  }
  return <ActionBtn onClick={onClick}>{label}</ActionBtn>
}

function BranchIconSm() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0 }}>
      <circle cx="5" cy="4"  r="1.75" stroke="#4a9eff" strokeWidth="1.5" />
      <circle cx="5" cy="12" r="1.75" stroke="#4a9eff" strokeWidth="1.5" />
      <circle cx="11" cy="4" r="1.75" stroke="#4a9eff" strokeWidth="1.5" />
      <path d="M5 5.75V10.25" stroke="#4a9eff" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M5 5.75C5 7.5 11 7.5 11 5.75" stroke="#4a9eff" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

function FetchIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 13 13" fill="none">
      <path d="M6.5 1v7M4 5.5l2.5 2.5L9 5.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M2 10.5h9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

function ArrowUp() {
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" fill="none">
      <path d="M6 9.5V2.5M3 5L6 2L9 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function PullRequestIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
      <circle cx="4" cy="3.5" r="1.7" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="12" cy="12.5" r="1.7" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="4" cy="12.5" r="1.7" stroke="currentColor" strokeWidth="1.4" />
      <path d="M4 5.2v4.9M5.7 4.1h2.6c1.8 0 3.2 1.4 3.2 3.2v2.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

function ArrowDown() {
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" fill="none">
      <path d="M6 2.5V9.5M3 7L6 10L9 7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function FlowArrow() {
  return (
    <span
      aria-hidden
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        color: 'var(--lg-text-secondary)',
        opacity: 0.6,
        flexShrink: 0,
        pointerEvents: 'none',
        margin: '0 -2px',
      }}
    >
      <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
        <path d="M3.5 2.5L8 6L3.5 9.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  )
}

function FolderOpenIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
      <path d="M1.5 4.5h4.2l1.1 1.5h7.7v7.5h-13V4.5z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M1.5 7h13" stroke="currentColor" strokeWidth="0.8" strokeOpacity="0.4" />
    </svg>
  )
}

function CloneIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
      <rect x="1.5" y="3" width="9" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
      <rect x="5.5" y="1.5" width="9" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.3" strokeDasharray="2.5 1.5" />
      <path d="M5.5 6.5h4M5.5 9h3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  )
}

// ── Split Fetch | Pull button ─────────────────────────────────────────────────

function FetchPullSplitBtn({
  fetchLabel, pullLabel, behindCount, aheadCount, hasFetched, allowUpToDatePull = false, error, disabled, fetchDisabledReason, pullDisabledReason, onFetch, onPull,
}: {
  fetchLabel: string; pullLabel: string; behindCount: number; aheadCount: number
  hasFetched: boolean; error: boolean; disabled: boolean
  fetchDisabledReason?: string | null; pullDisabledReason?: string | null
  onFetch: () => void; onPull: () => void
  allowUpToDatePull?: boolean
}) {
  const [hoverFetch, setHoverFetch] = React.useState(false)
  const [hoverPull,  setHoverPull]  = React.useState(false)
  const pullDisabled = disabled || !hasFetched || (behindCount === 0 && !allowUpToDatePull)
  const hasBehind   = behindCount > 0
  const fetchActive = !disabled
  const borderColor = error
    ? '#e84040'
    : hasBehind
      ? '#f5a832'
      : fetchActive
        ? 'rgba(var(--lg-accent-rgb), 0.5)'
        : 'var(--lg-border)'
  const fetchButton = (
    <button
      className="lg-toolbar-control"
      onClick={disabled ? undefined : onFetch}
      disabled={disabled}
      data-disabled-reason={disabled ? fetchDisabledReason ?? undefined : undefined}
      onMouseEnter={() => !disabled && setHoverFetch(true)}
      onMouseLeave={() => setHoverFetch(false)}
      style={{
        display: 'flex', alignItems: 'center', gap: 5,
        paddingLeft: 10, paddingRight: 10,
        background: disabled
          ? 'transparent'
          : hoverFetch
            ? 'rgba(var(--lg-accent-rgb), 0.18)'
            : 'rgba(var(--lg-accent-rgb), 0.08)',
        border: 'none',
        color: disabled ? 'var(--lg-text-secondary)' : 'var(--lg-accent)',
        fontFamily: 'var(--lg-font-ui)', fontSize: 12.5, fontWeight: 500,
        cursor: disabled ? 'not-allowed' : 'pointer',
        transition: 'background 0.12s, color 0.12s', whiteSpace: 'nowrap',
      }}
    >
      <FetchIcon />
      {fetchLabel}
    </button>
  )
  const pullButton = (
    <button
      className="lg-toolbar-control"
      onClick={pullDisabled ? undefined : onPull}
      disabled={pullDisabled}
      data-disabled-reason={pullDisabled ? pullDisabledReason ?? undefined : undefined}
      onMouseEnter={() => !pullDisabled && setHoverPull(true)}
      onMouseLeave={() => setHoverPull(false)}
      style={{
        display: 'flex', alignItems: 'center', gap: 5,
        paddingLeft: 10, paddingRight: hasBehind ? 7 : 10,
        background: hoverPull && !pullDisabled ? (hasBehind ? 'rgba(245,168,50,0.08)' : 'rgba(var(--lg-accent-rgb), 0.08)') : 'transparent',
        border: 'none',
        color: pullDisabled ? '#283047' : hasBehind ? '#f5a832' : hoverPull ? 'var(--lg-accent)' : 'var(--lg-text-secondary)',
        fontFamily: 'var(--lg-font-ui)', fontSize: 12.5, fontWeight: 500,
        cursor: pullDisabled ? 'not-allowed' : 'pointer',
        opacity: pullDisabled && !hasBehind ? 0.5 : 1,
        transition: 'background 0.12s, color 0.12s', whiteSpace: 'nowrap',
      }}
    >
      <ArrowDown />
      {pullLabel}
      {hasBehind && (
        <span className="lg-toolbar-badge lg-count-badge" style={{
          background: 'rgba(245,168,50,0.2)', color: '#f5a832',
          fontFamily: 'var(--lg-font-mono)', fontSize: 10, fontWeight: 700,
          borderRadius: 8, paddingLeft: 5, paddingRight: 5, lineHeight: '15px',
          border: '1px solid rgba(245,168,50,0.4)',
        }}>{behindCount}</span>
      )}
    </button>
  )

  const showSyncBadge = hasFetched && (behindCount > 0 || aheadCount > 0)

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <div
        title={showSyncBadge ? `${behindCount} behind, ${aheadCount} ahead` : undefined}
        style={{
          display: 'flex', alignItems: 'center', gap: 5,
          fontFamily: 'var(--lg-font-mono)', fontSize: 8.5, lineHeight: 1,
          color: 'var(--lg-text-secondary)',
          opacity: hasFetched ? 0.85 : 0.55,
          whiteSpace: 'nowrap', userSelect: 'none',
        }}
      >
        {showSyncBadge && (
          <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center', fontWeight: 600 }}>
            {behindCount > 0 && <span style={{ color: '#f5a832' }}>↓{behindCount}</span>}
            {aheadCount > 0  && <span style={{ color: '#2dbd6e' }}>↑{aheadCount}</span>}
          </span>
        )}
      </div>

      <div style={{
        display: 'flex', alignItems: 'stretch',
        border: `1px solid ${borderColor}`,
        borderRadius: 5, overflow: 'hidden', height: 28,
        boxShadow: hasBehind ? '0 0 10px rgba(245,168,50,0.15)' : 'none',
        animation: useGlowAnimation(hasBehind),
      }}>
        {fetchButton}

        <div style={{ width: 1, background: borderColor, flexShrink: 0 }} />

        {pullButton}
      </div>
    </div>
  )
}

// ── Window controls (frameless) ───────────────────────────────────────────────

function WindowControls({ isMaximized, onMaximizeToggle }: { isMaximized: boolean; onMaximizeToggle: () => void }) {
  return (
    <div style={{ display: 'flex', alignItems: 'stretch', height: 46, marginLeft: 4 }}>
      <WinCtrlBtn onClick={() => ipc.windowMinimize()} title="Minimize">
        <MinimizeWinIcon />
      </WinCtrlBtn>
      <WinCtrlBtn
        onClick={() => { onMaximizeToggle(); ipc.windowMaximizeToggle() }}
        title={isMaximized ? 'Restore' : 'Maximize'}
      >
        {isMaximized ? <RestoreWinIcon /> : <MaximizeWinIcon />}
      </WinCtrlBtn>
      <WinCtrlBtn onClick={() => ipc.windowClose()} title="Close" isClose>
        <CloseWinIcon />
      </WinCtrlBtn>
    </div>
  )
}

function WinCtrlBtn({ onClick, title, isClose, children }: {
  onClick: () => void; title: string; isClose?: boolean; children: React.ReactNode
}) {
  const [hover, setHover] = React.useState(false)
  return (
    <button
      onClick={onClick}
      title={title}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        width: 42, height: '100%',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: hover ? (isClose ? 'rgba(196,43,28,0.85)' : 'rgba(255,255,255,0.07)') : 'transparent',
        border: 'none', cursor: 'pointer',
        color: hover ? '#fff' : '#344057',
        transition: 'background 0.1s, color 0.1s', flexShrink: 0,
      }}
    >
      {children}
    </button>
  )
}

function MinimizeWinIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
      <path d="M2 5h6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  )
}

function MaximizeWinIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
      <rect x="1.5" y="1.5" width="7" height="7" rx="0.5" stroke="currentColor" strokeWidth="1.1" />
    </svg>
  )
}

function RestoreWinIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
      <rect x="3" y="1.5" width="5.5" height="5.5" rx="0.5" stroke="currentColor" strokeWidth="1.1" />
      <path d="M1.5 3.5V8.5h5" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function CloseWinIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
      <path d="M2 2l6 6M8 2L2 8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  )
}
