import { isGitHubLockOwner } from '../../../electron/util/github-login'
import { AppRightSelectionItem } from '@/components/ui/AppRightSelectionOptions'
import { useBlueprintFileMenu } from '@/lib/useBlueprintFileMenu'
import React, { useState, useCallback, useRef, useMemo } from 'react'
import { ipc, Lock, LfsLocksMaintenanceResult, BulkUnlockResult, OperationStep } from '@/ipc'
import { useLockStore } from '@/stores/lockStore'
import { useAuthStore } from '@/stores/authStore'
import { AppCheckbox } from '@/components/ui/AppCheckbox'
import { useDialogStore } from '@/stores/dialogStore'
import { useOperationStore } from '@/stores/operationStore'
import { FilePathText } from '@/components/ui/FilePathText'
import { VirtualRows } from '@/components/ui/VirtualRows'
import { ActionBtn } from '@/components/ui/ActionBtn'

interface LockedFilesPanelProps {
  repoPath: string
  resolveRequest?: { repoPath: string; containsLocalChanges: string[]; availableToUnlock: string[] } | null
  onResolvedViewed?: () => void
}

interface OwnerGroup { key: string; login: string; name: string; locks: Lock[] }

type PanelRow =
  | { type: 'owner'; group: OwnerGroup }
  | { type: 'lock'; lock: Lock; first: boolean; last: boolean }

const NO_STEPS: OperationStep[] = []
const CONFIRM_FILES_SHOWN = 10
const OWNERS_SHOWN = 4

interface OwnerCount { key: string; name: string; count: number }

function countByOwner(locks: Lock[]): OwnerCount[] {
  const owners = new Map<string, OwnerCount>()
  for (const { owner } of locks) {
    const key = owner.login.toLowerCase()
    const entry = owners.get(key)
    if (entry) entry.count++
    else owners.set(key, { key, name: owner.name, count: 1 })
  }
  return [...owners.values()]
}

/** "Alice 3, Bob 1 and 2 more owners" */
function ownerSummary(owners: OwnerCount[], shown = OWNERS_SHOWN): string {
  const names = owners.slice(0, shown).map(owner => `${owner.name} ${owner.count.toLocaleString()}`).join(', ')
  const more = owners.length - shown
  return more > 0 ? `${names} and ${more} more owner${more === 1 ? '' : 's'}` : names
}

const fileCount = (count: number) => `${count.toLocaleString()} file${count === 1 ? '' : 's'}`
const bulkRowKey = (index: number) => index

function timeAgoStr(iso: string): string {
  const s = (Date.now() - new Date(iso).getTime()) / 1000
  if (s < 60)     return 'just now'
  if (s < 3600)   return `${Math.floor(s / 60)}m ago`
  if (s < 86400)  return `${Math.floor(s / 3600)}h ago`
  if (s < 604800) return `${Math.floor(s / 86400)}d ago`
  return new Date(iso).toLocaleDateString()
}

function authorColor(name: string): string {
  const palette = ['#4a9eff', '#a27ef0', '#2dbd6e', '#f5a832', '#e8622f', '#1abc9c', '#e91e63']
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0
  return palette[h % palette.length]
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/)
  return parts.length >= 2
    ? (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
    : name.slice(0, 2).toUpperCase()
}

