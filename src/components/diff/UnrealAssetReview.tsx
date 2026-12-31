import { AssetBlame } from '../blame/AssetBlame'
import { StringTableReview } from './StringTableReview'
import { DataTableReview } from './DataTableReview'
import { BlueprintChangesView } from './BlueprintChangesView'
import { mapAttachmentPositions } from '../../lib/mapTransforms'
import { BlendSpacePreview } from './BlendSpaceReview'
import { blendSpaceClass } from '../../lib/blendSpaceReview'
import { AnimationSequenceContents, AnimationSequencePreview } from './AnimationSequenceReview'
import { PhysicsAssetPreview } from './PhysicsAssetPreview'
import { MapContents } from './MapContents'
import { MeshContents } from './MeshContents'
import { mapInventory } from '../../lib/mapInventory'
import { referencePackage, savedObjectIndex, nativeSceneObject } from '../../lib/assetReferences'
import { MeshPreview } from './MeshPreview'
import { SurfacePreview } from './SurfacePreview'
import { surfacePreviewKind } from '../../lib/surfacePreview'
import { initialMeshCamera } from '../../lib/meshReview'
import { meshSurface } from '../../lib/meshSurface'
import { MapPreview } from './MapPreview'
import { mapPositions, type MapPlane } from '../../lib/mapReview'
import { stateTreeLinks } from '../../lib/stateTreeReview'
import { StateTreePreview } from './StateTreePreview'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Loader2, Maximize2, Minimize2, RotateCcw } from 'lucide-react'
import { ipc } from '@/ipc'
import type { BlueprintComparison, MeshMaterials, UnrealAssetObject } from '../../../electron/blueprintTypes'
import { assetChanges, displayValue, revisionName, reviewObjects, type AssetObjectChange } from '@/lib/unrealAssetReview'
import { useDialogOverlayDismiss } from '@/lib/useDialogOverlayDismiss'
import { BlueprintDiff, type BlueprintDiffProps, type BlueprintFocus } from './BlueprintDiff'
import { blueprintChanges, objectTitle } from '@/lib/blueprintChanges'
import type { LevelMark } from './LevelPreview'
import { preloadKlee } from '@/lib/blueprintKlee'
import { BlueprintChoice } from './BlueprintChoice'
import { useAssetViewerStore } from '@/stores/assetViewerStore'
import { usePerformanceStore } from '@/stores/performanceStore'
import { useRepoStore } from '@/stores/repoStore'
import './UnrealAssetReview.css'
const LevelPreview = React.lazy(() => import('./LevelPreview').then(module => ({ default: module.LevelPreview })))
const ScenePreview = React.lazy(() => import('./ScenePreview').then(module => ({ default: module.ScenePreview })))
const NativeStateTreeBags = React.lazy(() => import('./ScenePreview').then(module => ({ default: module.NativeStateTreeBags })))

const markers = { added: '+', removed: '−', modified: '~', unknown: '?' }
const className = (object: UnrealAssetObject) => object.classPath.split('.').pop() ?? object.classPath

type LinkSide = { object: UnrealAssetObject; objects: UnrealAssetObject[]; side: 'left' | 'right'; label: string; ref: string; packagePath: string }
function ObjectInspector({ object, change, objects, linkSides, onOpen, onSelect }: { object?: UnrealAssetObject; change?: AssetObjectChange; objects: UnrealAssetObject[]; linkSides: LinkSide[]; onOpen(path: string, ref: string): void; onSelect(object: UnrealAssetObject, side?: 'left' | 'right'): void }) {
  const referenceLinks = useMemo(() => linkSides.flatMap(captured => {
    const resolve = savedObjectIndex(captured.objects)
    return (captured.object.references ?? []).slice(0, 128).map(reference => ({ ...captured, reference, target: resolve(captured.object, reference.target), path: referencePackage(reference, captured.packagePath) }))
  }), [linkSides])
  if (!object) return <div className="uar-empty">Select an object or change to inspect its saved values.</div>
  return <section className="uar-inspector" aria-label="Saved object details">
    <strong>{objectTitle(object)}</strong><small>{object.classPath}</small><small>{object.serializedPath ?? object.path}</small>
    {object.sourcePackage && <small>Source package: {object.sourcePackage}</small>}
    {stateTreeLinks(object, objects).map(link => <div className="uar-object-link" key={link.label}><small>{link.label}: {link.description}</small>{link.object && <button className="lg-toolbar-control" onClick={() => onSelect(link.object!)}>Inspect {link.label.toLowerCase()}</button>}</div>)}
    {referenceLinks.length > 0 && <details className="uar-reference-links" open><summary>Saved object references</summary>{referenceLinks.map((link, index) => <div className="uar-object-link" key={index}><small>{link.label} · {link.reference.propertyPath}: {link.reference.target}</small>{link.target ? <button className="lg-toolbar-control" onClick={() => onSelect(link.target!, link.side)}>Inspect {link.label.toLowerCase()} {link.reference.propertyPath}</button> : link.path && /^(WORKING|INDEX|[a-f0-9]{40})$/i.test(link.ref) ? <button className="lg-toolbar-control" onClick={() => onOpen(link.path!, link.ref)}>Open {link.label.toLowerCase()} {link.reference.propertyPath}</button> : <small>Unresolved reference, ambiguous object, custom mount or unavailable captured revision.</small>}</div>)}</details>}
    {change?.ambiguous && <p role="status">Identity is ambiguous. This is not a confirmed addition or removal.</p>}
    {change?.properties.map(property => <div className="uar-property" key={property.path}><small>{property.path}</small><div className="uar-values"><pre className="uar-before">{displayValue(property.before, property.beforePresent)}</pre><span>→</span><pre className="uar-after">{displayValue(property.after, property.afterPresent)}</pre></div></div>)}
    {change?.opaqueChanged && <p className="uar-warning">Native payload changed. Its meaning has not been decoded.</p>}
    <div className="uar-object-properties">{Object.entries(object.properties).map(([name, value]) => <details key={name}><summary>{name}{object.opaqueProperties?.includes(name) ? ' · raw serialized value' : ''}</summary><pre>{displayValue(value)}</pre></details>)}</div>
    {object.opaqueBytes > 0 && <small>{object.opaqueBytes.toLocaleString()} native bytes · not interpreted</small>}
    {object.diagnostics.map(message => <p className="uar-warning" key={message}>{message}</p>)}
  </section>
}

