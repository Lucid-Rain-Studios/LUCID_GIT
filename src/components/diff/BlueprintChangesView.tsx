import React, { useMemo, useState } from 'react'
import type { BlueprintComparison } from '@/ipc'
import { blueprintChanges, readableBlueprintName } from '@/lib/blueprintChanges'
import { displayValue } from '@/lib/unrealAssetReview'
import type { AssetObjectChange } from '@/lib/unrealAssetReview'
import './BlueprintChangesView.css'

export function BlueprintChangesView({ comparison, rawChanges, labels, onOpenNode, onRaw }: { comparison: BlueprintComparison; rawChanges?: AssetObjectChange[]; labels: { left: string; right: string }; onOpenNode(graphKey: string, nodeId?: string): void; onRaw(): void }) {
  const review = useMemo(() => blueprintChanges(comparison, rawChanges), [comparison, rawChanges])
  const [query, setQuery] = useState(''), [category, setCategory] = useState('all'), [selected, setSelected] = useState(''), [visible, setVisible] = useState(100), [fields, setFields] = useState(60)
  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase()
    const priority = { logic: 0, properties: 1, unknown: 2, presentation: 3 }
    return review.items.filter(item => (category === 'all' || item.category === category) && (!needle || [item.group, item.title, item.summary, ...item.paths, ...item.details.map(field => field.path)].join(' ').toLocaleLowerCase().includes(needle))).sort((a, b) => priority[a.category] - priority[b.category])
  }, [review, query, category])
  const groups = useMemo(() => {
    const result = new Map<string, typeof filtered>()
    for (const item of filtered.slice(0, visible)) { const group = result.get(item.group) ?? []; group.push(item); result.set(item.group, group) }
    return result
  }, [filtered, visible])
  const item = filtered.find(item => item.key === selected) ?? filtered[0]
  const counts = { logic: review.items.filter(item => item.category === 'logic').length, presentation: review.items.filter(item => item.category === 'presentation').length, properties: review.items.filter(item => item.category === 'properties').length, unknown: review.items.filter(item => item.category === 'unknown').length }
  return <section className="bpc" aria-label="Blueprint changes">
    <div className="bpc-intro"><div><strong>Blueprint changes</strong><p>Review nodes, designer properties and defaults by graph. Layout and comments have their own category.</p></div><button className="lg-toolbar-control" onClick={onRaw}>Serialized details ({review.raw.length})</button></div>
    {!review.comparable && <p className="bpc-warning" role="alert">Graph comparison unavailable. {comparison.left.reason ?? comparison.right.reason ?? 'A revision has no decoded Blueprint graphs.'} Unknown data is not treated as absent.</p>}
    <div className="bpc-filters" aria-label="Blueprint change filters">{[['all', 'All changes', review.items.length], ['logic', 'Graph nodes', counts.logic], ['properties', 'Properties', counts.properties], ['presentation', 'Layout / comments', counts.presentation], ['unknown', 'Needs review', counts.unknown]].map(([value, label, count]) => <button key={value} className="lg-toolbar-control" aria-pressed={category === value} onClick={() => { setCategory(String(value)); setVisible(100); setFields(60) }}>{label} <span>{count}</span></button>)}</div>
    <input className="uar-filter" aria-label="Search Blueprint changes" placeholder="Search functions, node titles or changed fields…" value={query} onChange={event => { setQuery(event.target.value); setVisible(100) }} />
    <div className="bpc-workspace">
      <nav className="bpc-list" aria-label="Changes by graph">{Array.from(groups, ([group, items]) => <section key={group}><h3>{group}<span>{filtered.filter(item => item.group === group).length}</span></h3>{items.map(change => <button key={change.key} className="bpc-change" aria-pressed={change.key === item?.key} onClick={() => { setSelected(change.key); setFields(60) }}><span className={'bpc-kind bpc-' + change.category}>{change.kind === 'moved' ? 'Moved' : change.kind === 'commented' ? 'Comment' : change.kind[0].toUpperCase() + change.kind.slice(1)}</span><strong>{change.title}</strong><small>{change.summary}</small></button>)}</section>)}
        {!filtered.length && <p className="bpc-empty">{query ? 'No matching changes.' : category === 'all' ? 'No decoded user changes. Review serialized details and coverage for other package differences.' : 'No changes in this category.'}</p>}
        {filtered.length > visible && <button className="lg-toolbar-control" onClick={() => setVisible(value => value + 100)}>Show 100 more changes</button>}
      </nav>
      <article className="bpc-detail" aria-label="Change details">
        {item ? <>
          <div className="bpc-detail-heading"><div><small>{item.group}</small><h3>{item.title}</h3><p>{item.summary}</p></div>{item.graphKey && <button className="lg-toolbar-control" onClick={() => onOpenNode(item.graphKey!, item.nodeId)}>{item.nodeId ? 'Show node in Preview' : 'Show graph in Preview'}</button>}</div>
          {item.category === 'unknown' && <p className="bpc-warning">This record is not fully understood. The preview can show decoded values, but cannot confirm a complete semantic change.</p>}
          {item.details.length ? <table className="bpc-values"><thead><tr><th>Changed field</th><th>{labels.left}</th><th>{labels.right}</th></tr></thead><tbody>{item.details.slice(0, fields).map((field, index) => <tr key={field.path + index}><th title={field.path}>{readableBlueprintName(field.path)}</th><td><pre>{displayValue(field.before, field.beforePresent)}</pre></td><td><pre>{displayValue(field.after, field.afterPresent)}</pre></td></tr>)}</tbody></table> : <p className="bpc-empty">{item.kind === 'added' ? 'This item exists only in the selected revision.' : item.kind === 'removed' ? 'This item exists only in the base revision.' : 'No additional decoded field differences are available.'}</p>}
          {item.details.length > fields && <button className="lg-toolbar-control" onClick={() => setFields(value => value + 60)}>Show 60 more fields</button>}
          <details className="bpc-saved"><summary>Saved identities and raw values</summary>{item.paths.map(path => <code key={path}>{path}</code>)}<div className="bpc-raw-values"><div><strong>{labels.left}</strong><pre>{item.left ? JSON.stringify(item.left, null, 2) : 'Absent / unavailable'}</pre></div><div><strong>{labels.right}</strong><pre>{item.right ? JSON.stringify(item.right, null, 2) : 'Absent / unavailable'}</pre></div></div></details>
        </> : <p className="bpc-empty">Select a change to read its values.</p>}
      </article>
    </div>
    <footer className="bpc-coverage"><strong>{counts.unknown ? `${counts.unknown} records need review` : 'Decoded graph changes available'}</strong><span>{review.generated.length} compiled/generated export changes remain in Serialized details. Native byte changes alone do not prove a behavior change.</span>{review.diagnostics.length > 0 && <details><summary>Reader diagnostics ({review.diagnostics.length})</summary>{review.diagnostics.map(message => <p key={message}>{message}</p>)}</details>}<span>Tagged defaults, components and widget properties are compared as saved. Inherited defaults, generated bytecode and runtime behavior are not reconstructed.</span></footer>
  </section>
}