export function LockedFilesPanel({ repoPath, resolveRequest, onResolvedViewed }: LockedFilesPanelProps) {
  const locks       = useLockStore(s => s.locks)
  const loadLocks   = useLockStore(s => s.loadLocks)
  const unlockFile  = useLockStore(s => s.unlockFile)
  const unlockFiles = useLockStore(s => s.unlockFiles)
  const error       = useLockStore(s => s.error)
  const { accounts, currentAccountId } = useAuthStore()
  const isAdmin = useAuthStore(s => s.isAdmin(repoPath))
  const dialog  = useDialogStore()

  const currentLogin = accounts.find(a => a.userId === currentAccountId)?.login ?? null

  const [tab,       setTab]       = useState<'mine' | 'team'>('mine')
  const [search,    setSearch]    = useState('')
  const [unlocking, setUnlocking] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [expandedOwners, setExpandedOwners] = useState<Set<string>>(new Set())
  const [selectedLockIds, setSelectedLockIds] = useState<Set<string>>(new Set())
  const [bulkUnlock, setBulkUnlock] = useState<{ repoPath: string; paths: string[]; result?: BulkUnlockResult } | null>(null)
  // Follow per-file steps only while this panel's own batch is running.
  const steps = useOperationStore(s => bulkUnlock && !bulkUnlock.result ? s.steps : NO_STEPS)
  const stepById = useMemo(() => new Map(steps.map(step => [step.id, step])), [steps])
  const completedSteps = steps.filter(step => step.id.startsWith('unlock-batch-file-') && (step.status === 'done' || step.status === 'error')).length
  const bulkResult = useMemo(() => bulkUnlock?.result && {
    failures: new Map(bulkUnlock.result.failed.map(item => [item.filePath, item.error])),
    unlocked: new Set(bulkUnlock.result.unlocked),
  }, [bulkUnlock])
  const lastSelectedIdRef = useRef<string | null>(null)

  const myLocks = useMemo(
    () => locks.filter(l => isGitHubLockOwner(l, currentLogin)),
    [locks, currentLogin]
  )
  const teamLocks = useMemo(
    () => locks.filter(l => !isGitHubLockOwner(l, currentLogin)),
    [locks, currentLogin]
  )
  const source = tab === 'mine' ? myLocks : teamLocks
  const normalizedSearch = search.trim().toLowerCase()

  const filtered = useMemo(() => {
    if (!normalizedSearch) return source
    return source.filter(l =>
      l.path.toLowerCase().includes(normalizedSearch) ||
      l.owner.login.toLowerCase().includes(normalizedSearch) ||
      l.owner.name.toLowerCase().includes(normalizedSearch)
    )
  }, [source, normalizedSearch])

  const selectableLocks = useMemo(() => filtered.filter(lock => {
    if (lock.prOverlay) return false
    const isOwn = isGitHubLockOwner(lock, currentLogin)
    return Boolean(isOwn || isAdmin)
  }), [filtered, currentLogin, isAdmin])
  const selectedLocks = useMemo(
    () => selectableLocks.filter(lock => selectedLockIds.has(lock.id)),
    [selectableLocks, selectedLockIds]
  )

  const selectableLockIds = useMemo(() => new Set(selectableLocks.map(lock => lock.id)), [selectableLocks])


  React.useEffect(() => {
    if (lastSelectedIdRef.current && !selectableLockIds.has(lastSelectedIdRef.current)) {
      lastSelectedIdRef.current = null
    }
    setSelectedLockIds(prev => {
      const next = new Set<string>()
      for (const id of prev) if (selectableLockIds.has(id)) next.add(id)
      return next.size === prev.size ? prev : next
    })
  }, [selectableLockIds])

  // Group team locks by owner
  const ownerGroups = useMemo(() => {
    const groups: OwnerGroup[] = []
    if (tab !== 'team') return groups
    const seen = new Map<string, OwnerGroup>()
    for (const l of filtered) {
      // Predicted-PR rows group per PR, not under one shared "ghost" owner.
      const key = l.prOverlay ? `pr:${l.prOverlay.number}` : l.owner.login.toLowerCase()
      if (!seen.has(key)) {
        const name = l.prOverlay ? `${l.owner.name} · PR #${l.prOverlay.number}` : l.owner.name
        const group = { key, login: l.owner.login, name, locks: [] as Lock[] }
        seen.set(key, group)
        groups.push(group)
      }
      seen.get(key)!.locks.push(l)
    }
    return groups
  }, [tab, filtered])

  const rows = useMemo<PanelRow[]>(() => {
    if (tab === 'mine') return filtered.map(lock => ({ type: 'lock', lock, first: false, last: false }))
    const list: PanelRow[] = []
    for (const group of ownerGroups) {
      list.push({ type: 'owner', group })
      if (!expandedOwners.has(group.key)) continue
      group.locks.forEach((lock, index) => list.push({ type: 'lock', lock, first: index === 0, last: index === group.locks.length - 1 }))
    }
    return list
  }, [tab, filtered, ownerGroups, expandedOwners])
  const rowKeyAt = useCallback((index: number) => {
    const row = rows[index]
    return row.type === 'owner' ? `owner:${row.group.key}` : `lock:${row.lock.id}`
  }, [rows])

  const visibleSelectableLocks = useMemo(() => tab === 'mine' ? selectableLocks
    : ownerGroups.filter(group => expandedOwners.has(group.key))
      .flatMap(group => group.locks.filter(lock => selectableLockIds.has(lock.id))),
  [tab, selectableLocks, ownerGroups, expandedOwners, selectableLockIds])


  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; owner?: OwnerGroup } | null>(null)
  // The files the open menu acts on, fixed when it opens. Never the selection
  // itself, which may have nothing to do with the row that was clicked.
  const [menuLockIds, setMenuLockIds] = useState<Set<string>>(new Set())
  const menuLocks = useMemo(() => selectableLocks.filter(lock => menuLockIds.has(lock.id)), [selectableLocks, menuLockIds])
  const isAnyUnlocking = unlocking !== null

  const clearContextMenu = () => setCtxMenu(null)

  const selectAllInGroup = (locksInGroup: Lock[], checked: boolean) => {
    const ids = locksInGroup.filter(lock => selectableLockIds.has(lock.id)).map(lock => lock.id)
    setSelectedLockIds(prev => {
      const next = new Set(prev)
      for (const id of ids) {
        if (checked) next.add(id)
        else next.delete(id)
      }
      return next
    })
    // A Shift range must not start from a row chosen before the scope changed.
    lastSelectedIdRef.current = null
  }

  const selectOnlyGroup = (locksInGroup: Lock[]) => {
    setSelectedLockIds(new Set(locksInGroup.filter(lock => selectableLockIds.has(lock.id)).map(lock => lock.id)))
    lastSelectedIdRef.current = null
  }

  const clearSelection = () => {
    setSelectedLockIds(new Set())
    lastSelectedIdRef.current = null
  }

  const selectedOwners = useMemo(() => countByOwner(selectedLocks), [selectedLocks])
  // Selected files whose rows are not on show because their owner is collapsed.
  const hiddenSelected = useMemo(() => {
    if (tab === 'mine' || selectedLocks.length === 0) return 0
    const visible = new Set(visibleSelectableLocks.map(lock => lock.id))
    return selectedLocks.filter(lock => !visible.has(lock.id)).length
  }, [tab, selectedLocks, visibleSelectableLocks])

  // Right-click keeps a deliberate selection only when the clicked row is part
  // of it; otherwise the clicked row becomes the selection.
  const targetMenuAt = (lock: Lock) => {
    if (!selectableLockIds.has(lock.id)) { setMenuLockIds(new Set()); return false }
    if (selectedLockIds.has(lock.id)) setMenuLockIds(new Set(selectedLockIds))
    else {
      setSelectedLockIds(new Set([lock.id]))
      setMenuLockIds(new Set([lock.id]))
      lastSelectedIdRef.current = lock.id
    }
    return true
  }

  const groupSelections = useMemo(() => new Map(ownerGroups.map(group => {
    const eligible = group.locks.filter(lock => selectableLockIds.has(lock.id))
    const selected = eligible.filter(lock => selectedLockIds.has(lock.id)).length
    return [group.key, {
      selected,
      checked: eligible.length > 0 && selected === eligible.length,
      indeterminate: selected > 0 && selected < eligible.length,
      disabled: eligible.length === 0,
    }]
  })), [ownerGroups, selectableLockIds, selectedLockIds])

  const toggleOwner = (login: string) => {
    setExpandedOwners(prev => {
      const next = new Set(prev)
      if (next.has(login)) next.delete(login)
      else next.add(login)
      return next
    })
  }

  const handleRefresh = useCallback(async () => {
    setRefreshing(true)
    try { await loadLocks(repoPath) } finally { setRefreshing(false) }
  }, [repoPath, loadLocks])

  const toggleLockSelection = (lock: Lock, options: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) => {
    const { shiftKey, ctrlKey, metaKey } = options
    const isToggle = ctrlKey || metaKey
    const anchorId = lastSelectedIdRef.current
    const anchorIndex = anchorId ? visibleSelectableLocks.findIndex(item => item.id === anchorId) : -1
    const visibleIndex = visibleSelectableLocks.findIndex(item => item.id === lock.id)
    if (visibleIndex < 0) return
    setSelectedLockIds(prev => {
      const next = new Set(prev)

      if (shiftKey && anchorIndex >= 0) {
        const start = Math.min(anchorIndex, visibleIndex)
        const end = Math.max(anchorIndex, visibleIndex)
        const inRange = visibleSelectableLocks.slice(start, end + 1)
        for (const item of inRange) next.add(item.id)
      } else if (isToggle) {
        if (next.has(lock.id)) next.delete(lock.id)
        else next.add(lock.id)
      } else {
        next.clear()
        next.add(lock.id)
      }
      return next
    })
    lastSelectedIdRef.current = lock.id
  }

  // Keys act only while focus is inside the lock list, so typing in the search
  // box and other panels keep their own shortcuts.
  const handleListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const row = (e.target as HTMLElement).closest<HTMLElement>('[data-index]')
      if (!row) return
      e.preventDefault()
      const index = Number(row.dataset.index) + (e.key === 'ArrowDown' ? 1 : -1)
      e.currentTarget.querySelector(`[data-index="${index}"]`)
        ?.querySelector<HTMLElement>('[data-row-focus], [role="checkbox"]:not(:disabled)')?.focus()
    } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'a') {
      e.preventDefault()
      if (visibleSelectableLocks.length > 0) setSelectedLockIds(new Set(visibleSelectableLocks.map(lock => lock.id)))
    } else if (e.key === 'Escape') {
      if (ctxMenu) clearContextMenu()
      else if (selectedLockIds.size > 0) clearSelection()
      else return
      e.preventDefault()
      e.stopPropagation()
    }
  }

  const doBulkUnlock = async (targets: Lock[]) => {
    if (targets.length === 0) return
    const others = targets.filter(lock => !isGitHubLockOwner(lock, currentLogin))
    if (others.length > 0) {
      const files = targets.slice(0, CONFIRM_FILES_SHOWN).map(lock => `${lock.path} (${lock.owner.name})`)
      const more = targets.length - files.length
      const ok = await dialog.confirm({
        title: 'Force unlock selected files',
        message: `Force-unlock ${targets.length} selected file${targets.length === 1 ? '' : 's'}?`,
        detail: `This includes files owned by other users.\nOwners: ${ownerSummary(countByOwner(targets), Infinity)}\n\n`
          + files.join('\n') + (more > 0 ? `\n…and ${more.toLocaleString()} more` : ''),
        confirmLabel: 'Force Unlock',
        danger: true,
      })
      if (!ok) return
    }
    setUnlocking('__bulk__')
    setBulkUnlock({ repoPath, paths: targets.map(lock => lock.path) })
    try {
      useOperationStore.getState().start(`Unlocking ${targets.length} file${targets.length === 1 ? '' : 's'}`)
      const result = await unlockFiles(repoPath, targets.map(lock => {
        const force = !isGitHubLockOwner(lock, currentLogin)
        return { filePath: lock.path, force, lockId: lock.id }
      }))
      setBulkUnlock(state => state?.repoPath === repoPath ? { ...state, result } : state)
      const failed = new Set(result.failed.map(item => item.filePath))
      setSelectedLockIds(new Set(targets.filter(lock => failed.has(lock.path)).map(lock => lock.id)))
    } catch (e) {
      setBulkUnlock(state => state?.repoPath === repoPath ? { ...state, result: { unlocked: [], failed: state.paths.map(filePath => ({ filePath, error: String(e) })) } } : state)
      await dialog.alert({ title: 'Error', message: String(e) })
    } finally {
      useOperationStore.getState().finish()
      setUnlocking(null)
    }
  }

  const doUnlockAllMine = async () => {
    if (myLocks.length === 0) return
    const ok = await dialog.confirm({
      title: 'Unlock all my files',
      message: `Unlock all ${myLocks.length} of your locked file${myLocks.length === 1 ? '' : 's'}?`,
      confirmLabel: 'Unlock All',
    })
    if (!ok) return
    setUnlocking('__bulk__')
    setBulkUnlock({ repoPath, paths: myLocks.map(lock => lock.path) })
    try {
      useOperationStore.getState().start(`Unlocking ${myLocks.length} file${myLocks.length === 1 ? '' : 's'}`)
      const result = await unlockFiles(repoPath, myLocks.map(lock => ({ filePath: lock.path, lockId: lock.id })))
      setBulkUnlock(state => state?.repoPath === repoPath ? { ...state, result } : state)
      const failed = new Set(result.failed.map(item => item.filePath))
      setSelectedLockIds(new Set(myLocks.filter(lock => failed.has(lock.path)).map(lock => lock.id)))
    } catch (e) {
      setBulkUnlock(state => state?.repoPath === repoPath ? { ...state, result: { unlocked: [], failed: state.paths.map(filePath => ({ filePath, error: String(e) })) } } : state)
      await dialog.alert({ title: 'Error', message: String(e) })
    } finally {
      useOperationStore.getState().finish()
      setUnlocking(null)
    }
  }

  const doUnlock = async (lock: Lock, force: boolean) => {
    if (lock.prOverlay) return
    if (force) {
      const ok = await dialog.confirm({
        title: 'Force unlock',
        message: `Force-unlock "${lock.path}"?`,
        detail: `This will release the lock held by ${lock.owner.name}.`,
        confirmLabel: 'Force Unlock',
        danger: true,
      })
      if (!ok) return
    }
    setUnlocking(lock.path)
    try {
      const op = useOperationStore.getState()
      op.start('Unlocking file')
      op.updateStep({ id: `unlock-${lock.id}`, label: 'Unlocking file', status: 'running', detail: lock.path, progress: 25 })
      await unlockFile(repoPath, lock.path, force, lock.id)
      op.updateStep({ id: `unlock-${lock.id}`, label: 'Unlocking file', status: 'done', detail: lock.path, progress: 100 })
    } catch (e) {
      await dialog.alert({ title: 'Error', message: String(e) })
    } finally {
      useOperationStore.getState().finish()
      setUnlocking(null)
    }
  }

  const doCopyPath = (lock: Lock) => {
    navigator.clipboard.writeText(lock.path.replace(/\//g, '\\'))
  }

  const doShowInExplorer = (lock: Lock) => {
    const full = `${repoPath.replace(/\\/g, '/')}/${lock.path}`
    ipc.showInFolder(full.replace(/\//g, '\\'))
  }

  const mergedResolution = resolveRequest && resolveRequest.repoPath === repoPath ? resolveRequest : null

  const menuUnlockLabel = menuLocks.some(lock => !isGitHubLockOwner(lock, currentLogin))
    ? `Force unlock ${fileCount(menuLocks.length)} (${ownerSummary(countByOwner(menuLocks))})…`
    : `Unlock ${fileCount(menuLocks.length)}`
  const graphMenu = useBlueprintFileMenu(repoPath, close => menuLocks.length > 0 ? <AppRightSelectionItem label={menuUnlockLabel} disabled={isAnyUnlocking} onClick={() => { close(); void doBulkUnlock(menuLocks) }} /> : null)

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', background: '#0d0f15', overflow: 'hidden', fontFamily: 'var(--lg-font-ui)' }}>

      {error && <div role="alert" className="p-2 text-xs text-lg-warning">{error} <button onClick={() => loadLocks(repoPath)}>Retry</button></div>}
      {/* ── Header ── */}
      {mergedResolution && (
        <div style={{ margin: '12px 24px 0', border: '1px solid #2f3a54', borderRadius: 8, padding: 12, background: '#131720' }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: '#dde1f0' }}>PR merged — file resolution</div>
          <div style={{ fontSize: 11, color: '#7b8499', marginTop: 4 }}>Review merged files below and unlock what is ready.</div>
          <div style={{ display: 'flex', gap: 16, marginTop: 10 }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 11, color: '#e8622f' }}>Contains local changes ({mergedResolution.containsLocalChanges.length})</div>
              {mergedResolution.containsLocalChanges.map(p => <div key={p} style={{ fontSize: 10, color: '#9aa3b7', marginTop: 2 }}>{p}</div>)}
            </div>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 11, color: '#5fbf7f' }}>Available to unlock ({mergedResolution.availableToUnlock.length})</div>
              {mergedResolution.availableToUnlock.map(p => <div key={p} style={{ fontSize: 10, color: '#9aa3b7', marginTop: 2 }}>{p}</div>)}
            </div>
          </div>
          <div style={{ marginTop: 10 }}>
            <ActionBtn onClick={() => onResolvedViewed?.()} size="sm" style={{ height: 26, fontSize: 11 }}>Dismiss</ActionBtn>
          </div>
        </div>
      )}
      <div style={{
        display: 'flex', alignItems: 'center', gap: 12,
        padding: '16px 24px 0', flexShrink: 0,
      }}>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 18, fontWeight: 700, color: '#c8d0e8', letterSpacing: '-0.03em', lineHeight: 1 }}>
            Locked Files
          </div>
          <div style={{ fontFamily: 'var(--lg-font-mono)', fontSize: 11, color: '#7b8499', marginTop: 4 }}>
            {locks.length} lock{locks.length !== 1 ? 's' : ''} active across repository
          </div>
        </div>
        <ActionBtn onClick={handleRefresh} disabled={refreshing}>
          <RefreshIcon spinning={refreshing} />
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </ActionBtn>
      </div>

      {/* ── Tabs + Search ── */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 0, padding: '14px 24px 0', flexShrink: 0 }}>
        {/* Tab pills */}
        <div style={{
          display: 'flex', gap: 2, background: '#131720',
          border: '1px solid #1a2030', borderRadius: 8, padding: 3,
        }}>
          {(['mine', 'team'] as const).map(t => {
            const count = t === 'mine' ? myLocks.length : teamLocks.length
            const active = tab === t
            return (
              <button
                key={t}
                onClick={() => setTab(t)}
                style={{
                  height: 26, paddingLeft: 14, paddingRight: 14,
                  borderRadius: 6, border: 'none', cursor: 'pointer',
                  background: active ? '#1d2437' : 'transparent',
                  color: active ? '#dde1f0' : '#4a566a',
                  fontFamily: 'var(--lg-font-ui)',
                  fontSize: 12, fontWeight: active ? 600 : 400,
                  boxShadow: active ? '0 1px 4px rgba(0,0,0,0.4)' : 'none',
                  transition: 'all 0.12s',
                  display: 'flex', alignItems: 'center', gap: 6,
                }}
              >
                {t === 'mine' ? 'My Locks' : 'Team Locks'}
                <span style={{
                  fontFamily: 'var(--lg-font-mono)', fontSize: 10,
                  background: active ? 'rgba(232,98,47,0.2)' : '#1a2030',
                  color: active ? '#e8622f' : '#4a566a',
                  borderRadius: 6, padding: '1px 5px',
                  border: active ? '1px solid rgba(232,98,47,0.3)' : '1px solid transparent',
                }}>{count}</span>
              </button>
            )
          })}
        </div>

        {/* Search */}
        <div style={{ flex: 1, marginLeft: 12, position: 'relative' }}>
          <div style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: '#344057', pointerEvents: 'none' }}>
            <SearchIcon />
          </div>
          <input
            type="text"
            placeholder="Filter by file or user…"
            value={search}
            onChange={e => setSearch(e.target.value)}
            style={{
              width: '100%', height: 32, paddingLeft: 30, paddingRight: 10,
              background: '#131720', border: '1px solid #1a2030', borderRadius: 7,
              color: '#c8d0e8', fontFamily: 'var(--lg-font-ui)', fontSize: 12,
              outline: 'none', boxSizing: 'border-box',
            }}
            onFocus={e => { e.currentTarget.style.borderColor = '#283047' }}
            onBlur={e => { e.currentTarget.style.borderColor = '#1a2030' }}
          />
          {search && (
            <button
              onClick={() => setSearch('')}
              style={{
                position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)',
                background: 'none', border: 'none', cursor: 'pointer', color: '#344057', padding: 2,
              }}
              onMouseEnter={e => { e.currentTarget.style.color = '#8a94aa' }}
              onMouseLeave={e => { e.currentTarget.style.color = '#344057' }}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
                <path d="M2 2l6 6M8 2l-6 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            </button>
          )}
        </div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 24px 0', flexShrink: 0 }}>
        <div style={{ fontFamily: 'var(--lg-font-mono)', fontSize: 10, color: '#4a566a' }}>
          {selectedLocks.length} selected{tab === 'team' && selectedLocks.length > 0 && ` · ${ownerSummary(selectedOwners)}`}
          {hiddenSelected > 0 && <span style={{ color: '#f5a832' }}> · {hiddenSelected.toLocaleString()} in collapsed groups</span>}
          {' · '}Tick files to add them, Shift+Click for a range
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {selectedLocks.length > 0 && (
            <ActionBtn onClick={clearSelection} disabled={isAnyUnlocking} size="sm" style={{ height: 26, fontSize: 11 }}>
              Clear selection
            </ActionBtn>
          )}
          <ActionBtn
            onClick={() => { void doBulkUnlock(selectedLocks) }}
            disabled={selectedLocks.length === 0 || isAnyUnlocking}
            size="sm"
            style={{ height: 26, fontSize: 11, fontWeight: 600 }}
          >
            {unlocking === '__bulk__' && selectedLocks.length > 0 ? 'Unlocking…' : 'Unlock Selected'}
          </ActionBtn>
          {tab === 'mine' && (
            <ActionBtn
              onClick={doUnlockAllMine}
              disabled={myLocks.length === 0 || isAnyUnlocking}
              size="sm"
              style={{ height: 26, fontSize: 11, fontWeight: 600 }}
            >
              {unlocking === '__bulk__' && selectedLocks.length === 0 ? 'Unlocking…' : 'Unlock All'}
            </ActionBtn>
          )}
        </div>
      </div>

      {bulkUnlock?.repoPath === repoPath && (
        <section aria-label="Unlock progress" style={{ margin: '12px 24px 0', padding: 12, border: '1px solid #2f3a54', borderRadius: 8 }}>
          <div role="status" style={{ fontSize: 12, color: '#dde1f0' }}>
            {bulkUnlock.result
              ? `${bulkUnlock.result.unlocked.length} unlocked · ${bulkUnlock.result.failed.length} failed`
              : `${completedSteps} / ${bulkUnlock.paths.length} completed`}
          </div>
          {bulkUnlock.result?.refreshError && <div role="alert">{bulkUnlock.result.refreshError}</div>}
          <VirtualRows count={bulkUnlock.paths.length} getKey={bulkRowKey} measure size={16} gap={6} paddingStart={6} style={{ maxHeight: 180, marginTop: 8 }}>
            {index => {
              const filePath = bulkUnlock.paths[index]
              const failure = bulkResult?.failures.get(filePath)
              const step = stepById.get(`unlock-batch-file-${index}`)
              const status = bulkResult
                ? failure !== undefined ? 'Failed' : bulkResult.unlocked.has(filePath) ? 'Unlocked' : 'Skipped'
                : step?.status === 'done' ? 'Unlocked' : step?.status === 'error' ? 'Failed' : step?.status === 'running' ? 'Unlocking…' : 'Queued'
              return <div style={{ fontSize: 11, overflowWrap: 'anywhere', color: status === 'Failed' ? '#e8622f' : '#9aa3b7' }}>
                <span>{filePath} — {status}</span>
                {(failure !== undefined || step?.status === 'error') && <div>{failure ?? step?.detail}</div>}
              </div>
            }}
          </VirtualRows>
          {bulkUnlock.result && <ActionBtn size="sm" onClick={() => setBulkUnlock(null)}>Dismiss results</ActionBtn>}
        </section>
      )}

      {/* ── Stats bar ── */}
      <div style={{ display: 'flex', gap: 16, padding: '12px 24px 0', flexShrink: 0 }}>
        <StatChip label="Total" value={locks.length} color="#5a6880" />
        <StatChip label="Mine" value={myLocks.length} color="#4a9eff" />
        <StatChip label="Team" value={teamLocks.length} color="#a27ef0" />
        {locks.some(l => l.isGhost) && (
          <StatChip label="Deleted" value={locks.filter(l => l.isGhost).length} color="#e8622f" />
        )}
      </div>

      {/* ── LFS lock maintenance ── */}
      <LfsMaintenanceSection repoPath={repoPath} onLocksRefreshed={handleRefresh} />

      {/* ── Divider ── */}
      <div style={{ margin: '14px 24px 0', height: 1, background: '#1a2030', flexShrink: 0 }} />

      {/* ── Lock list ── */}
      {filtered.length === 0 ? (
        <div style={{ flex: 1, overflowY: 'auto', padding: '8px 24px 24px' }} onClick={clearContextMenu}>
          <EmptyState
            tab={tab}
            hasSearch={!!search.trim()}
            onClearSearch={() => setSearch('')}
          />
        </div>
      ) : (
        /* Only rows near the viewport are rendered; selection and expansion live above. */
        <VirtualRows
          key={tab} count={rows.length} getKey={rowKeyAt} measure size={index => rows[index].type === 'owner' ? 62 : 55}
          gap={tab === 'mine' ? 6 : 0} paddingStart={8} paddingEnd={24}
          style={{ flex: 1, minHeight: 0, padding: '0 24px' }}
          onClick={clearContextMenu} onKeyDown={handleListKeyDown}
          // Empty space names no file, so it offers nothing to unlock.
          onContextMenu={e => { e.preventDefault(); clearContextMenu() }}
        >
          {index => {
            const row = rows[index]
            if (row.type === 'owner') {
              const { group } = row
              const isCollapsed = !expandedOwners.has(group.key)
              const color = authorColor(group.name)
              const selection = groupSelections.get(group.key)!
              return (
                <div style={{ paddingTop: index === 0 ? 0 : 10 }}>
                <div style={{
                  border: '1px solid #1a2030', borderBottomWidth: isCollapsed ? 1 : 0,
                  borderRadius: isCollapsed ? 10 : '10px 10px 0 0', overflow: 'hidden',
                }}>
                {/* Owner header */}
                <div
                  role="button"
                  aria-expanded={!isCollapsed}
                  data-row-focus
                  tabIndex={0}
                  onClick={() => toggleOwner(group.key)}
                  onContextMenu={e => {
                    e.preventDefault(); e.stopPropagation()
                    setCtxMenu(selection.disabled ? null : { x: e.clientX, y: e.clientY, owner: group })
                  }}
                  onKeyDown={e => {
                    // The checkbox inside handles its own keys.
                    if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault()
                      toggleOwner(group.key)
                    }
                  }}
                  style={{
                    width: '100%', display: 'flex', alignItems: 'center', gap: 10,
                    padding: '10px 14px',
                    background: '#131720', border: 'none', cursor: 'pointer',
                    borderBottom: isCollapsed ? 'none' : '1px solid #1a2030',
                    transition: 'background 0.1s',
                  }}
                  onMouseEnter={e => { e.currentTarget.style.background = '#192030' }}
                  onMouseLeave={e => { e.currentTarget.style.background = '#131720' }}
                >
                  {/* Avatar */}
                  <AppCheckbox
                    checked={selection.checked}
                    indeterminate={selection.indeterminate}
                    disabled={selection.disabled}
                    label={`Select all locks of ${group.name}`}
                    onChange={checked => selectAllInGroup(group.locks, checked)}
                  />
                  <div style={{
                    width: 28, height: 28, borderRadius: '50%', flexShrink: 0,
                    background: `${color}18`, border: `1.5px solid ${color}44`,
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    fontFamily: 'var(--lg-font-mono)', fontSize: 9.5, fontWeight: 700, color,
                  }}>
                    {initials(group.name)}
                  </div>
                  <div style={{ flex: 1, textAlign: 'left', minWidth: 0 }}>
                    <div style={{
                      fontFamily: 'var(--lg-font-ui)', fontSize: 12.5, fontWeight: 600,
                      color: '#c8d0e8',
                      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                    }}>{group.name}</div>
                    <div style={{
                      fontFamily: 'var(--lg-font-mono)', fontSize: 10, color: '#7b8499',
                    }}>{group.login}</div>
                  </div>
                  {!selection.disabled && selectedLocks.length > selection.selected && (
                    <button
                      type="button"
                      title={`Clear the other owners' files and select only ${group.name}'s`}
                      onClick={e => { e.stopPropagation(); selectOnlyGroup(group.locks) }}
                      style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: '#8a94aa', fontSize: 11, textDecoration: 'underline', flexShrink: 0 }}
                    >Select only this owner</button>
                  )}
                  {selection.selected > 0 && (
                    <span style={{ fontFamily: 'var(--lg-font-mono)', fontSize: 10, color: '#4a9eff', flexShrink: 0 }}>
                      {selection.selected.toLocaleString()} selected
                    </span>
                  )}
                  <span style={{
                    fontFamily: 'var(--lg-font-mono)', fontSize: 10,
                    background: `${color}18`, color,
                    border: `1px solid ${color}33`, borderRadius: 6,
                    padding: '2px 7px', flexShrink: 0,
                  }}>{group.locks.length}</span>
                  <svg
                    width="10" height="10" viewBox="0 0 10 10" fill="none"
                    style={{
                      color: '#4e5870', flexShrink: 0,
                      transform: isCollapsed ? 'rotate(-90deg)' : 'none',
                      transition: 'transform 0.15s ease',
                    }}
                  >
                    <path d="M2 3.5l3 3 3-3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </div>
                </div>
                </div>
              )
            }
            const { lock } = row
            const lockRow = (
              <LockRow
                onContextMenu={e => {
                  const canUnlock = targetMenuAt(lock)
                  clearContextMenu()
                  graphMenu.onContextMenu(e, lock.path)
                  // Unreal and localization files have their own menu, which includes the unlock action.
                  if (e.isPropagationStopped()) return
                  e.preventDefault(); e.stopPropagation()
                  if (canUnlock) setCtxMenu({ x: e.clientX, y: e.clientY })
                }}
                lock={lock}
                repoPath={repoPath}
                currentLogin={currentLogin}
                isAdmin={isAdmin}
                unlocking={unlocking}
                selected={selectedLockIds.has(lock.id)}
                selectable={selectableLockIds.has(lock.id)}
                onUnlock={doUnlock}
                disableActions={isAnyUnlocking}
                onSelect={(mods) => { if (selectableLockIds.has(lock.id)) toggleLockSelection(lock, mods) }}
                onCopyPath={doCopyPath}
                onShowInExplorer={doShowInExplorer}
              />
            )
            if (tab === 'mine') return lockRow
            return (
              <div style={{
                padding: `${row.first ? 6 : 1}px 8px ${row.last ? 8 : 0}px`,
                border: '1px solid #1a2030', borderTopWidth: 0, borderBottomWidth: row.last ? 1 : 0,
                borderRadius: row.last ? '0 0 10px 10px' : 0,
              }}>
                {lockRow}
              </div>
            )
          }}
        </VirtualRows>
      )}

      {graphMenu.menu}
      {ctxMenu && (ctxMenu.owner || menuLocks.length > 0) && (
        <div
          style={{ position: 'fixed', left: ctxMenu.x, top: ctxMenu.y, zIndex: 50, background: '#131720', border: '1px solid #283047', borderRadius: 6, padding: 4 }}
          onMouseLeave={clearContextMenu}
        >
          {ctxMenu.owner
            ? <AppRightSelectionItem label={`Select only ${ctxMenu.owner.name}`} onClick={() => { selectOnlyGroup(ctxMenu.owner!.locks); clearContextMenu() }} />
            : <AppRightSelectionItem label={menuUnlockLabel} disabled={isAnyUnlocking} onClick={() => { clearContextMenu(); void doBulkUnlock(menuLocks) }} />}
        </div>
      )}
    </div>
  )
}

