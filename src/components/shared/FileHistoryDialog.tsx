import React from 'react'
import { FileDetails } from './FileDetailsSidePanel'
import { useDialogOverlayDismiss } from '@/lib/useDialogOverlayDismiss'

export function FileHistoryDialog({ repoPath, filePath, onClose }: {
  repoPath: string; filePath: string; onClose: () => void
}) {
  const modal = useDialogOverlayDismiss(onClose, true, 'File history')
  return <div {...modal} style={{ position: 'fixed', inset: 0, zIndex: 200, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(0,0,0,0.55)', padding: 16 }}>
    <div style={{ display: 'flex', flexDirection: 'column', width: 'min(672px, 100%)', height: '70vh', minHeight: 0, overflow: 'hidden', borderRadius: 10, border: '1px solid var(--lg-border)', background: 'var(--lg-bg-primary)', color: 'var(--lg-text-primary)', boxShadow: '0 24px 64px rgba(0,0,0,0.5)' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '12px 16px', borderBottom: '1px solid var(--lg-border)' }}>
        <strong>File history · recent commits</strong>
        <button className="lg-toolbar-control" onClick={onClose} aria-label="Close file history">Close</button>
      </div>
      <FileDetails key={`${repoPath}|${filePath}`} repoPath={repoPath} filePath={filePath} hash="HEAD" historyOnly />
    </div>
  </div>
}
