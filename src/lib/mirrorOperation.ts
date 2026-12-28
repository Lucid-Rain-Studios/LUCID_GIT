import { ipc } from '@/ipc'
import { useOperationStore } from '@/stores/operationStore'

const STEP_INTERVAL_MS = 100

/** Send this window's operation to the main window's loading bar. Returns a stop function. */
export function mirrorOperationToMainWindow(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const send = () => {
    clearTimeout(timer)
    timer = undefined
    const { isRunning, label, latestStep, startedAt, feedback } = useOperationStore.getState()
    void ipc.reportMergeWindowOperation({ isRunning, label, latestStep, startedAt, feedback }).catch(() => {})
  }
  const unsubscribe = useOperationStore.subscribe((state, previous) => {
    // Start, finish and result go at once; repeated steps are limited.
    if (state.isRunning !== previous.isRunning || state.label !== previous.label || state.feedback !== previous.feedback) send()
    else timer ??= setTimeout(send, STEP_INTERVAL_MS)
  })
  return () => { clearTimeout(timer); unsubscribe() }
}
