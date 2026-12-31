import { useDialogOverlayDismiss } from '@/lib/useDialogOverlayDismiss'
import React, { useState, useRef, useEffect } from 'react'
import { BranchInfo, BranchDiffSummary, BranchActivity, Lock, PresenceEntry, PullRequest, ipc } from '@/ipc'
import { useRepoStore } from '@/stores/repoStore'
import { useOperationStore } from '@/stores/operationStore'
import { useDialogStore } from '@/stores/dialogStore'
import { usePRStore } from '@/stores/prStore'
import { findBranchPR, useOpenPRs } from '@/lib/useOpenPRs'
import { cn } from '@/lib/utils'
import { FilePathText } from '@/components/ui/FilePathText'
import { ActionBtn } from '@/components/ui/ActionBtn'
import { BranchHealthCard } from './BranchHealthCard'



interface BranchContextMenuState {
  x: number
  y: number
  branch: BranchInfo
  isLocal: boolean
}

interface BranchPanelProps {
  onMergePreview: (targetBranch: string) => void
  onRefresh: () => void
}
interface BranchInsights {
  activity: BranchActivity | null
  locks: Lock[]
  presence: PresenceEntry[]
  prs: PullRequest[]
  overlapWarnings: string[]
  aheadOfMain: number
  behindMain: number
}

function parseGitHubSlug(remoteUrl: string): string | null {
  const m = remoteUrl.match(/github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?$/)
  return m ? m[1] : null
}

function presenceEntriesFrom(value: unknown): PresenceEntry[] {
  if (!value || typeof value !== 'object') return []
  const entries = (value as { entries?: unknown }).entries
  if (!entries || typeof entries !== 'object') return []

  return Object.values(entries as Record<string, unknown>).filter((entry): entry is PresenceEntry => {
    if (!entry || typeof entry !== 'object') return false
    const candidate = entry as Partial<PresenceEntry>
    return typeof candidate.branch === 'string' && Array.isArray(candidate.modifiedFiles)
  })
}

function TrackPill({ n, dir }: { n: number; dir: 'ahead' | 'behind' }) {
  if (n === 0) return null
  return (
    <span className={cn(
      'shrink-0 px-1 rounded text-[9px] font-mono leading-4',
      dir === 'ahead' ? 'text-lg-success bg-lg-success/10' : 'text-lg-warning bg-lg-warning/10'
    )}>
      {dir === 'ahead' ? '↑' : '↓'}{n}
    </span>
  )
}

function SectionHeader({ label, count }: { label: string; count: number }) {
  return (
    <div className="sticky top-0 z-10 flex items-center gap-2 px-3 py-1 bg-lg-bg-secondary border-b border-lg-border">
      <span className="text-[10px] font-mono uppercase tracking-widest text-lg-text-secondary flex-1">
        {label}
      </span>
      <span className="text-[9px] font-mono text-lg-text-secondary/60">{count}</span>
    </div>
  )
}

