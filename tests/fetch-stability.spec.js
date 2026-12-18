const { test, expect } = require('@playwright/test')
const { component, find } = require('./renderer-harness')
const { DIST, cleanup } = require('./helpers')
const { gitService } = require(DIST + '/services/GitService')
const exec = require(DIST + '/util/dugite-exec')
const { authService } = require(DIST + '/services/AuthService')
test.afterAll(cleanup)

test('manual and background callers share one request, aliases and failures release correctly', async () => {
  const { runFetch, currentFetch } = component('src/lib/fetchActivity.ts').exports
  let count = 0, report, fail
  const start = update => new Promise((_, reject) => { count++; report = update; fail = reject })
  const first = runFetch('E:/Project', start)
  expect(runFetch('e:/PROJECT/', start)).toBe(first)
  await runFetch('E:/Other', async () => {})
  expect(count).toBe(1)
  report({ step: { progress: 30 } })
  expect(currentFetch('E:/Project').step.progress).toBe(30)
  fail(new Error('offline'))
  await expect(first).rejects.toThrow('offline')
  expect(currentFetch('E:/Project')).toBeUndefined()
  await runFetch('E:/Project', async () => { count++ })
  expect(count).toBe(2)
})

test('fetch reports the reviewed process, identifies a lock and allows a retry', async () => {
  const service = new gitService.constructor()
  const original = exec.execWithProgress, token = authService.getCurrentToken
  let calls = 0, task
  try {
    authService.getCurrentToken = async () => null
    service.getRemoteUrl = async () => 'https://example.invalid/repo'
    exec.execWithProgress = async (_, repo, report, spawned) => {
      spawned({ pid: 71, startedAt: 92 })
      report({ id: 'receive', progress: 47 })
      if (++calls === 1) throw Error('cannot lock ref refs/remotes/origin/main')
    }
    const first = service.fetch('repo', undefined, value => { task = value })
    const results = await Promise.allSettled([first, service.fetch('repo')])
    expect(results.every(r => r.status === 'rejected' && /lock conflict/.test(String(r.reason)))).toBe(true)
    expect(task).toEqual({ pid: 71, startedAt: 92 })
    await service.fetch('repo')
    expect(calls).toBe(2)
  } finally { exec.execWithProgress = original; authService.getCurrentToken = token }
})

test('same-repo scans serialize through a failed read and other repositories can proceed', async () => {
  const service = new gitService.constructor()
  const original = exec.execSafe
  const calls = []
  let release
  try {
    exec.execSafe = async (_, repo) => {
      calls.push(repo)
      if (calls.length === 1) await new Promise(resolve => { release = resolve })
      return { exitCode: calls.length === 2 && repo === 'one' ? 1 : 0, stdout: '', stderr: 'read failed' }
    }
    const first = service.status('one')
    const next = service.status('one')
    await service.status('two')
    expect(calls).toEqual(['one', 'two'])
    release()
    await expect(first).rejects.toThrow('read failed')
    expect(await next).toEqual([])
    expect(calls).toEqual(['one', 'two', 'one'])
  } finally { release?.(); exec.execSafe = original }
})

test('warning after 60 seconds, cancellation confirms and rejects stale task identity', async () => {
  const task = { pid: 41, startedAt: 51 }
  let active = { task, started: Date.now() - 71000, lastUpdate: Date.now() - 61000, step: { label: 'Receiving objects', progress: 35 } }
  let confirmed = false
  const calls = []
  const view = component('src/components/layout/StatusBar.tsx', {
    '@/lib/fetchActivity': { useFetchActivity: () => active, currentFetch: () => active },
    '@/stores/dialogStore': { useDialogStore: { getState: () => ({ confirm: async () => confirmed }) } },
    '@/ipc': { ipc: { stopIndexTasks: (...args) => calls.push(args) } },
  }, { __privateExports: ['FetchStatus'] })
  const render = () => view.render('FetchStatus', { repo: 'one' })
  const tree = render()
  expect(find(tree, n => n.props?.role === 'status')).toBeTruthy()
  const click = find(tree, n => n.type === 'button').props.onClick
  await click()
  expect(calls).toHaveLength(0)
  confirmed = true
  await click()
  expect(calls).toEqual([['one', [task], true]])
  active = { ...active, task: { pid: 41, startedAt: 52 }, lastUpdate: Date.now() }
  await click()
  expect(calls).toHaveLength(1)
  expect(find(render(), n => n.props?.role === 'status')).toBeFalsy()
})

