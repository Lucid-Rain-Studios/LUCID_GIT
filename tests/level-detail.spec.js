const { test, expect } = require('@playwright/test')
const fs = require('node:fs'), path = require('node:path'), http = require('node:http'), Module = require('node:module'), { spawnSync } = require('node:child_process')
const { DIST, git, tmpDir, cleanup, previewAsset, chooseOption } = require('./helpers')
const root = path.resolve(__dirname, '..'), helper = path.join(root, 'tools/BlueprintExtractor/bin/Release/net10.0')
test.afterAll(cleanup)

const floats = values => Buffer.from(new Float32Array(values).buffer).toString('base64'), ints = values => Buffer.from(new Int32Array(values).buffer).toString('base64')
const unpack = (Type, value) => Array.from(new Type(Uint8Array.from(Buffer.from(value, 'base64')).buffer))

test('closer shapes honor a limit per mesh, smooth gentle edges and leave out what cannot be read', () => {
  const int = value => { const bytes = Buffer.alloc(4); bytes.writeInt32LE(value); return bytes }, text = value => Buffer.concat([int(value.length + 1), Buffer.from(value + '\0')])
  const column = (name, type, unit, data) => Buffer.concat([text(name), int(type), int(1), int(data.length / unit), int(1), int(1), int(unit), int(data.length / unit), data, Buffer.alloc(type === 1 ? 12 : 4), int(0)])
  const table = (name, count, columns) => { const bits = Buffer.alloc(Math.ceil(count / 32) * 4); for (let i = 0; i < count; i++) bits[i >> 3] |= 1 << (i & 7); return Buffer.concat([text(name), int(1), int(count), bits, int(0), int(count), int(columns.length), ...columns]) }
  const raw = values => Buffer.from(values.buffer)
  const save = (file, positions, triangles) => {
    const body = Buffer.concat([int(3), table('Vertices', positions.length / 3, [column('Position', 1, 12, raw(new Float32Array(positions)))]), table('VertexInstances', triangles.length, [column('VertexIndex', 4, 4, raw(new Int32Array(triangles)))]), table('Triangles', triangles.length / 3, [column('VertexInstanceIndex', 4, 4, raw(Int32Array.from(triangles, (_, i) => i)))])])
    const head = Buffer.alloc(64); head.writeUInt32BE(0xb7756362); head.writeBigUInt64BE(BigInt(body.length), 16); head.writeBigUInt64BE(BigInt(body.length + 64), 24)
    fs.writeFileSync(file, Buffer.concat([Buffer.from('package header'), head, body]))
  }
  const dir = tmpDir('lg-level-shapes-')
  // Two faces that meet at a right angle, and a dense flat grid.
  save(path.join(dir, 'Corner.uasset'), [0, 0, 0, 0, 100, 0, 100, 0, 0, 0, 0, 100], [0, 2, 1, 0, 1, 3])
  const size = 60, positions = [], triangles = []
  for (let y = 0; y <= size; y++) for (let x = 0; x <= size; x++) positions.push(x, y, 0)
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) { const at = y * (size + 1) + x; triangles.push(at, at + 1, at + size + 1, at + 1, at + size + 2, at + size + 1) }
  save(path.join(dir, 'Dense.uasset'), positions, triangles)
  const packages = ['/Game/Corner', '/Game/Dense', '/Game/Missing'], ask = (id, limits) => JSON.stringify({ id, geometry: 'shapes', file: dir, packages, limits, mounts: { '/Game/': dir } })
  const run = spawnSync('dotnet', [path.join(helper, 'BlueprintExtractor.dll'), '--worker'], { input: ask('1', [100, 500, 100]) + '\n' + ask('2', [100, 9000, 100]) + '\n', encoding: 'utf8', timeout: 20000 })
  const [few, all] = run.stdout.trim().split('\n').map(line => JSON.parse(line).document)
  expect(Object.keys(few.meshes)).toEqual(['/Game/Corner', '/Game/Dense'])
  expect(few.meshes['/Game/Dense'].triangleCount).toBeLessThanOrEqual(500); expect(few.meshes['/Game/Dense'].triangleCount).toBeGreaterThan(200); expect(all.meshes['/Game/Dense'].triangleCount).toBe(7200)
  const corner = unpack(Int8Array, few.meshes['/Game/Corner'].normals); expect(corner).toHaveLength(18)
  expect(corner.slice(0, 3).map(Math.abs)).toEqual([0, 0, 127]); expect(corner.slice(9, 12).map(Math.abs)).toEqual([127, 0, 0])
  expect(new Set(unpack(Int8Array, all.meshes['/Game/Dense'].normals).filter((_, i) => i % 3 === 2))).toEqual(new Set([127]))
})

