// Behavior that only matters at scale: refresh pacing under constant saves,
// recovery of a lost file watch, and Git work that must not grow with
// files x selection.
const { test, expect } = require('@playwright/test')
const { EventEmitter } = require('events')
const fs = require('fs'), path = require('path')
const { component } = require('./renderer-harness')
const { DIST, git, tmpDir, cleanup } = require('./helpers')
const { gitService } = require(path.join(DIST, 'services/GitService'))
const { logService } = require(path.join(DIST, 'services/LogService'))
test.afterAll(cleanup)

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)) }

// Fake time for the watcher: `advance` runs every timer that comes due.
async function pacedWatcher({ pause = () => 0 } = {}) {
  let now = 1_000_000, nextId = 0
  const timers = new Map(), watchers = [], delivered = [], logs = []
  const repo = path.resolve('paced-watch')
  const { watcherService } = component('electron/services/WatcherService.ts', {
    'node:fs': { watch: (root, _options, callback) => {
      const watcher = Object.assign(new EventEmitter(), { root, callback, closed: false, close() { this.closed = true } })
      watchers.push(watcher)
      return watcher
    } },
    '../util/dugite-exec': { exec: async args => ({ stdout: args[0] === 'rev-parse' ? path.join(repo, '.git') : '' }) },
    '../util/status-telemetry': { noteWatcherFire() {}, statusScanPause: () => pause(now) },
    './LogService': { logService: { warn: (...args) => logs.push(args.join(' ')), info: (...args) => logs.push(args.join(' ')) } },
    './PerformanceService': { performanceService: { get: () => ({ watcherDelayMs: 1000 }) } },
  }, {
    process: { platform: 'win32' }, Date: class extends Date { static now() { return now } },
    setTimeout: (fn, delay) => { timers.set(++nextId, { fn, at: now + delay }); return nextId }, clearTimeout: id => timers.delete(id),
  }).exports
  await watcherService.watch(repo, change => delivered.push({ change, at: now }))
  const advance = async ms => {
    const end = now + ms
    for (;;) {
      const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      timers.delete(due[0]); now = Math.max(now, due[1].at); due[1].fn(); await settle()
    }
    now = end
  }
  return { watchers, delivered, logs, advance, stop: () => watcherService.unwatchAll(), save: file => watchers.filter(w => !w.closed && w.root === repo).at(-1).callback('change', file) }
}

test('constant saves cannot postpone a refresh past the burst limit, and the last save is always seen', async () => {
  const h = await pacedWatcher()
  // A save every 250 ms for 30 s restarts the one-second debounce every time.
  for (let i = 0; i < 120; i++) { h.save(`Content/A${i}.uasset`); await h.advance(250) }
  expect(h.delivered.length).toBeGreaterThanOrEqual(2)
  expect(h.delivered.length).toBeLessThanOrEqual(4)
  await h.advance(1000)
  const last = h.delivered.length
  await h.advance(60_000)
  expect(h.delivered).toHaveLength(last)
  h.save('Content/Last.uasset'); await h.advance(1000)
  expect(h.delivered).toHaveLength(last + 1)
  h.stop()
})

test('a refresh waits for the running scan, and changes that arrive meanwhile are delivered with it', async () => {
  let blockedUntil = 0
  const h = await pacedWatcher({ pause: now => Math.max(0, Math.min(500, blockedUntil - now)) })
  blockedUntil = 1_000_000 + 8000
  h.save('Content/A.uasset'); await h.advance(5000)
  expect(h.delivered).toEqual([])
  h.save('Source/Game.cpp'); await h.advance(5000)
  expect(h.delivered.map(d => d.change)).toEqual(['full'])
  expect(h.delivered[0].at).toBeGreaterThanOrEqual(blockedUntil)
  h.stop()
})

