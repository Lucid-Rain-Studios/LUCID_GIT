import { create } from 'zustand'
import { ipc, FileStatus, BranchInfo, UEProject } from '@/ipc'
import { useOperationStore } from './operationStore'

const RECENT_REPOS_KEY = 'lucid-git:recent-repos'
const MAX_RECENT = 10
let repoGeneration = 0
let statusRequest = 0
let branchRequest = 0
let unrealRequest = 0
let workingTreeRefresh: { generation: number; promise: Promise<void> } | null = null
let silentRefreshInFlight: { generation: number; promise: Promise<void> } | null = null
let watcherFollowup: { generation: number; contentOnly: boolean; promise: Promise<void> } | null = null
export const repoSessionVersion = () => repoGeneration

// A refresh that finds nothing new must not hand consumers a new array: every
// changes list, tree and effect keyed on fileStatus would otherwise re-run.
function keepStatus(prev: FileStatus[], next: FileStatus[]): FileStatus[] {
  if (prev.length !== next.length) return next
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i], b = next[i]
    if (a === b) continue
    if (typeof a !== 'object' || typeof b !== 'object' || !a || !b || a.path !== b.path || a.indexStatus !== b.indexStatus || a.workingStatus !== b.workingStatus || a.originalPath !== b.originalPath) return next
  }
  return prev
}

function keepBranches(prev: BranchInfo[], next: BranchInfo[]): BranchInfo[] {
  if (prev.length !== next.length) return next
  return prev.every((a, i) => {
    const b = next[i]
    return a === b || (a.name === b.name && a.displayName === b.displayName && a.current === b.current &&
      a.tipHash === b.tipHash && a.upstream === b.upstream && a.ahead === b.ahead && a.behind === b.behind &&
      a.isRemote === b.isRemote && a.remoteName === b.remoteName && a.hasLocal === b.hasLocal)
  }) ? prev : next
}

function loadRecentRepos(): string[] {
  try { return JSON.parse(localStorage.getItem(RECENT_REPOS_KEY) ?? '[]') } catch { return [] }
}

function saveRecentRepos(paths: string[]) {
  localStorage.setItem(RECENT_REPOS_KEY, JSON.stringify(paths))
}

function repoPathKey(path: string): string {
  const key = path.replace(/\\/g, '/').replace(/\/+$/, '')
  return /^[a-z]:\//i.test(key) || key.startsWith('//') ? key.toLowerCase() : key
}

interface RepoState {
  unrealProject: UEProject | null
  unrealDetecting: boolean
  refreshUnrealProject: () => Promise<void>
  repoPath: string | null
  currentBranch: string
  branches: BranchInfo[]
  fileStatus: FileStatus[]
  isLoading: boolean
  isSilentRefreshing: boolean
  error: string | null
  recentRepos: string[]
  syncTick: number
  historyTick: number  // bumped when commit history may have changed (fetch, pull, push, checkout, merges, commits)
  statusTick: number   // bumped on every silent status refresh, even when keepStatus returns the same array
  prTick: number       // bumped when PR list may have changed (create, merge, close)
  bumpSyncTick: (branchesRefreshed?: boolean) => void
  bumpHistoryTick: () => void
  bumpPrTick: () => void

  openRepo: (path: string) => Promise<void>
  refreshStatus: () => Promise<void>
  refreshWorkingTree: (expectedRepo: string) => Promise<void>
  silentRefresh: (contentOnly?: boolean) => Promise<void>
  loadBranches: () => Promise<void>
  checkout: (branch: string) => Promise<void>
  clearRepo: () => void
  setError: (error: string | null) => void
  addRecentRepo: (path: string) => void
  removeRecentRepo: (path: string) => void
}

