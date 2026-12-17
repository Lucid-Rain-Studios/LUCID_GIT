import { sameGitHubLogin } from '../../../electron/util/github-login'
import { LocalMergeProgress } from '@/components/merge/LocalMergeProgress'
import { PRReviewHost } from '@/components/pr/PRReviewTask'
import { isModalOpen } from '@/lib/useDialogOverlayDismiss'
import { useAutoFetch } from '@/lib/useAutoFetch'
import React, { useState, useEffect, useCallback, useRef } from 'react'
import lucidGitIcon from '@/lib/icons/lucid_git.svg'
import { ipc, OperationStep, AppNotification } from '@/ipc'
import { useRepoStore } from '@/stores/repoStore'
import { useOperationStore } from '@/stores/operationStore'
import { useAuthStore } from '@/stores/authStore'
import { useLockStore } from '@/stores/lockStore'
import { useNotificationStore } from '@/stores/notificationStore'
import { usePRUnlockStore } from '@/stores/prUnlockStore'
import { getTopBarSyncHandlers, getTopBarSyncSnapshot } from '@/lib/topBarSyncBridge'
import { useStatusToastStore } from '@/stores/statusToastStore'
import { StatusToastStack } from '@/components/notifications/StatusToastStack'
import { Sidebar } from './Sidebar'
import { TopBar } from './TopBar'
import { StatusBar } from './StatusBar'
import { CloneDialog } from '@/components/repo/CloneDialog'
import { DeviceFlowLogin } from '@/components/auth/DeviceFlowLogin'
import { BranchPanel } from '@/components/branches/BranchPanel'
import { useConflictStore } from '@/stores/conflictStore'
import { CherryPickConflictDialog } from '@/components/merge/CherryPickConflictDialog'
import { PushBlockedByLocksDialog } from '@/components/locks/PushBlockedByLocksDialog'
import { LfsPanel } from '@/components/lfs/LfsPanel'
import { CleanupPanel } from '@/components/cleanup/CleanupPanel'
import { SettingsPage } from '@/components/settings/SettingsPage'
import { TimelinePanel } from '@/components/timeline/TimelinePanel'
import { UnrealPanel } from '@/components/unreal/UnrealPanel'
import { HooksManager } from '@/components/hooks/HooksManager'
import { ToolsPanel } from '@/components/tools/ToolsPanel'
import { PresencePanel } from '@/components/presence/PresencePanel'
import { ActivityPanel } from '@/components/activity/ActivityPanel'
import { OverviewPanel } from '@/components/overview/OverviewPanel'
import { DashboardPanel } from '@/components/dashboard/DashboardPanel'
import { ChangelogPanel } from '@/components/changelog/ChangelogPanel'
import { PRDialog } from '@/components/pr/PRDialog'
import { PRUnlockDialog } from '@/components/pr/PRUnlockDialog'
import { RepoMapPanel } from '@/components/map/RepoMapPanel'
import { ContentBrowserPanel } from '@/components/map/ContentBrowserPanel'
import { ErrorPanel } from '@/components/errors/ErrorPanel'
import { CommandPalette } from '@/components/command-palette/CommandPalette'
import { GlobalDialogs } from '@/components/ui/GlobalDialogs'
import { LockHeatmap } from '@/components/heatmap/LockHeatmap'
import { ForecastPanel } from '@/components/heatmap/ForecastPanel'
import { LockedFilesPanel } from '@/components/locks/LockedFilesPanel'
import { useForecastStore } from '@/stores/forecastStore'
import { AssetViewerPanel } from '@/components/viewer/AssetViewerPanel'
import { PanelErrorBoundary } from '@/components/ui/PanelErrorBoundary'
import { BugLogsPanel } from '@/components/logs/BugLogsPanel'
import { GlobalLoadingCursor } from '@/components/ui/GlobalLoadingCursor'
import { usePerformanceStore } from '@/stores/performanceStore'

type TabId = 'timeline' | 'branches' | 'lfs' | 'cleanup' | 'unreal' | 'hooks' | 'settings' | 'tools' | 'presence' | 'overview' | 'changelog' | 'map' | 'content' | 'heatmap' | 'forecast' | 'dashboard' | 'locks' | 'logs' | 'activity'

