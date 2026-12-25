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
    '@/stores/repoStore': { useRepoStore: fn => fn({}) },
    '@/stores/operationStore': { useOperationStore: fn => fn(operation) },
    '@/stores/authStore': { useAuthStore: () => ({ repoPermissions: {}, permissionFetching: {} }) },
    '@/lib/fetchActivity': { useFetchActivity: () => undefined },
  }, { __APP_VERSION__: 'test' })
  const text = JSON.stringify(view.render('StatusBar'))
  expect(text).toContain('Receiving remote objects')
  expect(text).toMatch(/5[45]s/)
  expect(text).not.toMatch(/Waiting for remote|s left|% overall/)
})

function divergent() {
  const pair = fixture()
  const { repo } = pair
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'config', 'pull.rebase', 'false')
  fs.writeFileSync(path.join(repo, 'ours.uasset'), 'local commit')
  git(repo, 'add', 'ours.uasset')
  git(repo, '-c', 'core.hooksPath=', 'commit', '-qm', 'local change')
  for (const file of ['ours.uasset', 'local.uasset']) fs.chmodSync(path.join(repo, file), 0o644)
  return pair
}

async function observedPull(repo) {
  const info = logService.info, logs = []
  logService.info = (tag, message) => { if (tag === 'git.pull') logs.push(message) }
  try { await gitService.pull(repo) }
  finally { logService.info = info }
  return { timing: JSON.parse(logs.find(s => s.startsWith('{'))), logs: logs.join('\n') }
}

test('divergent pull scopes only incoming paths and preserves local permission bits and bytes', async () => {
  const { repo } = divergent()
  const head = git(repo, 'rev-parse', 'HEAD').trim()
  const remote = git(repo, 'rev-parse', '@{u}').trim()
  const cached = lockService.withCachedLockPaths
  lockService.withCachedLockPaths = (_, fn) => fn(async () => new Set(['owned.uasset']))
  try {
    const { timing, logs } = await observedPull(repo)
    expect(timing.permissions).toBe('scoped-merge')
    expect(logs).toContain('Checked 2 incoming paths')
  } finally { lockService.withCachedLockPaths = cached }
  expect(git(repo, 'show', '-s', '--format=%P', 'HEAD').trim()).toBe(head + ' ' + remote)
  expect(writable(repo, 'new [1].uasset')).toBe(false)
  for (const name of ['owned.uasset', 'ours.uasset', 'local.uasset']) expect(writable(repo, name)).toBe(true)
  expect(fs.readFileSync(path.join(repo, 'local.uasset'), 'utf8')).toBe('mine')
  expect(fs.readFileSync(path.join(repo, 'ours.uasset'), 'utf8')).toBe('local commit')
  expect(git(repo, 'config', '--list')).not.toContain('lfs.setlockablereadonly=false')
})

test('a remote advance after divergent planning reconciles the real result with native LFS', async () => {
  const { repo, origin } = divergent()
  fs.writeFileSync(path.join(origin, 'late.uasset'), 'latest')
  git(origin, 'add', '.')
  git(origin, 'commit', '-qm', 'late arrival')
  const { logs } = await observedPull(repo)
  expect(logs).toContain('Permission recovery took')
  expect(writable(repo, 'late.uasset')).toBe(false)
  expect(git(repo, 'rev-parse', 'HEAD^2')).toBe(git(origin, 'rev-parse', 'HEAD'))
})

test('a custom commit hook keeps the native environment on divergent pulls', async () => {
  const { repo } = divergent()
  fs.writeFileSync(path.join(repo, '.git/hooks/commit-msg'), '#!/bin/sh\ngit config --get lfs.setlockablereadonly > policy || echo default > policy\n', { mode: 0o755 })
  expect((await observedPull(repo)).timing.permissions).toBe('native')
  expect(fs.readFileSync(path.join(repo, 'policy'), 'utf8').trim()).toBe('default')
})

test('divergence with local attribute edits keeps native LFS', async () => {
  const { repo } = divergent()
  fs.appendFileSync(path.join(repo, '.gitattributes'), '*.umap lockable -text\n')
  git(repo, 'add', '.gitattributes')
  git(repo, '-c', 'core.hooksPath=', 'commit', '-qm', 'local policy')
  expect((await observedPull(repo)).timing.permissions).toBe('native')
})

test('a divergent fast-forward-only pull refuses the merge without changing the index', async () => {
  const { repo } = divergent()
  git(repo, 'config', 'pull.ff', 'only')
  const head = git(repo, 'rev-parse', 'HEAD'), index = git(repo, 'write-tree')
  await expect(gitService.pull(repo)).rejects.toThrow(/fast.forward/i)
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
  expect(git(repo, 'write-tree')).toBe(index)
  expect(writable(repo, 'local.uasset')).toBe(true)
})

