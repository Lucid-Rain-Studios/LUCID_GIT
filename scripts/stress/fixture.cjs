// Disposable Unreal-shaped repositories: One File Per Actor folders, lockable LFS
// assets, a local bare remote. Everything lives under one temporary folder.
const { promisify } = require('node:util')
const execFile = promisify(require('node:child_process').execFile)
const fs = require('node:fs')
const path = require('node:path')

// Asynchronous on purpose: the LFS server these commands talk to runs in this process.
async function git(cwd, ...args) {
  const { stdout } = await execFile('git', args, { cwd, maxBuffer: 1 << 30, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
  return stdout
}

const PER_FOLDER = 40
/** Deterministic path of asset `index`, nested the way Unreal nests external actors. */
function assetPath(index) {
  const folder = Math.floor(index / PER_FOLDER)
  const map = Math.floor(folder / 256)
  const hex = value => value.toString(16).toUpperCase().padStart(2, '0')
  return `Content/__ExternalActors__/Maps/Map_${map}/${hex(folder % 16)}/${hex(Math.floor(folder / 16) % 16)}/Actor_${String(index).padStart(6, '0')}.uasset`
}
// Git spots an edit by size without reading the file. An asset that keeps its size
// must be re-hashed through the LFS filter by every status, so that share is a knob.
const sameSizeEvery = Number(process.env.LUCID_STRESS_SAME_SIZE_EVERY ?? 10)
const contents = (index, revision) => `actor ${index} revision ${revision}\n`.padEnd(index % sameSizeEvery === 0 ? 200 : 200 + revision, '.')

async function pool(count, work, width = 32) {
  let next = 0
  await Promise.all(Array.from({ length: width }, async () => { while (next < count) await work(next++) }))
}

async function writeAssets(repo, count, revision, from = 0) {
  const folders = new Set()
  for (let i = from; i < from + count; i++) folders.add(path.dirname(assetPath(i)))
  for (const folder of folders) fs.mkdirSync(path.join(repo, folder), { recursive: true })
  await pool(count, async offset => {
    const file = path.join(repo, assetPath(from + offset))
    // Lockable assets are read-only until locked, exactly as in a real project.
    await fs.promises.chmod(file, 0o644).catch(() => {})
    await fs.promises.writeFile(file, contents(from + offset, revision))
  })
}

async function configure(repo, lfsUrl) {
  for (const [key, value] of [['user.name', 'Stress'], ['user.email', 'stress@example.invalid'], ['core.autocrlf', 'false'],
    ['core.longpaths', 'true'], ['gc.auto', '0'], ['maintenance.auto', 'false'], ['lfs.url', lfsUrl], ['lfs.locksverify', 'true'],
    ['commit.gpgsign', 'false'], ['core.fsmonitor', 'false']]) await git(repo, 'config', key, value)
}

/** A committed and pushed repository with `files` LFS assets. */
async function createRepository(root, { files, server }) {
  const lfsUrl = server.url
  const repo = path.join(root, 'project'), remote = path.join(root, 'remote.git')
  fs.mkdirSync(repo, { recursive: true })
  await git(root, 'init', '-q', '--bare', '-b', 'main', remote)
  await git(repo, 'init', '-q', '-b', 'main')
  await configure(repo, lfsUrl)
  await git(repo, 'lfs', 'install', '--local')
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.uasset filter=lfs diff=lfs merge=lfs -text lockable\n*.umap filter=lfs diff=lfs merge=lfs -text lockable\n')
  // Presence files the app writes for itself are not project changes.
  fs.writeFileSync(path.join(repo, '.gitignore'), '/.lucid-git/lucid-presence.json*\n')
  fs.writeFileSync(path.join(repo, 'Stress.uproject'), '{"FileVersion":3,"EngineAssociation":"5.4"}\n')
  fs.mkdirSync(path.join(repo, 'Source'), { recursive: true })
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(repo, 'Source', `Module${i}.cpp`), `// module ${i}\n`.repeat(20))
  await writeAssets(repo, files, 0)
  await git(repo, 'add', '-A')
  await git(repo, 'commit', '-qm', 'Import project')
  await git(repo, 'remote', 'add', 'origin', remote)
  // Serve the first import straight from this clone instead of uploading it.
  server.objectDirs.push(path.join(repo, '.git', 'lfs', 'objects'))
  await git(repo, '-c', 'core.hooksPath=/dev/null', 'push', '-q', '-u', 'origin', 'main')
  return { repo, remote }
}

/** A teammate's clone, used to create incoming commits. */
async function createTeammate(root, remote, lfsUrl) {
  const repo = path.join(root, 'teammate')
  await git(root, 'clone', '-q', '--no-checkout', remote, repo)
  await configure(repo, lfsUrl)
  await git(repo, 'config', 'user.name', 'Teammate')
  await git(repo, 'lfs', 'install', '--local', '--skip-smudge')
  await git(repo, 'reset', '-q', '--hard', 'HEAD')
  return repo
}

module.exports = { git, assetPath, writeAssets, createRepository, createTeammate, pool }
