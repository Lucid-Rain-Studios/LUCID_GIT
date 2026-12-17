import { isGitHubLockOwner } from '../../../electron/util/github-login'
import { isModalOpen } from '@/lib/useDialogOverlayDismiss'
import { useRepoStore } from '@/stores/repoStore'
import { createStageGuard } from '@/lib/staging'
import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react'
import { FileStatus, Lock, ipc } from '@/ipc'
import { useOperationStore } from '@/stores/operationStore'
import { FileRow } from './FileRow'
import { AppCheckbox } from '@/components/ui/AppCheckbox'
import { useDialogStore } from '@/stores/dialogStore'
import { useLockStore } from '@/stores/lockStore'
import { useAuthStore } from '@/stores/authStore'
import { ActionBtn as SharedActionBtn } from '@/components/ui/ActionBtn'
import { HunkStagingDialog } from './HunkStagingDialog'

// ── Content Browser tree types ────────────────────────────────────────────────

interface FolderNode {
  name: string
  fullPath: string
  children: Map<string, FolderNode>
  count: number
  files: FileStatus[]
}

type FlatRow =
  | { type: 'folder'; folder: FolderNode; depth: number; collapsed: boolean }
  | { type: 'file'; file: FileStatus; depth: number }

function buildTree(files: FileStatus[]): FolderNode {
  const root: FolderNode = { name: '', fullPath: '', children: new Map(), count: 0, files: [] }
  for (const file of files) {
    const parts = file.path.replace(/\\/g, '/').split('/')
    let node = root
    node.count++
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]
      let child = node.children.get(seg)
      if (!child) {
        child = { name: seg, fullPath: node.fullPath ? `${node.fullPath}/${seg}` : seg, children: new Map(), count: 0, files: [] }
        node.children.set(seg, child)
      }
      node = child
      node.count++
    }
    node.files.push(file)
  }
  return root
}

function flattenTree(node: FolderNode, depth: number, collapsed: Set<string>, rows: FlatRow[] = []): FlatRow[] {
  for (const child of node.children.values()) {
    const isCollapsed = collapsed.has(child.fullPath)
    rows.push({ type: 'folder', folder: child, depth, collapsed: isCollapsed })
    if (!isCollapsed) flattenTree(child, depth + 1, collapsed, rows)
  }
  for (const file of node.files) rows.push({ type: 'file', file, depth })
  return rows
}

interface FolderSelection {
  eligible: number
  selected: number
}

function summarizeFolderSelection(
  folder: FolderNode,
  selectedPaths: Set<string>,
  canStage: (path: string) => boolean,
  summaries: Map<FolderNode, FolderSelection>,
): FolderSelection {
  let eligible = 0
  let selected = 0
  for (const file of folder.files) {
    if (!canStage(file.path)) continue
    eligible++
    if (selectedPaths.has(file.path)) selected++
  }
  for (const child of folder.children.values()) {
    const counts = summarizeFolderSelection(child, selectedPaths, canStage, summaries)
    eligible += counts.eligible
    selected += counts.selected
  }
  const summary = { eligible, selected }
  summaries.set(folder, summary)
  return summary
}

function FolderIcon({ open }: { open: boolean }) {
  return (
    <svg width="14" height="12" viewBox="0 0 14 12" fill="none" style={{ flexShrink: 0 }}>
      <path
        d="M0.5 3h4.8l0.9 1.5h7.3v6.5H0.5V3z"
        fill={open ? 'rgba(245,168,50,0.22)' : 'rgba(245,168,50,0.1)'}
        stroke="#f5a832" strokeWidth="0.9" strokeLinejoin="round"
      />
      {open && <path d="M0.5 5h13" stroke="rgba(245,168,50,0.4)" strokeWidth="0.7" />}
    </svg>
  )
}

function FolderRow({ folder, depth, collapsed, onToggle, selection, onToggleSelection }: {
  folder: FolderNode
  depth: number
  collapsed: boolean
  onToggle: () => void
  selection?: FolderSelection
  onToggleSelection: (checked: boolean) => void
}) {
  const [hover, setHover] = useState(false)
  return (
    <div
      onClick={onToggle}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: 'flex', alignItems: 'center', gap: 5,
        height: 28, paddingLeft: 10 + depth * 14, paddingRight: 10,
        background: hover ? '#181d2e' : 'transparent',
        borderBottom: '1px solid #181d2e',
        cursor: 'pointer', userSelect: 'none',
      }}
    >
      <svg width="8" height="8" viewBox="0 0 8 8" fill="none" style={{
        transition: 'transform 0.1s', transform: collapsed ? 'rotate(-90deg)' : 'none', flexShrink: 0,
      }}>
        <path d="M1 2.5L4 5.5L7 2.5" stroke="#4e5870" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {selection && (
        <AppCheckbox
          label={`Select changed files in ${folder.fullPath}`}
          color="#f5a832"
          checked={selection.eligible > 0 && selection.selected === selection.eligible}
          indeterminate={selection.selected > 0 && selection.selected < selection.eligible}
          disabled={selection.eligible === 0}
          onChange={onToggleSelection}
        />
      )}
      <FolderIcon open={!collapsed} />
      <span style={{
        fontFamily: 'var(--lg-font-ui)', fontSize: 12, color: '#c4cad8',
        flex: 1, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>{folder.name}</span>
      <span style={{
        fontFamily: 'var(--lg-font-mono)', fontSize: 10, color: '#4e5870',
        background: '#1a2030', borderRadius: 8, padding: '1px 5px', flexShrink: 0,
      }}>{folder.count}</span>
    </div>
  )
}

