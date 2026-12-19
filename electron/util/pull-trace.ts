import { StringDecoder } from 'node:string_decoder'
import type { ProgressCallback } from './dugite-exec'
import { logService } from '../services/LogService'

const hooks = new Set(['pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-merge', 'post-commit', 'post-checkout', 'reference-transaction'])
const commands = new Set(['fetch', 'merge', 'rebase', 'maintenance', 'gc', 'submodule', 'pack-objects', 'index-pack', 'unpack-objects', 'remote-https', 'upload-pack'])
const slowMs = 5000

// Consume Trace2 in memory. Never forward JSON, arbitrary command names,
// arguments, URLs, or hook output into the timing report.
export class PullTrace {
  private readonly decoder = new StringDecoder('utf8')
  private pending = ''
  private active = new Map<string, { name: string; hook: boolean; timer?: NodeJS.Timeout }>()
  private totals = new Map<string, { count: number; totalMs: number; longestMs: number }>()
  private finishedFetch = false
  private closed = false
  constructor(private progress?: ProgressCallback) {}

  private phase(id: string, label: string) {
    this.progress?.({ id: 'pull-' + id, label, status: 'running' })
  }

  private event(line: string) {
    try {
      const e = JSON.parse(line)
      if (typeof e.sid !== 'string' || !Number.isInteger(e.child_id)) return
      const key = e.sid + ':' + e.child_id
      if (e.event === 'child_start') {
        const hook = e.child_class === 'hook'
        const cmd = e.argv?.[0] === 'git' ? e.argv[1] : e.argv?.[0]
        const name = hook ? (hooks.has(e.hook_name) ? e.hook_name : 'hook')
          : commands.has(cmd) ? cmd : cmd === 'git-lfs filter-process' ? 'lfs-filter' : 'other'
        const child: { name: string; hook: boolean; timer?: NodeJS.Timeout } = { name, hook }
        this.active.set(key, child)
        if (hook) {
          this.phase('hook', 'Running Git hook · ' + name)
          child.timer = setTimeout(() => {
            logService.warn('git.pull.hook', name + ' still running after 5s')
            this.phase('hook', 'Still running Git hook · ' + name)
          }, slowMs)
          child.timer.unref()
        } else if (name === 'fetch') this.phase('fetch', 'Fetching remote updates')
        else if (name === 'merge') {
          this.finishedFetch = true
          this.phase('merge', 'Merging and updating files')
        }
        else if (name === 'rebase') this.phase('rebase', 'Rebasing local commits')
      } else if (e.event === 'child_exit') {
        const child = this.active.get(key)
        if (!child) return
        this.active.delete(key)
        clearTimeout(child.timer)
        const ms = Math.round(e.t_rel * 1000)
        if (!Number.isFinite(ms) || ms < 0) return
        const { name, hook } = child
        const total = this.totals.get(name) ?? { count: 0, totalMs: 0, longestMs: 0 }
        total.count++
        total.totalMs += ms
        total.longestMs = Math.max(total.longestMs, ms)
        this.totals.set(name, total)
        if (hook || ms >= slowMs) logService.info('git.pull.child', name + ' pid=' + Number(e.pid) + ' took ' + ms + 'ms (exit ' + Number(e.code) + ')')
        if (hook) this.phase('finishing', 'Continuing pull')
        if (name === 'fetch' && e.code === 0) this.fetched()
      }
    } catch { /* A truncated diagnostic must never interrupt Git. */ }
  }

  fetched() {
    if (this.finishedFetch) return
    this.finishedFetch = true
    this.phase('fetched', 'Fetch complete · integrating changes')
  }

  headUpdated() {
    if (![...this.active.values()].some(child => child.hook)) this.phase('head', 'HEAD updated · finishing pull')
  }

  stderr(chunk?: Buffer) {
    const text = this.pending + (chunk ? this.decoder.write(chunk) : this.decoder.end())
    const lines = text.split(/(?<=[\r\n])/)
    this.pending = chunk && !/[\r\n]$/.test(text) ? lines.pop() ?? '' : ''
    let clean = ''
    for (const line of lines) {
      const at = line.indexOf('{"event":')
      if (at < 0) clean += line
      else {
        clean += line.slice(0, at)
        if (line.startsWith('{"event":"child_', at)) this.event(line.slice(at))
      }
    }
    return clean
  }

  close() {
    if (this.closed) return
    this.closed = true
    for (const child of this.active.values()) clearTimeout(child.timer)
    this.active.clear()
    if (this.totals.size) logService.info('git.pull.timings', JSON.stringify(Object.fromEntries(this.totals)))
  }
}
