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
import { mapPositions, type ChangeFilter, type MapPlane } from '../../lib/mapReview'
import { stateTreeLinks } from '../../lib/stateTreeReview'
import { StateTreePreview } from './StateTreePreview'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Loader2, Maximize2, Minimize2, PanelRightClose, PanelRightOpen, RotateCcw } from 'lucide-react'
import { ipc } from '@/ipc'
import type { BlueprintComparison, MeshMaterials, UnrealAssetObject } from '../../../electron/blueprintTypes'
import { assetChanges, displayValue, revisionName, reviewObjects, type AssetObjectChange } from '@/lib/unrealAssetReview'
import { useDialogOverlayDismiss } from '@/lib/useDialogOverlayDismiss'
import { BlueprintDiff, type BlueprintDiffProps, type BlueprintFocus } from './BlueprintDiff'
import { blueprintChanges, objectTitle } from '@/lib/blueprintChanges'
import type { LevelMark, LevelMemory } from './LevelPreview'
import type { AnimationMemory } from './AnimationPreview'
import { preloadKlee } from '@/lib/blueprintKlee'
import { BlueprintChoice, type BlueprintChoiceItem } from './BlueprintChoice'
import { PreviewMenu, PreviewToolbar } from './PreviewToolbar'
import { useAssetViewerStore } from '@/stores/assetViewerStore'
import { usePerformanceStore } from '@/stores/performanceStore'
import { useRepoStore } from '@/stores/repoStore'
import './UnrealAssetReview.css'
const LevelPreview = React.lazy(() => import('./LevelPreview').then(module => ({ default: module.LevelPreview })))
const AnimationPreview = React.lazy(() => import('./AnimationPreview').then(module => ({ default: module.AnimationPreview })))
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
  // Maps open in 3D. The flat map is a choice that lasts, or a fallback for one map that 3D cannot show.
  const [flatMap, setFlatMap] = useState(false), [levelAsked, setLevelAsked] = useState(''), [levelProblem, setLevelProblem] = useState({ key: '', reason: '' })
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
  // Shared by the flat map and the 3D overview.
  const [mapShow, setMapShow] = useState<ChangeFilter>('all')
  const levelMemory = useRef<LevelMemory>({ key: '', level: null, file: '' })
  const animationMemory = useRef<AnimationMemory>({ key: '', review: null, time: 0 })
  const [timing, setTiming] = useState(false), [motionProblem, setMotionProblem] = useState({ key: '', reason: '' })
  const [toolbar, setToolbar] = useState<HTMLElement | null>(null)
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
      setResult(null); setSceneKey(''); setSceneMode(false); setShowInspector(false); setPhysicsBody(''); setSequenceEntry(''); setBlendSample(''); setSelected(''); setFilter(''); setContentsMode('focused'); setMapScope('roots'); setMapQuery(''); setMapShow('all'); setMapAttachments(false); setMapPlane('XY'); setMapCamera({ zoom: 1, x: 0, y: 0 }); setMeshCamera(camera => ({ ...initialMeshCamera, wireframe: camera.wireframe }))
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
  const levelMode = mapAsset && !flatMap && levelProblem.key !== captureKey && displayedIdentity.current === captureIdentity && !sceneMode && !previewsOff
  const levelMarks = useMemo(() => {
    const marks = new Map<string, LevelMark>(), own = new Map<string, LevelMark>()
    if (mapAsset) for (const change of changes) {
      const path = (change.right ?? change.left)!.path, actor = levelActor(path)
      // Unreadable native data alone is not a visible edit.
      if (actor && (change.kind !== 'unknown' || change.properties.length)) marks.set(actor, marks.get(actor) ?? 'modified')
      // Unreal reuses names: an actor can be deleted and an unrelated one can take its name.
      if (actor && path.endsWith('.' + actor)) own.set(actor, own.has(actor) && own.get(actor) !== change.kind ? 'replaced' : change.kind)
    }
    for (const [actor, kind] of own) if (marks.has(actor)) marks.set(actor, kind)
    return marks
  }, [changes, mapAsset])
  const removedKeys = useMemo(() => new Set(mapAsset ? changes.filter(change => change.kind === 'removed' && change.left).map(change => change.left!) : []), [changes, mapAsset])
  const requestScene = () => { if (previewsOff) return; if (sceneRequested && (sceneMode || !selectedSide?.scene?.key || mapAsset && mapBakeMaterials !== sceneBakeMaterials)) setRetry(value => value + 1); if (mapAsset) { if (!selectedSide?.scene || sceneMode || mapBakeMaterials !== sceneBakeMaterials) setSceneSide(side); setSceneBakeMaterials(mapBakeMaterials) }; setSceneKey(captureKey); setSceneMode(true) }
  const inventory = assetDocument?.assetReview?.family === 'map' ? mapInventories[side === 'left' ? 0 : 1] : null
  const hasMapActors = mapInventories.some(inventory => inventory.actors.length > 0)
  const effectiveMapScope = hasMapActors ? mapScope : 'all'
  const mapNames = useMemo(() => new Map((inventory ? [...mapInventories[0].actors, ...inventory.actors] : []).flatMap(actor => [[actor.object.path, actor.name] as [string, string], ...actor.owned.map(object => [object.path, effectiveMapScope === 'roots' && object === actor.root ? actor.name : actor.name + ' / ' + object.name] as [string, string])])), [inventory, mapInventories, effectiveMapScope])
  const attachmentModels = useMemo(() => mapAttachments ? reviewSides.map((objects, index) => mapAttachmentPositions(objects, mapInventories[index].roots, mapPlane)) : undefined, [mapAttachments, reviewSides, mapInventories, mapPlane])
  const attachmentBounds = useMemo(() => attachmentModels?.flatMap((model, index) => model.points.filter(point => effectiveMapScope !== 'roots' || mapInventories[index].roots.includes(point.object)).slice(0, 1000)), [attachmentModels, effectiveMapScope, mapInventories])
  const allMapObjects = useMemo(() => reviewSides.flatMap((objects,index) => mapPositions(effectiveMapScope === 'roots' ? mapInventories[index].roots : objects, mapPlane).slice(0,1000).map(point => point.object)), [reviewSides,mapInventories,effectiveMapScope,mapPlane])
  const removedMapObjects = useMemo(() => effectiveMapScope === 'roots' ? mapInventories[0].roots.filter(root => removedKeys.has(root)) : [...removedKeys], [effectiveMapScope, mapInventories, removedKeys])
  const change = changes.find(item => item.key === selected)
  const here = view === 'changes' ? undefined : objects.find(item => item.path === selected)
  // A removed object can be picked on the map while the other revision is shown.
  const gone = view === 'preview' && mapAsset && side === 'right' && !here ? [...removedKeys].find(item => item.path === selected) : undefined
  const object = view === 'changes' ? change?.right ?? change?.left : here ?? gone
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
  const inspectorSide = view === 'changes' ? change?.right ? 'right' : 'left' : gone ? 'left' : side
  const inspectorObjects = reviewSides[inspectorSide === 'left' ? 0 : 1]
  const linkSides = useMemo<LinkSide[]>(() => result ? (view === 'changes' ? (['left', 'right'] as const).flatMap(key => change?.[key] ? [{ object: change[key]!, objects: reviewSides[key === 'left' ? 0 : 1], side: key, label: labels[key], ref: result[key].resolvedRef ?? result[key].ref, packagePath: change[key]!.sourcePackage ?? result[key].path ?? filePath }] : []) : object ? [{ object, objects: inspectorObjects, side: inspectorSide, label: labels[inspectorSide], ref: result[inspectorSide].resolvedRef ?? result[inspectorSide].ref, packagePath: object.sourcePackage ?? result[inspectorSide].path ?? filePath }] : []) : [], [result, view, change, reviewSides, labels, object, inspectorObjects, inspectorSide, filePath])
  const hasMaterials = !!selectedSide?.geometry?.materials?.some(slot => slot.package) && !!selectedSide.geometry.lods.some(lod => lod.uvs)
  const counts = (kind: AssetObjectChange['kind']) => changes.filter(item => item.kind === kind).length
  const fileChoice = files && files.length > 1 ? <BlueprintChoice id="uar-file-choice" label="Unreal asset" value={String(Math.max(0, files.findIndex(file => file.selected ?? file.path === filePath)))} items={files.map((file, index) => ({ value: String(index), name: file.label ?? file.path.split('/').pop() ?? file.path, detail: file.stage ?? '', color: 'var(--lg-text-secondary)' }))} onChange={value => files[Number(value)]?.onSelect()}/> : null
  if (result && [result.left, result.right].some(item => item.document?.assetClass === '/Script/Engine.DataTable')) {
    return <DataTableReview key={captureIdentity} result={result} single={single} title={filePath} labels={labels} onRetry={() => setRetry(value => value + 1)} />
  }
  if (result && [result.left, result.right].some(item => item.document?.assetClass === '/Script/Engine.StringTable')) {
    return <StringTableReview key={captureIdentity} result={result} single={single} title={filePath} labels={labels} onRetry={() => setRetry(value => value + 1)} />
  }
  const showSide = (key: 'left' | 'right') => {
    if (!result) { setSide(key); return }
    const next = reviewObjects(result, key)
    const matches = object ? next.filter(candidate => object.id ? candidate.id === object.id : candidate.path === object.path && !candidate.id) : []
    if (nativeRequested && meshSource && view === 'preview' && !result[key].geometry) setNativeSide(key)
    if (mapAsset && sceneRequested && sceneMode && !result[key].scene) setSceneSide(key)
    setSide(key); setSelected(matches.length === 1 ? matches[0].path : '')
  }
  const sequenceAsset = assetDocument?.assetClass === '/Script/Engine.AnimSequence'
  const motionMode = sequenceAsset && !timing && motionProblem.key !== captureKey && displayedIdentity.current === captureIdentity && !(sceneRequested && sceneMode) && !previewsOff
  const levelShown = (levelMode || motionMode) && view === 'preview', canSwap = !single && result?.left.status === 'ready' && result.right.status === 'ready'
  const levelVersion = JSON.stringify([retry, result?.left.documentKey, result?.right.documentKey, result?.externalActors?.packages.map(pair => [pair.left.documentKey, pair.right.documentKey])])
  const assetClass = assetDocument?.assetClass ?? ''
  const meshAsset = ['/Script/Engine.StaticMesh', '/Script/Engine.SkeletalMesh'].includes(assetClass), staticMesh = assetClass === '/Script/Engine.StaticMesh'
  const rendersInUnreal = ['/Script/Engine.World', '/Script/Engine.StaticMesh', '/Script/Engine.SkeletalMesh', '/Script/Engine.AnimSequence', '/Script/Engine.AnimComposite', '/Script/StateTreeModule.StateTree', '/Script/Engine.Material', '/Script/Engine.MaterialInstanceConstant', '/Script/Engine.Texture2D'].includes(assetClass)
  // Static meshes and maps already show a shape; everything else needs the render within reach.
  const quietRender = mapAsset || staticMesh
  const sceneShown = sceneRequested && sceneMode
  const choice = (value: string, name: string, detail: string, extra: Partial<BlueprintChoiceItem> = {}): BlueprintChoiceItem => ({ value, name, detail, color: 'var(--lg-text-secondary)', ...extra, ...(extra.disabled && previewsOff && { detail: previewsOffNote }) })
  const rendered = sceneRequested ? [choice('scene', mapAsset ? 'Exported geometry' : 'Unreal render', 'Made by Unreal Engine')] : []
  const previewChoices = meshAsset ? [
    choice('mesh', 'Mesh', staticMesh ? 'Read from the saved file' : 'Needs the matching Unreal version', { disabled: previewsOff }),
    ...(staticMesh ? [choice('material', 'Material', hasMaterials ? 'Base color' : 'No readable material slots', { title: 'Show the base color of each material', disabled: previewsOff || !hasMaterials })] : []),
    choice('wireframe', 'Wireframe', 'Edges and vertices', { disabled: previewsOff }), choice('collision', 'Collision', 'Saved collision shapes'), ...rendered,
  ] : mapAsset ? [
    choice('level', '3D overview', 'Simplified shapes', { disabled: previewsOff }), choice('positions', 'Saved positions', 'Flat map'), ...rendered,
  ] : sequenceAsset ? [
    choice('motion', 'Playback', 'Skeleton and simple mesh', { disabled: previewsOff }), choice('timing', 'Timing', 'Saved duration and notifies'), ...rendered,
  ] : rendered.length ? [choice('saved', 'Saved data', ''), ...rendered] : []
  const previewChoice = sceneShown ? 'scene' : meshAsset ? !meshSource ? 'collision' : meshCamera.wireframe ? 'wireframe' : textured && hasMaterials ? 'material' : 'mesh' : mapAsset ? levelMode ? 'level' : 'positions' : sequenceAsset ? motionMode ? 'motion' : 'timing' : 'saved'
  const showPreview = (value: string) => {
    if (value === 'scene') { setSceneMode(true); return }
    setSceneMode(false)
    if (mapAsset) { setFlatMap(value === 'positions'); if (value === 'level') { setLevelAsked(captureKey); setLevelProblem({ key: '', reason: '' }) } }
    if (sequenceAsset) { setTiming(value === 'timing'); if (value === 'motion') setMotionProblem({ key: '', reason: '' }) }
    if (!meshAsset) return
    if (value === 'collision') setMeshSource(false); else requestMesh()
    if (value === 'mesh' || value === 'material') setTextured(value === 'material')
    setMeshCamera({ ...meshCamera, wireframe: value === 'wireframe' })
  }
  const renderButton = (done?: () => void) => <button className="lg-toolbar-control" disabled={previewsOff || refreshing && sceneRequested} title={previewsOff ? previewsOffNote : undefined} onClick={() => { requestScene(); done?.() }}>{mapAsset
    ? refreshing && sceneRequested ? 'Exporting geometry…' : sceneShown ? 'Retry 3D export (slow)' : selectedSide?.scene?.key && mapBakeMaterials === sceneBakeMaterials ? 'Show exported geometry' : 'Export 3D geometry (slow)'
    : refreshing && sceneRequested ? 'Rendering scene…' : assetDocument?.assetReview?.family === 'statetree' ? 'Decode native parameters with Unreal' : surfaceKind ? `Render ${surfaceKind}` : 'Render scene with dependencies'}</button>
  const body = <PreviewToolbar.Provider value={toolbar}><div className={graphPreview ? "uar uar-graph-preview" : "uar"} aria-label="Unreal asset review">
    <header className="uar-heading"><div title={`${filePath}\n${assetDocument?.assetClass ?? 'Unreal package'}${assetDocument?.engineVersion ? ` · UE ${assetDocument.engineVersion}` : ''}`}>{fileChoice ?? <strong>{filePath.replace(/\\/g, '/').split('/').pop()}</strong>}<small>{[filePath.replace(/\\/g, '/').split('/').slice(0, -1).join('/'), assetDocument?.assetClass?.split('.').pop(), assetDocument?.engineVersion && `UE ${assetDocument.engineVersion}`].filter(Boolean).join(' · ')}</small></div><div className="uar-actions">{/\.umap$/i.test(filePath) && <button className="lg-toolbar-control" aria-pressed={includeActors} title="Also compare actors saved in their own files. Changed packages only; the full world is not loaded." onClick={() => { if (mapTarget) { setMapTarget(null); setExternalActors(false) } else setExternalActors(value => !value) }}>{includeActors ? 'Map + changed external actors' : 'Review changed external actors'}</button>}<button className="lg-toolbar-control" onClick={() => { setNativeSide(side); setSceneSide(side); setRetry(value => value + 1) }} title="Reload this asset" disabled={!!hasGraphs && refreshing}><RotateCcw size={14}/> {hasGraphs ? refreshing ? 'Refreshing...' : 'Refresh' : 'Retry'}</button><button ref={fullButton} className="lg-toolbar-control" aria-label={graphPreview ? expanded ? 'Exit full screen' : 'Full screen' : expanded ? 'Exit expanded asset review' : 'Expand asset review'} onClick={() => setExpanded(value => !value)}>{expanded ? <Minimize2 size={14}/> : <Maximize2 size={14}/>}</button><button className="lg-toolbar-control" onClick={() => mapTarget ? setMapTarget(null) : props.onFallback()}>{mapTarget ? 'Back to actor package' : 'Binary details'}</button></div></header>
    {result?.owningMaps && !mapTarget && <div className="uar-scope"><span>Verified owning map: {result.owningMaps.right ?? result.owningMaps.left}</span><button className="lg-toolbar-control" onClick={() => setMapTarget(result.owningMaps!)}>Review owning map</button></div>}
    {result?.externalActors && <div className="uar-external" aria-label="Changed external actor packages"><strong>{result.externalActors.packages.length} of {result.externalActors.total} changed actor packages reviewed{result.externalActors.omitted ? ` · ${result.externalActors.omitted} omitted` : ''}</strong>{result.externalActors.packages.map((pair, index) => <details key={index}><summary>{pair.right.path === pair.left.path ? pair.right.path : pair.left.path + ' → ' + pair.right.path}</summary>{(['left', 'right'] as const).map(key => <div key={key}><small>{labels[key]}: {pair[key].status}{pair[key].reason ? ' · ' + pair[key].reason : ''}</small>{pair[key].status !== 'absent' && <button className="lg-toolbar-control" onClick={() => openPackage(repoPath, pair[key].path, pair[key].ref)}>Inspect {labels[key].toLowerCase()} package</button>}</div>)}</details>)}{result.externalActors.diagnostics.map(message => <small key={message}>{message}</small>)}</div>}
    <div className="uar-tab-row"><nav className="uar-tabs" aria-label="Unreal asset view">{(['preview', 'changes', 'contents', 'blame'] as const).map(tab => <button key={tab} className="lg-toolbar-control" aria-pressed={view === tab} onClick={() => { if (tab === 'preview' && !previewsOff && meshFamily && !physicsAsset && meshSource && !(sceneRequested && sceneMode)) requestMesh(); setView(tab); setSelected(tab === 'changes' ? changes.find(item => item.left?.path === object?.path || item.right?.path === object?.path)?.key ?? '' : object?.path ?? '') }} disabled={single && tab === 'changes'} title={tabCounts[tab] ? tab === 'preview' ? `${tabCounts[tab]} logic change${tabCounts[tab] === 1 ? '' : 's'} in graphs` : `${tabCounts[tab]} change${tabCounts[tab] === 1 ? '' : 's'}, not counting layout and comments` : undefined}>{tab[0].toUpperCase() + tab.slice(1)}{!!tabCounts[tab] && <span className="uar-tab-count" aria-hidden="true">{tabCounts[tab]}</span>}</button>)}</nav>
      {!graphPreview && <div className="uar-revisions">{!single && result?.right.status === 'absent' && <span className="uar-removed">Deleted in {labels.right.toLowerCase()}</span>}{!single && result?.left.status === 'absent' && <span className="uar-added">New file</span>}{(['left', 'right'] as const).filter(key => !single || key === 'right').map(key => <span key={key}>{labels[key]} <code>{revisionName(key === 'left' ? leftRef : rightRef)}</code></span>)}</div>}</div>
    {(view === 'blame' || result && view !== 'changes' && !graphPreview) && <div className="uar-options" role="group" aria-label="View options">
      {!single && <div className="uar-segment" role="group" aria-label="Revision">{(['left', 'right'] as const).map(key => <button key={key} className="lg-toolbar-control" aria-pressed={side === key} title={levelShown ? `${labels[key]} · ${revisionName(key === 'left' ? leftRef : rightRef)}${canSwap ? ' · press B in the view to switch' : ''}` : undefined} onClick={() => showSide(key)}>{levelShown && !revisionLabels ? key === 'left' ? 'Before' : 'After' : labels[key]}</button>)}</div>}
      {view === 'contents' && (inventory?.actors.length || meshFamily || sequenceFamily) ? <div className="uar-segment" role="group" aria-label="Contents shown"><button className="lg-toolbar-control" aria-pressed={contentsMode === 'focused'} onClick={() => setContentsMode('focused')}>{inventory ? 'Actors and owned exports' : sequenceFamily ? 'Animation metadata' : 'Mesh metadata'}</button><button className="lg-toolbar-control" aria-pressed={contentsMode === 'all'} onClick={() => setContentsMode('all')}>All objects</button></div> : null}
      {view === 'contents' && <small>{objects.length.toLocaleString()} package objects</small>}
      {view === 'preview' && <>
        {previewChoices.length > 1 && <BlueprintChoice id="uar-preview-mode" label="Preview mode" value={previewChoice} items={previewChoices} onChange={showPreview}/>}
        {meshAsset && nativeRequested && meshSource && !sceneShown && sourceLods.length > 0 && <BlueprintChoice id="uar-source-lod" label="Source LOD" value={String(sourceLod)} items={sourceLods.map(index => ({ value: String(index), name: `LOD ${index}`, detail: '', color: 'var(--lg-text-secondary)' }))} onChange={value => { setSourceLod(Number(value)); setMeshCamera({ ...initialMeshCamera, wireframe: meshCamera.wireframe }) }}/>}
        {meshAsset && sceneShown && <BlueprintChoice id="uar-render-lod" label="Render LOD preference" value={String(sceneLod)} items={Array.from({ length: Math.max(sceneLod + 1, Math.min(8, Math.max(1, ...sceneSides.map(scene => scene?.renderLod?.count ?? 0)))) }, (_, index) => ({ value: String(index), name: 'LOD ' + index, detail: 'Requested; engine settings may limit it', color: 'var(--lg-text-secondary)' }))} onChange={value => setSceneLodSelection({ key: captureKey, lod: Number(value) })}/>}
        <span className="uar-viewer-tools" ref={setToolbar}/>
        {previewChoice === 'material' && (materials.key !== materialKey ? <small role="status">Reading materials…</small> : materials.error && <small role="alert" className="uar-warning">{materials.error}</small>)}
        <span className="uar-options-end">
          {rendersInUnreal && !quietRender && renderButton()}
          {rendersInUnreal && <PreviewMenu label={mapAsset ? 'Export' : 'Render options'}>{close => <>
            {quietRender && renderButton(close)}
            {mapAsset ? <label><input type="checkbox" aria-label="Bake complex materials with GPU" checked={mapBakeMaterials} onChange={event => setMapBakeMaterials(event.target.checked)}/> Bake complex materials (slower)</label> : assetDocument?.assetReview?.family !== 'statetree' && surfaceKind !== 'texture' && <label><input type="checkbox" aria-label="Bake complex materials with GPU" checked={sceneBakeMaterials} onChange={event => setSceneBakeMaterials(event.target.checked)}/> Bake complex materials (GPU)</label>}
            <p className="uar-caption">{mapAsset ? 'Uses the installed Unreal Engine to export this revision. It can take minutes and may leave out unsupported content.' : 'Renders this revision with its dependencies, using a matching installed Unreal Engine.'}</p>
          </>}</PreviewMenu>}
          <button className="lg-toolbar-control lg-icon-control" aria-label="Object details" title="Object details" aria-pressed={showInspector} onClick={() => setShowInspector(value => !value)}>{showInspector ? <PanelRightClose size={14}/> : <PanelRightOpen size={14}/>}</button>
        </span>
      </>}
    </div>}
    <AssetBlame repoPath={repoPath} filePath={side === 'left' ? oldPath ?? filePath : filePath} revision={side === 'left' ? leftRef : rightRef} active={view === 'blame'}/>
    {view !== 'blame' && <>{error && <div className="uar-empty" role="alert">{error}</div>}
    {refreshing && result && <p className="uar-caption" role="status">Updating preview… Showing the previous capture until the requested detail is ready.</p>}
    {!result ? !error && <div className="uar-empty" role="status">Reading saved asset revisions…</div> : <>
      {hasGraphs && <div className="uar-graph" style={{ display: view === 'preview' ? 'flex' : 'none' }}><BlueprintDiff {...props} embedded refreshing={refreshing} files={undefined} comparison={result} review={review} onOpenChanges={() => { setSerializedChanges(false); setView('changes') }} focus={graphFocus?.capture === captureIdentity ? graphFocus : undefined} onRetry={() => setRetry(value => value + 1)}/></div>}
      {review && (semanticChanges || changesOpened === captureIdentity) && <div className="uar-graph" style={{ display: semanticChanges ? 'flex' : 'none' }}><BlueprintChangesView key={captureIdentity} review={review} labels={labels} onRaw={() => setSerializedChanges(true)} onOpenNode={item => { setGraphFocus({ capture: captureIdentity, graphKey: item.graphKey!, itemKey: item.key, nodeId: item.nodeId, nodeIds: item.nodeIds, requestId: crypto.randomUUID() }); setView('preview') }} /></div>}
      {view === 'changes' && readable && serializedChanges && <div className="uar-view-tools"><button className="lg-toolbar-control" onClick={() => setSerializedChanges(false)}>Back to readable changes</button><span>Serialized records include generated data and package-local fingerprints.</span></div>}
      {!(view === 'preview' && hasGraphs) && !semanticChanges && <div className={view === 'preview' ? 'uar-workspace uar-preview-workspace' + (showInspector ? ' uar-with-inspector' : '') : 'uar-workspace'}><section className="uar-content">
        {(view === 'contents' || view === 'changes') && <input className="uar-filter" aria-label="Filter asset objects" placeholder="Filter names, classes or paths…" value={filter} onChange={event => setFilter(event.target.value)}/>}
        {view === 'contents' && contentsMode === 'focused' && inventory && inventory.actors.length > 0 && <MapContents objects={objects} selected={selected} filter={filter} visible={visible} onSelect={selectObject}/>}
        {view === 'contents' && contentsMode === 'focused' && meshFamily && <MeshContents objects={objects} selected={selected} filter={filter} visible={visible} onSelect={selectObject}/>}
        {view === 'contents' && contentsMode === 'focused' && sequenceFamily && <AnimationSequenceContents objects={objects} selected={selected} filter={filter} onSelect={selectObject}/>}
        {view === 'changes' && <><div className="uar-counts">{(['added', 'removed', 'modified', 'unknown'] as const).map(kind => <span className={'uar-' + kind} key={kind}>{markers[kind]} {counts(kind)} {kind}</span>)}</div>{!canCompare ? <div className="uar-empty">Comparison unavailable. {result.left.reason ?? result.right.reason ?? 'One side has no decoded inventory.'} Unknown content is not treated as absent.</div> : changes.length === 0 ? <div className="uar-empty">No differences in decoded objects/properties. Other package data may still differ.</div> : filteredChanges.slice(0, visible).map(item => <button className={'uar-row uar-' + item.kind} key={item.key} aria-pressed={selected === item.key} onClick={() => setSelected(item.key)}><span>{markers[item.kind]}</span><span>{(item.right ?? item.left)!.name}<small>{className((item.right ?? item.left)!)}{(item.right ?? item.left)!.sourcePackage && ' · ' + (item.right ?? item.left)!.sourcePackage}</small></span><small>{item.kind}{item.opaqueChanged ? ' · native data' : ''}</small></button>)}</>}
        {view === 'contents' && (contentsMode === 'all' || !inventory?.actors.length && !meshFamily && !sequenceFamily) && (selectedSide?.status !== 'ready' ? <div className="uar-empty">{selectedSide?.status === 'absent' ? 'File absent in this revision.' : selectedSide?.reason}</div> : rows.slice(0, visible).map(item => <button className="uar-row" key={item.path} aria-pressed={selected === item.path} onClick={() => selectObject(item)}><span>{item.name}<small>{className(item)} · {item.sourcePackage ?? item.outer}</small></span><small>{Object.keys(item.properties).length} fields{!item.decoded ? ' · incomplete' : ''}</small></button>))}
        {view === 'preview' && previewsOff && <p className="uar-caption" role="status">3D and engine previews are turned off in Settings › Performance. Saved-data views stay available.</p>}
        {view === 'preview' && sceneRequested && sceneMode && refreshing && <div className="uar-scene-loading" role="status"><Loader2 className="uar-preview-spinner" size={18} aria-hidden="true"/><span>{mapAsset ? 'Exporting 3D geometry with Unreal Engine…' : 'Rendering scene with Unreal Engine…'}<small>{mapAsset ? 'Capturing render assets for an optional geometry export. Saved positions and Changes remain available.' : 'Capturing revision dependencies and exporting geometry. You can switch back to the saved data while this runs.'}</small></span></div>}

        {sceneRequested && (!!sceneSides[side === 'left' ? 0 : 1] || !refreshing) && <div className="uar-fill" style={{display: view === 'preview' && sceneMode ? 'flex' : 'none'}}><React.Suspense fallback={<p role="status">Loading engine scene viewer…</p>}>{assetDocument?.assetReview?.family === 'statetree' ? <NativeStateTreeBags scenes={sceneSides} side={side}/> : <ScenePreview surfaceKind={surfaceKind} scenes={sceneSides} paths={[result?.left.path ?? filePath,result?.right.path ?? filePath]} side={side} labels={labels} visible={view === 'preview' && sceneMode} onInspectActor={path => { const target = nativeSceneObject(path,objects,selectedSide?.path ?? filePath); if (target) selectObject(target) }}/>}</React.Suspense></div>}
        {view === 'preview' && levelMode && <React.Suspense fallback={<p role="status">Loading 3D view…</p>}><LevelPreview repoPath={repoPath} request={{ filePath, oldPath, leftRef, rightRef, externalActors: !!result?.externalActors }} version={levelVersion} memory={levelMemory} side={side} onSwap={canSwap ? () => showSide(side === 'left' ? 'right' : 'left') : undefined} onUnavailable={levelAsked === captureKey ? undefined : reason => setLevelProblem({ key: captureKey, reason })} marks={levelMarks} show={mapShow} onShow={setMapShow} selected={levelActor(object?.path)} onSelect={actor => { const target = objects.find(item => levelActor(item.path) === actor && item.path.endsWith('.' + actor)); if (target) setSelected(target.path); else { setSelected(''); setShowInspector(false) } }}/></React.Suspense>}
        {view === 'preview' && motionMode && <React.Suspense fallback={<p role="status">Loading 3D view…</p>}><AnimationPreview repoPath={repoPath} request={{ filePath, oldPath, leftRef, rightRef }} version={levelVersion} memory={animationMemory} side={side} onSwap={canSwap ? () => showSide(side === 'left' ? 'right' : 'left') : undefined} onUnavailable={reason => setMotionProblem({ key: captureKey, reason })}/></React.Suspense>}
        {view === 'preview' && sequenceAsset && !sceneShown && motionProblem.key === captureKey && <p className="uar-caption" role="status">Playback is not available for this animation: {motionProblem.reason}</p>}
        {view === 'preview' && mapAsset && !levelMode && !sceneShown && levelProblem.key === captureKey && <p className="uar-caption" role="status">3D overview is not available for this map: {levelProblem.reason}</p>}
        {view === 'preview' && !levelMode && !motionMode && !(sceneRequested && sceneMode) && (selectedSide?.status !== 'ready' ? <div className="uar-empty">{selectedSide?.status === 'absent' ? 'File absent in this revision.' : selectedSide?.reason}</div> : assetDocument?.assetReview?.family === 'statetree' ? <StateTreePreview objects={objects} changes={changes} side={side} onSelect={selectObject}/> : assetDocument?.assetReview?.family === 'map' ? <MapPreview attachment={attachmentModels ? { ...attachmentModels[side === 'left' ? 0 : 1], allPoints: attachmentBounds! } : undefined} onAttachment={value => { if (value === mapAttachments) return; setMapAttachments(value); setMapCamera({ zoom: 1, x: 0, y: 0 }) }} query={mapQuery} onQuery={setMapQuery} show={mapShow} onShow={setMapShow} removed={removedMapObjects} canCompare={!single && canCompare} scope={effectiveMapScope} roots={inventory?.roots} actorCount={inventory?.actors.length ?? 0} onScope={hasMapActors ? value => { if (value === effectiveMapScope) return; setMapScope(value); setMapCamera({ zoom: 1, x: 0, y: 0 }) } : undefined} plane={mapPlane} onPlane={value => { if (value === mapPlane) return; setMapPlane(value); setMapCamera({ zoom: 1, x: 0, y: 0 }) }} names={mapNames} objects={objects} allObjects={allMapObjects} changes={changes} side={side} selected={selected} camera={mapCamera} onCamera={setMapCamera} onSelect={selectObject}/> : surfaceKind ? <SurfacePreview kind={surfaceKind} objects={objects} thumbnail={assetDocument?.thumbnail}/> : blendSpace ? <BlendSpacePreview objects={objects} allObjects={reviewSides} selected={blendSample} onSelected={setBlendSample} onSelect={selectObject}/> : sequenceFamily ? <AnimationSequencePreview objects={objects} allObjects={reviewSides} selected={sequenceEntry} onSelected={setSequenceEntry} onSelect={selectObject}/> : physicsAsset ? <PhysicsAssetPreview labels={labels} single={single} objects={objects} allObjects={reviewSides} camera={meshCamera} onCamera={setMeshCamera} selected={physicsBody || selected} onSelect={selectObject}/> : meshFamily ? <MeshPreview loading={refreshing && nativeRequested && meshSource && !nativeSides[side === 'left' ? 0 : 1]} showWireframeControl={false} surface={meshSource ? surface : undefined} nativeSides={meshSource ? nativeSides : undefined} lod={sourceLod} labels={labels} single={single} objects={objects} allObjects={reviewSides} camera={meshCamera} onCamera={setMeshCamera} selected={selected} onSelect={selectObject}/> : <div className="uar-empty">No visual decoder is available for this asset class. Saved objects and properties are available in Contents.{' '}{!single && <button className="lg-toolbar-control" onClick={() => setView('changes')}>Show changes</button>}</div>)}
        {(view === 'contents' ? rows.length : view === 'changes' ? filteredChanges.length : 0) > visible && <button className="lg-toolbar-control" onClick={() => setVisible(value => value + 250)}>Show 250 more objects</button>}
      </section>{(view !== 'preview' || showInspector) && <ObjectInspector object={object} objects={inspectorObjects} linkSides={linkSides} onOpen={(path, ref) => openPackage(repoPath, path, ref)} onSelect={(item, targetSide) => { setView('contents'); setContentsMode('all'); setSide(targetSide ?? inspectorSide); selectObject(item) }} change={view === 'changes' ? change : changes.find(item => item[inspectorSide]?.path === object?.path)}/>}</div>}
      <footer className="uar-coverage"><details><summary>Preview coverage and limitations</summary>{result.externalActors && <span>Actor additions/removals refer to the selected map scope. Data layers and asset references are saved fields only; inherited values and world transforms remain unresolved.</span>}{[...new Set([...(result.left.document?.assetReview?.coverage ?? []), ...(result.right.document?.assetReview?.coverage ?? [])])].map(message => <span key={message}>{message}</span>)}{result.left.status === 'unavailable' && <span>{labels.left}: {result.left.reason}</span>}{result.right.status === 'unavailable' && <span>{labels.right}: {result.right.reason}</span>}</details></footer>
    </>}</>}
  </div></PreviewToolbar.Provider>
  return expanded ? createPortal(<ExpandedAssetReview onClose={() => setExpanded(false)}>{body}</ExpandedAssetReview>, document.body) : body
}

function ExpandedAssetReview({ children, onClose }: { children: React.ReactNode; onClose(): void }) {
  const overlay = useDialogOverlayDismiss(onClose, true, 'Unreal asset review')
  return <div {...overlay} className="bp-expanded uar-expanded">{children}</div>
}
