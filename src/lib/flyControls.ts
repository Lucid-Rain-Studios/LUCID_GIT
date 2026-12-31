import * as THREE from 'three'
import type { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'

const keys: Record<string, [axis: 'ahead' | 'side' | 'up', sign: number]> = { KeyW: ['ahead', 1], ArrowUp: ['ahead', 1], KeyS: ['ahead', -1], ArrowDown: ['ahead', -1], KeyD: ['side', 1], ArrowRight: ['side', 1], KeyA: ['side', -1], ArrowLeft: ['side', -1], KeyE: ['up', 1], PageUp: ['up', 1], KeyQ: ['up', -1], PageDown: ['up', -1] }

/**
 * Unreal viewport navigation on top of orbit controls: hold the right button to look,
 * WASD to move, Q and E for height, and the wheel to move or, while looking, to change speed.
 * Frames are requested only while a movement key is held.
 */
export function flyControls(camera: THREE.PerspectiveCamera, controls: OrbitControls, element: HTMLElement, options: { speed: number; draw(): void; onSpeed(factor: number): void; onFocus(): void; onFit(): void }) {
  const held = new Set<string>(), move = new THREE.Vector3(), ahead = new THREE.Vector3()
  let looking: number | null = null, last: [number, number] = [0, 0], factor = 1, fast = false, frame = 0, before = 0
  controls.enableZoom = false
  controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: null }
  const shift = (offset: THREE.Vector3) => { camera.position.add(offset); controls.target.add(offset); options.draw() }
  const tick = (now: number) => {
    frame = 0
    const seconds = Math.min(.1, (now - before) / 1000); before = now
    move.set(0, 0, 0); camera.getWorldDirection(ahead)
    for (const code of held) {
      const [axis, sign] = keys[code]
      if (axis === 'ahead') move.addScaledVector(ahead, sign)
      else if (axis === 'side') move.addScaledVector(new THREE.Vector3().crossVectors(ahead, camera.up).normalize(), sign)
      else move.z += sign
    }
    if (move.lengthSq()) shift(move.normalize().multiplyScalar(options.speed * factor * (fast ? 3 : 1) * seconds))
    if (held.size) frame = requestAnimationFrame(tick)
  }
  const stop = () => { held.clear(); cancelAnimationFrame(frame); frame = 0 }
  const keydown = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    fast = event.shiftKey
    if (event.code in keys) { held.add(event.code); if (!frame) { before = performance.now(); frame = requestAnimationFrame(tick) } }
    else if (event.code === 'KeyF') options.onFocus()
    else if (event.code === 'Home') options.onFit()
    else return
    event.preventDefault(); event.stopPropagation()
  }
  const keyup = (event: KeyboardEvent) => { fast = event.shiftKey; held.delete(event.code) }
  const pointerdown = (event: PointerEvent) => {
    element.focus({ preventScroll: true })
    if (event.button !== 2) return
    looking = event.pointerId; last = [event.clientX, event.clientY]; element.setPointerCapture(event.pointerId); element.style.cursor = 'none'
  }
  const pointermove = (event: PointerEvent) => {
    if (looking !== event.pointerId) return
    const x = event.clientX - last[0], y = event.clientY - last[1]; last = [event.clientX, event.clientY]
    if (!x && !y) return
    const distance = Math.max(1, camera.position.distanceTo(controls.target))
    camera.getWorldDirection(ahead)
    const yaw = Math.atan2(ahead.y, ahead.x) - x * .004, pitch = Math.max(-1.55, Math.min(1.55, Math.asin(Math.max(-1, Math.min(1, ahead.z))) - y * .004))
    ahead.set(Math.cos(yaw) * Math.cos(pitch), Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch))
    // Orbiting later turns around whatever is ahead now.
    controls.target.copy(camera.position).addScaledVector(ahead, distance); camera.lookAt(controls.target); options.draw()
  }
  const release = (event: PointerEvent) => { if (looking !== event.pointerId) return; looking = null; element.style.cursor = ''; if (element.hasPointerCapture(event.pointerId)) element.releasePointerCapture(event.pointerId) }
  const wheel = (event: WheelEvent) => {
    event.preventDefault()
    const amount = -Math.max(-1, Math.min(1, event.deltaY / 100))
    if (looking !== null) { factor = Math.max(.125, Math.min(16, factor * 2 ** Math.sign(amount))); options.onSpeed(factor); return }
    const distance = camera.position.distanceTo(controls.target), step = amount * Math.max(options.speed * .05, distance * .15)
    camera.getWorldDirection(ahead)
    // Never stall at the orbit point: past it, carry the point along.
    if (step > 0 && distance - step < options.speed * .1) shift(ahead.multiplyScalar(step))
    else { camera.position.addScaledVector(ahead, step); options.draw() }
  }
  const menu = (event: Event) => event.preventDefault()
  element.addEventListener('keydown', keydown); window.addEventListener('keyup', keyup); element.addEventListener('blur', stop); window.addEventListener('blur', stop)
  element.addEventListener('pointerdown', pointerdown); element.addEventListener('pointermove', pointermove); element.addEventListener('pointerup', release); element.addEventListener('pointercancel', release)
  element.addEventListener('wheel', wheel, { passive: false }); element.addEventListener('contextmenu', menu)
  return () => {
    stop(); element.style.cursor = ''
    element.removeEventListener('keydown', keydown); window.removeEventListener('keyup', keyup); element.removeEventListener('blur', stop); window.removeEventListener('blur', stop)
    element.removeEventListener('pointerdown', pointerdown); element.removeEventListener('pointermove', pointermove); element.removeEventListener('pointerup', release); element.removeEventListener('pointercancel', release)
    element.removeEventListener('wheel', wheel); element.removeEventListener('contextmenu', menu)
  }
}
