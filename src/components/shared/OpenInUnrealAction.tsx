import React from 'react'
import { ipc } from '@/ipc'
import { AppRightSelectionItem } from '@/components/ui/AppRightSelectionOptions'
import { useDialogStore } from '@/stores/dialogStore'
import { useFeatureStore } from '@/stores/featureStore'
import { useRepoStore } from '@/stores/repoStore'
import { useStatusToastStore } from '@/stores/statusToastStore'

/** Opens the working-copy asset in the Unreal Editor that already has this project open. */
export function OpenInUnrealAction({ repoPath, filePath, onClose }: { repoPath: string; filePath: string; onClose(): void }) {
  const project = useRepoStore(state => state.unrealProject)
  const hidden = useFeatureStore(state => state.unreal === 'hide')
  if (!project || hidden) return null
  const open = async () => {
    onClose()
    const name = filePath.split(/[\\/]/).pop()
    const toasts = useStatusToastStore.getState()
    const toast = toasts.show(`Opening ${name} in Unreal Editor…`)
    try {
      await ipc.ueOpenInEditor(repoPath, filePath)
    } catch (error) {
      toasts.remove(toast)
      const message = error instanceof Error ? error.message : String(error)
      await useDialogStore.getState().alert({ title: 'Could not open in Unreal Editor', message })
    }
  }
  return <AppRightSelectionItem label="Open in Unreal Editor" title="Open the current working copy in the Unreal Editor you already have running." onClick={() => { void open() }} />
}
