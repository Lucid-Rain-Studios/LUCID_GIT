import type { MeshMaterials, NativeMeshGeometry } from '../../electron/blueprintTypes'
import type { Vertex } from './meshReview'

const bytes = (text: string) => Uint8Array.from(atob(text), letter => letter.charCodeAt(0))

/** One source LOD with the texture coordinates and material slot of every triangle. */
export interface MeshSurface { uvs: Float32Array; slots: Int32Array; materials: Array<{ name: string; texture?: string; color?: number[]; reason?: string }>; textures: MeshMaterials['textures'] }

export function meshSurface(geometry: NativeMeshGeometry | undefined, lod: number, loaded: MeshMaterials | null): MeshSurface | undefined {
  const source = geometry?.lods.find(item => item.index === lod)
  if (!loaded || !geometry?.materials?.length || !source?.uvs || !source.slots) return undefined
  const byPackage = new Map(loaded.materials.map(item => [item.package, item]))
  return { uvs: new Float32Array(bytes(source.uvs).buffer), slots: new Int32Array(bytes(source.slots).buffer), textures: loaded.textures,
    materials: geometry.materials.map(slot => { const found = slot.package ? byPackage.get(slot.package) : undefined; return { name: slot.name, texture: found?.texture, color: found?.color, reason: found ? found.reason : slot.package ? 'Not read' : 'No material assigned' } }) }
}

export const imageBlob = (image: { mime: string; data: string }) => new Blob([bytes(image.data)], { type: image.mime })

/** Unindexed triangles sorted by material slot, with normals smoothed across edges flatter than 45 degrees. */
export function surfaceTriangles(vertices: Vertex[], indices: number[], surface: MeshSurface) {
  const count = indices.length / 3, faces = new Float32Array(indices.length), corners = new Map<string, number[]>()
  const keys = vertices.map(vertex => vertex.join())
  const around: number[][] = keys.map(key => { let list = corners.get(key); if (!list) corners.set(key, list = []); return list })
  for (let face = 0; face < count; face++) {
    const [a, b, c] = [0, 1, 2].map(corner => vertices[indices[face * 3 + corner]])
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]
    faces[face * 3] = u[1] * v[2] - u[2] * v[1]; faces[face * 3 + 1] = u[2] * v[0] - u[0] * v[2]; faces[face * 3 + 2] = u[0] * v[1] - u[1] * v[0]
    for (let corner = 0; corner < 3; corner++) around[indices[face * 3 + corner]].push(face)
  }
  const last = surface.materials.length - 1, slot = (face: number) => Math.max(0, Math.min(last, surface.slots[face] ?? 0))
  const order = Array.from({ length: count }, (_, face) => face).sort((a, b) => slot(a) - slot(b) || a - b)
  const positions = new Float32Array(count * 9), normals = new Float32Array(count * 9), uvs = new Float32Array(count * 6), groups: Array<{ start: number; count: number; slot: number }> = []
  order.forEach((face, target) => {
    const current = groups.at(-1)
    if (current?.slot === slot(face)) current.count += 3
    else groups.push({ start: target * 3, count: 3, slot: slot(face) })
    const x = faces[face * 3], y = faces[face * 3 + 1], z = faces[face * 3 + 2], size = Math.hypot(x, y, z)
    for (let corner = 0; corner < 3; corner++) {
      const vertex = indices[face * 3 + corner], at = target * 9 + corner * 3, neighbors = around[vertex], normal = [0, 0, 0]
      // Fans with hundreds of faces keep their own flat normal: smoothing them costs more than it shows.
      if (neighbors.length <= 64) for (const other of neighbors) {
        const ox = faces[other * 3], oy = faces[other * 3 + 1], oz = faces[other * 3 + 2]
        if (x * ox + y * oy + z * oz >= .7 * size * Math.hypot(ox, oy, oz)) { normal[0] += ox; normal[1] += oy; normal[2] += oz }
      }
      const length = Math.hypot(normal[0], normal[1], normal[2]), use = length > 0 ? normal : [x, y, z], divide = length > 0 ? length : size || 1
      for (let axis = 0; axis < 3; axis++) { positions[at + axis] = vertices[vertex][axis]; normals[at + axis] = use[axis] / divide }
      uvs[target * 6 + corner * 2] = surface.uvs[face * 6 + corner * 2]; uvs[target * 6 + corner * 2 + 1] = surface.uvs[face * 6 + corner * 2 + 1]
    }
  })
  return { positions, normals, uvs, groups }
}
