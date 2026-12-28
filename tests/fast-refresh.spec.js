// A fast refresh may only be cheaper. Every answer must equal a normal scan.
const { test, expect } = require('@playwright/test')
const { execFileSync } = require('child_process')
const fs = require('fs'), path = require('path')
const { DIST, git, tmpDir, cleanup } = require('./helpers')
const { gitService } = require(path.join(DIST, 'services/GitService'))
const { fastRefreshService } = require(path.join(DIST, 'services/FastRefreshService'))
const { execSafe } = require(path.join(DIST, 'util/dugite-exec'))
test.skip(process.platform !== 'win32', 'Relies on what Windows reports about changes')
test.afterEach(async () => { fastRefreshService.apply({ fastRefresh: false }); await new Promise(resolve => setTimeout(resolve, 100)) })
test.afterAll(cleanup)

const FOLDERS = 20
function repository(files = 60) {
  const repo = tmpDir('fast-refresh-')
  for (const args of [['init', '-qb', 'main'], ['config', 'user.name', 'me'], ['config', 'user.email', 'me@test.local'], ['config', 'core.autocrlf', 'false']]) git(repo, ...args)
  for (let i = 0; i < files; i++) { const d = path.join(repo, 'Content', `F${i % FOLDERS}`, 'S'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, `a${i}.txt`), 'v' + i) }
  fs.writeFileSync(path.join(repo, '.gitignore'), '*.ignored\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base')
  return repo
}
const truth = repo => execFileSync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall'], { cwd: repo, encoding: 'utf8' })
/** The raw answer, and whether it needed a normal scan. */
async function refresh(repo) {
  let scans = 0
  const { stdout } = await fastRefreshService.status(repo, () => { scans++; return execSafe(['status', '--porcelain=v1', '-z', '--untracked-files=all'], repo) })
  return { stdout, scans }
}
async function ready(repo) {
  fastRefreshService.apply({ fastRefresh: true })
  await refresh(repo); await fastRefreshService.settled(repo)
  await quick(repo)
}
/** Git rewrites the index of a repository created a moment ago; such scans cannot be built on. */
const quick = repo => expect.poll(async () => (await refresh(repo)).scans, { intervals: [100] }).toBe(0)

test('changes to files and folders are found without a normal scan', async () => {
  const repo = repository(), at = (i, f = `a${i}.txt`) => path.join(repo, 'Content', `F${i % FOLDERS}`, 'S', f), folder = name => path.join(repo, 'Content', name)
  await ready(repo)
  const steps = {
    edit: () => fs.writeFileSync(at(1), 'edited'), 'same size': () => fs.writeFileSync(at(2), 'w2'), 'new file': () => fs.writeFileSync(at(3, 'n[1]ü.txt'), 'n'),
    'atomic save': () => { fs.writeFileSync(at(4, 'x.tmp'), 'saved'); fs.renameSync(at(4, 'x.tmp'), at(4)) }, delete: () => fs.rmSync(at(5)), rename: () => fs.renameSync(at(6), at(6, 'moved.txt')),
    'new folders': () => { fs.mkdirSync(folder('New/a/b'), { recursive: true }); fs.writeFileSync(folder('New/a/b/c.txt'), '1') },
    'removed folder': () => fs.rmSync(folder('F7'), { recursive: true }), 'renamed folder': () => fs.renameSync(folder('F8'), folder('G8')), 'ignored file': () => fs.writeFileSync(at(9, 'x.ignored'), 'i'),
    revert: () => fs.writeFileSync(at(1), 'v1'), 'case only': () => fs.renameSync(at(12), at(12, 'A12.TXT')), 'edit after case change': () => fs.writeFileSync(at(12, 'A12.TXT'), 'other'),
    'folder swap': () => { fs.renameSync(folder('F10'), folder('tmp')); fs.renameSync(folder('F11'), folder('F10')); fs.renameSync(folder('tmp'), folder('F11')) },
    'edit under a borrowed name': () => { fs.renameSync(folder('F13'), folder('tmp')); fs.writeFileSync(folder('tmp/S/late.txt'), '1'); fs.renameSync(folder('tmp'), folder('F13')) },
    'folder becomes a file': () => { fs.rmSync(folder('F14'), { recursive: true }); fs.writeFileSync(folder('F14'), 'file') },
  }
  for (const [name, change] of Object.entries(steps)) {
    change()
    const { stdout, scans } = await refresh(repo)
    expect(stdout, name).toBe(truth(repo)); expect(scans, name).toBe(0)
  }
})

