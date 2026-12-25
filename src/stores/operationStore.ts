import { create } from 'zustand'
import { ipc, OperationStep } from '@/ipc'

interface OperationState {
  isRunning: boolean
  label: string
  steps: OperationStep[]
  latestStep: OperationStep | null
  autoStarted: boolean
  startedAt: number | null
  latestStepAt: number | null
  maxProgress: number
  feedback: { kind: 'success' | 'error'; text: string; details?: string } | null

  start: (label: string) => void
  updateStep: (step: OperationStep) => void
  finish: (error?: unknown) => void
  reset: () => void
  /** Wrap any async fn: sets label while running, clears on done/error. */
  run: <T>(label: string, fn: () => Promise<T>) => Promise<T>
}

// Operations shorter than this are not worth a desktop toast — the user
// almost certainly saw the inline progress and feedback.
const OPERATION_DESKTOP_NOTIFY_MIN_MS = 5_000
let autoFinishTimer: ReturnType<typeof setTimeout> | null = null
let feedbackTimer: ReturnType<typeof setTimeout> | null = null

// A batch unlock reports several steps for every file. Publishing each one
// re-rendered every progress view thousands of times, so running batch steps
// are collected and published together at most this often.
const BATCH_PUBLISH_MS = 100
const pendingSteps = new Map<string, OperationStep>()
let publishTimer: ReturnType<typeof setTimeout> | null = null
let lastPublishAt: number | null = null

const isFileStep = (step: OperationStep) => step.id.startsWith('unlock-batch-file-')
const canCoalesce = (step: OperationStep) => isFileStep(step) || (step.id === 'unlock-batch' && step.status === 'running')

function dropPending(): void {
  if (publishTimer) clearTimeout(publishTimer)
  publishTimer = null
  pendingSteps.clear()
}

function weightedProgress(operationLabel: string, step: OperationStep): number | undefined {
  const p = Math.max(0, Math.min(100, step.progress ?? 0))
  const id = step.id
  const label = operationLabel.toLowerCase()
  const isPush = label.includes('push') || label.includes('publish') || id.startsWith('push-') || id === 'lfs-up'
  const isPull = label.includes('pull') || id.startsWith('pull-') || id === 'lfs-down'

  if (isPush) {
    if (id === 'push-prepare') return 3
    if (id === 'push-scan') return 8
    if (id === 'push-connect') return 12
    if (id === 'enumerate') return 12 + p * 0.05
    if (id === 'count') return 17 + p * 0.10
    if (id === 'compress' || id === 'pack') return 27 + p * 0.23
    if (id === 'write') return 50 + p * 0.43
    if (id === 'lfs-up') return 12 + p * 0.81
    if (id === 'remote-count') return 94 + p * 0.02
    if (id === 'remote-zip') return 96 + p * 0.03
    if (id === 'unlock-batch') return 97 + p * 0.03
  }

  // Git percentages describe individual phases. A hook can still take minutes.
  if (isPull) return undefined

  return step.overallProgress ?? step.progress
}

function feedbackText(label: string, failed: boolean): string {
  const clean = label.replace(/[.…]+$/, '').trim() || 'Operation'
  return `${clean} ${failed ? 'failed' : 'complete'}`
}

function maybeNotifyOperationComplete(label: string, durationMs: number, error: unknown): void {
  if (durationMs < OPERATION_DESKTOP_NOTIFY_MIN_MS) return
  // Only toast when the user has alt-tabbed away — no point doubling up if
  // they're already looking at the inline progress UI.
  if (typeof document !== 'undefined' && document.hasFocus()) return

  const failed = error !== undefined
  ipc.notifyDesktop({
    event:  'operationComplete',
    title:  failed ? `${label} failed` : `${label} finished`,
    body:   failed
      ? (error instanceof Error ? error.message : String(error)).slice(0, 140)
      : 'Click to return to Lucid Git',
    urgent: failed,
  }).catch(() => {})
}