// ── Lock Row ──────────────────────────────────────────────────────────────────

function LockRow({
  lock, currentLogin, isAdmin, unlocking,
  selected, selectable, disableActions, onUnlock, onSelect, onCopyPath, onShowInExplorer, onContextMenu,
}: {
  lock: Lock
  repoPath: string
  currentLogin: string | null
  isAdmin: boolean
  unlocking: string | null
  selected: boolean
  selectable: boolean
  disableActions: boolean
  onUnlock: (lock: Lock, force: boolean) => void
  onSelect: (mods: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) => void
  onContextMenu?: (event: React.MouseEvent) => void
  onCopyPath: (lock: Lock) => void
  onShowInExplorer: (lock: Lock) => void
}) {
  const [hover, setHover] = useState(false)

  const isOwn     = isGitHubLockOwner(lock, currentLogin)
  const isBusy    = unlocking === lock.path
  const canUnlock = (isOwn || isAdmin) && !disableActions && !lock.prOverlay
  const force     = !isOwn
  const color     = authorColor(lock.owner.name)

  const filename = lock.path.replace(/\\/g, '/').split('/').pop() ?? lock.path
  const dir = lock.path.replace(/\\/g, '/').includes('/')
    ? lock.path.replace(/\\/g, '/').slice(0, lock.path.replace(/\\/g, '/').lastIndexOf('/'))
    : ''

  const ext = filename.split('.').pop()?.toUpperCase() ?? ''

  return (
    <div
      role="group"
      aria-label={`${filename}, locked by ${lock.owner.name}`}
      tabIndex={selectable ? -1 : 0}
      data-row-focus={selectable ? undefined : true}
      onKeyDown={e => {
        if (e.key !== ' ' || e.target !== e.currentTarget || !selectable) return
        e.preventDefault()
        onSelect({ shiftKey: e.shiftKey, ctrlKey: true, metaKey: false })
      }}
      onContextMenu={onContextMenu}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => { setHover(false) }}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('button')) return
        onSelect({ shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey })
      }}
      style={{
        display: 'flex', alignItems: 'center', gap: 12,
        padding: '10px 14px', borderRadius: 8,
        background: hover ? '#131720' : 'rgba(19,23,32,0.5)',
        border: `1px solid ${selected ? 'rgba(74,158,255,0.5)' : isOwn ? 'rgba(74,158,255,0.15)' : '#1a2030'}`,
        transition: 'all 0.1s', cursor: 'default',
        position: 'relative',
      }}
    >
      <AppCheckbox
        checked={selected}
        disabled={!selectable}
        color="#4a9eff"
        label={`Select ${lock.path}`}
        onChange={(_, e) => onSelect({ shiftKey: e.shiftKey, ctrlKey: true, metaKey: false })}
      />
      {/* Avatar */}
      <div style={{
        width: 32, height: 32, borderRadius: '50%', flexShrink: 0,
        background: `${color}18`, border: `1.5px solid ${color}44`,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        fontFamily: 'var(--lg-font-mono)', fontSize: 10, fontWeight: 700, color,
      }}>
        {initials(lock.owner.name)}
      </div>

      {/* File info */}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
          <FilePathText path={lock.path} displayText={filename} style={{
            fontFamily: 'var(--lg-font-mono)', fontSize: 12.5, fontWeight: 500,
            color: lock.isGhost ? '#5a6880' : isOwn ? '#c8d0e8' : '#8a94aa',
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            textDecoration: lock.isGhost ? 'line-through' : 'none',
          }} />
          {ext && (
            <span style={{
              fontFamily: 'var(--lg-font-mono)', fontSize: 9, fontWeight: 700,
              background: 'rgba(90,104,128,0.15)', color: '#5a6880',
              border: '1px solid rgba(90,104,128,0.2)', borderRadius: 3,
              padding: '0 4px', lineHeight: '14px', flexShrink: 0,
            }}>{ext}</span>
          )}
          {lock.isGhost && (
            <span style={{
              fontFamily: 'var(--lg-font-ui)', fontSize: 9.5, fontWeight: 600,
              background: 'rgba(232,98,47,0.1)', color: '#e8622f',
              border: '1px solid rgba(232,98,47,0.25)', borderRadius: 4,
              padding: '1px 6px', flexShrink: 0,
            }} title="File no longer exists on disk">Deleted</span>
          )}
          {isOwn && !lock.isGhost && (
            <span style={{
              fontFamily: 'var(--lg-font-ui)', fontSize: 9.5, fontWeight: 600,
              background: 'rgba(74,158,255,0.12)', color: '#4a9eff',
              border: '1px solid rgba(74,158,255,0.25)', borderRadius: 4,
              padding: '1px 6px', flexShrink: 0,
            }}>You</span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 2 }}>
          {dir && (
            <span style={{
              fontFamily: 'var(--lg-font-mono)', fontSize: 9.5, color: '#7b8499',
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1,
            }} title={dir}>{dir}/</span>
          )}
          {!dir && <span style={{ flex: 1 }} />}
          <span style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 10.5, color: '#8a94aa', flexShrink: 0 }}>
            {lock.owner.login}
          </span>
          <span style={{ fontFamily: 'var(--lg-font-mono)', fontSize: 9.5, color: '#7b8499', flexShrink: 0 }}>
            ·
          </span>
          <span style={{ fontFamily: 'var(--lg-font-mono)', fontSize: 9.5, color: '#7b8499', flexShrink: 0 }}>
            {timeAgoStr(lock.lockedAt)}
          </span>
        </div>
      </div>

      {/* Actions */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
        {/* Copy path */}
        {hover && (
          <>
            <IconBtn
              title="Copy File Path"
              onClick={() => onCopyPath(lock)}
              icon={<CopyIcon />}
            />
            {!lock.isGhost && (
              <IconBtn
                title="Show in Explorer"
                onClick={() => onShowInExplorer(lock)}
                icon={<ExplorerIcon />}
              />
            )}
          </>
        )}

        {/* Unlock button */}
        {canUnlock ? (
          <ActionBtn
            onClick={() => onUnlock(lock, force)}
            disabled={isBusy}
            color={force ? '#e84545' : undefined}
            size="sm"
            style={{ height: 26, fontSize: 11, fontWeight: 600 }}
          >
            {isBusy ? '…' : force ? 'Force Unlock' : 'Unlock'}
          </ActionBtn>
        ) : lock.prOverlay ? (
          <button
            title={`Predicted from open PR #${lock.prOverlay.number}. No LFS lock exists to release. Click to open the PR.`}
            onClick={() => { if (lock.prOverlay?.htmlUrl) void ipc.openExternal(lock.prOverlay.htmlUrl).catch(() => {}) }}
            style={{
              fontFamily: 'var(--lg-font-ui)', fontSize: 10.5, fontWeight: 600,
              background: 'rgba(90,104,128,0.08)', color: '#8a94aa',
              border: '1px solid rgba(90,104,128,0.2)', borderRadius: 4,
              padding: '4px 8px', flexShrink: 0, cursor: 'pointer',
            }}
          >PR #{lock.prOverlay.number}</button>
        ) : (
          <span style={{
            fontSize: 9, fontWeight: 700, letterSpacing: '0.06em',
            background: 'rgba(90,104,128,0.08)', color: '#4a566a',
            border: '1px solid rgba(90,104,128,0.15)', borderRadius: 4,
            padding: '3px 7px', flexShrink: 0,
          }}>
            {lock.owner.login.slice(0, 5).toUpperCase()}
          </span>
        )}
      </div>
    </div>
  )
}