test('whatever can affect other files causes a normal scan', async () => {
  const repo = repository(), nested = path.join(repo, 'Content/F1/nested'), outside = tmpDir('outside-'); await ready(repo)
  const config = path.join(repo, '.git/config'), file = path.join(repo, 'Content/F2/S/a2.txt'); fs.writeFileSync(path.join(outside, 'o.txt'), '1')
  const steps = {
    'ignore file': () => fs.writeFileSync(path.join(repo, 'Content/.gitignore'), 'a3.txt\nnew.txt\n'), 'local exclude': () => fs.appendFileSync(path.join(repo, '.git/info/exclude'), '*.tmp\n'),
    attributes: () => fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt text\n'), settings: () => fs.appendFileSync(config, '[status]\n\trenames = false\n'),
    staged: () => { fs.writeFileSync(file, 'staged'); git(repo, 'add', '-A') }, commit: () => git(repo, 'commit', '-qm', 'next'), 'staged rename': () => git(repo, 'mv', 'Content/F4/S/a4.txt', 'Content/F4/S/z.txt'),
    'moved HEAD': () => git(repo, 'update-ref', 'HEAD', 'HEAD~1'), 'nested repository': () => { fs.mkdirSync(nested); git(nested, 'init', '-q'); fs.writeFileSync(path.join(nested, 'n.txt'), '1') },
    'file in it': () => fs.writeFileSync(path.join(nested, 'm.txt'), '1'), link: () => fs.symlinkSync(outside, path.join(repo, 'Content/link'), 'junction'),
  }
  for (const [name, change] of Object.entries(steps)) {
    change()
    const { stdout, scans } = await refresh(repo)
    expect(scans, name).toBeGreaterThan(0); expect(stdout, name).toBe(truth(repo))
  }
  // Git follows the link, but nothing behind it is watched.
  fs.writeFileSync(path.join(outside, 'p.txt'), '1'); expect((await refresh(repo)).stdout).toBe(truth(repo))
})

test('a project that already contains a link always uses normal scans', async () => {
  const repo = repository(), outside = tmpDir('outside-'), quiet = repository(); fs.symlinkSync(outside, path.join(repo, 'Content/F3/link'), 'junction')
  fastRefreshService.apply({ fastRefresh: true })
  await refresh(repo); await fastRefreshService.settled(repo)
  for (let i = 0; i < 3; i++) { fs.writeFileSync(path.join(outside, `${i}.txt`), '1'); const { stdout, scans } = await refresh(repo); expect(scans).toBe(1); expect(stdout).toBe(truth(repo)) }
  // Also when a folder that holds one is moved in later.
  await ready(quiet); const holder = tmpDir('holder-'); fs.mkdirSync(path.join(holder, 'h/i'), { recursive: true }); fs.symlinkSync(outside, path.join(holder, 'h/i/link'), 'junction')
  fs.renameSync(path.join(holder, 'h'), path.join(quiet, 'Content/h')); expect((await refresh(quiet)).stdout).toBe(truth(quiet))
  fs.writeFileSync(path.join(outside, 'late.txt'), '1'); expect((await refresh(quiet)).stdout).toBe(truth(quiet))
})

test('too many changes, lost events and a cancelled scan lose nothing', async () => {
  const repo = repository(); await ready(repo)
  for (let i = 0; i < 6000; i++) fs.writeFileSync(path.join(repo, `a-rather-long-name-so-that-events-overflow-${'x'.repeat(60)}-${i}`), '')
  const many = await refresh(repo); expect(many.scans).toBe(1); expect(many.stdout).toBe(truth(repo))
  for (const f of fs.readdirSync(repo)) if (f.startsWith('a-rather')) fs.rmSync(path.join(repo, f))
  await quick(repo)
  // The scan after a failed one may not rely on changes the failed one already took.
  fs.writeFileSync(path.join(repo, 'Content/F1/S/a1.txt'), 'edited'); fs.writeFileSync(path.join(repo, '.gitignore'), '')
  await fastRefreshService.status(repo, async () => ({ stdout: '', stderr: 'killed', exitCode: 1 }))
  const after = await refresh(repo); expect(after.scans).toBe(1); expect(after.stdout).toContain('a1.txt'); expect(after.stdout).toBe(truth(repo))
})

test('it is opt-in, serves only displayed status, and stops when turned off or switched', async () => {
  const repo = repository(), other = repository(), marker = path.join(repo, '.git/lucid-git-watch-marker')
  await gitService.status(repo, 'ipc', true); expect(fs.existsSync(marker)).toBe(false)
  fastRefreshService.apply({ fastRefresh: true })
  await gitService.status(repo); expect(fs.existsSync(marker)).toBe(false)
  await gitService.status(repo, 'ipc', true); expect(fs.existsSync(marker)).toBe(true); await fastRefreshService.settled(repo)
  fs.writeFileSync(path.join(repo, 'Content/F1/S/a1.txt'), 'edited')
  expect((await gitService.status(repo, 'ipc', true)).map(f => f.path)).toEqual(['Content/F1/S/a1.txt'])
  await ready(repo); fastRefreshService.keepOnly(other); expect((await refresh(repo)).scans).toBe(1)
  fastRefreshService.apply({ fastRefresh: false }); expect((await refresh(repo)).scans).toBe(1)
  fs.writeFileSync(path.join(other, '.gitmodules'), ''); fastRefreshService.apply({ fastRefresh: true })
  await refresh(other); expect((await refresh(other)).scans).toBe(1); expect(fs.existsSync(path.join(other, '.git/lucid-git-watch-marker'))).toBe(false)
})