test('the triangle budget goes to rare meshes first and never below what is shown', () => {
  const file = path.join(tmpDir('lg-level-limits-'), 'limits.cjs')
  require('esbuild').buildSync({ entryPoints: [path.join(root, 'src/lib/levelSurface.ts')], outfile: file, bundle: true, platform: 'node', format: 'cjs' })
  const { detailLimits } = require(file), of = (list, name) => list.find(item => item.name === name).limit
  const few = detailLimits([{ name: 'Statue', uses: 1, shown: 1500, saved: 900000 }, { name: 'Statue', uses: 2, shown: 1000, saved: 900000 }])
  expect(few).toEqual([{ name: 'Statue', limit: 40000 }])
  const crowd = detailLimits([{ name: 'Statue', uses: 1, shown: 300, saved: 900000 }, { name: 'Grass', uses: 50000, shown: 24, saved: 5000 }, { name: 'Brick', uses: 9000, shown: 700, saved: 700 }])
  expect(crowd.map(item => item.name)).toEqual(['Grass', 'Brick', 'Statue']); expect(of(crowd, 'Statue')).toBe(40000); expect(of(crowd, 'Brick')).toBeGreaterThanOrEqual(700); expect(of(crowd, 'Grass')).toBeLessThan(300)
  const many = detailLimits(Array.from({ length: 500 }, (_, i) => ({ name: 'M' + i, uses: 1, shown: 100, saved: 100000 })))
  expect(many.reduce((sum, item) => sum + item.limit, 0)).toBeLessThanOrEqual(3_000_000)
})

