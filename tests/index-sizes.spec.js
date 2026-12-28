// Unstage and stash pop leave index entries without a file size, so every later
// scan re-reads those assets through Git LFS. The repair must change nothing else.
const { test, expect } = require('@playwright/test')
const fs = require('fs'), path = require('path'), crypto = require('crypto')
const { DIST, git, tmpDir, cleanup } = require('./helpers')
const { gitService } = require(path.join(DIST, 'services/GitService'))
const { restoreIndexSizes, findUnsizedEntries } = require(path.join(DIST, 'util/index-sizes'))
const { exec } = require(path.join(DIST, 'util/dugite-exec'))
test.afterAll(cleanup)

const asset = (i, rev) => `asset ${i} revision ${rev} `.padEnd(2000 + rev * 10, '.')
function repository(version = 2, count = 40) {
  const repo = tmpDir('index-sizes-'), files = Array.from({ length: count }, (_, i) => `Content/Säule ${i % 5}/A[${i}].uasset`)
  git(repo, 'init', '-qb', 'main')
  for (const [k, v] of [['user.name', 'me'], ['user.email', 'me@test.local'], ['core.autocrlf', 'false'], ['core.quotepath', 'false'], ['index.version', String(version)]]) git(repo, 'config', k, v)
  git(repo, 'lfs', 'install', '--local')
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.uasset filter=lfs diff=lfs merge=lfs -text\n')
  for (let i = 0; i < 5; i++) fs.mkdirSync(path.join(repo, `Content/Säule ${i}`), { recursive: true })
  files.forEach((f, i) => fs.writeFileSync(path.join(repo, f), asset(i, 0))); fs.writeFileSync(path.join(repo, 'plain.txt'), 'plain')
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base'); git(repo, 'update-index', '--index-version', String(version))
  return { repo, files, edit: rev => files.forEach((f, i) => fs.writeFileSync(path.join(repo, f), asset(i, rev))) }
}
const status = repo => git(repo, 'status', '--porcelain', '-uall')
const truth = repo => { // A throwaway index knows no sizes or times, so Git has to read everything.
  const env = { ...process.env, GIT_INDEX_FILE: path.join(repo, '.git', 'truth-index') }
  const run = (...a) => require('child_process').execFileSync('git', a, { cwd: repo, env, encoding: 'utf8' })
  fs.rmSync(env.GIT_INDEX_FILE, { force: true }); run('read-tree', git(repo, 'write-tree').trim()); return run('--no-optional-locks', 'status', '--porcelain', '-uall')
}
async function cleaned(repo, work) {
  const trace = path.join(tmpDir('trace-'), 'packets'); process.env.GIT_TRACE_PACKET = trace
  try { await work() } finally { delete process.env.GIT_TRACE_PACKET }
  return fs.existsSync(trace) ? (fs.readFileSync(trace, 'latin1').match(/> command=clean/g) ?? []).length : 0
}

for (const version of [2, 4]) test(`scans after unstage and stash pop no longer re-read every asset (index v${version})`, async () => {
  const { repo, files, edit } = repository(version)
  edit(1); await gitService.stage(repo, files)
  await gitService.unstage(repo, files)
  expect(findUnsizedEntries(fs.readFileSync(path.join(repo, '.git/index')))).toEqual([])
  expect(await cleaned(repo, () => gitService.status(repo))).toBe(0)
  expect(status(repo)).toBe(truth(repo)); expect(status(repo).trim().split('\n')).toHaveLength(40)
  // One pass to store each file. Before, a stash read every asset four times.
  expect(await cleaned(repo, () => gitService.stashSave(repo, 'x'))).toBeLessThanOrEqual(80)
  expect(status(repo)).toBe('')
  await gitService.stashPop(repo, 'stash@{0}')
  expect(await cleaned(repo, () => gitService.status(repo))).toBe(0)
  expect(status(repo)).toBe(truth(repo)); expect(git(repo, 'stash', 'list')).toBe('')
  files.forEach((f, i) => expect(fs.readFileSync(path.join(repo, f), 'utf8')).toBe(asset(i, 1)))
  git(repo, 'fsck', '--no-dangling'); expect(fs.existsSync(path.join(repo, '.git/index.lock'))).toBe(false)
  // Content that returns to the committed version is clean again; an equal-size edit is still found.
  edit(0); expect(status(repo)).toBe('')
  await gitService.stage(repo, files); edit(1); await gitService.stage(repo, files); await gitService.unstage(repo, files); edit(0)
  fs.writeFileSync(path.join(repo, files[3]), asset(3, 0).replace('revision 0', 'revision 9'))
  expect(status(repo).trim().split('\n')).toHaveLength(1); expect(status(repo)).toContain('A[3]')
})

