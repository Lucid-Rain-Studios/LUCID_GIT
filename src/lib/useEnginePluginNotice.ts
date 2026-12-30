import { useEffect, useRef } from 'react'
import { ipc } from '@/ipc'
import { useEnginePluginStore } from '@/stores/enginePluginStore'
import { useRepoStore } from '@/stores/repoStore'
import { useStatusToastStore } from '@/stores/statusToastStore'

const seenKey = (repoPath: string) => `lg-engine-plugins-seen:${repoPath}`

let notice = 0

/** Remember which published plugins were looked at, so they are announced only until then. */
export function markEnginePluginsSeen(repoPath: string, offered: string): void {
  try { localStorage.setItem(seenKey(repoPath), offered) } catch { /* the notice shows again next time */ }
  useStatusToastStore.getState().remove(notice)
}

/** Tell members when a pull brought plugins they have not looked at yet. */
export function useEnginePluginNotice(repoPath: string | null, openTools: () => void): void {
  const syncTick = useRepoStore(s => s.syncTick)
  const announced = useRef('')
  const open = useRef(openTools)
  open.current = openTools

  useEffect(() => {
    if (!repoPath) return
    let current = true
    ipc.uePluginsOffered(repoPath).then(offered => {
      const id = `${repoPath}\0${offered}`
      if (!current || !offered || announced.current === id || localStorage.getItem(seenKey(repoPath)) === offered) return
      announced.current = id
      notice = useStatusToastStore.getState().show('Your team published Unreal Engine plugins for this project.', {
        durationMs: 15_000,
        action: { label: 'View', onClick: () => { useEnginePluginStore.setState({ openRequested: true }); open.current() } },
      })
    }).catch(() => { /* Engine Plugins explains an unreadable file */ })
    return () => { current = false }
  }, [repoPath, syncTick])
}
