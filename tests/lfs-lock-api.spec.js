// Direct lock requests must reach the same server with the same meaning as
// Git LFS, and must step aside whenever Git LFS would do something different.
const { test, expect } = require('@playwright/test')
const fs = require('fs'), http = require('http'), path = require('path')
const { component } = require('./renderer-harness')
const { DIST, git, tmpDir, cleanup } = require('./helpers')
const runner = require(path.join(DIST, 'util/dugite-exec'))
const { openLockApi } = require(path.join(DIST, 'util/lfs-lock-api'))
const { gitService } = require(path.join(DIST, 'services/GitService'))
test.afterAll(cleanup)

async function setup(run, { files = 20, respond } = {}) {
  const repo = tmpDir('lock-api-'), names = Array.from({ length: files }, (_, i) => `Content/Map ${i}/F[${i}].uasset`)
  git(repo, 'init', '-qb', 'main'); git(repo, 'config', 'user.name', 'me'); git(repo, 'config', 'user.email', 'me@test.local')
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.uasset lockable\n')
  for (const name of names) { fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true }); fs.writeFileSync(path.join(repo, name), 'asset ' + name) }
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'files')
  const locks = new Map(), requests = []
  const add = (file, id, owner = 'me') => locks.set(id, { id, path: file, owner: { name: owner }, locked_at: new Date().toISOString() })
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk
    const body = raw ? JSON.parse(raw) : undefined, route = req.url.replace(/^\/repo\.git\/info\/lfs/, '').replace(/\?.*/, '')
    requests.push({ method: req.method, route, body, headers: req.headers })
    const send = (status, data, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/vnd.git-lfs+json', ...headers }); res.end(JSON.stringify(data)) }
    if (respond?.({ req, route, body, send, requests, locks })) return
    const all = [...locks.values()], id = route.match(/^\/locks\/(.+)\/unlock$/)?.[1]
    if (route === '/locks/verify') return send(200, { ours: all.filter(l => l.owner.name === 'me'), theirs: all.filter(l => l.owner.name !== 'me') })
    if (id) {
      const lock = locks.get(decodeURIComponent(id))
      if (!lock) return send(404, { message: 'Lock not found' })
      if (lock.owner.name !== 'me' && !body.force) return send(403, { message: 'You do not own this lock' })
      locks.delete(lock.id); return send(200, { lock })
    }
    if (route === '/locks' && req.method === 'POST') {
      if (all.some(l => l.path === body.path)) return send(409, { lock: all.find(l => l.path === body.path), message: 'already created lock' })
      add(body.path, 'new-' + body.path); return send(201, { lock: locks.get('new-' + body.path) })
    }
    if (route === '/locks') { const wanted = new URL(req.url, 'http://x').searchParams; return send(200, { locks: all.filter(l => (!wanted.get('id') || l.id === wanted.get('id')) && (!wanted.get('path') || l.path === wanted.get('path'))) }) }
    send(404, { message: 'unknown path' })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const remote = `http://127.0.0.1:${server.address().port}/repo.git`
  git(repo, 'remote', 'add', 'origin', remote)
  const commands = []
  const watched = Object.fromEntries(['exec', 'execWithStdin'].map(name => [name, (args, ...rest) => { commands.push(args); return runner[name](args, ...rest) }]))
  const { lockService } = component('electron/services/LockService.ts', {
    electron: { BrowserWindow: { getAllWindows: () => [] } },
    './AuthService': { authService: { getCurrentToken: async () => null, listAccounts: () => ({ accounts: [], currentAccountId: 'me' }) } },
    './GitService': { gitService: { getRemoteUrl: async () => remote, lfsTrackedFiles: async () => names, changedPathsUnguarded: gitService.changedPathsUnguarded.bind(gitService) } },
    './HeatmapService': { heatmapService: { recordLockEvent() {}, recordLockEvents() {} } },
    '../util/dugite-exec': { ...runner, ...watched },
    '../util/lfs-lock-api': { openLockApi }, '../util/unlock-permissions': require(path.join(DIST, 'util/unlock-permissions')),
  }).exports
  const cliCalls = verb => commands.filter(args => args.includes('lfs') && args.includes(verb)).length
  try { await run({ repo, names, locks, add, requests, remote, lockService, cliCalls, writable: name => (fs.statSync(path.join(repo, name)).mode & 0o200) !== 0 }) }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
}
const unlocks = requests => requests.filter(r => /\/unlock$/.test(r.route))
const plain = ({ method, route, body, headers }) => ({ method, route, body, accept: headers.accept, type: headers['content-type'].split(';')[0], auth: headers.authorization })

