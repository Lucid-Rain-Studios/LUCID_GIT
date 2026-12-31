import * as THREE from 'three'

/** Settings of one material in a level: how its textures repeat, and how they are adjusted. */
export interface SurfaceUniforms { world: { value: number }; tile: { value: number }; own: { value: number }; saturation: { value: number }; rough: { value: THREE.Vector2 } }
export const surfaceUniforms = (): SurfaceUniforms => ({ world: { value: 0 }, tile: { value: 1 }, own: { value: 0 }, saturation: { value: 1 }, rough: { value: new THREE.Vector2(0, 1) } })

const chunk = (name: 'map_fragment' | 'roughnessmap_fragment' | 'metalnessmap_fragment' | 'normal_fragment_begin' | 'normal_fragment_maps') => THREE.ShaderChunk[name].replace(/v(?:Map|RoughnessMap|MetalnessMap)Uv/g, 'surfaceUv').replace(/vNormalMapUv/g, 'bumpUv')

/**
 * Adds to a lit material what a level needs: textures that repeat, or that are projected onto the world from the side
 * each face looks to; a tint for changes; and lighting that does not depend on how a mirrored placement winds its faces.
 */
export function levelMaterialShader(shader: { vertexShader: string; fragmentShader: string; uniforms: Record<string, unknown> }, uniforms: SurfaceUniforms) {
  Object.assign(shader.uniforms, { levelWorld: uniforms.world, levelTile: uniforms.tile, levelOwn: uniforms.own, levelSaturation: uniforms.saturation, levelRough: uniforms.rough })
  shader.vertexShader = 'varying vec3 vLevelPlace; varying vec2 vLevelUv;\n' + shader.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
    vLevelUv = uv; vLevelPlace = transformed;
    #ifdef USE_INSTANCING
      vLevelPlace = (instanceMatrix * vec4(transformed, 1.)).xyz;
    #endif`)
  shader.fragmentShader = 'varying vec3 vLevelPlace; varying vec2 vLevelUv; uniform float levelWorld, levelTile, levelOwn, levelSaturation; uniform vec2 levelRough;\n' + shader.fragmentShader
    .replace('#include <map_fragment>', `vec3 facing = abs(cross(dFdx(vLevelPlace), dFdy(vLevelPlace)));
      vec2 surfaceUv = levelWorld > 0. ? (facing.z >= max(facing.x, facing.y) ? vLevelPlace.xy : facing.x >= facing.y ? vec2(vLevelPlace.y, -vLevelPlace.z) : vec2(vLevelPlace.x, -vLevelPlace.z)) / levelWorld : vLevelUv * levelTile;
      vec2 bumpUv = levelOwn > 0. ? vLevelUv : surfaceUv;
      ${chunk('map_fragment')}
      diffuseColor.rgb = mix(vec3(dot(diffuseColor.rgb, vec3(.2126, .7152, .0722))), diffuseColor.rgb, levelSaturation);`)
    // Mixes the change color into a texture instead of multiplying it, so both stay readable. Black means no change color.
    .replace('#include <color_fragment>', 'diffuseColor.rgb = mix(diffuseColor.rgb, vColor.rgb, .45 * step(.001, max(vColor.r, max(vColor.g, vColor.b))));')
    // The packed map holds occlusion in red, roughness in green and metal in blue.
    .replace('#include <roughnessmap_fragment>', `${chunk('roughnessmap_fragment')}
      #ifdef USE_ROUGHNESSMAP
        roughnessFactor = mix(levelRough.x, levelRough.y, roughnessFactor); diffuseColor.rgb *= mix(1., texelRoughness.r, .8);
      #endif`)
    .replace('#include <metalnessmap_fragment>', chunk('metalnessmap_fragment'))
    .replace('#include <normal_fragment_begin>', chunk('normal_fragment_begin')
      .replace('float faceDirection = gl_FrontFacing ? 1.0 : - 1.0;', `#ifdef FLAT_SHADED
        float faceDirection = 1.;
      #else
        float faceDirection = dot(vNormal, cross(dFdx(vViewPosition), dFdy(vViewPosition))) < 0. ? -1. : 1.;
      #endif`)
      .replace(/tbn\[\s*\d\s*\] \*= faceDirection;/g, ''))
    .replace('#include <normal_fragment_maps>', chunk('normal_fragment_maps'))
}

/** Triangles a detailed level may draw, and hold in memory once per mesh. */
const DRAWN = 12_000_000, HELD = 3_000_000, PER_MESH = 40_000
/**
 * How many triangles each mesh gets in the detailed view. Rare meshes take what they need first, and what
 * they leave goes to those placed more often. Never fewer than the rough view already shows.
 */
export function detailLimits(meshes: Array<{ name: string; uses: number; shown: number; saved: number }>) {
  const byName = new Map<string, { name: string; uses: number; shown: number; saved: number }>()
  for (const mesh of meshes) { const same = byName.get(mesh.name); byName.set(mesh.name, same ? { ...same, uses: same.uses + mesh.uses, shown: Math.max(same.shown, mesh.shown) } : mesh) }
  let drawn = DRAWN, held = HELD
  const list = [...byName.values()].sort((a, b) => a.uses * a.saved - b.uses * b.saved)
  return list.map(({ name, uses, shown, saved }, index) => {
    const left = list.length - index, limit = Math.max(shown, 60, Math.min(PER_MESH, Math.floor(drawn / left / Math.max(1, uses)), Math.floor(held / left)))
    drawn = Math.max(0, drawn - Math.min(limit, saved) * uses); held = Math.max(0, held - Math.min(limit, saved))
    return { name, uses, limit }
  }).sort((a, b) => b.uses - a.uses).map(({ name, limit }) => ({ name, limit }))
}