// ── Empty State ───────────────────────────────────────────────────────────────

function EmptyState({ tab, hasSearch, onClearSearch }: {
  tab: 'mine' | 'team'; hasSearch: boolean; onClearSearch: () => void
}) {
  return (
    <div style={{
      display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
      padding: '60px 24px', gap: 12,
    }}>
      <div style={{
        width: 44, height: 44, borderRadius: 11,
        background: 'rgba(255,255,255,0.025)', border: '1px solid #1d2535',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}>
        <svg width="20" height="20" viewBox="0 0 16 16" fill="none">
          <rect x="3" y="7" width="10" height="7" rx="1.5" stroke="#283047" strokeWidth="1.3" />
          <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="#283047" strokeWidth="1.3" strokeLinecap="round" />
          <circle cx="8" cy="10.5" r="1" fill="#283047" />
        </svg>
      </div>
      <div style={{ textAlign: 'center' }}>
        <div style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 13, color: '#4a566a', fontWeight: 500 }}>
          {hasSearch
            ? 'No locks match your filter'
            : tab === 'mine'
              ? 'No files locked by you'
              : 'No team locks'
          }
        </div>
        <div style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 11.5, color: '#7b8499', marginTop: 4 }}>
          {hasSearch
            ? 'Try a different search term'
            : tab === 'mine'
              ? 'Lock a file from the Changes view to reserve it for editing'
              : 'Your team has no active locks right now'
          }
        </div>
      </div>
      {hasSearch && (
        <ActionBtn onClick={onClearSearch}>Clear filter</ActionBtn>
      )}
    </div>
  )
}

