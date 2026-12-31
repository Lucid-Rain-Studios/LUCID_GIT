const { test, expect } = require('@playwright/test')
const fs = require('node:fs'), path = require('node:path'), http = require('node:http'), { spawnSync } = require('node:child_process')
const { tmpDir, cleanup, previewAsset } = require('./helpers')
const root = path.resolve(__dirname, '..')
const helper = path.join(root, 'tools/BlueprintExtractor/bin/Release/net10.0/BlueprintExtractor.dll')
test.afterAll(cleanup)

// A saved mesh description: element tables with typed attribute columns.
const int = value => { const bytes = Buffer.alloc(4); bytes.writeInt32LE(value); return bytes }
const text = value => Buffer.concat([int(value.length + 1), Buffer.from(value + '\0')])
const column = (name, type, unit, data) => Buffer.concat([text(name), int(type), int(1), int(data.length / unit), int(1), int(1), int(unit), int(data.length / unit), data, Buffer.alloc(type === 1 ? 12 : type === 2 ? 8 : 4), int(0)])
const table = (name, count, columns, alive = Array(count).fill(1)) => {
  const bits = Buffer.alloc(Math.ceil(count / 32) * 4)
  alive.forEach((used, i) => { if (used) bits[i >> 3] |= 1 << (i & 7) })
  return Buffer.concat([text(name), int(1), int(count), bits, int(0), int(count), int(columns.length), ...columns])
}
const floats = values => Buffer.from(new Float32Array(values).buffer), ints = values => Buffer.from(new Int32Array(values).buffer)
function description(positions, triangles, alive) {
  return Buffer.concat([int(3), table('Vertices', positions.length / 3, [column('Position', 1, 12, floats(positions))]),
    table('VertexInstances', triangles.length, [column('VertexIndex', 4, 4, ints(triangles))]),
    table('Triangles', triangles.length / 3, [column('VertexInstanceIndex', 4, 4, ints(triangles.map((_, i) => i)))], alive)])
}
// Stored (uncompressed) payload container, so no engine library is needed.
function stored(raw) {
  const head = Buffer.alloc(64); head.writeUInt32BE(0xb7756362); head.writeBigUInt64BE(BigInt(raw.length), 16); head.writeBigUInt64BE(BigInt(raw.length + 64), 24)
  return Buffer.concat([Buffer.from('package header'), head, raw])
}
function read(requests) {
  const run = spawnSync('dotnet', [helper, '--worker'], { input: requests.map(request => JSON.stringify(request)).join('\n') + '\n', encoding: 'utf8', timeout: 20000, maxBuffer: 64 * 1024 * 1024 })
  return run.stdout.trim().split('\n').map(line => JSON.parse(line))
}
const unpack = (Type, value) => Array.from(new Type(Uint8Array.from(Buffer.from(value, 'base64')).buffer))

test('saved source geometry decodes without an engine, skips deleted triangles and simplifies only over budget', () => {
  const dir = tmpDir('lg-fast-mesh-'), quad = path.join(dir, 'Quad.uasset'), dense = path.join(dir, 'Dense.uasset'), junk = path.join(dir, 'Junk.uasset')
  fs.writeFileSync(quad, stored(description([0, 0, 0, 100, 0, 0, 100, 100, 5, 0, 100, 5], [0, 1, 2, 0, 2, 3, 1, 2, 3], [1, 1, 0])))
  const size = 60, positions = [], triangles = []
  for (let y = 0; y <= size; y++) for (let x = 0; x <= size; x++) positions.push(x, y, 0)
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) { const at = y * (size + 1) + x; triangles.push(at, at + 1, at + size + 1, at + 1, at + size + 2, at + size + 1) }
  fs.writeFileSync(dense, stored(description(positions, triangles)))
  const broken = description([0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 1, 9]); fs.writeFileSync(junk, stored(broken))
  const [first, second, third, fourth] = read([{ id: '1', geometry: 'mesh', file: quad }, { id: '2', geometry: 'mesh', file: dense, maxTriangles: 500 }, { id: '3', geometry: 'mesh', file: junk }, { id: '4', geometry: 'mesh', file: path.join(dir, 'Missing.uasset') }])
  const [mesh] = first.document.lods
  expect(mesh).toMatchObject({ vertexCount: 4, triangleCount: 2, simplified: false })
  expect(unpack(Float32Array, mesh.positions)).toEqual([0, 0, 0, 100, 0, 0, 100, 100, 5, 0, 100, 5])
  expect(unpack(Int32Array, mesh.indices)).toEqual([0, 1, 2, 0, 2, 3])
  const [rough] = second.document.lods
  expect(rough).toMatchObject({ simplified: true, sourceTriangles: 7200 }); expect(rough.triangleCount).toBeGreaterThan(50); expect(rough.triangleCount).toBeLessThanOrEqual(500)
  expect(third.document.lods).toEqual([]); expect(fourth.error).toBeTruthy()
})

