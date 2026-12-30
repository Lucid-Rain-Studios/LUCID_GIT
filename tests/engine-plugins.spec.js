const { test, expect } = require('@playwright/test')
const fs = require('fs')
const http = require('http')
const path = require('path')
const zlib = require('zlib')
const { tmpDir, cleanup, DIST } = require('./helpers')
const { DriveFolderService, parseDriveFolderId, parseFolderPage } = require(path.join(DIST, 'services/DriveFolderService'))
const { EnginePluginService, packagePlugins } = require(path.join(DIST, 'services/EnginePluginService'))
const { readZipIndex, readZipEntries } = require(path.join(DIST, 'util/zip-reader'))
const { isCancellation } = require(path.join(DIST, 'cancellation'))

const FOLDER = 'folder-root-0001', URL_ = `https://drive.google.com/drive/folders/${FOLDER}`
const servers = []
test.afterAll(() => { servers.forEach(s => { s.closeAllConnections(); s.close() }); cleanup() })

/** A zip of { path: content }. `zip64` writes the records used by archives over 4 GB. */
function makeZip(files, { zip64 = false, flags = 0 } = {}) {
  const parts = [], central = []
  let offset = 0
  for (const [name, value] of Object.entries(files)) {
    const data = Buffer.from(value), file = Buffer.from(name), stored = data.length < 20
    const body = stored ? data : zlib.deflateRawSync(data), crc = zlib.crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(stored ? 0 : 8, 8); local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(file.length, 26)
    const extra = zip64 ? Buffer.alloc(28) : Buffer.alloc(0)
    if (zip64) { extra.writeUInt16LE(1, 0); extra.writeUInt16LE(24, 2); [data.length, body.length, offset].forEach((n, i) => extra.writeBigUInt64LE(BigInt(n), 4 + i * 8)) }
    const head = Buffer.alloc(46)
    head.writeUInt32LE(0x02014b50, 0); head.writeUInt16LE(flags, 8); head.writeUInt16LE(stored ? 0 : 8, 10); head.writeUInt32LE(crc, 16)
    head.writeUInt32LE(zip64 ? 0xffffffff : body.length, 20); head.writeUInt32LE(zip64 ? 0xffffffff : data.length, 24)
    head.writeUInt16LE(file.length, 28); head.writeUInt16LE(extra.length, 30); head.writeUInt32LE(zip64 ? 0xffffffff : offset, 42)
    central.push(head, file, extra); parts.push(local, file, body)
    offset += 30 + file.length + body.length
  }
  const index = Buffer.concat(central), count = Object.keys(files).length, tail = []
  if (zip64) {
    const record = Buffer.alloc(56), locator = Buffer.alloc(20)
    record.writeUInt32LE(0x06064b50, 0); record.writeBigUInt64LE(BigInt(count), 32); record.writeBigUInt64LE(BigInt(index.length), 40); record.writeBigUInt64LE(BigInt(offset), 48)
    locator.writeUInt32LE(0x07064b50, 0); locator.writeBigUInt64LE(BigInt(offset + index.length), 8)
    tail.push(record, locator)
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(zip64 ? 0xffff : count, 10)
  end.writeUInt32LE(zip64 ? 0xffffffff : index.length, 12); end.writeUInt32LE(zip64 ? 0xffffffff : offset, 16)
  return Buffer.concat([...parts, index, ...tail, end])
}
const memory = buffer => ({ size: buffer.length, async *open(a, b) { yield buffer.subarray(a, b) } })

const entry = ({ id, name, folder }) => `<div class="flip-entry" id="entry-${id}" tabindex="0"><a href="https://drive.google.com/${folder ? 'drive/folders/' : 'file/d/'}${id}"><div class="flip-entry-title">${name}</div></a><div class="flip-entry-last-modified"><div>Dec 21</div></div></div>`

/** Google Drive, as far as this feature uses it. */
async function fakeDrive(folders, zips) {
  const state = { folders, zips, bytes: 0, drop: 0, mode: null }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x'), id = url.searchParams.get('id')
    if (url.pathname === '/embeddedfolderview') {
      if (!state.folders[id]) { res.writeHead(404); return res.end() }
      return res.end(`<div class="flip-entries">${state.folders[id].map(entry).join('')}</div>`)
    }
    const zip = state.zips[id]
    if (!zip || url.searchParams.get('confirm') !== 't' || state.mode === 'html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html>Quota exceeded</html>') }
    const [, a, b] = req.headers.range.match(/bytes=(\d+)-(\d+)/).map(Number)
    const body = zip.subarray(a, b + 1)
    res.writeHead(206, { 'content-range': `bytes ${a}-${b}/${zip.length}`, 'content-length': body.length })
    if (state.mode === 'hang' && body.length > 1000) return res.write(body.subarray(0, 10))
    if (state.drop && body.length > 1000) { state.drop--; res.write(body.subarray(0, body.length >> 1)); return setTimeout(() => res.destroy(), 20) }
    state.bytes += body.length
    res.end(body)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const host = `http://127.0.0.1:${server.address().port}`
  return Object.assign(state, { service: new DriveFolderService({ list: host, download: host }) })
}

