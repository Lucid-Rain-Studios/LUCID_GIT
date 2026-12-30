import { create } from 'zustand'
import { ipc } from '@/ipc'
import { useStatusToastStore } from '@/stores/statusToastStore'
import type { EnginePluginInstallResult, EnginePluginPlan, EnginePluginProgress, PublishResult } from '../../electron/enginePluginTypes'

export interface EnginePluginTask {
  kind: 'publish' | 'check' | 'install'
  repoPath: string
  fileId: string
  progress: EnginePluginProgress | null
  cancelling: boolean
  /** When the current phase began, for the time estimate. */
  phaseStartedAt: number
}

interface EnginePluginStore {
  /** One operation at a time; it keeps running when the panel closes. */
  task: EnginePluginTask | null
  plan: (EnginePluginPlan & { repoPath: string }) | null
  outcome: { repoPath: string; error?: string; cancelled?: boolean; published?: PublishResult; installed?: EnginePluginInstallResult } | null
  /** How many plugin panels are on screen; results are announced elsewhere when there are none. */
  viewers: number
  /** Set by a notice's View button until Tools has opened Engine Plugins. */
  openRequested: boolean
  check: (repoPath: string, fileId: string) => Promise<void>
  publish: (repoPath: string, fileId: string) => Promise<void>
  install: (repoPath: string, fileId: string, names: string[]) => Promise<void>
  cancel: () => void
}

const announce = (title: string, detail: string, failed: boolean) => {
  if (!useEnginePluginStore.getState().viewers) useStatusToastStore.getState().show(`${title}. ${detail}`, { durationMs: 10_000 })
  if (!document.hasFocus()) void ipc.notifyDesktop({ event: 'operationComplete', title, body: detail.slice(0, 140), urgent: failed }).catch(() => {})
}

export const useEnginePluginStore = create<EnginePluginStore>((set, get) => {
  const run = async (kind: EnginePluginTask['kind'], repoPath: string, fileId: string, work: () => Promise<Partial<EnginePluginStore>>) => {
    if (get().task) return
    set({ task: { kind, repoPath, fileId, progress: null, cancelling: false, phaseStartedAt: Date.now() }, ...(kind === 'check' ? {} : { outcome: null }) })
    const stop = ipc.onEnginePluginsProgress(progress => set(state => ({ task: state.task && { ...state.task, progress, phaseStartedAt: state.task.progress?.phase === progress.phase ? state.task.phaseStartedAt : Date.now() } })))
    try { set(await work()) } catch (error) {
      const text = String(error).replace(/^(?:Error:\s*)+/, '')
      const cancelled = /Engine plugin update cancelled\.?\s*$/.test(text)
      set({ outcome: cancelled ? { repoPath, cancelled } : { repoPath, error: text } })
      if (!cancelled && kind !== 'check') announce(kind === 'install' ? 'Engine plugin update failed' : 'Publishing engine plugins failed', text, true)
    } finally { stop(); set({ task: null }) }
  }
  const loadPlan = async (repoPath: string, fileId: string) => {
    set({ plan: null })
    return { plan: { ...await ipc.uePluginsCheck(repoPath, fileId), repoPath } }
  }

  return {
    task: null,
    plan: null,
    outcome: null,
    viewers: 0,
    openRequested: false,
    check: (repoPath, fileId) => run('check', repoPath, fileId, () => loadPlan(repoPath, fileId)),
    publish: (repoPath, fileId) => run('publish', repoPath, fileId, async () => {
      const published = await ipc.uePluginsPublish(repoPath, fileId)
      announce('Engine plugins published', 'Commit and push .lucid-git/engine-plugins.json to share them.', false)
      return { plan: null, outcome: { repoPath, published } }
    }),
    install: async (repoPath, fileId, names) => {
      const token = get().plan?.token
      if (!token || get().task) return
      let done = false
      await run('install', repoPath, fileId, async () => {
        const installed = await ipc.uePluginsInstall(repoPath, { fileId, token, names })
        done = true
        announce('Engine plugins updated', 'Open Unreal Editor to load them.', false)
        return { plan: null, outcome: { repoPath, installed } }
      })
      if (done) await get().check(repoPath, fileId)
    },
    cancel: () => {
      const task = get().task
      if (!task || task.cancelling) return
      set({ task: { ...task, cancelling: true } })
      void ipc.uePluginsCancel()
    },
  }
})