// Apply updates in arrival order with one copy of `steps` for the whole group.
function applySteps(state: OperationState, incoming: Iterable<OperationStep>): Partial<OperationState> {
  let batch = state.steps.find(item => item.id === 'unlock-batch')
  // An implicit operation must not inherit the last operation's peak.
  let peak = state.isRunning ? state.maxProgress : 0
  let latestStep = state.latestStep
  const updated = new Map<string, OperationStep>()
  for (const step of incoming) {
    // Per-file batch steps carry no totals. They stay in `steps` for file lists, but
    // the headline keeps the batch count and borrows only the current file name.
    const headline = isFileStep(step) && batch ? { ...batch, detail: step.detail } : step
    const calculated = weightedProgress(state.label, headline)
    const overallProgress = calculated === undefined ? undefined : Math.max(peak, Math.min(100, calculated))
    peak = overallProgress ?? peak
    const enriched = { ...step, overallProgress }
    if (step.id === 'unlock-batch') batch = enriched
    latestStep = headline === step ? enriched : { ...headline, overallProgress }
    updated.delete(step.id)
    updated.set(step.id, enriched)
  }
  return {
    steps: [...state.steps.filter(item => !updated.has(item.id)), ...updated.values()],
    latestStep,
    isRunning: true,
    autoStarted: state.autoStarted || !state.isRunning,
    startedAt: state.startedAt ?? Date.now(),
    latestStepAt: Date.now(),
    maxProgress: peak,
  }
}

export const useOperationStore = create<OperationState>((set, get) => {
  const publish = (...extra: OperationStep[]) => {
    const steps = [...pendingSteps.values(), ...extra]
    dropPending()
    lastPublishAt = Date.now()
    if (steps.length > 0) set(state => applySteps(state, steps))
  }

  return {
  isRunning: false,
  label: '',
  steps: [],
  latestStep: null,
  autoStarted: false,
  startedAt: null,
  latestStepAt: null,
  maxProgress: 0,
  feedback: null,

  start: (label) => {
    if (autoFinishTimer) clearTimeout(autoFinishTimer)
    if (feedbackTimer) clearTimeout(feedbackTimer)
    autoFinishTimer = null
    feedbackTimer = null
    dropPending()
    lastPublishAt = null
    set({ isRunning: true, label, steps: [], latestStep: null, autoStarted: false, startedAt: Date.now(), latestStepAt: null, maxProgress: 0, feedback: null })
  },

  updateStep: (step) => {
    if (canCoalesce(step)) {
      pendingSteps.delete(step.id)
      pendingSteps.set(step.id, step)
      const wait = lastPublishAt === null || !get().isRunning ? 0 : lastPublishAt + BATCH_PUBLISH_MS - Date.now()
      if (wait <= 0) publish()
      else publishTimer ??= setTimeout(() => publish(), wait)
      return
    }
    // Collected steps arrived first, so they are applied first.
    publish(step)
    // Lock actions can originate from lightweight context menus that do not
    // explicitly call operationStore.run(). Let their progress appear anyway,
    // then clear it shortly after the terminal update.
    // One finished file does not end its batch; the batch step does, and it
    // never takes the collected path above.
    if ((step.status === 'done' || step.status === 'error') && get().autoStarted) {
      if (autoFinishTimer) clearTimeout(autoFinishTimer)
      autoFinishTimer = setTimeout(() => get().finish(step.status === 'error' ? (step.detail ?? step.label) : undefined), 650)
    }
  },

  finish: (error) => {
    if (autoFinishTimer) clearTimeout(autoFinishTimer)
    if (feedbackTimer) clearTimeout(feedbackTimer)
    autoFinishTimer = null
    // The last files of a batch must not stay "Unlocking…" in a list.
    if (pendingSteps.size > 0) publish()
    const state = get()
    const effectiveError = error ?? (state.latestStep?.status === 'error' ? (state.latestStep.detail ?? state.latestStep.label) : undefined)
    const failed = effectiveError !== undefined
    set({
      isRunning: false, latestStep: null, autoStarted: false, startedAt: null, latestStepAt: null,
      feedback: { kind: failed ? 'error' : 'success', text: feedbackText(state.label, failed), details: failed ? (effectiveError instanceof Error ? effectiveError.message : String(effectiveError)) : undefined },
    })
    feedbackTimer = setTimeout(() => set({ feedback: null }), failed ? 10_000 : 2_000)
  },

  reset: () => { dropPending(); lastPublishAt = null; set({ isRunning: false, label: '', steps: [], latestStep: null, autoStarted: false, startedAt: null, latestStepAt: null, maxProgress: 0, feedback: null }) },

  run: async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    get().start(label)
    const startedAt = Date.now()
    // Pause background auto-fetch (ForecastService) so it doesn't race with
    // the user-driven operation we're about to run. Refcounted in the main
    // process, so nested run() calls remain safe.
    ipc.forecastPause().catch(() => {})
    try {
      const result = await fn()
      maybeNotifyOperationComplete(label, Date.now() - startedAt, undefined)
      get().finish()
      return result
    } catch (err) {
      maybeNotifyOperationComplete(label, Date.now() - startedAt, err)
      get().finish(err)
      throw err
    } finally {
      ipc.forecastResume().catch(() => {})
    }
  },
  }
})