test('edited materials are read once per revision, resaved and unreadable ones are not called edits', async () => {
  const load = Module._load, home = tmpDir('lg-level-materials-home-')
  Module._load = function (name, ...rest) { return name === 'electron' ? { app: { isPackaged: false, getPath: () => home } } : load.call(this, name, ...rest) }
  let service, geometry, assets
  try {
    const { BlueprintRevisionService } = require(path.join(DIST, 'services/BlueprintRevisionService'))
    geometry = require(path.join(DIST, 'services/FastGeometryService')).fastGeometryService; assets = require(path.join(DIST, 'services/AssetDiffService')).assetDiffService
    service = new BlueprintRevisionService(helper, path.join(home, 'cache'))
  } finally { Module._load = load }
  const repo = fs.realpathSync(tmpDir('lg-level-materials-repo-')), content = path.join(repo, 'Content'), materials = geometry.materials, pointer = assets.resolveLfsPointer
  const put = (name, look) => fs.writeFileSync(path.join(content, name + '.uasset'), typeof look === 'string' ? look : JSON.stringify(look)), commit = message => { git(repo, 'add', '-A'); git(repo, 'commit', '-m', message); return git(repo, 'rev-parse', 'HEAD').toString().trim() }
  fs.mkdirSync(content); git(repo, 'init'); git(repo, 'config', 'user.name', 'T'); git(repo, 'config', 'user.email', 't@example.com')
  put('M_Red', { uses: ['T_Paint'], look: 1 }); put('T_Paint', { look: 'red' }); put('M_Same', { look: 7 }); put('M_Saved', { look: 3, saved: 1 }); put('M_Away', { look: 5 })
  const left = commit('one')
  // The later version uses a texture the earlier one never had; only another round finds it.
  put('M_Red', { uses: ['T_New'], look: 2 }); put('T_New', { look: 'blue' }); put('M_Saved', { look: 3, saved: 2 }); put('M_Away', 'version https://git-lfs.github.com/spec/v1\noid sha256:' + 'a'.repeat(64) + '\nsize 20\n')
  const right = commit('two')
  put('M_Red', { uses: ['T_New'], look: 9 }); put('T_New', { look: 'green' })
  const calls = []
  // Stands in for the reader: a material is JSON that names its look and textures.
  geometry.materials = async (_repo, _file, packages, size, options) => {
    calls.push({ packages, size, ...options })
    const textures = {}, open = name => { const file = path.join(content, name + '.uasset'), other = options.replacements?.[file]; const from = other === undefined ? file : other; return { file, data: from && fs.existsSync(from) ? JSON.parse(fs.readFileSync(from, 'utf8').startsWith('{') ? fs.readFileSync(from, 'utf8') : '{"look":0}') : undefined } }
    return { schemaVersion: 1, textures, materials: packages.map(name => {
      const own = open(name.split('/').pop()), used = (own.data?.uses ?? []).map(open)
      if (used[0]?.data) textures['/Game/Picture'] = { mime: 'image/png', data: used[0].data.look }
      return { package: name, ...(used[0]?.data ? { texture: '/Game/Picture' } : {}), files: [own.file, ...used.map(item => item.file)], digest: JSON.stringify([own.data?.look, used.map(item => item.data?.look)]) }
    }) }
  }
  assets.resolveLfsPointer = async () => { throw new Error('Not cached.') }
  try {
    const request = { filePath: 'Content/Arena.umap', leftRef: left, rightRef: right, packages: ['/Game/M_Red', '/Game/M_Same', '/Game/M_Saved', '/Game/M_Away'] }
    const found = await service.levelMaterials(repo, request), by = name => found.materials.find(item => item.package === '/Game/' + name)
    expect(by('M_Red')).toEqual({ package: '/Game/M_Red', texture: '/Game/Picture@after', before: { package: '/Game/M_Red', texture: '/Game/Picture@before' } })
    // Each side shows its own commit, not the newer version on disk.
    expect([found.textures['/Game/Picture@before'].data, found.textures['/Game/Picture@after'].data]).toEqual(['red', 'blue'])
    expect(by('M_Same')).toEqual({ package: '/Game/M_Same' }); expect(by('M_Saved')).toEqual({ package: '/Game/M_Saved' }); expect(by('M_Away')).toEqual({ package: '/Game/M_Away' }); expect(found.unread).toBe(1)
    expect(calls[0]).toMatchObject({ size: 256, files: true }); expect(calls.slice(1).every(call => !call.packages.includes('/Game/M_Same'))).toBe(true)
    // Against the working folder the later side is the disk, and captured copies are gone afterwards.
    const working = await service.levelMaterials(repo, { ...request, rightRef: 'WORKING', packages: ['/Game/M_Red'], detail: true })
    expect(working.textures['/Game/Picture@after'].data).toBe('green'); expect(calls.at(-1)).toMatchObject({ size: 512, detail: true }); expect(fs.readdirSync(path.join(home, 'cache')).filter(name => name.startsWith('materials-read'))).toEqual([])
    // The same revision twice needs no second look.
    calls.length = 0; expect((await service.levelMaterials(repo, { ...request, leftRef: right })).materials.some(item => item.before)).toBe(false); expect(calls).toHaveLength(1)
    await expect(service.levelMaterials(repo, { ...request, leftRef: '--output=x' })).rejects.toThrow('Invalid Blueprint revision'); await expect(service.levelMaterials(repo, { ...request, held: [4] })).rejects.toThrow('Invalid material request')
  } finally { geometry.materials = materials; assets.resolveLfsPointer = pointer; service.stop() }
})

