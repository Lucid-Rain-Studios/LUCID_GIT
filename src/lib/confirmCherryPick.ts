import { ipc } from '@/ipc'
import { useDialogStore } from '@/stores/dialogStore'

export async function confirmCherryPick(repoPath: string, hash: string, description?: string): Promise<boolean> {
  const [branch, files] = await Promise.all([ipc.currentBranch(repoPath), ipc.commitFiles(repoPath, hash)])
  const deleted = files.filter(file => file.status === 'D')
  const sample = [...deleted.slice(0, 5), ...files.filter(file => file.status !== 'D').slice(0, 5)]
  const detail = [
    description,
    `Source commit changes ${files.length} files, including ${deleted.length} deletions.`,
    sample.map(file => `${file.status}  ${file.oldPath ? `${file.oldPath} → ` : ''}${file.path}`).join('\n'),
    sample.length < files.length ? `+${files.length - sample.length} more files. Open the commit in History to review the full list.` : undefined,
  ].filter(Boolean).join('\n\n')

  const confirmed = await useDialogStore.getState().confirm({
    title: 'Cherry-pick commit',
    message: `Apply all changes from ${hash.slice(0, 8)} to ${branch}?`,
    detail,
    confirmLabel: 'Cherry-pick entire commit',
    danger: deleted.length > 0,
  })
  if (confirmed && await ipc.currentBranch(repoPath) !== branch) {
    throw new Error('The destination branch changed. Review the cherry-pick again.')
  }
  return confirmed
}
