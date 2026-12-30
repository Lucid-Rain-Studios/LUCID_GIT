import { useBackgroundRepoTask } from '@/lib/useBackgroundRepoTask'
import { MergeProgressCard } from './MergeProgressCard'
import React, { useEffect, useState } from 'react'
import { ipc, backgroundTaskIpc, ConflictPreviewFile } from '@/ipc'
import { useRepoStore } from '@/stores/repoStore'
import { useOperationStore } from '@/stores/operationStore'
import { cn } from '@/lib/utils'
import { FilePathText } from '@/components/ui/FilePathText'
import { OFFSCREEN_ROW } from '@/lib/offscreen'
import { ActionBtn } from '@/components/ui/ActionBtn'
import { useDialogOverlayDismiss } from '@/lib/useDialogOverlayDismiss'

const INDEX_LOCK_RE = /Unable to create '.*index\.lock'.*File exists/i

function formatAge(seconds: number): string {
  if (seconds < 60)    return `${seconds}s ago`
  if (seconds < 3600)  return `${Math.floor(seconds / 60)}m ago`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`
  return `${Math.floor(seconds / 86400)}d ago`
}

interface CherryPickConflictDialogProps {
  repoPath?: string
  onClose: () => void
  onResolved: () => void
  onAborted?: () => void
}

function timeAgo(iso: string): string {
  const diff = (Date.now() - new Date(iso).getTime()) / 1000
  if (diff < 60)    return 'just now'
  if (diff < 3600)  return `${Math.floor(diff / 60)}m ago`
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`
  return `${Math.floor(diff / 86400)}d ago`
}

function formatBytes(b: number): string {
  if (b < 1024)       return `${b} B`
  if (b < 1048576)    return `${(b / 1024).toFixed(1)} KB`
  return `${(b / 1048576).toFixed(1)} MB`
}

const CONFLICT_LABEL: Record<ConflictPreviewFile['conflictType'], string> = {
  content:       'Text conflict',
  binary:        'Binary conflict',
  'delete-modify': 'Delete / modify',
}

const TYPE_ICON: Record<ConflictPreviewFile['type'], string> = {
  text:      '📄',
  binary:    '📦',
  'ue-asset': '🎮',
}

