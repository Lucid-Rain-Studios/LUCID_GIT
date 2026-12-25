import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ipc, StashEntry, CommitFileChange, DiffContent } from '@/ipc'
import { useDialogOverlayDismiss } from '@/lib/useDialogOverlayDismiss'
import { useOperationStore } from '@/stores/operationStore'
import { useRepoStore } from '@/stores/repoStore'
import { useDialogStore } from '@/stores/dialogStore'
import { routeConflictToResolver } from '@/stores/conflictStore'
import { ActionBtn } from '@/components/ui/ActionBtn'
import { AppCheckbox } from '@/components/ui/AppCheckbox'
import { VirtualRows } from '@/components/ui/VirtualRows'
import { TextDiff } from '@/components/diff/TextDiff'
import { BlueprintAssetPanel } from '@/components/shared/FileDetailsSidePanel'
import { isUnrealPackage } from '@/lib/unrealAssetReview'

interface StashPanelProps {
  repoPath: string
}

function timeAgo(iso: string): string {
  const diff = (Date.now() - new Date(iso).getTime()) / 1000
  if (diff < 60)    return 'just now'
  if (diff < 3600)  return `${Math.floor(diff / 60)}m ago`
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`
  return `${Math.floor(diff / 86400)}d ago`
}

export function StashPanel({ repoPath }: StashPanelProps) {
  const [stashes, setStashes]       = useState<StashEntry[]>([])
  const [loading, setLoading]       = useState(false)
  const [message, setMessage]       = useState('')
  const [saving, setSaving]         = useState(false)
  const [error, setError]           = useState<string | null>(null)
  const [listError, setListError]   = useState<string | null>(null)
  const [actionId, setActionId]     = useState<number | null>(null)

  // Partial-stash UI: pick a subset of working-tree paths to stash.
  const [pickerOpen, setPickerOpen] = useState(false)
  const [picked, setPicked]         = useState<Set<string>>(new Set())

  // Diff viewer: shows the contents of a single stash entry.
  const [viewing, setViewing]       = useState<StashEntry | null>(null)

  const opRun = useOperationStore(s => s.run)
  const fileStatus = useRepoStore(s => s.fileStatus)
  const dialog = useDialogStore()
  const refreshWorkingTree = useRepoStore(s => s.refreshWorkingTree)
  const activeRepo = useRef(repoPath)
  activeRepo.current = repoPath
  const listRequest = useRef(0)

  const stashableFiles = useMemo(
    () => fileStatus.filter(f => f.workingStatus !== '?'),
    [fileStatus],
  )
  const stashableKey = useCallback((index: number) => `${stashableFiles[index].staged ? 's' : 'u'}:${stashableFiles[index].path}`, [stashableFiles])

  const load = useCallback(async () => {
    if (activeRepo.current !== repoPath) return
    const request = ++listRequest.current
    const current = () => activeRepo.current === repoPath && listRequest.current === request
    setLoading(true); setListError(null)
    try {
      const next = await ipc.stashList(repoPath)
      if (current()) setStashes(next)
    } catch (e) {
      if (current()) {
        // Pop/drop may have renumbered every stash ref. Hide outdated actions
        // until a retry returns the current list.
        setStashes([])
        setListError(`Could not refresh stashes: ${String(e)}`)
      }
    } finally { if (current()) setLoading(false) }
  }, [repoPath])
  const refresh = () => Promise.all([load(), refreshWorkingTree(repoPath)])

  useEffect(() => { load() }, [load])

  const handleSave = async () => {
    setSaving(true); setError(null)
    try {
      await opRun('Stashing changes…', () => ipc.stashSave(repoPath, message || undefined))
      setMessage('')
    } catch (e) { setError(String(e)) } finally { await refresh(); setSaving(false) }
  }

  const handleSavePartial = async () => {
    if (picked.size === 0) return
    setSaving(true); setError(null)
    try {
      await opRun(
        `Stashing ${picked.size} file${picked.size !== 1 ? 's' : ''}…`,
        () => ipc.stashSave(repoPath, message || undefined, Array.from(picked)),
      )
      setMessage('')
      setPicked(new Set())
      setPickerOpen(false)
    } catch (e) { setError(String(e)) } finally { await refresh(); setSaving(false) }
  }

  const wrap = async (label: string, entry: StashEntry, op: () => Promise<void>) => {
    setActionId(entry.index); setError(null)
    try { await opRun(label, op) }
    catch (e) {
      // Applying a stash merges it into the working tree, so it conflicts the
      // same way a branch merge does. Send those to the resolver rather than
      // printing git's raw CONFLICT output, which leaves the user stuck with
      // unmerged files and no way to choose a side.
      if (!routeConflictToResolver(e, 'the stashed changes')) {
        setError(String(e))
      }
    }
    finally { await refresh(); setActionId(null) }
  }

  const handlePop   = (e: StashEntry) => wrap('Applying stash…', e, () => ipc.stashPop(repoPath, e.ref))
  const handleApply = (e: StashEntry) => wrap('Applying stash…', e, () => ipc.stashApply(repoPath, e.ref))

  const handleDrop = async (entry: StashEntry) => {
    const ok = await dialog.confirm({
      title: 'Drop stash',
      message: `Drop "${entry.message}"?`,
      detail: 'This permanently removes the stash entry. The change cannot be recovered.',
      confirmLabel: 'Drop', danger: true,
    })
    if (!ok) return
    setActionId(entry.index); setError(null)
    try { await opRun('Dropping stash…', () => ipc.stashDrop(repoPath, entry.ref)) }
    catch (e) { setError(String(e)) }
    finally { await load(); setActionId(null) }
  }

  const togglePick = (path: string) =>
    setPicked(prev => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })

  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      {/* Create stash */}
      <div className="p-2.5 border-b border-lg-border space-y-2 shrink-0">
        <input
          value={message}
          onChange={e => setMessage(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && !saving && !pickerOpen && handleSave()}
          placeholder="Stash message (optional)"
          className="w-full bg-lg-bg-primary border border-lg-border rounded px-2 py-1.5 text-xs font-mono text-lg-text-primary placeholder:text-lg-text-secondary focus:outline-none focus:border-lg-accent transition-colors"
        />
        <div className="flex gap-1.5">
          <ActionBtn
            onClick={handleSave}
            disabled={saving || pickerOpen}
            size="sm"
            style={{ flex: 1, height: 28, fontSize: 11 }}
          >
            {saving && !pickerOpen ? 'Stashing…' : 'Stash all changes'}
          </ActionBtn>
          <ActionBtn
            onClick={() => { setPickerOpen(p => !p); setPicked(new Set()) }}
            disabled={saving || stashableFiles.length === 0}
            size="sm"
            style={{ height: 28, fontSize: 11, paddingLeft: 10, paddingRight: 10 }}
            title={stashableFiles.length === 0 ? 'No tracked changes to stash' : 'Stash only selected files'}
          >
            {pickerOpen ? 'Cancel' : 'Stash files…'}
          </ActionBtn>
        </div>

        {pickerOpen && (
          <div className="border border-lg-border rounded bg-lg-bg-primary">
            {stashableFiles.length === 0 ? (
              <div className="px-2 py-3 text-[10px] font-mono text-lg-text-secondary text-center">
                No tracked changes to stash
              </div>
            ) : (
            <VirtualRows count={stashableFiles.length} getKey={stashableKey} size={28} measure className="max-h-40">
              {index => {
                const f = stashableFiles[index]
                return (
                <label
                  className="flex items-center gap-2 px-2 py-1.5 hover:bg-lg-bg-elevated cursor-pointer"
                >
                  <AppCheckbox
                    checked={picked.has(f.path)}
                    onChange={() => togglePick(f.path)}
                    color="#f5a832"
                  />
                  <span className="text-[10px] font-mono text-lg-text-primary truncate flex-1" title={f.path}>
                    {f.path}
                  </span>
                </label>
                )
              }}
            </VirtualRows>
            )}
            <div className="flex items-center gap-1.5 p-1.5 border-t border-lg-border">
              <span className="text-[10px] font-mono text-lg-text-secondary flex-1">
                {picked.size} of {stashableFiles.length} selected
              </span>
              <ActionBtn
                onClick={handleSavePartial}
                disabled={saving || picked.size === 0}
                size="sm"
                style={{ height: 22, fontSize: 10, paddingLeft: 8, paddingRight: 8 }}
              >
                {saving ? 'Stashing…' : `Stash ${picked.size || ''}`}
              </ActionBtn>
            </div>
          </div>
        )}

        {error && (
          <div className="text-[10px] font-mono text-lg-error" title={error}>{error}</div>
        )}
        {listError && (
          <div className="text-[10px] font-mono text-lg-error">
            {listError}
            <ActionBtn onClick={load} disabled={loading} size="sm" title="Retry stash list">Retry</ActionBtn>
          </div>
        )}
      </div>

      {/* Stash list */}
      <div className="flex-1 overflow-y-auto">
        {loading && (
          <div className="flex items-center justify-center py-8">
            <span className="text-xs font-mono text-lg-text-secondary animate-pulse">Loading…</span>
          </div>
        )}
        {!loading && stashes.length === 0 && (
          <div className="flex items-center justify-center py-8">
            <span className="text-xs font-mono text-lg-text-secondary">No stashes</span>
          </div>
        )}
        {!loading && stashes.map(entry => (
          <div
            key={entry.ref}
            className="px-3 py-2.5 border-b border-lg-border/50 hover:bg-lg-bg-elevated transition-colors"
          >
            <div className="flex items-start justify-between gap-2 mb-1">
              <div className="min-w-0">
                <div className="text-[11px] font-mono text-lg-text-primary font-semibold truncate" title={entry.message}>
                  {entry.message}
                </div>
                <div className="text-[9px] font-mono text-lg-text-secondary mt-0.5">
                  {entry.ref}
                  {entry.branch && ` · ${entry.branch}`}
                  {entry.date && ` · ${timeAgo(entry.date)}`}
                </div>
              </div>
            </div>
            <div className="flex gap-1 mt-1.5 flex-wrap">
              <StashBtn label="View" busy={false} onClick={() => setViewing(entry)} title="View changes captured in this stash" />
              <StashBtn label="Pop"   busy={actionId === entry.index} onClick={() => handlePop(entry)}  title="Apply and remove from stash list" />
              <StashBtn label="Apply" busy={actionId === entry.index} onClick={() => handleApply(entry)} title="Apply and keep in stash list" />
              <StashBtn label="Drop"  busy={actionId === entry.index} onClick={() => handleDrop(entry)} danger title="Delete this stash" />
            </div>
          </div>
        ))}
      </div>

      {viewing && (
        <StashDiffOverlay
          key={JSON.stringify([repoPath, viewing.hash])}
          repoPath={repoPath}
          entry={viewing}
          onClose={() => setViewing(null)}
          onPop={async () => {
            const e = viewing
            setViewing(null)
            await handlePop(e)
          }}
          onApply={async () => {
            const e = viewing
            setViewing(null)
            await handleApply(e)
          }}
        />
      )}
    </div>
  )
}

function StashBtn({
  label, busy, onClick, danger, title,
}: {
  label: string; busy: boolean; onClick: () => void; danger?: boolean; title?: string
}) {
  return (
    <ActionBtn
      onClick={onClick}
      disabled={busy}
      title={title}
      color={danger ? '#e84545' : undefined}
      size="sm"
      style={{ height: 22, paddingLeft: 8, paddingRight: 8, fontSize: 10 }}
    >
      {label}
    </ActionBtn>
  )
}

// ── Stash diff overlay ────────────────────────────────────────────────────────

function StashDiffOverlay({
  repoPath, entry, onClose, onPop, onApply,
}: {
  repoPath: string
  entry: StashEntry
  onClose: () => void
  onPop:   () => void
  onApply: () => void
}) {
  const [files, setFiles] = useState<Array<CommitFileChange & { untracked?: boolean }>>([])
  const [filesLoading, setFilesLoading] = useState(true)
  const [filesError, setFilesError] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const modal = useDialogOverlayDismiss(onClose, true, 'Stash changes')
  const fileKey = useCallback((index: number) => files[index].path, [files])
  const file = files.find(item => item.path === selected)
  const stashFileHash = (file?.untracked ? entry.untrackedHash : undefined) ?? entry.hash
  const leftRef = file?.status === 'A' ? 'ABSENT' : entry.baseHash
  const rightRef = file?.status === 'D' ? 'ABSENT' : stashFileHash

  useEffect(() => {
    let cancelled = false
    ipc.stashShowFiles(repoPath, entry.hash).then(list => {
      if (cancelled) return
      setFiles(list)
      setSelected(list[0]?.path ?? null)
    }).catch(error => {
      if (!cancelled) setFilesError(String(error))
    }).finally(() => {
      if (!cancelled) setFilesLoading(false)
    })
    return () => { cancelled = true }
  }, [repoPath, entry.hash])

  return (
    <div
      {...modal}
      style={{
        position: 'fixed', inset: 0, zIndex: 200,
        background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(2px)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}
    >
      <div style={{
        width: '92%', maxWidth: 1100, height: '82%',
        background: 'var(--lg-bg-secondary)', border: '1px solid var(--lg-border)',
        borderRadius: 8, boxShadow: '0 24px 64px rgba(0,0,0,0.6)',
        display: 'flex', flexDirection: 'column', overflow: 'hidden',
      }}>
        {/* Header */}
        <div style={{
          display: 'flex', alignItems: 'center', gap: 10,
          padding: '10px 14px', borderBottom: '1px solid var(--lg-border)',
        }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontFamily: 'var(--lg-font-mono)', fontSize: 12, fontWeight: 600, color: 'var(--lg-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {entry.message}
            </div>
            <div style={{ fontFamily: 'var(--lg-font-mono)', fontSize: 10, color: 'var(--lg-text-secondary)' }}>
              {entry.ref}{entry.branch && ` · ${entry.branch}`}
            </div>
          </div>
          <ActionBtn onClick={onApply} size="sm" style={{ height: 24, fontSize: 11 }}>Apply</ActionBtn>
          <ActionBtn onClick={onPop}   size="sm" style={{ height: 24, fontSize: 11 }} color="#2dbd6e">Pop</ActionBtn>
          <ActionBtn onClick={onClose} size="sm" style={{ height: 24, fontSize: 11 }}>Close</ActionBtn>
        </div>

        {/* Body */}
        <div style={{ flex: 1, display: 'flex', overflow: 'hidden' }}>
          {/* File list */}
          {!filesLoading && files.length > 0 ? (
          <VirtualRows count={files.length} getKey={fileKey} size={29} measure style={{ width: 260, borderRight: '1px solid var(--lg-border)', overflowX: 'hidden', flexShrink: 0 }}>
            {index => {
              const f = files[index]
              const isSel = selected === f.path
              return (
                <button
                  onClick={() => setSelected(f.path)}
                  style={{
                    width: '100%', textAlign: 'left',
                    padding: '6px 10px', display: 'flex', alignItems: 'center', gap: 6,
                    background: isSel ? 'rgba(74,158,255,0.14)' : 'transparent',
                    border: 'none', cursor: 'pointer',
                    borderLeft: isSel ? '2px solid var(--lg-accent)' : '2px solid transparent',
                    fontFamily: 'var(--lg-font-mono)', fontSize: 11, color: 'var(--lg-text-primary)',
                  }}
                  onMouseEnter={e => { if (!isSel) e.currentTarget.style.background = 'var(--lg-bg-elevated)' }}
                  onMouseLeave={e => { if (!isSel) e.currentTarget.style.background = 'transparent' }}
                >
                  <span style={{
                    width: 16, fontWeight: 700, flexShrink: 0,
                    color: f.status === 'A' ? '#2ec573' : f.status === 'D' ? '#e84545' : '#f5a832',
                  }}>{f.status}</span>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={f.path}>
                    {f.path}
                  </span>
                </button>
              )
            }}
          </VirtualRows>
          ) : (
          <div style={{
            width: 260, borderRight: '1px solid var(--lg-border)',
            overflowY: 'auto', flexShrink: 0,
          }}>
            {filesLoading ? (
              <div style={{ padding: 16, fontFamily: 'var(--lg-font-mono)', fontSize: 11, color: 'var(--lg-text-secondary)' }}>
                Loading files…
              </div>
            ) : (
              <div style={{ padding: 16, fontFamily: 'var(--lg-font-mono)', fontSize: 11, color: 'var(--lg-text-secondary)' }}>
                {filesError ?? 'No files in stash'}
              </div>
            )}
          </div>
          )}

          {/* Diff */}
          <div style={{ flex: 1, minWidth: 0, display: 'flex', position: 'relative', overflow: 'hidden' }}>
            {file && (isUnrealPackage(file.path) ? (
              <BlueprintAssetPanel
                key={file.path}
                repoPath={repoPath}
                filePath={file.path}
                hash={rightRef === 'ABSENT' ? leftRef : rightRef}
                remoteUrl={null}
                request={{ filePath: file.path, oldPath: file.oldPath, leftRef, rightRef }}
                revisionLabels={{ left: 'Before stash', right: 'Stashed version' }}
              />
            ) : (
              <StashTextDiff key={file.path} repoPath={repoPath} stashHash={stashFileHash} filePath={file.path} />
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

function StashTextDiff({ repoPath, stashHash, filePath }: { repoPath: string; stashHash: string; filePath: string }) {
  const [diff, setDiff] = useState<DiffContent | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    ipc.stashFileDiff(repoPath, stashHash, filePath)
      .then(result => { if (!cancelled) setDiff(result) })
      .catch(() => { if (!cancelled) setDiff(null) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [repoPath, stashHash, filePath])

  if (diff && !diff.isBinary) return <div style={{ flex: 1, minWidth: 0 }}><TextDiff diff={diff} /></div>

  return (
    <div role="status" style={{ flex: 1, display: 'grid', placeItems: 'center', color: 'var(--lg-text-secondary)' }}>
      {loading ? 'Loading diff…' : diff?.isBinary ? 'Preview unavailable for this binary file' : 'No diff available'}
    </div>
  )
}