test('mesh surfaces keep the texture coordinates of every triangle that survives', () => {
  const dir = tmpDir('lg-mesh-surface-'), file = path.join(dir, 'Quad.uasset'), corners = [0, 1, 2, 0, 2, 3, 1, 2, 3]
  const uv = corners.flatMap((vertex, i) => [vertex / 4, i / 8])
  const raw = Buffer.concat([int(3), table('Vertices', 4, [column('Position', 1, 12, floats([0, 0, 0, 100, 0, 0, 100, 100, 5, 0, 100, 5]))]),
    table('VertexInstances', 9, [column('VertexIndex', 4, 4, ints(corners)), column('TextureCoordinate', 2, 8, floats(uv))]),
    table('Triangles', 3, [column('VertexInstanceIndex', 4, 4, ints(corners.map((_, i) => i))), column('PolygonGroupIndex', 4, 4, ints([1, 0, 1]))], [1, 0, 1])])
  fs.writeFileSync(file, stored(raw))
  const [reply] = read([{ id: '1', geometry: 'mesh', file }])
  expect(reply.error).toBeUndefined()
  // Without a readable package there are no slots, so the shape alone is returned.
  expect(reply.document.lods[0]).toMatchObject({ triangleCount: 2 }); expect(reply.document.lods[0].uvs).toBeUndefined()
  const { surfaceTriangles } = bundled('src/lib/meshSurface.ts')
  const vertices = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1]], indices = [0, 1, 2, 0, 1, 4, 0, 2, 3]
  const surface = { uvs: Float32Array.from({ length: 18 }, (_, i) => i), slots: Int32Array.from([1, 0, 9]), materials: [{ name: 'a' }, { name: 'b' }], textures: {} }
  const built = surfaceTriangles(vertices, indices, surface)
  expect(built.groups).toEqual([{ start: 0, count: 3, slot: 0 }, { start: 3, count: 6, slot: 1 }])
  expect(Array.from(built.uvs)).toEqual([6, 7, 8, 9, 10, 11, 0, 1, 2, 3, 4, 5, 12, 13, 14, 15, 16, 17])
  // The right-angle edge stays hard; the flat pair shares one normal.
  expect(Array.from(built.normals.slice(0, 3))).toEqual([0, -1, 0]); expect(Array.from(built.normals.slice(9, 12))).toEqual([0, 0, 1])
})

test('project folders resolve with or without a trailing slash and never outside themselves', () => {
  const dir = tmpDir('lg-package-folders-'), content = path.join(dir, 'Content'); fs.mkdirSync(content); fs.writeFileSync(path.join(content, 'M.uasset'), 'junk'); fs.writeFileSync(path.join(dir, 'Out.uasset'), 'junk')
  const replies = read([content, content + path.sep, content + '/'].map((folder, i) => ({ id: String(i), geometry: 'materials', file: content, packages: ['/Game/M', '/Game/Gone', '/Game/../Out'], mounts: { '/Game/': folder }, size: 64 })))
  // A found file fails to parse; a missing one is reported as not in the project.
  for (const reply of replies) expect(reply.document.materials.map(item => item.reason)).toEqual(['Could not be read', 'Not in this project', 'Not in this project'])
})

