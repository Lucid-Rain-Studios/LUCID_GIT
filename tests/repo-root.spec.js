const { test, expect } = require('@playwright/test')
const fs = require('fs'), path = require('path')
const { DIST, git, tmpDir, cleanup } = require('./helpers')
const { component, store } = require('./renderer-harness')
const { gitService } = require(path.join(DIST, 'services/GitService'))

test.afterAll(cleanup)

function repo() {
  const dir = tmpDir('lg-root-')
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.name', 'Test')
  git(dir, 'config', 'user.email', 'test@example.com')
  fs.mkdirSync(path.join(dir, 'Content'))
  fs.mkdirSync(path.join(dir, '.lucid-git'))
  fs.writeFileSync(path.join(dir, 'Content/asset.uasset'), 'original')
  git(dir, 'add', '.')
  git(dir, 'commit', '-qm', 'initial')
  return dir
}

function renderer(api, recent = []) {
  const saved = new Map([['lucid-git:recent-repos', JSON.stringify(recent)]])
  const state = component('src/stores/repoStore.ts', {
    '@/ipc': { ipc: api }, zustand: require('zustand'),
    './operationStore': { useOperationStore: store({ run: (_, fn) => fn() }) },
  }, {
    window: { lucidGit: api },
    localStorage: { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) },
  }).exports.useRepoStore
  return { state, saved }
}

test('opening a saved .lucid-git entry repairs it and two consecutive commits can be pushed', async () => {
  const dir = repo(), subfolder = path.join(dir, '.lucid-git'), remote = tmpDir('lg-root-remote-')
  git(remote, 'init', '--bare', '-q')
  git(dir, 'remote', 'add', 'origin', remote)
  git(dir, 'push', '-qu', 'origin', 'main')
  const roots = []
  const api = {
    repoRoot: p => gitService.repoRoot(p), ueDetect: async p => { roots.push(p); return null },
    status: p => { roots.push(p); return gitService.status(p) },
    currentBranch: p => { roots.push(p); return gitService.currentBranch(p) },
    branchList: async p => { roots.push(p); return [] },
  }
  const { state, saved } = renderer(api, [subfolder, dir, 'other-repo'])
  await state.getState().openRepo(subfolder)
  const root = await gitService.repoRoot(dir)
  expect(state.getState().repoPath).toBe(root)
  expect(roots.every(p => p === root)).toBe(true)
  expect(JSON.parse(saved.get('lucid-git:recent-repos'))).toEqual([root, 'other-repo'])
  for (const version of ['first edit', 'second edit']) {
    fs.writeFileSync(path.join(dir, 'Content/asset.uasset'), version)
    await state.getState().refreshStatus()
    expect(state.getState().fileStatus.map(f => f.path)).toContain('Content/asset.uasset')
    await gitService.stage(state.getState().repoPath, ['Content/asset.uasset'])
    expect(git(dir, 'diff', '--cached', '--name-only').trim()).toBe('Content/asset.uasset')
    await gitService.commit(state.getState().repoPath, version)
    git(dir, 'push', '-q', 'origin', 'main')
    expect(git(remote, 'show', 'main:Content/asset.uasset')).toBe(version)
  }
})

test('root resolution preserves nested repositories and linked worktree identity', async () => {
  const dir = repo(), linked = tmpDir('lg-linked-')
  git(dir, 'worktree', 'add', '-qb', 'linked', linked)
  fs.mkdirSync(path.join(linked, 'nested'))
  expect(fs.realpathSync(await gitService.repoRoot(path.join(linked, 'nested')))).toBe(fs.realpathSync(linked))
  expect(fs.realpathSync(await gitService.repoRoot(dir))).toBe(fs.realpathSync(dir))
  const nested = path.join(dir, 'Content', 'nested')
  fs.mkdirSync(nested)
  git(nested, 'init', '-q')
  expect(fs.realpathSync(await gitService.repoRoot(nested))).toBe(fs.realpathSync(nested))
})

test('invalid folders and bare repositories reject rather than opening a false working tree', async () => {
  const dir = tmpDir('lg-invalid-root-')
  await expect(gitService.repoRoot(dir)).rejects.toThrow()
  git(dir, 'init', '--bare', '-q')
  await expect(gitService.repoRoot(dir)).rejects.toThrow()
})

test('a delayed root lookup cannot replace a newer repository or rewrite recent entries', async () => {
  let resolve
  const pending = new Promise(r => { resolve = r })
  const api = { repoRoot: p => p === 'old/sub' ? pending : Promise.resolve('new'), ueDetect: async () => null,
    status: async () => [], currentBranch: async () => 'main', branchList: async () => [] }
  const { state, saved } = renderer(api, ['old/sub'])
  const old = state.getState().openRepo('old/sub')
  await state.getState().openRepo('new')
  resolve('old')
  await old
  expect(state.getState().repoPath).toBe('new')
  expect(JSON.parse(saved.get('lucid-git:recent-repos'))).toEqual(['new', 'old/sub'])
})