const noise = (seed, length) => { const b = Buffer.alloc(length); let x = seed; for (let i = 0; i < length; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; b[i] = x >> 16 } return b }
const plugin = (dir, name, version, seed = 1, engine = '5.8.0') => ({
  [`${dir}/${name}.uplugin`]: JSON.stringify({ FriendlyName: `${name} friendly`, VersionName: version, EngineVersion: engine }),
  [`${dir}/Binaries/Win64/${name}.dll`]: noise(seed, 5000),
  [`${dir}/Resources/a.txt`]: 'hi',
})
function write(root, files) {
  for (const [name, value] of Object.entries(files)) { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value) }
}
function tree(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
    .map(e => { const f = path.join(e.parentPath, e.name); return `${path.relative(dir, f).replace(/\\/g, '/')}=${zlib.crc32(fs.readFileSync(f))}` }).sort()
}

async function setup(files, { id = 'zip-file-0001', installed = {}, deps = {} } = {}) {
  const engine = tmpDir('lg-engine-'), repo = tmpDir('lg-engine-repo-')
  write(engine, { 'Engine/Build/Build.version': JSON.stringify({ MajorVersion: 5, MinorVersion: 8 }), 'Engine/Plugins/Runtime/Stock/Stock.uplugin': '{}', ...installed })
  const drive = await fakeDrive({ [FOLDER]: [{ id, name: 'Marketplace.zip' }] }, { [id]: makeZip(files) })
  const service = new EnginePluginService({
    drive: drive.service, detect: async () => ({ engineAssociation: '5.8', uprojectPath: path.join(repo, 'G.uproject') }),
    engineCandidates: async () => [path.join(engine, 'missing'), engine], moreEngineCandidates: async () => [], chosenEnginesFile: () => path.join(engine, 'chosen.json'),
    editorRunning: async () => false, freeBytes: async () => 1e12, ...deps,
  })
  await service.saveFolder(repo, URL_ + '?usp=sharing')
  const none = () => {}
  return {
    engine, repo, drive, service, id, market: path.join(engine, 'Engine/Plugins/Marketplace'), work: path.join(engine, '.lucid-git-plugins'),
    publish: (file = id) => service.publish(repo, file, none),
    check: () => service.check(repo, id),
    install: async (pick, plan) => { plan ??= await service.check(repo, id); return service.install(repo, { fileId: id, token: plan.token, names: pick ?? plan.items.filter(i => ['new', 'update', 'retired'].includes(i.status)).map(i => i.name) }, none) },
  }
}
const status = plan => Object.fromEntries(plan.items.map(i => [i.name, i.status]))

