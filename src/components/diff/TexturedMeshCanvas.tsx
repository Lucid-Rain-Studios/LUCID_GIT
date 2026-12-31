import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import type { CollisionHull, MeshCamera, Vertex } from '../../lib/meshReview'
import { useSvgBox } from './useSvgBox'
import { imageBlob, surfaceTriangles, type MeshSurface } from '../../lib/meshSurface'

/** Source mesh with the base color of each material slot. Redrawn only when the camera or a texture changes. */
export function TexturedMeshCanvas({ hull, surface, center, radius, camera }: { hull: CollisionHull; surface: MeshSurface; center: Vertex; radius: number; camera: MeshCamera }) {
  const host = useRef<HTMLDivElement>(null), draw = useRef<(() => void) | null>(null)
  const frame = useRef<SVGForeignObjectElement>(null), { box, place } = useSvgBox(frame)
  const current = useRef({ camera, box }); current.current = { camera, box }
  const [error, setError] = useState('')
  useEffect(() => {
    // A fresh canvas per mesh: a released WebGL context cannot be reused.
    const element = document.createElement('canvas'), parent = host.current!
    let renderer: THREE.WebGLRenderer
    try { renderer = new THREE.WebGLRenderer({ canvas: element, antialias: true, alpha: true, preserveDrawingBuffer: true }) }
    catch { setError('Material preview unavailable. Enable WebGL and reopen the preview.'); return }
    setError(''); element.setAttribute('aria-label', 'Mesh with base color materials'); element.style.cssText = 'width:100%;height:100%;display:block'; parent.append(element)
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    let sized: typeof box | undefined
    const scene = new THREE.Scene(), view = new THREE.OrthographicCamera(-1, 1, 1, -1, .01, 10), light = new THREE.DirectionalLight(0xffffff, 2.4)
    view.up.set(0, 0, 1); scene.add(new THREE.HemisphereLight(0xffffff, 0x8088a0, 2), light, light.target)
    const data = surfaceTriangles(hull.vertices, hull.indices, surface), geometry = new THREE.BufferGeometry(), group = new THREE.Group()
    geometry.setAttribute('position', new THREE.BufferAttribute(data.positions, 3)); geometry.setAttribute('normal', new THREE.BufferAttribute(data.normals, 3)); geometry.setAttribute('uv', new THREE.BufferAttribute(data.uvs, 2))
    for (const part of data.groups) geometry.addGroup(part.start, part.count, part.slot)
    const materials = surface.materials.map(item => { const material = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide }); if (item.color) material.color.setRGB(item.color[0], item.color[1], item.color[2]); else material.color.set('#8a8f99'); return material })
    // Unreal is left-handed: mirror Y, which also corrects the winding of its triangles.
    group.scale.set(1 / radius, -1 / radius, 1 / radius); group.position.set(-center[0] / radius, center[1] / radius, -center[2] / radius)
    group.add(new THREE.Mesh(geometry, materials)); scene.add(group)
    let closed = false
    const textures: THREE.Texture[] = [], pictures: ImageBitmap[] = []
    draw.current = () => {
      const { camera: state, box } = current.current
      if (sized !== box) { sized = box; renderer.setSize(...box.pixels, false) }
      view.left = -box.width / 2 / (145 * state.zoom); view.right = -view.left; view.top = box.height / 2 / (145 * state.zoom); view.bottom = -view.top
      view.position.set(3 * Math.sin(state.yaw) * Math.cos(state.pitch), -3 * Math.cos(state.yaw) * Math.cos(state.pitch), 3 * Math.sin(state.pitch))
      view.lookAt(0, 0, 0); view.updateProjectionMatrix(); view.updateMatrixWorld()
      // The light follows the camera, so no side of the mesh is ever black.
      light.position.set(-1.2, 1.5, 0).applyQuaternion(view.quaternion).add(view.position)
      renderer.render(scene, view)
    }
    draw.current()
    for (const [name, image] of Object.entries(surface.textures)) {
      const users = surface.materials.flatMap((item, index) => item.texture === name ? [materials[index]] : [])
      if (!users.length) continue
      void createImageBitmap(imageBlob(image)).then(async picture => {
        if (Math.max(picture.width, picture.height) <= 2048) return picture
        const scale = 2048 / Math.max(picture.width, picture.height), small = await createImageBitmap(picture, { resizeWidth: Math.max(1, Math.round(picture.width * scale)), resizeHeight: Math.max(1, Math.round(picture.height * scale)) })
        picture.close(); return small
      }).then(picture => {
        if (closed) { picture.close(); return }
        const texture = new THREE.Texture(picture); pictures.push(picture); textures.push(texture)
        texture.flipY = false; texture.wrapS = texture.wrapT = THREE.RepeatWrapping; texture.colorSpace = THREE.SRGBColorSpace; texture.anisotropy = 4; texture.needsUpdate = true
        for (const material of users) { material.map = texture; material.color.set('#ffffff'); material.needsUpdate = true }
        element.dataset.textures = String(textures.length); draw.current?.()
      }, () => { /* The slot keeps its flat color. */ })
    }
    const lost = (event: Event) => { event.preventDefault(); setError('Material preview interrupted. Reopen the preview to retry.') }
    element.addEventListener('webglcontextlost', lost)
    return () => {
      closed = true; draw.current = null; element.removeEventListener('webglcontextlost', lost)
      for (const item of [geometry, ...materials, ...textures]) item.dispose()
      for (const picture of pictures) picture.close()
      renderer.dispose(); renderer.forceContextLoss(); element.remove()
    }
  }, [hull, surface, center, radius])
  useEffect(() => { draw.current?.() }, [camera, box])
  return <foreignObject ref={frame} {...place} pointerEvents="none"><div ref={host} style={{ width: '100%', height: '100%', display: error ? 'none' : 'block' }}/>{error && <div role="alert">{error}</div>}</foreignObject>
}