function RecentRepoRow({ name, path, divider, onOpen, onRemove }: {
  name: string; path: string; divider: boolean
  onOpen: () => void; onRemove: () => void
}) {
  const [hover, setHover] = React.useState(false)
  const [removeHover, setRemoveHover] = React.useState(false)
  return (
    <div
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: 'flex', alignItems: 'center',
        borderBottom: divider ? '1px solid #1a2030' : 'none',
        background: hover ? 'rgba(255,255,255,0.03)' : 'transparent',
        transition: 'background 0.1s',
      }}
    >
      <button
        onClick={onOpen}
        style={{
          flex: 1, display: 'flex', alignItems: 'center', gap: 10,
          height: 38, paddingLeft: 12, paddingRight: 8,
          background: 'transparent', border: 'none', cursor: 'pointer', textAlign: 'left',
        }}
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0, color: hover ? '#e8622f' : '#344057' }}>
          <path d="M1.5 4.5h4.2l1 1.5h7.8v7.5h-13V4.5z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
        </svg>
        <span style={{
          fontFamily: 'var(--lg-font-ui)', fontSize: 13,
          color: hover ? '#c8cdd8' : '#7b8499', fontWeight: 500,
          letterSpacing: '-0.01em', flex: 1,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>
          {name}
        </span>
        <span style={{
          fontFamily: 'var(--lg-font-mono)', fontSize: 10,
          color: '#2e3a50',
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          maxWidth: 160, flexShrink: 0,
        }} title={path}>
          {path.replace(/\\/g, '/')}
        </span>
      </button>
      <button
        className="lg-compact-icon-button"
        onClick={e => { e.stopPropagation(); onRemove() }}
        onMouseEnter={() => setRemoveHover(true)}
        onMouseLeave={() => setRemoveHover(false)}
        title="Remove from recent"
        style={{
          width: 30, height: 38, flexShrink: 0,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: 'transparent', border: 'none', cursor: 'pointer',
          color: removeHover ? '#e84040' : '#283047',
          transition: 'color 0.1s',
          opacity: hover || removeHover ? 1 : 0,
        }}
      >
        <svg width="9" height="9" viewBox="0 0 10 10" fill="none">
          <path d="M2 2l6 6M8 2l-6 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  )
}

function WelcomeBtn({ onClick, label, accent }: { onClick: () => void; label: string; accent?: boolean }) {
  return (
    <button
      onClick={onClick}
      style={{
        height: 38, paddingLeft: 22, paddingRight: 22, borderRadius: 7,
        background: accent ? '#e8622f' : 'rgba(255,255,255,0.04)',
        border: `1px solid ${accent ? '#e8622f' : '#1d2535'}`,
        color: accent ? '#fff' : '#7b8499',
        fontFamily: 'var(--lg-font-ui)', fontSize: 13.5,
        fontWeight: accent ? 600 : 400, cursor: 'pointer',
        boxShadow: accent ? '0 0 18px rgba(232,98,47,0.3), 0 2px 8px rgba(0,0,0,0.3)' : '0 2px 8px rgba(0,0,0,0.2)',
        letterSpacing: '-0.01em',
      }}
      onMouseEnter={e => {
        if (accent) { e.currentTarget.style.background = '#f0714d'; e.currentTarget.style.boxShadow = '0 0 28px rgba(232,98,47,0.5), 0 2px 8px rgba(0,0,0,0.3)' }
        else { e.currentTarget.style.background = 'rgba(255,255,255,0.07)'; e.currentTarget.style.borderColor = '#283047' }
      }}
      onMouseLeave={e => {
        if (accent) { e.currentTarget.style.background = '#e8622f'; e.currentTarget.style.boxShadow = '0 0 18px rgba(232,98,47,0.3), 0 2px 8px rgba(0,0,0,0.3)' }
        else { e.currentTarget.style.background = 'rgba(255,255,255,0.04)'; e.currentTarget.style.borderColor = '#1d2535' }
      }}
    >{label}</button>
  )
}

export function AppShell() {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [sidebarWidth,     setSidebarWidth]     = useState(200)
  const [filePanelWidth,   setFilePanelWidth]   = useState(280)
  const [showCloneDialog,  setShowCloneDialog]  = useState(false)
  const [showLoginDialog,  setShowLoginDialog]  = useState(false)
  const [leftTab, setLeftTab] = useState<TabId>('dashboard')
  const [indexRecoveryRequest, setIndexRecoveryRequest] = useState(0)
  // Held in a store rather than local state: conflicts are raised from panels
  // nested well below this one — a stash apply conflicts as readily as a merge
  // — and they all need to reach the same resolver.
  const mergeTarget = useConflictStore(s => s.target)
  const setMergeTarget = useConflictStore(s => s.open)
  const closeMergeTarget = useConflictStore(s => s.close)
  const [cherryPickRepo, setCherryPickRepo] = useState<string | null>(null)
  const closeCherryPick = useCallback(() => setCherryPickRepo(null), [])
  const [pushBlocked, setPushBlocked] = useState<{ repoPath: string; message: string } | null>(null)
  const [cmdOpen, setCmdOpen] = useState(false)
  const [authChecked, setAuthChecked] = useState(false)

  const [settingsSection, setSettingsSection] = useState('general')
  // Selected piecewise: an unselected store read re-rendered the whole shell on
  // every status or loading change.
  const repoPath = useRepoStore(s => s.repoPath)
  const error = useRepoStore(s => s.error)
  const openRepo = useRepoStore(s => s.openRepo)
  const refreshStatus = useRepoStore(s => s.refreshStatus)
  const silentRefresh = useRepoStore(s => s.silentRefresh)
  const recentRepos = useRepoStore(s => s.recentRepos)
  const removeRecentRepo = useRepoStore(s => s.removeRecentRepo)
  const mergeWindowOpen = useRef(false)
  useEffect(() => {
    if (!mergeTarget || !repoPath) return
    // Consume the request immediately; StrictMode must not open two windows.
    closeMergeTarget()
    mergeWindowOpen.current = true
    void ipc.openMergeWindow({ repoPath, targetBranch: mergeTarget, currentBranch: useRepoStore.getState().currentBranch })
      .catch(e => {
        mergeWindowOpen.current = false
        useRepoStore.getState().setError(`Could not open Merge: ${String(e)}`)
      })
  }, [mergeTarget, repoPath, closeMergeTarget])

  useEffect(() => ipc.onMergeWindowClosed(closedRepo => {
    mergeWindowOpen.current = false
    const repo = useRepoStore.getState()
    if (repo.repoPath !== closedRepo) return
    void repo.refreshStatus()
    repo.bumpSyncTick(true)
    void useLockStore.getState().loadLocks(closedRepo)
  }), [])
  const prTick = useRepoStore(s => s.prTick)
  useAutoFetch(repoPath)
  const { updateStep } = useOperationStore()

  // Auto-open the cherry-pick conflict dialog if a previous session left
  // CHERRY_PICK_HEAD around (e.g. user closed the app mid-resolution).
  useEffect(() => {
    if (!repoPath || cherryPickRepo) return
    let cancelled = false
    ipc.cherryPickInProgress(repoPath, false).then(state => {
      if (!cancelled && state) setCherryPickRepo(current => current ?? repoPath)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [repoPath, cherryPickRepo])
  const { loadAccounts, accounts, currentAccountId } = useAuthStore()
  const canViewTeam = useAuthStore(s => !!repoPath && s.isAdmin(repoPath))
  useEffect(() => {
    if (leftTab === 'presence' && !canViewTeam) setLeftTab('dashboard')
  }, [leftTab, canViewTeam])

  // Publish activity independently of the selected tab and repository role.
  useEffect(() => {
    const account = accounts.find(a => a.userId === currentAccountId)
    if (!repoPath || !account) return
    const entry = {
      login: account.login, name: account.name, branch: '', modifiedCount: 0,
      modifiedFiles: [], lastSeen: new Date().toISOString(),
    }
    void ipc.presenceUpdate(repoPath, account.login, entry).catch(() => {})
    return () => { void ipc.presenceUpdate('', account.login, entry).catch(() => {}) }
  }, [repoPath, currentAccountId, accounts])

  const { loadLocks, setLocks } = useLockStore()

  const { notifications, push: pushNotification, resolveRequest, clearResolveRequest } = useNotificationStore()
  const showStatusToast = useStatusToastStore(s => s.show)

  const { conflicts: forecastConflicts, enabled: forecastEnabled, lastPolledAt, error: forecastError, setConflicts: setForecastConflicts, setEnabled: setForecastEnabled } = useForecastStore()

  const currentUserName = accounts.find(a => a.userId === currentAccountId)?.login ?? null
  useEffect(() => { if (repoPath) void loadLocks(repoPath) }, [repoPath, prTick, currentAccountId, loadLocks])
  const isSignedIn = Boolean(currentAccountId)
  const didAttemptSessionRestore = useRef(false)

  // ── Drag resize — file panel ───────────────────────────────────────────────
  const filePanelRef   = useRef<HTMLDivElement>(null)
  const fileDragging   = useRef(false)
  const fileDragStartX = useRef(0)
  const fileDragStartW = useRef(0)

  const onFileDragStart = useCallback((e: React.MouseEvent) => {
    fileDragging.current   = true
    fileDragStartX.current = e.clientX
    fileDragStartW.current = filePanelWidth
    document.body.style.cursor     = 'col-resize'
    document.body.style.userSelect = 'none'
    const clamp = (v: number) => Math.max(180, Math.min(520, v))
    const onMove = (ev: MouseEvent) => {
      if (!fileDragging.current) return
      const w = clamp(fileDragStartW.current + (ev.clientX - fileDragStartX.current))
      if (filePanelRef.current) filePanelRef.current.style.width = `${w}px`
    }
    const onUp = (ev: MouseEvent) => {
      fileDragging.current = false
      document.body.style.cursor     = ''
      document.body.style.userSelect = ''
      setFilePanelWidth(clamp(fileDragStartW.current + (ev.clientX - fileDragStartX.current)))
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [filePanelWidth])

  // ── Keyboard shortcuts — command palette + sync verbs ──────────────────────
  useEffect(() => {
    const typingInField = (t: EventTarget | null): boolean => {
      const el = t as HTMLElement | null
      if (!el) return false
      const tag = el.tagName
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
    }
    const handler = (e: KeyboardEvent) => {
      if (isModalOpen()) return
      const mod = e.metaKey || e.ctrlKey
      if (!mod) return
      // Command palette — allowed even while typing.
      if (!e.shiftKey && e.key.toLowerCase() === 'k') { e.preventDefault(); setCmdOpen(o => !o); return }
      // Sync verbs — Mod+Shift+{F,L,U} ; Go to Changes — Mod+Shift+C. Skip while typing.
      if (!e.shiftKey || typingInField(e.target)) return
      const handlers = getTopBarSyncHandlers()
      const onCurrentRepo = getTopBarSyncSnapshot().repoPath === repoPath
      switch (e.key.toLowerCase()) {
        case 'f': if (repoPath && onCurrentRepo && handlers) { e.preventDefault(); void handlers.fetch() } break
        case 'l': if (repoPath && onCurrentRepo && handlers) { e.preventDefault(); void handlers.pull() }  break
        case 'u': if (repoPath && onCurrentRepo && handlers) { e.preventDefault(); void handlers.push() }  break
        case 'c': if (repoPath) { e.preventDefault(); setLeftTab('timeline') } break
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [repoPath])

  // Automatic checkpoint Undo prompts are suspended until the recovery flow is revisited.

  // ── IPC events ────────────────────────────────────────────────────────────
  useEffect(() => {
    const unsub = ipc.onOperationProgress((step: OperationStep) => updateStep(step))
    return unsub
  }, [updateStep])

  useEffect(() => {
    const unsub = ipc.onLockChanged(({ repoPath: sourceRepo, locks, error }) => {
      if (useRepoStore.getState().repoPath === sourceRepo) {
        if (error) useLockStore.setState({ error: 'Lock data is stale: ' + error })
        else setLocks(locks)
      }
    })
    return unsub
  }, [setLocks])

  useEffect(() => {
    const unsub = ipc.onNotification((n: AppNotification) => {
      pushNotification(n)
      if (n.type === 'pr-merged') {
        showStatusToast('PR has been approved.')
        // Keep the dashboard pill current, and auto-pop the unlock dialog when
        // there are merged files the user isn't currently editing.
        usePRUnlockStore.getState().refresh(n.repoPath).catch(() => {})
        const meta = (n.meta ?? {}) as {
          prNumber?: number; prTitle?: string; htmlUrl?: string
          availableToUnlock?: string[]; containsLocalChanges?: string[]
        }
        const availableToUnlock = meta.availableToUnlock ?? []
        if (typeof meta.prNumber === 'number' && availableToUnlock.length > 0) {
          usePRUnlockStore.getState().openDialog(n.repoPath, {
            kind:                 'pr',
            prNumber:             meta.prNumber,
            title:                meta.prTitle ?? `PR #${meta.prNumber}`,
            htmlUrl:              meta.htmlUrl ?? '',
            availableToUnlock,
            containsLocalChanges: meta.containsLocalChanges ?? [],
          })
        }
      }
      if (n.type === 'pr-closed') {
        usePRUnlockStore.getState().refresh(n.repoPath).catch(() => {})
      }
      // Work detected as merged into main (direct merge / squash / external PR).
      if (n.type === 'main-merged') {
        usePRUnlockStore.getState().refresh(n.repoPath).catch(() => {})
        const meta = (n.meta ?? {}) as { availableToUnlock?: string[]; containsLocalChanges?: string[] }
        const availableToUnlock = meta.availableToUnlock ?? []
        if (availableToUnlock.length > 0) {
          usePRUnlockStore.getState().openDialog(n.repoPath, {
            kind:                 'main',
            title:                'Changes merged into main',
            availableToUnlock,
            containsLocalChanges: meta.containsLocalChanges ?? [],
          })
        }
      }

      // Lock-on-dirty-file: fire a desktop toast (gated by Settings) when a
      // teammate locks a file you currently have uncommitted changes on. The
      // backend doesn't know about your dirty files, so the renderer is the
      // right place to compute the overlap. Skip self-locks: locking a file
      // you've already started editing is the normal workflow, not a conflict.
      if (n.type === 'lock') {
        const ownerLogin = (n.meta as { ownerLogin?: string } | undefined)?.ownerLogin
        const auth = useAuthStore.getState()
        const myLogin = auth.accounts.find(a => a.userId === auth.currentAccountId)?.login ?? null
        const isSelfLock = sameGitHubLogin(ownerLogin, myLogin)
        if (!isSelfLock) {
          const lockedPath = n.body.replace(/\\/g, '/')
          const dirtyPaths = useRepoStore.getState().fileStatus.map(f => f.path.replace(/\\/g, '/'))
          if (dirtyPaths.includes(lockedPath)) {
            ipc.notifyDesktop({
              event:  'lockOnDirtyFile',
              title:  'Conflict ahead — file locked',
              body:   `${lockedPath} was locked by ${n.title.replace(/ locked a file$/, '')}`,
              urgent: true,
            }).catch(() => {})
          }
        }
      }
    })
    return unsub
  }, [pushNotification, showStatusToast])

  useEffect(() => {
    if (!resolveRequest) return
    setLeftTab('locks')
  }, [resolveRequest])

  useEffect(() => {
    loadAccounts().finally(() => setAuthChecked(true))
  }, [loadAccounts])

  // ── Restore previous session — auto-open last repo on launch ──────────────
  //
  // The one-shot guard marks that a restore was *attempted*, so it is set only
  // where one actually happens. Setting it as soon as auth resolved meant an
  // empty `recentRepos` at that instant — the list is read from localStorage,
  // which can come back empty or throw — permanently disabled restore for the
  // rest of the launch, leaving the user on "No repository open" with their
  // last project one click away and no indication why.
  useEffect(() => {
    if (didAttemptSessionRestore.current) return
    if (!authChecked) return

    // Already have a repository — nothing to restore, and no later change
    // should trigger one.
    if (repoPath) { didAttemptSessionRestore.current = true; return }

    // Nothing to restore yet. Stay armed: if the list arrives on a later
    // render, this effect runs again and picks it up.
    if (recentRepos.length === 0) return

    didAttemptSessionRestore.current = true
    openRepo(recentRepos[0]).catch(() => {})
  }, [authChecked, isSignedIn, repoPath, recentRepos, openRepo])



  useEffect(() => {
    if (repoPath) {
      ipc.startLockPolling(repoPath)
      ipc.prMonitorStart(repoPath).catch(() => {})
      usePRUnlockStore.getState().refresh(repoPath).catch(() => {})
      ipc.notificationList(repoPath).then(persisted => {
        const existingIds = new Set(notifications.map(n => n.id))
        persisted.filter(n => !existingIds.has(n.id)).forEach(n => pushNotification(n))
      }).catch(() => {})
    }
  }, [repoPath])

  // ── File-system watcher — auto-refresh when working tree changes ───────────
  useEffect(() => {
    if (!repoPath) return
    const timer = window.setTimeout(() => {
      ipc.watchStatusChanges(repoPath).catch(() => {})
    }, 1500)
    const unsub = ipc.onStatusChanged((kind, source) => {
      const state = useRepoStore.getState()
      if (state.repoPath !== repoPath || (source && source !== repoPath)) return
      if (kind === 'remote' || kind === 'both') state.bumpSyncTick()
      if (kind !== 'remote') void silentRefresh(kind === 'content')
    })
    return () => {
      window.clearTimeout(timer)
      unsub()
      ipc.unwatchStatusChanges(repoPath).catch(() => {})
    }
  }, [repoPath, silentRefresh])

  // ── Refresh on window focus ────────────────────────────────────────────────
  // The watcher can miss changes made while the app was backgrounded (renames
  // in Unreal / Explorer, network drives). Focus is the moment the user is
  // about to act on the changes list, so make sure it is fresh.
  useEffect(() => {
    if (!repoPath) return
    // Closing Merge already schedules a full refresh. Native focus return must
    // not start another scan just before that completion event arrives.
    const onFocus = () => { if (!mergeWindowOpen.current && usePerformanceStore.getState().settings.refreshOnFocus) silentRefresh() }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [repoPath])

  // ── Forecast — subscribe to conflict events ────────────────────────────────
  useEffect(() => {
    const unsub = ipc.onForecastConflict(status => {
      if (useRepoStore.getState().repoPath !== status.repoPath) return
      useForecastStore.setState({ conflicts: status.conflicts, enabled: status.enabled, lastPolledAt: status.lastPolledAt, error: status.error ?? null })
    })
    return unsub
  }, [])

  useEffect(() => {
    useForecastStore.getState().clear()
    if (!repoPath) return
    let cancelled = false
    ipc.forecastStatus(repoPath).then(st => {
      if (cancelled || useRepoStore.getState().repoPath !== repoPath) return
      if (st) useForecastStore.setState({ conflicts: st.conflicts, enabled: st.enabled, lastPolledAt: st.lastPolledAt, error: st.error ?? null })
    }).catch(() => {})
    return () => { cancelled = true }
  }, [repoPath])

  // ── Handlers ──────────────────────────────────────────────────────────────
  const handleOpenRepo = async () => {
    const dir = await ipc.openDirectory()
    if (dir) openRepo(dir)
  }

  const handleCloneRepo = () => {
    setShowCloneDialog(true)
  }

  const reportRepoTask = (taskRepo: string, message: string) => {
    showStatusToast(message)
    const repo = useRepoStore.getState()
    if (repo.repoPath !== taskRepo) return
    repo.bumpSyncTick(true)
    void repo.refreshStatus()
    void loadLocks(taskRepo)
  }

  const handleRefresh = () => {
    refreshStatus()
    if (repoPath) loadLocks(repoPath)
  }

  // ── Drag handle component ─────────────────────────────────────────────────
  const DragHandle = ({ onMouseDown }: { onMouseDown: (e: React.MouseEvent) => void }) => {
    const [hover, setHover] = useState(false)
    return (
      <div
        onMouseDown={onMouseDown}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        style={{
          width: 3, flexShrink: 0, cursor: 'col-resize',
          background: hover ? 'rgba(232,98,47,0.5)' : 'transparent',
          transition: 'background 0.15s', zIndex: 5,
        }}
      />
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100vh', background: 'var(--lg-bg-primary)', color: 'var(--lg-text-primary)', overflow: 'hidden' }}>
      <TopBar
        onOpen={handleOpenRepo}
        onClone={handleCloneRepo}
        onAddAccount={() => setShowLoginDialog(true)}
        onSynced={syncedRepo => {
          // TopBar already refreshed Git state; only refresh the lock panel here.
          if (useRepoStore.getState().repoPath === syncedRepo) loadLocks(syncedRepo)
        }}
        onMergeConflict={branch => setMergeTarget(branch)}
        onPushBlockedByLocks={message => { if (repoPath) setPushBlocked(current => current ?? { repoPath, message }) }}
        onOpenIndexRecovery={() => { setIndexRecoveryRequest(n => n + 1); setLeftTab('tools') }}
      />

      <div style={{ display: 'flex', flex: 1, overflow: 'hidden' }}>
        {repoPath && (
          <Sidebar
            active={leftTab}
            onChange={tab => setLeftTab(tab as TabId)}
            collapsed={sidebarCollapsed}
            onToggle={() => setSidebarCollapsed(c => !c)}
            width={sidebarWidth}
            onWidthChange={setSidebarWidth}
            repoPath={repoPath}
            onOpenTerminal={terminalId => { if (repoPath) ipc.openTerminal(repoPath, terminalId) }}
            onOpenRepo={handleOpenRepo}
            onOpenExplorer={() => { if (repoPath) ipc.showInFolder(repoPath) }}
          />
        )}

        <main style={{ display: 'flex', flex: 1, overflow: 'hidden', flexDirection: 'column', position: 'relative' }}>
          {/* Settings is always accessible — even without a repo */}
          {leftTab === 'settings' ? (
            <PanelErrorBoundary tabId={leftTab} onGoHome={() => setLeftTab('dashboard')}>
              <SettingsPage repoPath={repoPath} initialSection={settingsSection} />
            </PanelErrorBoundary>
          ) : !repoPath ? (
            /* ── Welcome ── */
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative', overflow: 'hidden', background: 'var(--lg-bg-primary)' }}>
              {/* Radial ambient glow */}
              <div style={{
                position: 'absolute', width: 560, height: 560, borderRadius: '50%',
                background: 'radial-gradient(circle, rgba(232,98,47,0.07) 0%, transparent 70%)',
                pointerEvents: 'none',
              }} />
              {/* Dot grid */}
              <div className="lg-dot-grid" style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }} />
              <div style={{ textAlign: 'center', position: 'relative', zIndex: 1, animation: 'fade-in 0.4s ease both' }}>
                {/* Logo cluster */}
                <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 18 }}>
                  <img
                    src={lucidGitIcon}
                    alt="Lucid Git"
                    width={72}
                    height={72}
                    style={{ display: 'block', borderRadius: 18, boxShadow: '0 8px 32px rgba(0,0,0,0.5), 0 0 0 1px rgba(255,255,255,0.05)' }}
                  />
                </div>
                <div style={{
                  fontFamily: 'var(--lg-font-mono)', fontSize: 28, fontWeight: 700,
                  color: '#e2e6f4', letterSpacing: '0.12em',
                  textShadow: '0 2px 20px rgba(0,0,0,0.5)',
                }}>
                  LUCID GIT
                </div>
                <div style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 13, color: '#3d4a60', marginTop: 7, letterSpacing: '0.02em' }}>
                  Git client for game development teams
                </div>
                {error && (
                  <div style={{
                    marginTop: 18, background: 'rgba(232,64,64,0.08)', border: '1px solid rgba(232,64,64,0.25)',
                    borderRadius: 7, padding: '10px 16px',
                    fontFamily: 'var(--lg-font-mono)', fontSize: 11, color: '#e84040',
                    maxWidth: 400, textAlign: 'left', whiteSpace: 'pre-wrap',
                  }}>{error}</div>
                )}
                {!isSignedIn ? (
                  <div style={{ display: 'flex', justifyContent: 'center', marginTop: 28 }}>
                    <WelcomeBtn onClick={handleOpenRepo} label="Open Repository" accent /><WelcomeBtn onClick={handleCloneRepo} label="Clone Repository" /><WelcomeBtn onClick={() => setShowLoginDialog(true)} label="Sign In for GitHub" />
                  </div>
                ) : (
                  <>
                    <div style={{ marginTop: 24, display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 10 }}>
                      <div style={{
                        width: 30, height: 30, borderRadius: '50%',
                        background: '#1d2535', border: '1px solid #2b364d',
                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                        color: '#7b8499', fontFamily: 'var(--lg-font-ui)', fontSize: 12, fontWeight: 600,
                        textTransform: 'uppercase',
                      }}>
                        {(currentUserName ?? '?').slice(0, 1)}
                      </div>
                      <div style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 13, color: '#a8b1c2' }}>
                        {currentUserName}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 10, justifyContent: 'center', marginTop: 18 }}>
                      <WelcomeBtn onClick={handleOpenRepo} label="Open Repository" />
                      <WelcomeBtn onClick={handleCloneRepo} label="Clone Repository" accent />
                    </div>
                  </>
                )}
                <div style={{ marginTop: 20, fontFamily: 'var(--lg-font-mono)', fontSize: 10, color: '#253040', letterSpacing: '0.05em' }}>
                  Press ⌘K to open command palette
                </div>

                {recentRepos.length > 0 && (
                  <div style={{ marginTop: 32, width: 340, textAlign: 'left' }}>
                    <div style={{
                      fontFamily: 'var(--lg-font-ui)', fontSize: 10, fontWeight: 700,
                      color: '#344057', letterSpacing: '0.1em', textTransform: 'uppercase',
                      marginBottom: 6,
                    }}>
                      Recent
                    </div>
                    <div style={{
                      background: 'rgba(255,255,255,0.02)',
                      border: '1px solid #1a2030',
                      borderRadius: 8, overflow: 'hidden',
                    }}>
                      {recentRepos.map((path, i) => {
                        const name = path.replace(/\\/g, '/').split('/').pop() ?? path
                        return (
                          <RecentRepoRow
                            key={path}
                            name={name}
                            path={path}
                            divider={i < recentRepos.length - 1}
                            onOpen={() => openRepo(path)}
                            onRemove={() => removeRecentRepo(path)}
                          />
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : leftTab === 'dashboard' ? (
            /* ── Member dashboard ── */
            <PanelErrorBoundary tabId={leftTab} onGoHome={() => setLeftTab('dashboard')}>
              <DashboardPanel repoPath={repoPath} onNavigate={tab => setLeftTab(tab as TabId)} />
            </PanelErrorBoundary>
          ) : leftTab === 'overview' ? (
            /* ── Admin overview ── */
            <PanelErrorBoundary tabId={leftTab} onGoHome={() => setLeftTab('dashboard')}>
              <OverviewPanel repoPath={repoPath} onNavigate={tab => setLeftTab(tab as TabId)} onRefresh={handleRefresh} />
            </PanelErrorBoundary>
          ) : leftTab === 'changelog' ? (
            /* ── Admin changelog ── */
            <PanelErrorBoundary tabId={leftTab} onGoHome={() => setLeftTab('dashboard')}>
              <ChangelogPanel repoPath={repoPath} />
            </PanelErrorBoundary>
          ) : leftTab === 'timeline' ? (
            /* ── Timeline — full width ── */
            <PanelErrorBoundary tabId={leftTab} onGoHome={() => setLeftTab('dashboard')}>
              <TimelinePanel repoPath={repoPath} />
            </PanelErrorBoundary>
          ) : leftTab === 'tools' ? (
            /* ── Tools — full width ── */
            <PanelErrorBoundary tabId={leftTab} onGoHome={() => setLeftTab('dashboard')}>
              <ToolsPanel repoPath={repoPath} onRefresh={handleRefresh} onCherryPickConflict={() => setCherryPickRepo(current => current ?? repoPath)} indexRecoveryRequest={indexRecoveryRequest} />
            </PanelErrorBoundary>
          ) : leftTab === 'content' ? (
            /* ── Content Browser — full width ── */
            <PanelErrorBoundary tabId={leftTab} onGoHome={() => setLeftTab('dashboard')}>
              <ContentBrowserPanel repoPath={repoPath} onNavigate={tab => setLeftTab(tab as TabId)} />
            </PanelErrorBoundary>
          ) : leftTab === 'map' ? (
            /* ── File Map — full width ── */
            <PanelErrorBoundary tabId={leftTab} onGoHome={() => setLeftTab('dashboard')}>
              <RepoMapPanel repoPath={repoPath} />
            </PanelErrorBoundary>
          ) : leftTab === 'presence' && canViewTeam ? (
            /* ── Team Presence — full width ── */
            <PanelErrorBoundary tabId={leftTab} onGoHome={() => setLeftTab('dashboard')}>
              <PresencePanel repoPath={repoPath} onConfigure={() => { setSettingsSection('presence'); setLeftTab('settings') }} />
            </PanelErrorBoundary>
          ) : leftTab === 'activity' ? (
            /* ── Activity feed — full width ── */
            <PanelErrorBoundary tabId={leftTab} onGoHome={() => setLeftTab('dashboard')}>
              <ActivityPanel repoPath={repoPath} />
            </PanelErrorBoundary>
          ) : leftTab === 'heatmap' ? (
            /* ── Lock Heatmap — full width ── */
            <PanelErrorBoundary tabId={leftTab} onGoHome={() => setLeftTab('dashboard')}>
              <LockHeatmap repoPath={repoPath} />
            </PanelErrorBoundary>
          ) : leftTab === 'forecast' ? (
            /* ── Conflict Forecast — full width ── */
            <PanelErrorBoundary tabId={leftTab} onGoHome={() => setLeftTab('dashboard')}>
              <ForecastPanel
                repoPath={repoPath}
                conflicts={forecastConflicts}
                enabled={forecastEnabled}
                lastPolledAt={lastPolledAt} error={forecastError}
                onStart={async () => {
                  const st = await ipc.forecastStart(repoPath)
                  setForecastEnabled(true)
                  setForecastConflicts(st.conflicts)
                }}
                onStop={async () => {
                  await ipc.forecastStop(repoPath)
                  setForecastEnabled(false)
                  setForecastConflicts([])
                }}
              />
            </PanelErrorBoundary>
          ) : leftTab === 'locks' ? (
            /* ── Locked Files — full width ── */
            <PanelErrorBoundary tabId={leftTab} onGoHome={() => setLeftTab('dashboard')}>
              <LockedFilesPanel repoPath={repoPath} resolveRequest={resolveRequest} onResolvedViewed={clearResolveRequest} />
            </PanelErrorBoundary>
          ) : leftTab === 'logs' ? (
            /* ── Bug Logs — full width, no repo required ── */
            <PanelErrorBoundary tabId={leftTab} onGoHome={() => setLeftTab('dashboard')}>
              <BugLogsPanel />
            </PanelErrorBoundary>
          ) : leftTab === 'branches' ? (
            /* ── Branches — full width (no outer split) ── */
            <PanelErrorBoundary tabId={leftTab} onGoHome={() => setLeftTab('dashboard')}>
              <BranchPanel onMergePreview={branch => setMergeTarget(branch)} onRefresh={handleRefresh} />
            </PanelErrorBoundary>
          ) : leftTab === 'lfs' ? (
            /* ── LFS — full width ── */
            <PanelErrorBoundary tabId={leftTab} onGoHome={() => setLeftTab('dashboard')}>
              <LfsPanel repoPath={repoPath} />
            </PanelErrorBoundary>
          ) : (
            /* ── Split: left panel | diff (branches, lfs, cleanup, unreal, hooks) ── */
            <PanelErrorBoundary tabId={leftTab} onGoHome={() => setLeftTab('dashboard')}>
            <div style={{ display: 'flex', flex: 1, overflow: 'hidden' }}>
              <div ref={filePanelRef} style={{ width: filePanelWidth, flexShrink: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                {leftTab === 'cleanup' ? (
                  <CleanupPanel repoPath={repoPath} />
                ) : leftTab === 'unreal' ? (
                  <UnrealPanel repoPath={repoPath} />
                ) : leftTab === 'hooks' ? (
                  <HooksManager repoPath={repoPath} />
                ) : null}
              </div>
              <DragHandle onMouseDown={onFileDragStart} />
              <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--lg-bg-primary)' }} />
            </div>
            </PanelErrorBoundary>
          )}

          {/* Asset viewer overlay — absolute within main */}
          {repoPath && <AssetViewerPanel />}
        </main>
      </div>

      <StatusBar />
      <div id="repository-progress" />
      <GlobalLoadingCursor />

      {showCloneDialog && <CloneDialog onClose={() => setShowCloneDialog(false)} />}
      {showLoginDialog && <DeviceFlowLogin onClose={() => setShowLoginDialog(false)} />}
      {cherryPickRepo && (
        <CherryPickConflictDialog
          repoPath={cherryPickRepo}
          onClose={closeCherryPick}
          onResolved={() => reportRepoTask(cherryPickRepo, 'Cherry-pick completed.')}
          onAborted={() => reportRepoTask(cherryPickRepo, 'Cherry-pick aborted.')}
        />
      )}
      {pushBlocked && (
        <PushBlockedByLocksDialog
          repoPath={pushBlocked.repoPath}
          errorMessage={pushBlocked.message}
          onClose={() => setPushBlocked(null)}
          onPushed={() => reportRepoTask(pushBlocked.repoPath, 'Push complete.')}
        />
      )}

      <PRDialog />
      <PRUnlockDialog />
      <GlobalDialogs />
      <ErrorPanel
        onReauth={() => setShowLoginDialog(true)}
        onNavigateTab={(tab) => { if (tab.startsWith('settings:')) { setSettingsSection(tab.slice(9)); setLeftTab('settings') } else setLeftTab(tab as TabId) }}
        onOpenMergeResolver={async () => {
          if (!repoPath) return
          // Find whatever branch the in-progress merge is against and open
          // the MergePreviewDialog on it. Falling back to the current branch
          // would render the wrong "ours/theirs" labels.
          const inProgress = await ipc.mergeInProgress(repoPath).catch(() => null)
          if (inProgress) setMergeTarget(inProgress.mergedBranch)
          else closeMergeTarget()
        }}
      />
      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        onNavigateTab={(tab) => { if (tab.startsWith('settings:')) { setSettingsSection(tab.slice(9)); setLeftTab('settings') } else setLeftTab(tab as TabId) }}
        onOpenRepo={handleOpenRepo}
        onClone={handleCloneRepo}
        onAddAccount={() => setShowLoginDialog(true)}
      />
      <StatusToastStack />
      <PRReviewHost />
      <LocalMergeProgress />
    </div>
  )
}
