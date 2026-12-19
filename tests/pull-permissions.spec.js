const { test, expect } = require('@playwright/test')
const fs = require('fs')
const path = require('path')
const { DIST, git, tmpDir, cleanup } = require('./helpers')
const { gitService } = require(path.join(DIST, 'services/GitService'))
const { lockService } = require(path.join(DIST, 'services/LockService'))
const { logService } = require(path.join(DIST, 'services/LogService'))
test.afterAll(cleanup)

function fixture() {
  const origin = tmpDir('pull-origin-'), repo = tmpDir('pull-client-')
  git(origin, 'init', '-q', '-b', 'main')
  git(origin, 'config', 'user.name', 'Test')
  git(origin, 'config', 'user.email', 'test@example.com')
  fs.writeFileSync(path.join(origin, '.gitattributes'), '*.uasset lockable -text\n')
  fs.writeFileSync(path.join(origin, 'local.uasset'), 'base')
  git(origin, 'add', '.')
  git(origin, 'commit', '-qm', 'base')
  git(repo, 'clone', '-q', origin, '.')
  git(repo, 'lfs', 'install', '--local')
  fs.chmodSync(path.join(repo, 'local.uasset'), 0o644)
  fs.writeFileSync(path.join(repo, 'local.uasset'), 'mine')
  for (const file of ['owned.uasset', 'new [1].uasset']) fs.writeFileSync(path.join(origin, file), 'incoming')
  git(origin, 'add', '.')
  git(origin, 'commit', '-qm', 'incoming')
  git(repo, 'fetch', '-q')
  return { repo, origin }
}
const writable = (repo, file) => Boolean(fs.statSync(path.join(repo, file)).mode & 0o200)

test('stock hook fast-forward scopes permissions and preserves local edits and owned files', async () => {
  const { repo } = fixture()
  const steps = [], logs = []
  const info = logService.info, cached = lockService.withCachedLockPaths
  logService.info = (tag, line) => { if (tag === 'git.pull') logs.push(line) }
  lockService.withCachedLockPaths = (_, fn) => fn(async () => new Set(['owned.uasset']))
  try { await gitService.pull(repo, step => steps.push(step)) }
  finally { logService.info = info; lockService.withCachedLockPaths = cached }
  expect(logs.join(' ')).toContain('Checked 2 incoming paths')
  expect(JSON.parse(logs.find(line => line.startsWith('{')))).toMatchObject({
    success: true, permissions: 'scoped', fetchMs: expect.any(Number), postHeadMs: expect.any(Number),
  })
  expect(steps.some(s => s.id === 'pull-permissions' && s.current === 2)).toBe(true)
  expect(writable(repo, 'owned.uasset')).toBe(true)
  expect(writable(repo, 'new [1].uasset')).toBe(false)
  expect(writable(repo, 'local.uasset')).toBe(true)
  expect(fs.readFileSync(path.join(repo, 'local.uasset'), 'utf8')).toBe('mine')
  expect(git(repo, 'config', '--list')).not.toContain('lfs.setlockablereadonly=false')
})

test('a refused fast-forward preserves local content and writable permissions', async () => {
  const { repo } = fixture()
  const local = path.join(repo, 'owned.uasset')
  fs.writeFileSync(local, 'untracked work')
  const head = git(repo, 'rev-parse', 'HEAD')
  await expect(gitService.pull(repo)).rejects.toThrow(/overwritten/i)
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
  expect(fs.readFileSync(local, 'utf8')).toBe('untracked work')
  expect(writable(repo, 'owned.uasset')).toBe(true)
  expect(writable(repo, 'local.uasset')).toBe(true)
})

test('custom post-merge hook runs with original policy', async () => {
  const { repo } = fixture()
  fs.writeFileSync(path.join(repo, '.git/hooks/post-merge'), '#!/bin/sh\ngit config --get lfs.setlockablereadonly > marker || echo default > marker\n')
  const steps = []
  await gitService.pull(repo, s => steps.push(s.id))
  expect(fs.readFileSync(path.join(repo, 'marker'), 'utf8').trim()).toBe('default')
  expect(steps).not.toContain('pull-permissions')
})

test('a change to lock rules keeps the native hook for previously untouched assets', async () => {
  const { repo, origin } = fixture()
  fs.appendFileSync(path.join(origin, '.gitattributes'), '*.umap lockable -text\n')
  git(origin, 'commit', '-qam', 'change locking rules')
  git(repo, 'fetch', '-q')
  const steps = []
  await gitService.pull(repo, s => steps.push(s.id))
  expect(steps).not.toContain('pull-permissions')
  expect(writable(repo, 'new [1].uasset')).toBe(false)
})

test('cold local lock cache makes incoming assets read-only without touching unrelated work', async () => {
  const { repo } = fixture()
  const steps = []
  await gitService.pull(repo, s => steps.push(s))
  expect(steps.some(s => s.id === 'pull-permissions' && s.current === 2)).toBe(true)
  expect(writable(repo, 'new [1].uasset')).toBe(false)
  expect(writable(repo, 'local.uasset')).toBe(true)
})