test('a native watch that dies is reopened with backoff and followed by one full refresh', async () => {
  const h = await pacedWatcher()
  const files = () => h.watchers.filter(w => w.root === h.watchers[0].root)
  files()[0].emit('error', new Error('EPERM: operation not permitted, watch'))
  expect(files()[0].closed).toBe(true)
  await h.advance(999); expect(files()).toHaveLength(1)
  await h.advance(1); expect(files()).toHaveLength(2)
  await h.advance(1000)
  expect(h.delivered.map(d => d.change)).toEqual(['full'])
  h.save('Content/After.uasset'); await h.advance(1000)
  expect(h.delivered.map(d => d.change)).toEqual(['full', 'content'])
  // Failing again straight away waits longer; closing the repository cancels the retry.
  files()[1].emit('error', new Error('EPERM')); await h.advance(1999); expect(files()).toHaveLength(2)
  await h.advance(1); expect(files()).toHaveLength(3)
  files()[2].emit('error', new Error('EPERM')); h.stop(); await h.advance(120_000)
  expect(files()).toHaveLength(3)
})

test('scan pauses follow the cost of the last scan and never exceed ten seconds', () => {
  let now = 5_000_000
  const { beginStatusScan, statusScanPause } = component('electron/util/status-telemetry.ts', {
    './dugite-exec': { gitActivitySnapshot: () => ({}) }, '../services/LogService': { logService: { info() {}, warn() {} } },
  }, { Date: class extends Date { static now() { return now } }, setInterval: () => ({ unref() {} }), clearInterval() {} }).exports
  const run = ms => { const scan = beginStatusScan('repo', 'monitor'); scan.started(); now += ms; scan.finish([]) }
  expect(statusScanPause('repo')).toBe(0)
  run(300); expect(statusScanPause('repo')).toBe(0)
  run(4000); expect(statusScanPause('repo')).toBe(4000)
  now += 3000; expect(statusScanPause('repo')).toBe(1000)
  expect(statusScanPause('other')).toBe(0)
  now += 1000; expect(statusScanPause('repo')).toBe(0)
  run(90_000); expect(statusScanPause('repo')).toBe(10_000)
  const running = beginStatusScan('repo', 'monitor'); running.started()
  expect(statusScanPause('repo')).toBe(500)
  running.fail(new Error('stopped')); expect(statusScanPause('repo')).toBe(0)
})

function mixedRepo() {
  const repo = tmpDir('lg-large-unstage-')
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'user.email', 't@example.com'); git(repo, 'config', 'user.name', 'T'); git(repo, 'config', 'core.autocrlf', 'false')
  const write = (name, text) => { fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true }); fs.writeFileSync(path.join(repo, name), text) }
  for (let i = 0; i < 160; i++) write(`Content/Set ${i % 4}/file[${i}].txt`, `one ${i}\n`)
  write('Content/ünïcode é.txt', 'one\n'); write('swap', 'file\n'); write('keep.txt', 'one\n')
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'init')
  const paths = []
  for (let i = 0; i < 160; i++) {
    const name = `Content/Set ${i % 4}/file[${i}].txt`
    if (i % 5 === 0) { fs.rmSync(path.join(repo, name)); const moved = `Moved/new ${i}.txt`; write(moved, `one ${i}\n`); paths.push(moved) } else write(name, `two ${i}\n`)
    paths.push(name)
  }
  write('Content/ünïcode é.txt', 'two\n'); fs.rmSync(path.join(repo, 'swap')); write('swap/inner.txt', 'dir\n'); write('keep.txt', 'two\n')
  paths.push('Content/ünïcode é.txt', 'swap', 'swap/inner.txt', 'never/existed.txt')
  git(repo, 'add', '-A')
  git(repo, 'update-index', '--chmod=+x', 'Content/Set 1/file[1].txt')
  return { repo, paths }
}