export function CherryPickConflictDialog({ repoPath: taskRepo, onClose, onResolved, onAborted }: CherryPickConflictDialogProps) {
  const repo = useRepoStore()
  const [repoPath] = useState(taskRepo ?? repo.repoPath)
  const [currentBranch, setCurrentBranch] = useState(repo.currentBranch)
  const task = useBackgroundRepoTask(repoPath)
  const opRun = useOperationStore(s => s.run)

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [lockInfo, setLockInfo] = useState<{ path: string; ageSeconds: number } | null>(null)
  const [lockFailureCount, setLockFailureCount] = useState(0)
  const [conflicts, setConflicts] = useState<ConflictPreviewFile[]>([])
  const [sourceLabel, setSourceLabel] = useState<string>('')
  const [stale, setStale] = useState(false)
  const [sourceHead, setSourceHead] = useState<string | null>(null)
  const working = task.running
  const [choices, setChoices] = useState<Record<string, 'ours' | 'theirs'>>({})
  const [showFiles, setShowFiles] = useState(false)
  const [detailed, setDetailed] = useState<Set<string>>(new Set())

  useEffect(() => {
    if (!repoPath) return
    let active = true
    setLoading(true)
    setError(null)
    Promise.all([ipc.cherryPickInProgress(repoPath), ipc.currentBranch(repoPath)])
      .then(([state, branch]) => {
        if (!active) return
        if (!state) {
          // No cherry-pick in progress — nothing to resolve, close.
          onClose()
          return
        }
        setCurrentBranch(branch)
        setConflicts(state.conflicts)
        setSourceHead(state.cherryPickHead)
        setSourceLabel(
          state.sourceMessage
            ? `${state.cherryPickHead.slice(0, 7)} — ${state.sourceMessage}`
            : state.cherryPickHead.slice(0, 7),
        )
      })
      .catch(e => { if (active) setError(String(e)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [repoPath, onClose])

  const oursCount = conflicts.filter(c => choices[c.path] === 'ours').length
  const theirsCount = conflicts.filter(c => choices[c.path] === 'theirs').length
  const chosenCount = oursCount + theirsCount
  const allChoicesMade = conflicts.length > 0 && chosenCount === conflicts.length
  const toggleDetails = (path: string) => setDetailed(prev => {
    const next = new Set(prev)
    if (!next.delete(path)) next.add(path)
    return next
  })
  const chooseAll = (choice: 'ours' | 'theirs') =>
    setChoices(Object.fromEntries(conflicts.map(c => [c.path, choice])))

  const assertSameCherryPick = async (path: string) => {
    const [state, branch] = await Promise.all([ipc.cherryPickInProgress(path, false), ipc.currentBranch(path)])
    if (!state || state.cherryPickHead !== sourceHead || branch !== currentBranch) {
      setStale(true)
      throw new Error('The cherry-pick changed. Close this review and reopen the current conflicts.')
    }
  }

  const runStep = <T,>(label: string, fn: () => Promise<T>) => {
    task.setStage(label)
    return opRun(label, fn)
  }

  const handleFinalizeError = async (e: unknown) => {
    if (!repoPath) return
    const msg = String(e)
    setError(msg)
    // If the failure was an index.lock contention, fetch its metadata so we
    // can offer recovery. Track consecutive lock failures so we can escalate
    // from "click to clear" to "another process is genuinely writing" guidance.
    if (INDEX_LOCK_RE.test(msg)) {
      const info = await ipc.getIndexLockInfo(repoPath).catch(() => null)
      if (info) setLockInfo(info)
      setLockFailureCount(n => n + 1)
    } else {
      setLockInfo(null)
      setLockFailureCount(0)
    }
    task.finish(msg)
  }

  const finalize = async (retryIndex = false) => {
    if (!repoPath || !sourceHead || stale || (conflicts.length > 0 && !allChoicesMade) ||
      !task.begin('Completing cherry-pick…')) return
    setError(null)
    try {
      await assertSameCherryPick(repoPath)
      if (retryIndex) {
        const remaining = await ipc.getIndexLockInfo(repoPath)
        if (remaining) throw new Error('The index lock still exists. Its age cannot prove that its owner stopped. Close other Git clients and verify no Git writer is running before manually removing ' + remaining.path)
      } else {
        setLockFailureCount(0)
      }
      setLockInfo(null)
      for (const conflict of conflicts) {
        const choice = choices[conflict.path]
        if (!choice) continue
        await runStep(`Resolving ${conflict.path}…`, () => backgroundTaskIpc.mergeResolveText(repoPath, conflict.path, choice))
      }
      await runStep('Finalizing cherry-pick…', () => backgroundTaskIpc.cherryPickContinue(repoPath))
    } catch (e) {
      await handleFinalizeError(e)
      return
    }
    task.finish()
    onResolved()
    onClose()
  }

  const abort = async () => {
    if (!repoPath || !sourceHead || stale || !task.begin('Aborting cherry-pick…')) return
    setError(null)
    try {
      await assertSameCherryPick(repoPath)
      await runStep('Aborting cherry-pick…', () => backgroundTaskIpc.cherryPickAbort(repoPath))
    } catch (e) {
      await handleFinalizeError(e)
      return
    }
    task.finish()
    onAborted?.()
    onClose()
  }

  const canHide = working || !!task.failure
  const overlayDismiss = useDialogOverlayDismiss(() => task.setHidden(true), canHide, 'Cherry-pick conflict', !task.hidden)

  return <>
    {task.hidden && (working || task.failure) && <MergeProgressCard
      label="Cherry-pick progress" stage={working ? task.stage : 'Cherry-pick needs attention'}
      context={sourceLabel} error={task.failure} needsAttention={!!task.failure}
      onDetails={() => task.setHidden(false)}
      onDismiss={stale ? onClose : undefined}
    />}
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
      style={{ display: task.hidden ? 'none' : undefined }} {...overlayDismiss}
    >
      <div className="bg-lg-bg-elevated border border-lg-border rounded-lg shadow-2xl w-[640px] max-h-[80vh] flex flex-col">

        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-lg-border shrink-0">
          <div>
            <div className="text-xs font-mono font-semibold text-lg-text-primary">
              Cherry-pick conflict
            </div>
            <div className="text-[10px] font-mono text-lg-text-secondary mt-0.5 truncate max-w-[520px]" title={sourceLabel}>
              <span className="text-lg-accent">{sourceLabel || 'cherry-pick'}</span>
              {' → '}
              <span className="text-lg-success">{currentBranch}</span>
            </div>
          </div>
          <button
            onClick={() => stale ? onClose() : canHide ? task.setHidden(true) : void abort()}
            disabled={!canHide && !stale && (task.blocked || !sourceHead)}
            className="text-lg-text-secondary hover:text-lg-text-primary text-lg font-mono leading-none"
            title={stale ? 'Close review' : canHide ? 'Hide progress' : 'Abort cherry-pick'}
          >
            ×
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto min-h-0">
          {loading && (
            <div className="flex items-center justify-center py-12">
              <span className="text-xs font-mono text-lg-text-secondary animate-pulse">
                Loading conflicts…
              </span>
            </div>
          )}

          {!loading && error && (
            <div className="px-4 py-3 space-y-2">
              <div className="text-xs font-mono text-lg-error whitespace-pre-wrap">
                {error}
              </div>
              {lockInfo && (() => {
                const persistent = lockFailureCount >= 2
                return (
                  <div className="rounded border border-lg-warning/40 bg-lg-warning/10 px-3 py-2 space-y-1">
                    <div className="text-[11px] font-mono font-semibold text-lg-warning">
                      {persistent ? 'Repeated index lock contention' : 'Git index lock detected'}
                    </div>
                    <div className="text-[10px] font-mono text-lg-text-secondary">
                      <code className="text-lg-text-primary">.git/index.lock</code> was last touched <span className="text-lg-text-primary">{formatAge(lockInfo.ageSeconds)}</span>.
                      {' Its owner is unknown. Age does not prove it is abandoned. Close other Git clients and verify no Git writer is running before manual recovery. Lucid Git will leave the lock in place.'}
                    </div>
                    <div className="pt-1 flex gap-2">
                      <button
                        onClick={() => finalize(true)}
                        disabled={task.blocked}
                        className="px-2 h-6 rounded text-[10px] font-mono bg-lg-warning/20 border border-lg-warning/60 text-lg-warning hover:bg-lg-warning/30 transition-colors disabled:opacity-40"
                      >
                        {working ? 'Checking…' : 'Check lock & retry'}
                      </button>
                      <button
                        onClick={() => finalize()}
                        disabled={task.blocked}
                        className="px-2 h-6 rounded text-[10px] font-mono border border-lg-border text-lg-text-secondary hover:bg-lg-bg-secondary transition-colors disabled:opacity-40"
                        title="Try again without removing the lock — useful after closing the other process"
                      >
                        Retry only
                      </button>
                    </div>
                  </div>
                )
              })()}
            </div>
          )}

          {!loading && conflicts.length === 0 && !error && (
            <div className="flex flex-col items-center justify-center py-10 gap-2">
              <div className="text-lg-success text-2xl">✓</div>
              <div className="text-xs font-mono text-lg-text-primary font-semibold">No remaining conflicts</div>
              <div className="text-[10px] font-mono text-lg-text-secondary">
                Click "Complete cherry-pick" to finalize.
              </div>
            </div>
          )}

          {!loading && conflicts.length > 0 && (
            <div>
              <div className="px-4 py-2 border-b border-lg-border bg-lg-bg-secondary">
                <span className="text-[10px] font-mono text-lg-warning">
                  ⚠ {conflicts.length} file{conflicts.length !== 1 ? 's' : ''} need resolution
                </span>
              </div>
              <div className="px-4 py-3 border-b border-lg-border">
                <div className="grid grid-cols-2 gap-2" role="group" aria-label="Resolve all files">
                  {([
                    { choice: 'ours', label: 'Accept yours', detail: `Keep ${currentBranch}`, count: oursCount },
                    { choice: 'theirs', label: 'Accept incoming', detail: sourceLabel, count: theirsCount },
                  ] as const).map(({ choice, label, detail, count }) => {
                    const selected = count === conflicts.length
                    return (
                      <button
                        key={choice}
                        type="button"
                        aria-pressed={selected}
                        disabled={working}
                        onClick={() => chooseAll(choice)}
                        className={cn(
                          'min-w-0 rounded px-3 py-2 text-left font-mono border transition-colors disabled:opacity-40',
                          selected
                            ? choice === 'ours'
                              ? 'border-lg-success bg-lg-success/10'
                              : 'border-lg-accent bg-lg-accent/10'
                            : 'border-lg-border bg-lg-bg-secondary hover:border-lg-accent/60'
                        )}
                      >
                        <div className={cn('text-xs font-semibold', choice === 'ours' ? 'text-lg-success' : 'text-lg-accent')}>
                          {label}
                        </div>
                        <div className="text-[10px] text-lg-text-secondary truncate mt-0.5" title={detail}>{detail}</div>
                      </button>
                    )
                  })}
                </div>
                {oursCount === conflicts.length && (
                  <div className="text-[10px] font-mono text-lg-text-secondary mt-2">
                    If this leaves no changes to commit, the cherry-pick is skipped.
                  </div>
                )}
              </div>
              <button
                type="button"
                aria-expanded={showFiles}
                onClick={() => setShowFiles(open => !open)}
                className="w-full flex items-center gap-2 px-4 py-2 border-b border-lg-border text-left text-[11px] font-mono text-lg-text-primary hover:bg-lg-bg-secondary transition-colors"
              >
                <span aria-hidden="true" className="text-lg-text-secondary">{showFiles ? '▾' : '▸'}</span>
                <span className="flex-1">Choose file by file</span>
                {chosenCount > 0 && (
                  <span className="text-[10px] text-lg-text-secondary">{oursCount} yours · {theirsCount} incoming</span>
                )}
              </button>
              {showFiles && conflicts.map(file => (
                <div key={file.path} className="px-4 py-1.5 border-b border-lg-border/50" style={OFFSCREEN_ROW}>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      aria-expanded={detailed.has(file.path)}
                      aria-label={`Details for ${file.path}`}
                      title={detailed.has(file.path) ? 'Hide details' : 'Show details'}
                      onClick={() => toggleDetails(file.path)}
                      className="shrink-0 w-5 h-6 rounded text-[11px] font-mono text-lg-text-secondary hover:text-lg-text-primary hover:bg-lg-bg-secondary transition-colors"
                    >
                      {detailed.has(file.path) ? '▾' : '▸'}
                    </button>
                    <span className="text-sm">{TYPE_ICON[file.type]}</span>
                    <FilePathText path={file.path} displayText={file.path.split('/').pop()} className="flex-1 min-w-0 text-xs font-mono text-lg-text-primary truncate" />
                    <span className={cn(
                      'shrink-0 px-1.5 py-0.5 rounded text-[9px] font-mono',
                      file.conflictType === 'content'
                        ? 'bg-lg-warning/20 text-lg-warning'
                        : file.conflictType === 'delete-modify'
                          ? 'bg-lg-error/20 text-lg-error'
                          : 'bg-[#4a9eff]/20 text-[#4a9eff]'
                    )}>
                      {CONFLICT_LABEL[file.conflictType]}
                    </span>
                    {([
                      { choice: 'ours', label: 'Yours', title: `Keep ${currentBranch}` },
                      { choice: 'theirs', label: 'Incoming', title: 'Keep cherry-picked' },
                    ] as const).map(({ choice, label, title }) => (
                      <button
                        key={choice}
                        type="button"
                        aria-pressed={choices[file.path] === choice}
                        aria-label={`${label} for ${file.path}`}
                        title={title}
                        disabled={working}
                        onClick={() => setChoices(prev => ({ ...prev, [file.path]: choice }))}
                        className={cn(
                          'shrink-0 px-2 h-6 text-[10px] font-mono border rounded transition-colors disabled:opacity-40',
                          choices[file.path] === choice
                            ? choice === 'ours'
                              ? 'border-lg-success text-lg-success bg-lg-success/10'
                              : 'border-lg-accent text-lg-accent bg-lg-accent/10'
                            : 'border-lg-border text-lg-text-secondary hover:border-lg-accent/60'
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  {/* Contributor comparison (click a side to preselect resolution) */}
                  {detailed.has(file.path) && <div className="grid grid-cols-2 gap-2 mt-1.5 mb-1">
                    <div className="col-span-2 text-[10px] font-mono text-lg-text-secondary [overflow-wrap:anywhere]">{file.path}</div>
                    {([
                      { label: 'Yours', info: file.ours, choice: 'ours' as const },
                      { label: 'Incoming', info: file.theirs, choice: 'theirs' as const },
                    ] as const).map(({ label, info, choice }) => (
                      <button
                        key={label}
                        type="button"
                        disabled={working}
                        onClick={() => setChoices(prev => ({ ...prev, [file.path]: choice }))}
                        className={cn(
                          'bg-lg-bg-secondary rounded px-2 py-1.5 space-y-0.5 text-left border transition-colors',
                          choices[file.path] === choice
                            ? choice === 'ours'
                              ? 'border-lg-success bg-lg-success/10'
                              : 'border-lg-accent bg-lg-accent/10'
                            : 'border-lg-border hover:border-lg-accent/60'
                        )}
                        title={`Use ${label.toLowerCase()} version for ${file.path}`}
                      >
                        <div className="text-[9px] font-mono uppercase tracking-widest text-lg-text-secondary">
                          {label} · <span className="text-lg-accent">{info.branch}</span>
                        </div>
                        <div className="text-[10px] font-mono text-lg-text-primary truncate">
                          {info.lastContributor.name || info.lastContributor.email || '—'}
                        </div>
                        <div className="text-[9px] font-mono text-lg-text-secondary truncate" title={info.lastCommitMessage}>
                          {info.lastCommitMessage || '—'}
                        </div>
                        <div className="text-[9px] font-mono text-lg-text-secondary flex items-center justify-between">
                          <span>{info.lastEditedAt ? timeAgo(info.lastEditedAt) : '—'}</span>
                          {info.sizeBytes > 0 && <span>{formatBytes(info.sizeBytes)}</span>}
                        </div>
                      </button>
                    ))}
                  </div>}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Footer */}
        {!loading && (
          <div className="flex items-center justify-between px-4 py-3 border-t border-lg-border shrink-0 gap-3">
            {conflicts.length > 0 ? (
              <div className="text-[10px] font-mono text-lg-text-secondary">
                {allChoicesMade
                  ? 'All conflicts have a choice — complete the cherry-pick to commit.'
                  : chosenCount > 0
                    ? `Pick a side for each file (${chosenCount}/${conflicts.length} chosen).`
                    : 'Accept yours or incoming, or choose file by file.'}
              </div>
            ) : <div />}
            <div className="flex gap-2 shrink-0">
              <ActionBtn
                onClick={abort}
                disabled={task.blocked || stale || !sourceHead}
                color="#e84545"
                size="sm"
                style={{ height: 28, paddingLeft: 12, paddingRight: 12, fontSize: 11, fontFamily: 'var(--lg-font-mono)' }}
              >
                Abort
              </ActionBtn>
              <button
                onClick={() => finalize()}
                disabled={task.blocked || stale || !sourceHead || (conflicts.length > 0 && !allChoicesMade)}
                className="px-3 h-7 rounded text-[11px] font-mono bg-lg-success/20 border border-lg-success/60 text-lg-success hover:bg-lg-success/30 transition-colors disabled:opacity-40"
                title={conflicts.length > 0 && !allChoicesMade ? 'Accept one side, or pick a side for every conflicted file first' : undefined}
              >
                {working ? 'Completing…' : 'Complete cherry-pick'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  </>
}