test('a failed ownership lookup runs native recovery without another pull', async () => {
  const { repo } = fixture()
  const steps = []
  const cached = lockService.withCachedLockPaths
  lockService.withCachedLockPaths = (_, fn) => fn(async () => { throw Error('unreadable cache') })
  try { await gitService.pull(repo, s => steps.push(s.label)) }
  finally { lockService.withCachedLockPaths = cached }
  expect(steps).toContain('Checking all LFS file permissions')
  expect(writable(repo, 'new [1].uasset')).toBe(false)
})

test('a moved remote target falls back to native permission handling', async () => {
  const { repo, origin } = fixture()
  fs.writeFileSync(path.join(origin, 'extra.uasset'), 'late arrival')
  git(origin, 'add', '.')
  git(origin, 'commit', '-qm', 'newer')
  const steps = []
  await gitService.pull(repo, s => steps.push(s.label))
  expect(steps).toContain('Checking all LFS file permissions')
  expect(writable(repo, 'extra.uasset')).toBe(false)
})

test('pull reports real git phases, identifies a slow hook and leaves a custom hook intact', async () => {
  const { repo } = fixture()
  fs.writeFileSync(path.join(repo, '.git/hooks/post-merge'), '#!/bin/sh\n"' + process.execPath.replaceAll('\\', '/') + '" -e "setTimeout(() => {}, 5400)"\n')
  const info = logService.info, warn = logService.warn, logs = [], steps = []
  logService.info = logService.warn = (tag, message) => logs.push([tag, message])
  try { await gitService.pull(repo, step => steps.push(step)) }
  finally { logService.info = info; logService.warn = warn }
  const timing = JSON.parse(logs.find(([tag]) => tag === 'git.pull.timings')[1])
  expect(timing).toMatchObject({ fetch: { count: 1 }, merge: { count: 1 } })
  expect(timing['post-merge'].longestMs).toBeGreaterThanOrEqual(5000)
  expect(logs.filter(([tag]) => tag === 'git.pull.hook')).toHaveLength(1)
  expect(steps.some(step => step.label.includes('post-merge'))).toBe(true)
  expect(steps.filter(step => step.id.startsWith('pull-')).every(step =>
    step.progress === undefined && step.overallProgress === undefined)).toBe(true)
})

test('native merge hook revisits unrelated lockable files even with no content changes', async () => {
  const { repo } = fixture()
  const file = 'local.uasset'
  git(repo, 'restore', file)
  fs.chmodSync(path.join(repo, file), 0o644)
  expect(writable(repo, file)).toBe(true)
  git(repo, 'lfs', 'post-merge', '0')
  expect(fs.readFileSync(path.join(repo, file), 'utf8')).toBe('base')
  expect(writable(repo, file)).toBe(false)
})

test('pull trace strips split credentials and retains ordinary progress and failures', () => {
  const { PullTrace } = require(path.join(DIST, 'util/pull-trace'))
  const trace = new PullTrace()
  const raw = Buffer.from('Receiving objects: 20%\r{"event":"start","argv":["secret"]}\n' +
    '{"event":"child_start","sid":"one","child_id":1,"argv":["secret"]}\n' +
    '{"event":"child_exit","sid":"one","child_id":1,"t_rel":0.42,"code":0}\n' +
    'fatal: failed é')
  const logs = [], info = logService.info
  logService.info = (tag, message) => logs.push(message)
  try {
    const output = Array.from(raw, byte => trace.stderr(Buffer.from([byte]))).join('') + trace.stderr()
    trace.close()
    expect(output).toBe('Receiving objects: 20%\rfatal: failed é')
    expect(logs.join('')).not.toContain('secret')
    expect(JSON.parse(logs[0]).other.totalMs).toBe(420)
  } finally { logService.info = info }
})

test('a quiet pull shows the last reported phase and elapsed time without predicting an ETA', () => {
  const { component } = require('./renderer-harness')
  const now = Date.now()
  const operation = { isRunning: true, label: 'Pulling…', startedAt: now - 54000, latestStepAt: now - 30000,
    latestStep: { id: 'receive', label: 'Receiving remote objects', progress: 12 } }
  const view = component('src/components/layout/StatusBar.tsx', {
    '@/stores/repoStore': { useRepoStore: () => ({}) },
    '@/stores/operationStore': { useOperationStore: () => operation },
    '@/stores/authStore': { useAuthStore: () => ({ repoPermissions: {}, permissionFetching: {} }) },
    '@/lib/fetchActivity': { useFetchActivity: () => undefined },
  }, { __APP_VERSION__: 'test' })
  const text = JSON.stringify(view.render('StatusBar'))
  expect(text).toContain('Receiving remote objects')
  expect(text).toMatch(/5[45]s/)
  expect(text).not.toMatch(/Waiting for remote|s left|% overall/)
})