test('unstaging a large selection matches git reset exactly and leaves other staged files alone', async () => {
  const { repo, paths } = mixedRepo()
  const index = () => git(repo, 'ls-files', '--stage', '-z')
  const staged = index()
  const content = () => paths.filter(p => fs.existsSync(path.join(repo, p)) && fs.statSync(path.join(repo, p)).isFile()).map(p => fs.readFileSync(path.join(repo, p), 'utf8')).join('')
  const before = content()
  const list = path.join(tmpDir('lg-paths-'), 'list')
  fs.writeFileSync(list, paths.map(p => `:(literal)${p}`).join('\0') + '\0')
  git(repo, 'reset', '-q', `--pathspec-from-file=${list}`, '--pathspec-file-nul')
  const expected = index(), expectedStatus = git(repo, 'status', '--porcelain', '-z', '-uall')
  git(repo, 'add', '-A'); git(repo, 'update-index', '--chmod=+x', 'Content/Set 1/file[1].txt'); expect(index()).toBe(staged)

  const steps = []
  await gitService.unstage(repo, paths, step => steps.push(step.status))
  expect(index()).toBe(expected)
  expect(git(repo, 'status', '--porcelain', '-z', '-uall')).toBe(expectedStatus)
  expect(git(repo, 'diff', '--cached', '--name-only').trim()).toBe('keep.txt')
  expect(content()).toBe(before)
  expect(steps).toEqual(['running', 'done'])
})

test('unstaging a large selection settles conflicted files like git reset does', async () => {
  const repo = tmpDir('lg-conflict-unstage-'), paths = Array.from({ length: 130 }, (_, i) => `f${i}.txt`)
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'user.email', 't@example.com'); git(repo, 'config', 'user.name', 'T')
  const commit = text => { for (const p of paths) fs.writeFileSync(path.join(repo, p), `${text} ${p}\n`); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', text) }
  commit('base'); git(repo, 'checkout', '-q', '-b', 'side'); commit('side'); git(repo, 'checkout', '-q', 'main'); commit('main')
  const conflict = () => { try { git(repo, 'merge', 'side') } catch { /* conflicts are the point */ } }
  conflict(); expect(git(repo, 'ls-files', '-u')).not.toBe('')
  const list = path.join(tmpDir('lg-paths-'), 'list'); fs.writeFileSync(list, paths.join('\0') + '\0')
  git(repo, 'reset', '-q', `--pathspec-from-file=${list}`, '--pathspec-file-nul')
  const expected = git(repo, 'ls-files', '--stage')
  git(repo, 'reset', '-q', '--hard'); conflict(); expect(git(repo, 'ls-files', '-u')).not.toBe('')
  await gitService.unstage(repo, paths)
  expect(git(repo, 'ls-files', '--stage')).toBe(expected)
  expect(git(repo, 'ls-files', '-u')).toBe('')
})

test('unstaging a large selection before the first commit empties the index and keeps the files', async () => {
  const repo = tmpDir('lg-unborn-unstage-')
  git(repo, 'init', '-q')
  const paths = Array.from({ length: 150 }, (_, i) => `f${i}.txt`)
  for (const p of paths) fs.writeFileSync(path.join(repo, p), p)
  git(repo, 'add', '-A')
  await gitService.unstage(repo, paths)
  expect(git(repo, 'ls-files')).toBe('')
  expect(fs.readdirSync(repo).filter(name => name.endsWith('.txt'))).toHaveLength(150)
})

test('the log stays bounded, keeps its start and newest entries, and is written during steady logging', async () => {
  const dir = tmpDir('lg-log-bound-'), file = path.join(dir, 'lucid-git-logs.json')
  logService.init(dir, 'bounded')
  try {
    logService.warn('test', 'x'.repeat(100_000))
    for (let i = 0; i < 12_000; i++) logService.info('test', `line ${i} ${'y'.repeat(200)}`)
    const text = logService.getFormattedText(1)
    expect(text.length).toBeLessThan(1_500_000)
    expect(text).toContain('Session started — Lucid Git bounded')
    expect(text).toContain('84000 more characters not logged')
    expect(text).toMatch(/[\d,]+ older entries were removed to limit the log size/)
    expect(text).toContain('line 11999 '); expect(text).not.toContain('line 500 ')
    // Lines keep arriving faster than the two-second flush: it must still happen.
    const end = Date.now() + 2600
    while (Date.now() < end) { logService.info('test', 'tick'); await new Promise(resolve => setTimeout(resolve, 100)) }
    expect(fs.existsSync(file)).toBe(true)
  } finally { logService.endSession() }
  expect(fs.statSync(file).size).toBeLessThan(3_000_000)
})

