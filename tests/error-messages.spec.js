const { test, expect } = require('@playwright/test')
const fs = require('node:fs')
const path = require('node:path')
const { component, store } = require('./renderer-harness')
const { tmpDir, cleanup, git, DIST } = require('./helpers')
test.afterAll(cleanup)

const { parseGitErrorOrGeneric } = component('src/lib/gitErrors.ts').exports

test('a busy repository or slow disk is not reported as a network error', () => {
  const busy = 'Timed out waiting for repository read access. Retry after the current operation finishes. Busy with: write git:checkout (18s).'
  expect(parseGitErrorOrGeneric(busy)).toMatchObject({ code: 'REPOSITORY_BUSY', gitMessage: busy })
  expect(parseGitErrorOrGeneric('git:status timed out after 30s').code).toBe('LOCAL_GIT_TIMEOUT')
  for (const network of ['dial tcp 140.82.112.3:443: i/o timeout', 'Connection timed out', 'fatal: Could not resolve host: github.com', 'lock:list timed out after 30s']) {
    expect(parseGitErrorOrGeneric(network).code).toBe('NETWORK_TIMEOUT')
  }
})

test('a repository wait that times out names what was holding it', async () => {
  const warnings = [], timers = []
  const gate = component('electron/util/repo-gate.ts', { '../services/LogService': { logService: { warn: (...args) => warnings.push(args) } } },
    { setTimeout: fn => { timers.push(fn); return timers.length }, clearTimeout() {} }).exports
  let release
  const hold = gate.withRepoSlot('repo', 'write', () => new Promise(resolve => { release = resolve }), undefined, 'git:checkout')
  const waiting = gate.withRepoSlot('repo', 'read', async () => 'never', undefined, 'git:status')
  timers.at(-1)()
  await expect(waiting).rejects.toThrow(/^Timed out waiting for repository read access\. Retry .* Busy with: write git:checkout \(0s\)\.$/)
  expect(warnings[0][1]).toContain('held by: write git:checkout')
  release(); await hold
})

test('errors reach the interface without the Electron wrapper, and keep it out of alerts', async () => {
  const logged = []
  const api = component('src/ipc.ts', {
    '@/stores/mergeWindowStore': { useMergeWindowStore: store({ task: null }) },
    '../electron/cancellation': component('electron/cancellation.ts').exports,
    './lib/blueprintClient': { createBlueprintClient: compare => compare },
    './stores/repositoryIssueStore': { observeRepositoryDiagnostic() {} },
  }, { Error, window: { lucidGit: {
    merge: async () => { throw new Error("Error invoking remote method 'git:merge': Error: Merge failed: disk full") },
    githubComparePR: async () => { throw new Error("Error invoking remote method 'github:compare-pr': GitHubApiError: Not published") },
    unlockFile: async () => { throw new Error("Error invoking remote method 'lock:unlock': Error: Lucid Git is shutting down. Git command was cancelled.") },
    logRendererEvent: async (...args) => { logged.push(args) },
  } } }).exports.ipc
  await expect(api.merge()).rejects.toThrow(/^Merge failed: disk full$/)
  await expect(api.githubComparePR()).rejects.toThrow(/^Not published$/)
  await expect(api.unlockFile()).rejects.toThrow('shutting down')
  // The log keeps the channel; closing the app is not an error worth an entry.
  expect(logged.map(([source]) => source)).toEqual(['renderer.ipc.merge', 'renderer.ipc.githubComparePR'])
  expect(logged[0][1]).toContain("'git:merge'")

  const { useDialogStore } = component('src/stores/dialogStore.ts', { zustand: require('zustand') }).exports
  void useDialogStore.getState().alert({ title: 'Error', message: 'Error: Error: Unlock refused' })
  expect(useDialogStore.getState().pending.opts.message).toBe('Unlock refused')
})

