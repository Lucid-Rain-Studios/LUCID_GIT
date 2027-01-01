import type { AnimationClip, AnimationReview, AnimationRig } from '../../electron/blueprintTypes'

const decode = (text: string) => Uint8Array.from(atob(text), letter => letter.charCodeAt(0)).buffer
/** Values per bone: position, rotation quaternion and scale. */
export const POSE = 10

export interface PlaybackRig {
  bones: string[]; parents: number[]; rest: Float32Array; skeleton?: string; mesh?: string; meshPackage?: string; reason?: string
  /** Bones that shape the body. Helper bones, such as inverse kinematics targets, are left out. */
  shown: boolean[]
  geometry?: { positions: Float32Array; indices: Uint32Array; joints: Uint16Array; weights: Float32Array; triangles: number; saved: number }
}
export interface PlaybackClip { rig: number; frames: number; frameRate: number; seconds: number; rateScale: number; bones: number[]; samples: number[]; poses: Float32Array; additive: boolean; unknownBones: number }

export function playbackRig(rig: AnimationRig): PlaybackRig {
  const geometry = rig.geometry && { positions: new Float32Array(decode(rig.geometry.positions)), indices: new Uint32Array(decode(rig.geometry.indices)), joints: new Uint16Array(decode(rig.geometry.joints)), weights: new Float32Array(decode(rig.geometry.weights)), triangles: rig.geometry.triangleCount, saved: rig.geometry.sourceTriangles }
  const shown: boolean[] = rig.bones.map(() => !geometry)
  if (geometry) {
    geometry.joints.forEach((bone, index) => { if (geometry.weights[index] > 0) shown[bone] = true })
    // A bone between two others belongs to the body too. Parents always come first.
    for (let bone = rig.bones.length - 1; bone >= 0; bone--) if (shown[bone] && rig.parents[bone] >= 0) shown[rig.parents[bone]] = true
  }
  return { bones: rig.bones, parents: rig.parents, rest: new Float32Array(decode(rig.rest)), skeleton: rig.skeleton ?? undefined, mesh: rig.mesh ?? undefined, meshPackage: rig.meshPackage ?? undefined, reason: rig.reason ?? undefined, shown, geometry }
}

export const playbackClip = (clip: AnimationClip): PlaybackClip => ({ ...clip, poses: new Float32Array(decode(clip.poses)) })

export const reviewClips = (review: AnimationReview) => ({
  rigs: review.rigs.map(playbackRig),
  left: review.left && 'poses' in review.left ? playbackClip(review.left) : undefined,
  right: review.right && 'poses' in review.right ? playbackClip(review.right) : undefined,
})

/** Local pose of every bone at a moment, written over `out`. Bones without keys keep the reference pose. */
export function poseAt(rig: PlaybackRig, clip: PlaybackClip, seconds: number, out: Float32Array) {
  out.set(rig.rest)
  const last = clip.samples.length - 1, frame = Math.max(0, Math.min(clip.frames - 1, seconds * clip.frameRate))
  let low = 0, high = last
  while (low < high) { const middle = (low + high + 1) >> 1; if (clip.samples[middle] <= frame) low = middle; else high = middle - 1 }
  const next = Math.min(last, low + 1), span = clip.samples[next] - clip.samples[low], part = span > 0 ? (frame - clip.samples[low]) / span : 0
  const from = low * clip.bones.length * POSE, to = next * clip.bones.length * POSE, poses = clip.poses
  clip.bones.forEach((bone, index) => {
    const a = from + index * POSE, b = to + index * POSE, target = bone * POSE
    // Opposite quaternions are the same rotation: always take the short way.
    let dot = 0; for (let i = 3; i < 7; i++) dot += poses[a + i] * poses[b + i]
    const sign = dot < 0 ? -1 : 1
    for (let i = 0; i < POSE; i++) out[target + i] = poses[a + i] * (1 - part) + poses[b + i] * part * (i > 2 && i < 7 ? sign : 1)
    const size = Math.hypot(out[target + 3], out[target + 4], out[target + 5], out[target + 6]) || 1
    for (let i = 3; i < 7; i++) out[target + i] /= size
  })
  return out
}

/** Next moment of a running clip. Without looping it stops at the end. */
export function advance(time: number, delta: number, seconds: number, loop: boolean) {
  if (seconds <= 0) return { time: 0, ended: true }
  const next = time + delta
  if (loop) return { time: ((next % seconds) + seconds) % seconds, ended: false }
  return next >= seconds ? { time: seconds, ended: true } : next < 0 ? { time: 0, ended: true } : { time: next, ended: false }
}