test('meshes last saved by Unreal Engine 4 decode in both of its layouts', () => {
  const dir = tmpDir('lg-old-mesh-'), used = (count, gone = []) => { const bits = Buffer.alloc(Math.ceil(count / 32) * 4); for (let i = 0; i < count; i++) if (!gone.includes(i)) bits[i >> 3] |= 1 << (i & 7); return Buffer.concat([int(count), bits]) }
  const old = (name, type, unit, data) => Buffer.concat([text(name), int(type), int(data.length / unit), int(1), int(unit), int(data.length / unit), data, Buffer.alloc(type === 1 ? 12 : 8), int(0)])
  const set = (count, ...columns) => Buffer.concat([int(count), int(columns.length), ...columns]), names = Buffer.concat([text('ImportedMaterialSlotName'), int(6), int(1), int(1), int(1), text('Grid'), text('None'), int(0)])
  // A quad. Vertex 2 was deleted, so the numbers of the others keep their gap.
  const positions = [0, 0, 0, 100, 0, 0, 9, 9, 9, 100, 100, 5, 0, 100, 5], quad = [0, 1, 3, 4]
  const start = [used(5, [2]), used(4), ints(quad), used(0)], sets = [set(5, old('Position ', 1, 12, floats(positions))), set(4, old('TextureCoordinate', 2, 8, floats([0, 0, 1, 0, 1, 1, 0, 1]))), set(0), set(1), set(1, names)]
  const contour = Buffer.concat([...start, used(1), int(4), ints([0, 1, 2, 3]), int(0), used(1), ...sets])
  const separate = Buffer.concat([...start, used(1), int(0), int(0), used(1), ...sets, used(2), ints([0, 1, 2, 0, 0, 2, 3, 0]), int(2), int(0)])
  const zipped = raw => {
    const size = 200, parts = []; for (let i = 0; i < raw.length; i += size) parts.push(raw.subarray(i, i + size))
    const saved = parts.map(part => require('node:zlib').deflateSync(part)), long = value => { const bytes = Buffer.alloc(8); bytes.writeBigInt64LE(BigInt(value)); return bytes }
    return Buffer.concat([Buffer.from('c1832a9e', 'hex'), Buffer.from('package header and exports, padded to length'), long(0x9e2a83c1), long(size), long(saved.reduce((sum, part) => sum + part.length, 0)), long(raw.length), ...saved.flatMap((part, i) => [long(part.length), long(parts[i].length)]), ...saved, Buffer.from('c1832a9e', 'hex')])
  }
  const files = [contour, separate, contour.subarray(0, 90)].map((raw, i) => { const file = path.join(dir, i + '.uasset'); fs.writeFileSync(file, zipped(raw)); return file })
  const replies = read(files.map((file, i) => ({ id: String(i), geometry: 'mesh', file })))
  for (const reply of replies.slice(0, 2)) {
    expect(reply.document.lods[0]).toMatchObject({ vertexCount: 5, triangleCount: 2 })
    expect(unpack(Int32Array, reply.document.lods[0].indices)).toEqual([0, 1, 3, 0, 3, 4]); expect(unpack(Float32Array, reply.document.lods[0].positions)).toEqual(positions)
  }
  expect(replies[2].document.lods).toEqual([])
})

