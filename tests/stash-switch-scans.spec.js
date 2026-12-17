const { test, expect } = require('@playwright/test')
const fs = require('fs'), path = require('path')
const { DIST, git, tmpDir, cleanup } = require('./helpers')
const { component } = require('./renderer-harness')
const { gitService } = require(path.join(DIST, 'services/GitService'))
const { lockService } = require(path.join(DIST, 'services/LockService'))
const gate = require(path.join(DIST, 'util/repo-gate'))
const runner = require(path.join(DIST, 'util/dugite-exec'))
const { CHANNELS } = require(path.join(DIST, 'ipc/channels'))
test.afterAll(cleanup)

function fixture() {
  const repo = tmpDir('lg-stash-scan-')
  git(repo, 'init', '-qb', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'config', 'core.autocrlf', 'false')
  fs.writeFileSync(path.join(repo, 'local.txt'), 'base\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'base')
  return repo
}

for (const selected of [false, true]) test('tracked-only save avoids untracked cleanup, selected=' + selected, async () => {
  const repo = fixture()
  const file = path.join(repo, 'local.txt')
  fs.writeFileSync(file, 'index\n')
  git(repo, 'add', '.')
  fs.writeFileSync(file, 'working\n')
  if (selected) fs.writeFileSync(path.join(repo, 'other.txt'), 'untouched')
  await gitService.stashSave(repo, 'tracked', selected ? ['local.txt'] : undefined)
  expect(git(repo, 'rev-list', '--parents', '-1', 'refs/stash').trim().split(' ')).toHaveLength(3)
  expect(git(repo, 'show', 'refs/stash^2:local.txt')).toBe('index\n')
  expect(git(repo, 'show', 'refs/stash:local.txt')).toBe('working\n')
  expect(fs.readFileSync(file, 'utf8')).toBe('base\n')
  if (selected) expect(fs.readFileSync(path.join(repo, 'other.txt'), 'utf8')).toBe('untouched')
})

test('a file created after status is still included and restored', async () => {
  const repo = fixture()
  await gitService.status(repo)
  const file = path.join(repo, 'new.txt')
  fs.writeFileSync(file, 'new')
  await gitService.stashSave(repo)
  expect(git(repo, 'show', 'refs/stash^3:new.txt')).toBe('new')
  expect(fs.existsSync(file)).toBe(false)
  await gitService.stashPop(repo, 'stash@{0}')
  expect(fs.readFileSync(file, 'utf8')).toBe('new')
})

for (const method of ['stashPop', 'stashApply']) test(method + ' reports conflicts and keeps the stash in quiet mode', async () => {
  const repo = fixture()
  const file = path.join(repo, 'local.txt')
  fs.writeFileSync(file, 'wip\n')
  await gitService.stashSave(repo)
  const saved = git(repo, 'rev-parse', 'refs/stash')
  fs.writeFileSync(file, 'different\n')
  git(repo, 'commit', '-qam', 'other')
  await expect(gitService[method](repo, 'stash@{0}')).rejects.toThrow(/conflict/i)
  expect(git(repo, 'rev-parse', 'refs/stash')).toBe(saved)
  expect(git(repo, 'ls-files', '-u')).toContain('local.txt')
})

test('stock checkout scopes permissions to changed files while preserving owned and local files', async () => {
  const repo = fixture()
  git(repo, 'lfs', 'install', '--local')
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.uasset lockable -text\n')
  const names = ['mine.uasset', 'incoming.uasset', 'unchanged.uasset']
  const write = (name, text) => {
    const file = path.join(repo, name)
    if (fs.existsSync(file)) fs.chmodSync(file, 0o644)
    fs.writeFileSync(file, text)
  }
  for (const name of names) write(name, 'base')
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'assets')
  git(repo, 'branch', 'older')
  for (const name of names.slice(0,2)) write(name, 'new')
  git(repo, 'commit', '-qam', 'update')
  write(names[2], 'unsaved')
  const steps = [], cached = lockService.withCachedLockPaths
  // Exercise the large-index path while keeping the checkout itself small.
  const io = require('node:fs/promises'), stat = io.stat
  io.stat = async (file, ...args) => file === path.join(repo, '.git', 'index')
    ? { size: 12_000_000 } : stat(file, ...args)
  lockService.withCachedLockPaths = (_, fn) => fn(async () => new Set([names[0]]))
  try {
    await gitService.checkout(repo, 'older', s => steps.push(s.id))
    expect(steps).toContain('branch-permissions')
    expect(names.map(name => !!(fs.statSync(path.join(repo, name)).mode & 0o200))).toEqual([true, false, true])
    expect(names.map(name => fs.readFileSync(path.join(repo, name), 'utf8'))).toEqual(['base', 'base', 'unsaved'])
    fs.writeFileSync(path.join(repo, '.git/hooks/post-checkout'), '#!/bin/sh\ngit config --get lfs.setlockablereadonly > result || echo default > result\n')
    await gitService.checkout(repo, 'main')
    expect(fs.readFileSync(path.join(repo, 'result'), 'utf8').trim()).toBe('default')
  } finally { lockService.withCachedLockPaths = cached; io.stat = stat }
})