test('a direct unlock and lock send exactly what Git LFS sends', async () => {
  for (const configure of [() => {}, repo => { git(repo, 'config', 'branch.main.remote', 'origin'); git(repo, 'config', 'branch.main.merge', 'refs/heads/trunk') },
    repo => { git(repo, 'config', 'push.default', 'current'); git(repo, 'config', 'branch.main.remote', 'origin'); git(repo, 'config', 'branch.main.merge', 'refs/heads/trunk') }]) {
    await setup(async ({ repo, names, add, requests }) => {
      configure(repo)
      const api = await openLockApi(repo, [])
      add(names[0], 'one/two'); await runner.exec(['lfs', 'unlock', '--id=one/two'], repo).catch(() => {})
      add(names[0], '7'); await runner.exec(['lfs', 'unlock', '--id=7'], repo)
      add(names[0], '7'); expect((await api.unlock('7', false)).kind).toBe('done')
      const sevens = unlocks(requests).filter(r => r.route === '/locks/7/unlock').map(plain)
      expect(sevens).toHaveLength(2)
      expect({ ...sevens[1], accept: '' }).toEqual({ ...sevens[0], accept: '' })
      await runner.exec(['lfs', 'lock', names[1]], repo); await api.unlock('new-' + names[1], false)
      expect(await api.lock(names[1])).toMatchObject({ kind: 'done', lock: { path: names[1] } })
      const created = requests.filter(r => r.route === '/locks' && r.method === 'POST').map(plain)
      expect({ ...created[1], accept: '' }).toEqual({ ...created[0], accept: '' })
    }, { files: 2 })
  }
})

test('a large batch unlocks directly but still refuses changed files, foreign locks and replaced locks', async () => {
  await setup(async ({ repo, names, locks, add, requests, lockService, cliCalls, writable }) => {
    names.forEach((name, i) => add(name, String(i), i === 3 ? 'ann' : 'me'))
    fs.writeFileSync(path.join(repo, names[1]), 'edited'); fs.writeFileSync(path.join(repo, names[2]), 'staged'); git(repo, 'add', '--', ':(literal)' + names[2])
    fs.rmSync(path.join(repo, names[4])); git(repo, 'commit', '-qm', 'remove', '--', ':(literal)' + names[4])
    locks.delete('5'); locks.delete('6'); add(names[6], '600')
    const steps = []
    const result = await lockService.unlockFiles(repo, names.map((filePath, i) => ({ filePath, lockId: String(i) })), 'me', 'me', step => steps.push(step))
    const failed = Object.fromEntries(result.failed.map(f => [names.indexOf(f.filePath), f.error]))
    expect(Object.keys(failed)).toEqual(expect.arrayContaining(['1', '2', '3', '6'])); expect(result.failed).toHaveLength(4)
    expect(failed[1]).toContain('uncommitted changes'); expect(failed[2]).toContain('uncommitted changes')
    expect(failed[3]).toContain('You do not own this lock'); expect(failed[6]).toContain('still locked')
    expect(result.unlocked).toHaveLength(16)
    expect([...locks.keys()].sort()).toEqual(['1', '2', '3', '600'])
    expect(unlocks(requests).map(r => r.route)).not.toEqual(expect.arrayContaining(['/locks/1/unlock']))
    expect(cliCalls('unlock')).toBe(0)
    expect(writable(names[0])).toBe(false); expect(writable(names[1])).toBe(true); expect(writable(names[3])).toBe(true); expect(writable(names[6])).toBe(true)
    expect(steps.at(-1)).toMatchObject({ id: 'unlock-batch', status: 'error', current: 20, total: 20 })
  })
})

test('force applies only to the files that ask for it', async () => {
  await setup(async ({ repo, names, locks, add, requests, lockService }) => {
    names.forEach((name, i) => add(name, String(i), 'ann'))
    fs.writeFileSync(path.join(repo, names[0]), 'edited')
    const result = await lockService.unlockFiles(repo, names.map((filePath, i) => ({ filePath, lockId: String(i), force: i < 10 })))
    expect(result.unlocked.sort()).toEqual(names.slice(0, 10).sort()); expect(locks.size).toBe(10)
    expect(unlocks(requests).filter(r => r.body.force)).toHaveLength(10)
  })
})

test('rejected credentials and broken connections hand the batch to Git LFS without losing a file', async () => {
  for (const failure of ['401', 'broken', '500']) {
    let own = 0
    await setup(async ({ repo, names, locks, add, lockService, cliCalls }) => {
      names.forEach((name, i) => add(name, String(i)))
      const result = await lockService.unlockFiles(repo, names.map((filePath, i) => ({ filePath, lockId: String(i) })))
      expect(result.failed).toEqual([]); expect(result.unlocked).toHaveLength(10); expect(locks.size).toBe(0)
      expect(cliCalls('unlock')).toBe(10)
      if (failure !== '500') expect(own).toBeLessThanOrEqual(8)
    }, { files: 10, respond: ({ req, route, send, locks }) => {
      if (!/\/unlock$/.test(route) || !/Lucid/.test(req.headers['user-agent'])) return false
      own++
      if (failure === '401') send(401, { message: 'Credentials needed' })
      else if (failure === '500') send(500, { message: 'oops' })
      // The server released the lock, but the answer never arrived.
      else { locks.delete(route.split('/')[2]); req.socket.destroy() }
      return true
    } })
  }
})