test('Drive links and folder pages are read, and unreadable ones explained', async () => {
  expect(parseDriveFolderId(URL_ + '?usp=sharing')).toBe(FOLDER)
  expect(parseDriveFolderId(`https://drive.google.com/drive/u/0/folders/${FOLDER}`)).toBe(FOLDER)
  for (const bad of ['', 'nope', 'https://evil.test/drive/folders/folder-root-0001', 'https://drive.google.com/file/d/abc']) expect(() => parseDriveFolderId(bad)).toThrow(/Google Drive folder link/)
  expect(() => parseFolderPage('<html>Sign in</html>')).toThrow(/Anyone with the link/)
  const drive = await fakeDrive({
    [FOLDER]: [{ id: 'zip-aaaaaaaa', name: 'A &amp; B.zip' }, { id: 'readme-00001', name: 'readme.txt' }, { id: 'subfolder-01', name: 'UE 5.7', folder: true }],
    'subfolder-01': [{ id: 'zip-bbbbbbbb', name: 'Old.ZIP' }, { id: FOLDER, name: 'loop', folder: true }],
  }, {})
  expect(await drive.service.listZips(URL_)).toEqual([
    { fileId: 'zip-aaaaaaaa', name: 'A & B.zip', folder: '', modified: 'Dec 21' }, { fileId: 'zip-bbbbbbbb', name: 'Old.ZIP', folder: 'UE 5.7', modified: 'Dec 21' }])
  await expect(drive.service.listZips('https://drive.google.com/drive/folders/private-0001')).rejects.toThrow(/Anyone with the link/)
})

test('zips are read entry by entry, including zip64, and unsafe ones are refused', async () => {
  const files = { 'P/a.bin': noise(3, 40000), 'P/empty': '', 'P/b.txt': 'short' }
  for (const zip64 of [false, true]) {
    const source = memory(makeZip(files, { zip64 })), index = await readZipIndex(source), got = {}
    expect(index.entries.map(e => e.path)).toEqual(Object.keys(files))
    await readZipEntries(source, [index.entries[2], index.entries[0], index.entries[1]], async (e, content) => { const c = []; for await (const x of content) c.push(x); got[e.path] = Buffer.concat(c) })
    for (const name in files) expect(got[name].equals(Buffer.from(files[name]))).toBe(true)
  }
  for (const name of ['../x', 'a/../../x', '/x', 'C:/x', 'a\\..\\x', 'a/CON', 'a/x.', 'a//b', 'a/nul.txt']) await expect(readZipIndex(memory(makeZip({ [name]: 'x' })))).rejects.toThrow(/unsafe file path/)
  await expect(readZipIndex(memory(makeZip({ 'a/X': '1', 'A/x': '2' })))).rejects.toThrow(/same file twice/)
  await expect(readZipIndex(memory(makeZip({ a: '1' }, { flags: 1 })))).rejects.toThrow(/Password/)
  await expect(readZipIndex(memory(makeZip(files).subarray(0, -30)))).rejects.toThrow(/complete zip/)
  const damaged = makeZip(files); damaged[60] ^= 0xff
  const index = await readZipIndex(memory(damaged))
  await expect(readZipEntries(memory(damaged), [index.entries[0]], async (_, c) => { for await (const x of c) void x })).rejects.toThrow()
})

test('plugins are found by .uplugin; nested and grouped folders follow Unreal', async () => {
  const index = await readZipIndex(memory(makeZip({ 'Marketplace/Group/A1/A.uplugin': '{}', 'Marketplace/Group/A1/Inner/B.uplugin': '{}', 'Marketplace/Group/note.txt': 'x', 'C/C.uplugin': '{}' })))
  const { plugins, loose } = packagePlugins(index)
  expect(plugins.map(p => [p.name, p.path, p.entries.length])).toEqual([['A', 'Group/A1', 2], ['C', 'C', 1]])
  expect(loose).toEqual(['Marketplace/Group/note.txt'])
})

