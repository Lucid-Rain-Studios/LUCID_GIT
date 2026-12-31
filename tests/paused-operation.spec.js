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
  await gitService.continuePausedOperation(repo)
  expect(await gitService.pausedOperation(repo)).toBeNull()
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
  await gitService.continuePausedOperation(repo)
  expect(await gitService.pausedOperation(repo)).toBeNull()
  expect(git(repo, 'log', '-1', '--format=%s').trim()).toBe('incoming change')
  expect(git(repo, 'diff', 'incoming', 'HEAD')).toBe('')
  expect(read(repo, 'local.txt')).toBe('uncommitted')
})

/** Commits that each set one file, on `main`. Returns their hashes. */
function linearRepo(...commits) {
  const repo = tmpDir('lg-paused-')
  git(repo, 'init', '-q', '-b', 'main', '.')
  git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'config', 'user.name', 'Test')
  return { repo, hashes: commits.map(([name, text, message]) => commit(repo, name, text, message)) }
}
function commit(repo, name, text, message = text) {
  fs.writeFileSync(path.join(repo, name), text + '\n')
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', message)
  return git(repo, 'rev-parse', 'HEAD').trim()
}
const subjects = repo => git(repo, 'log', '--format=%s').trim().split('\n')

test('a conflicting revert can be resolved either way or aborted', async () => {
  const start = async () => {
    const { repo, hashes } = linearRepo(['a.txt', 'one'], ['a.txt', 'two', 'second'], ['a.txt', 'three'])
    await expect(gitService.revert(repo, hashes[1])).rejects.toThrow()
    const paused = await gitService.pausedOperation(repo)
    expect(paused).toEqual({ kind: 'revert', head: hashes[1], subject: 'second', branch: 'main', remaining: 0, unresolvedFiles: ['a.txt'] })
    return { repo, paused, tip: hashes[2] }
  }
  let { repo, paused, tip } = await start()
  const [conflict] = await gitService.listPausedConflicts(repo, paused)
  expect(conflict).toMatchObject({ path: 'a.txt', conflictType: 'content', ours: { branch: 'main', lastCommitMessage: 'three' }, theirs: { lastCommitMessage: 'one' } })
  await expect(gitService.continuePausedOperation(repo)).rejects.toThrow('Resolve all conflicts')
  await gitService.resolveMergeConflictText(repo, 'a.txt', 'theirs')
  await gitService.resolveMergeConflictText(repo, 'a.txt', 'theirs') // A retry after a partial failure.
  expect(await gitService.continuePausedOperation(repo)).toBeNull()
  expect(read(repo, 'a.txt')).toBe('one')
  expect(subjects(repo)[0]).toBe('Revert "second"')

  ;({ repo, tip } = await start())
  await gitService.resolveMergeConflictText(repo, 'a.txt', 'ours')
  expect(await gitService.continuePausedOperation(repo)).toBeNull()
  expect(git(repo, 'rev-parse', 'HEAD').trim()).toBe(tip)

  ;({ repo, tip } = await start())
  await gitService.abortPausedOperation(repo)
  expect(await gitService.pausedOperation(repo)).toBeNull()
  expect(read(repo, 'a.txt')).toBe('three')
  expect(git(repo, 'status', '--porcelain')).toBe('')
})

function pickSeries() {
  const { repo } = linearRepo(['a.txt', 'base'], ['b.txt', 'base'])
  git(repo, 'checkout', '-qb', 'work')
  const picks = [commit(repo, 'new.txt', 'first'), commit(repo, 'a.txt', 'second'), commit(repo, 'b.txt', 'third'), commit(repo, 'last.txt', 'fourth')]
  git(repo, 'checkout', '-q', 'main')
  commit(repo, 'a.txt', 'ours a'); const tip = commit(repo, 'b.txt', 'ours b')
  return { repo, picks, tip }
}