// ── Stat Chip ─────────────────────────────────────────────────────────────────

function StatChip({ label, value, color }: { label: string; value: number; color: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <span style={{
        fontFamily: 'var(--lg-font-mono)', fontSize: 16, fontWeight: 700,
        color, lineHeight: 1, textShadow: `0 0 14px ${color}30`,
      }}>{value}</span>
      <span style={{
        fontFamily: 'var(--lg-font-ui)', fontSize: 10.5,
        color: '#7b8499', textTransform: 'uppercase', letterSpacing: '0.08em',
      }}>{label}</span>
    </div>
  )
}

// ── Action Button ─────────────────────────────────────────────────────────────

function IconBtn({ title, onClick, icon }: { title: string; onClick: () => void; icon: React.ReactNode }) {
  return (
    <ActionBtn
      title={title}
      onClick={onClick}
      style={{ width: 26, height: 26, minHeight: 26, paddingLeft: 0, paddingRight: 0, justifyContent: 'center' }}
    >
      {icon}
    </ActionBtn>
  )
}

// ── SVG Icons ─────────────────────────────────────────────────────────────────

function RefreshIcon({ spinning }: { spinning?: boolean }) {
  return (
    <svg
      width="11" height="11" viewBox="0 0 16 16" fill="none"
      style={{ animation: spinning ? 'spin 0.8s linear infinite' : 'none' }}
    >
      <path d="M13.5 8a5.5 5.5 0 1 1-1.1-3.3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <path d="M12.5 3v3h-3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function SearchIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
      <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.3" />
      <path d="M10.5 10.5L14 14" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}

function CopyIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" style={{ display: 'block', flexShrink: 0 }}>
      <rect x="5.5" y="5.5" width="8" height="9" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
      <path d="M10.5 5.5V3.5a1 1 0 0 0-1-1h-7a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function ExplorerIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" style={{ display: 'block', flexShrink: 0 }}>
      <rect x="1.5" y="3.5" width="13" height="10" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
      <path d="M1.5 6.5h13" stroke="currentColor" strokeWidth="0.9" strokeOpacity="0.5" />
      <path d="M5.5 9.5L7 11l3.5-3.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// ── LFS Lock Maintenance ──────────────────────────────────────────────────────

function LfsMaintenanceSection({ repoPath, onLocksRefreshed }: { repoPath: string; onLocksRefreshed: () => void }) {
  const [expanded, setExpanded] = useState(false)
  const [result, setResult] = useState<LfsLocksMaintenanceResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const op = useOperationStore()
  const dialog = useDialogStore()

  const doCheck = async () => {
    setError(null)
    try {
      const next = await op.run('Checking LFS locks...', () => ipc.lfsLocksCheck(repoPath))
      setResult(next)
      setExpanded(true)
    } catch (e) {
      setError(String(e))
      setExpanded(true)
    }
  }

  const doRepair = async () => {
    const ok = await dialog.confirm({
      title: 'Clear LFS lock cache',
      message: 'Clear Git LFS lockcache.db and refresh locks from the server?',
      detail: 'This only removes local LFS lock cache database files. It does not unlock files or change commits.',
      confirmLabel: 'Clear & Refresh',
      danger: true,
    })
    if (!ok) return
    setError(null)
    try {
      const next = await op.run('Refreshing LFS locks...', () => ipc.lfsLocksRepair(repoPath))
      setResult(next)
      setExpanded(true)
      onLocksRefreshed()
    } catch (e) {
      setError(String(e))
      setExpanded(true)
    }
  }

  return (
    <div style={{ margin: '14px 24px 0', border: '1px solid #1a2030', borderRadius: 10, overflow: 'hidden', flexShrink: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', background: '#131720' }}>
        <button
          onClick={() => setExpanded(e => !e)}
          style={{ display: 'flex', alignItems: 'center', gap: 8, background: 'none', border: 'none', cursor: 'pointer', flex: 1, textAlign: 'left', padding: 0, minWidth: 0 }}
        >
          <svg
            width="10" height="10" viewBox="0 0 10 10" fill="none"
            style={{ color: '#4e5870', flexShrink: 0, transform: expanded ? 'none' : 'rotate(-90deg)', transition: 'transform 0.15s ease' }}
          >
            <path d="M2 3.5l3 3 3-3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 12.5, fontWeight: 600, color: '#c8d0e8' }}>LFS Lock Maintenance</span>
        </button>
        <ActionBtn onClick={doCheck} size="sm" style={{ height: 26, fontSize: 11, fontWeight: 600 }}>Check Locks</ActionBtn>
        <ActionBtn onClick={doRepair} color="#e84545" size="sm" style={{ height: 26, fontSize: 11, fontWeight: 600 }}>Clear Cache &amp; Refresh</ActionBtn>
      </div>

      {expanded && (
        <div style={{ padding: '12px 14px', borderTop: '1px solid #1a2030' }}>
          <div style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 11.5, color: '#5a6880', lineHeight: 1.6, marginBottom: error || result ? 12 : 0 }}>
            Check runs <code style={{ fontFamily: 'var(--lg-font-mono)' }}>git lfs locks --verify</code> when supported, falls back to <code style={{ fontFamily: 'var(--lg-font-mono)' }}>git lfs locks --json</code>, and inspects local <code style={{ fontFamily: 'var(--lg-font-mono)' }}>lockcache.db</code> files. Clear Cache &amp; Refresh deletes local cache databases, then asks Git LFS to rebuild lock state from the remote.
          </div>

          {error && (
            <div style={{ padding: '10px 12px', background: 'rgba(232,69,69,0.1)', border: '1px solid rgba(232,69,69,0.35)', borderRadius: 6, fontFamily: 'var(--lg-font-ui)', fontSize: 12, color: '#e84545' }}>
              {error}
            </div>
          )}

          {result && (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 8, marginBottom: 12 }}>
                <LfsMiniStat label="Status" value={result.hasErrors ? 'Error' : result.usedVerify ? 'Verified' : 'Checked'} warn={result.hasErrors} />
                <LfsMiniStat label="Locks" value={result.lockCount === null ? 'Unknown' : String(result.lockCount)} />
                <LfsMiniStat label="Cache DBs" value={String(result.lockCacheFiles.length)} />
                <LfsMiniStat label="Deleted" value={String(result.deletedLockCacheFiles.length)} />
              </div>

              <div style={{ marginBottom: 12, padding: '10px 12px', background: result.hasErrors ? 'rgba(245,168,50,0.08)' : 'rgba(46,197,115,0.08)', border: `1px solid ${result.hasErrors ? 'rgba(245,168,50,0.25)' : 'rgba(46,197,115,0.25)'}`, borderRadius: 6 }}>
                <div style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 12, color: result.hasErrors ? '#f5a832' : '#2ec573', fontWeight: 600 }}>{result.summary}</div>
                {result.verifyError && (
                  <pre style={{ margin: '8px 0 0', whiteSpace: 'pre-wrap', fontFamily: 'var(--lg-font-mono)', fontSize: 11, color: result.hasErrors ? '#e84545' : '#8b94b0' }}>{result.verifyError}</pre>
                )}
              </div>

              <div style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 12, fontWeight: 600, color: '#8a94aa', marginBottom: 6 }}>Lock cache files</div>
              {result.lockCacheFiles.length === 0 ? (
                <div style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 12, color: '#4a566a' }}>No lockcache.db files found yet.</div>
              ) : (
                <div style={{ border: '1px solid #1a2030', borderRadius: 6, overflow: 'hidden' }}>
                  {result.lockCacheFiles.map(file => (
                    <div key={file.path} style={{ padding: '8px 10px', borderBottom: '1px solid #1a2030' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <span style={{ width: 58, fontFamily: 'var(--lg-font-mono)', fontSize: 10, color: file.integrity === 'ok' ? '#2ec573' : file.integrity === 'corrupt' ? '#e84545' : '#f5a832', textTransform: 'uppercase' }}>{file.integrity}</span>
                        <FilePathText path={file.path} style={{ flex: 1, minWidth: 0, fontFamily: 'var(--lg-font-mono)', fontSize: 11, color: '#8b94b0' }} />
                        <span style={{ fontFamily: 'var(--lg-font-mono)', fontSize: 10, color: '#4e5870' }}>{formatBytes(file.sizeBytes)}</span>
                      </div>
                      {file.error && <pre style={{ margin: '6px 0 0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontFamily: 'var(--lg-font-mono)', fontSize: 12, color: file.integrity === 'corrupt' ? '#e84545' : '#f5a832' }}>{file.error}</pre>}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

function LfsMiniStat({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <div style={{ padding: '8px 10px', background: '#131720', border: `1px solid ${warn ? 'rgba(245,168,50,0.45)' : '#1a2030'}`, borderRadius: 6 }}>
      <div style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 10, color: '#4a566a', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 3 }}>{label}</div>
      <div style={{ fontFamily: 'var(--lg-font-mono)', fontSize: 12, color: warn ? '#f5a832' : '#c8d0e8', fontWeight: 600 }}>{value}</div>
    </div>
  )
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`
}