/** Actor that owns a saved object, as named inside its level. */
const levelActor = (path?: string) => /[.:]PersistentLevel\.([^.]+)/.exec(path ?? '')?.[1]

/** Shared package review using existing immutable revision/LFS documents. */
export function UnrealAssetReview(props: BlueprintDiffProps) {
  const { repoPath, request, files, single = false, revisionLabels } = props
  const openPackage = useAssetViewerStore(state => state.openBlueprint)
  const [mapTarget, setMapTarget] = useState<{ left?: string; right?: string } | null>(null)
  const [externalActors, setExternalActors] = useState(request.externalActors === true)
  const { filePath, oldPath, leftRef, rightRef } = mapTarget ? { ...request, filePath: mapTarget.right ?? mapTarget.left!, oldPath: mapTarget.left } : request
  const includeActors = externalActors || !!mapTarget
  const unsupportedCallback = useRef(props.onUnsupported)
  unsupportedCallback.current = props.onUnsupported
  const [result, setResult] = useState<BlueprintComparison | null>(null)
  const [error, setError] = useState(''), [retry, setRetry] = useState(0)
  const captureIdentity = JSON.stringify([repoPath,filePath,oldPath,leftRef,rightRef,single])
  const displayedIdentity = useRef(''), retried = useRef(0)
  const [refreshing, setRefreshing] = useState(false)
  const [view, setView] = useState<'changes' | 'contents' | 'preview' | 'blame'>('preview')
  const [serializedChanges, setSerializedChanges] = useState(false)
  const [levelKey, setLevelKey] = useState('')
  const [graphFocus, setGraphFocus] = useState<BlueprintFocus & { capture: string }>()
  // Once opened, the Changes tab stays mounted so its search, selection and scroll survive a trip to Preview.
  const [changesOpened, setChangesOpened] = useState('')
  // Performance preset: 'off' blocks engine exports and viewers.
  const previewMode = usePerformanceStore(s => s.settings.previews), previewsOff = previewMode === 'off'
  const previewsOffNote = 'Turned off in Settings › Performance.'
  const [contentsMode, setContentsMode] = useState<'focused' | 'all'>('focused')
  const [side, setSide] = useState<'left' | 'right'>('right')
  const [selected, setSelected] = useState(''), [filter, setFilter] = useState('')
  const [blendSample, setBlendSample] = useState('')
  const [sequenceEntry, setSequenceEntry] = useState('')
  const [physicsBody, setPhysicsBody] = useState('')
  const [meshCamera, setMeshCamera] = useState(initialMeshCamera)
  const captureKey = JSON.stringify([repoPath, filePath, oldPath, leftRef, rightRef])
  const [nativeKey, setNativeKey] = useState(''), [meshSource, setMeshSource] = useState(true), [sourceLod, setSourceLod] = useState(0)
  // Opening a static mesh reads its saved shape in milliseconds; only a click may start Unreal.
  const [nativeFast, setNativeFast] = useState(false)
  const [textured, setTextured] = useState(false), [materials, setMaterials] = useState<{ key: string; data?: MeshMaterials; error?: string }>({ key: '' })
  const [nativeSide, setNativeSide] = useState<'left' | 'right'>('right')
  const nativeLodCapture = useRef('')
  const nativeRequested = nativeKey === captureKey
  const [sceneKey, setSceneKey] = useState(''), [sceneMode, setSceneMode] = useState(false)
  const [sceneSide, setSceneSide] = useState<'left' | 'right'>('right')
  const sceneProfile = useRef('')
  const sceneRequested = sceneKey === captureKey
  // HEAD, INDEX and WORKING are moving targets: the same request strings name different content after a commit, stage or save.
  // A cheap identity probe on repository ticks bumps `revision` only when a compared side really changed, so unchanged content is never re-read.
  const mutableRefs = [leftRef, rightRef].some(ref => ref === 'HEAD' || ref === 'INDEX' || ref === 'WORKING')
  const repoTick = useRepoStore(state => mutableRefs && state.repoPath === repoPath ? state.historyTick + ':' + state.statusTick : '')
  const [revision, setRevision] = useState(0)
  const stampBaseline = useRef({ key: '', value: '' })
  useEffect(() => {
    if (!mutableRefs) return
    let cancelled = false
    // Debounce bursts of ticks (watcher storms) into one probe.
    const timer = setTimeout(() => {
      Promise.resolve().then(() => ipc.blueprintStamp(repoPath, { filePath, oldPath, leftRef, rightRef })).then(value => {
        if (cancelled) return
        const baseline = stampBaseline.current
        if (baseline.key !== captureKey) stampBaseline.current = { key: captureKey, value }
        else if (baseline.value !== value) { stampBaseline.current = { key: captureKey, value }; setRevision(count => count + 1) }
      }).catch(() => {})
    }, 300)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [mutableRefs, repoTick, captureKey])
  const [sceneLodSelection, setSceneLodSelection] = useState({ key: '', lod: 0 })
  const sceneLod = sceneLodSelection.key === captureKey ? sceneLodSelection.lod : 0
  const [sceneBakeMaterials, setSceneBakeMaterials] = useState(false)
  const [mapBakeMaterials, setMapBakeMaterials] = useState(false)
  const [showInspector, setShowInspector] = useState(false)
  const [mapScope, setMapScope] = useState<'roots' | 'all'>('roots')
  const [mapQuery, setMapQuery] = useState('')
  const [mapChangedOnly, setMapChangedOnly] = useState(false)
  const [mapAttachments, setMapAttachments] = useState(false)
  const [mapPlane, setMapPlane] = useState<MapPlane>('XY')
  const [mapCamera, setMapCamera] = useState({ zoom: 1, x: 0, y: 0 })
  const [visible, setVisible] = useState(250), [expanded, setExpanded] = useState(false)
  useEffect(() => setVisible(250), [filePath, view, side, filter])
  const fullButton = useRef<HTMLButtonElement>(null), wasExpanded = useRef(false)
  useEffect(() => { if (wasExpanded.current && !expanded) fullButton.current?.focus(); wasExpanded.current = expanded }, [expanded])
  useEffect(() => {
    let cancelled = false
    const requestId = crypto.randomUUID()
    if (/\.uasset$/i.test(filePath)) preloadKlee()
    const changedCapture = displayedIdentity.current !== captureIdentity
    const force = retry !== retried.current
    const profile = JSON.stringify([captureKey, sceneBakeMaterials, sceneLod])
    const reuseScenes = sceneProfile.current === profile
    retried.current = retry
    setError(''); setRefreshing(true)
    if (changedCapture) {
      setSerializedChanges(false); setGraphFocus(undefined)
      setResult(null); setSceneKey(''); setSceneMode(false); setShowInspector(false); setPhysicsBody(''); setSequenceEntry(''); setBlendSample(''); setSelected(''); setFilter(''); setContentsMode('focused'); setMapScope('roots'); setMapQuery(''); setMapChangedOnly(false); setMapAttachments(false); setMapPlane('XY'); setMapCamera({ zoom: 1, x: 0, y: 0 }); setMeshCamera(camera => ({ ...initialMeshCamera, wireframe: camera.wireframe }))
    }
    ipc.blueprintCompare(repoPath, { filePath, oldPath, leftRef, rightRef, requestId, externalActors: includeActors, nativeGeometry: nativeRequested, nativeGeometrySide: nativeRequested ? nativeSide : undefined, nativeGeometryFast: nativeRequested && nativeFast || undefined, nativeScene: sceneRequested && !changedCapture, nativeSceneSide: sceneRequested && /\.umap$/i.test(filePath) ? sceneSide : undefined, sceneRenderOnly: /\.umap$/i.test(filePath), sceneBakeMaterials, sceneLod, force }).then(data => {
      if (cancelled) return
      setResult(previous => {
        if (changedCapture || force || !previous) return data
        const retain = (key: 'left' | 'right') => {
          const old = previous[key], next = data[key]
          if (!old.documentKey || old.documentKey !== next.documentKey || old.path !== next.path || old.resolvedRef !== next.resolvedRef) return next
          return { ...next, ...(nativeRequested && !next.geometry ? { geometry: old.geometry } : {}), ...(sceneRequested && /\.umap$/i.test(filePath) && reuseScenes && !next.scene ? { scene: old.scene } : {}) }
        }
        return { ...data, left: retain('left'), right: retain('right') }
      })
      sceneProfile.current = profile
      displayedIdentity.current = captureIdentity
      setRefreshing(false)
      const present = [data.left, data.right].filter(item => item.status !== 'absent')
      if (present.length && present.every(item => item.status === 'ready' && !item.document?.assetReview && !item.document?.graphs.length)) {
        unsupportedCallback.current?.('Asset class: ' + [...new Set(present.map(item => item.document?.assetClass ?? 'Unknown'))].join(' / ') + '. No inventory was returned by the reader. Showing binary details.')
      }
      // Retry keeps the selected side unless that revision disappeared.
      setSide(current => {
        if (!changedCapture && data[current].status !== 'absent') return current
        return data.right.status === 'absent' ? 'left' : 'right'
      })
      if (nativeRequested && nativeLodCapture.current !== captureKey) {
        nativeLodCapture.current = captureKey
        setSourceLod(data[nativeSide].geometry?.lods.find(lod => lod.vertices.length)?.index ?? 0)
      }
      if (changedCapture) {
        setView('preview')
        const shown = data[data.right.status === 'absent' ? 'left' : 'right'].document?.assetClass
        if (shown === '/Script/Engine.StaticMesh' && !previewsOff && !nativeRequested) { setNativeFast(true); setNativeSide(data.right.status === 'absent' ? 'left' : 'right'); setNativeKey(captureKey) }
      }
    }).catch(reason => { if (!cancelled) { setError(String(reason.message ?? reason)); setRefreshing(false) } })
    return () => { cancelled = true; void ipc.blueprintCancel(requestId).catch(() => {}) }
  }, [repoPath, filePath, oldPath, leftRef, rightRef, single, retry, includeActors, nativeRequested, nativeSide, nativeFast, sceneRequested, sceneSide, sceneBakeMaterials, sceneLod, captureIdentity, captureKey, revision])
  const changes = useMemo(() => result && !single ? assetChanges(result) : [], [result, single])
  const selectedSide = result?.[side], assetDocument = selectedSide?.document
  const reviewSides = useMemo(() => result ? (['left', 'right'] as const).map(key => reviewObjects(result, key)) : [[], []], [result])
  const blendSpace = blendSpaceClass(assetDocument?.assetClass ?? '')
  const sequenceFamily = blendSpace || assetDocument?.assetReview?.family === 'animation-sequence'
  const surfaceKind = surfacePreviewKind(assetDocument?.assetClass)
  const physicsAsset = assetDocument?.assetClass === '/Script/Engine.PhysicsAsset'
  const meshFamily = physicsAsset || assetDocument?.assetReview?.family === 'mesh'
  const objects = reviewSides[side === 'left' ? 0 : 1]
  const nativeSides = useMemo(() => result ? [result.left.geometry, result.right.geometry] : [], [result])
  const sceneSides = useMemo(() => result ? [result.left.scene, result.right.scene] : [], [result])
  const slotPackages = useMemo(() => [...new Set(nativeSides.flatMap(geometry => geometry?.materials?.flatMap(slot => slot.package ?? []) ?? []))].slice(0, 64), [nativeSides])
  const materialKey = JSON.stringify([captureKey, revision, retry, slotPackages])
  useEffect(() => {
    if (!textured || !slotPackages.length || materials.key === materialKey) return
    let cancelled = false
    ipc.meshMaterials(repoPath, filePath, slotPackages).then(data => { if (!cancelled) setMaterials({ key: materialKey, data }) }, reason => { if (!cancelled) setMaterials({ key: materialKey, error: String(reason?.message ?? reason).replace(/^Error invoking remote method '[^']*': (Error: )?/, '') }) })
    return () => { cancelled = true }
  }, [textured, materialKey])
  const surface = useMemo(() => textured && materials.key === materialKey ? meshSurface(nativeSides[side === 'left' ? 0 : 1], sourceLod, materials.data ?? null) : undefined, [textured, materials, materialKey, nativeSides, side, sourceLod])
  const requestMesh = () => {
    const geometry = result?.[side].geometry
    // A click may start Unreal, but only for a mesh the direct read could not handle.
    if (!nativeRequested || geometry?.status === 'unavailable') setNativeFast(false)
    if (geometry?.status !== 'ready') setNativeSide(side)
    setNativeKey(captureKey); setMeshSource(true); setSceneMode(false) }
  const sourceLods = useMemo(() => [...new Set(nativeSides.flatMap(geometry => geometry?.lods.map(lod => lod.index) ?? []))].sort((a, b) => a - b), [nativeSides])
  const mapInventories = useMemo(() => reviewSides.map((objects,index) => mapInventory((index === 0 ? result?.left : result?.right)?.document?.assetReview?.family === 'map' ? objects : [])), [reviewSides,result])
  const mapAsset = assetDocument?.assetReview?.family === 'map'
  const levelMode = mapAsset && !!levelKey && levelKey === captureKey && !sceneMode && !previewsOff
  const levelMarks = useMemo(() => {
    const marks = new Map<string, LevelMark>()
    if (mapAsset) for (const change of changes) {
      const path = (change.right ?? change.left)!.path, actor = levelActor(path)
      // Unreadable native data alone is not a visible edit.
      if (actor && (change.kind !== 'unknown' || change.properties.length)) marks.set(actor, path.endsWith('.' + actor) ? change.kind : marks.get(actor) ?? 'modified')
    }
    return marks
  }, [changes, mapAsset])
  const requestScene = () => { if (previewsOff) return; if (sceneRequested && (sceneMode || !selectedSide?.scene?.key || mapAsset && mapBakeMaterials !== sceneBakeMaterials)) setRetry(value => value + 1); if (mapAsset) { if (!selectedSide?.scene || sceneMode || mapBakeMaterials !== sceneBakeMaterials) setSceneSide(side); setSceneBakeMaterials(mapBakeMaterials) }; setSceneKey(captureKey); setSceneMode(true) }
  const inventory = assetDocument?.assetReview?.family === 'map' ? mapInventories[side === 'left' ? 0 : 1] : null
  const hasMapActors = mapInventories.some(inventory => inventory.actors.length > 0)
  const effectiveMapScope = hasMapActors ? mapScope : 'all'
  const mapNames = useMemo(() => new Map(inventory?.actors.flatMap(actor => [[actor.object.path, actor.name] as [string, string], ...actor.owned.map(object => [object.path, effectiveMapScope === 'roots' && object === actor.root ? actor.name : actor.name + ' / ' + object.name] as [string, string])]) ?? []), [inventory, effectiveMapScope])
  const attachmentModels = useMemo(() => mapAttachments ? reviewSides.map((objects, index) => mapAttachmentPositions(objects, mapInventories[index].roots, mapPlane)) : undefined, [mapAttachments, reviewSides, mapInventories, mapPlane])
  const attachmentBounds = useMemo(() => attachmentModels?.flatMap((model, index) => model.points.filter(point => effectiveMapScope !== 'roots' || mapInventories[index].roots.includes(point.object)).slice(0, 1000)), [attachmentModels, effectiveMapScope, mapInventories])
  const allMapObjects = useMemo(() => reviewSides.flatMap((objects,index) => mapPositions(effectiveMapScope === 'roots' ? mapInventories[index].roots : objects, mapPlane).slice(0,1000).map(point => point.object)), [reviewSides,mapInventories,effectiveMapScope,mapPlane])
  const change = changes.find(item => item.key === selected)
  const object = view === 'changes' ? change?.right ?? change?.left : objects.find(item => item.path === selected)
  const matching = (text: string) => text.toLowerCase().includes(filter.toLowerCase())
  const canCompare = !!result && [result.left, result.right].every(item => item.status === 'absent' || item.status === 'ready' && !!item.document?.assetReview)
  const labels = useMemo(() => ({ left: revisionLabels?.left ?? 'Base', right: revisionLabels?.right ?? 'Selected' }), [revisionLabels?.left, revisionLabels?.right])
  const selectObject = (item: UnrealAssetObject) => { setShowInspector(true); setSelected(item.path); if (/\.(BodySetup|SkeletalBodySetup)$/.test(item.classPath)) setPhysicsBody(item.path) }
  const rows = objects.filter(item => matching(item.name + ' ' + item.path + ' ' + item.classPath))
  const filteredChanges = changes.filter(item => matching((item.right ?? item.left)!.name + ' ' + (item.right ?? item.left)!.path + ' ' + (item.right ?? item.left)!.classPath))
  const hasGraphs = !!result && [result.left, result.right].some(item => item.document?.graphs.length)
  const graphPreview = hasGraphs && view === 'preview'
  // State trees keep their own record list; every other asset gets the readable one.
  const readable = !single && (hasGraphs || canCompare && result.right.document?.assetReview?.family !== 'statetree' && result.left.document?.assetReview?.family !== 'statetree')
  const semanticChanges = readable && view === 'changes' && !serializedChanges
  const review = useMemo(() => result && readable ? blueprintChanges(result, changes) : undefined, [result, readable, changes])
  const tabCounts: Partial<Record<typeof view, number>> = review ? { changes: review.items.filter(item => item.category !== 'presentation').length, ...(hasGraphs && { preview: review.items.filter(item => item.layer === 'logic').length }) } : {}
  useEffect(() => { if (semanticChanges) setChangesOpened(captureIdentity) }, [semanticChanges, captureIdentity])
  const inspectorSide = view === 'changes' ? change?.right ? 'right' : 'left' : side
  const inspectorObjects = reviewSides[inspectorSide === 'left' ? 0 : 1]
  const linkSides = useMemo<LinkSide[]>(() => result ? (view === 'changes' ? (['left', 'right'] as const).flatMap(key => change?.[key] ? [{ object: change[key]!, objects: reviewSides[key === 'left' ? 0 : 1], side: key, label: labels[key], ref: result[key].resolvedRef ?? result[key].ref, packagePath: change[key]!.sourcePackage ?? result[key].path ?? filePath }] : []) : object ? [{ object, objects, side, label: labels[side], ref: selectedSide!.resolvedRef ?? selectedSide!.ref, packagePath: object.sourcePackage ?? selectedSide!.path ?? filePath }] : []) : [], [result, view, change, reviewSides, labels, object, objects, side, selectedSide, filePath])
  const hasMaterials = !!selectedSide?.geometry?.materials?.some(slot => slot.package) && !!selectedSide.geometry.lods.some(lod => lod.uvs)
  const counts = (kind: AssetObjectChange['kind']) => changes.filter(item => item.kind === kind).length
  const fileChoice = files && files.length > 1 ? <BlueprintChoice id="uar-file-choice" label="Unreal asset" value={String(Math.max(0, files.findIndex(file => file.selected ?? file.path === filePath)))} items={files.map((file, index) => ({ value: String(index), name: file.label ?? file.path.split('/').pop() ?? file.path, detail: file.stage ?? '', color: 'var(--lg-text-secondary)' }))} onChange={value => files[Number(value)]?.onSelect()}/> : null
  if (result && [result.left, result.right].some(item => item.document?.assetClass === '/Script/Engine.DataTable')) {
    return <DataTableReview key={captureIdentity} result={result} single={single} title={filePath} labels={labels} onRetry={() => setRetry(value => value + 1)} />
  }
  if (result && [result.left, result.right].some(item => item.document?.assetClass === '/Script/Engine.StringTable')) {
    return <StringTableReview key={captureIdentity} result={result} single={single} title={filePath} labels={labels} onRetry={() => setRetry(value => value + 1)} />
  }
  const body = <div className={graphPreview ? "uar uar-graph-preview" : "uar"} aria-label="Unreal asset review">
    <header className="uar-heading"><div title={`${filePath}\n${assetDocument?.assetClass ?? 'Unreal package'}${assetDocument?.engineVersion ? ` · UE ${assetDocument.engineVersion}` : ''}`}>{graphPreview && fileChoice ? fileChoice : <strong>{filePath.replace(/\\/g, '/').split('/').pop()}</strong>}<small>{filePath}</small><small>{assetDocument?.assetClass ?? 'Unreal package'}{assetDocument?.engineVersion ? ` · saved UE ${assetDocument.engineVersion}` : ''}</small></div><div className="uar-actions"><button className="lg-toolbar-control" onClick={() => { setNativeSide(side); setSceneSide(side); setRetry(value => value + 1) }} title="Reload this asset" disabled={!!hasGraphs && refreshing}><RotateCcw size={14}/> {hasGraphs ? refreshing ? 'Refreshing...' : 'Refresh' : 'Retry'}</button><button ref={fullButton} className="lg-toolbar-control" aria-label={graphPreview ? expanded ? 'Exit full screen' : 'Full screen' : expanded ? 'Exit expanded asset review' : 'Expand asset review'} onClick={() => setExpanded(value => !value)}>{expanded ? <Minimize2 size={14}/> : <Maximize2 size={14}/>}</button><button className="lg-toolbar-control" onClick={() => mapTarget ? setMapTarget(null) : props.onFallback()}>{mapTarget ? 'Back to actor package' : 'Binary details'}</button></div></header>
    {!graphPreview && fileChoice && <div className="uar-files">{fileChoice}</div>}
    {result?.owningMaps && !mapTarget && <div className="uar-scope"><span>Verified owning map: {result.owningMaps.right ?? result.owningMaps.left}</span><button className="lg-toolbar-control" onClick={() => setMapTarget(result.owningMaps!)}>Review owning map</button></div>}
    {/\.umap$/i.test(filePath) && <div className="uar-scope"><button className="lg-toolbar-control" aria-pressed={includeActors} onClick={() => { if (mapTarget) { setMapTarget(null); setExternalActors(false) } else setExternalActors(value => !value) }}>{includeActors ? 'Map + changed external actors' : 'Review changed external actors'}</button><small>Changed packages only · full-world inventory is not loaded</small></div>}
    {result?.externalActors && <div className="uar-external" aria-label="Changed external actor packages"><strong>{result.externalActors.packages.length} of {result.externalActors.total} changed actor packages reviewed{result.externalActors.omitted ? ` · ${result.externalActors.omitted} omitted` : ''}</strong>{result.externalActors.packages.map((pair, index) => <details key={index}><summary>{pair.right.path === pair.left.path ? pair.right.path : pair.left.path + ' → ' + pair.right.path}</summary>{(['left', 'right'] as const).map(key => <div key={key}><small>{labels[key]}: {pair[key].status}{pair[key].reason ? ' · ' + pair[key].reason : ''}</small>{pair[key].status !== 'absent' && <button className="lg-toolbar-control" onClick={() => openPackage(repoPath, pair[key].path, pair[key].ref)}>Inspect {labels[key].toLowerCase()} package</button>}</div>)}</details>)}{result.externalActors.diagnostics.map(message => <small key={message}>{message}</small>)}</div>}
    {!graphPreview && <div className="uar-revisions">{(['left', 'right'] as const).filter(key => !single || key === 'right').map(key => <span key={key}>{labels[key]} <code>{revisionName(key === 'left' ? leftRef : rightRef)}</code></span>)}<small>Read-only</small></div>}
    <nav className="uar-tabs" aria-label="Unreal asset view">{(['changes', 'contents', 'preview', 'blame'] as const).map(tab => <button key={tab} className="lg-toolbar-control" aria-pressed={view === tab} onClick={() => { if (tab === 'preview' && !previewsOff && meshFamily && !physicsAsset && meshSource && !(sceneRequested && sceneMode)) requestMesh(); setView(tab); setSelected(tab === 'changes' ? changes.find(item => item.left?.path === object?.path || item.right?.path === object?.path)?.key ?? '' : object?.path ?? '') }} disabled={single && tab === 'changes'} title={tabCounts[tab] ? tab === 'preview' ? `${tabCounts[tab]} logic change${tabCounts[tab] === 1 ? '' : 's'} in graphs` : `${tabCounts[tab]} change${tabCounts[tab] === 1 ? '' : 's'}, not counting layout and comments` : undefined}>{tab[0].toUpperCase() + tab.slice(1)}{!!tabCounts[tab] && <span className="uar-tab-count" aria-hidden="true">{tabCounts[tab]}</span>}</button>)}</nav>
    {view === 'blame' && <div className="uar-view-tools"><div>{(['left', 'right'] as const).filter(key => !single || key === 'right').map(key => <button key={key} className="lg-toolbar-control" aria-pressed={side === key} onClick={() => setSide(key)}>{labels[key]}</button>)}</div></div>}
    <AssetBlame repoPath={repoPath} filePath={side === 'left' ? oldPath ?? filePath : filePath} revision={side === 'left' ? leftRef : rightRef} active={view === 'blame'}/>
    {view !== 'blame' && <>{error && <div className="uar-empty" role="alert">{error}</div>}
    {refreshing && result && <p className="uar-caption" role="status">Updating preview… Showing the previous capture until the requested detail is ready.</p>}
    {!result ? !error && <div className="uar-empty" role="status">Reading saved asset revisions…</div> : <>
      {view !== 'changes' && !graphPreview && <div className="uar-view-tools"><div>{(['left', 'right'] as const).filter(key => !single || key === 'right').map(key => <button key={key} className="lg-toolbar-control" aria-pressed={side === key} onClick={() => { const next = reviewObjects(result, key); const matches = object ? next.filter(candidate => object.id ? candidate.id === object.id : candidate.path === object.path && !candidate.id) : []; if (nativeRequested && meshSource && view === 'preview' && !result[key].geometry) setNativeSide(key); if (mapAsset && sceneRequested && sceneMode && !result[key].scene) setSceneSide(key); setSide(key); setSelected(matches.length === 1 ? matches[0].path : '') }}>{labels[key]}</button>)}</div><small>{!single && result.right.status === 'absent' && <span className="uar-removed">Deleted in {labels.right.toLowerCase()} · </span>}{!single && result.left.status === 'absent' && <span className="uar-added">New file · </span>}{objects.length.toLocaleString()} package objects</small></div>}
      {hasGraphs && <div className="uar-graph" style={{ display: view === 'preview' ? 'flex' : 'none' }}><BlueprintDiff {...props} embedded refreshing={refreshing} files={undefined} comparison={result} review={review} onOpenChanges={() => { setSerializedChanges(false); setView('changes') }} focus={graphFocus?.capture === captureIdentity ? graphFocus : undefined} onRetry={() => setRetry(value => value + 1)}/></div>}
      {review && (semanticChanges || changesOpened === captureIdentity) && <div className="uar-graph" style={{ display: semanticChanges ? 'flex' : 'none' }}><BlueprintChangesView key={captureIdentity} review={review} labels={labels} onRaw={() => setSerializedChanges(true)} onOpenNode={item => { setGraphFocus({ capture: captureIdentity, graphKey: item.graphKey!, itemKey: item.key, nodeId: item.nodeId, nodeIds: item.nodeIds, requestId: crypto.randomUUID() }); setView('preview') }} /></div>}
      {view === 'changes' && readable && serializedChanges && <div className="uar-view-tools"><button className="lg-toolbar-control" onClick={() => setSerializedChanges(false)}>Back to readable changes</button><span>Serialized records include generated data and package-local fingerprints.</span></div>}
      {!(view === 'preview' && hasGraphs) && !semanticChanges && <div className={view === 'preview' ? 'uar-workspace uar-preview-workspace' + (showInspector ? ' uar-with-inspector' : '') : 'uar-workspace'}><section className="uar-content">
        {(view === 'contents' || view === 'changes') && <input className="uar-filter" aria-label="Filter asset objects" placeholder="Filter names, classes or paths…" value={filter} onChange={event => setFilter(event.target.value)}/>}
        {view === 'contents' && (inventory?.actors.length || meshFamily || sequenceFamily) ? <div className="uar-map-tools"><button className="lg-toolbar-control" aria-pressed={contentsMode === 'focused'} onClick={() => setContentsMode('focused')}>{inventory ? 'Actors and owned exports' : sequenceFamily ? 'Animation metadata' : 'Mesh metadata'}</button><button className="lg-toolbar-control" aria-pressed={contentsMode === 'all'} onClick={() => setContentsMode('all')}>All objects</button></div> : null}
        {view === 'contents' && contentsMode === 'focused' && inventory && inventory.actors.length > 0 && <MapContents objects={objects} selected={selected} filter={filter} visible={visible} onSelect={selectObject}/>}
        {view === 'contents' && contentsMode === 'focused' && meshFamily && <MeshContents objects={objects} selected={selected} filter={filter} visible={visible} onSelect={selectObject}/>}
        {view === 'contents' && contentsMode === 'focused' && sequenceFamily && <AnimationSequenceContents objects={objects} selected={selected} filter={filter} onSelect={selectObject}/>}
        {view === 'changes' && <><div className="uar-counts">{(['added', 'removed', 'modified', 'unknown'] as const).map(kind => <span className={'uar-' + kind} key={kind}>{markers[kind]} {counts(kind)} {kind}</span>)}</div>{!canCompare ? <div className="uar-empty">Comparison unavailable. {result.left.reason ?? result.right.reason ?? 'One side has no decoded inventory.'} Unknown content is not treated as absent.</div> : changes.length === 0 ? <div className="uar-empty">No differences in decoded objects/properties. Other package data may still differ.</div> : filteredChanges.slice(0, visible).map(item => <button className={'uar-row uar-' + item.kind} key={item.key} aria-pressed={selected === item.key} onClick={() => setSelected(item.key)}><span>{markers[item.kind]}</span><span>{(item.right ?? item.left)!.name}<small>{className((item.right ?? item.left)!)}{(item.right ?? item.left)!.sourcePackage && ' · ' + (item.right ?? item.left)!.sourcePackage}</small></span><small>{item.kind}{item.opaqueChanged ? ' · native data' : ''}</small></button>)}</>}
        {view === 'contents' && (contentsMode === 'all' || !inventory?.actors.length && !meshFamily && !sequenceFamily) && (selectedSide?.status !== 'ready' ? <div className="uar-empty">{selectedSide?.status === 'absent' ? 'File absent in this revision.' : selectedSide?.reason}</div> : rows.slice(0, visible).map(item => <button className="uar-row" key={item.path} aria-pressed={selected === item.path} onClick={() => selectObject(item)}><span>{item.name}<small>{className(item)} · {item.sourcePackage ?? item.outer}</small></span><small>{Object.keys(item.properties).length} fields{!item.decoded ? ' · incomplete' : ''}</small></button>))}
        {view === 'preview' && previewsOff && <p className="uar-caption" role="status">3D and engine previews are turned off in Settings › Performance. Saved-data views stay available.</p>}
        {view === 'preview' && ['/Script/Engine.StaticMesh', '/Script/Engine.SkeletalMesh'].includes(assetDocument?.assetClass ?? '') && <div className="uar-map-tools"><button className="lg-toolbar-control" aria-pressed={meshSource && !meshCamera.wireframe} disabled={previewsOff} title={previewsOff ? previewsOffNote : undefined} onClick={() => { requestMesh(); setMeshCamera({ ...meshCamera, wireframe: false }) }}>Mesh</button><button className="lg-toolbar-control" aria-pressed={!meshSource} onClick={() => { setMeshSource(false); setSceneMode(false); setMeshCamera({ ...meshCamera, wireframe: false }) }}>Collision</button><button className="lg-toolbar-control" aria-pressed={meshSource && meshCamera.wireframe} onClick={() => { requestMesh(); setMeshCamera({ ...meshCamera, wireframe: true }) }}>Wireframe</button>{assetDocument?.assetClass === '/Script/Engine.StaticMesh' && <button className="lg-toolbar-control" aria-pressed={textured && meshSource && !meshCamera.wireframe} disabled={previewsOff || !hasMaterials} title={previewsOff ? previewsOffNote : hasMaterials ? 'Show the base color of each material' : 'This mesh has no readable material slots'} onClick={() => { const showing = textured && meshSource && !meshCamera.wireframe; setTextured(!showing); setMeshSource(true); setSceneMode(false); setMeshCamera({ ...meshCamera, wireframe: false }) }}>Material</button>}{nativeRequested && meshSource && sourceLods.length > 0 && <BlueprintChoice id="uar-source-lod" label="Source LOD" value={String(sourceLod)} items={sourceLods.map(index => ({ value: String(index), name: `LOD ${index}`, detail: '', color: 'var(--lg-text-secondary)' }))} onChange={value => { setSourceLod(Number(value)); setMeshCamera({ ...initialMeshCamera, wireframe: meshCamera.wireframe }) }}/>}<small>{assetDocument?.assetClass?.endsWith('.StaticMesh') ? !textured || !meshSource || meshCamera.wireframe || !hasMaterials ? 'Read from the saved file' : materials.key !== materialKey ? 'Reading materials…' : materials.error ?? 'Base color from the files on disk' : 'Requires the matching installed UE version · captured package only'}</small></div>}
        {view === 'preview' && ['/Script/Engine.World','/Script/Engine.StaticMesh','/Script/Engine.SkeletalMesh','/Script/Engine.AnimSequence','/Script/Engine.AnimComposite','/Script/StateTreeModule.StateTree','/Script/Engine.Material','/Script/Engine.MaterialInstanceConstant','/Script/Engine.Texture2D'].includes(assetDocument?.assetClass ?? '') && (mapAsset ? <div className="uar-preview-toolbar">
          <div className="uar-map-tools"><button className="lg-toolbar-control" aria-pressed={(!sceneRequested || !sceneMode) && !levelMode} onClick={() => { setSceneMode(false); setLevelKey('') }}>Saved positions</button><button className="lg-toolbar-control" aria-pressed={levelMode} disabled={previewsOff} title={previewsOff ? previewsOffNote : 'Simplified shapes read from the files on disk'} onClick={() => { setSceneMode(false); setLevelKey(captureKey) }}>3D overview</button><button className="lg-toolbar-control" aria-pressed={showInspector} onClick={() => setShowInspector(value => !value)}>Object details</button></div>
          <details className="uar-map-export"><summary>3D geometry export (slow)</summary><p className="uar-caption">Optional export using installed Unreal Engine. Captures mesh geometry and render assets from this revision. It can take minutes and may omit unsupported content. Use Saved positions and Changes for everyday review.</p><button className="lg-toolbar-control" disabled={previewsOff || refreshing && sceneRequested} title={previewsOff ? previewsOffNote : undefined} onClick={requestScene}>{refreshing && sceneRequested ? 'Exporting geometry…' : sceneRequested && sceneMode ? 'Retry 3D export (slow)' : selectedSide?.scene?.key && mapBakeMaterials === sceneBakeMaterials ? 'Show exported geometry' : 'Export 3D geometry (slow)'}</button><label><input type="checkbox" aria-label="Bake complex materials with GPU" checked={mapBakeMaterials} onChange={event => setMapBakeMaterials(event.target.checked)}/> Bake complex materials (slower)</label></details>
        </div> : <div className="uar-preview-toolbar">
          <div className="uar-map-tools"><button className="lg-toolbar-control" aria-pressed={sceneRequested && sceneMode} disabled={previewsOff || refreshing && sceneRequested} title={previewsOff ? previewsOffNote : undefined} onClick={requestScene}>{refreshing && sceneRequested ? 'Rendering scene…' : assetDocument?.assetReview?.family === 'statetree' ? 'Decode native parameters with Unreal' : surfaceKind ? `Render ${surfaceKind}` : 'Render scene with dependencies'}</button><button className="lg-toolbar-control" aria-pressed={!sceneRequested || !sceneMode} onClick={() => setSceneMode(false)}>Saved-data preview</button><button className="lg-toolbar-control" aria-pressed={showInspector} onClick={() => setShowInspector(value => !value)}>Object details</button></div>
          <details className="uar-preview-options"><summary>Render options</summary>{assetDocument?.assetReview?.family !== 'statetree' && surfaceKind !== 'texture' && <label><input type="checkbox" aria-label="Bake complex materials with GPU" checked={sceneBakeMaterials} onChange={event => setSceneBakeMaterials(event.target.checked)}/> Bake complex materials (GPU)</label>}<p className="uar-caption">Renders the selected revision with its dependencies using a matching installed Unreal Engine. Large maps can take several minutes.</p></details>
        </div>)}
        {view === 'preview' && sceneRequested && sceneMode && refreshing && <div className="uar-scene-loading" role="status"><Loader2 className="uar-preview-spinner" size={18} aria-hidden="true"/><span>{mapAsset ? 'Exporting 3D geometry with Unreal Engine…' : 'Rendering scene with Unreal Engine…'}<small>{mapAsset ? 'Capturing render assets for an optional geometry export. Saved positions and Changes remain available.' : 'Capturing revision dependencies and exporting geometry. You can switch to Saved-data preview while this runs.'}</small></span></div>}

        {view === 'preview' && sceneRequested && sceneMode && ['/Script/Engine.StaticMesh','/Script/Engine.SkeletalMesh'].includes(assetDocument?.assetClass ?? '') && <div className="uar-map-tools"><BlueprintChoice id="uar-render-lod" label="Render LOD preference" value={String(sceneLod)} items={Array.from({length:Math.max(sceneLod + 1,Math.min(8,Math.max(1,...sceneSides.map(scene => scene?.renderLod?.count ?? 0))))},(_,index) => ({value:String(index),name:'LOD ' + index,detail:'Engine render model',color:'var(--lg-text-secondary)'}))} onChange={value => setSceneLodSelection({key:captureKey,lod:Number(value)})}/><small>Requested render LOD; saved minimum/platform settings may constrain engine output.</small></div>}
        {sceneRequested && (!!sceneSides[side === 'left' ? 0 : 1] || !refreshing) && <div style={{display: view === 'preview' && sceneMode ? 'block' : 'none'}}><React.Suspense fallback={<p role="status">Loading engine scene viewer…</p>}>{assetDocument?.assetReview?.family === 'statetree' ? <NativeStateTreeBags scenes={sceneSides} side={side}/> : <ScenePreview surfaceKind={surfaceKind} scenes={sceneSides} paths={[result?.left.path ?? filePath,result?.right.path ?? filePath]} side={side} labels={labels} visible={view === 'preview' && sceneMode} onInspectActor={path => { const target = nativeSceneObject(path,objects,selectedSide?.path ?? filePath); if (target) selectObject(target) }}/>}</React.Suspense></div>}
        {view === 'preview' && levelMode && <React.Suspense fallback={<p role="status">Loading 3D view…</p>}><LevelPreview repoPath={repoPath} filePath={selectedSide?.path ?? filePath} marks={levelMarks} selected={levelActor(object?.path)} onSelect={actor => { const target = objects.find(item => levelActor(item.path) === actor && item.path.endsWith('.' + actor)); if (target) selectObject(target) }}/></React.Suspense>}
        {view === 'preview' && !levelMode && !(sceneRequested && sceneMode) && (selectedSide?.status !== 'ready' ? <div className="uar-empty">{selectedSide?.status === 'absent' ? 'File absent in this revision.' : selectedSide?.reason}</div> : assetDocument?.assetReview?.family === 'statetree' ? <StateTreePreview objects={objects} changes={changes} side={side} onSelect={selectObject}/> : assetDocument?.assetReview?.family === 'map' ? <MapPreview attachment={attachmentModels ? { ...attachmentModels[side === 'left' ? 0 : 1], allPoints: attachmentBounds! } : undefined} onAttachment={value => { if (value === mapAttachments) return; setMapAttachments(value); setMapCamera({ zoom: 1, x: 0, y: 0 }) }} query={mapQuery} onQuery={setMapQuery} changedOnly={mapChangedOnly} onChangedOnly={setMapChangedOnly} canCompare={!single && canCompare} scope={effectiveMapScope} roots={inventory?.roots} actorCount={inventory?.actors.length ?? 0} onScope={hasMapActors ? value => { if (value === effectiveMapScope) return; setMapScope(value); setMapCamera({ zoom: 1, x: 0, y: 0 }) } : undefined} plane={mapPlane} onPlane={value => { if (value === mapPlane) return; setMapPlane(value); setMapCamera({ zoom: 1, x: 0, y: 0 }) }} names={mapNames} objects={objects} allObjects={allMapObjects} changes={changes} side={side} selected={selected} camera={mapCamera} onCamera={setMapCamera} onSelect={selectObject}/> : surfaceKind ? <SurfacePreview kind={surfaceKind} objects={objects} thumbnail={assetDocument?.thumbnail}/> : blendSpace ? <BlendSpacePreview objects={objects} allObjects={reviewSides} selected={blendSample} onSelected={setBlendSample} onSelect={selectObject}/> : sequenceFamily ? <AnimationSequencePreview objects={objects} allObjects={reviewSides} selected={sequenceEntry} onSelected={setSequenceEntry} onSelect={selectObject}/> : physicsAsset ? <PhysicsAssetPreview labels={labels} single={single} objects={objects} allObjects={reviewSides} camera={meshCamera} onCamera={setMeshCamera} selected={physicsBody || selected} onSelect={selectObject}/> : meshFamily ? <MeshPreview loading={refreshing && nativeRequested && meshSource && !nativeSides[side === 'left' ? 0 : 1]} showWireframeControl={false} surface={meshSource ? surface : undefined} nativeSides={meshSource ? nativeSides : undefined} lod={sourceLod} labels={labels} single={single} objects={objects} allObjects={reviewSides} camera={meshCamera} onCamera={setMeshCamera} selected={selected} onSelect={selectObject}/> : <div className="uar-empty">No visual decoder is available for this asset class. Saved objects and properties are available in Contents.{' '}{!single && <button className="lg-toolbar-control" onClick={() => setView('changes')}>Show changes</button>}</div>)}
        {(view === 'contents' ? rows.length : view === 'changes' ? filteredChanges.length : 0) > visible && <button className="lg-toolbar-control" onClick={() => setVisible(value => value + 250)}>Show 250 more objects</button>}
      </section>{(view !== 'preview' || showInspector) && <ObjectInspector object={object} objects={inspectorObjects} linkSides={linkSides} onOpen={(path, ref) => openPackage(repoPath, path, ref)} onSelect={(item, targetSide) => { setView('contents'); setContentsMode('all'); setSide(targetSide ?? inspectorSide); selectObject(item) }} change={view === 'changes' ? change : changes.find(item => item[side]?.path === object?.path)}/>}</div>}
      <footer className="uar-coverage"><details><summary>Preview coverage and limitations</summary>{result.externalActors && <span>Actor additions/removals refer to the selected map scope. Data layers and asset references are saved fields only; inherited values and world transforms remain unresolved.</span>}{[...new Set([...(result.left.document?.assetReview?.coverage ?? []), ...(result.right.document?.assetReview?.coverage ?? [])])].map(message => <span key={message}>{message}</span>)}{result.left.status === 'unavailable' && <span>{labels.left}: {result.left.reason}</span>}{result.right.status === 'unavailable' && <span>{labels.right}: {result.right.reason}</span>}</details></footer>
    </>}</>}
  </div>
  return expanded ? createPortal(<ExpandedAssetReview onClose={() => setExpanded(false)}>{body}</ExpandedAssetReview>, document.body) : body
}

function ExpandedAssetReview({ children, onClose }: { children: React.ReactNode; onClose(): void }) {
  const overlay = useDialogOverlayDismiss(onClose, true, 'Unreal asset review')
  return <div {...overlay} className="bp-expanded uar-expanded">{children}</div>
}