test('only outdated plugins download; matches go by .uplugin and stock plugins stay', async () => {
  const same = plugin('X', 'Same', '1.0', 5), old = plugin('X', 'Tool', '1.0', 6)
  const installed = {}
  for (const [k, v] of Object.entries(same)) installed[k.replace('X/', 'Engine/Plugins/Marketplace/AnyFolderName/')] = v
  for (const [k, v] of Object.entries(old)) installed[k.replace('X/', 'Engine/Plugins/Marketplace/ToolabcV1/')] = v
  installed['Engine/Plugins/Marketplace/ToolabcV1/leftover.txt'] = 'old'
  installed['Engine/Plugins/Marketplace/Personal/Personal.uplugin'] = '{}'
  installed['Engine/Plugins/Developer/Tool/Tool.uplugin'] = '{"stock":true}'
  // Same sizes as the installed Tool, so only its content gives the change away.
  const s = await setup({ ...plugin('Marketplace/Same1', 'Same', '1.0', 5), ...plugin('Marketplace/ToolabcV2', 'Tool', '1.1', 7), ...plugin('Marketplace/Group/Fresh', 'Fresh', '3.0', 8) }, { installed })
  const { package: pack } = await s.publish()
  expect(pack).toMatchObject({ engineVersion: '5.8', name: 'Marketplace.zip', retired: [] })
  const plan = await s.check()
  expect(status(plan)).toEqual({ Same: 'current', Tool: 'update', Fresh: 'new' })
  expect(plan.items.find(i => i.name === 'Tool')).toMatchObject({ installedVersion: '1.0', version: '1.1', removes: [path.join(s.market, 'ToolabcV1')], note: expect.stringContaining('left alone') })
  const before = s.drive.bytes
  expect(await s.install(null, plan)).toEqual({ installed: ['Fresh', 'Tool'], removed: [] })
  expect(s.drive.bytes - before).toBeLessThan(s.drive.zips[s.id].length)
  expect(fs.readdirSync(s.market).sort()).toEqual(['AnyFolderName', 'Group', 'Personal', 'ToolabcV2'])
  expect(tree(path.join(s.market, 'ToolabcV2')).length).toBe(3)
  expect(fs.readFileSync(path.join(s.engine, 'Engine/Plugins/Developer/Tool/Tool.uplugin'), 'utf8')).toBe('{"stock":true}')
  expect(fs.readdirSync(s.work)).toEqual(['installed.json'])
  expect(new Set(Object.values(status(await s.check())))).toEqual(new Set(['current']))
})

test('a new zip retires dropped plugins, and an unpublished change is refused', async () => {
  const s = await setup({ ...plugin('Marketplace/Keep', 'Keep', '1', 1), ...plugin('Marketplace/G/Drop', 'Drop', '1', 2) })
  await s.publish(); await s.install()
  s.drive.zips[s.id] = makeZip(plugin('Marketplace/Keep', 'Keep', '2', 3))
  await expect(s.check()).rejects.toThrow(/changed after it was published/)
  expect((await s.publish()).package.retired).toEqual(['Drop'])
  const plan = await s.check()
  expect(status(plan)).toEqual({ Keep: 'update', Drop: 'retired' })
  expect(plan.items[1].managed).toBe(true)
  expect(await s.install(null, plan)).toEqual({ installed: ['Keep'], removed: ['Drop'] })
  expect(fs.readdirSync(s.market)).toEqual(['Keep'])
})

test('content that differs from the published hash is never installed', async () => {
  const s = await setup(plugin('Marketplace/A', 'A', '1', 1))
  await s.publish()
  const file = path.join(s.repo, '.lucid-git/engine-plugins.json'), config = JSON.parse(fs.readFileSync(file))
  config.packages[0].plugins[0].digest = 'a'.repeat(64)
  fs.writeFileSync(file, JSON.stringify(config))
  await expect(s.install()).rejects.toThrow(/does not match the published version/)
  expect(fs.existsSync(path.join(s.market, 'A'))).toBe(false)
  expect(fs.readdirSync(s.work)).toEqual([])
})