test('only the size bytes and the checksum of the index change', async () => {
  const { repo, files, edit } = repository()
  edit(1); git(repo, 'add', '.'); git(repo, 'reset', '-q')
  const file = path.join(repo, '.git/index'), before = fs.readFileSync(file), mtime = fs.statSync(file).mtimeMs, entries = findUnsizedEntries(before)
  expect(entries).toHaveLength(40)
  expect(await restoreIndexSizes(repo)).toBe(40)
  const after = fs.readFileSync(file)
  expect(fs.statSync(file).mtimeMs).toBeLessThanOrEqual(mtime)
  for (const e of entries) { expect(after.readUInt32BE(e.sizeAt)).toBe(2000); after.writeUInt32BE(0, e.sizeAt) }
  expect(after.subarray(0, -20).equals(before.subarray(0, -20))).toBe(true)
  expect(await restoreIndexSizes(repo)).toBe(0)
  expect(files.length).toBe(40)
})

test('pointer files, missing files, plain files, conflicts and foreign locks are left as Git wrote them', async () => {
  const { repo, files, edit } = repository()
  edit(1); git(repo, 'add', '.'); fs.writeFileSync(path.join(repo, 'plain.txt'), 'other'); git(repo, 'add', '.'); git(repo, 'reset', '-q')
  // Not downloaded: the working file is the committed pointer, which counts as unchanged.
  fs.writeFileSync(path.join(repo, files[0]), git(repo, 'show', `HEAD:${files[0]}`)); fs.rmSync(path.join(repo, files[1]))
  const file = path.join(repo, '.git/index'), untouched = fs.readFileSync(file)
  fs.writeFileSync(file + '.lock', 'another process')
  await expect(restoreIndexSizes(repo)).rejects.toThrow(/EEXIST/)
  expect(fs.readFileSync(file).equals(untouched)).toBe(true); expect(fs.readFileSync(file + '.lock', 'utf8')).toBe('another process'); fs.rmSync(file + '.lock')
  expect(await restoreIndexSizes(repo)).toBe(38)
  const listed = status(repo); expect(listed).toBe(truth(repo))
  expect(listed).not.toContain('A[0]'); expect(listed).toContain(' D "Content/Säule 1/A[1].uasset"'); expect(listed).toContain(' M plain.txt')
  // Damage and unknown formats are refused, never rewritten.
  const damaged = Buffer.from(untouched); damaged[80] ^= 1; expect(findUnsizedEntries(damaged)).toBeNull()
  const future = Buffer.from(untouched); future.writeUInt32BE(9, 4); expect(findUnsizedEntries(future)).toBeNull()
})

test('an asset edited in the instant it was staged is never taken for the staged one', async () => {
  const { repo, files } = repository(), file = path.join(repo, files[0]), index = path.join(repo, '.git/index'), instant = new Date(1.7e12)
  const write = text => { fs.writeFileSync(file, text); fs.utimesSync(file, instant, instant) }
  const staged = asset(0, 1), edited = staged.replace('revision 1', 'revision 7')
  write(staged); git(repo, 'add', '.'); fs.utimesSync(index, instant, instant)
  write(edited); fs.writeFileSync(path.join(repo, 'plain.txt'), 'x'); git(repo, 'add', 'plain.txt') // Git marks the asset with size 0 here.
  expect(git(repo, 'ls-files', '--debug', files[0])).toMatch(/size: 0\b/)
  expect(await restoreIndexSizes(repo)).toBe(0); expect(status(repo)).toContain('MM "' + files[0])
  await gitService.stashSave(repo, 'both'); await gitService.stashApply(repo, 'stash@{0}')
  expect(fs.readFileSync(file, 'utf8')).toBe(edited)

})

test('a stash pop that conflicts still reports the conflict', async () => {
  const { repo, files, edit } = repository()
  edit(1); await gitService.stashSave(repo, 'mine'); edit(2); git(repo, 'commit', '-qam', 'theirs')
  await expect(gitService.stashPop(repo, 'stash@{0}')).rejects.toThrow(/conflict/i)
  expect(git(repo, 'ls-files', '-u').trim().split('\n').length).toBe(files.length * 3)
  expect(git(repo, 'stash', 'list')).toContain('mine')
})