interface FileTreeProps {
  files: FileStatus[]
  repoPath: string
  selectedPath: string | null
  locks: Lock[]
  currentUserName: string | null
  isLoading: boolean
  onSelect: (file: FileStatus) => void
  onRefresh: () => void
  deferredStagePaths?: Set<string>
  onToggleDeferredStagePath?: (path: string) => void
  onSetDeferredStagePaths?: (paths: string[]) => void
  onBlameDeps?: (file: FileStatus) => void
}


function SectionHeader({
  label,
  count,
  allChecked,
  onToggleAll,
  color,
}: {
  label: string
  count: number
  allChecked: boolean
  onToggleAll: () => void
  color: string
}) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 8,
      height: 26, padding: '0 10px',
      background: '#131a2b', borderTop: '1px solid #252d42', borderBottom: '1px solid #252d42',
    }}>
      <SectionCheckbox allChecked={allChecked} onToggle={onToggleAll} color={color} />
      <span style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 11, color: '#8b94b0', textTransform: 'uppercase', letterSpacing: 0.5, flex: 1 }}>
        {label}
      </span>
      <span style={{ fontFamily: 'var(--lg-font-mono)', fontSize: 10, color: '#4e5870' }}>{count}</span>
    </div>
  )
}
function SectionCheckbox({ allChecked, onToggle, color }: {
  allChecked: boolean
  onToggle: () => void
  color: string
}) {
  return (
    <AppCheckbox checked={allChecked} onChange={onToggle} color={color} showHoverDash />
  )
}