test('a failed swap restores every folder, and a crash mid-swap is undone on the next check', async () => {
  const installed = {}
  for (const n of ['A', 'B']) for (const [k, v] of Object.entries(plugin(`Engine/Plugins/Marketplace/${n}`, n, '1', 1))) installed[k] = v
  const s = await setup({ ...plugin('Marketplace/A', 'A', '2', 2), ...plugin('Marketplace/B', 'B', '2', 3) }, { installed })
  await s.publish()
  const before = tree(s.market), rename = fs.promises.rename
  fs.promises.rename = async (from, to) => { if (/staging.b$/.test(from)) throw Object.assign(Error('disk'), { code: 'EIO' }); return rename(from, to) }
  try { await expect(s.install()).rejects.toThrow('disk') } finally { fs.promises.rename = rename }
  expect(tree(s.market)).toEqual(before)
  expect(fs.existsSync(path.join(s.work, 'journal.json'))).toBe(false)

  // As left by a crash: A moved out and replaced, B untouched.
  const backup = path.join(s.work, 'backup/0'), staged = path.join(s.work, 'staging/a'), live = path.join(s.market, 'A')
  fs.mkdirSync(path.dirname(backup), { recursive: true }); fs.renameSync(live, backup); write(live, { 'A.uplugin': '{"VersionName":"2"}' })
  fs.writeFileSync(path.join(s.work, 'journal.json'), JSON.stringify({ names: ['A', 'B'], moves: [{ from: live, to: backup }, { from: staged, to: live }] }))
  expect(status(await s.check())).toEqual({ A: 'update', B: 'update' })
  expect(tree(s.market)).toEqual(before)
  expect(fs.existsSync(backup)).toBe(false)
})

test('install refuses an open editor, a stale review, a full disk, the wrong engine and occupied folders', async () => {
  let open = false, free = 1e12, association = '5.8'
  const s = await setup({ ...plugin('Marketplace/A', 'A', '1', 1), ...plugin('Marketplace/Taken', 'New', '1', 2) }, {
    installed: { 'Engine/Plugins/Marketplace/Taken/Other.uplugin': '{}' }, deps: { detect: async () => ({ engineAssociation: association, uprojectPath: 'x' }), editorRunning: async () => open, freeBytes: async () => free } })
  await s.publish()
  const plan = await s.check()
  expect(status(plan)).toEqual({ A: 'new', New: 'blocked' })
  await expect(s.install(['New'], plan)).rejects.toThrow(/Select at least one/)
  open = true; await expect(s.install(['A'], plan)).rejects.toThrow(/Close every Unreal Editor/); open = false
  free = 1000; await expect(s.install(['A'], plan)).rejects.toThrow(/needs 1\.0 GB free/); free = 1e12
  write(s.market, { 'Sneaky/A.uplugin': '{}' })
  await expect(s.install(['A'], plan)).rejects.toThrow(/changed since you reviewed/)
  expect(fs.existsSync(path.join(s.market, 'Sneaky/A.uplugin'))).toBe(true)
  write(s.engine, { 'Engine/Build/Build.version': '{"MajorVersion":5,"MinorVersion":6}' })
  await expect(s.check()).rejects.toThrow(/Unreal Engine 5\.8 was not found/)
  association = '{0F1A2B3C-0000-0000-0000-000000000000}'
  await expect(s.check()).rejects.toThrow(/is for Unreal Engine 5\.8, but this project uses 5\.6/)
})

test('dropped connections resume, a quota page is explained, and cancelling leaves nothing behind', async () => {
  const s = await setup(plugin('Marketplace/A', 'A', '1', 1))
  s.drive.drop = 2; await s.publish()
  s.drive.drop = 1; const plan = await s.check()
  s.drive.mode = 'html'; await expect(s.install(null, plan)).rejects.toThrow(/downloaded too often/)
  s.drive.mode = 'hang'
  const pending = s.install(null, plan).catch(e => e)
  await expect(s.check()).rejects.toThrow(/still running/)
  await new Promise(r => setTimeout(r, 400)); s.service.cancel()
  expect(isCancellation(await pending)).toBe(true)
  expect(fs.existsSync(path.join(s.market, 'A'))).toBe(false)
  s.drive.mode = null
  expect((await s.install(null, plan)).installed).toEqual(['A'])
})

test('config from the repository is validated and the engine lookup explains failures', async () => {
  const s = await setup(plugin('Marketplace/A', 'A', '1', 1))
  fs.writeFileSync(path.join(s.repo, '.lucid-git/engine-plugins.json'), '{"version":1,"folderUrl":"x","packages":[{}]}')
  expect(() => s.service.loadConfig(s.repo)).toThrow(/is not valid/)
  const missing = new EnginePluginService({ detect: async () => ({ engineAssociation: '5.7', uprojectPath: 'x' }), engineCandidates: async () => [], moreEngineCandidates: async () => [], chosenEnginesFile: () => path.join(tmpDir('lg-ep-'), 'c.json') })
  expect(await missing.overview(tmpDir('lg-ep-'))).toMatchObject({ config: null, engine: null, engineProblem: expect.stringContaining('5.7 was not found') })
})