test('a slow lock listing earns a rest, while lists the user asks for run at once', async () => {
  let now = 0, tick, lists = 0, duration = 100_000
  const { lockService } = component('electron/services/LockService.ts', {
    './PerformanceService': { performanceService: { get: () => ({ lockPollSeconds: 45 }), isActive: () => true } },
    './AuthService': { authService: { listAccounts: () => ({ accounts: [], currentAccountId: null }) } },
    electron: { BrowserWindow: { getAllWindows: () => [] } },
  }, { Date: class extends Date { static now() { return now } }, setInterval: fn => { tick = fn; return 1 }, clearInterval() {} }).exports
  lockService.listLocks = async () => { lists++; now += duration; return [] }
  lockService.startPolling('repo'); await settle()
  lists = 0
  now = 200_000; tick(); await settle()
  expect(lists).toBe(1)
  // Finished at 300 s after 100 s of work: ticks before 400 s are skipped.
  for (now = 345_000; now < 400_000; now += 45_000) { tick(); await settle() }
  expect(lists).toBe(1)
  await lockService.refresh('repo'); expect(lists).toBe(2)
  now = 435_000; duration = 2_000; tick(); await settle(); expect(lists).toBe(3)
  now += 45_000; tick(); await settle(); expect(lists).toBe(4)
  lockService.stopPolling('repo')
})

test('status for thousands of selected files uses one scan and matches the per-path answer', async () => {
  const repo = tmpDir('lg-large-status-')
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'user.email', 't@example.com'); git(repo, 'config', 'user.name', 'T')
  const names = Array.from({ length: 2400 }, (_, i) => `Content/D${i % 12}/f[${i}].txt`)
  for (let d = 0; d < 12; d++) fs.mkdirSync(path.join(repo, `Content/D${d}`), { recursive: true })
  names.forEach((name, i) => fs.writeFileSync(path.join(repo, name), `one ${i}`))
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'init')
  names.slice(0, 40).forEach((name, i) => i % 4 === 0 ? fs.rmSync(path.join(repo, name)) : fs.writeFileSync(path.join(repo, name), 'changed'))
  git(repo, 'add', names[1]); fs.writeFileSync(path.join(repo, 'outside.txt'), 'not selected')
  fs.mkdirSync(path.join(repo, 'Folder/Deep'), { recursive: true }); fs.writeFileSync(path.join(repo, 'Folder/Deep/new.txt'), 'new')
  const byPath = files => files.map(f => [f.path, f.indexStatus, f.workingStatus]).sort()
  const few = byPath(await gitService.statusPaths(repo, [...names.slice(0, 60), 'Folder']))
  expect(few).toHaveLength(41)
  const runs = []
  const runner = require(path.join(DIST, 'util/dugite-exec')), original = runner.execSafe
  runner.execSafe = (args, ...rest) => { runs.push(args); return original(args, ...rest) }
  try { expect(byPath(await gitService.statusPaths(repo, [...names, 'Folder']))).toEqual(few) } finally { runner.execSafe = original }
  expect(runs.filter(args => args.includes('status'))).toHaveLength(1)
})