test('plugins mount under the name of their uplugin file, wherever their folder is', async () => {
  const { FastGeometryService } = require('../dist-electron/services/FastGeometryService'), service = new FastGeometryService('unused'), dir = tmpDir('lg-plugin-mounts-')
  const add = (folder, name, content = true) => { fs.mkdirSync(path.join(dir, folder, content ? 'Content' : 'Source'), { recursive: true }); fs.writeFileSync(path.join(dir, folder, name + '.uplugin'), '{}') }
  add('Engine/Plugins/Marketplace/Blockout60d8V15', 'BlockoutTools'); add('Engine/Plugins/Experimental/Water', 'Water'); add('Engine/Plugins/Runtime/CodeOnly', 'CodeOnly', false); add('Game/Plugins/Water', 'Water'); add('Game/Plugins/Group/Local', 'Local')
  try {
    const at = folder => path.join(dir, folder, 'Content')
    // A project copy of a plugin wins over the engine's.
    expect(await service.mounts(at('Game'), path.join(dir, 'Engine'))).toEqual({ '/BlockoutTools/': at('Engine/Plugins/Marketplace/Blockout60d8V15'), '/Water/': at('Game/Plugins/Water'), '/Local/': at('Game/Plugins/Group/Local'), '/Game/': at('Game'), '/Engine/': path.join(dir, 'Engine/Content') })
  } finally { service.stop() }
})

test('material reads stay inside the project and direct mesh reads never start Unreal', async () => {
  const { FastGeometryService } = require('../dist-electron/services/FastGeometryService'), { NativeMeshService, validateNativeGeometry } = require('../dist-electron/services/NativeMeshService')
  const service = new FastGeometryService('unused'), meshes = new NativeMeshService(), dir = tmpDir('lg-material-paths-'), file = path.join(dir, 'SM_Rock.uasset'); fs.writeFileSync(file, 'not a mesh')
  try {
    await expect(service.materials(dir, 'Content/../SM_Rock.uasset', ['/Game/M'])).rejects.toThrow('inside an Unreal project')
    await expect(service.materials(dir, 'SM_Rock.uasset', ['/Game/M'])).rejects.toThrow('inside an Unreal project')
    for (const packages of [[], ['/Game/../../M'], ['Game/M'], [4], Array(65).fill('/Game/M')]) await expect(service.materials(dir, 'Content/SM_Rock.uasset', packages)).rejects.toThrow('Invalid material list')
    const saved = document('/Script/Engine.StaticMesh', 'mesh', [object('SM_Rock', '/Game/SM_Rock', '/Script/Engine.StaticMesh', {})])
    const started = Date.now(), result = await meshes.extract(file, 'Content/SM_Rock.uasset', saved, undefined, true)
    expect(result).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('Choose Mesh to load it with Unreal Engine') }); expect(Date.now() - started).toBeLessThan(15000)
    expect(() => validateNativeGeometry(textured())).not.toThrow()
    const broken = textured(); broken.lods[0].slots = broken.lods[0].slots.slice(4); expect(() => validateNativeGeometry(broken)).toThrow('Invalid source LOD')
    expect(() => validateNativeGeometry({ ...textured(), materials: [{ name: 'Rock', package: 4 }] })).toThrow('material slots')
  } finally { service.stop(); meshes.stop?.() }
})

test('level overview refuses paths outside a Content folder and levels missing from disk', async () => {
  const { FastGeometryService } = require('../dist-electron/services/FastGeometryService')
  const service = new FastGeometryService('unused'), repo = tmpDir('lg-level-paths-')
  try {
    await expect(service.level(repo, 'Content/../../Secret.umap')).rejects.toThrow('Content folder')
    await expect(service.level(repo, 'Content/Hero.uasset')).rejects.toThrow('Content folder')
    await expect(service.level(repo, 'Content/Gone.umap')).rejects.toThrow('not in the working folder')
  } finally { service.stop() }
})

/** A flat square whose two triangles use two material slots. */
const textured = () => ({ status: 'ready', provider: 'unreal-source-mesh-v1', engineVersion: '5.8.0', diagnostics: [], totalLods: 1, materials: [{ name: 'Rock', package: '/Game/M_Rock' }, { name: 'Glow', package: '/Game/M_Glow' }],
  lods: [{ index: 0, vertexCount: 4, triangleCount: 2, vertices: [[-50, -50, 0], [50, -50, 0], [50, 50, 0], [-50, 50, 0]], indices: [0, 2, 1, 0, 3, 2], uvs: floats([0, 0, 1, 1, 1, 0, 0, 0, 0, 1, 1, 1]).toString('base64'), slots: ints([0, 1]).toString('base64') }] })
