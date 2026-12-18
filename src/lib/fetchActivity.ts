import { useSyncExternalStore } from 'react'
import type { OperationStep, RecoveryGitTask } from '@/ipc'

export interface FetchActivity {
  task?: Pick<RecoveryGitTask, 'pid' | 'startedAt'>
  step?: OperationStep
}
interface Flight extends FetchActivity {
  started: number
  lastUpdate: number
  request: Promise<void>
}

const flights = new Map<string, Flight>()
const listeners = new Set<() => void>()
const keyFor = (repo: string) => /^[a-z]:[\\/]|^\\\\/i.test(repo)
  ? repo.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : repo
const notify = () => listeners.forEach(fn => fn())
function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
export function currentFetch(repo: string | null) {
  return repo ? flights.get(keyFor(repo)) : undefined
}
export function useFetchBusy(repo: string | null) {
  return useSyncExternalStore(subscribe, () => !!currentFetch(repo))
}
export function useFetchActivity(repo: string | null) {
  return useSyncExternalStore(subscribe, () => currentFetch(repo))
}

export function runFetch(repo: string, start: (update: (data: FetchActivity) => void) => Promise<void>) {
  const key = keyFor(repo)
  const existing = flights.get(key)
  if (existing) return existing.request
  const started = Date.now()
  const update = (data: FetchActivity) => {
    const flight = flights.get(key)
    if (!flight || flight.request !== request) return
    flights.set(key, { ...flight, ...data, lastUpdate: Date.now() })
    notify()
  }
  const request: Promise<void> = Promise.resolve().then(() => start(update)).finally(() => {
    flights.delete(key)
    notify()
  })
  flights.set(key, { started, lastUpdate: started, request })
  notify()
  return request
}
