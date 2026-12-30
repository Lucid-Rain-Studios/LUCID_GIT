import { useEffect, useState } from 'react'
import { ipc, PullRequest } from '@/ipc'
import { useAuthStore } from '@/stores/authStore'
import { usePerformanceStore } from '@/stores/performanceStore'
import { useRepoStore } from '@/stores/repoStore'
import { pollWhileVisible } from '@/lib/visiblePolling'

const NO_PRS: PullRequest[] = []

/** Finds the open PR whose source is `branch` in `ghSlug` itself, not a same-named fork branch. */
export function findBranchPR(prs: PullRequest[], ghSlug: string | null, branch: string | null | undefined): PullRequest | null {
  if (!ghSlug || !branch) return null
  const head = branch.replace(/^refs\/heads\//, '').replace(/^origin\//, '')
  return prs.find(pr => pr.headBranch === head && pr.headRepo?.toLowerCase() === ghSlug.toLowerCase()) ?? null
}

/**
 * Open PRs of a GitHub repository, kept current while the window is visible.
 * The main process caches and deduplicates the request, so several callers
 * cost no extra GitHub traffic. A failed refresh keeps the last known list.
 */
export function useOpenPRs(ghSlug: string | null): PullRequest[] {
  const prTick = useRepoStore(s => s.prTick)
  const syncTick = useRepoStore(s => s.syncTick)
  const accountId = useAuthStore(s => s.currentAccountId)
  const pollMs = usePerformanceStore(s => s.settings.panelPollSeconds) * 1000
  const key = ghSlug ? JSON.stringify([ghSlug, accountId]) : null
  const [loaded, setLoaded] = useState<{ key: string; prs: PullRequest[] } | null>(null)

  useEffect(() => {
    if (!ghSlug || !key) return
    let current = true
    const [owner, repo] = ghSlug.split('/')
    const stop = pollWhileVisible(() => {
      ipc.githubListPRs({ owner, repo })
        .then(prs => { if (current) setLoaded({ key, prs }) })
        .catch(() => {})
    }, pollMs, true)
    return () => { current = false; stop() }
  }, [ghSlug, key, prTick, syncTick, pollMs])

  return loaded && loaded.key === key ? loaded.prs : NO_PRS
}
