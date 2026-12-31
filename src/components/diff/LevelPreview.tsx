import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { Focus, List, Loader2, LocateFixed, Palette } from 'lucide-react'
import type { LevelOverview, LevelRequest, MeshMaterials } from '../../../electron/blueprintTypes'
import { ipc } from '@/ipc'
import { flyControls } from '@/lib/flyControls'
import { imageBlob } from '@/lib/meshSurface'
import { changeFilters, passesFilter, type ChangeFilter } from '@/lib/mapReview'
import { VirtualRows } from '@/components/ui/VirtualRows'
import { ChangeFilterChoice, PreviewTools } from './PreviewToolbar'

/** What the review found for an actor. `replaced`: one actor was deleted and another took its name. */
export type LevelMark = 'added' | 'removed' | 'modified' | 'replaced' | 'unknown'
type Kind = 'added' | 'removed' | 'modified'
const colors: Record<Kind | 'plain' | 'selected', [string, string]> = { plain: ['--lg-text-secondary', '#8a94a8'], added: ['--lg-success', '#2dbd6e'], removed: ['--lg-error', '#e84040'], modified: ['--lg-warning', '#f5a623'], selected: ['--lg-accent', '#4a9eff'] }

const names = new Intl.Collator(undefined, { numeric: true })
const decode = (text: string) => Uint8Array.from(atob(text), letter => letter.charCodeAt(0)).buffer

/** One revision of the comparison. In `sides`, bit 1 marks the left one and bit 2 the right one. */
type Side = 'left' | 'right'
const bit = (side: Side) => side === 'left' ? 1 : 2
/** What a placement shows, from what really differs in the level. `actorSides` covers every placement of its actor. */
function kindOf(sides: number, actorSides: number, mark?: LevelMark, repainted = false): Kind | undefined {
  if (sides === 3) return repainted ? 'modified' : undefined
  if (sides === 1) return mark === 'removed' || mark === 'replaced' || actorSides === 1 ? 'removed' : 'modified'
  return mark === 'added' || mark === 'replaced' || actorSides === 2 ? 'added' : 'modified'
}
/** Before is the level as it was. After is the level as it is, with what was removed left as a ghost. */
const shows = (sides: number, side: Side, show: ChangeFilter, kind?: Kind) => passesFilter(show, kind) && ((sides & bit(side)) > 0 || side === 'right' && kind === 'removed')

interface Shape { name: string; exact: boolean; positions: Float32Array; indices: Uint32Array; matrices: Float32Array; actors: Int32Array; sides: Uint8Array; dress?: Dress }
/** Surface of a shape: `looks` holds material indices by slot, `now` and `was` the look of each placement in the newer and older revision. */
interface Dress { uvs: Float32Array; slots: Int32Array; looks: number[][]; now: Int32Array; was: Int32Array }
function unpack(level: LevelOverview) {
  const shapes: Shape[] = level.meshes.map(mesh => {
    const actors = new Int32Array(decode(mesh.actors))
    return { name: mesh.name, exact: mesh.exact, positions: new Float32Array(decode(mesh.positions)), indices: new Uint32Array(decode(mesh.indices)), matrices: new Float32Array(decode(mesh.matrices)), actors, sides: mesh.sides ? new Uint8Array(decode(mesh.sides)) : new Uint8Array(actors.length).fill(3), dress: mesh.uvs && mesh.slots && mesh.looks && mesh.look ? { uvs: new Float32Array(decode(mesh.uvs)), slots: new Int32Array(decode(mesh.slots)), looks: mesh.looks, now: new Int32Array(decode(mesh.look)), was: new Int32Array(decode(mesh.lookBefore ?? mesh.look)) } : undefined }
  })
  const sides = new Uint8Array(level.actors.length), placements = { left: 0, right: 0 }
  for (const shape of shapes) shape.sides.forEach((value, index) => { sides[shape.actors[index]] |= value; if (value & 1) placements.left++; if (value & 2) placements.right++ })
  return { actors: level.actors.map((actor, index) => ({ ...actor, sides: sides[index] })), shapes, placements }
}

