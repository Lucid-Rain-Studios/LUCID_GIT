const { test, expect } = require('@playwright/test')
const fs = require('fs'), path = require('path')
const { DIST, git, tmpDir, cleanup } = require('./helpers')
const { gitService } = require(path.join(DIST, 'services/GitService'))
test.afterAll(cleanup)

/** A cherry-pick stopped on a content conflict and delete/modify conflicts in both directions. */
function conflictedPick() {
  const repo = tmpDir('lg-cherry-')
  const write = (name, text) => fs.writeFileSync(path.join(repo, name), text)
  git(repo, 'init', '-q', '-b', 'main', '.')
  git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'config', 'user.name', 'Test')
  for (const name of ['both.txt', 'ours-deleted.txt', 'theirs-deleted.txt', 'local.txt']) write(name, 'base\n')
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base')
  git(repo, 'checkout', '-qb', 'incoming')
  write('both.txt', 'theirs\n'); write('ours-deleted.txt', 'theirs\n'); git(repo, 'rm', '-q', 'theirs-deleted.txt')
  git(repo, 'commit', '-qam', 'incoming change')
  git(repo, 'checkout', '-q', 'main')
  write('both.txt', 'ours\n'); write('theirs-deleted.txt', 'ours\n'); git(repo, 'rm', '-q', 'ours-deleted.txt')
  git(repo, 'commit', '-qam', 'our change')
  write('local.txt', 'uncommitted\n')
  expect(() => git(repo, 'cherry-pick', 'incoming')).toThrow()
  return repo
}
const files = ['both.txt', 'ours-deleted.txt', 'theirs-deleted.txt']
const resolveAll = async (repo, choice) => {
  for (const file of files) await gitService.resolveMergeConflictText(repo, file, choice)
}
const read = (repo, name) => fs.readFileSync(path.join(repo, name), 'utf8').trim()

test('accepting our side of every file ends the cherry-pick without a commit or lost local edits', async () => {
  const repo = conflictedPick()
  const head = git(repo, 'rev-parse', 'HEAD')
  await resolveAll(repo, 'ours')
  await gitService.continueCherryPick(repo)
  expect(await gitService.cherryPickInProgress(repo)).toBeNull()
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
  expect(read(repo, 'both.txt')).toBe('ours')
  expect(read(repo, 'theirs-deleted.txt')).toBe('ours')
  expect(fs.existsSync(path.join(repo, 'ours-deleted.txt'))).toBe(false)
  expect(read(repo, 'local.txt')).toBe('uncommitted')
})

test('accepting the incoming side of every file commits it, even when resolution is retried', async () => {
  const repo = conflictedPick()
  await resolveAll(repo, 'theirs')
  await resolveAll(repo, 'theirs')
  await gitService.continueCherryPick(repo)
  expect(await gitService.cherryPickInProgress(repo)).toBeNull()
  expect(git(repo, 'log', '-1', '--format=%s').trim()).toBe('incoming change')
  expect(git(repo, 'diff', 'incoming', 'HEAD')).toBe('')
  expect(read(repo, 'local.txt')).toBe('uncommitted')
})
