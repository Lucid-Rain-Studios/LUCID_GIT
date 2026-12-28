// PR monitoring: finds merged work with a fixed number of git calls, never
// overwrites a change made while it was waiting, and keeps its state file small.
const { test, expect } = require('@playwright/test')
const fs = require('fs'), path = require('path'), crypto = require('crypto')
const { tmpDir, cleanup, git, DIST } = require('./helpers')
const { component } = require('./renderer-harness')
const { execSafe } = require(path.join(DIST, 'util/dugite-exec'))
test.afterAll(cleanup)

const SLUG = { owner: 'o', repo: 'r' }
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
const lock = (file, login = 'me') => ({ id: file, path: file, owner: { login } })

function monitor({ locks = [], changes = [], prStatus, run = execSafe, listLocks } = {}) {
  const dir = tmpDir('lg-prm-'), calls = [], pushed = []
  const service = component('electron/services/PRMonitorService.ts', {
    electron: { app: { getPath: () => dir }, BrowserWindow: { getAllWindows: () => [] } },
    '../util/dugite-exec': { execSafe: (args, repo) => { calls.push(args[0]); return run(args, repo) } },
    './NotificationService': { notificationService: { list: () => [], push: (repo, type, title, body, meta) => { pushed.push({ type, meta }); return { type, meta } } } },
    './DesktopNotificationService': { desktopNotificationService: { notify: () => {} } },
    './AuthService': { authService: { getCurrentToken: async () => 'token', listAccounts: () => ({ currentAccountId: '1', accounts: [{ userId: '1', login: 'me' }] }) } },
    './GitHubService': { gitHubService: { getPRStatus: prStatus } },
    './GitService': { gitService: { cachedStatus: async () => changes.map(file => ({ path: file })), defaultBranchRef: async () => ({ ref: 'refs/heads/main' }) } },
    './LockService': { lockService: { listLocks: listLocks ?? (async () => locks) } },
  }).exports.prMonitorService
  const file = repo => path.join(dir, 'prMonitor-' + crypto.createHash('md5').update(repo).digest('hex').slice(0, 8) + '.json')
  return { service, calls, pushed, file, read: repo => JSON.parse(fs.readFileSync(file(repo), 'utf8')) }
}

function mergedRepo() {
  const repo = tmpDir('lg-prm-repo-'), write = (name, text) => fs.writeFileSync(path.join(repo, name), text)
  git(repo, 'init', '-qb', 'main'); git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.com')
  const merged = Array.from({ length: 30 }, (_, i) => `asset ${i}.txt`).concat('é.txt')
  for (const name of [...merged, 'untouched.txt', 'unmerged.txt', 'editing.txt', 'deleted.txt']) write(name, 'before ' + name)
  write('moved.txt', 'the same long content\n'.repeat(50))
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base'); git(repo, 'checkout', '-qb', 'work')
  for (const name of [...merged, 'editing.txt']) write(name, 'after ' + name)
  git(repo, 'rm', '-q', 'deleted.txt'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'work')
  // The same content reaches main as a squash, then main also renames a file.
  git(repo, 'checkout', '-q', 'main'); git(repo, 'merge', '-q', '--squash', 'work'); git(repo, 'commit', '-qm', 'squash')
  git(repo, 'checkout', '-q', 'work')
  write('unmerged.txt', 'only on work'); write('moved.txt', 'the same long content\n'.repeat(50) + 'edit\n')
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'more work')
  git(repo, 'checkout', '-q', 'main'); git(repo, 'mv', 'moved.txt', 'moved elsewhere.txt'); git(repo, 'commit', '-qm', 'rename'); git(repo, 'checkout', '-q', 'work')
  return { repo, merged }
}

test('merged files are found with a fixed number of git calls and only alert once', async () => {
  const { repo, merged } = mergedRepo()
  const locks = [...merged, 'untouched.txt', 'unmerged.txt', 'editing.txt', 'deleted.txt', 'moved.txt'].map(name => lock(name))
  const m = monitor({ locks: [...locks, lock('someone.txt', 'other')], changes: ['editing.txt'] })
  await m.service.checkMainMerges(repo)

  expect(m.pushed).toHaveLength(1)
  expect([...m.pushed[0].meta.availableToUnlock].sort()).toEqual([...merged].sort())
  expect(m.pushed[0].meta.containsLocalChanges).toEqual(['editing.txt'])
  expect(m.calls.length).toBeLessThanOrEqual(5)
  const hashes = m.read(repo).notifiedMainMerges
  for (const name of merged) expect(hashes[name]).toBe(git(repo, 'rev-parse', 'main:' + name).trim())

  // Nothing changed: no second alert and no write.
  const before = fs.statSync(m.file(repo), { bigint: true })
  await m.service.checkMainMerges(repo)
  const after = fs.statSync(m.file(repo), { bigint: true })
  expect(m.pushed).toHaveLength(1)
  expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs])
})