export function FileTree({
  files, repoPath, selectedPath, locks, currentUserName, isLoading, onSelect, onRefresh,
  deferredStagePaths, onToggleDeferredStagePath, onSetDeferredStagePaths, onBlameDeps,
}: FileTreeProps) {
  const statusError = useRepoStore(s => s.error)
  const isDeferredStaging = Boolean(deferredStagePaths && onToggleDeferredStagePath && onSetDeferredStagePaths)
  const staged = useMemo(() => isDeferredStaging ? files : files.filter(f => f.staged), [files, isDeferredStaging])
  const unstaged = useMemo(() => isDeferredStaging ? [] : files.filter(f => f.workingStatus !== ' ' && f.workingStatus !== '').map(f => ({ ...f, staged: false })), [files, isDeferredStaging])
  const [busy, setBusy] = useState(false)
  const dialog = useDialogStore()
  const [treeMode, setTreeMode] = useState(false)
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(new Set())
  const [hunkTarget, setHunkTarget] = useState<{ path: string; reverse: boolean } | null>(null)
  const opRun = useOperationStore(s => s.run)

  // Discard All aborts a half-finished merge rather than unpicking its files
  // one by one, so the button has to say which of the two it is about to do.
  // Offering "Discard all changes" over thirteen thousand merge-staged files
  // is what sent a user into an hour of waiting for the wrong operation.
  const [mergeBranch, setMergeBranch] = useState<string | null>(null)
  // Keyed on what a merge changes, not the array: every refresh yields a new
  // array, and each lookup costs several git processes on a large repository.
  const hasUnmerged = files.some(file => file.indexStatus === 'U' || file.workingStatus === 'U' || (file.indexStatus === 'A' && file.workingStatus === 'A') || (file.indexStatus === 'D' && file.workingStatus === 'D'))
  const mergeKey = `${files.length}:${hasUnmerged}`
  useEffect(() => {
    let cancelled = false
    if (!repoPath) { setMergeBranch(null); return }
    ipc.mergeInProgress(repoPath)
      .then(m => { if (!cancelled) setMergeBranch(m ? (m.mergedBranch || 'the merge') : null) })
      .catch(() => { if (!cancelled) setMergeBranch(null) })
    return () => { cancelled = true }
    // A merge starting or ending moves the changed-file count or the
    // unmerged state.
  }, [repoPath, mergeKey])
  const unlockFiles = useLockStore(s => s.unlockFiles)
  const { accounts, currentAccountId } = useAuthStore()
  const currentLogin = accounts.find(a => a.userId === currentAccountId)?.login ?? null
  const canStage = useMemo(() => createStageGuard(locks, currentLogin), [locks, currentLogin])
  const canSelectAllDeferredStagePaths = isDeferredStaging
    && files.some(file => canStage(file.path) && !deferredStagePaths?.has(file.path))
  // Added includes staged additions and files never added to the index.
  const isAddedFile = (file: FileStatus) => file.indexStatus === 'A' || file.indexStatus === 'C' || file.indexStatus === '?' || file.workingStatus === '?'
  const addedFiles = files.filter(isAddedFile)
  const changedFiles = files.filter(file => !isAddedFile(file))

  // ── Multi-select state ─────────────────────────────────────────────────────
  const [multiPaths, setMultiPaths]         = useState<Set<string>>(new Set())
  const [lastClickedKey, setLastClickedKey] = useState<string | null>(null)
  const [multiCtx, setMultiCtx]             = useState<{ x: number; y: number } | null>(null)
  const multiCtxRef                          = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!multiCtx) return
    const handler = (e: MouseEvent) => {
      if (multiCtxRef.current && !multiCtxRef.current.contains(e.target as Node)) setMultiCtx(null)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [multiCtx])

  useEffect(() => {
    if (multiPaths.size === 0) return
    const handler = (e: KeyboardEvent) => {
      if (isModalOpen()) return
      if (e.key === 'Escape') setMultiPaths(new Set()) }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [multiPaths.size])

  // Stable key per file row (staged and unstaged can have the same path)
  const pathKey = (file: FileStatus) => `${file.staged ? 's' : 'u'}:${file.path}`

  const tree = useMemo(() => treeMode ? buildTree(isDeferredStaging ? staged : files) : null,
    [treeMode, files, staged, isDeferredStaging])
  const treeRows = useMemo(() => tree ? flattenTree(tree, 0, collapsedFolders) : [], [tree, collapsedFolders])
  const allFlatFiles = useMemo(() => treeMode
    ? treeRows.flatMap(row => row.type === 'file' ? [row.file] : [])
    : [...staged, ...unstaged], [treeMode, treeRows, staged, unstaged])

  useEffect(() => {
    setMultiPaths(new Set())
    setLastClickedKey(null)
    setMultiCtx(null)
  }, [repoPath])

  useEffect(() => {
    const visible = new Set(allFlatFiles.map(pathKey))
    setMultiPaths(previous => {
      const next = new Set([...previous].filter(key => visible.has(key)))
      return next.size === previous.size ? previous : next
    })
    if (lastClickedKey && !visible.has(lastClickedKey)) setLastClickedKey(null)
    setMultiCtx(null)
  }, [allFlatFiles, lastClickedKey])

  const handleFileClick = useCallback((file: FileStatus, e: React.MouseEvent) => {
    const key = pathKey(file)
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault()
      const next = new Set(multiPaths)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      setMultiPaths(next)
      setLastClickedKey(key)
    } else if (e.shiftKey && lastClickedKey) {
      e.preventDefault()
      const keys = allFlatFiles.map(pathKey)
      const i1 = keys.indexOf(lastClickedKey)
      const i2 = keys.indexOf(key)
      if (i1 >= 0 && i2 >= 0) {
        const [lo, hi] = i1 < i2 ? [i1, i2] : [i2, i1]
        setMultiPaths(new Set(keys.slice(lo, hi + 1)))
      }
    } else {
      setMultiPaths(new Set([key]))
      setLastClickedKey(key)
      onSelect(file)
    }
  }, [multiPaths, lastClickedKey, allFlatFiles, onSelect])

  const lockMap = useMemo(() => {
    const map = new Map<string, Lock>()
    for (const lock of locks) map.set(lock.path.replace(/\\/g, '/'), lock)
    return map
  }, [locks])

  const lockFor = (file: FileStatus): Lock | null => lockMap.get(file.path.replace(/\\/g, '/')) ?? null
  const unlockDiscarded = async (discarded: FileStatus[]) => {
    if (!currentLogin) return
    const targets = discarded.flatMap(file => {
      const lock = lockFor(file)
      return lock && isGitHubLockOwner(lock, currentLogin) ? [{ filePath: file.path, lockId: lock.id }] : []
    })
    if (!targets.length) return
    const result = await unlockFiles(repoPath, targets)
    if (result.failed.length || result.refreshError) {
      throw new Error('Changes were discarded, but unlocking needs attention: ' +
        [result.refreshError, ...result.failed.map(item => `${item.filePath}: ${item.error}`)].filter(Boolean).join('\n'))
    }
  }
  const folderSelections = useMemo(() => {
    const summaries = new Map<FolderNode, FolderSelection>()
    if (tree && isDeferredStaging && deferredStagePaths) {
      summarizeFolderSelection(tree, deferredStagePaths, canStage, summaries)
    }
    return summaries
  }, [tree, isDeferredStaging, deferredStagePaths, canStage])

  const selectFolder = (folder: FolderNode, checked: boolean) => {
    const next = new Set(deferredStagePaths)
    const folders = [folder]
    for (const current of folders) {
      for (const child of current.children.values()) folders.push(child)
      for (const file of current.files) {
        if (!canStage(file.path)) continue
        if (checked) next.add(file.path)
        else next.delete(file.path)
      }
    }
    onSetDeferredStagePaths?.([...next])
  }

  const isCommitSelected = (file: FileStatus) => deferredStagePaths?.has(file.path) ?? file.staged
  const toggleCommitSelected = (file: FileStatus) => {
    if (isDeferredStaging && canStage(file.path)) onToggleDeferredStagePath?.(file.path)
  }

  const toggleFolder = (path: string) =>
    setCollapsedFolders(prev => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path); else next.add(path)
      return next
    })

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(true)
    let succeeded = false
    try { await opRun(label, fn); succeeded = true } catch (e) { alert(String(e)) } finally { setBusy(false) }
    onRefresh()
    return succeeded
  }

  // Bulk action helpers
  const multiSelected = allFlatFiles.filter(f => multiPaths.has(pathKey(f)))
  const multiUnstaged = multiSelected.filter(f => !f.staged)
  const stageable = unstaged.filter(f => canStage(f.path))
  const multiStageable = multiUnstaged.filter(f => canStage(f.path))
  const multiStaged   = multiSelected.filter(f => f.staged)
  const selectedFileCount = new Set(multiSelected.map(file => file.path)).size
  const stashStagedOnly = multiStaged.length > 0
  const stashFiles = stashStagedOnly ? multiStaged : multiSelected
  const discardLabel = `Discard all edits in ${selectedFileCount} file${selectedFileCount === 1 ? '' : 's'}`

  const handleMultiBulkStage = async () => {
    setMultiCtx(null)
    if (multiUnstaged.length === 0) return
    await run(`Staging ${multiUnstaged.length} files…`, () => ipc.stage(repoPath, multiStageable.map(f => f.path)))
    setMultiPaths(new Set())
  }

  const handleMultiBulkUnstage = async () => {
    setMultiCtx(null)
    if (multiStaged.length === 0) return
    await run(`Unstaging ${multiStaged.length} files…`, () => ipc.unstage(repoPath, multiStaged.map(f => f.path)))
    setMultiPaths(new Set())
  }

  const handleMultiBulkDiscard = async () => {
    setMultiCtx(null)
    if (busy || mergeBranch || multiSelected.length === 0) return
    const candidates = [...new Map(multiSelected.map(file => [file.path, file])).values()]
    const ok = await dialog.confirm({
      title: discardLabel,
      message: `Remove all staged and unstaged edits in ${selectedFileCount} selected file${selectedFileCount === 1 ? '' : 's'}?`,
      detail: 'Tracked files return to their last committed state. Selected new files are deleted from disk. Selected renames are undone. This cannot be undone.',
      confirmLabel: 'Discard', danger: true,
    })
    if (!ok) return
    const succeeded = await run(`Discarding ${candidates.length} files…`, async () => {
      await discardCandidates(candidates)
      // Release my locks for files explicitly discarded from multi-select.
      await unlockDiscarded(candidates)
    })
    if (succeeded) setMultiPaths(new Set())
  }

  const discardCandidates = async (candidates: FileStatus[]) => {
    const added = candidates.filter(isAddedFile)
    const changed = candidates.filter(file => !isAddedFile(file))
    const renames = changed.filter(file => file.indexStatus === 'R' && file.originalPath)
    const unstagePaths = [...added.filter(file => file.indexStatus === 'A' || file.indexStatus === 'C').map(file => file.path),
      ...renames.flatMap(file => [file.path, file.originalPath!])]
    if (unstagePaths.length) await ipc.unstage(repoPath, unstagePaths)
    if (changed.length) await ipc.discard(repoPath, changed.map(file => file.indexStatus === 'R' && file.originalPath ? file.originalPath : file.path), false)
    const deletePaths = [...added, ...renames].map(file => file.path)
    if (deletePaths.length) await ipc.discard(repoPath, deletePaths, true)
  }

  const handleToolbarDiscard = async (scope: 'all' | 'changed' | 'added') => {
    const candidates = scope === 'changed' ? changedFiles : scope === 'added' ? addedFiles : files
    if (busy || (!mergeBranch && candidates.length === 0)) return
    const abort = Boolean(mergeBranch)
    const label = abort ? 'Abort Merge' : scope === 'changed' ? 'Discard Changed' : scope === 'added' ? 'Discard Added' : 'Discard'
    const ok = await dialog.confirm({
      title: abort ? `Abort the merge from ${mergeBranch}` : label,
      message: abort
        ? 'This will abandon the in-progress merge and restore the branch to its previous state.'
        : `Discard ${candidates.length} ${scope === 'all' ? 'local' : scope} file${candidates.length === 1 ? '' : 's'}?`,
      detail: abort ? 'Untracked files are kept.' : scope === 'changed'
        ? 'Staged and working-tree changes will be restored. Added files are kept. This cannot be undone.'
        : 'Added files will be deleted from disk.' + (scope === 'all' ? ' Staged and working-tree changes will also be restored.' : ' Changed files are kept.') + ' This cannot be undone.',
      confirmLabel: label, danger: true,
    })
    if (!ok) return
    await run(abort ? 'Aborting merge' : 'Discarding files', async () => {
      if (abort) {
        await ipc.discardAll(repoPath)
      } else if (scope === 'all') {
        await ipc.discardAll(repoPath)
        const untracked = addedFiles.filter(file => file.indexStatus === '?' || file.workingStatus === '?').map(file => file.path)
        if (untracked.length) await ipc.discard(repoPath, untracked, true)
      } else {
        await discardCandidates(candidates)
      }
      // A rejected discard must retain locks, including when only part of a
      // batch completed. Never release them from a finally block.
      await unlockDiscarded(candidates.filter(file => !abort || file.indexStatus !== '?'))
    })
  }

  const handleMultiBulkStash = async () => {
    setMultiCtx(null)
    if (busy || mergeBranch || stashFiles.length === 0) return
    const stashablePaths = [...new Set(stashFiles.flatMap(file =>
      file.indexStatus === 'R' && file.originalPath ? [file.path, file.originalPath] : [file.path],
    ))]
    const count = new Set(stashFiles.map(file => file.path)).size
    const fileCount = `${count} selected file${count === 1 ? '' : 's'}`
    const msg = await dialog.prompt({
      title: 'Stash selected changes',
      message: stashStagedOnly
        ? `Stash staged edits from ${fileCount}. Unstaged edits will stay in the working tree.`
        : `Stash all local changes in ${fileCount}, including new files.`,
      placeholder: 'Message (optional)',
      confirmLabel: 'Stash changes',
    })
    if (msg === null) return
    const succeeded = await run(`Stashing changes in ${fileCount}…`, () =>
      ipc.stashSave(repoPath, msg || undefined, stashablePaths, stashStagedOnly)
    )
    if (succeeded) setMultiPaths(new Set())
  }

  if (files.length === 0) {
    if (isLoading) {
      return (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
          <span style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 13, color: '#4e5870' }}>Loading changes…</span>
        </div>
      )
    }
    return (
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
        <span style={{ fontSize: 20, color: '#2ec573' }}>✓</span>
        <span style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 13, color: statusError ? '#f5a832' : '#2ec573' }}>{statusError ? 'File status unavailable — refresh to retry' : 'Working directory clean'}</span>
        <span style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 12, color: '#4e5870' }}>No changes detected</span>
      </div>
    )
  }

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {/* Toolbar */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: 6,
        height: 38, paddingLeft: 10, paddingRight: 10,
        borderBottom: '1px solid #252d42', background: '#10131c', flexShrink: 0,
      }}>
        <ActionBtn
          label="Stage All"
          disabled={busy || (isDeferredStaging ? !canSelectAllDeferredStagePaths : stageable.length === 0)}
          onClick={() => {
            if (isDeferredStaging) {
              onSetDeferredStagePaths?.(files.filter(f => canStage(f.path)).map(f => f.path))
              return
            }
            run('Staging all…', () => ipc.stage(repoPath, stageable.map(f => f.path)))
          }}
        />
        <ActionBtn
          label={mergeBranch ? 'Abort Merge' : 'Discard'}
          danger
          disabled={busy || (!mergeBranch && files.length === 0)}
          onClick={() => { void handleToolbarDiscard('all') }}
        />
        {!mergeBranch && <DiscardDropdown
          disabled={busy}
          changedDisabled={changedFiles.length === 0}
          addedDisabled={addedFiles.length === 0}
          contextKey={repoPath}
          onDiscard={scope => { void handleToolbarDiscard(scope) }}
        />}
        <ActionBtn
          label="Stash…"
          disabled={busy}
          onClick={async () => {
            const msg = await dialog.prompt({ title: 'Stash changes', placeholder: 'Message (optional)' })
            if (msg === null) return
            run('Stashing…', () => ipc.stashSave(repoPath, msg || undefined))
          }}
        />
        {selectedPath && (() => {
          const f = files.find(x => x.path === selectedPath)
          if (!f) return null
          const effective = f.staged ? f.indexStatus : f.workingStatus
          const eligible = effective !== '?' && effective !== 'D' && effective !== 'R'
          if (!eligible) return null
          return (
            <ActionBtn
              label={f.staged ? 'Unstage hunks…' : 'Stage hunks…'}
              disabled={busy}
              onClick={() => setHunkTarget({ path: f.path, reverse: f.staged })}
            />
          )
        })()}
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 2 }}>
          <ViewToggleBtn active={!treeMode} title="Flat list" onClick={() => setTreeMode(false)}>
            <svg width="13" height="13" viewBox="0 0 13 13" fill="none">
              <path d="M1 2.5h11M1 6.5h11M1 10.5h11" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
            </svg>
          </ViewToggleBtn>
          <ViewToggleBtn active={treeMode} title="Content Browser" onClick={() => setTreeMode(true)}>
            <svg width="13" height="13" viewBox="0 0 13 13" fill="none">
              <rect x="0.5" y="0.5" width="4" height="3" rx="0.8" stroke="currentColor" strokeWidth="1.1" />
              <rect x="7.5" y="4.5" width="5" height="2.5" rx="0.8" stroke="currentColor" strokeWidth="1.1" />
              <rect x="7.5" y="9.5" width="5" height="2.5" rx="0.8" stroke="currentColor" strokeWidth="1.1" />
              <path d="M4.5 2H6V11H4.5" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M6 5.75h1.5" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
              <path d="M6 10.75h1.5" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
            </svg>
          </ViewToggleBtn>
        </div>
      </div>

      {/* File list */}
      <div style={{ flex: 1, overflowY: 'auto', overflowX: 'hidden' }}>

        {/* ── Content Browser (tree) mode ── */}
        {treeMode && treeRows.map(row =>
            row.type === 'folder'
              ? <FolderRow
                  key={`folder-${row.folder.fullPath}`}
                  folder={row.folder} depth={row.depth} collapsed={row.collapsed}
                  onToggle={() => toggleFolder(row.folder.fullPath)}
                  selection={folderSelections.get(row.folder)}
                  onToggleSelection={checked => selectFolder(row.folder, checked)}
                />
              : <div key={`file-${row.file.staged ? 's' : 'u'}-${row.file.path}`}
                  style={{ paddingLeft: row.depth * 14 }}>
                  <FileRow
                    file={row.file} repoPath={repoPath}
                    selected={selectedPath === row.file.path}
                    isMultiSelected={multiPaths.has(pathKey(row.file))}
                    checkboxChecked={isDeferredStaging ? isCommitSelected(row.file) : undefined}
                    lock={lockFor(row.file)} currentUserName={currentUserName}
                    onSelect={(e) => handleFileClick(row.file, e)} onRefresh={onRefresh}
                    onToggleCheckbox={isDeferredStaging ? () => toggleCommitSelected(row.file) : undefined}
                    onBlameDeps={onBlameDeps}
                    onMultiContextMenu={multiPaths.size >= 2 && multiPaths.has(pathKey(row.file))
                      ? (e) => setMultiCtx({ x: e.clientX, y: e.clientY })
                      : undefined}
                  />
                </div>
          )}

        {/* ── Flat list mode ── */}
        {!treeMode && <>
          {isDeferredStaging && staged.length > 0 && (
            <section>
              <SectionHeader
                label="Staged" count={staged.length}
                allChecked={staged.every(f => isCommitSelected(f))}
                onToggleAll={() => {
                  const allSelected = staged.every(f => isCommitSelected(f))
                  onSetDeferredStagePaths?.(allSelected ? [] : staged.map(f => f.path))
                }}
                color="#2ec573"
              />
              {staged.map(file => (
                <FileRow
                  key={`deferred-${file.path}`}
                  file={file} repoPath={repoPath}
                  selected={selectedPath === file.path}
                  isMultiSelected={multiPaths.has(pathKey(file))}
                  checkboxChecked={isCommitSelected(file)}
                  lock={lockFor(file)} currentUserName={currentUserName}
                  onSelect={(e) => handleFileClick(file, e)} onRefresh={onRefresh}
                  onToggleCheckbox={() => toggleCommitSelected(file)}
                  onBlameDeps={onBlameDeps}
                  onMultiContextMenu={multiPaths.size >= 2 && multiPaths.has(pathKey(file))
                    ? (e) => setMultiCtx({ x: e.clientX, y: e.clientY })
                    : undefined}
                />
              ))}
            </section>
          )}

          {!isDeferredStaging && staged.length > 0 && (
            <section>
              <SectionHeader
                label="Staged" count={staged.length}
                allChecked onToggleAll={() => run('Unstaging all…', () => ipc.unstage(repoPath, staged.map(f => f.path)))}
                color="#2ec573"
              />
              {staged.map(file => (
                <FileRow
                  key={`staged-${file.path}`}
                  file={file} repoPath={repoPath}
                  selected={selectedPath === file.path && file.staged}
                  isMultiSelected={multiPaths.has(pathKey(file))}
                  lock={lockFor(file)} currentUserName={currentUserName}
                  onSelect={(e) => handleFileClick(file, e)} onRefresh={onRefresh}
                  onBlameDeps={onBlameDeps}
                  onMultiContextMenu={multiPaths.size >= 2 && multiPaths.has(pathKey(file))
                    ? (e) => setMultiCtx({ x: e.clientX, y: e.clientY })
                    : undefined}
                />
              ))}
            </section>
          )}

          {unstaged.length > 0 && (
            <section>
              <SectionHeader
                label="Changes" count={unstaged.length}
                allChecked={false} onToggleAll={() => run('Staging all…', () => ipc.stage(repoPath, unstaged.map(f => f.path)))}
                color="#f5a832"
              />
              {unstaged.map(file => (
                <FileRow
                  key={`unstaged-${file.path}`}
                  file={file} repoPath={repoPath}
                  selected={selectedPath === file.path && !file.staged}
                  isMultiSelected={multiPaths.has(pathKey(file))}
                  lock={lockFor(file)} currentUserName={currentUserName}
                  onSelect={(e) => handleFileClick(file, e)} onRefresh={onRefresh}
                  onBlameDeps={onBlameDeps}
                  onMultiContextMenu={multiPaths.size >= 2 && multiPaths.has(pathKey(file))
                    ? (e) => setMultiCtx({ x: e.clientX, y: e.clientY })
                    : undefined}
                />
              ))}
            </section>
          )}
        </>}

      </div>

      {/* Multi-select status bar */}
      {multiSelected.length > 0 && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: 8,
          height: 30, paddingLeft: 10, paddingRight: 10, flexShrink: 0,
          borderTop: '1px solid #252d42', background: '#0f1220',
        }}>
          <span style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 11, color: '#8b94b0', flex: 1 }}>
            {multiSelected.length} {multiSelected.length === 1 ? 'file' : 'files'} selected
          </span>
          <ActionBtn label="Discard selected" danger disabled={busy || Boolean(mergeBranch)} onClick={handleMultiBulkDiscard} />
          <button
            onClick={() => setMultiPaths(new Set())}
            style={{ background: 'none', border: 'none', color: '#4e5870', fontSize: 11, cursor: 'pointer', fontFamily: 'var(--lg-font-ui)', padding: '0 2px' }}
            onMouseEnter={e => (e.currentTarget.style.color = '#dde1f0')}
            onMouseLeave={e => (e.currentTarget.style.color = '#4e5870')}
          >Clear</button>
        </div>
      )}

      {hunkTarget && (
        <HunkStagingDialog
          repoPath={repoPath}
          filePath={hunkTarget.path}
          reverse={hunkTarget.reverse}
          onClose={() => setHunkTarget(null)}
          onComplete={() => { setHunkTarget(null); onRefresh() }}
        />
      )}

      {/* Bulk context menu */}
      {multiCtx && (
        <div ref={multiCtxRef} style={{
          position: 'fixed', top: multiCtx.y, left: multiCtx.x, zIndex: 200,
          background: '#1d2235', border: '1px solid #2f3a54',
          borderRadius: 6, boxShadow: '0 8px 32px rgba(0,0,0,0.55)',
          padding: '4px 0', minWidth: 230,
        }}>
          <div style={{ padding: '3px 12px 5px', fontFamily: 'var(--lg-font-ui)', fontSize: 10, fontWeight: 700, color: '#3a4260', letterSpacing: '0.1em', textTransform: 'uppercase' }}>
            {multiPaths.size} files selected
          </div>
          <BulkCtxItem label="Copy selected paths" onClick={() => {
            void navigator.clipboard.writeText([...new Set(multiSelected.map(file => file.path))].join('\n'))
            setMultiCtx(null)
          }} />
          <BulkCtxSep />
          {multiUnstaged.length > 0 && (
            <BulkCtxItem
              label={`Stage ${multiUnstaged.length} file${multiUnstaged.length !== 1 ? 's' : ''}`}
              onClick={handleMultiBulkStage}
            />
          )}
          {multiStaged.length > 0 && (
            <BulkCtxItem
              label={`Unstage ${multiStaged.length} file${multiStaged.length !== 1 ? 's' : ''}`}
              onClick={handleMultiBulkUnstage}
            />
          )}
          {multiSelected.length > 0 && !busy && !mergeBranch && <BulkCtxSep />}
          {stashFiles.length > 0 && !busy && !mergeBranch && (
            <BulkCtxItem label="Stash selected changes…" onClick={handleMultiBulkStash} />
          )}
          {multiSelected.length > 0 && !busy && !mergeBranch && (
            <BulkCtxItem
              label={`${discardLabel}…`}
              onClick={handleMultiBulkDiscard}
              danger
            />
          )}
        </div>
      )}
    </div>
  )
}