test('a rate limit pauses the batch and then finishes it', async () => {
  let refused = 0
  await setup(async ({ repo, names, add, lockService, cliCalls }) => {
    names.forEach((name, i) => add(name, String(i)))
    const started = Date.now()
    const result = await lockService.unlockFiles(repo, names.map((filePath, i) => ({ filePath, lockId: String(i) })))
    expect(result.failed).toEqual([]); expect(result.unlocked).toHaveLength(20)
    expect(Date.now() - started).toBeGreaterThan(950); expect(cliCalls('unlock')).toBe(0)
  }, { respond: ({ route, send }) => {
    if (!/\/unlock$/.test(route) || refused >= 5) return false
    refused++; send(429, { message: 'slow down' }, { 'Retry-After': '1' }); return true
  } })
})

test('a long rate limit ends the batch at once and names every lock that is still held', async () => {
  let asked = 0
  await setup(async ({ repo, names, locks, add, lockService, cliCalls }) => {
    names.forEach((name, i) => add(name, String(i)))
    const result = await lockService.unlockFiles(repo, names.map((filePath, i) => ({ filePath, lockId: String(i) })))
    expect(result.unlocked).toEqual([]); expect(result.failed).toHaveLength(20); expect(locks.size).toBe(20)
    expect(result.failed.every(f => f.error.includes('Try again in 60 minutes'))).toBe(true)
    expect(asked).toBeLessThanOrEqual(8); expect(cliCalls('unlock')).toBe(0)
  }, { respond: ({ route, send }) => {
    if (!/\/unlock$/.test(route)) return false
    asked++; send(403, { message: 'You have exceeded a secondary rate limit' }, { 'Retry-After': '3600' }); return true
  } })
})

test('locking a folder goes to the server directly, makes files writable and reports refusals', async () => {
  await setup(async ({ repo, names, locks, add, requests, lockService, cliCalls, writable }) => {
    for (const name of names) fs.chmodSync(path.join(repo, name), 0o444)
    add(names[0], 'other', 'ann')
    expect(await lockService.lockFolder(repo, 'Content')).toEqual({ locked: 18, skipped: 1, failed: 1 })
    expect(locks.size).toBe(19); expect(cliCalls('lock')).toBe(0)
    expect(writable(names[0])).toBe(false); expect(writable(names[2])).toBe(true)
    expect(requests.filter(r => r.route === '/locks' && r.method === 'POST')).toHaveLength(19)
    for (const name of names) fs.chmodSync(path.join(repo, name), 0o644)
  }, { respond: ({ req, route, body, send }) => {
    if (route !== '/locks' || req.method !== 'POST' || !body.path.includes('F[1].')) return false
    send(409, { message: 'already created lock' }); return true
  } })
})

test('the token goes only to its own origin, and custom routing leaves everything to Git LFS', async () => {
  const repo = tmpDir('lock-api-route-'); git(repo, 'init', '-qb', 'main')
  const original = global.fetch, sent = []
  global.fetch = async (url, options) => { sent.push({ url, options }); return new Response('{"lock":{"id":"1","path":"a"}}', { status: 200 }) }
  const args = runner.gitAuthArgs('secret-token', 'https://github.com/owner/repo.git')
  const open = async () => { sent.length = 0; const api = await openLockApi(repo, args); if (api) await api.unlock('1', false); return api }
  try {
    git(repo, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git')
    await open()
    expect(sent[0].url).toBe('https://github.com/owner/repo.git/info/lfs/locks/1/unlock')
    expect(sent[0].options.redirect).toBe('error')
    expect(Buffer.from(sent[0].options.headers.Authorization.split(' ')[1], 'base64').toString()).toBe('x-access-token:secret-token')
    git(repo, 'config', 'lfs.url', 'https://lfs.example.test/owner/repo')
    await open(); expect(sent[0].url).toContain('lfs.example.test'); expect(sent[0].options.headers.Authorization).toBeUndefined()
    git(repo, 'config', '--unset', 'lfs.url')
    for (const [key, value] of [['lfs.pushurl', 'https://x.test'], ['http.proxy', 'http://proxy.test'], ['http.https://github.com/.extraheader', 'X: y'], ['remote.origin.pushurl', 'https://x.test/r'], ['branch.main.pushRemote', 'fork']]) {
      git(repo, 'config', key, value); expect(await open(), key).toBeNull(); git(repo, 'config', '--unset', key)
    }
    fs.writeFileSync(path.join(repo, '.lfsconfig'), '[lfs]\n\tpushurl = https://x.test\n'); expect(await open()).toBeNull(); fs.rmSync(path.join(repo, '.lfsconfig'))
    git(repo, 'remote', 'set-url', 'origin', 'git@github.com:owner/repo.git'); expect(await open()).toBeNull()
    git(repo, 'remote', 'set-url', 'origin', 'https://user:pw@github.com/owner/repo.git'); expect(await open()).toBeNull()
  } finally { global.fetch = original }
})
