const { test, expect } = require('@playwright/test')
const { component, find, store } = require('./renderer-harness')
const flush = () => new Promise(resolve => setImmediate(resolve))
const pr = { number: 7, title: 'Listed title', htmlUrl: 'https://github.com/Org/repo/pull/7', headBranch: 'feature', headRepo: 'Org/repo', baseBranch: 'main' }
const btn = (tree, label) => find(tree, n => n.type?.name === 'Btn' && n.props.label === label)
const byType = (tree, name) => find(tree, n => n.type?.name === name)

const { findBranchPR } = component('src/lib/useOpenPRs.ts').exports

test('a branch matches its own open PR, never a same-named fork branch', () => {
  const fork = { ...pr, number: 3, headRepo: 'someone/repo' }
  const deletedFork = { ...pr, number: 4, headRepo: null }
  expect(findBranchPR([fork, deletedFork, pr], 'org/repo', 'feature').number).toBe(7)
  expect(findBranchPR([pr], 'org/repo', 'origin/feature').number).toBe(7)
  expect(findBranchPR([fork, deletedFork], 'org/repo', 'feature')).toBeNull()
  expect(findBranchPR([pr], 'org/repo', 'other')).toBeNull()
  expect(findBranchPR([pr], null, 'feature')).toBeNull()
})

test('opening the dialog edits an existing PR and creates otherwise', () => {
  let state
  const create = init => { state = init(patch => { state = { ...state, ...patch } }); return () => state }
  component('src/stores/prStore.ts', { zustand: { create: init => init ? create(init) : create } })
  state.openDialog('repo', 'feature', 'url', pr)
  expect(state).toMatchObject({ open: false, editing: pr })
  state.closeDialog()
  expect(state).toMatchObject({ open: false, editing: null })
  state.openDialog('repo', 'feature', 'url')
  expect(state).toMatchObject({ open: true, editing: null })
})

test('the open PR list ignores late answers and hides another repository\'s PRs', async () => {
  const requests = []
  const h = component('src/lib/useOpenPRs.ts', {
    '@/ipc': { ipc: { githubListPRs: input => new Promise((resolve, reject) => requests.push({ input, resolve, reject })) } },
    '@/stores/repoStore': { useRepoStore: store({ prTick: 0, syncTick: 0 }) },
    '@/stores/authStore': { useAuthStore: store({ currentAccountId: '1' }) },
    '@/lib/visiblePolling': { pollWhileVisible: run => { run(); return () => {} } },
  })
  expect(h.render('useOpenPRs', 'org/repo')).toEqual([])
  const stop = h.effects[0]()
  expect(requests[0].input).toEqual({ owner: 'org', repo: 'repo' })
  requests[0].resolve([pr]); await flush()
  expect(h.render('useOpenPRs', 'org/repo')).toEqual([pr])
  expect(h.render('useOpenPRs', 'org/other')).toEqual([])
  stop(); const stopSecond = h.effects[0]()
  stopSecond(); requests[1].resolve([]); await flush()
  expect(h.render('useOpenPRs', 'org/repo')).toEqual([pr])
  h.effects[0](); requests[2].reject(Error('offline')); await flush()
  expect(h.render('useOpenPRs', 'org/repo')).toEqual([pr])
})

test('the service lists the source repository, reads a PR and sends only given fields', async () => {
  const calls = []
  let failCreate = false
  const api = component('electron/services/GitHubService.ts', {
    '../util/network': { boundedFetch: async (url, options) => {
      calls.push({ url, method: options.method, body: options.body && JSON.parse(options.body) })
      if (options.method === 'POST' && failCreate) return { ok: false, status: 422, json: async () => ({ message: 'A pull request already exists' }) }
      const raw = { number: 7, title: 'T', html_url: 'u', body: null, state: 'open', user: { login: 'me' }, head: { ref: 'feature', sha: 'a', repo: { full_name: 'Org/repo' } }, base: { ref: 'main', sha: 'b' } }
      return { ok: true, json: async () => url.includes('/pulls?') ? [raw, { ...raw, number: 8, head: { ...raw.head, repo: null } }] : raw }
    } },
  }, { AbortController }).exports.gitHubService
  const target = { owner: 'org', repo: 'repo' }
  const listed = await api.listPRs('t', target)
  expect(listed.map(p => p.headRepo)).toEqual(['Org/repo', null])
  expect(listed.map(p => p.fromFork)).toEqual([false, true])
  expect(await api.getPR('t', { ...target, prNumber: 7 })).toEqual({ number: 7, htmlUrl: 'u', title: 'T', body: '', baseBranch: 'main', state: 'open' })
  await api.updatePR('t', { ...target, prNumber: 7, body: '' })
  expect(calls.at(-1)).toMatchObject({ method: 'PATCH', body: { body: '' } })
  expect(Object.keys(calls.at(-1).body)).toEqual(['body'])
  const lists = () => calls.filter(c => c.url.includes('/pulls?')).length
  await api.listPRs('t', target); expect(lists()).toBe(2)
  await api.listPRs('t', target); expect(lists()).toBe(2)
  failCreate = true
  await expect(api.createPR('t', { ...target, head: 'feature', base: 'main', title: 'x', body: '', draft: false })).rejects.toThrow('already exists')
  await api.listPRs('t', target); expect(lists()).toBe(3)
})

