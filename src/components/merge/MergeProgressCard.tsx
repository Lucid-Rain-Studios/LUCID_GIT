import { useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, ChevronUp, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import './MergeProgressCard.css'

interface Props {
  label: string
  stage: string
  context: string
  detail?: string
  progress?: number
  error?: string | null
  onDetails?: () => void
  onDismiss?: () => void
  needsAttention?: boolean
  autoDismiss?: boolean
}

export function MergeProgressCard({ label, stage, context, detail, progress, error, onDetails, onDismiss, needsAttention, autoDismiss }: Props) {
  const shouldFade = autoDismiss && !!onDismiss && !error && !needsAttention
  // A new failure or a result that needs reading opens the card again; ordinary steps do not.
  const news = JSON.stringify([!!needsAttention, error ?? null, !!onDismiss && !autoDismiss])
  const [view, setView] = useState<{ news: string; mode: 'open' | 'collapsed' | 'dismissed' }>({ news, mode: 'open' })
  if (view.news !== news) setView({ news, mode: 'open' })
  const mode = view.news === news ? view.mode : 'open'
  const show = (next: typeof mode) => setView({ news, mode: next })

  // Unfinished work stays reachable from the status bar. A finished result fades out as a collapsed card.
  if (mode === 'dismissed' && !shouldFade) return createPortal(
    <button className="merge-progress-restore" title={`Show message: ${stage}`} onClick={() => show('open')}>
      {needsAttention ? '⚠ ' : ''}{stage}
    </button>,
    document.getElementById('dismissed-progress') ?? document.body,
  )
  const collapsed = mode !== 'open'
  return createPortal(
    <section
      className={cn('merge-progress-notice', shouldFade && 'merge-progress-notice--expiring', collapsed && 'merge-progress-notice--collapsed')}
      aria-label={label}
      onAnimationEnd={shouldFade ? event => {
        if (event.target === event.currentTarget && event.animationName === 'merge-progress-fade-out') onDismiss?.()
      } : undefined}
    >
      <div className="merge-progress-header">
        <div role="status"><strong title={collapsed ? stage : undefined}>{collapsed && needsAttention ? '⚠ ' : ''}{stage}</strong>{!collapsed && <span>{context}</span>}</div>
        <button aria-label={collapsed ? 'Expand message' : 'Collapse message'} title={collapsed ? 'Expand' : 'Collapse'} aria-expanded={!collapsed} onClick={() => show(collapsed ? 'open' : 'collapsed')}>
          {collapsed ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>
        <button aria-label="Dismiss" title={onDismiss ? 'Dismiss' : 'Dismiss (reopen from the status bar)'} onClick={onDismiss ?? (() => show('dismissed'))}><X size={14} /></button>
      </div>
      {!collapsed && <>
      {detail && <p className="merge-progress-detail">{detail}</p>}
      {progress !== undefined && <progress aria-label="Transfer progress" value={progress} max={100} />}
      {error && <p role="alert" className={onDetails && 'merge-progress-error--short'}>{error}</p>}
      {onDetails && <div className="merge-progress-actions">
        <button onClick={onDetails}>{needsAttention ? 'Review issue' : 'View details'}</button>
      </div>}
      </>}
    </section>,
    document.getElementById('repository-progress') ?? document.body,
  )
}