function bundled(file) {
  const module = { exports: {} }
  new Function('module', 'exports', require('esbuild').buildSync({ entryPoints: [path.join(root, file)], bundle: true, write: false, format: 'cjs', platform: 'node' }).outputFiles[0].text)(module, module.exports)
  return module.exports
}

async function review(page, dir, result, bridge = '') {
  await require('esbuild').build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {UnrealAssetReview} from './src/components/diff/UnrealAssetReview';import './src/index.css';createRoot(document.getElementById('root')).render(<UnrealAssetReview repoPath="test" request={{filePath:${JSON.stringify(result.right.path)},leftRef:'HEAD',rightRef:'WORKING'}}/>);`, resolveDir: root, loader: 'tsx' }, alias: { '@': path.join(root, 'src') }, outfile: path.join(dir, 'app.js'), bundle: true, format: 'esm' })
  const server = http.createServer((req, res) => {
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); return res.end(`<html data-theme="dark"><link rel="stylesheet" href="/app.css"><style>html,body,#root{margin:0;width:100%;height:100%;display:flex}</style><div id="root"></div><script>window.levels=[];window.requests=[];window.lucidGit={blueprintCompare:async(repo,request)=>{window.requests.push(request);const result=${JSON.stringify(result)};if(!request.nativeGeometry)delete result.right.geometry;return result},blueprintCancel:async()=>{},${bridge}}</script><script type="module" src="/app.js"></script></html>`) }
    res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(previewAsset(dir, req.url))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  await page.setViewportSize({ width: 1100, height: 800 }); await page.goto(`http://127.0.0.1:${server.address().port}`)
  return async () => { await page.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
}
const object = (name, outer, classPath, properties) => ({ id: '', name, path: `${outer}.${name}`, outer, classPath, properties, decoded: true, opaqueProperties: [], opaqueBytes: 0, opaqueHash: '', diagnostics: [] })
const document = (assetClass, family, objects, extra = {}) => ({ schemaVersion: 1, readerVersion: 18, packagePath: 'x', engineVersion: '5.8.0', assetClass, status: 'complete', diagnostics: [], graphs: [], assetReview: { family, cooked: false, objects, references: [] }, ...extra })

test('3D level overview draws saved shapes, marks changed actors, selects on click and loads only on request', async ({ page }, testInfo) => {
  const level = '/Game/Arena.Arena.PersistentLevel', actors = x => [object('Wall', level, '/Script/Engine.StaticMeshActor', { ActorLabel: 'North wall', Tag: x }), object('Floor', level, '/Script/Engine.StaticMeshActor', { ActorLabel: 'Floor' })]
  const side = (ref, x) => ({ status: 'ready', ref, path: 'Content/Arena.umap', contentHash: ref, documentKey: ref, document: document('/Script/Engine.World', 'map', actors(x)) })
  const box = [-50, -50, -50, 50, -50, -50, 50, 50, -50, -50, 50, -50, -50, -50, 50, 50, -50, 50, 50, 50, 50, -50, 50, 50], faces = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7]
  const at = (x, y, z, scale) => [scale[0], 0, 0, 0, 0, scale[1], 0, 0, 0, 0, scale[2], 0, x, y, z, 1]
  const overview = { schemaVersion: 1, actors: [{ id: 'Wall', label: 'North wall' }, { id: 'Floor', label: 'Floor' }], skipped: { Landscape: 1 },
    meshes: [{ name: '/Engine/Cube', exact: true, simplified: false, vertexCount: 8, triangleCount: 12, positions: floats(box).toString('base64'), indices: ints(faces).toString('base64'), matrices: floats([...at(0, 0, 0, [3, 3, 3]), ...at(300, 300, -200, [10, 10, .2])]).toString('base64'), actors: ints([0, 1]).toString('base64') }],
    stats: { placements: 2, placeholders: 0, omitted: 0, triangles: 24, packages: 3, totalPackages: 5, failed: 0, actorMs: 1, totalMs: 1 } }
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  const close = await review(page, tmpDir('lg-level-browser-'), { left: side('HEAD', 1), right: side('WORKING', 2) }, `levelOverview:async(...args)=>{window.levels.push(args);return ${JSON.stringify(overview)}}`)
  try {
    await expect(page.getByRole('button', { name: 'Preview', exact: true })).toHaveAttribute('aria-pressed', 'true')
    expect(await page.evaluate(() => window.levels.length)).toBe(0)
    await page.getByRole('button', { name: '3D overview', exact: true }).click()
    const canvas = page.locator('.uar-level canvas'); await expect(canvas).toBeVisible()
    expect(await page.evaluate(() => window.levels)).toEqual([['test', 'Content/Arena.umap']])
    await expect(page.locator('.uar-level')).toContainText('1 changed actor in view')
    await expect(page.locator('.uar-level')).toContainText('from the files on disk now, not from an older revision')
    await expect(page.locator('.uar-level')).toContainText('Not shown: landscape.')
    // Orbiting keeps the selection; a click on a shape names its actor.
    const area = await canvas.boundingBox(), x = area.x + area.width / 2, y = area.y + area.height / 2
    await expect(page.locator('.uar-level [role=status]')).toHaveCount(0)
    await canvas.click({ position: { x: x - area.x, y: y - area.y } })
    await expect(page.locator('.uar-level [role=status]')).toHaveText(/North wall|Floor/)
    await expect(page.getByRole('button', { name: 'Go to selected', exact: true })).toBeEnabled(); await page.getByRole('button', { name: 'Go to selected', exact: true }).click()
    await page.screenshot({ path: testInfo.outputPath('level.png') })
    // Unreal navigation: every control must change the picture, and releasing the keys must stop it.
    const picture = async () => (await canvas.screenshot()).toString('base64'), middle = [x, y]
    const changes = async action => { const before = await picture(); await action(); await expect.poll(async () => await picture() !== before).toBe(true) }
    await page.keyboard.press('Home'); await canvas.focus()
    for (const key of ['w', 's', 'a', 'd', 'q', 'e', 'ArrowUp']) await changes(() => page.keyboard.press(key, { delay: 120 }))
    await page.waitForTimeout(150); const still = await picture(); await page.waitForTimeout(250); expect(await picture()).toBe(still)
    const drag = async (button, end) => { await page.mouse.move(...middle); await page.mouse.down({ button }); await page.mouse.move(middle[0] + 60, middle[1] + 20, { steps: 4 }); await end?.(); await page.mouse.up({ button }) }
    for (const button of ['right', 'left', 'middle']) await changes(() => drag(button))
    await changes(() => page.mouse.wheel(0, 100))
    await drag('right', () => page.mouse.wheel(0, -100)); await expect(page.locator('.uar-level')).toContainText('Speed 2×')
    // Leaving the view while a key is down must not keep flying.
    await canvas.focus(); await page.keyboard.down('w'); await page.waitForTimeout(80); await page.getByRole('button', { name: 'Fit level', exact: true }).focus(); await page.waitForTimeout(60)
    const left = await picture(); await page.waitForTimeout(200); expect(await picture()).toBe(left); await page.keyboard.up('w')
    await changes(async () => { await canvas.focus(); await page.keyboard.press('f') })
    await page.getByRole('button', { name: 'Read 2 more actor files', exact: true }).click(); await expect.poll(() => page.evaluate(() => window.levels.length)).toBe(2)
    await page.getByRole('button', { name: 'Saved positions', exact: true }).click(); await expect(canvas).toHaveCount(0)
    expect(errors).toEqual([])
  } finally { await close() }
})

