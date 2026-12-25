import { isGitHubLockOwner } from '../../../electron/util/github-login'
import React, { useState, useEffect, useRef } from 'react'
import { FileStatus, Lock, ipc } from '@/ipc'
import { useLockStore } from '@/stores/lockStore'
import { useForecastStore } from '@/stores/forecastStore'
import { useAuthStore } from '@/stores/authStore'
import { useDialogStore } from '@/stores/dialogStore'
import { useAssetViewerStore } from '@/stores/assetViewerStore'
import { BlueprintFileAction } from '@/components/shared/BlueprintFileAction'
import { AppCheckbox } from '@/components/ui/AppCheckbox'
import { FilePathText } from '@/components/ui/FilePathText'
import { AppRightSelectionItem, AppRightSelectionOptions, AppRightSelectionSeparator } from '@/components/ui/AppRightSelectionOptions'
import { HunkStagingDialog } from './HunkStagingDialog'
import { FileHistoryDialog } from '@/components/shared/FileHistoryDialog'
import { useRowPin } from '@/components/ui/VirtualRows'

interface FileRowProps {
  file: FileStatus
  repoPath: string
  selected: boolean
  lock: Lock | null
  currentUserName: string | null
  isMultiSelected?: boolean
  checkboxChecked?: boolean
  onSelect: (e: React.MouseEvent) => void
  onRefresh: () => void
  onToggleCheckbox?: () => void
  onBlameDeps?: (file: FileStatus) => void
  onMultiContextMenu?: (e: React.MouseEvent) => void
}

const STATUS_COLOR: Record<string, string> = {
  M: '#f5a832', A: '#2ec573', D: '#e84545',
  R: '#4d9dff', C: '#4d9dff', U: '#e84545',
  '?': '#a27ef0', '!': '#8b94b0',
}
const STATUS_BG: Record<string, string> = {
  M: 'rgba(245,168,50,0.15)',  A: 'rgba(46,197,115,0.15)',  D: 'rgba(232,69,69,0.15)',
  R: 'rgba(77,157,255,0.15)',  C: 'rgba(77,157,255,0.15)',  U: 'rgba(232,69,69,0.15)',
  '?': 'rgba(162,126,240,0.15)', '!': 'rgba(139,148,176,0.1)',
}


function LockIcon({ color }: { color: string }) {
  return (
    <svg width="9" height="9" viewBox="0 0 12 12" fill="none" style={{ flexShrink: 0 }}>
      <rect x="2.2" y="5.4" width="7.6" height="5" rx="1.4" stroke={color} strokeWidth="1.2" />
      <path d="M3.8 5.4V4a2.2 2.2 0 1 1 4.4 0v1.4" stroke={color} strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  )
}

