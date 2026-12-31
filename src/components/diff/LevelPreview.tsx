import { useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { Loader2 } from 'lucide-react'
import type { LevelOverview } from '../../../electron/blueprintTypes'
import { ipc } from '@/ipc'
import { flyControls } from '@/lib/flyControls'

export type LevelMark = 'added' | 'removed' | 'modified' | 'unknown'
const colors: Record<LevelMark | 'plain' | 'selected', [string, string]> = { plain: ['--lg-text-secondary', '#8a94a8'], added: ['--lg-success', '#2dbd6e'], removed: ['--lg-error', '#e84040'], modified: ['--lg-warning', '#f5a623'], unknown: ['--lg-warning', '#f5a623'], selected: ['--lg-accent', '#4a9eff'] }

const decode = (text: string) => Uint8Array.from(atob(text), letter => letter.charCodeAt(0)).buffer

/** Rough shapes at saved positions. Instanced and redrawn only when something moves. */
export function LevelPreview({ repoPath, filePath, marks, selected, onSelect, visible = true }: {
  repoPath: string; filePath: string; marks: Map<string, LevelMark>; selected?: string; onSelect(actor: string): void; visible?: boolean
}) {
  const canvas = useRef<HTMLCanvasElement>(null), view = useRef<{ paint(): void; fit(actor?: string): void } | null>(null)
  const current = useRef({ marks, selected, onSelect }); current.current = { marks, selected, onSelect }
  const [level, setLevel] = useState<LevelOverview | null>(null), [error, setError] = useState(''), [loading, setLoading] = useState(true), [attempt, setAttempt] = useState(0)
  const [hover, setHover] = useState(''), [speed, setSpeed] = useState(1)
  useEffect(() => { setLevel(null) }, [repoPath, filePath])
  useEffect(() => {
    let cancelled = false
    setLoading(true); setError('')
    ipc.levelOverview(repoPath, filePath).then(data => { if (!cancelled) setLevel(data) }, reason => { if (!cancelled) setError(String(reason?.message ?? reason).replace(/^Error invoking remote method '[^']*': (Error: )?/, '')) }).finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [repoPath, filePath, attempt])
  const marked = useMemo(() => level?.actors.filter(actor => marks.has(actor.id)).length ?? 0, [level, marks])

  useEffect(() => {
    const element = canvas.current
    if (!element || !level?.meshes.length) return
    let renderer: THREE.WebGLRenderer
    try { renderer = new THREE.WebGLRenderer({ canvas: element, antialias: true, alpha: true }) } catch { setError('3D view unavailable. Enable WebGL and reopen the preview.'); return }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(50, 1, 1, 1e6), controls = new OrbitControls(camera, element)
    camera.up.set(0, 0, 1); controls.screenSpacePanning = true
    scene.add(new THREE.HemisphereLight(0xffffff, 0x445066, 2.2))
    const sun = new THREE.DirectionalLight(0xffffff, 1.6); sun.position.set(1, -2, 3); scene.add(sun)
    // Unreal is left-handed: mirror Y once for the whole level.
    const world = new THREE.Group(); world.scale.y = -1; scene.add(world)
    const material = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide, flatShading: true })
    const parts = level.meshes.map(mesh => {
      const geometry = new THREE.BufferGeometry(), matrices = new Float32Array(decode(mesh.matrices)), actors = new Int32Array(decode(mesh.actors))
      geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(decode(mesh.positions)), 3))
      geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(decode(mesh.indices)), 1))
      const part = new THREE.InstancedMesh(geometry, material, actors.length)
      part.instanceMatrix.array.set(matrices); part.computeBoundingSphere(); part.matrixAutoUpdate = false
      world.add(part)
      return { part, actors, mesh }
    })
    // One stray actor far away must not shrink the level to a dot: frame the central 96%.
    const axes: number[][] = [[], [], []]
    for (const { part, actors } of parts) for (let i = 0; i < actors.length; i++) for (let axis = 0; axis < 3; axis++) axes[axis].push(part.instanceMatrix.array[i * 16 + 12 + axis])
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
    const actorBox = (id: number) => {
      const result = new THREE.Box3()
      world.updateMatrixWorld()
      for (const { part, actors } of parts) for (let i = 0; i < actors.length; i++) if (actors[i] === id) {
        if (!part.geometry.boundingBox) part.geometry.computeBoundingBox()
        part.getMatrixAt(i, matrix)
        result.union(box.copy(part.geometry.boundingBox!).applyMatrix4(matrix).applyMatrix4(world.matrixWorld))
      }
      return result
    }
    const paint = () => {
      const style = getComputedStyle(element), color = (key: keyof typeof colors) => new THREE.Color(style.getPropertyValue(colors[key][0]).trim() || colors[key][1])
      const shades = Object.fromEntries((Object.keys(colors) as Array<keyof typeof colors>).map(key => [key, color(key)])) as Record<keyof typeof colors, THREE.Color>
      const byActor = level.actors.map(actor => actor.id === current.current.selected ? shades.selected : shades[current.current.marks.get(actor.id) ?? 'plain'])
      for (const { part, actors } of parts) { for (let i = 0; i < actors.length; i++) part.setColorAt(i, byActor[actors[i]]); part.instanceColor!.needsUpdate = true }
      draw()
    }
    view.current = { paint, fit(actor) { const id = actor ? level.actors.findIndex(entry => entry.id === actor) : -1, target = id >= 0 ? actorBox(id) : level3d; frameBox(target.isEmpty() ? level3d : target) } }
    setSpeed(1)
    // About eight seconds from one end of the level to the other.
    const release = flyControls(camera, controls, element, { speed: Math.max(300, level3d.getSize(new THREE.Vector3()).length() / 8), draw, onSpeed: setSpeed, onFocus: () => view.current?.fit(current.current.selected), onFit: () => view.current?.fit() })
    const resize = () => { const { clientWidth, clientHeight } = element.parentElement!; if (!clientWidth || !clientHeight) return; renderer.setSize(clientWidth, clientHeight, false); camera.aspect = clientWidth / clientHeight; camera.updateProjectionMatrix(); draw() }
    const observer = new ResizeObserver(resize); observer.observe(element.parentElement!); resize()
    const ray = new THREE.Raycaster(), pointer = new THREE.Vector2()
    const pick = (event: MouseEvent) => {
      const rect = element.getBoundingClientRect()
      pointer.set((event.clientX - rect.left) / rect.width * 2 - 1, 1 - (event.clientY - rect.top) / rect.height * 2); ray.setFromCamera(pointer, camera)
      const hit = ray.intersectObjects(parts.map(entry => entry.part), false)[0], part = hit && parts.find(entry => entry.part === hit.object)
      return part && hit.instanceId !== undefined ? level.actors[part.actors[hit.instanceId]] : undefined
    }
    let down: [number, number] = [0, 0]
    const press = (event: PointerEvent) => { down = [event.clientX, event.clientY] }
    const click = (event: MouseEvent) => { if (Math.hypot(event.clientX - down[0], event.clientY - down[1]) > 4) return; const actor = pick(event); setHover(actor?.label ?? ''); if (actor) current.current.onSelect(actor.id) }
    const contextLost = (event: Event) => { event.preventDefault(); lost = true; setError('3D view interrupted. Reopen the preview to retry.') }
    element.addEventListener('pointerdown', press); element.addEventListener('click', click); element.addEventListener('webglcontextlost', contextLost); controls.addEventListener('change', draw)
    paint(); frameBox(level3d)
    return () => {
      view.current = null; cancelAnimationFrame(frame); observer.disconnect(); release(); controls.dispose()
      element.removeEventListener('pointerdown', press); element.removeEventListener('click', click); element.removeEventListener('webglcontextlost', contextLost)
      for (const { part } of parts) { part.geometry.dispose(); part.dispose() }
      material.dispose(); renderer.dispose()
    }
  }, [level])
  useEffect(() => { if (visible) view.current?.paint() }, [marks, selected, visible, level])

  const stats = level?.stats, remaining = stats ? stats.totalPackages - stats.packages - stats.failed : 0
  const skipped = Object.keys(level?.skipped ?? {}).filter(name => name !== 'Brush').map(name => name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase())
  return <section className="uar-level" aria-label="3D level overview">
    <div className="uar-map-tools"><button className="lg-toolbar-control" disabled={!level} onClick={() => view.current?.fit()}>Fit level</button><button className="lg-toolbar-control" disabled={!level?.actors.some(actor => actor.id === selected)} onClick={() => view.current?.fit(selected)}>Go to selected</button>
      {remaining > 0 && <button className="lg-toolbar-control" disabled={loading} onClick={() => setAttempt(value => value + 1)}>{loading ? 'Reading…' : `Read ${remaining.toLocaleString()} more actor files`}</button>}
      {marks.size > 0 && <small><span className="uar-added">Added</span> · <span className="uar-modified">Changed</span> · {marked} changed actor{marked === 1 ? '' : 's'} in view</small>}{hover && <small role="status">{hover}</small>}{speed !== 1 && <small>Speed {speed}×</small>}</div>
    <div className="uar-level-field">
      <canvas ref={canvas} tabIndex={0} aria-label="Simplified 3D level. W, A, S and D move, Q and E go down and up, right-drag looks around, drag orbits, middle-drag pans, scroll zooms, F focuses the selected actor, click an actor to inspect it." style={{ display: level?.meshes.length && !error ? 'block' : 'none' }}/>
      {!!level?.meshes.length && !error && <div className="uar-level-help" aria-hidden="true"><span><b>W A S D</b> move</span><span><b>Q E</b> down / up</span><span><b>Right-drag</b> look</span><span><b>Drag</b> orbit</span><span><b>Middle-drag</b> pan</span><span><b>Wheel</b> zoom, or speed while looking</span><span><b>Shift</b> faster</span><span><b>F</b> focus</span></div>}
      {loading && !level && <div className="uar-empty" role="status"><Loader2 className="uar-preview-spinner" size={18} aria-hidden="true"/> Reading actors and shapes…</div>}
      {error && <div className="uar-empty" role="alert">{error} <button className="lg-toolbar-control" onClick={() => setAttempt(value => value + 1)}>Retry</button></div>}
      {level && !level.meshes.length && !error && <div className="uar-empty">No static meshes are saved in this level.</div>}
    </div>
    {stats && <p className="uar-caption">{stats.placements.toLocaleString()} meshes from the files on disk now, not from an older revision. Shapes are simplified, without materials or lighting.{stats.placeholders > 0 && ` ${stats.placeholders.toLocaleString()} unreadable shapes appear as 1 m cubes.`}{stats.omitted > 0 && ` ${stats.omitted.toLocaleString()} left out to stay fast.`}{stats.failed > 0 && ` ${stats.failed.toLocaleString()} actor files could not be read.`}{skipped.length > 0 && ` Not shown: ${skipped.join(', ')}.`}</p>}
  </section>
}