test('meshes open on Preview without Unreal and Material shows base color per slot', async ({ page }, testInfo) => {
  const mesh = document('/Script/Engine.StaticMesh', 'mesh', [object('SM_Rock', '/Game/SM_Rock', '/Script/Engine.StaticMesh', {})])
  const red = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
  const reply = { schemaVersion: 1, materials: [{ package: '/Game/M_Rock', texture: '/Game/T_Rock' }, { package: '/Game/M_Glow', reason: 'No base color texture found' }], textures: { '/Game/T_Rock': { mime: 'image/png', data: red } } }
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  const close = await review(page, tmpDir('lg-mesh-material-'), { left: { status: 'absent', ref: 'HEAD', path: 'Content/SM_Rock.uasset' }, right: { status: 'ready', ref: 'WORKING', path: 'Content/SM_Rock.uasset', contentHash: 'a', documentKey: 'a', document: mesh, geometry: textured() } }, `meshMaterials:async(...args)=>{window.levels.push(args);return ${JSON.stringify(reply)}}`)
  try {
    await expect(page.getByRole('button', { name: 'Preview', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('.uar-mesh-field polygon')).toHaveCount(2)
    expect(await page.evaluate(() => window.requests.at(-1))).toMatchObject({ nativeGeometry: true, nativeGeometrySide: 'right', nativeGeometryFast: true })
    const material = page.getByRole('button', { name: 'Material', exact: true }), canvas = page.locator('.uar-mesh-field canvas')
    expect(await page.evaluate(() => window.levels.length)).toBe(0); await material.click(); await expect(canvas).toHaveAttribute('data-textures', '1'); await expect(material).toHaveAttribute('aria-pressed', 'true')
    expect(await page.evaluate(() => window.levels)).toEqual([['test', 'Content/SM_Rock.uasset', ['/Game/M_Rock', '/Game/M_Glow']]])
    await expect(page.locator('.uar-mesh')).toContainText('Base color only'); await expect(page.locator('.uar-mesh')).toContainText('Shown grey: Glow (no base color texture found)')
    const kinds = await canvas.evaluate(element => { const copy = window.document.createElement('canvas'); copy.width = element.width; copy.height = element.height; const context = copy.getContext('2d'); context.drawImage(element, 0, 0); const data = context.getImageData(0, 0, copy.width, copy.height).data; let red = 0, grey = 0; for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 200) { if (data[i] > 100 && data[i + 1] < 40) red++; else if (Math.abs(data[i] - data[i + 1]) < 30 && data[i] > 60) grey++ } return { red, grey } })
    expect(kinds.red).toBeGreaterThan(1000); expect(kinds.grey).toBeGreaterThan(1000)
    await page.screenshot({ path: testInfo.outputPath('material.png') })
    // Wireframe hides it, Material returns, and a second click goes back to the plain shape without another read.
    await page.getByRole('button', { name: 'Wireframe', exact: true }).click(); await expect(canvas).toHaveCount(0); await material.click(); await expect(canvas).toHaveCount(1)
    await material.click(); await expect(canvas).toHaveCount(0); await expect(page.locator('.uar-mesh-field polygon')).toHaveCount(2)
    expect(await page.evaluate(() => window.levels.length)).toBe(1); expect(errors).toEqual([])
  } finally { await close() }
})

test('material preview shows the picture saved in each revision at once', async ({ page }) => {
  const picture = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  const side = (ref, extra) => ({ status: 'ready', ref, path: 'Content/M_Rock.uasset', contentHash: ref, documentKey: ref, document: document('/Script/Engine.Material', 'generic', [object('M_Rock', '/Game/M_Rock', '/Script/Engine.Material', { TwoSided: ref === 'HEAD' })], extra) })
  const close = await review(page, tmpDir('lg-material-browser-'), { left: side('HEAD', {}), right: side('WORKING', { thumbnail: { mime: 'image/png', data: picture } }) })
  try {
    await page.getByRole('button', { name: 'Preview', exact: true }).click()
    const image = page.getByRole('img', { name: 'Saved editor picture of this material' }); await expect(image).toBeVisible()
    expect(await image.evaluate(element => element.naturalWidth)).toBe(1)
    await page.getByRole('button', { name: 'Base', exact: true }).click(); await expect(image).toHaveCount(0)
  } finally { await close() }
})
