const { test, expect } = require('@playwright/test')
const path = require('path')
const { component } = require('./renderer-harness')
const { DIST } = require('./helpers')
const gate = require(path.join(DIST, 'util/repo-gate'))
const { CHANNELS } = require(path.join(DIST, 'ipc/channels'))
const flush = () => new Promise(resolve => setImmediate(resolve))
const plain = value => JSON.parse(JSON.stringify(value))
const lock = (id, file = `Content/${id}.uasset`, login = 'artist') => ({ id: String(id), path: file, owner: { name: login, login } })

function locks() {
  const sent = [], saved = [], hooks = []
  const { lockService } = component('electron/services/LockService.ts', {
    electron: { BrowserWindow: { getAllWindows: () => [{ webContents: { isDestroyed: () => false, send: (channel, data) => sent.push([channel, data]) } }] } },
    '../ipc/channels': { CHANNELS },
    './AuthService': { authService: { listAccounts: () => ({ currentAccountId: 'me', accounts: [{ userId: 'me', login: 'me' }] }) } },
    './NotificationService': { notificationService: { push: (repoPath, type, title, body, meta) => {
      const n = { id: saved.length, repoPath, type, title, body, meta }; saved.push(n); return n
    } } },
    './DesktopNotificationService': { desktopNotificationService: { notify() {} } },
    './WebhookService': { webhookService: { send: async (...args) => { hooks.push(args) } } },
    './HeatmapService': { heatmapService: { recordLockEvents() {} } },
  }).exports
  lockService.pollTokens.set('repo', {})
  const poll = async (before, after) => {
    lockService.prevLocks.set('repo', before)
    lockService.listLocks = async () => after
    await lockService.poll('repo')
    return sent.filter(([channel]) => channel === CHANNELS.EVT_NOTIFICATION).map(([, n]) => n)
  }
  return { lockService, poll, saved, hooks }
}
const { dirtyFileLockAlert } = component('src/lib/lockAlerts.ts').exports

test('a large lock change still warns about locally changed files without saving every path', async () => {
  const { poll, saved } = locks()
  const [n, ...rest] = await poll([], Array.from({ length: 9000 }, (_, i) => lock(i)))
  expect(rest).toEqual([])
  expect(n.title).toBe('9000 files locked')
  expect(n.lockChanges).toHaveLength(9000)
  expect(saved[0].lockChanges).toBeUndefined(); expect(JSON.stringify(saved).length).toBeLessThan(500)
  expect(plain(dirtyFileLockAlert(n, [{ path: 'Content\\8999.uasset' }], 'me'))).toEqual({
    title: 'Conflict ahead — file locked', body: 'Content/8999.uasset was locked by artist',
  })
  expect(plain(dirtyFileLockAlert(n, [{ path: 'Content/1.uasset' }, { path: 'Content/2.uasset' }], 'me'))).toEqual({
    title: 'Conflict ahead — files locked', body: '2 files you have changes on were locked. Content/1.uasset was locked by artist',
  })
  expect(dirtyFileLockAlert(n, [{ path: 'Content/free.uasset' }], 'me')).toBeNull()
  expect(dirtyFileLockAlert(n, [{ path: 'Content/1.uasset' }], 'ARTIST')).toBeNull()
})

test('a single lock keeps its existing alert and ignores your own lock', async () => {
  const { poll } = locks()
  const [n] = await poll([], [lock(1)])
  expect(n.lockChanges).toBeUndefined()
  expect(plain(dirtyFileLockAlert(n, [{ path: 'Content/1.uasset' }], 'me'))).toEqual({
    title: 'Conflict ahead — file locked', body: 'Content/1.uasset was locked by artist',
  })
  expect(dirtyFileLockAlert(n, [{ path: 'Content/1.uasset' }], 'Artist')).toBeNull()
})

test('a watched file is named when it is released with many others', async () => {
  const { lockService, poll } = locks()
  await lockService.watchFile('repo', 'Content/50.uasset')
  await lockService.watchFile('other', 'Content/51.uasset')
  const sent = await poll(Array.from({ length: 100 }, (_, i) => lock(i)), [])
  expect(sent.map(n => [n.title, n.body])).toEqual([
    ['File unlocked', 'Content/50.uasset released by artist'],
    ['99 files unlocked', expect.stringContaining('and 96 more')],
  ])
  expect(plain(lockService.watchedFiles)).toEqual([{ repoPath: 'other', filePath: 'Content/51.uasset' }])
})

test('many watched releases stay bounded, name every file and send a short webhook', async () => {
  const { lockService, poll, hooks } = locks()
  const before = Array.from({ length: 20 }, (_, i) => lock(i))
  for (const item of before) await lockService.watchFile('repo', item.path)
  const sent = await poll(before, [])
  expect(sent).toHaveLength(1)
  expect(sent[0].title).toBe('20 watched files unlocked')
  for (const item of before) expect(sent[0].body).toContain(item.path)
  expect(hooks[0][3]).toContain('and 17 more')
})

test('a slow lock listing waits for a running write but never blocks the next one', async () => {
  const handlers = new Map(), order = []
  let finish
  component('electron/ipc/handlers.ts', {
    electron: { ipcMain: { handle: (name, fn) => handlers.set(name, fn) } },
    './channels': { CHANNELS }, '../util/repo-gate': gate,
    '../util/dugite-exec': { withGitTimeout: fn => fn(), preemptRepoReads() {} },
    '../services/LogService': { logService: { error() {}, warn() {}, info() {} } },
    '../services/GitService': { gitService: { invalidateStatusCache() {} } },
    '../services/LockService': { lockService: { listLocks: () => { order.push('list'); return new Promise(resolve => { finish = resolve }) } } },
  }).exports.registerHandlers()
  const event = { sender: { isDestroyed: () => false, send() {} } }, repo = 'C:/lock-list-slot'
  let endWrite
  const first = gate.withRepoSlot(repo, 'write', () => new Promise(resolve => { endWrite = resolve }))
  const listing = handlers.get(CHANNELS.LOCK_LIST)(event, repo)
  await flush(); expect(order).toEqual([])
  endWrite(); await first; await flush(); expect(order).toEqual(['list'])
  expect(gate.repoSlotState(repo)).toEqual({ activeReads: 0, activeWrite: false, waiting: 0 })
  await gate.withRepoSlot(repo, 'write', async () => { order.push('write') })
  expect(order).toEqual(['list', 'write'])
  finish([lock(1)]); expect(await listing).toHaveLength(1)
})

test('the refresh after a bulk unlock gets the same time as a normal listing', async () => {
  const deadlines = []
  const { lockService } = component('electron/services/LockService.ts', {
    electron: { BrowserWindow: { getAllWindows: () => [] } },
    './GitService': { gitService: { getRemoteUrl: async () => null } },
    './AuthService': { authService: { getCurrentToken: async () => null, listAccounts: () => ({ accounts: [] }) } },
    './HeatmapService': { heatmapService: { recordLockEvent() {} } },
    '../util/dugite-exec': { gitAuthArgs: () => [], execWithStdin: async () => {}, withGitTimeout: (fn, ms, label) => { deadlines.push([label, ms]); return fn() } },
  }).exports
  lockService.listLocksUnguarded = async () => []
  const result = await lockService.unlockFiles('repo', [{ filePath: 'a.uasset', lockId: '1' }])
  expect(result.refreshError).toBeUndefined()
  await lockService.listLocks('repo')
  expect(deadlines).toEqual([['lock:batch-refresh', 180_000], ['lock:list', 180_000]])
})
