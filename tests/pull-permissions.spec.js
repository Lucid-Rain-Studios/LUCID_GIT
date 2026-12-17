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