test('the panel selects safe defaults, spells out deletions and installs only what was confirmed', async () => {
  const { component, find, store } = require('./renderer-harness')
  const item = (name, status, extra) => ({ name, friendlyName: name, status, installedVersion: '1', version: '2', target: 't', removes: [], downloadBytes: 1e6, installedBytes: 1, managed: false, note: null, ...extra })
  const pack = { fileId: 'z', name: 'M.zip', folder: '', indexSha256: 'i', engineVersion: '5.8', plugins: [], retired: [], publishedAt: '' }
  const plan = { repoPath: 'repo', fileId: 'z', token: 't1', engine: { root: 'E', version: '5.8' }, items: [
    item('Up', 'update', { removes: ['E\\Old'] }), item('ByHand', 'retired', { removes: ['E\\ByHand'] }), item('Stuck', 'blocked'), item('Ok', 'current')] }
  const installs = [], confirms = []
  let answer = false
  const h = component('src/components/unreal/EnginePluginsSection.tsx', {
    '@/ipc': { ipc: { uePluginsOverview: async () => ({ config: { folderUrl: 'u', packages: [pack] }, engine: plan.engine, engineProblem: null }) } },
    '@/stores/authStore': { useAuthStore: store({ isAdmin: () => false }) },
    '@/stores/dialogStore': { useDialogStore: store({ confirm: async o => { confirms.push(o); return answer } }) },
    '@/stores/repoStore': { useRepoStore: store({ syncTick: 0 }) },
    '@/stores/enginePluginStore': { useEnginePluginStore: store({ task: null, plan, outcome: null, check() {}, publish() {}, install: async (...a) => { installs.push(a) }, cancel() {} }) },
  })
  const render = () => h.render('EnginePluginsSection', { repoPath: 'repo' })
  render(); h.effects[1](); await new Promise(r => setImmediate(r))
  const boxes = tree => { const out = []; find(tree, n => { if (n.type === 'AppCheckbox') out.push([n.props.label, n.props.checked, n.props.disabled]); return false }); return out }
  let tree_ = render()
  expect(boxes(tree_)).toEqual([['Select all plugins', true, false], ['Select Up', true, false], ['Select ByHand', false, false], ['Select Stuck', false, true]])
  expect(find(tree_, n => n.props?.['aria-label'] === 'Google Drive folder link')).toBeNull()
  const button = () => find(render(), n => n.type?.name === 'Button' && n.props.accent)
  button().props.onClick(); await new Promise(r => setImmediate(r))
  expect(installs).toEqual([])
  expect(confirms[0]).toMatchObject({ danger: true, detail: expect.stringContaining('E\\Old') })
  expect(confirms[0].detail).not.toContain('ByHand')
  answer = true; button().props.onClick(); await new Promise(r => setImmediate(r))
  expect(JSON.parse(JSON.stringify(installs))).toEqual([['repo', 'z', ['Up']]])
})

test('an admin can hide the member tool, and publishing keeps that choice', async () => {
  const s = await setup(plugin('Marketplace/A', 'A', '1', 1))
  await s.publish()
  expect(s.service.isOpenToTeam(s.repo)).toBe(true)
  await s.service.setShowInTools(s.repo, false)
  await s.publish()
  await s.service.saveFolder(s.repo, URL_)
  expect(s.service.loadConfig(s.repo)).toMatchObject({ showInTools: false, packages: [{ fileId: s.id }] })
  expect(s.service.isOpenToTeam(s.repo)).toBe(false)
  await s.service.setShowInTools(s.repo, true)
  expect(s.service.isOpenToTeam(s.repo)).toBe(true)
  const file = path.join(s.repo, '.lucid-git/engine-plugins.json')
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), showInTools: 'no' }))
  expect(() => s.service.loadConfig(s.repo)).toThrow(/is not valid/)
  await expect(s.service.setShowInTools(tmpDir('lg-ep-'), true)).rejects.toThrow(/folder first/)
})

