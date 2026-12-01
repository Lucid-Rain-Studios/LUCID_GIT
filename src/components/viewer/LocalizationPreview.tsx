import React, { useEffect, useMemo, useState } from 'react'
import { ipc } from '@/ipc'
import type { LocalizationDocument, LocalizationEntry } from '../../../electron/localizationTypes'

export interface LocalizationSide { document?: LocalizationDocument; absent?: boolean; error?: string }
const PAGE_SIZE = 100
const name = (ref: string) => ref === 'WORKING' ? 'Working copy' : ref === 'INDEX' ? 'Staged version' : ref === 'ABSENT' ? 'Absent' : ref.slice(0, 12)

export function LocalizationPreview({ repoPath, filePath, revision, baseRevision, oldPath }: { repoPath: string; filePath: string; revision: string; baseRevision?: string; oldPath?: string }) {
  const [sides, setSides] = useState<[LocalizationSide, LocalizationSide] | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let cancelled = false
    setSides(null)
    const load = async (path: string, ref: string | undefined): Promise<LocalizationSide> => {
      if (!ref || ref === 'ABSENT') return { absent: true }
      try { return { document: await ipc.localizationPreview(repoPath, path, ref) } }
      catch (reason) { return { error: String(reason) } }
    }
    Promise.all([load(oldPath ?? filePath, baseRevision), load(filePath, revision)]).then(value => { if (!cancelled) setSides(value) })
    return () => { cancelled = true }
  }, [repoPath, filePath, revision, baseRevision, oldPath, attempt])
  if (!sides) return <p role="status" style={{ padding: 16 }}>Reading localization strings…</p>
  return <LocalizationTable key={[repoPath, filePath, revision, baseRevision, oldPath].join('|')} title={filePath} left={sides[0]} right={sides[1]} compare={baseRevision !== undefined} labels={{ left: name(baseRevision ?? 'ABSENT'), right: name(revision) }} onRetry={() => setAttempt(value => value + 1)} />
}

export function localizationRows(left: LocalizationSide, right: LocalizationSide, compare: boolean) {
  const index = (side: LocalizationSide) => {
    const result = new Map<string, LocalizationEntry>()
    for (const entry of side.document?.entries ?? []) {
      const key = JSON.stringify([entry.namespace, entry.key])
      if (result.has(key)) throw new Error('Duplicate localization namespace/key. Comparison is ambiguous.')
      result.set(key, entry)
    }
    return result
  }
  const before = index(left), after = index(right)
  const known = !compare || !!(left.absent || left.document) && !!(right.absent || right.document)
  const canonical = (entry: LocalizationEntry) => JSON.stringify([entry.source ?? null, entry.translation ?? null, entry.sourceHash ?? null, entry.location ?? null, entry.notes ?? '', Object.entries(entry.metadata ?? {}).sort(([a], [b]) => a.localeCompare(b))])
  return [...new Set([...before.keys(), ...after.keys()])].map(key => {
    const old = before.get(key), current = after.get(key)
    const status = !compare ? 'entry' : !known ? 'unknown' : !old ? 'added' : !current ? 'removed' : canonical(old) !== canonical(current) ? 'modified' : 'unchanged'
    return { key, left: old, right: current, status }
  })
}

function EntryText({ entry }: { entry?: LocalizationEntry }) {
  if (!entry) return <span style={{ color: 'var(--lg-text-secondary)' }}>Absent</span>
  return <>
    {entry.source !== undefined && <div>{entry.source || <em>Empty source text</em>}</div>}
    {entry.translation !== undefined && <div>{entry.source !== undefined && <small style={{ color: 'var(--lg-text-secondary)' }}>Translation<br /></small>}{entry.translation || <em>Empty translation</em>}</div>}
    {entry.sourceHash && <small style={{ color: 'var(--lg-text-secondary)' }}>Source hash: {entry.sourceHash}</small>}
    {entry.location && <div style={{ color: 'var(--lg-text-secondary)' }}>{entry.location}</div>}
    {entry.notes && <div><small>Developer notes</small><div>{entry.notes}</div></div>}
    {!!Object.keys(entry.metadata ?? {}).length && <details><summary>Metadata</summary><pre style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(entry.metadata, null, 2)}</pre></details>}
  </>
}

