import { create } from 'zustand'
import { ipc } from '@/ipc'

/** Same event the settings screens broadcast after saving. */
const SETTINGS_CHANGED_EVENT = 'lucid-git:settings-changed'

interface FeatureState {
  unreal: 'auto' | 'show' | 'hide'
  load: () => Promise<void>
}

/** Renderer view of the "Unreal Engine tools" visibility setting. */
export const useFeatureStore = create<FeatureState>(set => ({
  unreal: 'auto',
  load: async () => {
    try { set({ unreal: (await ipc.settingsGet())?.featureVisibility?.unreal ?? 'auto' }) } catch { /* keep the current value */ }
  },
}))

if (typeof window !== 'undefined') {
  window.addEventListener(SETTINGS_CHANGED_EVENT, () => { void useFeatureStore.getState().load() })
  void useFeatureStore.getState().load()
}