test('a series stops at each conflict, continues with the rest and aborts as a whole', async () => {
  let { repo, picks, tip } = pickSeries()
  await expect(gitService.cherryPick(repo, picks)).rejects.toThrow()
  expect(await gitService.pausedOperation(repo)).toMatchObject({ kind: 'cherry-pick', head: picks[1], remaining: 2, unresolvedFiles: ['a.txt'] })
  await gitService.resolveMergeConflictText(repo, 'a.txt', 'theirs')
  // Git exits with an error at the next conflict; that is progress, not a failure.
  expect(await gitService.continuePausedOperation(repo)).toMatchObject({ head: picks[2], remaining: 1, unresolvedFiles: ['b.txt'] })
  await gitService.resolveMergeConflictText(repo, 'b.txt', 'ours') // Leaves nothing to commit, so this one is skipped.
  expect(await gitService.continuePausedOperation(repo)).toBeNull()
  expect(subjects(repo).slice(0, 4)).toEqual(['fourth', 'second', 'first', 'ours b'])

  ;({ repo, picks, tip } = pickSeries())
  await expect(gitService.cherryPick(repo, picks)).rejects.toThrow()
  await gitService.abortPausedOperation(repo)
  expect(git(repo, 'rev-parse', 'HEAD').trim()).toBe(tip)
})

test('commits waiting after a hand-made commit are still offered', async () => {
  const { repo, picks } = pickSeries()
  await expect(gitService.cherryPick(repo, picks)).rejects.toThrow()
  await gitService.resolveMergeConflictText(repo, 'a.txt', 'theirs')
  git(repo, 'commit', '-qm', 'by hand')
  expect(await gitService.pausedOperation(repo)).toMatchObject({ kind: 'cherry-pick', head: null, remaining: 2, unresolvedFiles: [] })
  expect(await gitService.continuePausedOperation(repo)).toMatchObject({ head: picks[2], remaining: 1 })
})

test('discarding changes keeps the commits a series already made', async () => {
  const { repo, picks } = pickSeries()
  await expect(gitService.cherryPick(repo, picks)).rejects.toThrow()
  await gitService.discardAll(repo)
  expect(await gitService.pausedOperation(repo)).toBeNull()
  expect(subjects(repo).slice(0, 2)).toEqual(['first', 'ours b'])
  expect(git(repo, 'status', '--porcelain')).toBe('')
})

test('a rebase from a pull resolves commit by commit, with your version as the incoming side', async () => {
  const setup = async () => {
    const { repo } = linearRepo(['a.txt', 'base'])
    git(repo, 'checkout', '-qb', 'work')
    const mine = [commit(repo, 'a.txt', 'mine 1'), commit(repo, 'a.txt', 'mine 2')]
    git(repo, 'checkout', '-q', 'main'); commit(repo, 'a.txt', 'upstream')
    git(repo, 'checkout', '-q', 'work')
    expect(() => git(repo, 'rebase', 'main')).toThrow()
    return { repo, mine }
  }
  let { repo, mine } = await setup()
  const paused = await gitService.pausedOperation(repo)
  expect(paused).toMatchObject({ kind: 'rebase', head: mine[0], branch: 'work', remaining: 1, unresolvedFiles: ['a.txt'] })
  const [conflict] = await gitService.listPausedConflicts(repo, paused)
  expect(conflict.ours).toMatchObject({ branch: 'updated base', lastCommitMessage: 'upstream' })
  await gitService.resolveMergeConflictText(repo, 'a.txt', 'theirs')
  expect(read(repo, 'a.txt')).toBe('mine 1')
  let next = await gitService.continuePausedOperation(repo)
  if (next) {
    expect(next).toMatchObject({ head: mine[1], remaining: 0 })
    await gitService.resolveMergeConflictText(repo, 'a.txt', 'theirs')
    next = await gitService.continuePausedOperation(repo)
  }
  expect(next).toBeNull()
  expect(await gitService.currentBranch(repo)).toBe('work')
  expect(subjects(repo)).toEqual(['mine 2', 'mine 1', 'upstream', 'base'])

  ;({ repo, mine } = await setup())
  await gitService.abortPausedOperation(repo)
  expect(git(repo, 'rev-parse', 'HEAD').trim()).toBe(mine[1])
})

test('merges and clean repositories are not reported, and options are not accepted as commits', async () => {
  const { repo, hashes } = linearRepo(['a.txt', 'base'])
  expect(await gitService.pausedOperation(repo)).toBeNull()
  await expect(gitService.continuePausedOperation(repo)).rejects.toThrow('No cherry-pick, revert or rebase')
  await expect(gitService.revert(repo, [hashes[0], '--quit'])).rejects.toThrow('valid commit')
  git(repo, 'checkout', '-qb', 'other'); commit(repo, 'a.txt', 'theirs')
  git(repo, 'checkout', '-q', 'main'); commit(repo, 'a.txt', 'ours')
  expect(() => git(repo, 'merge', 'other')).toThrow()
  expect(await gitService.pausedOperation(repo)).toBeNull()
})