function BulkCtxItem({ label, onClick, danger }: { label: string; onClick: () => void; danger?: boolean }) {
  return (
    <button
      onClick={onClick}
      style={{
        width: '100%', textAlign: 'left', padding: '5px 12px',
        fontFamily: 'var(--lg-font-ui)', fontSize: 12,
        background: 'transparent', border: 'none',
        color: danger ? '#e84545' : '#dde1f0',
        cursor: 'pointer',
      }}
      onMouseEnter={e => { e.currentTarget.style.background = '#242a3d' }}
      onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}
    >{label}</button>
  )
}

function BulkCtxSep() {
  return <div style={{ margin: '4px 0', borderTop: '1px solid #252d42' }} />
}

function ViewToggleBtn({ active, title, onClick, children }: {
  active: boolean; title: string; onClick: () => void; children: React.ReactNode
}) {
  const [hover, setHover] = useState(false)
  return (
    <button
      className="lg-compact-icon-button"
      onClick={onClick}
      title={title}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        width: 26, height: 26, borderRadius: 4, border: 'none', padding: 0,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: active ? '#242a3d' : hover ? '#1a2030' : 'transparent',
        color: active ? '#e8622f' : hover ? '#8b94b0' : '#4e5870',
        cursor: 'pointer', transition: 'all 0.1s',
      }}
    >{children}</button>
  )
}