test('divergent pull materializes incoming LFS objects and leaves unrelated local edits alone', async () => {
  const origin = tmpDir('lg-lfs-remote-'), repo = tmpDir('lg-lfs-receiver-')
  git(origin, 'init', '-q', '-b', 'main')
  git(origin, 'lfs', 'install', '--local')
  git(origin, 'config', 'user.name', 'Test')
  git(origin, 'config', 'user.email', 'test@example.com')
  fs.writeFileSync(path.join(origin, '.gitattributes'), '*.uasset filter=lfs diff=lfs merge=binary -text lockable\n')
  fs.writeFileSync(path.join(origin, 'base.txt'), 'base')
  git(origin, 'add', '.')
  git(origin, 'commit', '-qm', 'base')
  git(repo, 'clone', '-q', origin, '.')
  git(repo, 'lfs', 'install', '--local')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.com')
  fs.writeFileSync(path.join(repo, 'mine.txt'), 'local')
  git(repo, 'add', 'mine.txt')
  git(repo, 'commit', '-qm', 'local change')
  fs.writeFileSync(path.join(repo, 'base.txt'), 'uncommitted edit')
  const bytes = Buffer.alloc(65536, 42)
  fs.writeFileSync(path.join(origin, 'incoming.uasset'), bytes)
  git(origin, 'add', '.')
  git(origin, 'commit', '-qm', 'incoming LFS asset')
  git(repo, 'fetch', '-q')
  const { timing, logs } = await observedPull(repo)
  expect(timing.permissions).toBe('scoped-merge')
  expect(logs).toContain('Checked 1 incoming paths')
  expect(git(repo, 'show', 'HEAD:incoming.uasset')).toContain('version https://git-lfs.github.com/spec/v1')
  expect(fs.readFileSync(path.join(repo, 'incoming.uasset')).equals(bytes)).toBe(true)
  expect(writable(repo, 'incoming.uasset')).toBe(false)
  expect(fs.readFileSync(path.join(repo, 'base.txt'), 'utf8')).toBe('uncommitted edit')
})

test('an overlapping divergent pull keeps native conflict handling and does not run scoped reconciliation', async () => {
  const { repo } = divergent()
  fs.writeFileSync(path.join(repo, 'owned.uasset'), 'colliding local change')
  git(repo, 'add', 'owned.uasset')
  git(repo, '-c', 'core.hooksPath=', 'commit', '-qm', 'overlapping local history')
  const head = git(repo, 'rev-parse', 'HEAD')
  const info = logService.info, logs = []
  logService.info = (tag, message) => { if (tag === 'git.pull') logs.push(message) }
  try { await expect(gitService.pull(repo)).rejects.toThrow(/conflict/i) }
  finally { logService.info = info }
  expect(JSON.parse(logs.find(s => s.startsWith('{'))).permissions).toBe('native')
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
  expect(git(repo, 'ls-files', '-u')).toContain('owned.uasset')
  expect(fs.readFileSync(path.join(repo, 'local.uasset'), 'utf8')).toBe('mine')
})

test('90 local and 540 incoming paths reconcile in batches without touching local assets', async () => {
  const origin = tmpDir('lg-many-origin-'), repo = tmpDir('lg-many-repo-')
  git(origin, 'init', '-q', '-b', 'main')
  const commit = (dir, message) => {
    git(dir, 'add', '-A')
    git(dir, '-c', 'core.hooksPath=', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', message)
  }
  fs.writeFileSync(path.join(origin, '.gitattributes'), '*.uasset lockable -text\n*.umap lockable -text\n')
  const incoming = Array.from({ length: 540 }, (_, i) => 'asset-' + i + (i < 16 ? '.umap' : '.uasset'))
  for (const file of incoming.slice(0, 498)) fs.writeFileSync(path.join(origin, file), 'base')
  commit(origin, 'initial')
  git(repo, 'clone', '-q', origin, '.')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'lfs', 'install', '--local')
  const local = Array.from({ length: 90 }, (_, i) => 'local-' + i + '.uasset')
  for (const file of local) fs.writeFileSync(path.join(repo, file), 'mine')
  commit(repo, 'local')
  for (const file of local) fs.chmodSync(path.join(repo, file), 0o644)
  for (const [i, file] of incoming.entries()) {
    if (i >= 449 && i < 498) fs.unlinkSync(path.join(origin, file))
    else fs.writeFileSync(path.join(origin, file), 'incoming')
  }
  commit(origin, '449 edits, 49 deletions, 42 additions')
  git(repo, 'fetch', '-q')
  const { timing, logs } = await observedPull(repo)
  expect(timing.permissions).toBe('scoped-merge')
  expect(logs).toContain('Checked 540 incoming paths')
  expect(local.every(file => writable(repo, file))).toBe(true)
  expect(incoming.every((file, i) => i >= 449 && i < 498
    ? !fs.existsSync(path.join(repo, file))
    : !writable(repo, file))).toBe(true)
})