export function FileRow({
  file, repoPath, selected, lock, currentUserName, isMultiSelected, checkboxChecked, onSelect, onRefresh, onToggleCheckbox, onBlameDeps, onMultiContextMenu,
}: FileRowProps) {
  const isUEAsset = /\.(uasset|umap|udk|upk)$/i.test(file.path)
  const isImgAsset = /\.(png|jpg|jpeg|tga|bmp|tiff|tif|dds|exr|hdr)$/i.test(file.path)
  const isPreviewable = isUEAsset || isImgAsset
  const forecastConflicts = useForecastStore(s => s.conflicts)
  const openViewer = useAssetViewerStore(s => s.open)
  const fileConflicts = forecastConflicts.filter(c => c.filePath === file.path || c.filePath.endsWith('/' + file.path))
  const lockFile = useLockStore(s => s.lockFile)
  const unlockFile = useLockStore(s => s.unlockFile)
  const watchFile = useLockStore(s => s.watchFile)
  const isAdmin = useAuthStore(s => s.isAdmin(repoPath))
  const dialog  = useDialogStore()

  const effectiveStatus = file.staged ? file.indexStatus : file.workingStatus
  const statusColor     = STATUS_COLOR[effectiveStatus] ?? '#8b94b0'
  const statusBg        = STATUS_BG[effectiveStatus]    ?? 'transparent'
  const isUntracked     = effectiveStatus === '?'

  const fileName = file.path.includes('/') || file.path.includes('\\')
    ? file.path.replace(/\\/g, '/').split('/').pop()!
    : file.path
  const dir = file.path.replace(/\\/g, '/').includes('/')
    ? file.path.replace(/\\/g, '/').slice(0, file.path.replace(/\\/g, '/').lastIndexOf('/'))
    : ''

  const fullPath   = `${repoPath.replace(/\\/g, '/')}/${file.path.replace(/\\/g, '/')}`
  const isLockedByMe    = isGitHubLockOwner(lock, currentUserName)
  const isLockedByOther = lock !== null && !isLockedByMe

  const [ctx, setCtx]   = useState<{ x: number; y: number } | null>(null)
  const ctxRef = useRef<HTMLDivElement>(null)
  const [hunkMode, setHunkMode] = useState<'stage' | 'unstage' | null>(null)
  const [showHistory, setShowHistory] = useState(false)
  // Scrolling must not close this row's menu or dialogs.
  useRowPin(ctx !== null || hunkMode !== null || showHistory)
  // Hunk-level staging makes sense only for tracked text files with content
  // changes. Untracked, deleted, renamed, or binary changes have no hunks to
  // pick from.
  const canStageHunks = !isLockedByOther && !isUntracked && effectiveStatus !== 'D' && effectiveStatus !== 'R'

  useEffect(() => {
    if (!ctx) return
    const handler = (e: MouseEvent) => {
      if (ctxRef.current && !ctxRef.current.contains(e.target as Node)) setCtx(null)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [ctx])

  const toggleStage = async () => {
    if (isLockedByOther) { alert(`Cannot stage "${file.path}" — locked by ${lock!.owner.name}`); return }
    try {
      if (file.staged) await ipc.unstage(repoPath, [file.path])
      else             await ipc.stage(repoPath, [file.path])
    } catch (e) { await dialog.alert({ title: 'Could not change staging', message: String(e) }) }
    finally { onRefresh() }
  }

  const close = () => setCtx(null)
  const doDiscard = async () => {
    close()
    const ok = await dialog.confirm({
      title: isUntracked ? 'Delete file' : 'Discard changes',
      message: `${isUntracked ? 'Delete' : 'Discard changes to'} "${file.path}"?`,
      detail: 'This cannot be undone.',
      confirmLabel: isUntracked ? 'Delete' : 'Discard',
      danger: true,
    })
    if (!ok) return
    try {
      await ipc.discard(repoPath, [file.path], isUntracked)
    } catch (e) {
      await dialog.alert({ title: 'Error', message: String(e) })
      return
    }
    try {
      if (lock && isLockedByMe) await unlockFile(repoPath, file.path, false, lock.id)
    } catch (e) {
      onRefresh()
      await dialog.alert({ title: 'Changes discarded', message: `Could not unlock "${file.path}": ${String(e)}` })
      return
    }
    onRefresh()
  }
  const doIgnoreFile   = async () => { close(); try { await ipc.addToGitignore(repoPath, file.path); onRefresh() } catch (e) { await dialog.alert({ title: 'Error', message: String(e) }) } }
  const doIgnoreFolder = async () => { close(); if (!dir) return; try { await ipc.addToGitignore(repoPath, dir + '/'); onRefresh() } catch (e) { await dialog.alert({ title: 'Error', message: String(e) }) } }
  const doCopyFullPath = () => { close(); navigator.clipboard.writeText(fullPath) }
  const doCopyRelPath  = () => { close(); navigator.clipboard.writeText(file.path) }
  const doShowInExplorer = () => { close(); ipc.showInFolder(repoPath, file.path) }
  const doOpenVSCode     = () => { close(); ipc.openExternal(`vscode://file/${fullPath}`) }
  const doOpenDefault    = () => { close(); ipc.openPath(repoPath, file.path) }
  const doLock    = async () => { close(); try { await lockFile(repoPath, file.path) } catch (e) { await dialog.alert({ title: 'Error', message: String(e) }) } }
  const doUnlock  = async (force = false) => {
    close()
    if (force) {
      const ok = await dialog.confirm({ title: 'Force unlock', message: `Force-unlock "${file.path}"?`, detail: 'The current lock owner will lose their lock.', confirmLabel: 'Force Unlock', danger: true })
      if (!ok) return
    }
    try { await unlockFile(repoPath, file.path, force) } catch (e) { await dialog.alert({ title: 'Error', message: String(e) }) }
  }
  const doWatch = async () => { close(); await watchFile(repoPath, file.path) }

  const checkColor = file.staged ? '#2ec573' : '#f5a832'
  const checked = checkboxChecked ?? file.staged

  return (
    <div style={{ position: 'relative' }}>
      <div
        onClick={onSelect}
        onContextMenu={e => {
          e.preventDefault()
          if (isMultiSelected && onMultiContextMenu) onMultiContextMenu(e)
          else setCtx({ x: e.clientX, y: e.clientY })
        }}
        style={{
          display: 'flex', alignItems: 'center', gap: 8,
          height: 36, paddingLeft: 10, paddingRight: 10,
          background: selected ? '#242a3d' : isMultiSelected ? '#1b2035' : 'transparent',
          borderLeft: `2px solid ${selected ? '#e8622f' : isMultiSelected ? 'rgba(232,98,47,0.4)' : 'transparent'}`,
          borderBottom: '1px solid #252d42',
          cursor: 'pointer', transition: 'background 0.1s',
          opacity: isLockedByOther ? 0.75 : 1,
        }}
        onMouseEnter={e => { if (!selected && !isMultiSelected) e.currentTarget.style.background = '#1e2436' }}
        onMouseLeave={e => { if (!selected && !isMultiSelected) e.currentTarget.style.background = 'transparent' }}
      >
        <AppCheckbox checked={checked} onChange={onToggleCheckbox ?? toggleStage} color={checkColor} />

        {/* Status pill */}
        <span style={{
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          width: 18, height: 18, borderRadius: 4, flexShrink: 0,
          background: isUntracked && checked ? STATUS_BG.A : statusBg,
          color: isUntracked && checked ? STATUS_COLOR.A : statusColor,
          fontFamily: 'var(--lg-font-mono)', fontSize: 11, fontWeight: 700,
        }}>{effectiveStatus === '?' || effectiveStatus === 'A' ? '+' : effectiveStatus}</span>

        {/* Name + dir */}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{
              fontFamily: 'var(--lg-font-mono)', fontSize: 12, fontWeight: 500,
              color: '#dde1f0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>{fileName}</span>

            {/* Forecast warning badge */}
            {fileConflicts.length > 0 && (
              <span
                title={`${fileConflicts.length} remote branch${fileConflicts.length !== 1 ? 'es' : ''} ahead — possible conflict`}
                style={{
                  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                  width: 14, height: 14, borderRadius: '50%', flexShrink: 0,
                  background: fileConflicts[0].severity === 'high' ? 'rgba(232,69,69,0.2)' : 'rgba(245,168,50,0.2)',
                  color: fileConflicts[0].severity === 'high' ? '#e84545' : '#f5a832',
                  fontSize: 9, fontWeight: 700, cursor: 'default',
                }}
              >!</span>
            )}

            {/* Lock badge */}
            {isLockedByMe && (
              <span style={{
                display: 'inline-flex', alignItems: 'center', gap: 3,
                paddingLeft: 4, paddingRight: 6, height: 16, borderRadius: 10, flexShrink: 0,
                background: 'rgba(46,197,115,0.15)', border: '1px solid rgba(46,197,115,0.4)',
                color: '#2ec573', fontFamily: 'var(--lg-font-mono)', fontSize: 10, fontWeight: 600,
              }} title="Locked by you">
                <LockIcon color="#2ec573" />
                You
              </span>
            )}
            {isLockedByOther && (
              <span style={{
                display: 'inline-flex', alignItems: 'center', gap: 3,
                paddingLeft: 4, paddingRight: 6, height: 16, borderRadius: 10, flexShrink: 0,
                background: 'rgba(232,98,47,0.15)', border: '1px solid rgba(232,98,47,0.4)',
                color: '#e8622f', fontFamily: 'var(--lg-font-mono)', fontSize: 10, fontWeight: 600,
              }} title={`Locked by ${lock!.owner.name}`}>
                <LockIcon color="#e8622f" />
                {lock!.owner.login}
              </span>
            )}
          </div>
          {dir && (
            <FilePathText path={file.path} style={{
              fontFamily: 'var(--lg-font-mono)', fontSize: 10, color: '#4e5870',
              display: 'block',
            }} />
          )}
        </div>
      </div>

      {/* Context menu */}
      {ctx && (
        <AppRightSelectionOptions x={ctx.x} y={ctx.y} minWidth={200} menuRef={ctxRef}>
          <BlueprintFileAction repoPath={repoPath} filePath={file.path} revision={file.staged ? 'INDEX' : 'WORKING'} onClose={close} />
          <AppRightSelectionItem
            label={onToggleCheckbox ? (checked ? 'Deselect for commit' : 'Select for commit') : (file.staged ? 'Unstage whole file' : 'Stage whole file')}
            disabled={isLockedByOther}
            title={isLockedByOther ? `Locked by ${lock!.owner.name}` : undefined}
            onClick={() => { close(); (onToggleCheckbox ?? toggleStage)() }}
          />
          <AppRightSelectionItem label="File history" onClick={() => { close(); setShowHistory(true) }} />
          <AppRightSelectionItem label={isUntracked ? 'Delete file…' : 'Discard changes…'} onClick={doDiscard} danger />
          {canStageHunks && (
            <AppRightSelectionItem
              label={file.staged ? 'Unstage hunks…' : 'Stage hunks…'}
              onClick={() => { close(); setHunkMode(file.staged ? 'unstage' : 'stage') }}
            />
          )}
          <AppRightSelectionSeparator />
          <AppRightSelectionItem label="Ignore file"                onClick={doIgnoreFile} />
          {dir && <AppRightSelectionItem label="Ignore folder"      onClick={doIgnoreFolder} />}
          <AppRightSelectionSeparator />
          <AppRightSelectionItem label="Copy file path"             onClick={doCopyFullPath} />
          <AppRightSelectionItem label="Copy relative path"         onClick={doCopyRelPath} />
          <AppRightSelectionSeparator />
          <AppRightSelectionItem label="Show in Explorer"           onClick={doShowInExplorer} />
          <AppRightSelectionItem label="Open in VS Code"            onClick={doOpenVSCode} />
          <AppRightSelectionItem label="Open with default app"      onClick={doOpenDefault} />
          <AppRightSelectionSeparator />
          {!lock && <AppRightSelectionItem label="Lock file"        onClick={doLock} />}
          {isLockedByMe && <AppRightSelectionItem label="Unlock"   onClick={() => doUnlock(false)} />}
          {isLockedByOther && <>
            <AppRightSelectionItem label={`Locked by ${lock!.owner.name}`} disabled />
            <AppRightSelectionItem
              label="Force unlock…"
              onClick={isAdmin ? () => doUnlock(true) : undefined}
              disabled={!isAdmin}
              danger={isAdmin}
              title={isAdmin ? undefined : 'Admin access required'}
            />
            <AppRightSelectionItem label="Notify me when unlocked"  onClick={doWatch} />
          </>}
          {isPreviewable && <>
            <AppRightSelectionSeparator />
            <AppRightSelectionItem label="Preview file" onClick={() => { close(); openViewer(repoPath, file.path) }} />
          </>}
          {isUEAsset && onBlameDeps && <>
            <AppRightSelectionItem label="Blame with dependencies" onClick={() => { close(); onBlameDeps(file) }} />
          </>}
        </AppRightSelectionOptions>
      )}

      {showHistory && <FileHistoryDialog key={`${repoPath}|${file.path}`} repoPath={repoPath} filePath={file.path} onClose={() => setShowHistory(false)} />}

      {hunkMode && (
        <HunkStagingDialog
          repoPath={repoPath}
          filePath={file.path}
          reverse={hunkMode === 'unstage'}
          onClose={() => setHunkMode(null)}
          onComplete={() => { setHunkMode(null); onRefresh() }}
        />
      )}
    </div>
  )
}