export function BranchPanel({ onMergePreview, onRefresh }: BranchPanelProps) {
  const repoPath = useRepoStore(s => s.repoPath)
  const branches = useRepoStore(s => s.branches)
  const currentBranch = useRepoStore(s => s.currentBranch)
  const checkout = useRepoStore(s => s.checkout)
  const loadBranches = useRepoStore(s => s.loadBranches)
  const fileStatus = useRepoStore(s => s.fileStatus)
  const bumpSyncTick = useRepoStore(s => s.bumpSyncTick)
  const opRun  = useOperationStore(s => s.run)
  const dialog = useDialogStore()

  const [newName, setNewName]               = useState('')
  /** Start point for the new branch. '' means "current branch (HEAD)". */
  const [createFrom, setCreateFrom]         = useState('')
  const [creating, setCreating]             = useState(false)
  const [renamingBranch, setRenamingBranch] = useState<string | null>(null)
  const [renameValue, setRenameValue]       = useState('')
  const [busy, setBusy]                     = useState<string | null>(null)
  const [error, setError]                   = useState<string | null>(null)
  const [updatingMain, setUpdatingMain]     = useState(false)
  const [remoteUrl, setRemoteUrl]           = useState<string | null>(null)
  const [defaultBranch, setDefaultBranch]   = useState('main')
  const [selectedBranchName, setSelectedBranchName] = useState<string | null>(null)
  const [switchConfirm, setSwitchConfirm]   = useState<string | null>(null)
  const [ctxMenu, setCtxMenu]               = useState<BranchContextMenuState | null>(null)
  const [insights, setInsights]             = useState<Record<string, BranchInsights>>({})
  const [splitPct, setSplitPct]             = useState(42)
  const splitWrapRef = useRef<HTMLDivElement>(null)
  const renameInputRef = useRef<HTMLInputElement>(null)

  const hasChanges = fileStatus.length > 0

  useEffect(() => {
    if (!repoPath) return
    ipc.getRemoteUrl(repoPath).then(setRemoteUrl).catch(() => {})
    ipc.gitDefaultBranch(repoPath).then(setDefaultBranch).catch(() => setDefaultBranch('main'))
  }, [repoPath])

  useEffect(() => {
    if (renamingBranch) renameInputRef.current?.select()
  }, [renamingBranch])

  // A chosen start point can disappear (branch deleted, remote pruned) or become
  // the branch we just checked out — fall back to HEAD rather than passing git a
  // ref that no longer resolves.
  useEffect(() => {
    if (!createFrom) return
    if (createFrom === currentBranch || !branches.some(b => b.name === createFrom)) setCreateFrom('')
  }, [branches, currentBranch, createFrom])

  const withBusy = async (key: string, fn: () => Promise<void>) => {
    setBusy(key)
    setError(null)
    try {
      await fn()
      await loadBranches()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(null)
    }
  }

  // ── Create ──────────────────────────────────────────────────────────────
  const doCreate = async () => {
    const name = newName.trim()
    if (!name || !repoPath) return
    const from = createFrom.trim()
    setCreating(true)
    setError(null)
    try {
      await opRun(
        from ? `Creating branch ${name} from ${from}…` : `Creating branch ${name}…`,
        () => ipc.createBranch(repoPath, name, from || undefined),
      )
      setNewName('')
      setCreateFrom('')
      await loadBranches()
      onRefresh()
    } catch (e) {
      setError(String(e))
    } finally {
      setCreating(false)
    }
  }

  // ── Local branch actions ─────────────────────────────────────────────────
  const doCheckoutLocal = (branch: BranchInfo) => {
    setCtxMenu(null)
    if (branch.current || busy) return
    if (hasChanges) {
      setSwitchConfirm(branch.name)
    } else {
      executeSwitchTo(branch.name, false)
    }
  }

  const executeSwitchTo = async (branchName: string, stash: boolean) => {
    setSwitchConfirm(null)
    await withBusy(branchName, async () => {
      if (stash && repoPath) await ipc.stashSave(repoPath, `Auto-stash before switching to ${branchName}`)
      await checkout(branchName)
    })
    setSelectedBranchName(null)
    onRefresh()
  }

  const startRename = (branch: BranchInfo) => {
    setRenamingBranch(branch.name)
    setRenameValue(branch.name)
  }

  const doRename = async (oldName: string) => {
    const newVal = renameValue.trim()
    setRenamingBranch(null)
    if (!newVal || newVal === oldName || !repoPath) return
    await withBusy(oldName, () => ipc.renameBranch(repoPath, oldName, newVal))
  }

  const doDeleteLocal = async (branch: BranchInfo) => {
    if (!repoPath) return
    const ok = await dialog.confirm({ title: 'Delete local branch', message: `Delete "${branch.name}"?`, confirmLabel: 'Delete', danger: true })
    if (!ok) return
    setBusy(branch.name)
    setError(null)
    try {
      await ipc.deleteBranch(repoPath, branch.name, false)
      await loadBranches()
    } catch (e) {
      const msg = String(e)
      if (msg.includes('not fully merged') || msg.includes('unmerged')) {
        const force = await dialog.confirm({ title: 'Branch not fully merged', message: `"${branch.name}" has unmerged commits. Force-delete anyway?`, confirmLabel: 'Force Delete', danger: true })
        if (force) {
          try { await ipc.deleteBranch(repoPath, branch.name, true); await loadBranches() }
          catch (e2) { setError(String(e2)) }
        }
      } else {
        setError(msg)
      }
    } finally {
      setBusy(null)
    }
  }

  // ── Remote branch actions ────────────────────────────────────────────────
  const doCheckoutRemote = (branch: BranchInfo) => {
    setCtxMenu(null)
    if (!repoPath || busy) return
    if (hasChanges) {
      setSwitchConfirm(branch.displayName)
    } else {
      executeSwitchTo(branch.displayName, false)
    }
  }

  const doDeleteRemote = async (branch: BranchInfo) => {
    setCtxMenu(null)
    if (!repoPath || !branch.remoteName) return
    const ok = await dialog.confirm({ title: 'Delete remote branch', message: `Delete "${branch.name}" from remote?`, detail: 'This cannot be undone.', confirmLabel: 'Delete Remote', danger: true })
    if (!ok) return
    await withBusy(branch.name, () =>
      opRun(`Deleting ${branch.name}…`, () =>
        ipc.deleteRemoteBranch(repoPath, branch.remoteName!, branch.displayName)
      )
    )
  }

  // ── Update from main ─────────────────────────────────────────────────────
  const doUpdateFromMain = async () => {
    if (!repoPath) return
    setUpdatingMain(true)
    setError(null)
    try {
      // An unconcluded merge (MERGE_HEAD on disk) blocks any update — git
      // aborts with "You have not concluded your merge". Open the conflict
      // resolver first instead of failing with a raw git error.
      const existingMerge = await ipc.mergeInProgress(repoPath).catch(() => null)
      if (existingMerge) { onMergePreview(existingMerge.mergedBranch); return }
      // FIRST: fetch, then check whether uncommitted edits overlap the
      // incoming changes. The merge runs only once that is clear — otherwise
      // the user is prompted to stash the overlapping files first.
      await opRun('Checking main for conflicts…', () => ipc.fetch(repoPath))
      const overlap = await ipc.updateFromMainConflicts(repoPath)
      if (overlap.length > 0) {
        const ok = await dialog.confirm({
          title: 'Stash changes before updating from main',
          message: `${overlap.length} local file${overlap.length === 1 ? '' : 's'} must be committed or stashed before this merge. Staged changes can block a merge even when incoming commits touch different files.`,
          detail: 'Stash your changes to update safely — restore them anytime from the Stash panel.',
          confirmLabel: 'Stash & Update',
          cancelLabel: 'Cancel',
        })
        if (!ok) return
        await opRun('Stashing local changes…', () => ipc.stashSave(repoPath, 'Auto-stash before update from main'))
      }
      await opRun('Updating from main…', () => ipc.updateFromMain(repoPath))
      await loadBranches()
      onRefresh()
      bumpSyncTick()
    } catch (e) {
      const msg = String(e)
      setError(msg)
      if (msg.toLowerCase().includes('conflict')) onMergePreview(defaultBranch)
    } finally {
      setUpdatingMain(false)
    }
  }

  const openPRDialog = usePRStore(s => s.openDialog)

  const openPR = (branchName: string) => {
    if (!remoteUrl || !repoPath) return
    if (!parseGitHubSlug(remoteUrl)) return
    openPRDialog(repoPath, branchName, remoteUrl, branchPR(branchName))
  }

  const ghSlug = remoteUrl ? parseGitHubSlug(remoteUrl) : null
  const openPRs = useOpenPRs(ghSlug)
  const branchPR = (branchName: string) => findBranchPR(openPRs, ghSlug, branchName)
  const prButtonTitle = (branchName: string) => {
    const pr = branchPR(branchName)
    return pr ? `Edit PR #${pr.number}` : 'Create PR'
  }


  useEffect(() => {
    if (!ctxMenu) return
    const close = () => setCtxMenu(null)
    window.addEventListener('click', close)
    window.addEventListener('contextmenu', close)
    window.addEventListener('keydown', close)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('contextmenu', close)
      window.removeEventListener('keydown', close)
    }
  }, [ctxMenu])

  const openBranchMenu = (e: React.MouseEvent, branch: BranchInfo, isLocal: boolean) => {
    e.preventDefault()
    e.stopPropagation()
    setCtxMenu({ x: e.clientX, y: e.clientY, branch, isLocal })
  }
  const startSplitDrag = (e: React.MouseEvent) => {
    e.preventDefault()
    const wrap = splitWrapRef.current
    if (!wrap) return
    const rect = wrap.getBoundingClientRect()
    const onMove = (ev: MouseEvent) => {
      const x = ev.clientX - rect.left
      const pct = (x / rect.width) * 100
      setSplitPct(Math.max(28, Math.min(72, pct)))
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const openBranchOnGitHub = (branchName: string) => {
    if (!ghSlug) return
    ipc.openExternal(`https://github.com/${ghSlug}/tree/${encodeURIComponent(branchName)}`)
    setCtxMenu(null)
  }

  const openCompareOnGitHub = (branchName: string) => {
    if (!ghSlug || !currentBranch) return
    ipc.openExternal(`https://github.com/${ghSlug}/compare/${encodeURIComponent(currentBranch)}...${encodeURIComponent(branchName)}`)
    setCtxMenu(null)
  }

  const handleContextCreatePR = (branchName: string) => {
    openPR(branchName)
    setCtxMenu(null)
  }

  const localBranches  = branches.filter(b => !b.isRemote)
    .sort((a, b) => (a.current ? -1 : b.current ? 1 : a.name.localeCompare(b.name)))
  const remoteBranches = branches.filter(b => b.isRemote)
    .sort((a, b) => a.displayName.localeCompare(b.displayName))
  // Start points offered for a new branch. The current branch is the default
  // option rendered separately, so it is excluded from the "Local" group.
  const startPointGroups = [
    { label: 'Local',  names: localBranches.filter(b => !b.current).map(b => b.name) },
    { label: 'Remote', names: remoteBranches.map(b => b.name) },
  ].filter(g => g.names.length > 0)

  const selectedBranch = selectedBranchName
    ? (localBranches.find(b => b.name === selectedBranchName)
      ?? remoteBranches.find(b => b.name === selectedBranchName)
      ?? null)
    : null

  useEffect(() => {
    const selected = selectedBranchName
    if (!repoPath || !selected || insights[selected]) return
    ;(async () => {
      const [activityAll, locks, presenceFile, prs, diff] = await opRun(`Loading branch insights for ${selected}…`, () => Promise.all([
        ipc.gitBranchActivity(repoPath).catch(() => []),
        ipc.listLocks(repoPath).catch(() => []),
        Promise.resolve({ version: 1, entries: {} }),
        (async () => {
          if (!ghSlug) return []
          const [owner, repo] = ghSlug.split('/')
          return ipc.githubListPRs({ owner, repo }).catch(() => [])
        })(),
        ipc.branchDiff(repoPath, defaultBranch, selected).catch(() => null),
      ]))
      const activity = (activityAll as BranchActivity[]).find(a => a.ref === selected) ?? null
      const normSelected = selected.replace(/^origin\//, '')
      const presenceEntries = presenceEntriesFrom(presenceFile)
      const branchPresence = presenceEntries.filter(e => e.branch.replace(/^origin\//, '') === normSelected)
      const branchPrs = (prs as PullRequest[]).filter(pr => pr.headBranch === normSelected && !pr.fromFork)
      const touchedFiles = new Set((diff?.files ?? []).map(f => f.path))
      const overlapWarnings = presenceEntries
        .filter(e => e.branch !== selected)
        .flatMap(e => e.modifiedFiles.filter(f => touchedFiles.has(f)).map(f => `⚠️ ${f} also modified on ${e.branch} (${e.name})`))
      setInsights(prev => ({
        ...prev,
        [selected]: {
          activity,
          locks: touchedFiles.size > 0 ? (locks as Lock[]).filter(l => touchedFiles.has(l.path)) : (locks as Lock[]),
          presence: branchPresence,
          prs: branchPrs,
          overlapWarnings,
          aheadOfMain: diff?.aheadCommits?.length ?? 0,
          behindMain: diff?.behindCommits?.length ?? 0,
        },
      }))
    })().catch(err => {
      setError(err instanceof Error ? err.message : String(err))
    })
  }, [selectedBranchName, repoPath, ghSlug, insights, opRun, defaultBranch])

  return (
    <div className="flex-1 w-full h-full flex flex-col overflow-hidden">

      {/* ── Stash/keep dialog ──────────────────────────────────────────── */}
      {switchConfirm && (
        <BranchStashDialog
          from={currentBranch}
          to={switchConfirm}
          onConfirm={stash => executeSwitchTo(switchConfirm, stash)}
          onCancel={() => setSwitchConfirm(null)}
        />
      )}

      {/* ── Create branch ──────────────────────────────────────────────── */}
      <div className="px-3 py-2 border-b border-lg-border shrink-0">
        <div className="flex items-center gap-2">
          <span className="shrink-0 text-[10px] font-mono uppercase tracking-widest text-lg-text-secondary">
            New branch
          </span>

          <input
            value={newName}
            onChange={e => setNewName(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && doCreate()}
            placeholder="branch-name"
            style={{ width: 220 }}
            className="shrink-0 h-7 bg-lg-bg-primary border border-lg-border rounded px-2 text-[11px] font-mono text-lg-text-primary placeholder:text-lg-text-secondary focus:outline-none focus:border-lg-accent transition-colors"
          />

          <span className="shrink-0 text-[10px] font-mono text-lg-text-secondary">from</span>

          <select
            value={createFrom}
            onChange={e => setCreateFrom(e.target.value)}
            title="Branch (or remote branch) the new branch starts from"
            style={{ maxWidth: 200 }}
            className="shrink-0 h-7 bg-lg-bg-primary border border-lg-border rounded pl-2 pr-1 text-[11px] font-mono text-lg-text-primary focus:outline-none focus:border-lg-accent transition-colors cursor-pointer"
          >
            <option value="">{currentBranch ? `${currentBranch} (current)` : 'HEAD (current)'}</option>
            {startPointGroups.map(group => (
              <optgroup key={group.label} label={group.label}>
                {group.names.map(name => <option key={name} value={name}>{name}</option>)}
              </optgroup>
            ))}
          </select>

          <ActionBtn
            onClick={doCreate}
            disabled={!newName.trim() || creating}
            disabledReason={!newName.trim() ? 'Enter a branch name first' : null}
            size="sm"
            style={{ height: 28, flexShrink: 0, fontFamily: 'var(--lg-font-mono)', fontSize: 10.5 }}
          >
            {creating ? '…' : '+ Create'}
          </ActionBtn>
        </div>
      </div>

      {/* ── Error banner ───────────────────────────────────────────────── */}
      {error && (
        <div className="px-3 py-1.5 text-[10px] font-mono text-lg-error bg-lg-error/10 border-b border-lg-border shrink-0 whitespace-pre-wrap">
          {error}
        </div>
      )}

      {/* ── Branch health ──────────────────────────────────────────────── */}
      {repoPath && (
        <BranchHealthCard repoPath={repoPath} onPreview={onMergePreview} />
      )}

      {/* ── Scrollable branch lists ─────────────────────────────────────── */}
      <div ref={splitWrapRef} className="flex-1 min-h-0 flex w-full h-full">
        <div className="min-w-0 overflow-y-auto h-full" style={{ width: `${splitPct}%` }}>
          {/* ── LOCAL ──────────────────────────────────────────────────────── */}
          <SectionHeader label="Local" count={localBranches.length} />

        {localBranches.length === 0 && (
          <div className="px-3 py-3 text-[10px] font-mono text-lg-text-secondary">No local branches</div>
        )}

        {localBranches.map(branch => {
          const isRenaming  = renamingBranch === branch.name
          const isBusy      = busy === branch.name
          const isPreviewed = selectedBranchName === branch.name
          return (
            <React.Fragment key={branch.name}>
              <div
                onContextMenu={e => openBranchMenu(e, branch, true)}
                onClick={() => { if (!isRenaming) setSelectedBranchName(branch.name) }}
                className={cn(
                  'group flex items-center gap-1.5 px-3 py-2 border-b border-lg-border/40 transition-colors min-w-0',
                  branch.current   ? 'bg-lg-bg-elevated cursor-default' :
                  isPreviewed      ? 'bg-lg-bg-elevated/80 cursor-pointer' :
                  'hover:bg-lg-bg-elevated/60 cursor-pointer'
                )}
              >
                {/* Current dot */}
                <span className={cn(
                  'shrink-0 w-1.5 h-1.5 rounded-full',
                  branch.current ? 'bg-lg-accent' : isPreviewed ? 'bg-lg-accent/50' : 'bg-lg-border group-hover:bg-lg-text-secondary'
                )} />

                {/* Name / rename */}
                <div className="flex-1 min-w-0">
                  {isRenaming ? (
                    <input
                      ref={renameInputRef}
                      value={renameValue}
                      onChange={e => setRenameValue(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter')  doRename(branch.name)
                        if (e.key === 'Escape') setRenamingBranch(null)
                      }}
                      onBlur={() => doRename(branch.name)}
                      className="w-full bg-lg-bg-primary border border-lg-accent rounded px-1 py-0 text-[11px] font-mono text-lg-text-primary focus:outline-none"
                    />
                  ) : (
                    <button
                      onClick={() => {
                        if (branch.current) return
                        setSelectedBranchName(branch.name)
                      }}
                      className={cn(
                        'w-full text-left text-xs font-mono truncate transition-colors',
                        branch.current  ? 'text-lg-accent font-semibold cursor-default' :
                        isPreviewed     ? 'text-lg-accent' :
                        'text-lg-text-primary hover:text-lg-accent cursor-pointer'
                      )}
                      title={branch.current ? 'Current branch' : `Preview "${branch.name}"`}
                    >
                      {branch.name}
                    </button>
                  )}

                  {(branch.ahead > 0 || branch.behind > 0) && !isRenaming && (
                    <div className="flex gap-1 mt-0.5">
                      <TrackPill n={branch.ahead}  dir="ahead" />
                      <TrackPill n={branch.behind} dir="behind" />
                    </div>
                  )}
                </div>

                {isBusy && (
                  <span className="shrink-0 text-[9px] font-mono text-lg-text-secondary animate-pulse">…</span>
                )}

                {!isBusy && !isRenaming && (
                  <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 pointer-events-none group-hover:pointer-events-auto transition-opacity shrink-0">
                    {ghSlug && (
                      <IconBtn title={prButtonTitle(branch.name)} onClick={() => openPR(branch.name)}>PR↗</IconBtn>
                    )}
                    {!branch.current && (
                      <IconBtn title={`Merge "${branch.name}" into ${currentBranch}`} onClick={() => onMergePreview(branch.name)}>
                        ↓merge
                      </IconBtn>
                    )}
                    <IconBtn title="Rename" onClick={() => startRename(branch)}>✎</IconBtn>
                    {!branch.current && (
                      <IconBtn title="Delete local branch" danger onClick={() => doDeleteLocal(branch)}>✕</IconBtn>
                    )}
                  </div>
                )}
              </div>

            </React.Fragment>
          )
        })}

        {/* ── ORIGIN (remote) ────────────────────────────────────────────── */}
        {remoteBranches.length > 0 && (
          <>
            <SectionHeader label="Origin" count={remoteBranches.length} />

            {remoteBranches.map(branch => {
              const isBusy = busy === branch.name
              return (
                <div
                  key={branch.name}
                  onContextMenu={e => openBranchMenu(e, branch, false)}
                  onClick={() => setSelectedBranchName(branch.name)}
                  className={cn("group flex items-center gap-1.5 px-3 py-2 border-b border-lg-border/40 hover:bg-lg-bg-elevated/40 transition-colors min-w-0", selectedBranchName === branch.name && "bg-lg-bg-elevated/70")}
                >
                  {/* Remote indicator */}
                  <span className="shrink-0 text-[9px] font-mono text-lg-text-secondary/50 leading-none">
                    ⇡
                  </span>

                  {/* Name + local indicator */}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className="text-xs font-mono text-lg-text-secondary truncate"
                        title={branch.name}
                      >
                        {branch.displayName}
                      </span>
                      {branch.hasLocal && (
                        <span className="shrink-0 text-[9px] font-mono text-lg-success/70" title="Local branch exists">
                          ✓ local
                        </span>
                      )}
                    </div>
                    <div className="text-[9px] font-mono text-lg-text-secondary/40 mt-0.5">
                      {branch.remoteName}/{branch.displayName}
                    </div>
                  </div>

                  {isBusy && (
                    <span className="shrink-0 text-[9px] font-mono text-lg-text-secondary animate-pulse">…</span>
                  )}

                  {!isBusy && (
                    <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 pointer-events-none group-hover:pointer-events-auto transition-opacity shrink-0">
                      {ghSlug && (
                        <IconBtn title={prButtonTitle(branch.displayName)} onClick={() => openPR(branch.displayName)}>PR↗</IconBtn>
                      )}
                      {!branch.hasLocal && (
                        <IconBtn
                          title={`Checkout "${branch.displayName}" (creates local tracking branch)`}
                          onClick={() => doCheckoutRemote(branch)}
                        >
                          checkout
                        </IconBtn>
                      )}
                      {branch.hasLocal && (
                        <IconBtn
                          title={`Switch to local "${branch.displayName}"`}
                          onClick={() => {
                            const local = localBranches.find(b => b.name === branch.displayName)
                            if (local) doCheckoutLocal(local)
                          }}
                        >
                          switch
                        </IconBtn>
                      )}
                      <IconBtn
                        title={`Delete remote branch "${branch.name}"`}
                        danger
                        onClick={() => doDeleteRemote(branch)}
                      >
                        ✕
                      </IconBtn>
                    </div>
                  )}
                </div>
              )
            })}
          </>
        )}

        {remoteBranches.length === 0 && (
          <>
            <SectionHeader label="Origin" count={0} />
            <div className="px-3 py-3 text-[10px] font-mono text-lg-text-secondary">
              No remote branches — fetch to update
            </div>
          </>
        )}

        </div>
        <div
          onMouseDown={startSplitDrag}
          className="w-1.5 cursor-col-resize bg-lg-border/80 hover:bg-lg-accent/60 transition-colors"
          title="Drag to resize panels"
        />
        <div className="min-w-0 overflow-y-auto bg-lg-bg-primary/40 flex-1 h-full">
          {!selectedBranch && (
            <div className="px-5 py-6 text-[11px] font-mono text-lg-text-secondary">
              Select any local or remote branch to view health, lock activity, presence, risk, and divergence details.
            </div>
          )}
          {selectedBranch && (
            <div className="min-h-full">
              <div className="px-4 py-2 border-b border-lg-border text-[10px] font-mono uppercase tracking-wider text-lg-text-secondary">
                Branch Insights · {selectedBranch.name}
              </div>
              <BranchStatusPanel branch={selectedBranch} insights={insights[selectedBranch.name]} />
              <BranchDiffPreview
                repoPath={repoPath!}
                base={currentBranch}
                compare={selectedBranch.name}
                onSwitch={() => doCheckoutLocal(selectedBranch)}
                onClose={() => setSelectedBranchName(null)}
              />
            </div>
          )}
        </div>
      </div>


      {ctxMenu && (
        <div
          className="fixed z-50 w-44 rounded-md border border-lg-border bg-lg-bg-elevated shadow-2xl py-1 text-xs font-mono"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onClick={e => e.stopPropagation()}
        >
          <button className="w-full text-left px-3 py-1.5 hover:bg-lg-bg-secondary" onClick={() => { void navigator.clipboard.writeText(ctxMenu.branch.name); setCtxMenu(null) }}>Copy branch name</button>
          <button className="w-full text-left px-3 py-1.5 hover:bg-lg-bg-secondary disabled:opacity-40" disabled={ctxMenu.branch.current || Boolean(busy)} onClick={() => { if (ctxMenu.branch.isRemote) doCheckoutRemote(ctxMenu.branch); else doCheckoutLocal(ctxMenu.branch) }}>Switch to branch</button>
          <button className="w-full text-left px-3 py-1.5 hover:bg-lg-bg-secondary" onClick={() => { setSelectedBranchName(ctxMenu.branch.name); setCtxMenu(null) }}>Compare to branch</button>
          {!ctxMenu.branch.current && (
            <button className="w-full text-left px-3 py-1.5 hover:bg-lg-bg-secondary" onClick={() => { onMergePreview(ctxMenu.branch.name); setCtxMenu(null) }}>Merge into current branch…</button>
          )}
          <button className="w-full text-left px-3 py-1.5 hover:bg-lg-bg-secondary" onClick={() => openCompareOnGitHub(ctxMenu.branch.displayName)}>Compare on GitHub</button>
          <button className="w-full text-left px-3 py-1.5 hover:bg-lg-bg-secondary" onClick={() => openBranchOnGitHub(ctxMenu.branch.displayName)}>View branch on GitHub</button>
          <button className="w-full text-left px-3 py-1.5 hover:bg-lg-bg-secondary" onClick={() => handleContextCreatePR(ctxMenu.branch.displayName)}>{branchPR(ctxMenu.branch.displayName) ? 'Edit pull request' : 'Create pull request'}</button>
        </div>
      )}

      {/* ── Footer ─────────────────────────────────────────────────────── */}
      <div className="px-3 py-2 border-t border-lg-border shrink-0">
        <ActionBtn
          onClick={doUpdateFromMain}
          disabled={updatingMain}
          size="sm"
          style={{ width: '100%', height: 28, fontSize: 10, fontFamily: 'var(--lg-font-mono)' }}
        >
          {updatingMain ? 'Updating…' : `↓ Update from ${defaultBranch}`}
        </ActionBtn>
      </div>
    </div>
  )
}

function IconBtn({
  children, onClick, title, danger,
}: {
  children: React.ReactNode
  onClick: () => void
  title?: string
  danger?: boolean
}) {
  return (
    <ActionBtn
      onClick={(e) => { e.stopPropagation(); onClick() }}
      title={title}
      color={danger ? '#e84545' : undefined}
      size="sm"
      style={{ height: 20, paddingLeft: 6, paddingRight: 6, fontSize: 9, fontFamily: 'var(--lg-font-mono)' }}
    >
      {children}
    </ActionBtn>
  )
}

// ── Stash / keep dialog ────────────────────────────────────────────────────────

function BranchStashDialog({ from, to, onConfirm, onCancel }: {
  from: string; to: string
  onConfirm: (stash: boolean) => void
  onCancel: () => void
}) {
  const [stash, setStash] = React.useState(true)
  const modal = useDialogOverlayDismiss(onCancel, true, 'Uncommitted changes')
  return (
    <div {...modal} className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-sm">
      <div className="bg-lg-bg-elevated border border-lg-border rounded-lg shadow-2xl w-80 p-5" style={{ animation: 'slide-down 0.16s ease both' }}>
        <div className="text-sm font-semibold text-lg-text-primary mb-2">Uncommitted Changes</div>
        <div className="text-xs text-lg-text-secondary mb-4 leading-relaxed">
          You have uncommitted changes. What should happen to them when switching from{' '}
          <span className="font-mono text-[#f5a832]">{from}</span> to{' '}
          <span className="font-mono text-lg-accent">{to}</span>?
        </div>

        <div className="border border-lg-border rounded-md overflow-hidden mb-4">
          {[
            { value: false, label: 'Bring changes over', desc: 'Carry changes to the new branch' },
            { value: true,  label: 'Stash changes',      desc: 'Stash changes, switch cleanly' },
          ].map(opt => (
            <label
              key={String(opt.value)}
              className={cn(
                'flex items-start gap-2.5 px-3 py-2.5 cursor-pointer transition-colors',
                opt.value ? '' : 'border-b border-lg-border',
                stash === opt.value ? 'bg-lg-accent/5' : 'hover:bg-white/[0.03]'
              )}
            >
              <input
                type="radio"
                checked={stash === opt.value}
                onChange={() => setStash(opt.value)}
                className="mt-0.5 accent-lg-accent cursor-pointer"
              />
              <div>
                <div className="text-xs font-medium text-lg-text-primary">{opt.label}</div>
                <div className="text-[10px] text-lg-text-secondary mt-0.5">{opt.desc}</div>
              </div>
            </label>
          ))}
        </div>

        <div className="flex justify-end gap-2">
          <ActionBtn onClick={onCancel} size="sm" style={{ height: 28, paddingLeft: 12, paddingRight: 12, fontSize: 12 }}>
            Cancel
          </ActionBtn>
          <ActionBtn onClick={() => onConfirm(stash)} size="sm" style={{ height: 28, paddingLeft: 12, paddingRight: 12, fontSize: 12, fontWeight: 600 }}>
            Switch Branch
          </ActionBtn>
        </div>
      </div>
    </div>
  )
}

function relTime(iso?: string) {
  if (!iso) return 'unknown'
  const ms = Date.now() - new Date(iso).getTime()
  const h = Math.floor(ms / 3600000)
  if (h < 1) return `${Math.max(1, Math.floor(ms / 60000))}m ago`
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

function BranchStatusPanel({ branch, insights }: { branch: BranchInfo; insights?: BranchInsights }) {
  const ahead = insights?.aheadOfMain ?? 0
  const behind = insights?.behindMain ?? 0
  const health = behind === 0 && ahead === 0 ? '🟢 Up-to-date with main'
    : behind > 0 ? `🟡 Behind main (${behind} commits missing from this branch)`
    : `🔵 Ahead of main (${ahead} commits on this branch not in main)`
  const hasConflictRisk = (insights?.overlapWarnings.length ?? 0) > 0
  const safeMerge = branch.behind === 0 && !hasConflictRisk && (insights?.locks.length ?? 0) === 0
  return (
    <div className="px-3 py-2 border-b border-lg-border bg-lg-bg-primary/70 text-[10px] font-mono space-y-1">
      <div className="text-lg-text-primary">{health}</div>
      {hasConflictRisk && <div className="text-lg-warning">🔴 Conflicts detected</div>}
      <div className="text-lg-text-secondary">Locks affecting this branch: {insights?.locks.length ?? 0}</div>
      {(insights?.locks.length ?? 0) > 0 && (
        <div className="space-y-0.5 text-lg-text-secondary/90">
          {insights!.locks.slice(0, 4).map(l => <div key={l.id}>• {l.path} — {l.owner.name} ({relTime(l.lockedAt)})</div>)}
        </div>
      )}
      <div className="text-lg-text-secondary">Presence: {(insights?.presence.length ?? 0) === 0 ? 'no active users' : `${insights?.presence.length} user(s)`}</div>
      {(insights?.presence.length ?? 0) > 0 && <div>👥 {insights!.presence.map(p => `${p.name} (${p.lastSeen ? relTime(p.lastSeen) : 'active'})`).join(', ')}</div>}
      {insights?.activity && <div className="text-lg-text-secondary">Last commit: “{insights.activity.message}” — {insights.activity.author} ({relTime(insights.activity.date)})</div>}
      <div className="text-lg-text-secondary">PR status: {insights?.prs?.length ? `#${insights.prs[0].number} open` : 'none'}</div>
      <div className={safeMerge ? 'text-lg-success' : 'text-lg-warning'}>
        Safe to merge: {behind === 0 ? 'up-to-date with main ✅' : `needs ${behind} main commit(s) ❌`} · {hasConflictRisk ? 'overlaps/conflicts present ❌' : 'no overlaps/conflicts ✅'} · {(insights?.locks.length ?? 0) === 0 ? 'no locks ✅' : 'locks present ❌'}
      </div>
      {insights?.overlapWarnings.slice(0, 3).map(w => <div key={w} className="text-lg-warning">{w}</div>)}
      <div className="text-[9px] text-lg-text-secondary/60 leading-tight truncate" title={`main → ${branch.name}`}>
        graph: main ↘ {branch.name}
      </div>
    </div>
  )
}

// ── Branch diff preview panel ──────────────────────────────────────────────────

function BranchDiffPreview({ repoPath, base, compare, onSwitch, onClose }: {
  repoPath: string; base: string; compare: string
  onSwitch: () => void; onClose: () => void
}) {
  const [diff, setDiff]       = useState<BranchDiffSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError]     = useState<string | null>(null)
  const [showAllFiles, setShowAllFiles]       = useState(false)
  const [showAheadLog, setShowAheadLog]       = useState(false)
  const [showBehindLog, setShowBehindLog]     = useState(false)

  useEffect(() => {
    setLoading(true); setError(null); setDiff(null)
    ipc.branchDiff(repoPath, base, compare)
      .then(setDiff)
      .catch(e => setError(String(e)))
      .finally(() => setLoading(false))
  }, [repoPath, base, compare])

  const statusColor = (s: string) =>
    s === 'A' ? '#2dbd6e' : s === 'D' ? '#e84040' : s === 'R' || s === 'C' ? '#a27ef0' : '#f5a832'
  const statusLabel = (s: string) =>
    s === 'A' ? 'A' : s === 'D' ? 'D' : s === 'R' ? 'R' : s === 'C' ? 'C' : 'M'
  const fmt = (n: number) => n.toLocaleString()

  const FILES_LIMIT = 8

  return (
    <div className="border-b border-lg-border bg-lg-bg-primary/60">
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-2 border-b border-lg-border/60">
        <span className="text-[10px] font-mono text-lg-text-secondary uppercase tracking-wider">
          {base} ↔ {compare}
        </span>
        <div className="flex items-center gap-1.5">
          <ActionBtn onClick={onSwitch} size="sm" style={{ height: 20, paddingLeft: 8, paddingRight: 8, fontSize: 9, fontFamily: 'var(--lg-font-mono)' }}>
            → switch
          </ActionBtn>
          <button onClick={onClose} className="text-lg-text-secondary/50 hover:text-lg-text-secondary text-xs leading-none px-1">✕</button>
        </div>
      </div>

      {loading && (
        <div className="px-3 py-3 text-[10px] font-mono text-lg-text-secondary animate-pulse">Loading diff…</div>
      )}

      {error && (
        <div className="px-3 py-2 text-[10px] font-mono text-lg-error">{error}</div>
      )}

      {diff && (
        <div className="px-3 py-2 space-y-2.5">

          {/* Commit counts */}
          <div className="flex gap-2">
            <button
              onClick={() => setShowAheadLog(v => !v)}
              disabled={diff.aheadCommits.length === 0}
              className={cn(
                'flex-1 flex items-center justify-center gap-1.5 py-1.5 rounded border text-[10px] font-mono transition-colors',
                diff.aheadCommits.length > 0
                  ? 'border-lg-success/30 text-lg-success bg-lg-success/5 hover:bg-lg-success/10 cursor-pointer'
                  : 'border-lg-border text-lg-text-secondary/40 cursor-default'
              )}
            >
              <span>↑ {diff.aheadCommits.length} ahead</span>
            </button>
            <button
              onClick={() => setShowBehindLog(v => !v)}
              disabled={diff.behindCommits.length === 0}
              className={cn(
                'flex-1 flex items-center justify-center gap-1.5 py-1.5 rounded border text-[10px] font-mono transition-colors',
                diff.behindCommits.length > 0
                  ? 'border-lg-warning/30 text-lg-warning bg-lg-warning/5 hover:bg-lg-warning/10 cursor-pointer'
                  : 'border-lg-border text-lg-text-secondary/40 cursor-default'
              )}
            >
              <span>↓ {diff.behindCommits.length} behind</span>
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div className="text-[9px] font-mono text-lg-text-secondary/70">Ahead = commits in {compare} that are not in {base}.</div>
            <div className="text-[9px] font-mono text-lg-text-secondary/70">Behind = commits in {base} that are not in {compare} yet.</div>
          </div>

          {/* Ahead commits */}
          {showAheadLog && diff.aheadCommits.length > 0 && (
            <div className="space-y-0.5">
              {diff.aheadCommits.slice(0, 10).map(c => (
                <div key={c.hash} className="flex items-start gap-1.5 py-0.5">
                  <span className="shrink-0 px-1 rounded text-[9px] font-mono leading-4 text-lg-success bg-lg-success/15">ahead</span>
                  <span className="font-mono text-[9px] text-lg-text-secondary/50 shrink-0 mt-0.5">{c.hash.slice(0,6)}</span>
                  <span className="text-[10px] text-lg-text-primary truncate">{c.message}</span>
                </div>
              ))}
              {diff.aheadCommits.length > 10 && (
                <div className="text-[9px] font-mono text-lg-text-secondary/50">+{diff.aheadCommits.length - 10} more</div>
              )}
            </div>
          )}

          {/* Behind commits */}
          {showBehindLog && diff.behindCommits.length > 0 && (
            <div className="space-y-0.5">
              {diff.behindCommits.slice(0, 10).map(c => (
                <div key={c.hash} className="flex items-start gap-1.5 py-0.5">
                  <span className="shrink-0 px-1 rounded text-[9px] font-mono leading-4 text-lg-warning bg-lg-warning/15">behind</span>
                  <span className="font-mono text-[9px] text-lg-text-secondary/50 shrink-0 mt-0.5">{c.hash.slice(0,6)}</span>
                  <span className="text-[10px] text-lg-text-primary truncate">{c.message}</span>
                </div>
              ))}
              {diff.behindCommits.length > 10 && (
                <div className="text-[9px] font-mono text-lg-text-secondary/50">+{diff.behindCommits.length - 10} more</div>
              )}
            </div>
          )}

          {/* File change summary */}
          {diff.files.length > 0 && (
            <div>
              {/* Totals bar */}
              <div className="flex items-center justify-between mb-1">
                <span className="text-[9px] font-mono text-lg-text-secondary uppercase tracking-wider">
                  {diff.files.length} file{diff.files.length !== 1 ? 's' : ''} changed
                </span>
                <span className="text-[9px] font-mono">
                  <span className="text-lg-success">+{fmt(diff.totalAdditions)}</span>
                  <span className="text-lg-text-secondary/40 mx-0.5">/</span>
                  <span className="text-lg-error">-{fmt(diff.totalDeletions)}</span>
                </span>
              </div>

              {/* File list */}
              <div className="space-y-px">
                {(showAllFiles ? diff.files : diff.files.slice(0, FILES_LIMIT)).map(f => (
                  <div key={f.path} className="flex items-center gap-1.5 py-0.5">
                    <span
                      className="shrink-0 w-3.5 text-center text-[9px] font-mono font-bold"
                      style={{ color: statusColor(f.status) }}
                    >
                      {statusLabel(f.status)}
                    </span>
                    <FilePathText path={f.path} className="flex-1 text-[10px] font-mono text-lg-text-secondary truncate" />
                    <span className="shrink-0 text-[9px] font-mono text-lg-success">+{f.additions}</span>
                    <span className="shrink-0 text-[9px] font-mono text-lg-error">-{f.deletions}</span>
                  </div>
                ))}
              </div>

              {diff.files.length > FILES_LIMIT && (
                <button
                  onClick={() => setShowAllFiles(v => !v)}
                  className="mt-1 text-[9px] font-mono text-lg-text-secondary/60 hover:text-lg-text-secondary transition-colors"
                >
                  {showAllFiles ? '↑ show less' : `↓ ${diff.files.length - FILES_LIMIT} more files`}
                </button>
              )}
            </div>
          )}

          {diff.files.length === 0 && diff.aheadCommits.length === 0 && diff.behindCommits.length === 0 && (
            <div className="text-[10px] font-mono text-lg-text-secondary/50 py-1">Branches are identical</div>
          )}
        </div>
      )}
    </div>
  )
}
