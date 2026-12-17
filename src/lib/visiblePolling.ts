/**
 * Run `run` every `intervalMs` while the window is visible. Ticks that fall
 * while it is hidden or minimized are skipped, and one runs as soon as it
 * returns if a tick was missed, so the display is current when someone looks.
 */
export function pollWhileVisible(run: () => void, intervalMs: number, initial = false): () => void {
  let last = initial ? -Infinity : Date.now()
  const tick = () => {
    if (document.hidden) return
    last = Date.now()
    run()
  }
  if (initial) tick()
  const timer = setInterval(tick, intervalMs)
  const onVisible = () => { if (!document.hidden && Date.now() - last >= intervalMs) tick() }
  document.addEventListener('visibilitychange', onVisible)
  return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisible) }
}

export function whenVisible(run: () => void): () => void {
  if (typeof document === 'undefined' || !document.hidden) {
    run()
    return () => {}
  }
  const stop = () => document.removeEventListener('visibilitychange', resume)
  const resume = () => {
    if (document.hidden) return
    stop()
    run()
  }
  document.addEventListener('visibilitychange', resume)
  return stop
}
