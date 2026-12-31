import React, { useMemo, useState } from 'react'
import { readableBlueprintName, type BlueprintChangeItem, type BlueprintReview } from '@/lib/blueprintChanges'
import { BlueprintFieldValue } from './BlueprintFieldValue'
import './BlueprintChangesView.css'

type Category = 'all' | BlueprintChangeItem['category']
const priority = { logic: 0, properties: 1, unknown: 2, presentation: 3 }
const kindLabels: Record<string, string> = { commented: 'Comment' }
const kindLabel = (kind: string) => kindLabels[kind] ?? kind[0].toUpperCase() + kind.slice(1)

export function BlueprintChangesView({ review, labels, onOpenNode, onRaw }: { review: BlueprintReview; labels: { left: string; right: string }; onOpenNode(item: BlueprintChangeItem): void; onRaw(): void }) {
  const { left, right } = review.comparison
  const [query, setQuery] = useState(''), [chosen, setCategory] = useState<Category>('all'), [selected, setSelected] = useState(''), [visible, setVisible] = useState(100), [fields, setFields] = useState(60)
  const count = (category: Category) => category === 'all' ? review.items.length : review.items.filter(item => item.category === category).length
  const filters = ([['all', 'All changes'], ['logic', 'Graph logic'], ['properties', 'Properties'], ['presentation', 'Layout / comments'], ['unknown', 'Needs review']] as const).map(([value, name]) => ({ value, name, count: count(value) })).filter(filter => filter.value === 'all' || filter.count)
  // A refresh can empty the chosen category; its button is gone, so show everything.
  const category = filters.some(filter => filter.value === chosen) ? chosen : 'all'
  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase()
    return review.items.filter(item => (category === 'all' || item.category === category) && (!needle || [item.group, item.title, item.context, item.summary, ...item.paths, ...item.details.map(field => field.path)].join(' ').toLocaleLowerCase().includes(needle))).sort((a, b) => priority[a.category] - priority[b.category])
  }, [review, query, category])
  const groups = useMemo(() => {
    const result = new Map<string, typeof filtered>()
    for (const item of filtered.slice(0, visible)) { const group = result.get(item.group) ?? []; group.push(item); result.set(item.group, group) }
    return result
  }, [filtered, visible])
  const item = filtered.find(item => item.key === selected) ?? filtered[0]
  const unknown = count('unknown')
  return <section className="bpc" aria-label={review.hasGraphs ? 'Blueprint changes' : 'Asset changes'}>
    {review.hasGraphs && !review.comparable && <p className="bpc-warning" role="alert">Graph comparison unavailable. {left.reason ?? right.reason ?? 'A revision has no decoded Blueprint graphs.'} Unknown data is not treated as absent.</p>}
    <div className="bpc-tools"><div className="bpc-filters" role="group" aria-label="Blueprint change filters">{filters.map(filter => <button key={filter.value} className="lg-toolbar-control" aria-pressed={category === filter.value} onClick={() => { setCategory(filter.value); setVisible(100); setFields(60) }}>{filter.name} <span>{filter.count}</span></button>)}</div>
      <input className="uar-filter" aria-label="Search Blueprint changes" placeholder={review.hasGraphs ? 'Search functions, nodes or fields…' : 'Search names or fields…'} value={query} onChange={event => { setQuery(event.target.value); setVisible(100) }} />
      <button className="lg-toolbar-control" title="All saved export differences, including generated data" onClick={onRaw}>Serialized details ({review.raw.length})</button></div>
    <div className="bpc-workspace">
      <nav className="bpc-list" aria-label="Changes by graph">{Array.from(groups, ([group, items]) => <section key={group}><h3>{group}<span>{filtered.filter(item => item.group === group).length}</span></h3>{items.map(change => <button key={change.key} className="bpc-change" aria-pressed={change.key === item?.key} onClick={() => { setSelected(change.key); setFields(60) }}><span className={'bpc-kind bpc-' + change.kind}>{kindLabel(change.kind)}</span><strong>{change.title}</strong><small>{change.summary}{change.context && <span> · {change.context}</span>}</small></button>)}</section>)}
        {!filtered.length && <p className="bpc-empty">{query ? 'No matching changes.' : !review.raw.length ? 'No differences in decoded objects/properties. Other package data may still differ.' : 'No decoded user changes. Review serialized details and coverage for other package differences.'}</p>}
        {filtered.length > visible && <button className="lg-toolbar-control" onClick={() => setVisible(value => value + 100)}>Show 100 more changes</button>}
      </nav>
      <article className="bpc-detail" aria-label="Change details">
        {item ? <>
          <div className="bpc-detail-heading"><div><small>{[item.group, item.context].filter(Boolean).join(' · ')}</small><h3>{item.title}</h3><p>{kindLabel(item.kind)} · {item.summary}</p></div>{item.graphKey && <button className="lg-toolbar-control" onClick={() => onOpenNode(item)}>{item.nodeId ? 'Show node in Preview' : 'Show graph in Preview'}</button>}</div>
          {item.category === 'unknown' && <p className="bpc-warning">This record is not fully understood. The preview can show decoded values, but cannot confirm a complete semantic change.</p>}
          {item.details.length ? <table className="bpc-values"><thead><tr><th>Changed field</th><th>{labels.left}</th><th>{labels.right}</th></tr></thead><tbody>{item.details.slice(0, fields).map((field, index) => <tr key={field.path + index}><th title={field.path}>{readableBlueprintName(field.path)}</th><td><BlueprintFieldValue value={field.before} other={field.after} present={field.beforePresent} side="before"/></td><td><BlueprintFieldValue value={field.after} other={field.before} present={field.afterPresent} side="after"/></td></tr>)}</tbody></table> : <p className="bpc-empty">{item.kind === 'added' ? 'This item exists only in the selected revision.' : item.kind === 'removed' ? 'This item exists only in the base revision.' : 'No additional decoded field differences are available.'}</p>}
          {item.details.length > fields && <button className="lg-toolbar-control" onClick={() => setFields(value => value + 60)}>Show 60 more fields</button>}
          <details className="bpc-saved"><summary>Saved identities and raw values</summary>{item.paths.map(path => <code key={path}>{path}</code>)}<div className="bpc-raw-values"><div><strong>{labels.left}</strong><pre>{item.left ? JSON.stringify(item.left, null, 2) : 'Absent / unavailable'}</pre></div><div><strong>{labels.right}</strong><pre>{item.right ? JSON.stringify(item.right, null, 2) : 'Absent / unavailable'}</pre></div></div></details>
        </> : <p className="bpc-empty">Select a change to read its values.</p>}
      </article>
    </div>
    <details className="bpc-coverage"><summary>{unknown ? `${unknown} record${unknown === 1 ? ' needs' : 's need'} review · ` : ''}Coverage and limits{review.diagnostics.length > 0 ? ` · ${review.diagnostics.length} reader diagnostics` : ''}</summary><span>{review.generated.length} compiled/generated export changes remain in Serialized details. Native byte changes alone do not prove a behavior change.</span><span>Tagged defaults, components and widget properties are compared as saved. Inherited defaults, generated bytecode and runtime behavior are not reconstructed.</span>{review.diagnostics.map(message => <p key={message}>{message}</p>)}</details>
  </section>
}