export const useRepoStore = create<RepoState>((set, get) => ({
  unrealProject: null,
  unrealDetecting: false,
  refreshUnrealProject: async () => {
    const { repoPath } = get()
    if (!repoPath) return
    const generation = repoGeneration, request = ++unrealRequest
    set({ unrealDetecting: true })
    const project = await window.lucidGit.ueDetect(repoPath).catch(() => null)
    if (generation === repoGeneration && get().repoPath === repoPath && request === unrealRequest) {
      set({ unrealProject: project, unrealDetecting: false })
    }
  },
  repoPath: null,
  currentBranch: '',
  branches: [],
  fileStatus: [],
  isLoading: false,
  isSilentRefreshing: false,
  error: null,
  recentRepos: loadRecentRepos(),
  syncTick: 0,
  historyTick: 0,
  statusTick: 0,
  prTick: 0,

  openRepo: async (path: string) => {
    const selectedPath = path
    const generation = ++repoGeneration
    const request = ++statusRequest
    const branchesRequest = ++branchRequest
    const current = () => repoGeneration === generation && get().repoPath === path && statusRequest === request
    set({ isLoading: true, unrealDetecting: false, error: null })
    try {
      path = await window.lucidGit.repoRoot(path)
    } catch (error) {
      if (repoGeneration === generation) set({ isLoading: false, error: String(error) })
      return
    }
    if (repoGeneration !== generation) return
    set({ repoPath: path, unrealProject: null, fileStatus: [], currentBranch: '', branches: [], isLoading: true, isSilentRefreshing: false, error: null })
    void get().refreshUnrealProject()
    // Repair saved subfolder entries as they are reopened; persist only roots.
    const recent = [path, ...get().recentRepos.filter(p => repoPathKey(p) !== repoPathKey(selectedPath) && repoPathKey(p) !== repoPathKey(path))].slice(0, MAX_RECENT)
    saveRecentRepos(recent)
    set({ recentRepos: recent })
    const op = useOperationStore.getState()
    try {
      await op.run('Opening repository…', async () => {
        // Hydrate shell immediately so large repos don't appear frozen while
        // expensive git status/branch scans are still running.
        if (!current()) return

        const branchPromise = window.lucidGit.currentBranch(path)
        const statusPromise = window.lucidGit.status(path)
        const branchesPromise = window.lucidGit.branchList(path)

        let branchError: unknown
        const branch = await branchPromise.catch(error => { branchError = error; return 'unknown' })
        if (current() && statusRequest === request) set({ currentBranch: branch ?? 'unknown' })

        const [statusRes, branchesRes] = await Promise.allSettled([statusPromise, branchesPromise])

        if (!current() || statusRequest !== request) return
        set({
          fileStatus: statusRes.status === 'fulfilled' ? (statusRes.value ?? []) : [],
          ...(branchRequest === branchesRequest ? { branches: branchesRes.status === 'fulfilled' ? (branchesRes.value ?? []) : [] } : {}),
          error: [...(branchError ? [String(branchError)] : []), ...[statusRes, branchesRes].filter(r => r.status === 'rejected').map(r => String((r as PromiseRejectedResult).reason))].join('; ') || null,
        })
      })
    } catch (err) {
      if (current()) set({ error: err instanceof Error ? err.message : 'Failed to open repository' })
    } finally {
      if (current()) set({ isLoading: false })
    }
  },

  refreshStatus: async () => {
    const { repoPath } = get()
    if (!repoPath) return
    const generation = repoGeneration
    const request = ++statusRequest
    const branchesRequest = ++branchRequest
    const current = () => generation === repoGeneration && get().repoPath === repoPath && request === statusRequest
    set({ isLoading: true })
    void get().refreshUnrealProject()
    const op = useOperationStore.getState()
    try {
      await op.run('Refreshing…', async () => {
        // Settled, not all: these three are independent, and a slow branch
        // list must not throw away a file status that arrived fine. Batching
        // them with Promise.all meant one failure showed the user a stale
        // changes list with nothing to explain it. Each IPC rejection is
        // already logged by the ipc proxy, so a partial refresh is
        // diagnosable in Bug Logs.
        if (!current()) return
        const [statusR, branchR, branchesR] = await Promise.allSettled([
          window.lucidGit.status(repoPath, true),
          window.lucidGit.currentBranch(repoPath),
          window.lucidGit.branchList(repoPath),
        ])
        if (!current()) return
        if (statusR.status   === 'fulfilled') set(s => ({ fileStatus: keepStatus(s.fileStatus, statusR.value ?? []), statusTick: s.statusTick + 1 }))
        if (branchR.status   === 'fulfilled') set({ currentBranch: branchR.value ?? '' })
        if (branchRequest === branchesRequest && branchesR.status === 'fulfilled') set(s => ({ branches: keepBranches(s.branches, branchesR.value ?? []) }))
        set({ error: [statusR, branchR, branchesR].filter(r => r.status === 'rejected').map(r => String((r as PromiseRejectedResult).reason)).join('; ') || null })
      })
    } catch (error) {
      if (current()) set({ error: String(error) })
    } finally {
      if (current()) set({ isLoading: false })
    }
  },

  // Stash operations do not move HEAD or branch tips. Refresh file revisions
  // without waking history/sync consumers or scanning for Unreal projects.
  refreshWorkingTree: async (expectedRepo: string) => {
    const { repoPath } = get()
    if (!repoPath || repoPath !== expectedRepo) return
    const generation = repoGeneration, request = ++statusRequest
    const current = () => generation === repoGeneration && get().repoPath === repoPath && request === statusRequest
    const promise = (async () => {
      try {
        const files = await window.lucidGit.status(repoPath, true)
        if (!current()) return
        const projectFile = (file: FileStatus) => /\.uproject$/i.test(file.path) || /\.uproject$/i.test(file.originalPath ?? '')
        const projectChanged = get().fileStatus.some(projectFile) || files.some(projectFile)
        set(s => ({ fileStatus: keepStatus(s.fileStatus, files), statusTick: s.statusTick + 1, error: null }))
        if (projectChanged) void get().refreshUnrealProject()
      } catch (error) {
        if (current()) set({ error: String(error) })
      } finally {
        if (current()) set({ isLoading: false })
      }
    })()
    const refresh = { generation, promise }
    workingTreeRefresh = refresh
    try { await promise }
    finally { if (workingTreeRefresh === refresh) workingTreeRefresh = null }
  },

  silentRefresh: async (contentOnly = false) => {
    const { repoPath, isLoading } = get()
    if (!repoPath) return
    // Collapse watcher bursts during any status refresh into one follow-up. An
    // event can describe an external edit after the scan started, so never
    // discard it or satisfy it with that earlier scan.
    if (isLoading || workingTreeRefresh?.generation === repoGeneration || silentRefreshInFlight?.generation === repoGeneration) {
      const generation = repoGeneration
      if (watcherFollowup?.generation === generation) {
        watcherFollowup.contentOnly &&= contentOnly
        return watcherFollowup.promise
      }
      const promise = (async () => {
        // A second stash can finish while an older watcher scan is draining.
        // Wait for the latest scans too, then refresh once for the whole burst.
        while (generation === repoGeneration) {
          if (get().isLoading) {
            await new Promise<void>(resolve => {
              const stop = useRepoStore.subscribe(state => {
                if (!state.isLoading || generation !== repoGeneration) { stop(); resolve() }
              })
            })
            continue
          }
          const working = workingTreeRefresh?.generation === generation ? workingTreeRefresh : null
          const silent = silentRefreshInFlight?.generation === generation ? silentRefreshInFlight : null
          if (!working && !silent) break
          if (working) await working.promise
          if (silent) await silent.promise
        }
        if (generation === repoGeneration && get().repoPath === repoPath) {
          const onlyAssets = watcherFollowup?.contentOnly
          watcherFollowup = null
          await get().silentRefresh(onlyAssets)
        }
      })()
      const followup = { generation, promise, contentOnly }
      watcherFollowup = followup
      try { await promise }
      finally { if (watcherFollowup === followup) watcherFollowup = null }
      return
    }
    const generation = repoGeneration
    const request = ++statusRequest
    if (!contentOnly) {
      set({ isSilentRefreshing: true })
      void get().refreshUnrealProject()
    }
    const promise = (async () => {
      try {
        const [statusR, branchR] = await Promise.allSettled([
          window.lucidGit.status(repoPath, true, true),
          contentOnly ? Promise.resolve(null) : window.lucidGit.currentBranch(repoPath),
        ])
        // Only write if no explicit refresh started while we were waiting
        if (repoGeneration === generation && get().repoPath === repoPath && statusRequest === request && !get().isLoading) {
          set(s => ({
            ...(statusR.status === 'fulfilled' ? { fileStatus: keepStatus(s.fileStatus, statusR.value ?? []), statusTick: s.statusTick + 1 } : {}),
            ...(!contentOnly && branchR.status === 'fulfilled' ? { currentBranch: branchR.value ?? '' } : {}),
            error: [statusR, branchR].filter(r => r.status === 'rejected').map(r => String((r as PromiseRejectedResult).reason)).join('; ') || (contentOnly ? s.error : null),
          }))
        }
      } catch { /* ignore */ }
      finally { if (!contentOnly && generation === repoGeneration && get().repoPath === repoPath) set({ isSilentRefreshing: false }) }
    })()
    const refresh = { generation, promise }
    silentRefreshInFlight = refresh
    try { await promise }
    finally { if (silentRefreshInFlight === refresh) silentRefreshInFlight = null }
  },

  loadBranches: async () => {
    const { repoPath } = get()
    if (!repoPath) return
    const generation = repoGeneration
    const request = ++branchRequest
    const branches = await window.lucidGit.branchList(repoPath).catch(error => {
      if (generation === repoGeneration && request === branchRequest) set({ error: String(error) })
      return null
    })
    if (generation === repoGeneration && repoPath === get().repoPath && request === branchRequest && branches) {
      if (keepBranches(get().branches, branches) !== get().branches) set({ branches })
    }
  },

  checkout: async (branch: string) => {
    const { repoPath } = get()
    if (!repoPath) return
    const op = useOperationStore.getState()
    const generation = repoGeneration
    await op.run(`Switching to ${branch}…`, async () => {
      if (generation !== repoGeneration || get().repoPath !== repoPath) return
      await ipc.checkout(repoPath, branch)
      if (generation !== repoGeneration || get().repoPath !== repoPath) return
      void get().refreshUnrealProject()
      const request = ++statusRequest
      const branchesRequest = ++branchRequest
      // The checkout already succeeded. Refreshing what it changed is
      // follow-up work, so a failure here must not surface as "Switching to X
      // failed" for a branch the user is now standing on.
      const [statusR, currentBranchR, branchesR] = await Promise.allSettled([
        window.lucidGit.status(repoPath, true),
        window.lucidGit.currentBranch(repoPath),
        window.lucidGit.branchList(repoPath),
      ])
      if (generation !== repoGeneration || get().repoPath !== repoPath || request !== statusRequest) return
      set(s => ({
        isLoading: false,
        currentBranch: currentBranchR.status === 'fulfilled' ? currentBranchR.value : branch,
        fileStatus:    statusR.status        === 'fulfilled' ? keepStatus(s.fileStatus, statusR.value ?? []) : s.fileStatus,
        branches:      branchesRequest === branchRequest && branchesR.status === 'fulfilled' ? (branchesR.value ?? s.branches) : s.branches,
        error: [statusR, currentBranchR, branchesR].filter(r => r.status === 'rejected').map(r => String((r as PromiseRejectedResult).reason)).join('; ') || null,
        historyTick: s.historyTick + 1,
      }))
    })
  },

  // Every sync-affecting operation funnels through here, and a fetch prunes
  // branches other people deleted. Reloading the list on the same signal keeps
  // each panel reading `branches` from showing branches that are already gone.
  bumpSyncTick:    (branchesRefreshed = false) => {
    set(s => ({ syncTick: s.syncTick + 1, historyTick: s.historyTick + 1 }))
    if (!branchesRefreshed) void get().loadBranches()
  },
  bumpHistoryTick: () => set(s => ({ historyTick: s.historyTick + 1 })),
  bumpPrTick:      () => set(s => ({ prTick: s.prTick + 1 })),

  clearRepo: () => {
    repoGeneration++
    statusRequest++
    branchRequest++
    unrealRequest++
    set({ repoPath: null, unrealProject: null, unrealDetecting: false, fileStatus: [], currentBranch: '', branches: [], isLoading: false, isSilentRefreshing: false, error: null })
  },

  setError: (error) => set({ error }),

  addRecentRepo: (path: string) => {
    const next = [path, ...get().recentRepos.filter(p => p !== path)].slice(0, MAX_RECENT)
    saveRecentRepos(next)
    set({ recentRepos: next })
  },

  removeRecentRepo: (path: string) => {
    const next = get().recentRepos.filter(p => p !== path)
    saveRecentRepos(next)
    set({ recentRepos: next })
  },
}))
