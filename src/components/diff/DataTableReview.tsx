import React, { useMemo, useState } from 'react'
import type { BlueprintComparison } from '@/ipc'
import { dataTableSide, dataTableChanges, dataTableFieldLabel } from '@/lib/dataTableReview'
import { displayValue, revisionName } from '@/lib/unrealAssetReview'

function Value({ value, present }: { value: unknown; present: boolean }) {
  if (!present) return <span style={{ color: 'var(--lg-text-secondary)' }}>Not serialized</span>
  if (value && typeof value === 'object') return <pre style={{ margin: 0, maxHeight: 280, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(value, (key, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const entries = Object.entries(item), counts = new Map<string, number>()
      for (const [name] of entries) counts.set(dataTableFieldLabel(name), (counts.get(dataTableFieldLabel(name)) ?? 0) + 1)
      return Object.fromEntries(entries.map(([name, value]) => [counts.get(dataTableFieldLabel(name)) === 1 ? dataTableFieldLabel(name) : name, value]))
    }
    return item
  }, 2)}</pre>
  return <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{displayValue(value)}</span>
}

export function DataTableReview({ result, single, title, labels, onRetry }: { result: BlueprintComparison; single: boolean; title: string; labels: { left: string; right: string }; onRetry(): void }) {
  const sides = useMemo(() => ({ left: dataTableSide(result.left), right: dataTableSide(result.right) }), [result])
  const comparisons = useMemo(() => dataTableChanges(sides.left, sides.right), [sides])
  const [view, setView] = useState<'contents' | 'changes'>('contents'), [side, setSide] = useState<'left' | 'right'>(result.right.status === 'absent' ? 'left' : 'right')
  const [query, setQuery] = useState(''), [selected, setSelected] = useState(''), [page, setPage] = useState(0), [visible, setVisible] = useState(100)
  const changes = !single && view === 'changes'
  const rows = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase()
    return comparisons.filter(row => (changes ? row.status !== 'unchanged' : !!row[side]) && (!needle || JSON.stringify([row.name, changes ? row.left : row[side], changes ? row.right : null]).toLocaleLowerCase().includes(needle)))
  }, [comparisons, side, changes, query])
  const pages = Math.max(1, Math.ceil(rows.length / 50)), current = Math.min(page, pages - 1)
  const pageRows = rows.slice(current * 50, (current + 1) * 50)
  const row = pageRows.find(row => row.name === selected) ?? pageRows[0]
  const item = row?.[side], error = changes ? sides.left.error || sides.right.error : sides[side].error
  const fields = changes ? row?.changes ?? [] : Object.entries(item?.fields ?? {}).map(([path, value]) => ({ path, before: undefined, beforePresent: false, after: value, afterPresent: true }))
  const choose = (name: string) => { setSelected(name); setVisible(100) }
  const changeView = (value: 'contents' | 'changes') => { setView(value); setSelected(''); setPage(0); setVisible(100) }
  return <section aria-label="Data Table review" style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, gap: 12, padding: 16, color: 'var(--lg-text-primary)', fontFamily: 'var(--lg-font-ui)' }}>
    <header><strong>{title}</strong><div style={{ color: 'var(--lg-text-secondary)', marginTop: 4 }}>Data Table · Read only · {single ? revisionName(result.right.ref) : `${labels.left} ${revisionName(result.left.ref)} → ${labels.right} ${revisionName(result.right.ref)}`}</div></header>
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center' }}>
      <button className="lg-toolbar-control" aria-pressed={view === 'contents'} onClick={() => changeView('contents')}>Contents</button>
      {!single && <button className="lg-toolbar-control" aria-pressed={view === 'changes'} onClick={() => changeView('changes')}>Changes</button>}
      {!changes && !single && (['left', 'right'] as const).map(key => <button key={key} className="lg-toolbar-control" aria-pressed={side === key} onClick={() => { setSide(key); setPage(0); setVisible(100) }}>{labels[key]} {revisionName(result[key].ref)}</button>)}
      <button className="lg-toolbar-control" onClick={onRetry}>Retry</button>
    </div>
    {error && <p role="alert">{error} Unknown data is not treated as absent.</p>}
    <input aria-label="Search Data Table rows" placeholder="Search row names or saved values…" value={query} onChange={event => { setQuery(event.target.value); setPage(0) }} style={{ padding: 10, border: '1px solid var(--lg-border)', borderRadius: 4, background: 'var(--lg-bg-secondary)', color: 'inherit' }} />
    <div role="status">{rows.length} {changes ? 'changed rows' : 'rows'}{!changes && sides[side].structure ? ` · ${sides[side].structure}` : ''}</div>
    {changes && !error && <div aria-label="Data Table change counts">{['added', 'removed', 'modified', 'unknown'].map(status => <span key={status} style={{ marginRight: 16 }}>{comparisons.filter(row => row.status === status).length} {status}</span>)}</div>}
    {sides.left.structure && sides.right.structure && sides.left.structure !== sides.right.structure && <p role="status">Row structure differs between revisions. Only serialized fields are compared.</p>}
    <div style={{ display: 'flex', flex: 1, minHeight: 0, border: '1px solid var(--lg-border)', overflow: 'hidden' }}>
      <nav aria-label="Data Table rows" style={{ width: '30%', minWidth: 160, maxWidth: 300, overflow: 'auto', borderRight: '1px solid var(--lg-border)' }}>
        {pageRows.map(row => <button key={row.name} aria-pressed={row.name === (pageRows.find(value => value.name === selected)?.name ?? pageRows[0]?.name)} onClick={() => choose(row.name)} style={{ display: 'block', textAlign: 'left', width: '100%', padding: 12, border: 0, borderBottom: '1px solid var(--lg-border)', background: row.name === (pageRows.find(value => value.name === selected)?.name ?? pageRows[0]?.name) ? 'var(--lg-bg-secondary)' : 'transparent', color: 'inherit', overflowWrap: 'anywhere' }}><strong>{row.name}</strong>{changes && <small style={{ display: 'block', marginTop: 4 }}>{row.status}</small>}</button>)}
      </nav>
      <div style={{ flex: 1, minWidth: 0, padding: 12, overflow: 'auto' }}>
        {!row ? <p>{error ? 'This revision is unavailable.' : query ? 'No matching rows.' : changes ? 'No changes in decoded rows. Open Contents to read the saved rows.' : sides[side].absent ? 'File absent in this revision.' : 'This revision contains no serialized rows.'}</p> : <>
          <h3 style={{ marginTop: 0 }}>{row.name}</h3>
          {(changes ? row.status === 'unknown' : !item?.decoded) && <p role="status">Some row data is undecoded. Raw fields are labeled; a complete comparison is unavailable.</p>}
          <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }}><thead><tr><th style={cell}>Field</th>{changes && <th style={cell}>{labels.left}</th>}<th style={cell}>{changes ? labels.right : labels[side]}</th></tr></thead><tbody>
            {fields.slice(0, visible).map(field => <tr key={field.path}><td style={cell} title={field.path}>{dataTableFieldLabel(field.path)}{item?.opaqueProperties.includes(field.path) && <small> · raw saved value</small>}</td>{changes && <td style={cell}><Value value={field.before} present={field.beforePresent} /></td>}<td style={cell}><Value value={field.after} present={field.afterPresent} /></td></tr>)}
          </tbody></table>
          {!fields.length && <p>{changes ? 'No decoded field differences are available for this row.' : 'No fields are serialized for this row.'}</p>}
          {fields.length > visible && <button className="lg-toolbar-control" onClick={() => setVisible(value => value + 100)}>Show 100 more fields</button>}
          {!changes && item?.diagnostics.map(message => <p key={message}>{message}</p>)}
        </>}
      </div>
    </div>
    <footer style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}><button className="lg-toolbar-control" disabled={!current} onClick={() => { setPage(current - 1); setVisible(100) }}>Previous rows</button><span>Page {current + 1} of {pages}</span><button className="lg-toolbar-control" disabled={current + 1 >= pages} onClick={() => { setPage(current + 1); setVisible(100) }}>Next rows</button><small>Only saved fields are shown; omitted struct defaults are unresolved.</small></footer>
  </section>
}

const cell: React.CSSProperties = { textAlign: 'left', verticalAlign: 'top', padding: 10, borderBottom: '1px solid var(--lg-border)', overflowWrap: 'anywhere', fontSize: 13 }