/** Separate corners, sorted by material slot, so each material is one draw. */
function dressed(shape: Shape, dress: Dress) {
  const count = shape.indices.length / 3, order = Array.from({ length: count }, (_, face) => face).sort((a, b) => dress.slots[a] - dress.slots[b] || a - b)
  const positions = new Float32Array(count * 9), uvs = new Float32Array(count * 6), geometry = new THREE.BufferGeometry()
  let start = 0
  order.forEach((face, at) => {
    for (let corner = 0; corner < 3; corner++) { const vertex = shape.indices[face * 3 + corner] * 3; positions.set(shape.positions.subarray(vertex, vertex + 3), at * 9 + corner * 3) }
    uvs.set(dress.uvs.subarray(face * 6, face * 6 + 6), at * 6)
    if (at + 1 === count || dress.slots[order[at + 1]] !== dress.slots[face]) { geometry.addGroup(start * 3, (at + 1 - start) * 3, dress.slots[face]); start = at + 1 }
  })
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3)); geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
  return geometry
}
/** Mixes the change color into a texture instead of multiplying it, so both stay readable. Black means no change color. */
const tinted = (shader: { fragmentShader: string }) => { shader.fragmentShader = shader.fragmentShader.replace('#include <color_fragment>', 'diffuseColor.rgb = mix(diffuseColor.rgb, vColor.rgb, .45 * step(.001, max(vColor.r, max(vColor.g, vColor.b))));') }
/** Small pictures: a level shows many materials at once, mostly from far away. */
const TEXTURE_SIZE = 256, TEXTURE_BATCH = 32
type Surfaces = { materials: Map<string, MeshMaterials['materials'][number]>; textures: MeshMaterials['textures'] }

/** One mesh of one actor, or with no mesh, everything the actor has. */
interface Chosen { actor: string; mesh?: string }
const holds = (pick: Chosen | null, actor: string, mesh: string) => !!pick && pick.actor === actor && (pick.mesh === undefined || pick.mesh === mesh)

/** The last level read and its camera. The owner keeps it, so leaving the view and coming back needs no second read. */
export interface LevelMemory { key: string; level: LevelOverview | null; file: string; position?: THREE.Vector3; target?: THREE.Vector3; materials?: boolean; surfaces?: Surfaces }