test('Layers, Detail and edited materials change what the level shows without a second level read', async ({ page }) => {
  const level = '/Game/Arena.Arena.PersistentLevel', object = (name, tag) => ({ id: name, name, path: `${level}.${name}`, outer: level, classPath: '/Script/Engine.StaticMeshActor', properties: { ActorLabel: name, Tag: tag }, decoded: true, opaqueProperties: [], opaqueBytes: 0, opaqueHash: '', diagnostics: [] })
  const side = (ref, tag) => ({ status: 'ready', ref, path: 'Content/Arena.umap', contentHash: ref, documentKey: ref, document: { schemaVersion: 1, readerVersion: 18, packagePath: 'x', engineVersion: '5.8.0', assetClass: '/Script/Engine.World', status: 'complete', diagnostics: [], graphs: [], assetReview: { family: 'map', cooked: false, objects: [object('Wall', tag), object('Lamp', tag), object('Meadow', 1)], references: [], coverage: [] } } })
  const at = (x, y) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, 0, 1]
  const tile = (name, places, actor, more = {}) => ({ name, exact: true, simplified: true, vertexCount: 4, triangleCount: 2, sourceTriangles: 800, positions: floats([-90, -90, 0, 90, -90, 0, 90, 90, 0, -90, 90, 0]), indices: ints([0, 1, 2, 0, 2, 3]), matrices: floats(places.flat()), actors: ints(places.map(() => actor)), ...more })
  const uvs = floats([0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1]), slots = ints([0, 0]), meshes = [
    tile('/Game/Tile', [at(0, 0)], 0, { uvs, slots, looks: [[0]], look: ints([0]) }),
    tile('/Game/Fern', [at(0, 300), at(200, 300)], 2, { layer: 'foliage' }),
    tile('/Light/Point light', [at(0, -300), at(0, -500)], 1, { layer: 'lights', sides: Buffer.from([1, 2]).toString('base64') })]
  const overview = { schemaVersion: 1, actors: ['Wall', 'Lamp', 'Meadow'].map(id => ({ id, label: id })), skipped: {}, materials: ['/Game/M_Paint'], meshes, stats: { placements: 5, placeholders: 0, omitted: 0, triangles: 10, packages: 1, totalPackages: 1, failed: 0, actorMs: 1, totalMs: 1 } }
  const dir = tmpDir('lg-level-detail-'), errors = []; page.on('pageerror', error => errors.push(error.message)); page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  await require('esbuild').build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {UnrealAssetReview} from './src/components/diff/UnrealAssetReview';import './src/index.css';createRoot(document.getElementById('root')).render(<UnrealAssetReview repoPath="test" request={{filePath:'Content/Arena.umap',leftRef:'HEAD',rightRef:'WORKING'}}/>);`, resolveDir: root, loader: 'tsx' }, alias: { '@': path.join(root, 'src') }, outfile: path.join(dir, 'app.js'), bundle: true, format: 'esm' })
  const bridge = `window.log=[];const flat=color=>{const c=document.createElement('canvas');c.width=c.height=4;const p=c.getContext('2d');p.fillStyle=color;p.fillRect(0,0,4,4);return{mime:'image/png',data:c.toDataURL().split(',')[1]}};window.lucidGit={log:async()=>[],logRendererEvent:async()=>{},blueprintCancel:async()=>{},blueprintCompare:async()=>(${JSON.stringify({ left: side('HEAD', 1), right: side('WORKING', 2) })}),
    levelOverview:async(r,q)=>{window.log.push('level'+(q.surfaces?' surfaces':''));return ${JSON.stringify(overview)}},
    levelMaterials:async(r,q)=>{window.log.push('materials '+q.detail);const extra=q.detail?{normal:'/Game/N',packed:'/Game/P',world:100,rough:[.2,.9]}:{};return{schemaVersion:1,unread:0,materials:[{package:'/Game/M_Paint',texture:'/Game/T@after',...extra,before:{package:'/Game/M_Paint',texture:'/Game/T@before',...extra}}],textures:{'/Game/T@after':flat('#0000ff'),'/Game/T@before':flat('#ff0000'),...(q.detail?{'/Game/N':flat('#8080ff'),'/Game/P':flat('#ffff00')}:{})}}},
    levelShapes:async(r,f,packages,limits)=>{window.log.push('shapes '+packages.join()+' '+limits.join());const m=${JSON.stringify(meshes)}[0];return{schemaVersion:1,meshes:{'/Game/Tile':{triangleCount:2,positions:m.positions,indices:m.indices,uvs:m.uvs,slots:m.slots,normals:btoa(String.fromCharCode(...Array.from({length:18},(_,i)=>i%3===2?127:0)))}}}}}`
  const server = http.createServer((req, res) => {
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); return res.end(`<html data-theme="dark"><link rel="stylesheet" href="/app.css"><style>html,body,#root{margin:0;width:100%;height:100%;display:flex}.uar-level-help,.uar-level-note{visibility:hidden}.uar-level canvas{outline:none!important}</style><div id="root"></div><script>${bridge}</script><script type="module" src="/app.js"></script></html>`) }
    res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(previewAsset(dir, req.url))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    await page.setViewportSize({ width: 1100, height: 800 }); await page.goto(`http://127.0.0.1:${server.address().port}`)
    const view = page.locator('.uar-level'), canvas = view.locator('canvas'), rows = page.getByRole('complementary', { name: 'Meshes in this level' }).getByRole('button'), press = name => page.getByRole('button', { name, exact: true }).click()
    const hue = () => page.evaluate(async data => {
      const image = new Image(); image.src = 'data:image/png;base64,' + data; await image.decode()
      const flat = document.createElement('canvas'); flat.width = image.width; flat.height = image.height; const context = flat.getContext('2d'); context.drawImage(image, 0, 0)
      const pixels = context.getImageData(0, 0, flat.width, flat.height).data; let red = 0, blue = 0
      for (let i = 0; i < pixels.length; i += 4) { if (pixels[i] > pixels[i + 2] + 60 && pixels[i] > pixels[i + 1] + 60) red++; if (pixels[i + 2] > pixels[i] + 60 && pixels[i + 2] > pixels[i + 1] + 60) blue++ }
      return red > 800 ? 'red' : blue > 800 ? 'blue' : ''
    }, buffer).catch(() => '')
    let buffer = ''; const shown = async () => { buffer = (await canvas.screenshot()).toString('base64'); return hue() }
    // Lights start hidden, and a moved one is named rather than lost.
    await expect(rows).toHaveText([/Fern ×2/, /Tile/]); await expect(view).toContainText('Hidden in Layers: 2 changed lights.')
    const layers = page.locator('.uar-menu').filter({ hasText: 'Layers' }); await layers.locator('summary').click()
    await layers.getByLabel(/Lights/).check(); await expect(rows).toHaveText([/Fern ×2/, /Point light/, /Tile/]); await expect(view).toContainText('1 changed'); await expect(view).not.toContainText('Hidden in Layers')
    await layers.getByLabel(/Foliage/).uncheck(); await layers.getByLabel(/Lights/).uncheck(); await expect(rows).toHaveText([/Tile/]); await page.keyboard.press('Escape'); expect(await page.evaluate(() => window.log)).toEqual(['level'])
    // An edit inside the material shows on a mesh whose level did not change, each revision with its own color.
    await press('Materials'); await rows.first().click(); await expect(view.locator('.uar-level-note [role=status]')).toHaveText('Tile · Wall · material edited: M_Paint'); await canvas.click({ position: { x: 5, y: 60 } })
    await chooseOption(page, 'Show changes', 'Changed'); await expect.poll(shown).toBe('blue'); await press('Before'); await expect.poll(shown).toBe('red'); await press('After'); await expect.poll(shown).toBe('blue')
    // Detail adds shapes and maps to the same view.
    await press('Detail'); await expect(canvas).toHaveAttribute('data-refined', '1'); await expect(canvas).toHaveAttribute('data-textures', '3'); await expect.poll(shown).toBe('blue'); await press('Before'); await expect.poll(shown).toBe('red')
    const log = await page.evaluate(() => window.log); expect(log.filter(line => line.startsWith('level'))).toEqual(['level']); expect(log.filter(line => /materials|shapes/.test(line)).sort()).toEqual(['materials false', 'materials true', 'shapes /Game/Tile 40000'])
    await press('Detail'); await expect(canvas).not.toHaveAttribute('data-refined'); await expect.poll(shown).toBe('red'); await press('Detail'); await expect(canvas).toHaveAttribute('data-refined', '1'); expect(await page.evaluate(() => window.log.length)).toBe(log.length)
    expect(errors).toEqual([])
  } finally { await page.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})
