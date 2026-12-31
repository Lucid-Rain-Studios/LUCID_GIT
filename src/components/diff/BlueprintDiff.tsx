import { AnimationStateMachine } from './AnimationStateMachine'
import { boundGraphs } from '../../lib/animationReview'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Maximize2, Minimize2, Link2, Focus, PanelRightClose, PanelRightOpen, Minus, Plus, RotateCcw, ChevronLeft, ChevronRight, ChevronDown, RefreshCw, Highlighter } from 'lucide-react'
import { ipc, type UEProject, type BlueprintComparison, type BlueprintGraph, type BlueprintNode, type BlueprintRequest, type BlueprintSide } from '@/ipc'
import { fieldLabel, pinName, valueLabel, words } from '@/lib/blueprintNames'
import { blueprintDisplayText, graphText, pairGraphs, wireChanges, type GraphPair, type NodeChange } from '@/lib/blueprintGraph'
import { nodeTitle, pairChangeItems, type BlueprintChangeItem, type BlueprintReview } from '@/lib/blueprintChanges'
import { loadKlee, preloadKlee, type BlueprintArea, type BlueprintCamera, type BlueprintHover, type KleeCanvas } from '@/lib/blueprintKlee'
import { useDialogOverlayDismiss } from '@/lib/useDialogOverlayDismiss'
import { BlueprintChoice } from './BlueprintChoice'
import { BlueprintGraphList } from './BlueprintGraphList'
import { BlueprintFieldValue } from './BlueprintFieldValue'
import './BlueprintDiff.css'