function form(details) {
  const updates = [], log = { ticks: 0, closed: 0 }
  let failure = null
  const h = component('src/components/pr/PREditDialog.tsx', {
    '@/ipc': { ipc: { githubGetPR: async () => { if (details instanceof Error) throw details; return details }, githubUpdatePR: async input => { updates.push(input); if (failure) throw failure } } },
    '@/stores/prStore': { usePRStore: store({}) },
    '@/stores/repoStore': { useRepoStore: store({ branches: [{ name: 'feature' }, { name: 'develop' }], bumpPrTick() { log.ticks++ } }) },
    '@/stores/statusToastStore': { useStatusToastStore: store({ show() {} }) },
    '@/lib/useDialogOverlayDismiss': { useDialogOverlayDismiss: () => ({}) },
    './PRDialog': component('src/components/pr/PRDialog.tsx').exports,
  })
  return { h, updates, log, fail: e => { failure = e }, render: () => h.render('PREditForm', { pr, slug: 'org/repo', onClose() { log.closed++ } }) }
}
const live = { number: 7, title: 'Live title', body: 'Live body', baseBranch: 'main', state: 'open', htmlUrl: 'u' }

test('editing starts from the live PR and saves only what changed', async () => {
  const f = form(live)
  expect(byType(f.render(), 'TextInput').props.disabled).toBe(true)
  f.h.effects[0](); await flush()
  let tree = f.render()
  expect(byType(tree, 'TextInput').props.value).toBe('Live title')
  expect(byType(tree, 'TextArea').props.value).toBe('Live body')
  expect(byType(tree, 'SelectInput').props.options).toEqual(['main', 'develop'])
  expect(btn(tree, 'Save changes').props.disabled).toBe(true)
  byType(tree, 'TextInput').props.onChange('New title')
  f.fail(Error('denied'))
  await btn(f.render(), 'Save changes').props.onClick()
  tree = f.render()
  expect(find(tree, n => n.props.role === 'alert').props.children).toEqual(['denied'])
  expect(byType(tree, 'TextInput').props.value).toBe('New title')
  expect(f.log).toEqual({ ticks: 0, closed: 0 })
  f.fail(null)
  await btn(tree, 'Save changes').props.onClick()
  expect(f.updates.at(-1)).toEqual({ owner: 'org', repo: 'repo', prNumber: 7, title: 'New title' })
  expect(f.log).toEqual({ ticks: 1, closed: 1 })
})

test('a closed or unreadable PR cannot be saved', async () => {
  for (const details of [{ ...live, state: 'closed' }, Error('offline')]) {
    const f = form(details); f.render(); f.h.effects[0](); await flush()
    const tree = f.render()
    expect(find(tree, n => n.props.role === 'alert')).toBeTruthy()
    expect(btn(tree, 'Save changes')).toBeNull()
    expect(btn(tree, 'Retry')).toBeTruthy()
    expect(byType(tree, 'TextArea').props.disabled).toBe(true)
  }
})

test('the create dialog switches to editing when the branch turns out to have a PR', async () => {
  const opened = []
  const h = component('src/components/pr/PRDialog.tsx', {
    '@/ipc': { ipc: { githubListPRs: async () => [pr] } },
    '@/lib/useOpenPRs': { findBranchPR },
    '@/stores/prStore': { usePRStore: store({ open: true, repoPath: 'repo', headBranch: 'feature', remoteUrl: 'https://github.com/org/repo.git', openDialog: (...input) => opened.push(input), closeDialog() {} }) },
    '@/stores/repoStore': { useRepoStore: store({ branches: [], bumpPrTick() {} }) },
    '@/stores/lockStore': { useLockStore: store({ locks: [] }) },
    '@/stores/authStore': { useAuthStore: store({ accounts: [], currentAccountId: 1 }) },
    '@/stores/statusToastStore': { useStatusToastStore: store({ show() {} }) },
    '@/lib/useDialogOverlayDismiss': { useDialogOverlayDismiss: () => ({}) },
  })
  h.render('PRDialog')
  h.effects[3](); await flush()
  expect(opened).toEqual([['repo', 'feature', 'https://github.com/org/repo.git', pr]])
})

test('the service never merges a pull request from another repository', async () => {
  const merges = []
  let source = { full_name: 'someone/repo' }, base = { full_name: 'Org/repo' }
  const api = component('electron/services/GitHubService.ts', {
    '../util/network': { boundedFetch: async (url, options) => {
      if (options.method === 'PUT') { merges.push(url); return { ok: true, json: async () => ({ merged: true }) } }
      return { ok: true, json: async () => ({ number: 7, head: { ref: 'main', repo: source }, base: { ref: 'main', repo: base } }) }
    } },
  }, { AbortController }).exports.gitHubService
  const merge = () => api.mergePR('t', { owner: 'org', repo: 'repo', prNumber: 7, expectedSha: 'a'.repeat(40) })
  await expect(merge()).rejects.toThrow('comes from another repository (someone/repo)')
  source = null // The fork was deleted.
  await expect(merge()).rejects.toThrow('comes from another repository')
  expect(merges).toEqual([])
  source = base = { full_name: 'org/renamed' }
  await merge()
  expect(merges).toHaveLength(1)
})
