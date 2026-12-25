import React from 'react'
import { useOperationStore } from '@/stores/operationStore'

/** Subscribes on its own so progress ticks do not re-render a list of thousands of files. */
export function BatchUnlockProgress() {
  const step = useOperationStore(s => s.latestStep?.id === 'unlock-batch' ? s.latestStep : null)
  const total = step?.total
  const current = step?.current ?? 0
  const percent = total ? Math.round(current / total * 100) : undefined
  // Every file is processed but the final server check is still running.
  const checking = total !== undefined && current >= total
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 5, fontSize: 11.5, color: '#9aa3b7' }}>
        <span>{total === undefined ? 'Preparing unlocks…'
          : checking ? 'Confirming with the lock server…'
          : `${current.toLocaleString()} of ${total.toLocaleString()} processed`}</span>
        {total !== undefined && !checking && <span>{(total - current).toLocaleString()} remaining · {percent}%</span>}
      </div>
      <div role="progressbar" aria-label="Unlock progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
        style={{ height: 6, borderRadius: 3, background: '#1b2433', overflow: 'hidden' }}>
        <div style={{ height: '100%', width: `${percent ?? 0}%`, background: '#2dbd6e', transition: 'width 0.3s ease' }} />
      </div>
    </div>
  )
}