export interface BlueprintFileChoice { path: string; label?: string; stage?: 'Staged' | 'Unstaged'; selected?: boolean; onSelect(): void }
export interface BlueprintFocus { graphKey: string; itemKey?: string; nodeId?: string; nodeIds?: string[]; requestId: string }
export interface BlueprintDiffProps { focus?: BlueprintFocus; review?: BlueprintReview; onOpenChanges?(): void; embedded?: boolean; refreshing?: boolean; onRetry?(): void; comparison?: BlueprintComparison; single?: boolean; files?: BlueprintFileChoice[]; project?: UEProject | null; repoPath: string; request: Omit<BlueprintRequest, 'requestId'>; revisionLabels?: { left: string; right: string }; onFallback(): void; onUnsupported?(reason: string): void }
type Side = 'left' | 'right'
type Layer = 'layout' | 'comment'
interface ChangeStop { key: string; graphKey: string; nodeIds: string[] }
const changeKinds: Record<string, { mark: string; label: string; color: string }> = {
  added: { mark: '+', label: 'Added', color: 'var(--lg-success)' }, connected: { mark: '+', label: 'Connected', color: 'var(--lg-success)' },
  removed: { mark: '−', label: 'Removed', color: 'var(--lg-error)' }, disconnected: { mark: '−', label: 'Disconnected', color: 'var(--lg-error)' },
  modified: { mark: '~', label: 'Modified', color: 'var(--lg-warning)' }, commented: { mark: '✎', label: 'Comment', color: 'var(--lg-warning)' }, moved: { mark: '↔', label: 'Layout', color: '#9c8de3' },
}
const noItems: BlueprintChangeItem[] = []
const legend = ['added', 'removed', 'modified', 'moved', 'commented']
const legendKind = (kind: string) => kind === 'connected' ? 'added' : kind === 'disconnected' ? 'removed' : kind
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`
const label = (ref: string) => ref === 'WORKING' ? 'Working tree' : ref === 'INDEX' ? 'Index' : ref === 'ABSENT' ? 'Absent revision' : ref === 'HEAD' ? 'HEAD' : ref.replace(/\^1$/, '').slice(0, 7) + (ref.endsWith('^1') ? ' parent' : '')
function union(areas: BlueprintArea[]): BlueprintArea {
  const x = Math.min(...areas.map(area => area.x)), y = Math.min(...areas.map(area => area.y))
  return { x, y, width: Math.max(...areas.map(area => area.x + area.width)) - x, height: Math.max(...areas.map(area => area.y + area.height)) - y }
}

function GraphPane({ side, graph, changes, wires, selected, canvasRef, saved, onCamera, onSelect, onReady, revisionLabel, embedded, note }: {
  embedded?: boolean; note?: string; side: BlueprintSide; graph?: BlueprintGraph; changes: Record<string, NodeChange>; wires: Record<string, 'added' | 'removed' | 'modified'>; selected: string; canvasRef: React.MutableRefObject<KleeCanvas | null>; saved: React.MutableRefObject<BlueprintCamera | undefined>; onCamera(camera: BlueprintCamera): void; onSelect(id: string): void; onReady(): void; revisionLabel?: string
}) {
  const element = useRef<HTMLCanvasElement>(null), current = useRef({ onCamera, onSelect, onReady, changes, wires, selected })
  current.current = { onCamera, onSelect, onReady, changes, wires, selected }
  const [error, setError] = useState<string | null>(null), [hover, setHover] = useState<BlueprintHover | null>(null)
  const text = useMemo(() => graph ? graphText(graph) : '', [graph])
  const titles = useMemo(() => Object.fromEntries(graph?.nodes.map(node => [node.id, nodeTitle(node, graph)]) ?? []), [graph])
  useEffect(() => {
    let cancelled = false; setError(null); setHover(null)
    if (!graph?.nodes.length || !element.current) return
    loadKlee().then(klee => {
      if (cancelled || !element.current) return
      const canvas = canvasRef.current = klee.createKleeCanvas(element.current, text, { titles, changes: current.current.changes, wireChanges: current.current.wires, camera: saved.current, onCamera: camera => { saved.current = camera; current.current.onCamera(camera) }, onSelect: id => current.current.onSelect(id), onHover: setHover })
      canvas.select(current.current.selected)
      current.current.onReady()
    }).catch(e => { if (!cancelled) setError(String(e.message ?? e)) })
    return () => { cancelled = true; if (canvasRef.current) { saved.current = canvasRef.current.getCamera(); canvasRef.current.destroy(); canvasRef.current = null } }
  }, [graph, text, titles, canvasRef, saved]) // Decorations update independently of graph loading.
  useEffect(() => { canvasRef.current?.setChanges(changes) }, [changes, canvasRef])
  useEffect(() => { canvasRef.current?.setWireChanges(wires) }, [wires, canvasRef])
  useEffect(() => { canvasRef.current?.select(selected) }, [selected, canvasRef])
  const message = error ?? (side.status === 'unavailable' ? side.reason : side.status === 'absent' ? 'File is absent in this revision.' : !graph ? side.document?.diagnostics.join(' ') || 'This graph is absent in this revision.' : !graph.nodes.length ? 'This graph has no serialized nodes.' : null)
  return <section className="bp-pane" aria-label={label(side.ref)}>
    <header title={side.path}><strong>{revisionLabel ? `${revisionLabel} · ${label(side.ref)}` : label(side.ref)}</strong>{note && <span className="bp-pane-note">{note}</span>}{embedded ? <small className="bp-node-count">{graph?.nodes.length ?? 0} nodes</small> : <><span className="bp-readonly">Read-only</span><small title={side.path}>{side.path}</small></>}</header>
    <div className="bp-canvas-wrap">
      <canvas ref={element} tabIndex={0} aria-label={`${label(side.ref)} Blueprint graph. Drag to pan, scroll to zoom. Arrow keys pan; Home fits the graph.`} />
      {hover && !message && <div className="bp-hover" aria-hidden="true" style={{ left: `min(${Math.round(hover.x) + 14}px, calc(100% - 290px))`, top: Math.round(hover.y) + 16 }}>{hover.text}</div>}
      {message && <div className="bp-empty" role={error || side.status === 'unavailable' ? 'alert' : undefined}>{message}</div>}
      {!embedded && graph?.nodes.length ? <span className="bp-canvas-hint">{graph.nodes.length} nodes · Drag to pan · Scroll to zoom</span> : null}
    </div>
  </section>
}

function Inspector({ item, node, graph, labels }: { item?: BlueprintChangeItem; node?: BlueprintNode; graph?: BlueprintGraph; labels: { left: string; right: string } }) {
  const nodeNames = useMemo(() => new Map(graph?.nodes.map(entry => [entry.id, nodeTitle(entry, graph)]) ?? []), [graph])
  if (!node && !item) return <div className="bp-inspector-empty">Select a node or change to inspect its saved values.</div>
  const kind = item && changeKinds[item.kind], both = !!item && item.kind !== 'added' && item.kind !== 'removed'
  return <div className="bp-inspector"><strong>{item?.title ?? nodeTitle(node!, graph)}</strong>{item?.context && <small>{item.context}</small>}
    {kind && <div className="bp-change-kind" style={{ color: kind.color }}>{kind.mark} {kind.label}</div>}
    {both && item.details.length > 0 && <dl className="bp-fields" aria-label="Changed fields">{item.details.map((field, index) => <div key={field.path + index}><dt title={field.path}>{fieldLabel(field.path)}</dt>
      <dd className="bp-field-before"><small>{labels.left}</small><BlueprintFieldValue value={field.before} other={field.after} present={field.beforePresent} side="before"/></dd>
      <dd className="bp-field-after"><small>{labels.right}</small><BlueprintFieldValue value={field.after} other={field.before} present={field.afterPresent} side="after"/></dd></div>)}</dl>}
    {node && <><small>{node.classPath}</small>
      {node.pins.length > 0 && <details key={item ? 'changed' : 'unchanged'} open={!both}><summary>All pins ({node.pins.length})</summary><div className="bp-pin-values">{node.pins.map(pin => {
        const value = pin.defaultValue || blueprintDisplayText(pin.defaultText) || pin.defaultText || (pin.defaultObject !== 'None' ? pin.defaultObject : '')
        return <div key={pin.id}><span title={pin.name}>{pinName(pin, blueprintDisplayText(pin.friendlyName)) || 'Execution'} · {words(pin.type.category)}</span>{value && <code title={String(value)}>{valueLabel(value, 200)}</code>}{pin.links.length > 0 && <small>Connected to {pin.links.map(link => link.node && nodeNames.get(link.node) || link.nodeName || 'Unknown').join(', ')}</small>}</div>
      })}</div></details>}
      <details><summary>Saved properties</summary><pre>{JSON.stringify(node.properties, null, 2)}</pre></details>
      {!!node.opaqueProperties?.length && <small>Raw saved fields: {node.opaqueProperties.join(', ')}. These payloads are not interpreted.</small>}
      <small>{node.complete ? 'Serialized node data decoded.' : 'This node contains unsupported data. Its connections may be incomplete.'}</small></>}
  </div>
}

export function BlueprintDiff({ focus, review, onOpenChanges, embedded = false, refreshing = false, onRetry, comparison, files, project, repoPath, request, revisionLabels, onFallback, onUnsupported, single = false }: BlueprintDiffProps) {
  const [result, setResult] = useState<BlueprintComparison | null>(null), [error, setError] = useState<string | null>(null), [retry, setRetry] = useState(0)
  const [expanded, setExpanded] = useState(false), [graphKey, setGraphKey] = useState(''), [selected, setSelected] = useState(''), [sync, setSync] = useState(true), [highlight, setHighlight] = useState(true), [inspector, setInspector] = useState(false)
  const [reading, setReading] = useState(false)
  const [onlyChanged, setOnlyChanged] = useState(true)
  const [active, setActive] = useState(''), [layerChoice, setLayers] = useState<Partial<Record<Layer, boolean>>>({}), [layoutMode, setLayoutMode] = useState<'split' | Side>('split')
  // What the canvases should show next; a new object asks for a new view.
  const [viewRequest, setViewRequest] = useState<{ nodeIds: string[] }>({ nodeIds: [] })
  const needsView = useRef(true)
  const capture = useRef('')
  const [graphHistory, setGraphHistory] = useState<string[]>([])
  const navigation = useRef<HTMLDetailsElement>(null)
  const left = useRef<KleeCanvas | null>(null), right = useRef<KleeCanvas | null>(null), leftCamera = useRef<BlueprintCamera>(), rightCamera = useRef<BlueprintCamera>()
  const fullscreenButton = useRef<HTMLButtonElement>(null), wasExpanded = useRef(false)
  useEffect(() => { if (wasExpanded.current && !expanded) fullscreenButton.current?.focus(); wasExpanded.current = expanded }, [expanded])
  const unsupportedCallback = useRef(onUnsupported)
  unsupportedCallback.current = onUnsupported
  const { filePath, oldPath, leftRef, rightRef } = request
  useEffect(() => {
    let cancelled = false
    const requestId = crypto.randomUUID()
    preloadKlee()
    const identity = JSON.stringify([repoPath, filePath, oldPath, leftRef, rightRef])
    if (capture.current !== identity) {
      capture.current = identity
      setResult(null); setSelected(''); setActive(''); setLayers({}); setGraphKey(''); setGraphHistory([]); leftCamera.current = undefined; rightCamera.current = undefined
    }
    setError(null); setReading(true)
    const read = comparison && retry === 0 ? Promise.resolve(comparison) : ipc.blueprintCompare(repoPath, { filePath, oldPath, leftRef, rightRef, requestId, force: retry > 0 })
    read.then(data => {
      if (cancelled) return
      setResult(data); setReading(false)
      const present = [data.left, data.right].filter(side => side.status !== 'absent')
      if (present.length && present.every(side => side.status === 'ready' && side.document?.status === 'unsupported')) {
        const classes = [...new Set(present.map(side => side.document?.assetClass).filter(Boolean))].join(' / ')
        const reasons = [...new Set(present.flatMap(side => side.document?.diagnostics ?? []))].join(' ')
        unsupportedCallback.current?.([classes ? 'Asset class: ' + classes + '.' : '', reasons, 'Showing binary details.'].filter(Boolean).join(' '))
      }
    }).catch(e => { if (!cancelled) { setError(String(e.message ?? e)); setReading(false) } })
    return () => { cancelled = true; if (!comparison || retry > 0) void ipc.blueprintCancel(requestId).catch(() => {}) }
  }, [repoPath, filePath, oldPath, leftRef, rightRef, retry, comparison])
  const shared = review && review.comparison === result ? review : undefined
  const pairs = useMemo(() => shared?.pairs ?? pairGraphs(result?.left.document?.graphs ?? [], result?.right.document?.graphs ?? []), [result, shared])
  const comparable = !!result && [result.left, result.right].every(side => side.status === 'absent' || side.status === 'ready' && side.document?.status !== 'unsupported')
  // A whole added or removed graph is one step and one pane, not one per node.
  const onlySide = (target?: GraphPair): Side | undefined => !target || !comparable ? undefined : !target.left ? 'right' : !target.right ? 'left' : undefined
  const graphEntries = useMemo(() => pairs.map(p => {
    const items = comparable && !single ? (shared?.pairItems.get(p.key) ?? pairChangeItems(p)).filter(item => item.nodeId) : []
    const count = (layer: BlueprintChangeItem['layer']) => items.filter(item => item.layer === layer).length
    const logic = count('logic'), layout = count('layout'), comment = count('comment')
    const counts = [logic ? String(logic) : '', layout ? layout + ' layout' : '', comment ? plural(comment, 'comment') : ''].filter(Boolean).join(' · ')
    const detail = single ? '' : !comparable ? 'comparison unavailable' : !p.left ? 'added' : !p.right ? 'removed' : counts
    const unchanged = comparable && !single && !!p.left && !!p.right && p.left.complete && p.right.complete && !items.length
    return { pair: p, items, logic, layout, comment, unchanged, detail, color: !comparable ? 'var(--lg-text-secondary)' : !p.left ? 'var(--lg-success)' : !p.right ? 'var(--lg-error)' : logic ? 'var(--lg-warning)' : 'var(--lg-text-secondary)' }
  }), [pairs, shared, comparable, single])
  const noLogic = !graphEntries.some(candidate => candidate.logic || onlySide(candidate.pair))
  // Layout and comments stay out of the way of logic changes, but show when they are all there is.
  const showLayout = layerChoice.layout ?? noLogic, showComments = layerChoice.comment ?? noLogic
  const layers = useMemo<Record<Layer, boolean>>(() => ({ layout: showLayout, comment: showComments }), [showLayout, showComments])
  const visibleEntries = useMemo(() => {
    if (single || !comparable) return graphEntries
    return [...graphEntries.filter(entry => !entry.unchanged), ...(onlyChanged ? [] : graphEntries.filter(entry => entry.unchanged))]
  }, [graphEntries, single, comparable, onlyChanged])
  const populated = (entry: { pair: GraphPair }) => !!(entry.pair.right?.nodes.length || entry.pair.left?.nodes.length)
  const firstChanged = (wanted: (entry: typeof graphEntries[number]) => boolean) => comparable && !single ? (graphEntries.find(entry => entry.pair.name === 'EventGraph' && wanted(entry) && populated(entry)) ?? graphEntries.find(entry => wanted(entry) && populated(entry)))?.pair : undefined
  const pair = pairs.find(p => p.key === graphKey)
    ?? firstChanged(entry => entry.logic > 0 || !entry.pair.left || !entry.pair.right)
    ?? firstChanged(entry => entry.items.length > 0)
    ?? pairs.find(p => p.name === 'EventGraph' && populated({ pair: p }))
    ?? pairs.find(p => populated({ pair: p }))
    ?? pairs.find(p => p.name === 'EventGraph') ?? pairs[0]
  const entry = graphEntries.find(candidate => candidate.pair === pair), items = entry?.items ?? noItems
  const oneSide = single ? undefined : onlySide(pair), mode = oneSide ?? layoutMode
  const isShown = (item: BlueprintChangeItem) => item.layer === 'layout' || item.layer === 'comment' ? layers[item.layer] : true
  const shownItems = useMemo(() => items.filter(isShown), [items, layers])
  const currentWires = useMemo(() => pair && comparable && !single ? wireChanges(pair) : [], [pair, comparable, single])
  // Outlining every node of a new graph says nothing the pane title does not.
  const decorate = highlight && !oneSide
  const leftWires = useMemo(() => Object.fromEntries(decorate ? (currentWires ?? []).filter(c => c.kind !== 'added').map(c => [c.id, c.kind]) : []), [currentWires, decorate])
  const rightWires = useMemo(() => Object.fromEntries(decorate ? (currentWires ?? []).filter(c => c.kind !== 'removed').map(c => [c.id, c.kind]) : []), [currentWires, decorate])
  const nodeMarks = (side: Side) => Object.fromEntries(decorate ? shownItems.filter(item => item[side] && item.nodeIds?.length === 1).map(item => [item.nodeId, item.kind as NodeChange]) : [])
  const leftChanges = useMemo(() => nodeMarks('left'), [shownItems, decorate])
  const rightChanges = useMemo(() => nodeMarks('right'), [shownItems, decorate])
  const stops = useMemo(() => visibleEntries.flatMap((candidate): ChangeStop[] => onlySide(candidate.pair)
    ? [{ key: candidate.pair.key + ':graph', graphKey: candidate.pair.key, nodeIds: [] }]
    : candidate.items.filter(isShown).map(item => ({ key: item.key, graphKey: candidate.pair.key, nodeIds: item.nodeIds ?? [] }))), [visibleEntries, layers, comparable])
  const position = stops.findIndex(stop => oneSide ? stop.graphKey === pair?.key : stop.key === active)
  const totals = graphEntries.reduce((sum, candidate) => onlySide(candidate.pair) ? sum : ({ layout: sum.layout + candidate.layout, comment: sum.comment + candidate.comment }), { layout: 0, comment: 0 })
  const outside = shared?.items.filter(item => !item.graphKey && item.category !== 'presentation').length ?? 0
  const activeItem = items.find(item => item.key === active)
  const nodeGraph = pair?.right?.nodes.some(n => n.id === selected) ? pair.right : pair?.left
  const node = selected ? nodeGraph?.nodes.find(n => n.id === selected) : undefined
  const names = { left: revisionLabels?.left ?? 'Base', right: revisionLabels?.right ?? 'Selected' }

  const cameraChanged = (side: Side, camera: BlueprintCamera) => {
    if (!sync) return
    const other = side === 'left' ? right : left, saved = side === 'left' ? rightCamera : leftCamera
    saved.current = camera; other.current?.setCamera(camera)
  }
  const canvases = () => [right.current, left.current].filter((canvas): canvas is KleeCanvas => !!canvas)
  // Linked views share one camera, so it must cover both graphs, including removed nodes.
  const fit = () => {
    const open = canvases()
    if (sync && open.length) open[0].fit(union(open.map(canvas => canvas.bounds())))
    else open.forEach(canvas => canvas.fit())
  }
  const showView = (nodeIds: string[]) => {
    const areas = canvases().map(canvas => ({ canvas, found: nodeIds.map(id => canvas.nodeBounds(id)).filter((area): area is BlueprintArea => !!area) })).filter(entry => entry.found.length)
    if (!areas.length) return false
    if (sync) areas[0].canvas.reveal(areas.flatMap(({ found }) => found))
    else areas.forEach(({ canvas, found }) => canvas.reveal(found))
    return true
  }
  const openView = () => {
    const expected = ([['left', left], ['right', right]] as const).filter(([side]) => (single ? side === 'right' : mode === 'split' || mode === side) && pair?.[side]?.nodes.length)
    if (!needsView.current || !expected.length || expected.some(([, canvas]) => !canvas.current)) return
    // A node missing from the only visible revision needs the other one too.
    if (!oneSide && mode !== 'split' && viewRequest.nodeIds.length && !viewRequest.nodeIds.some(id => pair?.[mode]?.nodes.some(n => n.id === id))) { setLayoutMode('split'); return }
    needsView.current = false
    if (showView(viewRequest.nodeIds)) return
    fit()
    // A large graph is unreadable when fitted. Start at its first logic change.
    const first = oneSide ? undefined : items.find(item => item.layer === 'logic')
    if (first && (canvases()[0]?.getCamera().zoom ?? 1) < .5) showView(first.nodeIds ?? [])
  }
  const openViewRef = useRef(openView)
  openViewRef.current = openView
  useEffect(() => { needsView.current = true; openViewRef.current() }, [viewRequest, pair?.key])
  const showNodes = (id: string, nodeIds: string[], key = items.find(item => item.nodeId === id && item.nodeIds?.length === 1)?.key ?? '') => { setSelected(id); setActive(key); setViewRequest({ nodeIds }) }
  const pick = (id: string) => {
    const matches = items.filter(item => item.nodeIds?.includes(id))
    setSelected(id); setActive((matches.find(item => item.nodeIds?.length === 1) ?? matches[0])?.key ?? '')
    if (id) setInspector(true)
  }
  const zoom = (factor: number) => { const camera = right.current?.getCamera() ?? left.current?.getCamera(); if (camera) { const next = { ...camera, zoom: Math.max(.01, Math.min(3, camera.zoom * factor)) }; if (right.current) right.current.setCamera(next, true); else left.current?.setCamera(next, true) } }
  const chooseGraph = (key: string) => {
    if (navigation.current) navigation.current.open = false
    if (key === pair?.key) return
    left.current?.destroy(); right.current?.destroy(); left.current = null; right.current = null
    leftCamera.current = undefined; rightCamera.current = undefined; setGraphKey(key); setSelected(''); setActive(''); setViewRequest({ nodeIds: [] })
  }
  const step = (direction: number) => {
    if (!stops.length) return
    const here = stops.map((stop, index) => stop.graphKey === pair?.key ? index : -1).filter(index => index >= 0)
    const next = position >= 0 ? position + direction : here.length ? here[direction > 0 ? 0 : here.length - 1] : direction > 0 ? 0 : stops.length - 1
    const stop = stops[(next + stops.length) % stops.length]
    if (stop.graphKey !== pair?.key) { setGraphHistory([]); chooseGraph(stop.graphKey) }
    showNodes(stop.nodeIds[0] ?? '', stop.nodeIds, stop.nodeIds.length ? stop.key : '')
    if (stop.nodeIds.length) setInspector(true)
  }
  useEffect(() => {
    if (!focus || !pairs.some(candidate => candidate.key === focus.graphKey)) return
    if (focus.graphKey !== pair?.key) chooseGraph(focus.graphKey)
    const target = graphEntries.find(candidate => candidate.pair.key === focus.graphKey)?.items.find(item => item.key === focus.itemKey)
    if (target?.layer === 'layout' || target?.layer === 'comment') { const layer = target.layer; setLayers(current => ({ ...current, [layer]: true })) }
    showNodes(focus.nodeId ?? '', focus.nodeIds ?? (focus.nodeId ? [focus.nodeId] : []), focus.itemKey ?? ''); setInspector(!!focus.nodeId)
  }, [focus, pairs])
  const openGraph = (graph: BlueprintGraph) => {
    const target = pairs.find(candidate => candidate.left === graph || candidate.right === graph)
    if (!target || target === pair) return
    if (pair) setGraphHistory(history => [...history.slice(-19), pair.key])
    chooseGraph(target.key)
  }
  useEffect(() => {
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && navigation.current?.open) {
        if (navigation.current.querySelector('.bp-choice [role=listbox]')) return
        event.preventDefault(); event.stopImmediatePropagation(); navigation.current.open = false
        navigation.current.querySelector<HTMLElement>('summary')?.focus()
      }
    }
    const outside = (event: PointerEvent) => {
      if (navigation.current?.open && !navigation.current.contains(event.target as Node)) navigation.current.open = false
    }
    document.addEventListener('keydown', dismiss, true); document.addEventListener('pointerdown', outside)
    return () => { document.removeEventListener('keydown', dismiss, true); document.removeEventListener('pointerdown', outside) }
  }, [])
  const currentFile = files?.findIndex(file => file.selected ?? file.path === request.filePath) ?? -1
  const incomplete = pair?.left?.complete === false || pair?.right?.complete === false
  const summary = !comparable ? 'Comparison unavailable' : (incomplete ? 'Incomplete comparison · ' : '') + (oneSide ? `Graph ${oneSide === 'right' ? 'added' : 'removed'}` : entry && items.length ? [plural(entry.logic, 'logic change'), entry.layout ? `${entry.layout} layout` : '', entry.comment ? plural(entry.comment, 'comment') : ''].filter(Boolean).join(' · ') : 'No decoded graph changes')
  const filterControls = <>
    {!single && comparable && <label className="bp-function-filter"><input type="checkbox" checked={onlyChanged} onChange={event => setOnlyChanged(event.target.checked)}/>Only show functions with changes</label>}
    {!single && comparable && onlyChanged && !visibleEntries.length && <small role="status">No functions with decoded changes. Uncheck the filter to browse all functions.</small>}
    <small>{visibleEntries.length} of {pairs.length} graph{pairs.length === 1 ? '' : 's'} shown{!single && comparable && graphEntries.some(candidate => !candidate.unchanged && !candidate.items.length && candidate.pair.left && candidate.pair.right) ? ' · Includes incomplete comparisons' : ''}</small>
  </>
  const listProps = { label: 'Blueprint graph', value: pair?.key ?? '', selectedItem: pair ? { value: pair.key, name: pair.name } : undefined, items: visibleEntries.map(candidate => ({ value: candidate.pair.key, name: candidate.pair.name, detail: candidate.unchanged ? 'No changes' : candidate.detail, color: candidate.unchanged ? 'var(--lg-text-secondary)' : candidate.color, muted: candidate.unchanged })), onChange: (key: string) => { setGraphHistory([]); chooseGraph(key) } }
  const outsideNote = outside > 0 && onOpenChanges ? <button className="lg-toolbar-control" onClick={onOpenChanges}>{plural(outside, 'property change')} outside graphs</button> : null
  const shownKinds = new Set(decorate ? [...shownItems.map(item => legendKind(item.kind)), ...(currentWires ?? []).map(wire => wire.kind)] : [])
  const pane = (side: Side) => <GraphPane embedded={embedded} note={oneSide ? oneSide === 'right' ? 'Added graph' : 'Removed graph' : undefined} revisionLabel={revisionLabels?.[side] ?? (embedded ? names[side] : undefined)} side={result![side]} graph={pair?.[side]} changes={side === 'left' ? leftChanges : rightChanges} wires={side === 'left' ? leftWires : rightWires} selected={selected} canvasRef={side === 'left' ? left : right} saved={side === 'left' ? leftCamera : rightCamera} onCamera={camera => cameraChanged(side, camera)} onSelect={pick} onReady={() => openViewRef.current()}/>
  const content = <div className={(single ? "bp-viewer bp-single" : "bp-viewer") + (embedded ? " bp-embedded" : "") + (mode !== 'split' ? ' bp-one-pane' : '')}>
    <div className="bp-toolbar">
      <details className="bp-navigation" ref={navigation}>
        <summary tabIndex={0} aria-label="Select function or graph" title="Select the Blueprint function or graph to view"><span>{embedded ? 'Select function' : 'Select function / file'}</span><ChevronDown size={15}/></summary>
        <div className="bp-navigation-panel">
          {!embedded && <><label htmlFor="bp-file-choice">{single ? 'Blueprint file' : 'Changed Blueprint file'}</label>
          {files?.length ? <BlueprintChoice id="bp-file-choice" label="Blueprint file" value={String(currentFile)} items={files.map((file, i) => ({ value: String(i), name: file.path.includes('/') ? '.../' + file.path.split('/').pop() : file.path, prefix: file.stage ?? file.label?.match(/^(Unstaged|Staged)\b/)?.[1], title: file.path }))} onChange={value => { if (navigation.current) navigation.current.open = false; files[Number(value)]?.onSelect() }}/> : <div className="bp-navigation-file" title={request.filePath}>{request.filePath}</div>}
          </>}
          <BlueprintGraphList id="bp-graph-choice" {...listProps}>{filterControls}</BlueprintGraphList>
        </div>
      </details>
      {graphHistory.length > 0 && <button className="lg-toolbar-control" onClick={() => { const previous = graphHistory[graphHistory.length - 1]; setGraphHistory(history => history.slice(0, -1)); chooseGraph(previous) }}>Back to graph</button>}
      <span className="bp-active-graph" title={pair?.name}><small>Viewing: </small>{pair?.name ?? 'Blueprint graph'}</span>
      {!embedded && <button className="lg-toolbar-control" title="Reload the saved Blueprint from disk" disabled={refreshing || reading} onClick={() => onRetry ? onRetry() : setRetry(v => v + 1)}><RefreshCw size={14}/>{refreshing || reading ? 'Refreshing...' : 'Refresh'}</button>}
      {!single && <><div className="bp-steps" role="group" aria-label="Step through changes"><button className="lg-toolbar-control lg-icon-control" aria-label="Previous change" title="Previous change" disabled={!stops.length} onClick={() => step(-1)}><ChevronLeft size={14}/></button><span role="status" aria-label="Change position">{position >= 0 ? `${position + 1} of ${stops.length}` : plural(stops.length, 'change')}</span><button className="lg-toolbar-control lg-icon-control" aria-label="Next change" title="Next change, continuing into the next changed graph" disabled={!stops.length} onClick={() => step(1)}><ChevronRight size={14}/></button></div>
      {(['layout', 'comment'] as const).filter(layer => totals[layer] > 0).map(layer => <button key={layer} className="lg-toolbar-control" aria-pressed={layers[layer]} title={`Include ${layer} changes in the list, highlights and steps`} onClick={() => setLayers(current => ({ ...current, [layer]: !layers[layer] }))}>{layer === 'layout' ? 'Layout' : 'Comments'} {totals[layer]}</button>)}
      {!oneSide && <div className="bp-modes" role="group" aria-label="Visible revisions">{([['left', names.left], ['split', 'Split'], ['right', names.right]] as const).map(([value, name]) => <button key={value} className="lg-toolbar-control" aria-pressed={mode === value} title={value === 'split' ? 'Show both revisions' : `Show only ${name}`} onClick={() => setLayoutMode(value)}>{name}</button>)}</div>}
      <button className="lg-toolbar-control lg-icon-control" title="Highlight changes" aria-label="Highlight changes" aria-pressed={highlight} onClick={() => setHighlight(!highlight)}><Highlighter size={14}/></button>
      {mode === 'split' && <button className="lg-toolbar-control lg-icon-control" title="Synchronize graph views" aria-label="Synchronize graph views" aria-pressed={sync} onClick={() => { setSync(!sync); if (!sync) { const camera = right.current?.getCamera() ?? left.current?.getCamera(); if(camera){left.current?.setCamera(camera);right.current?.setCamera(camera)} } }}><Link2 size={14}/></button>}</>}
      <button className="lg-toolbar-control lg-icon-control" title="Fit graph" aria-label="Fit graph" onClick={fit}><Focus size={14}/></button>
      <button className="lg-toolbar-control lg-icon-control" title="Zoom out" aria-label="Zoom out" onClick={() => zoom(.8)}><Minus size={14}/></button><button className="lg-toolbar-control lg-icon-control" title="Zoom in" aria-label="Zoom in" onClick={() => zoom(1.25)}><Plus size={14}/></button>
      <button className="lg-toolbar-control lg-icon-control" title="Toggle node inspector" aria-label="Toggle node inspector" aria-pressed={inspector} onClick={() => setInspector(!inspector)}>{inspector?<PanelRightClose size={14}/>:<PanelRightOpen size={14}/>}</button>
      {!embedded && <><button ref={fullscreenButton} className="lg-toolbar-control" onClick={() => setExpanded(!expanded)}>{expanded?<Minimize2 size={14}/>:<Maximize2 size={14}/>} {expanded?'Exit full screen':'Full screen'}</button>
      <button className="lg-toolbar-control" onClick={onFallback}>Binary details</button></>}
    </div>
    {project && !embedded && <div className="bp-info" title={`${project.uprojectPath}\nEngine association: ${project.engineAssociation || project.engineVersion}`}>{project.name} · {project.engineVersion === 'Unknown' ? 'Engine version unknown' : `UE ${project.engineVersion}`} · {single ? 'Read-only graph view' : 'Read-only revision review'}</div>}
    {!result && <div className="bp-empty" role={error ? 'alert' : 'status'}>{error ?? 'Reading Blueprint revisions…'}{error && <button onClick={() => onRetry ? onRetry() : setRetry(v => v+1)}><RotateCcw size={14}/> Retry</button>}</div>}
    {result && error && <div className="bp-warning" role="alert">Refresh failed: {error}</div>}
    {result && <>
      {(result.left.status === 'unavailable' || result.right.status === 'unavailable' || pair?.left?.complete === false || pair?.right?.complete === false) && <div className="bp-warning" role="status">{single ? 'Some asset data is unavailable or incomplete. Connections may be incomplete.' : 'Some revision data is unavailable or incomplete. Change highlights cover decoded nodes only.'}<details><summary>Details</summary>{Array.from(new Set([result.left.reason, result.right.reason, ...(pair?.left?.diagnostics??[]), ...(pair?.right?.diagnostics??[])].filter(Boolean))).map((s,i)=><div key={i}>{s}</div>)}</details><button onClick={() => onRetry ? onRetry() : setRetry(v => v+1)}>Retry reading</button></div>}
      {pair?.matchedByName && <div className="bp-info">Graphs matched by name because their saved identities differ.</div>}
      {outsideNote && noLogic && <div className="bp-info bp-outside" role="status"><span>No logic changes in the graphs.</span>{outsideNote}</div>}
      {(pair?.left?.kind === 'state-machine' || pair?.right?.kind === 'state-machine') && <details className="bp-state-overview"><summary>States and transitions</summary><div className="bp-state-sides">{(['left', 'right'] as const).filter(key => !single || key === 'right').map(key => pair?.[key]?.kind === 'state-machine' ? <AnimationStateMachine key={key} graph={pair[key]!} graphs={result[key].document?.graphs ?? []} label={revisionLabels?.[key] ?? (key === 'left' ? 'Base' : 'Selected')} selected={selected} changes={key === 'left' ? leftChanges : rightChanges} onSelect={id => { showNodes(id, [id]); setInspector(true) }} onOpen={openGraph}/> : <section className="bp-state-machine" key={key}>State machine unavailable in this revision.</section>)}</div></details>}
      <div className="bp-body">{embedded && pairs.length > 1 && <nav className="bp-rail" aria-label="Blueprint graphs"><BlueprintGraphList id="bp-graph-rail" {...listProps}>{filterControls}</BlueprintGraphList></nav>}
      <div className="bp-revisions">{!single && mode !== 'right' && pane('left')}{(single || mode !== 'left') && pane('right')}</div>
      {inspector && <aside className="bp-sidebar"><header>{single ? "Nodes" : "Graph changes"} <span>{single ? pair?.right?.nodes.length : shownItems.length}</span></header>{!single && <div className="bp-change-list">{shownItems.map(item => <button key={item.key} className={active === item.key ? 'selected' : ''} aria-pressed={active === item.key} onClick={() => showNodes(item.nodeId!, item.nodeIds ?? [], item.key)}><span style={{ color: changeKinds[item.kind]?.color }} title={changeKinds[item.kind]?.label}>{changeKinds[item.kind]?.mark}</span><div>{item.title}<small>{[item.context, item.kind === 'disconnected' ? 'Disconnected ' + item.summary : item.kind === 'connected' ? 'Connected ' + item.summary : item.summary].filter(Boolean).join(' · ')}</small></div></button>)}
        {!shownItems.length && <p>{pair && (!comparable || incomplete) ? 'Comparison is incomplete.' : items.length ? <>Only layout or comment changes in this graph. <button className="lg-toolbar-control" onClick={() => setLayers({ layout: true, comment: true })}>Show them</button></> : pair ? 'No decoded graph changes. Other asset data may still differ.' : 'No supported graph to compare.'}</p>}</div>}<Inspector item={activeItem} node={node} graph={nodeGraph} labels={names}/>
        {(['left', 'right'] as const).filter(key => !single || key === 'right').flatMap(key => {
          const savedNode = pair?.[key]?.nodes.find(candidate => candidate.id === selected)
          return savedNode ? boundGraphs(savedNode, result[key].document?.graphs ?? []).map(link => <div className="bp-bound-graph" key={key + link.property}><small>{revisionLabels?.[key] ?? (key === 'left' ? 'Base' : 'Selected')} · {link.property}</small>{link.graph ? <button className="lg-toolbar-control" onClick={() => openGraph(link.graph!)}>Open {link.graph.name}{!link.graph.complete ? ' · incomplete' : ''}</button> : <small>Saved graph unavailable or ambiguous: {link.path}</small>}</div>) : []
        })}
        <details className="bp-node-list"><summary>All nodes</summary>{(pair?.right?.nodes ?? pair?.left?.nodes ?? []).map(n => <button key={n.id || n.name} disabled={!n.id} onClick={() => showNodes(n.id, [n.id])}>{nodeTitle(n, pair?.right ?? pair?.left)}</button>)}</details>
      </aside>}</div>
      <footer className="bp-footer">{single ? <>Read-only <span>Node positions are preserved</span></> : <><small aria-label="Graph change summary">{summary}</small>{!noLogic && outsideNote}
        {shownKinds.size > 0 && <ul className="bp-legend" aria-label="Highlight colors">{legend.filter(kind => shownKinds.has(kind)).map(kind => <li key={kind}><i className={kind === 'removed' ? 'bp-legend-dashed' : undefined} style={{ borderColor: changeKinds[kind].color }}/>{changeKinds[kind].label}</li>)}</ul>}
        <span>{mode === 'split' ? sync ? embedded ? 'Views linked · ' : 'Views synchronized · ' : 'Independent views · ' : ''}Read-only</span></>}</footer>
    </>}
  </div>
  return expanded ? createPortal(<ExpandedReview onClose={()=>setExpanded(false)}>{content}</ExpandedReview>, document.body) : content
}

function ExpandedReview({ children, onClose }: { children: React.ReactNode; onClose(): void }) {
  const overlay = useDialogOverlayDismiss(onClose, true, 'Blueprint revision review')
  const rootRef = overlay.ref, close = useRef(onClose)
  close.current = onClose
  const fullscreen = useRef(false)
  useEffect(() => {
    const root = rootRef.current
    let disposed = false
    if (!document.fullscreenElement && root?.requestFullscreen) {
      root.requestFullscreen().then(() => { if(disposed && document.fullscreenElement===root)void document.exitFullscreen();else fullscreen.current=true }).catch(()=>{})
    }
    const changed = () => { if(fullscreen.current && !document.fullscreenElement)close.current() }
    document.addEventListener('fullscreenchange',changed)
    return () => { disposed=true;document.removeEventListener('fullscreenchange',changed);if(fullscreen.current && document.fullscreenElement===root)void document.exitFullscreen().catch(()=>{}) }
  }, [rootRef])
  return <div {...overlay} className="bp-expanded">{children}</div>
}