/** Rough shapes at saved positions, in both revisions. Instanced and redrawn only when something moves. */
export function LevelPreview({ repoPath, request, memory, version = '', side = 'right', onSwap, onUnavailable, marks, show = 'all', onShow, selected, onSelect, visible = true }: {
  request: Omit<LevelRequest, 'requestId'>
  memory?: React.MutableRefObject<LevelMemory>
  /** Changes whenever either revision has new content. */
  version?: string
  side?: Side; onSwap?(): void
  /** Without it, problems are shown here. */
  onUnavailable?(reason: string): void
  show?: ChangeFilter; onShow?(value: ChangeFilter): void
  repoPath: string; marks: Map<string, LevelMark>; selected?: string; onSelect(actor: string): void; visible?: boolean
}) {
  const canvas = useRef<HTMLCanvasElement>(null), view = useRef<{ paint(): void; fit(pick?: Chosen | null): void; filter(): void; wear(): void } | null>(null)
  // Kept here because actors saved in their own files are unknown to the rest of the review.
  const [pick, setPick] = useState<Chosen | null>(selected ? { actor: selected } : null), [query, setQuery] = useState(''), [listed, setListed] = useState(true)
  useEffect(() => { if (selected) setPick(now => now?.actor === selected ? now : { actor: selected }) }, [selected])
  const choose = (next: Chosen | null) => { setPick(next); onSelect(next?.actor ?? '') }
  // A filter must not hide the mesh that was just clicked.
  const found = (next: Chosen | null) => { choose(next); if (next && !rows.some(entry => holds(next, entry.actor, entry.path))) setQuery('') }
  const current = useRef({ kinds: new Map<Shape, Array<Kind | undefined>>(), pick, found, show, side, onSwap }); Object.assign(current.current, { pick, found, show, side, onSwap })
  const own = useRef<LevelMemory>({ key: '', level: null, file: '' }), kept = memory ?? own
  const { filePath, oldPath, leftRef, rightRef, externalActors } = request, file = JSON.stringify([repoPath, filePath, oldPath, leftRef, rightRef])
  const [level, setLevel] = useState<LevelOverview | null>(null), [error, setError] = useState(''), [loading, setLoading] = useState(true), [attempt, setAttempt] = useState(0)
  const [speed, setSpeed] = useState(1)
  const [wanted, setWanted] = useState(!!kept.current.materials), [read, setRead] = useState(0), [notice, setNotice] = useState('')
  const want = (value: boolean) => { kept.current.materials = value; setNotice(''); setWanted(value) }
  useEffect(() => { setLevel(null); setQuery('') }, [file])
  useEffect(() => {
    let cancelled = false
    const key = JSON.stringify([file, externalActors, version])
    setError('')
    // A level read with materials also serves the plain view.
    if (!attempt && kept.current.level && kept.current.key === key && (!wanted || kept.current.level.materials)) { setLevel(kept.current.level); setLoading(false); return }
    const upgrade = !attempt && kept.current.key === key && !!kept.current.level
    if (!upgrade) kept.current.surfaces = undefined
    setLoading(true)
    const requestId = crypto.randomUUID()
    Promise.resolve().then(() => ipc.levelOverview(repoPath, { filePath, oldPath, leftRef, rightRef, externalActors, ...(wanted ? { surfaces: true } : {}), requestId })).then(data => { if (cancelled) return; kept.current = { ...kept.current, key, level: data }; setLevel(data) }, reason => {
      if (cancelled) return
      const text = String(reason?.message ?? reason).replace(/^Error invoking remote method '[^']*': (Error: )?/, '')
      // The plain view is still good when only the materials fail.
      if (upgrade) { want(false); setNotice('Materials could not be read: ' + text) } else setError(text)
    }).finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true; void Promise.resolve().then(() => ipc.blueprintCancel(requestId)).catch(() => {}) }
  }, [file, externalActors, version, attempt, wanted])
  const textured = wanted && !!level?.materials
  const drawn = useMemo(() => level && unpack(level), [level])
  useEffect(() => { if (error || drawn && !drawn.shapes.length) onUnavailable?.(error || 'No static meshes are saved in this level.') }, [error, drawn])
  const kinds = useMemo(() => new Map((drawn?.shapes ?? []).map(shape => [shape, Array.from(shape.sides, (sides, index) => { const actor = drawn!.actors[shape.actors[index]]; return kindOf(sides, actor.sides, marks.get(actor.id), textured && !!shape.dress && shape.dress.now[index] !== shape.dress.was[index]) })])), [drawn, marks, textured])
  // Pictures follow in batches, the most used materials first; the level can be explored meanwhile.
  const packages = useMemo(() => {
    const uses = new Map<string, number>()
    if (textured) for (const { dress } of drawn?.shapes ?? []) dress?.now.forEach((look, index) => { for (const at of new Set([...dress.looks[look], ...dress.looks[dress.was[index]]])) if (level!.materials![at]?.startsWith('/')) uses.set(level!.materials![at], (uses.get(level!.materials![at]) ?? 0) + 1) })
    return [...uses].sort((a, b) => b[1] - a[1]).map(([name]) => name)
  }, [drawn, textured])
  useEffect(() => {
    if (!packages.length) return
    let cancelled = false
    const surfaces = kept.current.surfaces ??= { materials: new Map(), textures: {} }, left = packages.filter(name => !surfaces.materials.has(name))
    setRead(packages.length - left.length)
    void (async () => {
      for (let at = 0; at < left.length && !cancelled; at += TEXTURE_BATCH) {
        const batch = left.slice(at, at + TEXTURE_BATCH), found = await Promise.resolve().then(() => ipc.meshMaterials(repoPath, filePath, batch, TEXTURE_SIZE)).catch(() => null)
        if (cancelled) return
        for (const name of batch) surfaces.materials.set(name, found?.materials.find(item => item.package === name) ?? { package: name, reason: 'Could not be read' })
        Object.assign(surfaces.textures, found?.textures); setRead(packages.length - left.length + at + batch.length); view.current?.wear()
      }
    })()
    return () => { cancelled = true }
  }, [packages, repoPath, filePath])
  const gray = textured && read >= packages.length ? packages.filter(name => { const item = kept.current.surfaces?.materials.get(name); return !item?.texture && !item?.color }).length : 0
  current.current.kinds = kinds
  // One row per mesh of an actor, for what this revision and the filter show.
  const list = useCallback((show: ChangeFilter) => (drawn?.shapes ?? []).flatMap(mesh => {
    const counts = new Map<number, { shown: number; kinds: Set<Kind | undefined> }>()
    mesh.actors.forEach((actor, index) => {
      const kind = kinds.get(mesh)![index]
      if (!shows(mesh.sides[index], side, show, kind)) return
      const count = counts.get(actor) ?? { shown: 0, kinds: new Set() }
      count.shown++; count.kinds.add(kind); counts.set(actor, count)
    })
    const name = mesh.name.split('/').pop()!
    return [...counts].map(([index, count]) => ({ key: mesh.name + ' ' + index, name, path: mesh.name, exact: mesh.exact, count: count.shown, kind: side === 'left' || count.kinds.size === 1 && count.kinds.has(undefined) ? undefined : count.kinds.size === 1 ? [...count.kinds][0] : 'modified' as Kind, actor: drawn!.actors[index].id, label: drawn!.actors[index].label }))
  }).sort((a, b) => names.compare(a.name, b.name) || names.compare(a.label, b.label)), [drawn, kinds, side])
  const all = useMemo(() => list('all'), [list]), entries = useMemo(() => show === 'all' ? all : list(show), [list, all, show])
  // Counted over both revisions, so the filter reads the same on either side.
  const actorsBy = useMemo(() => {
    const found = { all: new Set<number>(), changes: new Set<number>(), added: new Set<number>(), modified: new Set<number>(), removed: new Set<number>() }
    for (const [shape, of] of kinds) of.forEach((kind, index) => { const actor = shape.actors[index]; found.all.add(actor); if (kind) { found.changes.add(actor); found[kind].add(actor) } })
    return found
  }, [kinds])
  const counts = useMemo(() => Object.fromEntries(changeFilters.map(({ value }) => [value, actorsBy[value].size])) as Record<ChangeFilter, number>, [actorsBy])
  // Most edits leave no trace here: new materials, settings, data Unreal rewrites on save.
  const unseen = useMemo(() => (drawn?.actors ?? []).filter((actor, index) => marks.has(actor.id) && !actorsBy.changes.has(index)).length, [drawn, marks, actorsBy])
  const words = query.trim().toLowerCase()
  const rows = useMemo(() => words ? entries.filter(entry => (entry.path + ' ' + entry.label).toLowerCase().includes(words)) : entries, [entries, words])
  const rowKey = useCallback((index: number) => rows[index].key, [rows])
  const picked = useMemo(() => entries.find(entry => holds(pick, entry.actor, entry.path)), [entries, pick]), row = picked ? rows.indexOf(picked) : -1
  /** In words, what happened to the selected mesh. */
  const story = useMemo(() => {
    if (!picked?.kind || !drawn) return ''
    if (picked.kind !== 'modified') return picked.kind
    const was: THREE.Vector3[] = [], now: THREE.Vector3[] = []; let kept = 0, mixed = false, repainted = false
    for (const shape of drawn.shapes) if (shape.name === picked.path) shape.actors.forEach((actor, index) => {
      if (drawn.actors[actor].id !== picked.actor) return
      if (kinds.get(shape)![index] !== 'modified') { if (shape.sides[index] === 3) kept++; else mixed = true; return }
      if (shape.sides[index] === 3) { kept++; repainted = true; return }
      (shape.sides[index] === 1 ? was : now).push(new THREE.Vector3().fromArray(shape.matrices, index * 16 + 12))
    })
    if (mixed) return 'replaced by another actor with the same name'
    if (!was.length && !now.length && repainted) return 'new material'
    if (was.length !== now.length) return `${was.length + kept} before, ${now.length + kept} after`
    const far = Math.max(...was.map((place, index) => place.distanceTo(now[index])))
    return far < .1 ? 'turned or resized' : `moved ${far < 100 ? far.toFixed(1) + ' cm' : (far / 100).toFixed(1) + ' m'}`
  }, [picked, drawn, kinds])
  const undrawn = useMemo(() => { const known = new Set(drawn?.actors.map(actor => actor.id)); return drawn ? [...marks].filter(([id, kind]) => (kind === 'added' || kind === 'removed' || kind === 'replaced') && !known.has(id)).length : 0 }, [drawn, marks])

  useEffect(() => {
    const element = canvas.current
    if (!element || !drawn?.shapes.length) return
    let renderer: THREE.WebGLRenderer
    try { renderer = new THREE.WebGLRenderer({ canvas: element, antialias: true, alpha: true }) } catch { setError('3D view unavailable. Enable WebGL and reopen the preview.'); return }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(50, 1, 1, 1e6)
    // Orbit controls read the up direction once, when created.
    camera.up.set(0, 0, 1)
    const controls = new OrbitControls(camera, element); controls.screenSpacePanning = true
    scene.add(new THREE.HemisphereLight(0xffffff, 0x445066, 2.2))
    const sun = new THREE.DirectionalLight(0xffffff, 1.6); sun.position.set(1, -2, 3); scene.add(sun)
    // Unreal is left-handed: mirror Y once for the whole level.
    const world = new THREE.Group(); world.scale.y = -1; scene.add(world)
    const material = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide, flatShading: true })
    // What was removed is see-through, so it never hides what replaced it.
    const ghostly = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide, flatShading: true, transparent: true, opacity: .4, depthWrite: false })
    // One material per package, shared by every mesh that wears it. The last one stands in for unknown ones.
    const wardrobe = textured ? [...level!.materials!, ''].map(() => { const item = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide, flatShading: true, color: '#8a8f99' }); item.onBeforeCompile = tinted; return item }) : []
    const spare = wardrobe[wardrobe.length - 1]
    const parts = drawn.shapes.flatMap(mesh => {
      const plain = new THREE.BufferGeometry(), dress = textured ? mesh.dress : undefined, surface = dress && dressed(mesh, dress)
      plain.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3)); plain.setIndex(new THREE.BufferAttribute(mesh.indices, 1))
      const build = (geometry: THREE.BufferGeometry, skin: THREE.Material | THREE.Material[], size: number, ghost: boolean, look?: number) => {
        const part = new THREE.InstancedMesh(geometry, skin, size); part.matrixAutoUpdate = false; world.add(part)
        // The first `count` slots hold what the filter shows; `slots` says which placement each one is.
        return { part, actors: mesh.actors, mesh, slots: new Int32Array(size), ghost, look, sides: mesh.sides }
      }
      const solid = dress && surface
        ? dress.looks.map((look, index) => build(surface, look.map(at => wardrobe[at] ?? spare), dress.now.reduce((sum, now, at) => sum + Number(now === index || dress.was[at] === index), 0), false, index))
        : [build(plain, spare ?? material, mesh.actors.length, false)]
      return mesh.sides.includes(1) ? [...solid, build(plain, ghostly, mesh.actors.length, true)] : solid
    })
    const pictures: ImageBitmap[] = [], textures = new Map<string, Promise<THREE.Texture>>(); let closed = false
    const wear = () => {
      const surfaces = kept.current.surfaces
      if (!surfaces || !textured) return
      level!.materials!.forEach((name, index) => {
        const item = surfaces.materials.get(name), skin = wardrobe[index], image = item?.texture && surfaces.textures[item.texture]
        if (!item || skin.userData.worn) return
        skin.userData.worn = true
        if (item.color) skin.color.setRGB(item.color[0], item.color[1], item.color[2])
        if (!image) return
        let picture = textures.get(item.texture!)
        if (!picture) textures.set(item.texture!, picture = createImageBitmap(imageBlob(image)).then(bitmap => {
          if (closed) bitmap.close(); else pictures.push(bitmap)
          const texture = new THREE.Texture(bitmap); texture.flipY = false; texture.wrapS = texture.wrapT = THREE.RepeatWrapping; texture.colorSpace = THREE.SRGBColorSpace; texture.anisotropy = 4; texture.needsUpdate = true
          return texture
        }))
        picture.then(texture => { if (closed) { texture.dispose(); return } skin.map = texture; skin.color.set('#ffffff'); skin.needsUpdate = true; element.dataset.textures = String(textures.size); draw() }, () => { /* The material keeps its flat color. */ })
      })
      draw()
    }
    // One stray actor far away must not shrink the level to a dot: frame the central 96%.
    const axes: number[][] = [[], [], []]
    for (const mesh of drawn.shapes) for (let i = 0; i < mesh.actors.length; i++) for (let axis = 0; axis < 3; axis++) axes[axis].push(mesh.matrices[i * 16 + 12 + axis])
    const range = axes.map(values => { values.sort((a, b) => a - b); return [values[Math.floor((values.length - 1) * .02)], values[Math.ceil((values.length - 1) * .98)]] })
    const level3d = new THREE.Box3(new THREE.Vector3(range[0][0], -range[1][1], range[2][0]), new THREE.Vector3(range[0][1], -range[1][0], range[2][1])).expandByScalar(200)

    let frame = 0, lost = false
    const draw = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; if (!lost) renderer.render(scene, camera) }) }
    const frameBox = (box: THREE.Box3) => {
      const sphere = box.getBoundingSphere(new THREE.Sphere()), distance = sphere.radius / Math.sin(camera.fov * Math.PI / 360) / Math.min(1, camera.aspect)
      camera.near = Math.max(1, distance / 1000); camera.far = distance * 20 + level3d.getSize(new THREE.Vector3()).length() * 4
      camera.position.copy(sphere.center).add(new THREE.Vector3(-.6, -.75, .6).normalize().multiplyScalar(distance)); camera.updateProjectionMatrix()
      controls.target.copy(sphere.center); controls.update(); draw()
    }
    const matrix = new THREE.Matrix4(), box = new THREE.Box3()
    const boxOf = (wanted: (mesh: Shape, index: number) => boolean) => {
      const result = new THREE.Box3()
      world.updateMatrixWorld()
      for (const { part, actors, mesh, ghost, look } of parts) if (!ghost && !look) for (let i = 0; i < actors.length; i++) if (wanted(mesh, i)) {
        if (!part.geometry.boundingBox) part.geometry.computeBoundingBox()
        matrix.fromArray(mesh.matrices, i * 16)
        result.union(box.copy(part.geometry.boundingBox!).applyMatrix4(matrix).applyMatrix4(world.matrixWorld))
      }
      return result
    }
    const paint = () => {
      const style = getComputedStyle(element), color = (key: keyof typeof colors) => new THREE.Color(style.getPropertyValue(colors[key][0]).trim() || colors[key][1])
      const shades = { ...Object.fromEntries((Object.keys(colors) as Array<keyof typeof colors>).map(key => [key, color(key)])), none: new THREE.Color(0, 0, 0) } as Record<keyof typeof colors | 'none', THREE.Color>
      const { kinds, pick: chosen, side, show } = current.current
      // A filter for one kind already says what changed, so materials keep their true color.
      const bare = textured && show !== 'all' && show !== 'changes'
      for (const { part, actors, mesh, slots, ghost } of parts) {
        const of = bare && !ghost ? undefined : kinds.get(mesh)
        for (let slot = 0; slot < part.count; slot++) { const index = slots[slot]; part.setColorAt(slot, holds(chosen, drawn.actors[actors[index]].id, mesh.name) ? shades.selected : shades[side === 'right' && of?.[index] || (textured && !ghost ? 'none' : 'plain')]) }
        if (part.instanceColor) part.instanceColor.needsUpdate = true
      }
      draw()
    }
    const passes = (mesh: Shape, index: number) => shows(mesh.sides[index], current.current.side, current.current.show, current.current.kinds.get(mesh)?.[index])
    const filter = () => {
      for (const { part, actors, mesh, slots, sides, ghost, look } of parts) {
        const worn = look === undefined ? undefined : current.current.side === 'left' ? mesh.dress!.was : mesh.dress!.now
        let count = 0
        for (let i = 0; i < actors.length; i++) if ((!worn || worn[i] === look) && ghost === (current.current.side === 'right' && sides[i] === 1) && passes(mesh, i)) { slots[count] = i; part.instanceMatrix.array.set(mesh.matrices.subarray(i * 16, i * 16 + 16), count * 16); count++ }
        part.count = count; part.visible = count > 0; part.instanceMatrix.needsUpdate = true
        if (count) part.computeBoundingSphere()
      }
      paint()
    }
    view.current = { paint, filter, wear, fit(pick) { const target = pick ? boxOf((mesh, index) => holds(pick, drawn.actors[mesh.actors[index]].id, mesh.name) && passes(mesh, index)) : current.current.show === 'all' ? level3d : boxOf(passes); frameBox(target.isEmpty() ? level3d : target) } }
    setSpeed(1)
    // About eight seconds from one end of the level to the other.
    const release = flyControls(camera, controls, element, { speed: Math.max(300, level3d.getSize(new THREE.Vector3()).length() / 8), draw, onSpeed: setSpeed, onFocus: () => view.current?.fit(current.current.pick), onFit: () => view.current?.fit() })
    const resize = () => { const { clientWidth, clientHeight } = element.parentElement!; if (!clientWidth || !clientHeight) return; renderer.setSize(clientWidth, clientHeight, false); camera.aspect = clientWidth / clientHeight; camera.updateProjectionMatrix(); draw() }
    const observer = new ResizeObserver(resize); observer.observe(element.parentElement!); resize()
    const ray = new THREE.Raycaster(), pointer = new THREE.Vector2()
    const under = (event: MouseEvent): Chosen | null => {
      const rect = element.getBoundingClientRect()
      pointer.set((event.clientX - rect.left) / rect.width * 2 - 1, 1 - (event.clientY - rect.top) / rect.height * 2); ray.setFromCamera(pointer, camera)
      const hit = ray.intersectObjects(parts.filter(entry => entry.part.visible).map(entry => entry.part), false)[0], part = hit && parts.find(entry => entry.part === hit.object)
      return part && hit.instanceId !== undefined ? { actor: drawn.actors[part.actors[part.slots[hit.instanceId]]].id, mesh: part.mesh.name } : null
    }
    let down: [number, number] = [0, 0]
    const press = (event: PointerEvent) => { down = [event.clientX, event.clientY] }
    const click = (event: MouseEvent) => { if (Math.hypot(event.clientX - down[0], event.clientY - down[1]) > 4) return; current.current.found(under(event)) }
    const key = (event: KeyboardEvent) => { if (event.code !== 'KeyB' || event.repeat || event.ctrlKey || event.metaKey || event.altKey || !current.current.onSwap) return; event.preventDefault(); event.stopPropagation(); current.current.onSwap() }
    const contextLost = (event: Event) => { event.preventDefault(); lost = true; setError('3D view interrupted. Reopen the preview to retry.') }
    element.addEventListener('pointerdown', press); element.addEventListener('click', click); element.addEventListener('webglcontextlost', contextLost); controls.addEventListener('change', draw)
    element.addEventListener('keydown', key)
    filter(); frameBox(level3d); wear()
    // A new read of the same level, or a return to it, must not move the camera.
    const { position, target } = kept.current
    if (position && target && kept.current.file === file) { camera.position.copy(position); controls.target.copy(target); controls.update() }
    return () => {
      kept.current = { ...kept.current, file, position: camera.position.clone(), target: controls.target.clone() }; element.removeEventListener('keydown', key)
      view.current = null; cancelAnimationFrame(frame); observer.disconnect(); release(); controls.dispose()
      element.removeEventListener('pointerdown', press); element.removeEventListener('click', click); element.removeEventListener('webglcontextlost', contextLost)
      for (const { part } of parts) { part.geometry.dispose(); part.dispose() }
      closed = true; for (const item of wardrobe) { item.map?.dispose(); item.dispose() }
      for (const picture of pictures) picture.close()
      delete element.dataset.textures
      material.dispose(); ghostly.dispose(); renderer.dispose()
    }
  }, [drawn, textured])
  useEffect(() => { view.current?.filter() }, [show, kinds, side])
  useEffect(() => { if (visible) view.current?.paint() }, [pick, visible])

  const stats = level?.stats, remaining = stats ? stats.totalPackages - stats.packages - stats.failed : 0
  const skipped = Object.keys(level?.skipped ?? {}).filter(name => name !== 'Brush').map(name => name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase())
  return <section className="uar-level" aria-label="3D level overview">
    {visible && <PreviewTools>
      {onShow && marks.size > 0 && <ChangeFilterChoice value={show} counts={counts} onChange={onShow}/>}
      <button className="lg-toolbar-control" aria-pressed={wanted} title="Show the base color of each material" disabled={!drawn?.shapes.length} onClick={() => want(!wanted)}><Palette size={14} aria-hidden="true"/> Materials</button>
      <button className="lg-toolbar-control lg-icon-control" aria-label="Fit level" title={show === 'all' ? 'Fit level' : 'Fit what the filter shows'} disabled={!level} onClick={() => view.current?.fit()}><Focus size={14}/></button>
      <button className="lg-toolbar-control lg-icon-control" aria-label="Go to selected" title="Go to selected (F)" disabled={!picked} onClick={() => view.current?.fit(pick)}><LocateFixed size={14}/></button>
      <button className="lg-toolbar-control lg-icon-control" aria-label="Mesh list" title="Mesh list" aria-pressed={listed} disabled={!drawn?.shapes.length} onClick={() => setListed(value => !value)}><List size={14}/></button>
      {remaining > 0 && <button className="lg-toolbar-control" disabled={loading} onClick={() => setAttempt(value => value + 1)}>{loading ? 'Reading…' : `Read ${remaining.toLocaleString()} more actor files`}</button>}
    </PreviewTools>}
    <div className="uar-level-body"><div className="uar-level-field">
      <canvas ref={canvas} tabIndex={0} aria-label={`Simplified 3D level. W, A, S and D move, Q and E go down and up, right-drag looks around, drag orbits, middle-drag pans, scroll zooms, F focuses the selected actor,${onSwap ? ' B switches between before and after,' : ''} click a mesh to find it in the list.`} style={{ display: drawn?.shapes.length && !error ? 'block' : 'none' }}/>
      {!!drawn?.shapes.length && !error && (picked || speed !== 1) && <div className="uar-level-note">{picked && (pick?.mesh ? <span role="status" title={picked.path}><b>{picked.name}</b>{picked.label !== picked.name && ` · ${picked.label}`}{story && ` · ${story}`}</span> : <span role="status"><b>{picked.label}</b></span>)}{speed !== 1 && <span>Speed {speed}×</span>}</div>}
      {!!drawn?.shapes.length && !error && !entries.length && <div className="uar-level-none" role="status">{side === 'left' && counts[show] ? 'These actors were not in the level yet. Switch to After to see them.' : 'Nothing in this level matches the filter.'}</div>}
      {!!drawn?.shapes.length && !error && <div className="uar-level-help" aria-hidden="true"><span><b>W A S D</b> move</span><span><b>Q E</b> down / up</span><span><b>Right-drag</b> look</span><span><b>Drag</b> orbit</span><span><b>Middle-drag</b> pan</span><span><b>Wheel</b> zoom, or speed while looking</span><span><b>Shift</b> faster</span><span><b>F</b> focus</span>{onSwap && <span><b>B</b> before / after</span>}</div>}
      {wanted && !!drawn?.shapes.length && !error && (!textured || read < packages.length) && <div className="uar-level-busy" role="progressbar" aria-label="Reading materials" aria-valuemin={0} aria-valuemax={packages.length || 1} aria-valuenow={textured ? read : 0}><Loader2 className="uar-preview-spinner" size={14} aria-hidden="true"/> Reading materials{textured ? ` · ${read} of ${packages.length}` : '…'}</div>}
      {loading && !level && <div className="uar-empty" role="status"><Loader2 className="uar-preview-spinner" size={18} aria-hidden="true"/> Reading actors and shapes…</div>}
      {error && <div className="uar-empty" role="alert">{error} <button className="lg-toolbar-control" onClick={() => setAttempt(value => value + 1)}>Retry</button></div>}
      {drawn && !drawn.shapes.length && !error && <div className="uar-empty">No static meshes are saved in this level.</div>}
    </div>
    {listed && !!drawn?.shapes.length && !error && <aside className="uar-level-list" aria-label="Meshes in this level">
      <input className="uar-filter" type="search" aria-label="Filter meshes" placeholder="Filter by mesh or actor" value={query} onChange={event => setQuery(event.target.value)}/>
      <VirtualRows count={rows.length} getKey={rowKey} size={38} reveal={row} className="uar-level-rows">{index => {
        const entry = rows[index]
        return <button aria-pressed={holds(pick, entry.actor, entry.path)} title={`${entry.path}\nActor: ${entry.label}\nDouble-click to go to it`} onClick={() => choose({ actor: entry.actor, mesh: entry.path })} onDoubleClick={() => { view.current?.fit({ actor: entry.actor, mesh: entry.path }); canvas.current?.focus({ preventScroll: true }) }}>
          <span className={entry.kind && `uar-${entry.kind}`}>{entry.name}{entry.count > 1 && ` ×${entry.count.toLocaleString()}`}</span><small>{entry.label}{!entry.exact && ' · shown as a cube'}</small>
        </button>
      }}</VirtualRows>
      <small>{rows.length < all.length ? `${rows.length.toLocaleString()} of ${all.length.toLocaleString()}` : rows.length.toLocaleString()} meshes by actor</small>
    </aside>}</div>
    {stats && <p className="uar-caption">{(marks.size > 0 || counts.changes > 0) && (counts.changes ? `${([['added', counts.added], ['changed', counts.modified], ['removed', counts.removed]] as const).filter(([, count]) => count).map(([name, count]) => `${count.toLocaleString()} ${name}`).join(', ')}${side === 'left' ? ', colored in After' : ''}. ` : 'Nothing looks different here. ')}{unseen > 0 && `${unseen.toLocaleString()} ${counts.changes ? 'more ' : ''}${unseen === 1 ? 'actor' : 'actors'} changed in ways this view cannot draw, such as ${textured ? '' : 'materials or '}settings: see Changes. `}{notice && notice + ' '}{undrawn > 0 && `${undrawn} added or removed without a mesh or a known place ${undrawn === 1 ? 'is' : 'are'} not drawn. `}{drawn!.placements[side].toLocaleString()} meshes placed as this revision saved them. Their shapes{stats.totalPackages > 2 && ', and unchanged actors in their own files,'} are the ones on disk now. {textured ? `Materials are approximate: their base color as it is on disk now, without tiling settings, lighting or effects.${gray > 0 ? ` ${gray} without a readable color ${gray === 1 ? 'stays' : 'stay'} gray.` : ''}` : 'Shapes are simplified, without materials or lighting.'}{stats.placeholders > 0 && ` ${stats.placeholders.toLocaleString()} unreadable shapes appear as 1 m cubes.`}{stats.omitted > 0 && ` ${stats.omitted.toLocaleString()} left out to stay fast.`}{stats.failed > 0 && ` ${stats.failed.toLocaleString()} actor files could not be read.`}{skipped.length > 0 && ` Not shown: ${skipped.join(', ')}.`}</p>}
  </section>
}