export function LocalizationTable({ title, left, right, compare = false, labels = { left: 'Base', right: 'Selected' }, onRetry }: { title: string; left: LocalizationSide; right: LocalizationSide; compare?: boolean; labels?: { left: string; right: string }; onRetry?(): void }) {
  const [query, setQuery] = useState(''), [page, setPage] = useState(0), [changedOnly, setChangedOnly] = useState(false)
  const data = useMemo(() => {
    try { return { rows: localizationRows(left, right, compare), error: '' } }
    catch (error) { return { rows: [], error: String(error) } }
  }, [left, right, compare])
  const rows = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase()
    return data.rows.filter(row => (!changedOnly || row.status !== 'unchanged') && (!needle || JSON.stringify([row.left, row.right]).toLocaleLowerCase().includes(needle)))
  }, [data, query, changedOnly])
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE)), current = Math.min(page, pages - 1)
  const document = right.document ?? left.document
  const failed = data.error || left.error || right.error
  return <section aria-label="Localization preview" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 12, padding: 16, color: 'var(--lg-text-primary)', fontFamily: 'var(--lg-font-ui)' }}>
    <div style={{ overflowWrap: 'anywhere' }}><strong>{title}</strong><div style={{ color: 'var(--lg-text-secondary)' }}>Localization preview · {compare ? `${labels.left} → ${labels.right}` : labels.right} · Read only</div></div>
    {failed && <div role="alert">Comparison unavailable. {failed} {onRetry && <button className="lg-toolbar-control" onClick={onRetry}>Retry</button>}</div>}
    {!data.error && <>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
        <input aria-label="Search localization strings" placeholder="Search keys, text, namespaces or notes…" value={query} onChange={event => { setQuery(event.target.value); setPage(0) }} style={{ flex: 1, minWidth: 160, padding: '8px 12px', background: 'var(--lg-bg-secondary)', color: 'inherit', border: '1px solid var(--lg-border)', borderRadius: 4 }} />
        <span role="status">{rows.length.toLocaleString()} of {data.rows.length.toLocaleString()} entries{document ? ` · ${document.format} v${document.version}` : ''}</span>
        {compare && <label><input type="checkbox" checked={changedOnly} onChange={event => { setChangedOnly(event.target.checked); setPage(0) }} /> Changes only</label>}
      </div>
      {compare && !failed && <div aria-label="Localization change counts">{['added', 'removed', 'modified', 'unchanged'].map(status => <span key={status} style={{ marginRight: 16 }}>{data.rows.filter(row => row.status === status).length} {status}</span>)}</div>}
      {document?.format === 'locres' && <div style={{ color: 'var(--lg-text-secondary)' }}>Compiled resources contain translations and source hashes. Open the matching .archive to read the original source text.</div>}
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto', border: '1px solid var(--lg-border)' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed', fontSize: 13 }}>
          <thead style={{ position: 'sticky', top: 0, background: 'var(--lg-bg-secondary)', zIndex: 1 }}><tr>
            {['Namespace / Key', ...(compare ? [labels.left, labels.right] : ['Source text', document?.format === 'manifest' ? 'Source location' : document?.format === 'stringtable' ? 'Notes / Metadata' : 'Translation'])].map((title, index) => <th key={index} style={{ padding: 12, textAlign: 'left', borderBottom: '1px solid var(--lg-border)' }}>{title}</th>)}
          </tr></thead>
          <tbody>{rows.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE).map(row => {
            const entry = row.right ?? row.left!
            return <tr key={row.key}>
              <td style={cell}><div style={{ color: 'var(--lg-text-secondary)' }}>{entry.namespace || '(global)'}</div><code>{entry.key}</code>{compare && <div style={{ color: row.status === 'added' ? 'var(--lg-success)' : row.status === 'removed' ? 'var(--lg-error)' : row.status === 'modified' ? 'var(--lg-warning)' : 'var(--lg-text-secondary)' }}>{row.status}</div>}</td>
              {compare ? <><td style={cell}>{left.error ? 'Unavailable' : <EntryText entry={row.left} />}</td><td style={cell}>{right.error ? 'Unavailable' : <EntryText entry={row.right} />}</td></> : <>
                <td style={cell}>{entry.source ?? (entry.sourceHash ? `Source hash: ${entry.sourceHash}` : '')}</td>
                <td style={cell}><EntryText entry={{ ...entry, source: undefined, sourceHash: undefined }} /></td>
              </>}
            </tr>
          })}</tbody>
        </table>
        {!rows.length && !failed && <p style={{ padding: 12 }}>{query ? 'No matching strings.' : changedOnly ? 'No localization changes.' : 'This localization file has no entries.'}</p>}
      </div>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
        <button className="lg-toolbar-control" disabled={!current} onClick={() => setPage(current - 1)}>Previous</button>
        <span>Page {current + 1} of {pages}</span>
        <button className="lg-toolbar-control" disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>Next</button>
      </div>
    </>}
  </section>
}

const cell: React.CSSProperties = { padding: 12, verticalAlign: 'top', borderBottom: '1px solid var(--lg-border)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', userSelect: 'text' }
