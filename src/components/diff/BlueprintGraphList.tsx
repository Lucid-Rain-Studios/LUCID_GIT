import React, { useState } from 'react'
import type { BlueprintChoiceItem } from './BlueprintChoice'

/** Graphs of one Blueprint with their change counts. `children` holds the list's filter controls. */
export function BlueprintGraphList({ id, label, value, items, selectedItem, onChange, children }: { id: string; label: string; value: string; items: BlueprintChoiceItem[]; selectedItem?: BlueprintChoiceItem; onChange(value: string): void; children?: React.ReactNode }) {
  const [query, setQuery] = useState('')
  const needle = query.trim().toLocaleLowerCase()
  // Keep the open graph listed when the change filter would hide it.
  const listed = selectedItem && !items.some(item => item.value === value) ? [selectedItem, ...items] : items
  const shown = needle ? listed.filter(item => item.name.toLocaleLowerCase().includes(needle)) : listed
  return <div className="bp-graph-list" id={id}>
    {(listed.length > 7 || query) && <input type="search" aria-label="Search graphs" placeholder="Search graphs…" value={query} onChange={event => setQuery(event.target.value)}/>}
    <ul aria-label={label}>{shown.map(item => <li key={item.value}><button type="button" className={item.muted ? 'bp-graph-unchanged' : undefined} aria-current={item.value === value ? 'true' : undefined} title={item.title ?? item.name} onClick={() => onChange(item.value)}>
      <span className="bp-choice-name">{item.name}</span>{item.detail && <span className="bp-choice-detail" style={{ color: item.color }}>{item.detail}</span>}
    </button></li>)}</ul>
    {needle && !shown.length && <small>No matching graphs.</small>}
    {children}
  </div>
}
