import type { Profiler, Session } from 'node:inspector'

// Sample locally, without opening a debug port. Discard healthy windows and
// keep only a few source locations from the interval spanning a delayed tick.
function summarize(profile: Profiler.Profile, windowMs: number): string {
  const { samples = [], timeDeltas = [], nodes } = profile
  const counts = new Map<number, number>()
  let elapsed = 0
  for (let i = samples.length - 1; i >= 0 && elapsed < windowMs * 1000; i--) {
    counts.set(samples[i], (counts.get(samples[i]) ?? 0) + 1)
    elapsed += timeDeltas[i] ?? 10000
  }
  const byId = new Map(nodes.map(node => [node.id, node.callFrame]))
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([id, count]) => {
    const frame = byId.get(id)
    if (!frame) return count + ' unknown'
    const file = frame.url.split(/[?#]/)[0].split(/[\\/]/).pop() ?? ''
    const name = /^[\w.$ ()-]{1,80}$/.test(frame.functionName) ? frame.functionName : 'anonymous'
    const location = /^[\w.-]+\.[cm]?js$/.test(file) ? ' @ ' + file + ':' + (frame.lineNumber + 1) : ''
    return count + ' ' + name + location
  }).join(', ')
}

export class StallProfiler {
  private session?: Session
  private started = 0
  private stopping = false
  constructor(private report: (message: string) => void) {}

  start() {
    try {
      // Some packaged runtimes omit the inspector. Keep lag detection usable.
      // A static import would stop those builds from starting at all.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const session: Session = new (require('node:inspector').Session)()
      session.connect()
      this.session = session
      session.post('Profiler.enable', error => {
        if (session !== this.session) return
        if (error) return this.disable()
        session.post('Profiler.setSamplingInterval', { interval: 10000 }, err => {
          if (session !== this.session) return
          if (err) return this.disable()
          this.begin(session)
        })
      })
    } catch { this.disable() }
  }

  private begin(session: Session) {
    session.post('Profiler.start', error => {
      if (session !== this.session) return
      if (error) return this.disable()
      this.started = performance.now()
      this.stopping = false
    })
  }

  tick(stallWindowMs: number) {
    const session = this.session
    if (!session || !this.started || this.stopping) return
    if (!stallWindowMs && performance.now() - this.started < 30000) return
    this.stopping = true
    session.post('Profiler.stop', (error, result) => {
      if (session !== this.session) return
      if (error || !result?.profile) return this.disable()
      this.begin(session)
      if (stallWindowMs) this.report('CPU samples during delayed tick: ' +
        (summarize(result.profile, stallWindowMs) || 'no samples'))
    })
  }

  private disable() {
    this.stop()
    this.report('CPU sampling unavailable; event-loop delay monitoring remains active')
  }

  stop() {
    const session = this.session
    this.session = undefined
    this.started = 0
    this.stopping = false
    session?.disconnect()
  }
}
