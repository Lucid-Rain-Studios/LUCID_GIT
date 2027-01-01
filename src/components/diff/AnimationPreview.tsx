import { useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { Bone as BoneIcon, Focus, Loader2, LocateFixed, Pause, PersonStanding, Play, Repeat, Shirt, StepBack, StepForward } from 'lucide-react'
import type { AnimationMeshes, AnimationRequest, AnimationReview } from '../../../electron/blueprintTypes'
import { ipc } from '@/ipc'
import { POSE, advance, poseAt, reviewClips, type PlaybackClip, type PlaybackRig } from '@/lib/animationPlayback'
import { chooseMesh, meshChoices } from '@/lib/animationMeshes'
import { PreviewMenu, PreviewTools } from './PreviewToolbar'

type Side = 'left' | 'right'
/** The last animation read. The owner keeps it, so leaving the view and coming back needs no second read. */
export interface AnimationMemory { key: string; review: AnimationReview | null; time: number }

/** Meshes that can wear a skeleton. The project is searched only while the list is open. */
function MeshPicker({ repoPath, filePath, skeleton, shown, chosen, onChoose }: { repoPath: string; filePath: string; skeleton: string; shown?: string; chosen?: string; onChoose(mesh?: string): void }) {
  const [found, setFound] = useState<AnimationMeshes | null>(null), [error, setError] = useState(''), [query, setQuery] = useState('')
  useEffect(() => {
    let cancelled = false, requestId = ''
    setError('')
    const search = async () => {
      for (let complete = false; !complete && !cancelled;) {
        requestId = crypto.randomUUID()
        const result = await ipc.animationMeshes(repoPath, { filePath, skeletons: [skeleton], requestId })
        if (cancelled) return
        setFound(result); complete = result.complete
      }
    }
    void search().catch(reason => { if (!cancelled) setError(String(reason?.message ?? reason).replace(/^Error invoking remote method '[^']*': (Error: )?/, '')) })
    return () => { cancelled = true; if (requestId) void Promise.resolve().then(() => ipc.blueprintCancel(requestId)).catch(() => {}) }
  }, [repoPath, filePath, skeleton])
  const wanted = query.trim().toLowerCase(), names = [...new Set([...(found?.meshes.map(item => item.package) ?? []), ...(shown ? [shown] : []), ...(chosen ? [chosen] : [])])]
  const rows = names.filter(name => name.toLowerCase().includes(wanted)).map(name => ({ name, title: name.slice(name.lastIndexOf('/') + 1), folder: name.slice(0, name.lastIndexOf('/')) })).sort((a, b) => a.title.localeCompare(b.title) || a.name.localeCompare(b.name))
  return <div className="uar-mesh-picker">
    {names.length > 8 && <input className="uar-filter" type="search" aria-label="Filter meshes" placeholder="Filter by name or folder" value={query} onChange={event => setQuery(event.target.value)}/>}
    <div className="uar-mesh-list" role="group" aria-label="Meshes for this skeleton">
      <button aria-pressed={!chosen} onClick={() => onChoose()}>Automatic<small>Preview mesh saved in the animation or its skeleton</small></button>
      {rows.map(({ name, title, folder }) => <button key={name} aria-pressed={chosen === name} title={name} onClick={() => onChoose(name)}>{title}<small>{folder}{name === shown && !chosen && ' · shown now'}</small></button>)}
    </div>
    <small role="status">{error || (!found ? 'Looking for meshes that use this skeleton…' : !found.complete ? `Searching… ${found.checked.toLocaleString()} of ${found.total.toLocaleString()} files` : wanted ? `${rows.length.toLocaleString()} of ${names.length.toLocaleString()} meshes match` : `${found.meshes.length.toLocaleString()} ${found.meshes.length === 1 ? 'mesh uses' : 'meshes use'} this skeleton`)}</small>
  </div>
}

const speeds = [.25, .5, 1, 2]

/** A rig in the scene: plain body, and lines between the bones that shape it. */
function actor(rig: PlaybackRig, body: THREE.Material, wire: THREE.LineBasicMaterial) {
  const group = new THREE.Group(), locals = new Float32Array(rig.rest.length)
  const bones = rig.bones.map(name => { const bone = new THREE.Bone(); bone.name = name; return bone })
  rig.parents.forEach((parent, index) => (parent < 0 ? group : bones[parent]).add(bones[index]))
  const apply = () => bones.forEach((bone, index) => { const at = index * POSE; bone.position.fromArray(locals, at); bone.quaternion.fromArray(locals, at + 3); bone.scale.fromArray(locals, at + 7) })
  locals.set(rig.rest); apply(); group.updateMatrixWorld(true)
  let mesh: THREE.SkinnedMesh | undefined
  if (rig.geometry) {
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(rig.geometry.positions, 3)); geometry.setAttribute('skinIndex', new THREE.BufferAttribute(rig.geometry.joints, 4)); geometry.setAttribute('skinWeight', new THREE.BufferAttribute(rig.geometry.weights, 4))
    geometry.setIndex(new THREE.BufferAttribute(rig.geometry.indices, 1)); geometry.computeVertexNormals()
    mesh = new THREE.SkinnedMesh(geometry, body); mesh.frustumCulled = false
    group.add(mesh); group.updateMatrixWorld(true); mesh.bind(new THREE.Skeleton(bones))
  }
  const pairs = rig.parents.flatMap((parent, index) => parent >= 0 && rig.shown[index] && rig.shown[parent] ? [[parent, index]] : [])
  const points = new THREE.BufferAttribute(new Float32Array(pairs.length * 6), 3); points.setUsage(THREE.DynamicDrawUsage)
  const lines = new THREE.LineSegments(new THREE.BufferGeometry().setAttribute('position', points), wire); lines.frustumCulled = false; lines.renderOrder = 1; group.add(lines)
  const inverse = new THREE.Matrix4(), spot = new THREE.Vector3(), place = (bone: number) => spot.setFromMatrixPosition(bones[bone].matrixWorld).applyMatrix4(inverse)
  // Followed by the camera: the first bone with skin moves with the body, unlike a root left at the origin.
  const skinned = new Set(rig.geometry ? rig.geometry.joints.filter((_, index) => rig.geometry!.weights[index] > 0) : rig.bones.keys())
  const center = Math.max(0, rig.bones.findIndex((_, bone) => bone > 0 && skinned.has(bone)))
  const step = rig.geometry ? Math.max(1, Math.floor(rig.geometry.positions.length / 3 / 400)) : 0
  return {
    group, lines, mesh,
    pose(clip: PlaybackClip, time: number) {
      poseAt(rig, clip, time, locals); apply(); group.updateMatrixWorld(true); inverse.copy(group.matrixWorld).invert()
      pairs.forEach(([from, to], index) => { place(from).toArray(points.array, index * 6); place(to).toArray(points.array, index * 6 + 3) }); points.needsUpdate = true
    },
    center: (target: THREE.Vector3) => target.setFromMatrixPosition(bones[center].matrixWorld),
    /** Grows a box, in scene space, around the body as posed now. */
    grow(box: THREE.Box3) {
      if (mesh) for (let index = 0; index < rig.geometry!.positions.length / 3; index += step) box.expandByPoint(mesh.localToWorld(mesh.getVertexPosition(index, spot)))
      else bones.forEach((bone, index) => { if (rig.shown[index]) box.expandByPoint(spot.setFromMatrixPosition(bone.matrixWorld)) })
    },
    dispose() { mesh?.geometry.dispose(); mesh?.skeleton.dispose(); lines.geometry.dispose() },
  }
}

/** Plays saved bone keys on a plain body, in both revisions. Nothing is drawn while paused and still. */
export function AnimationPreview({ repoPath, request, version = '', memory, side = 'right', onSwap, onUnavailable }: {
  repoPath: string; request: Omit<AnimationRequest, 'requestId'>
  /** Changes whenever either revision has new content. */
  version?: string
  memory?: React.MutableRefObject<AnimationMemory>
  side?: Side; onSwap?(): void
  /** Without it, problems are shown here. */
  onUnavailable?(reason: string): void
}) {
  const canvas = useRef<HTMLCanvasElement>(null), slider = useRef<HTMLInputElement>(null), clock = useRef<HTMLSpanElement>(null)
  const own = useRef<AnimationMemory>({ key: '', review: null, time: 0 }), kept = memory ?? own
  const { filePath, oldPath, leftRef, rightRef } = request, clipKey = JSON.stringify([repoPath, filePath, oldPath, leftRef, rightRef, version])
  const [meshes, setMeshes] = useState(() => meshChoices(repoPath)), [picking, setPicking] = useState(false), key = clipKey + JSON.stringify(meshes)
  const drawnClip = useRef(''), eye = useRef<{ clip: string; position: THREE.Vector3; target: THREE.Vector3 } | null>(null)
  const [review, setReview] = useState<AnimationReview | null>(null), [error, setError] = useState(''), [attempt, setAttempt] = useState(0)
  const [playing, setPlaying] = useState(() => !window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  const [speed, setSpeed] = useState(1), [loop, setLoop] = useState(true), [showMesh, setShowMesh] = useState(true), [showBones, setShowBones] = useState(true), [follow, setFollow] = useState(true)
  useEffect(() => {
    let cancelled = false
    setError('')
    if (!attempt && kept.current.key === key && kept.current.review) { drawnClip.current = clipKey; setReview(kept.current.review); return }
    // Another mesh for the same animation: the old one keeps playing until the new one is here.
    const same = drawnClip.current === clipKey
    if (!same) setReview(null)
    const requestId = crypto.randomUUID()
    Promise.resolve().then(() => ipc.animationReview(repoPath, { filePath, oldPath, leftRef, rightRef, meshes, requestId })).then(data => {
      if (!cancelled) { kept.current = { key, review: data, time: same ? kept.current.time : 0 }; drawnClip.current = clipKey; setReview(data) }
    }, reason => { if (!cancelled) setError(String(reason?.message ?? reason).replace(/^Error invoking remote method '[^']*': (Error: )?/, '')) })
    return () => { cancelled = true; void Promise.resolve().then(() => ipc.blueprintCancel(requestId)).catch(() => {}) }
  }, [key, attempt])
  const saved = useMemo(() => review && reviewClips(review), [review])
  const clip = saved?.[side], rig = clip && saved?.rigs[clip.rig], other = saved?.[side === 'left' ? 'right' : 'left']
  const missing = review?.[side], reason = missing && 'reason' in missing ? missing.reason : ''
  // Only when neither revision can be played is there nothing to see here.
  const problem = error || (saved && !saved.left && !saved.right ? reason || 'This animation could not be decoded.' : '')
  useEffect(() => { if (problem) onUnavailable?.(problem) }, [problem])

  const current = useRef({ clip, playing, speed, loop, follow, showMesh, showBones, onSwap }); Object.assign(current.current, { clip, playing, speed, loop, follow, showMesh, showBones, onSwap })
  const view = useRef<{ refresh(): void; seek(time: number): void; fit(): void } | null>(null)
  const seek = (time: number) => view.current?.seek(time)
  const toggle = () => { if (!playing && clip && kept.current.time >= clip.seconds) seek(0); setPlaying(!playing) }
  const stepTo = (frames: number) => { if (!clip) return; setPlaying(false); seek((Math.round(kept.current.time * clip.frameRate) + frames) / clip.frameRate) }

  useEffect(() => {
    const element = canvas.current
    if (!element || !saved || !saved.left && !saved.right) return
    let renderer: THREE.WebGLRenderer
    try { renderer = new THREE.WebGLRenderer({ canvas: element, antialias: true, alpha: true }) } catch { setError('3D view unavailable. Enable WebGL and reopen the preview.'); return }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(40, 1, 1, 1e6)
    camera.up.set(0, 0, 1)
    const controls = new OrbitControls(camera, element); controls.screenSpacePanning = true
    scene.add(new THREE.HemisphereLight(0xffffff, 0x445066, 2.2)); const sun = new THREE.DirectionalLight(0xffffff, 1.6); // From above and behind the first view, so the body never starts in its own shade.
    sun.position.set(1, -2, 2.5); scene.add(sun)
    // Unreal is left-handed: mirror Y once for everything.
    const world = new THREE.Group(); world.scale.y = -1; scene.add(world)
    const style = getComputedStyle(element), color = (name: string, fallback: string) => new THREE.Color(style.getPropertyValue(name).trim() || fallback)
    const body = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide, color: color('--lg-text-secondary', '#8a94a8') })
    const wire = new THREE.LineBasicMaterial({ color: color('--lg-accent', '#4d9dff'), depthTest: false, transparent: true })
    const actors = saved.rigs.map(item => { const built = actor(item, body, wire); world.add(built.group); return built })
    let floor: THREE.GridHelper | undefined, frame = 0, last = 0, lost = false, framed = false
    const center = new THREE.Vector3(), before = new THREE.Vector3()
    const pose = () => {
      const { clip, showMesh, showBones } = current.current
      actors.forEach((item, index) => { item.group.visible = index === clip?.rig; item.lines.visible = showBones; if (item.mesh) item.mesh.visible = showMesh })
      if (!clip) return
      kept.current.time = Math.max(0, Math.min(clip.seconds, kept.current.time))
      actors[clip.rig].pose(clip, kept.current.time); actors[clip.rig].center(center)
      const at = Math.round(kept.current.time * clip.frameRate)
      if (slider.current) { slider.current.value = String(kept.current.time); slider.current.setAttribute('aria-valuetext', `Frame ${at} of ${clip.frames - 1}`) }
      if (clock.current) clock.current.textContent = `${kept.current.time.toFixed(2)} / ${clip.seconds.toFixed(2)} s · frame ${at} / ${clip.frames - 1}`
      element.dataset.frame = String(at)
    }
    const render = () => { if (!lost) renderer.render(scene, camera) }
    const tick = (now: number) => {
      frame = 0
      const { clip, playing, speed, loop, follow } = current.current
      if (playing && clip) {
        const next = advance(kept.current.time, last ? Math.min(.25, (now - last) / 1000) * speed * clip.rateScale : 0, clip.seconds, loop)
        kept.current.time = next.time; before.copy(center); pose()
        // The body stays in view while the floor shows how far it travels.
        if (follow) { before.subVectors(center, before).setZ(0); camera.position.add(before); controls.target.add(before) }
        if (next.ended) { last = 0; setPlaying(false) } else { last = now; frame = requestAnimationFrame(tick) }
      } else last = 0
      render()
    }
    const draw = () => { if (!frame) frame = requestAnimationFrame(tick) }
    // The side shown first may have nothing to play, so the view is framed by the first one that does.
    const move = () => { if (!framed && current.current.clip) { fit(); return } before.copy(center); pose(); if (current.current.follow) { before.subVectors(center, before).setZ(0); camera.position.add(before); controls.target.add(before); controls.update() } draw() }
    const fit = () => {
      const { clip, follow } = current.current
      if (!clip) return
      const box = new THREE.Box3(), time = kept.current.time, item = actors[clip.rig]
      if (follow) { pose(); item.grow(box) } else for (let part = 0; part <= 8; part++) { item.pose(clip, clip.seconds * part / 8); item.grow(box) }
      kept.current.time = time; pose()
      if (box.isEmpty()) return
      framed = true
      const middle = box.getCenter(new THREE.Vector3()), radius = Math.max(1, box.getSize(new THREE.Vector3()).length() / 2)
      const distance = radius * 1.05 / Math.sin(Math.atan(Math.tan(camera.fov * Math.PI / 360) * Math.min(1, camera.aspect)))
      // Characters in Unreal usually face along Y.
      camera.position.copy(middle).add(new THREE.Vector3(.55, -.8, .25).normalize().multiplyScalar(distance)); camera.near = distance / 100; camera.far = distance * 100; camera.updateProjectionMatrix()
      controls.target.copy(middle); controls.update()
      if (!floor) {
        const cell = 10 ** Math.ceil(Math.log10(radius / 4)); floor = new THREE.GridHelper(cell * 100, 100); floor.rotation.x = Math.PI / 2
        const lines = floor.material as THREE.Material; lines.vertexColors = false; lines.transparent = true; lines.opacity = .22; (lines as THREE.LineBasicMaterial).color = color('--lg-text-secondary', '#8a94a8'); scene.add(floor)
      }
      draw()
    }
    const resize = () => { const box = element.parentElement!.getBoundingClientRect(); if (!box.width || !box.height) return; renderer.setSize(box.width, box.height, false); camera.aspect = box.width / box.height; camera.updateProjectionMatrix(); draw() }
    const observer = new ResizeObserver(resize); observer.observe(element.parentElement!); resize()
    const contextLost = (event: Event) => { event.preventDefault(); lost = true; setError('3D view interrupted. Reopen the preview to retry.') }
    element.addEventListener('webglcontextlost', contextLost); controls.addEventListener('change', draw)
    view.current = { refresh: move, seek: time => { kept.current.time = time; move() }, fit }
    pose(); fit()
    if (framed && eye.current?.clip === clipKey) { camera.position.copy(eye.current.position); controls.target.copy(eye.current.target); controls.update() }
    element.dataset.ready = 'true'
    return () => {
      if (framed) eye.current = { clip: clipKey, position: camera.position.clone(), target: controls.target.clone() }
      view.current = null; cancelAnimationFrame(frame); observer.disconnect(); controls.dispose(); element.removeEventListener('webglcontextlost', contextLost); delete element.dataset.ready
      for (const item of actors) item.dispose()
      floor?.dispose(); body.dispose(); wire.dispose(); renderer.dispose()
    }
  }, [saved])
  useEffect(() => { view.current?.refresh() }, [side, playing, showMesh, showBones, speed, loop])
  const keys = (event: React.KeyboardEvent) => {
    if (event.ctrlKey || event.altKey || event.metaKey) return
    const action = { ' ': toggle, ',': () => stepTo(-1), '.': () => stepTo(1), f: () => view.current?.fit(), b: () => onSwap?.() }[event.key.toLowerCase()]
    if (action) { event.preventDefault(); action() }
  }
  const lengths = clip && other && Math.abs(clip.seconds - other.seconds) > .001 ? { before: (side === 'left' ? clip : other).seconds, after: (side === 'left' ? other : clip).seconds } : undefined
  const ready = !!saved && !problem
  return <section className="uar-level uar-animation" aria-label="Animation preview">
    {ready && <PreviewTools>
      <button className="lg-toolbar-control" aria-pressed={showMesh} disabled={!rig?.geometry} title={rig?.geometry ? 'Show the body' : rig?.reason ?? 'No body to show'} onClick={() => setShowMesh(value => !value)}><PersonStanding size={14} aria-hidden="true"/> Mesh</button>
      {rig?.skeleton && <PreviewMenu label={rig.mesh ?? 'Choose mesh'} title="Choose the mesh to show this animation on" icon={<Shirt size={14} aria-hidden="true"/>} onOpen={setPicking}>{close => picking && <MeshPicker repoPath={repoPath} filePath={filePath} skeleton={rig.skeleton!} shown={rig.meshPackage} chosen={meshes[rig.skeleton!]} onChoose={mesh => { close(); setPicking(false); setMeshes(chooseMesh(repoPath, rig.skeleton!, mesh)) }}/>}</PreviewMenu>}
      <button className="lg-toolbar-control" aria-pressed={showBones} title="Show lines between the bones" onClick={() => setShowBones(value => !value)}><BoneIcon size={14} aria-hidden="true"/> Skeleton</button>
      <button className="lg-toolbar-control" aria-pressed={follow} title="Keep a moving body in view" onClick={() => setFollow(value => !value)}><LocateFixed size={14} aria-hidden="true"/> Follow</button>
      <button className="lg-toolbar-control lg-icon-control" aria-label="Fit animation" title={follow ? 'Fit the current pose (F)' : 'Fit the whole movement (F)'} onClick={() => view.current?.fit()}><Focus size={14}/></button>
    </PreviewTools>}
    <div className="uar-level-field">
      <canvas ref={canvas} tabIndex={0} onKeyDown={keys} aria-label={`Animation in 3D. Space plays or pauses, comma and period step one frame, drag orbits, right-drag pans, scroll zooms, F fits${onSwap ? ', B switches between before and after' : ''}.`} style={{ display: ready ? 'block' : 'none' }}/>
      {ready && !clip && <div className="uar-level-none" role="status">{reason ? `This revision cannot be played: ${reason}` : 'This animation is not in this revision.'}</div>}
      {ready && clip && rig?.reason && <div className="uar-level-note"><span role="status">{!rig.geometry && 'Skeleton only. '}{rig.reason}</span></div>}
      {!saved && !error && <div className="uar-empty" role="status"><Loader2 className="uar-preview-spinner" size={18} aria-hidden="true"/> Reading bone keys…</div>}
      {problem && <div className="uar-empty" role="alert">{problem} <button className="lg-toolbar-control" onClick={() => setAttempt(value => value + 1)}>Retry</button></div>}
    </div>
    {ready && <div className="uar-playback" role="group" aria-label="Playback">
      <button className="lg-toolbar-control lg-icon-control" aria-label="Previous frame" title="Previous frame (,)" disabled={!clip} onClick={() => stepTo(-1)}><StepBack size={14}/></button>
      <button className="lg-toolbar-control lg-icon-control" aria-label={playing ? 'Pause' : 'Play'} title={playing ? 'Pause (Space)' : 'Play (Space)'} disabled={!clip || clip.seconds <= 0} onClick={toggle}>{playing ? <Pause size={14}/> : <Play size={14}/>}</button>
      <button className="lg-toolbar-control lg-icon-control" aria-label="Next frame" title="Next frame (.)" disabled={!clip} onClick={() => stepTo(1)}><StepForward size={14}/></button>
      <input ref={slider} type="range" aria-label="Animation time" min={0} max={clip?.seconds || 1} step={clip ? 1 / clip.frameRate : 1} defaultValue={0} disabled={!clip || clip.seconds <= 0} onChange={event => { setPlaying(false); seek(Number(event.target.value)) }}/>
      <span ref={clock} className="uar-playback-clock"/>
      <button className="lg-toolbar-control lg-icon-control" aria-label="Loop" title="Loop" aria-pressed={loop} onClick={() => setLoop(value => !value)}><Repeat size={14}/></button>
      <div className="uar-segment" role="group" aria-label="Speed">{speeds.map(value => <button key={value} className="lg-toolbar-control" aria-pressed={speed === value} onClick={() => setSpeed(value)}>{value}×</button>)}</div>
    </div>}
    {ready && clip && rig && <p className="uar-caption">{rig.mesh && rig.geometry ? `Shown on ${rig.mesh}${rig.geometry.triangles < rig.geometry.saved ? ', simplified' : ''}. ` : ''}{lengths && `Before runs ${lengths.before.toFixed(2)} s, After ${lengths.after.toFixed(2)} s. `}{clip.rateScale !== 1 && `Plays at its saved rate of ${clip.rateScale}×. `}{clip.additive && 'Additive animation: the full source pose is shown. '}{clip.unknownBones > 0 && `${clip.unknownBones} animated ${clip.unknownBones === 1 ? 'bone is' : 'bones are'} not in this skeleton. `}Skeleton and mesh are read from the project folder as they are now. Morphs, cloth, inverse kinematics and notifies are not played.</p>}
  </section>
}