test('a failed merge reports its reason without the progress lines before it', async () => {
  const repo = tmpDir('merge-noise-')
  git(repo, 'init', '-qb', 'main')
  git(repo, 'config', 'user.name', 'T'); git(repo, 'config', 'user.email', 't@example.com'); git(repo, 'config', 'core.autocrlf', 'false')
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base')
  git(repo, 'checkout', '-qb', 'feature')
  for (let i = 0; i < 50; i++) fs.writeFileSync(path.join(repo, `f${i}.txt`), 'x')
  fs.writeFileSync(path.join(repo, 'a.txt'), 'feature\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'feature')
  git(repo, 'checkout', '-q', 'main'); fs.writeFileSync(path.join(repo, 'a.txt'), 'main\n'); git(repo, 'commit', '-qam', 'main')
  const { gitService } = require(path.join(DIST, 'services/GitService'))
  const steps = []
  // Git shows progress only after two seconds unless told otherwise.
  process.env.GIT_PROGRESS_DELAY = '0'
  let error
  try { error = await gitService.merge(repo, 'feature', step => steps.push(step)).then(() => null, e => e) }
  finally { delete process.env.GIT_PROGRESS_DELAY }
  expect(error.message).toMatch(/CONFLICT \(content\): Merge conflict in a\.txt/)
  expect(error.message).not.toMatch(/Updating files:/)
  expect(steps.some(step => step.id === 'update-files')).toBe(true)
  git(repo, 'merge', '--abort')
})

test('marking many notifications read writes each file once and leaves the rest alone', () => {
  const dir = tmpDir('notifications-'), writes = []
  const files = { 'notifications-aaaaaaaa.json': 60, 'notifications-bbbbbbbb.json': 40, 'notifications-cccccccc.json': 5 }
  let id = 0
  for (const [file, count] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, file), JSON.stringify(Array.from({ length: count }, () => ({ id: ++id, type: 'lock', read: false }))))
  }
  const json = component('electron/util/json-store.ts').exports
  const { notificationService } = component('electron/services/NotificationService.ts', {
    electron: { app: { getPath: () => dir } },
    '../util/json-store': { ...json, writeJson: (file, value) => { writes.push(path.basename(file)); json.writeJson(file, value) } },
  }).exports
  const read = file => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')).filter(n => n.read).map(n => n.id)
  notificationService.markRead(Array.from({ length: 99 }, (_, i) => i + 1))
  expect(writes).toEqual(['notifications-aaaaaaaa.json', 'notifications-bbbbbbbb.json'])
  expect(read('notifications-aaaaaaaa.json')).toHaveLength(60)
  expect(read('notifications-bbbbbbbb.json')).toHaveLength(39)
  expect(read('notifications-cccccccc.json')).toEqual([])
  notificationService.markRead(100)
  expect(writes).toHaveLength(3)
  expect(read('notifications-bbbbbbbb.json')).toHaveLength(40)
  notificationService.markRead(100)
  expect(writes).toHaveLength(3)

  const calls = []
  const { useNotificationStore } = component('src/stores/notificationStore.ts', {
    zustand: require('zustand'), '@/ipc': { ipc: { notificationMarkRead: async ids => { calls.push(ids) } } },
  }).exports
  useNotificationStore.setState({ notifications: [1, 2, 3].map(n => ({ id: n, read: n === 2 })), unreadCount: 2 })
  useNotificationStore.getState().markAllRead()
  useNotificationStore.getState().markAllRead()
  expect(calls.map(ids => [...ids])).toEqual([[1, 3]])
  expect(useNotificationStore.getState().unreadCount).toBe(0)
})

test('a batch unlock logs how many files failed and why, grouped', async () => {
  const log = []
  const { lockService } = component('electron/services/LockService.ts', {
    './LogService': { logService: { info: (...args) => log.push(['info', ...args]), warn: (...args) => log.push(['warn', ...args]), error() {} } },
    electron: { BrowserWindow: { getAllWindows: () => [] } }, '../ipc/channels': { CHANNELS: {} },
    './AuthService': { authService: { getCurrentToken: async () => null, listAccounts: () => ({ accounts: [] }) } },
    './GitService': { gitService: { getRemoteUrl: async () => 'https://example.com/r.git' } },
    './HeatmapService': { heatmapService: { recordLockEvent() {} } },
    '../util/lfs-lock-api': { openLockApi: async () => null },
    '../util/dugite-exec': { gitAuthArgs: () => [], withGitTimeout: fn => fn(), exec: async () => ({ stdout: '{"ours":[],"theirs":[]}' }),
      execWithStdin: async args => {
        const id = Number(args.find(arg => arg.startsWith('--id=')).slice(5))
        if (id >= 2) throw Error(`Unable to unlock file-${id}.txt: server refused request 1234${id}`)
        return { stdout: '' }
      } },
  }).exports
  const targets = Array.from({ length: 5 }, (_, i) => ({ filePath: `file-${i}.txt`, lockId: String(i) }))
  await lockService.unlockFiles(tmpDir('unlock-log-'), targets)
  const entry = log.find(([, source]) => source === 'lock.unlock-batch')
  expect(entry[0]).toBe('warn')
  expect(entry[2]).toContain('2 of 5 unlocked, 3 failed')
  expect(entry[2]).toContain('3 × Error: Unable to unlock <file>: server refused request <id> (for example file-2.txt)')
  expect(entry[2].split('\n')).toHaveLength(2)
})