function DiscardDropdown({ disabled, changedDisabled, addedDisabled, contextKey, onDiscard }: {
  disabled: boolean; changedDisabled: boolean; addedDisabled: boolean; contextKey: string
  onDiscard: (scope: 'all' | 'changed' | 'added') => void
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  useEffect(() => { setOpen(false) }, [contextKey, disabled])
  useEffect(() => {
    if (!open) return
    menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    const dismiss = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', dismiss)
    return () => document.removeEventListener('mousedown', dismiss)
  }, [open])
  return <div ref={rootRef} style={{ position: 'relative', display: 'flex', flexShrink: 0 }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false) }}
    onKeyDown={event => {
      if (event.key === 'Escape') { setOpen(false); triggerRef.current?.focus() }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        if (!open) { if (!disabled) setOpen(true); return }
        const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])
        const index = items.indexOf(document.activeElement as HTMLButtonElement)
        items[(index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus()
      }
    }}>
    <button ref={triggerRef} type="button" className="lg-discard-trigger"
      aria-label="Discard options" aria-haspopup="menu" aria-expanded={open} disabled={disabled}
      onClick={() => setOpen(value => !value)}
      style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: 24, width: 30, padding: 0,
        background: '#10131c', color: '#e84545', border: '1px solid #e84545', borderRadius: 5, cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.5 : 1 }}>
      <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true"><path d="m2 3.5 3 3 3-3" stroke="currentColor" strokeWidth="1.4" /></svg>
    </button>
    {open && !disabled && <div ref={menuRef} role="menu" aria-label="Discard actions" className="lg-discard-menu"
      style={{ position: 'absolute', top: 'calc(100% + 4px)', left: 0, zIndex: 100, minWidth: 170, padding: 4,
        borderRadius: 6, border: '1px solid var(--lg-border)', background: 'var(--lg-bg-secondary, #10131c)', boxShadow: '0 8px 24px #0006' }}>
      {([{ scope: 'all', label: 'Discard All', disabled: false }, { scope: 'changed', label: 'Discard Changed', disabled: changedDisabled },
        { scope: 'added', label: 'Discard Added', disabled: addedDisabled }] as const).map(item =>
        <button key={item.scope} type="button" role="menuitem" disabled={item.disabled}
          onClick={() => { setOpen(false); triggerRef.current?.focus(); onDiscard(item.scope) }}
          style={{ display: 'block', width: '100%', textAlign: 'left', border: 0, borderRadius: 4, color: '#e84545',
            fontSize: 12, whiteSpace: 'nowrap', cursor: item.disabled ? 'not-allowed' : 'pointer', opacity: item.disabled ? 0.45 : 1 }}>
          {item.label}
        </button>)}
    </div>}
  </div>
}

function ActionBtn({ label, onClick, disabled, danger }: {
  label: string; onClick: () => void; disabled?: boolean; danger?: boolean
}) {
  return (
    <SharedActionBtn
      onClick={onClick}
      disabled={disabled}
      color={danger ? '#e84545' : undefined}
      size="sm"
      style={{ height: 24, paddingLeft: 8, paddingRight: 8, fontSize: 12 }}
    >
      {label}
    </SharedActionBtn>
  )
}