function folderLocks({ listingFails = false } = {}) {
  const commands = [], recorded = [], steps = []
  let lists = 0
  const server = new Map([['Maps/B.umap', { id: '9', path: 'Maps/B.umap', owner: { login: 'ann', name: 'ann' } }]])
  const { lockService } = component('electron/services/LockService.ts', {
    '../util/dugite-exec': { gitAuthArgs: () => [], withGitTimeout: fn => fn(), exec: async args => {
      commands.push(args)
      const file = args.at(-1)
      if (file === 'Maps/Denied.umap') throw Error('already locked')
      if (file !== 'Maps/Vanished.umap') server.set(file, { id: 'id-' + file, path: file, owner: { login: 'me', name: 'me' } })
      return { stdout: '', stderr: '' }
    }, execWithStdin: async () => ({ stdout: '', stderr: '' }) },
    '../util/lfs-lock-api': { openLockApi: async () => null },
    './AuthService': { authService: { getCurrentToken: async () => 'token', listAccounts: () => ({ accounts: [], currentAccountId: null }) } },
    './GitService': { gitService: { getRemoteUrl: async () => 'url', lfsTrackedFiles: async () => [...Array.from({ length: 300 }, (_, i) => `Maps/F${i}.umap`), 'Maps/B.umap', 'Maps/Denied.umap', 'Maps/Vanished.umap', 'Other/X.umap'] } },
    './HeatmapService': { heatmapService: { recordLockEvents: events => recorded.push(...events) } },
    electron: { BrowserWindow: { getAllWindows: () => [] } },
  }).exports
  const list = async () => { lists++; if (listingFails && lists > 1) throw Error('offline'); return [...server.values()] }
  lockService.listLocksUnguarded = list; lockService.refresh = list
  return { run: () => lockService.lockFolder('repo', 'Maps', step => steps.push(step)), commands, recorded, steps, lists: () => lists }
}

test('locking a folder lists the server twice in total, not once per file, and reports only confirmed locks', async () => {
  const h = folderLocks()
  expect(await h.run()).toEqual({ locked: 300, skipped: 1, failed: 2 })
  expect(h.commands).toHaveLength(302)
  expect(h.lists()).toBe(2)
  expect(h.recorded).toHaveLength(300)
  expect(h.recorded[0]).toMatchObject({ filePath: 'Maps/F0.umap', lockId: 'id-Maps/F0.umap', eventType: 'locked' })
  expect(h.steps.at(-1)).toMatchObject({ status: 'done', current: 303, total: 303 })
})

test('locks the server accepted are still reported when the closing refresh fails', async () => {
  const h = folderLocks({ listingFails: true })
  expect(await h.run()).toEqual({ locked: 301, skipped: 1, failed: 1 })
  expect(h.recorded).toEqual([])
  expect(h.steps.at(-1)).toMatchObject({ status: 'error', label: expect.stringContaining('could not be refreshed') })
})

test('the automatic conflict check shares the monitor scan, and an in-depth check reads fresh', async () => {
  const { gitService } = require(path.join(DIST, 'services/GitService'))
  const repo = tmpDir('conflict-scan-'), sources = []
  git(repo, 'init', '-qb', 'main'); git(repo, 'config', 'user.name', 'me'); git(repo, 'config', 'user.email', 'me@test.local')
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base')
  fs.writeFileSync(path.join(repo, 'a.txt'), 'two')
  const scan = gitService.scanStatus
  gitService.scanStatus = function (repoPath, source) { sources.push(source); return scan.call(this, repoPath, source) }
  try {
    const [report] = await Promise.all([gitService.potentialMergeConflicts(repo, 'lightweight'), gitService.cachedStatus(repo)])
    expect(report.changedFiles).toEqual(['a.txt']); expect(sources).toEqual(['monitor'])
    fs.writeFileSync(path.join(repo, 'b.txt'), 'new')
    expect((await gitService.potentialMergeConflicts(repo, 'deep')).changedFiles).toEqual(['a.txt', 'b.txt'])
    expect(sources).toEqual(['monitor', 'working-changes'])
  } finally { gitService.scanStatus = scan }
})