test('monitor reads wait for a failed fetch, foreground and unrelated reads stay available', async () => {
  const service = new gitService.constructor()
  const original = exec.execWithProgress, token = authService.getCurrentToken
  let release
  const scans = []
  try {
    authService.getCurrentToken = async () => null
    service.getRemoteUrl = async () => null
    exec.execWithProgress = () => new Promise((_, reject) => { release = () => reject(Error('cancelled')) })
    service.scanStatus = async (repo, source) => { scans.push([repo, source]); return [] }
    const fetch = service.fetch('one')
    const monitors = [service.cachedStatus('one'), service.cachedStatus('one')]
    await service.cachedStatus('two')
    await service.status('one')
    expect(scans).toEqual([['two', 'monitor'], ['one', 'ipc']])
    release()
    await expect(fetch).rejects.toThrow('cancelled')
    await Promise.all(monitors)
    expect(scans.slice(2)).toEqual([['one', 'monitor']])
  } finally { release?.(); exec.execWithProgress = original; authService.getCurrentToken = token }
})

test('a silent loopback fetch warns once, remains cancellable and releases deferred reads', async () => {
  test.skip(process.platform !== 'win32', 'Windows process tree cancellation')
  const { git, tmpDir } = require('./helpers')
  const { logService } = require(DIST + '/services/LogService')
  const service = new gitService.constructor()
  const repo = tmpDir('lg-silent-fetch-')
  const server = require('http').createServer(() => {})
  const token = authService.getCurrentToken, warn = logService.warn
  const warnings = []
  let task, pending
  try {
    await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
    git(repo, 'init')
    git(repo, 'remote', 'add', 'origin', 'http://127.0.0.1:' + server.address().port + '/silent.git')
    authService.getCurrentToken = async () => null
    logService.warn = (source, message) => { if (source === 'git.fetch') warnings.push(message) }
    pending = service.fetch(repo, undefined, value => { task = value }).then(() => null, error => error)
    await expect.poll(() => task?.pid, { timeout: 10000 }).toBeTruthy()
    let completed = false
    const read = service.cachedStatus(repo).then(() => { completed = true })
    await expect.poll(() => warnings.length, { timeout: 70000 }).toBe(1)
    expect(warnings[0]).toContain('pid=' + task.pid + ' no Git output for 60s')
    expect(completed).toBe(false)
    expect(await exec.stopRepoGitTasks(repo, [task])).toBe(1)
    expect(await pending).toBeTruthy()
    await read
    expect(completed).toBe(true)
    expect(await exec.stopRepoGitTasks(repo, [task])).toBe(0)
    expect(warnings.filter(message => message.includes('no Git output'))).toHaveLength(1)
  } finally {
    server.closeAllConnections()
    server.close()
    if (task) await exec.stopRepoGitTasks(repo, [task])
    await pending
    authService.getCurrentToken = token
    logService.warn = warn
  }
})

test('unparsed output resets the backend warning and a successful fetch disarms it', async () => {
  const { logService } = require(DIST + '/services/LogService')
  const service = new gitService.constructor()
  const original = exec.execWithProgress, token = authService.getCurrentToken
  const timeout = global.setTimeout, warn = logService.warn
  const warnings = []
  let beats = 0
  try {
    authService.getCurrentToken = async () => null
    service.getRemoteUrl = async () => null
    logService.warn = (source, message) => { if (source === 'git.fetch') warnings.push(message) }
    const sleep = ms => new Promise(resolve => timeout(resolve, ms))
    // Speed up just the inactivity timeout. Use real Node refresh/unref semantics.
    global.setTimeout = (fn, ms, ...args) => timeout(fn, ms === 60000 ? 300 : ms, ...args)
    exec.execWithProgress = async (_, repo, report, spawned, output) => {
      spawned({ pid: 71, startedAt: 92 })
      await sleep(190)
      output()
      await sleep(180)
      expect(warnings).toHaveLength(0)
      await sleep(180)
      expect(warnings).toHaveLength(1)
      output()
    }
    await service.fetch('one', undefined, undefined, () => beats++)
    await sleep(370)
    expect(beats).toBe(2)
    expect(warnings).toHaveLength(1)
  } finally {
    global.setTimeout = timeout
    logService.warn = warn
    exec.execWithProgress = original
    authService.getCurrentToken = token
  }
})