test('an editor opened during the download delays the swap instead of losing the download', async () => {
  let checks = 0, openFrom = 2, openTo = 3, onOpen = () => {}
  const s = await setup(plugin('Marketplace/A', 'A', '1', 1), { deps: { editorRunning: async () => { checks++; const open = checks >= openFrom && checks <= openTo; if (open) onOpen(); return open } } })
  await s.publish()
  const market = path.join(s.market, 'A'), phases = []
  const install = async () => { checks = 0; phases.length = 0; const plan = await s.check(); checks = 0; return s.service.install(s.repo, { fileId: s.id, token: plan.token, names: ['A'] }, p => phases.push(p.phase)) }
  // Still open: cancelling must work and leave the engine alone.
  openTo = Infinity
  const pending = install().catch(e => e)
  await expect.poll(() => phases.includes('waiting')).toBe(true)
  expect(fs.existsSync(market)).toBe(false)
  s.service.cancel()
  expect(isCancellation(await pending)).toBe(true)
  // Folders changed while it was open: the review no longer applies.
  openTo = 2; onOpen = () => write(s.market, { 'Other/A.uplugin': '{}' })
  await expect(install()).rejects.toThrow(/changed since you reviewed/)
  expect(fs.existsSync(path.join(s.market, 'Other/A.uplugin'))).toBe(true)
  fs.rmSync(path.join(s.market, 'Other'), { recursive: true }); onOpen = () => {}
  expect((await install()).installed).toEqual(['A'])
  expect(phases.indexOf('waiting')).toBeLessThan(phases.indexOf('installing'))
  expect(fs.existsSync(path.join(market, 'A.uplugin'))).toBe(true)
})

test('the engine is found on any drive, and a folder picked by hand is remembered', async () => {
  const { launcherEngines } = require('../dist-electron/services/EnginePluginService')
  const list = JSON.stringify({ InstallationList: [{ InstallLocation: 'Z:\\Игры\\UE', AppName: 'UE_5.8' }, { InstallLocation: 'C:\\Other', AppName: 'UE_5.7' }, null] })
  expect(launcherEngines('\uFEFF' + list, '5.8')).toEqual(['Z:\\Игры\\UE'])
  expect(launcherEngines('broken', '5.8')).toEqual([])

  const base = tmpDir('lg-odd-'), file = path.join(base, 'chosen.json'), project = path.join(base, 'P/G.uproject')
  const engine = (name, minor) => { const root = path.join(base, name); write(root, { 'Engine/Build/Build.version': JSON.stringify({ MajorVersion: 5, MinorVersion: minor }) }); return root }
  const right = engine('Движок é/my engine', 8), second = engine('second', 8), wrong = engine('wrong', 7)
  let association = '5.8', registered = [], more = []
  const service = () => new EnginePluginService({ detect: async () => ({ engineAssociation: association, uprojectPath: project }), engineCandidates: async () => registered, moreEngineCandidates: async () => more, chosenEnginesFile: () => file })
  await expect(service().findEngine('r')).rejects.toThrow(/5\.8 was not found.*choose its folder/)
  // A leftover or mislabelled registration must not hide the right engine.
  registered = [path.join(base, 'gone'), wrong]; more = [right]
  expect(await service().findEngine('r')).toEqual({ root: right, version: '5.8' })
  registered = [second]
  expect((await service().findEngine('r')).root).toBe(second)

  await expect(service().chooseEngine('r', base)).rejects.toThrow(/is not an Unreal Engine folder/)
  await expect(service().chooseEngine('r', wrong)).rejects.toThrow(/is Unreal Engine 5\.7, but this project uses 5\.8/)
  expect((await service().chooseEngine('r', path.join(right, 'Engine/Build'))).root).toBe(right)
  expect((await service().findEngine('r')).root).toBe(right)
  // The picked engine was uninstalled: use the registered one again.
  fs.renameSync(right, right + ' moved')
  expect((await service().findEngine('r')).root).toBe(second)

  association = ''
  await expect(service().findEngine('r')).rejects.toThrow(/Choose the engine folder/)
  await service().chooseEngine('r', wrong)
  expect((await service().findEngine('r')).root).toBe(wrong)
})