test('Windows long-path recovery uses one checkpoint and scopes the restore hook', async () => {
  const repo = fixture()
  git(repo, 'lfs', 'install', '--local')
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt lockable -text\n')
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'lock rules')
  const file = path.join(repo, 'local.txt')
  fs.chmodSync(file, 0o644)
  fs.writeFileSync(file, 'working\n')
  const original = runner.execWithStdin, commands = []
  runner.execWithStdin = async (args, ...rest) => {
    commands.push(args)
    const result = await original(args, ...rest)
    if (args[0] === 'stash') {
      fs.chmodSync(file, 0o644)
      fs.writeFileSync(file, 'working\n')
      throw Error('cannot spawn git: Filename too long')
    }
    return result
  }
  try { await gitService.stashSave(repo, 'long selection', ['local.txt']) }
  finally { runner.execWithStdin = original }
  expect(commands.find(args => args.includes('restore'))).toContain('lfs.setlockablereadonly=false')
  expect(git(repo, 'stash', 'list').trim().split('\n')).toHaveLength(1)
  expect(git(repo, 'show', 'refs/stash:local.txt')).toBe('working\n')
  expect(fs.readFileSync(file, 'utf8')).toBe('base\n')
  expect(fs.statSync(file).mode & 0o200).toBe(0)
})

test('stash IPC reports phases and refreshes wait for one fresh read', async () => {
  const handlers = new Map(), events = [], records = []
  let release, reads = 0
  const blocked = new Promise(resolve => { release = resolve })
  const service = {
    invalidateStatusCache() {},
    stashSave: async (_, msg, paths, phase) => { phase('Checking selected files'); await blocked; phase('Saving selected changes') },
    getRemoteUrl: async () => { reads++; return 'after' },
  }
  component('electron/ipc/handlers.ts', {
    electron: { ipcMain: { handle: (name, fn) => handlers.set(name, fn) } },
    './channels': { CHANNELS }, '../util/repo-gate': gate, '../util/dugite-exec': runner,
    '../services/LogService': { logService: { info(tag,line) { if (tag === 'git.stash') records.push(JSON.parse(line)) }, warn() {}, error() {} } },
    '../services/GitService': { gitService: service },
  }).exports.registerHandlers()
  const event = { sender: { isDestroyed: () => false, send: (_, step) => events.push(step) } }
  const repo = fixture()
  const save = handlers.get(CHANNELS.GIT_STASH_SAVE)(event, repo, 'secret message')
  const pending = Array.from({ length: 10 }, () => handlers.get(CHANNELS.GIT_REMOTE_URL)(event, repo))
  expect(gate.repoSlotState(repo).waiting).toBe(0)
  expect(reads).toBe(0)
  release()
  await save
  await Promise.all(pending)
  expect(reads).toBe(1)
  expect(events.map(s => s.status)).toEqual(['running','running','done'])
  expect(records[0].phases).toHaveLength(2)
  expect(JSON.stringify(records)).not.toContain('secret message')
})
