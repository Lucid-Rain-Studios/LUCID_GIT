import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Focus, Minus, Plus, SlidersHorizontal } from 'lucide-react'
import { BlueprintChoice } from './BlueprintChoice'
import { changeFilters, type ChangeFilter } from '../../lib/mapReview'

/** The one row of options above a preview. Each viewer adds its own controls to it. */
export const PreviewToolbar = createContext<HTMLElement | null>(null)

/** Controls of one viewer. Without a surrounding review they stay in place. */
export function PreviewTools({ children }: { children: ReactNode }) {
  const host = useContext(PreviewToolbar)
  return host ? createPortal(children, host) : <div className="uar-options">{children}</div>
}

export function PreviewZoom({ value, fitLabel, subject, onFit, onZoom }: { value: number; fitLabel: string; subject: string; onFit(): void; onZoom(factor: number): void }) {
  return <div className="uar-zoom" role="group" aria-label="Zoom">
    <button className="lg-toolbar-control lg-icon-control" aria-label={fitLabel} title={fitLabel} onClick={onFit}><Focus size={14}/></button>
    <button className="lg-toolbar-control lg-icon-control" aria-label={`Zoom ${subject} out`} title="Zoom out" onClick={() => onZoom(1 / 1.5)}><Minus size={14}/></button>
    <small>{Math.round(value * 100)}%</small>
    <button className="lg-toolbar-control lg-icon-control" aria-label={`Zoom ${subject} in`} title="Zoom in" onClick={() => onZoom(1.5)}><Plus size={14}/></button>
  </div>
}

export function ChangeFilterChoice({ value, counts, onChange }: { value: ChangeFilter; counts: Record<ChangeFilter, number>; onChange(value: ChangeFilter): void }) {
  const colors: Partial<Record<ChangeFilter, string>> = { added: 'var(--lg-success)', modified: 'var(--lg-warning)', removed: 'var(--lg-error)' }
  return <BlueprintChoice id="uar-change-filter" label="Show changes" value={value} items={changeFilters.map(item => ({ value: item.value, name: item.name, detail: counts[item.value].toLocaleString(), color: colors[item.value] ?? 'var(--lg-text-secondary)' }))} onChange={next => onChange(next as ChangeFilter)}/>
}

/** Rarely used settings behind one button. */
export function PreviewMenu({ label, children }: { label: string; children(close: () => void): ReactNode }) {
  const root = useRef<HTMLDetailsElement>(null)
  const close = () => { if (root.current) root.current.open = false }
  useEffect(() => {
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) close() }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [])
  return <details className="uar-menu" ref={root} onKeyDown={event => {
    if (event.key !== 'Escape' || !root.current?.open) return
    event.preventDefault(); event.stopPropagation(); close(); root.current.querySelector('summary')?.focus()
  }}>
    <summary className="lg-toolbar-control"><SlidersHorizontal size={14} aria-hidden="true"/><span>{label}</span></summary>
    <div className="uar-menu-panel">{children(close)}</div>
  </details>
}