test('a comparison that fails never reports unmerged work as merged', async () => {
  const { repo } = mergedRepo()
  let diffs = 0
  const m = monitor({ locks: [lock('unmerged.txt')], run: (args, cwd) =>
    /^diff/.test(args[0]) && ++diffs === 2 ? Promise.resolve({ exitCode: 128, stdout: '', stderr: 'failed' }) : execSafe(args, cwd) })
  await m.service.checkMainMerges(repo)
  expect(diffs).toBe(2); expect(m.pushed).toEqual([])
})

test('a PR created while a check is waiting on GitHub is still tracked', async () => {
  const wait = deferred(), asked = deferred()
  const m = monitor({ prStatus: async () => { asked.resolve(); return wait.promise } })
  m.service.recordPR('repo', 1, 'o', 'r', ['a'], 'First')
  const check = m.service.check('repo', SLUG); await asked.promise
  m.service.recordPR('repo', 2, 'o', 'r', ['b'], 'Second')
  wait.resolve({ state: 'closed', merged: true, title: 'First' }); await check
  const { trackedPRs } = m.read('repo')
  expect(trackedPRs['1']).toMatchObject({ state: 'closed-merged', followupPending: false })
  expect(trackedPRs['2']).toMatchObject({ state: 'open', title: 'Second', lockedFiles: ['b'] })
})

test('a PR created while the status is being worked out is still tracked', async () => {
  const wait = deferred(), asked = deferred()
  const m = monitor({ run: async () => ({ exitCode: 1, stdout: '', stderr: '' }), listLocks: async () => { asked.resolve(); await wait.promise; return [] } })
  fs.writeFileSync(m.file('repo'), JSON.stringify({ trackedPRs: { 1: { ...SLUG, lockedFiles: ['a'], state: 'closed-merged', title: 'First', recordedAt: '' } } }))
  const status = m.service.getStatus('repo'); await asked.promise
  m.service.recordPR('repo', 2, 'o', 'r', ['b'], 'Second')
  wait.resolve(); await status
  const { trackedPRs } = m.read('repo')
  expect(trackedPRs['1'].resolved).toBe(true); expect(trackedPRs['2'].title).toBe('Second')
})

test('finished PRs drop their file lists while unfinished ones keep them', async () => {
  const pr = extra => ({ ...SLUG, lockedFiles: ['a', 'b'], title: 'PR', recordedAt: '', ...extra })
  const m = monitor()
  fs.writeFileSync(m.file('repo'), JSON.stringify({ trackedPRs: {
    1: pr({ state: 'closed-merged', resolved: true }), 2: pr({ state: 'open' }), 3: pr({ state: 'closed-merged' }),
    4: pr({ state: 'closed-merged', followupPending: true }), 5: pr({ state: 'closed-denied' }),
  } }))
  m.service.markResolved('repo', 5)
  const lists = Object.fromEntries(Object.entries(m.read('repo').trackedPRs).map(([n, p]) => [n, p.lockedFiles.length]))
  expect(lists).toEqual({ 1: 0, 2: 2, 3: 2, 4: 2, 5: 0 })
  expect(m.read('repo').trackedPRs['1']).toMatchObject({ state: 'closed-merged', resolved: true })
})

test('matching a very large PR against a very large lock list does not stall the app', async () => {
  const name = i => 'Content/__ExternalActors__/Maps/World/A/' + String(i).padStart(24, '0') + '.uasset'
  const locks = Array.from({ length: 9000 }, (_, i) => lock(name(i)))
  // None of the PR's files are locked any more: the slowest case for a list search.
  const files = Array.from({ length: 9000 }, (_, i) => name(i + 9000)).concat(name(1))
  const m = monitor({ locks })
  const started = performance.now()
  const result = await m.service.resolveMergedPRLockState('repo', files, 'me', new Set())
  expect(result).toEqual({ availableToUnlock: [name(1)], containsLocalChanges: [] })
  expect(performance.now() - started).toBeLessThan(150)
})
