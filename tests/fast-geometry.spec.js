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

test('level overview refuses paths outside a Content folder and levels missing from both revisions', async () => {
  const { FastGeometryService } = require('../dist-electron/services/FastGeometryService')
  const service = new FastGeometryService('unused'), repo = tmpDir('lg-level-paths-')
  try {
    await expect(service.level(repo, 'Content/../../Secret.umap', { after: 'x' })).rejects.toThrow('Content folder')
    await expect(service.level(repo, 'Content/Hero.uasset', { after: 'x' })).rejects.toThrow('Content folder')
    await expect(service.level(repo, 'Content/Gone.umap', {})).rejects.toThrow('could not be read in either revision')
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

test('3D level overview draws saved shapes, marks changed actors and selects on click', async ({ page }, testInfo) => {
  const level = '/Game/Arena.Arena.PersistentLevel', actors = x => [object('Wall', level, '/Script/Engine.StaticMeshActor', { ActorLabel: 'North wall', Tag: x }), object('Floor', level, '/Script/Engine.StaticMeshActor', { ActorLabel: 'Floor' })]
  const side = (ref, x) => ({ status: 'ready', ref, path: 'Content/Arena.umap', contentHash: ref, documentKey: ref, document: document('/Script/Engine.World', 'map', actors(x)) })
  const box = [-50, -50, -50, 50, -50, -50, 50, 50, -50, -50, 50, -50, -50, -50, 50, 50, -50, 50, 50, 50, 50, -50, 50, 50], faces = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7]
  const at = (x, y, z, scale) => [scale[0], 0, 0, 0, 0, scale[1], 0, 0, 0, 0, scale[2], 0, x, y, z, 1]
  const overview = { schemaVersion: 1, actors: [{ id: 'Wall', label: 'North wall' }, { id: 'Floor', label: 'Floor' }, { id: 'Pillar_UAID_1', label: 'Column A' }], skipped: { Landscape: 1 },
    meshes: [{ name: '/Engine/Cube', exact: true, simplified: false, vertexCount: 8, triangleCount: 12, positions: floats(box).toString('base64'), indices: ints(faces).toString('base64'), matrices: floats([...at(0, 0, 0, [3, 3, 3]), ...at(300, 300, -200, [10, 10, .2])]).toString('base64'), actors: ints([0, 1]).toString('base64') },
      { name: '/Game/Kit/Pillar', exact: true, simplified: false, vertexCount: 8, triangleCount: 12, positions: floats(box).toString('base64'), indices: ints(faces).toString('base64'), matrices: floats([...at(900, 0, 0, [1, 1, 4]), ...at(900, 600, 0, [1, 1, 4])]).toString('base64'), actors: ints([2, 2]).toString('base64') }],
    stats: { placements: 4, placeholders: 0, omitted: 0, triangles: 24, packages: 3, totalPackages: 5, failed: 0, actorMs: 1, totalMs: 1 } }
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  // Read the camera from what is sent to the graphics card, undoing the mirrored Y of the level.
  await page.addInitScript(() => {
    const gl = WebGL2RenderingContext.prototype, names = new WeakMap(), locate = gl.getUniformLocation, send = gl.uniformMatrix4fv
    gl.getUniformLocation = function (program, name) { const at = locate.call(this, program, name); if (at) names.set(at, name); return at }
    gl.uniformMatrix4fv = function (at, ...rest) { if (at && names.get(at) === 'modelViewMatrix') window.viewMatrix = Array.from(rest[1], (value, i) => i >= 4 && i < 8 ? -value : value); return send.call(this, at, ...rest) }
  })
  const close = await review(page, tmpDir('lg-level-browser-'), { left: side('HEAD', 1), right: side('WORKING', 2) }, `levelOverview:async(...args)=>{window.levels.push(args);return ${JSON.stringify(overview)}}`)
  try {
    await expect(page.getByRole('button', { name: 'Preview', exact: true })).toHaveAttribute('aria-pressed', 'true')
    const canvas = page.locator('.uar-level canvas'); await expect(canvas).toBeVisible()
    // Maps open in 3D, and one read covers both revisions.
    await expect(page.getByRole('combobox', { name: 'Preview mode' })).toContainText('3D overview')
    expect(await page.evaluate(() => window.levels)).toEqual([['test', { filePath: 'Content/Arena.umap', leftRef: 'HEAD', rightRef: 'WORKING', externalActors: false, requestId: expect.any(String) }]])
    await expect(page.locator('.uar-level')).toContainText('Nothing looks different here. 1 actor changed in ways this view cannot draw')
    await expect(page.locator('.uar-level')).toContainText('4 meshes placed as this revision saved them')
    await expect(page.locator('.uar-level')).toContainText('Not shown: landscape.')
    // Orbiting keeps the selection; a click on a shape names its actor.
    const area = await canvas.boundingBox(), x = area.x + area.width / 2, y = area.y + area.height / 2
    await expect(page.locator('.uar-level [role=status]')).toHaveCount(0)
    await canvas.click({ position: { x: x - area.x, y: y - area.y } })
    await expect(page.locator('.uar-level [role=status]')).toHaveText(/North wall|Floor/)
    await expect(page.getByRole('button', { name: 'Go to selected', exact: true })).toBeEnabled(); await page.getByRole('button', { name: 'Go to selected', exact: true }).click()
    // The list and the view select each other, also for actors the map file itself does not hold.
    const list = page.getByRole('complementary', { name: 'Meshes in this level' }), row = name => list.getByRole('button', { name }), chosen = page.locator('.uar-level [role=status]')
    await expect(list.getByRole('button')).toHaveText([/Cube.*Floor/, /Cube.*North wall/, /Pillar ×2.*Column A/])
    await expect(list.locator('[aria-pressed=true]')).toHaveCount(1)
    const look = async () => (await canvas.screenshot()).toString('base64'), unpicked = await look()
    await row(/Pillar/).click(); await expect(row(/Pillar/)).toHaveAttribute('aria-pressed', 'true'); await expect(chosen).toHaveText('Pillar · Column A'); await expect.poll(async () => await look() !== unpicked).toBe(true)
    // Naming a mesh must not resize the view, and open details never describe another actor.
    expect((await canvas.boundingBox()).width).toBe(area.width)
    const details = page.getByRole('button', { name: 'Object details', exact: true }); await row(/Floor/).click(); await details.click(); await expect(page.locator('.uar-inspector')).toContainText('PersistentLevel.Floor')
    await row(/Pillar/).click(); await expect(page.locator('.uar-inspector')).toHaveCount(0)
    const filter = page.getByLabel('Filter meshes'); await filter.fill('north'); await expect(list.getByRole('button')).toHaveCount(1); await expect(list).toContainText('1 of 3')
    await row(/Pillar/).waitFor({ state: 'detached' }); await filter.fill('column'); await page.getByRole('button', { name: 'Fit level', exact: true }).click()
    await canvas.click(); await expect(chosen).toHaveText(/^Cube/); await expect(filter).toHaveValue('')
    await canvas.click({ position: { x: 5, y: 5 } }); await expect(chosen).toHaveCount(0); await expect(list.locator('[aria-pressed=true]')).toHaveCount(0)
    const away = await look(); await row(/Pillar/).dblclick(); await expect(canvas).toBeFocused(); await expect.poll(async () => await look() !== away).toBe(true)
    await page.getByRole('button', { name: 'Mesh list', exact: true }).click(); await expect(list).toHaveCount(0); await page.getByRole('button', { name: 'Mesh list', exact: true }).click()
    await row(/North wall/).click(); await expect(row(/North wall/)).toHaveAttribute('aria-pressed', 'true'); await expect(list.locator('[aria-pressed=true]')).toHaveCount(1); await page.waitForTimeout(400); await page.screenshot({ path: testInfo.outputPath('level.png') })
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
    // Directions: hold the right button to turn, and WASD follows the view.
    const camera = () => page.evaluate(() => { const m = window.viewMatrix, row = i => [m[i], m[i + 4], m[i + 8]], place = axis => -(row(0)[axis] * m[12] + row(1)[axis] * m[13] + row(2)[axis] * m[14]); return { right: row(0), ahead: row(2).map(value => -value), at: [place(0), place(1), place(2)] } })
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], settle = () => page.waitForTimeout(80), heading = view => Math.atan2(view.ahead[1], view.ahead[0])
    await page.keyboard.press('Home'); await settle(); await page.mouse.move(...middle)
    const start = await camera(); await page.mouse.down({ button: 'right' }); await page.mouse.move(middle[0] + 100, middle[1] - 40, { steps: 4 }); await settle()
    const turned = await camera()
    for (let axis = 0; axis < 3; axis++) expect(turned.at[axis]).toBeCloseTo(start.at[axis], 0)
    expect(heading(turned) - heading(start)).toBeCloseTo(-.4, 1); expect(turned.ahead[2]).toBeGreaterThan(start.ahead[2])
    for (const [key, side, sign] of [['w', 'ahead', 1], ['s', 'ahead', -1], ['d', 'right', 1], ['a', 'right', -1]]) {
      const before = await camera(); await page.keyboard.press(key, { delay: 150 }); await settle()
      const after = await camera(), moved = after.at.map((value, axis) => value - before.at[axis]), length = Math.hypot(...moved)
      expect(length).toBeGreaterThan(10); expect(dot(moved, before[side]) * sign / length).toBeGreaterThan(.99); expect(dot(after.ahead, before.ahead)).toBeCloseTo(1, 3)
    }
    // The pointer is locked, so turning goes on where the cursor could not.
    await expect.poll(() => page.evaluate(() => document.pointerLockElement?.tagName)).toBe('CANVAS')
    const edge = await camera(); await canvas.evaluate(node => node.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, buttons: 2, movementX: 100 }))); await settle()
    expect(heading(await camera()) - heading(edge)).toBeCloseTo(-.4, 1)
    await page.mouse.up({ button: 'right' }); await expect.poll(() => page.evaluate(() => document.pointerLockElement)).toBe(null)
    const free = await camera(); await page.mouse.move(middle[0] - 50, middle[1], { steps: 3 }); await settle(); expect(await camera()).toEqual(free)
    // A level drag orbits around the vertical, without changing height.
    await page.keyboard.press('Home'); await settle(); const high = await camera()
    await page.mouse.move(...middle); await page.mouse.down(); await page.mouse.move(middle[0] + 100, middle[1], { steps: 4 }); await page.mouse.up(); await settle()
    const round = await camera(); expect(round.at[2]).toBeCloseTo(high.at[2], 0); expect(Math.abs(heading(round) - heading(high))).toBeGreaterThan(.3)
    // Leaving the view while a key is down must not keep flying.
    await canvas.focus(); await page.keyboard.down('w'); await page.waitForTimeout(80); await page.getByRole('button', { name: 'Fit level', exact: true }).focus(); await page.waitForTimeout(60)
    const left = await picture(); await page.waitForTimeout(200); expect(await picture()).toBe(left); await page.keyboard.up('w')
    await changes(async () => { await canvas.focus(); await page.keyboard.press('f') })
    await page.getByRole('button', { name: 'Read 2 more actor files', exact: true }).click(); await expect.poll(() => page.evaluate(() => window.levels.length)).toBe(2)
    await require('./helpers').chooseOption(page, 'Preview mode', 'Saved positions'); await expect(canvas).toHaveCount(0)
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
    const show = name => require('./helpers').chooseOption(page, 'Preview mode', name), canvas = page.locator('.uar-mesh-field canvas')
    expect(await page.evaluate(() => window.levels.length)).toBe(0); await show('Material'); await expect(canvas).toHaveAttribute('data-textures', '1'); await expect(page.getByRole('combobox', { name: 'Preview mode' })).toHaveText('MaterialBase color')
    expect(await page.evaluate(() => window.levels)).toEqual([['test', 'Content/SM_Rock.uasset', ['/Game/M_Rock', '/Game/M_Glow']]])
    await expect(page.locator('.uar-mesh')).toContainText('Base color only'); await expect(page.locator('.uar-mesh')).toContainText('Shown grey: Glow (no base color texture found)')
    const kinds = await canvas.evaluate(element => { const copy = window.document.createElement('canvas'); copy.width = element.width; copy.height = element.height; const context = copy.getContext('2d'); context.drawImage(element, 0, 0); const data = context.getImageData(0, 0, copy.width, copy.height).data; let red = 0, grey = 0; for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 200) { if (data[i] > 100 && data[i + 1] < 40) red++; else if (Math.abs(data[i] - data[i + 1]) < 30 && data[i] > 60) grey++ } return { red, grey } })
    expect(kinds.red).toBeGreaterThan(1000); expect(kinds.grey).toBeGreaterThan(1000)
    // The picture fills the pane and is drawn at its real size, not stretched from a small one.
    const field = await page.locator('.uar-mesh-field').boundingBox(); expect(field.height).toBeGreaterThan(500); expect((await page.locator('.uar-options').boundingBox()).height).toBeLessThan(48)
    expect(await canvas.evaluate(element => element.height)).toBeGreaterThan(field.height * .98)
    await expect(page.getByRole('navigation', { name: 'Unreal asset view' }).getByRole('button')).toHaveText([/^Preview/, /^Changes/, /^Contents/, /^Blame/])
    await page.screenshot({ path: testInfo.outputPath('material.png') })
    // Wireframe hides it, Material returns, and Mesh goes back to the plain shape without another read.
    await require('./helpers').chooseOption(page, 'Preview mode', 'Wireframe'); await expect(canvas).toHaveCount(0); await show('Material'); await expect(canvas).toHaveCount(1)
    await show('Mesh'); await expect(canvas).toHaveCount(0); await expect(page.locator('.uar-mesh-field polygon')).toHaveCount(2)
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

test('map change filter shows added, changed and removed actors in 3D and on the flat map', async ({ page }) => {
  const level = '/Game/Arena.Arena.PersistentLevel', move = (X, Y, Z) => ({ RelativeLocation: { X, Y, Z } })
  const actor = (name, place, tag, mesh = '/Game/Kit/Crate.Crate') => [object(name, level, '/Script/Engine.StaticMeshActor', { ActorLabel: name, Tag: tag, RootComponent: `${level}.${name}.Mesh` }), object('Mesh', `${level}.${name}`, '/Script/Engine.StaticMeshComponent', { ...place, StaticMesh: mesh })]
  const world = (...parts) => [object('PersistentLevel', '/Game/Arena.Arena', '/Script/Engine.Level', { Actors: parts.map(([item]) => item.path) }), ...parts.flat()]
  const side = (ref, objects) => ({ status: 'ready', ref, path: 'Content/Arena.umap', contentHash: ref, documentKey: ref, document: document('/Script/Engine.World', 'map', objects) })
  const kept = actor('Kept', move(0, 0, 0), 1)
  const left = side('HEAD', world(kept, actor('Edited', move(400, 0, 0), 1), actor('Gone', move(0, 600, 0), 1)))
  const right = side('WORKING', world(kept, actor('Edited', move(400, 0, 0), 2), actor('Fresh', move(800, 600, 0), 1, '/Game/Kit/New.New')))
  const at = (x, y) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, 0, 1]
  // Kept is in both revisions, Edited moved, Gone is only in the base and Fresh only in the newer one.
  const triangle = { simplified: false, vertexCount: 3, triangleCount: 1, positions: floats([-50, -50, 0, 50, -50, 0, 0, 50, 0]).toString('base64'), indices: ints([0, 1, 2]).toString('base64') }
  const overview = { schemaVersion: 1, actors: ['Kept', 'Edited', 'Gone', 'Fresh'].map(id => ({ id, label: id })), skipped: {}, stats: { placements: 2, placeholders: 0, omitted: 0, triangles: 2, packages: 1, totalPackages: 1, failed: 0, actorMs: 1, totalMs: 1 },
    meshes: [{ name: '/Game/Kit/Crate', exact: true, ...triangle, matrices: floats([...at(0, 0), ...at(900, 0), ...at(400, 0), ...at(0, 600)]).toString('base64'), actors: ints([0, 1, 1, 2]).toString('base64'), sides: Buffer.from([3, 2, 1, 1]).toString('base64') },
      { name: '/Game/Kit/New', exact: false, ...triangle, matrices: floats(at(800, 600)).toString('base64'), actors: ints([3]).toString('base64'), sides: Buffer.from([2]).toString('base64') }] }
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  const close = await review(page, tmpDir('lg-level-filter-'), { left, right }, `levelOverview:async()=>{window.levels.push(1);return ${JSON.stringify(overview)}},log:async()=>[]`)
  const { chooseOption } = require('./helpers')
  try {
    // Flat map: removed actors come from the base, also while the newer revision is shown.
    await chooseOption(page, 'Preview mode', 'Saved positions')
    const dots = page.locator('.uar-map-dot'); await expect(dots).toHaveCount(3)
    for (const [name, label] of [['Removed', /^Gone/], ['Added', /^Fresh/]]) { await chooseOption(page, 'Show changes', name); await expect(dots).toHaveCount(1); await expect(dots).toHaveAttribute('aria-label', label) }
    await chooseOption(page, 'Show changes', 'Removed'); await dots.click(); await expect(page.locator('.uar-inspector')).toContainText('PersistentLevel.Gone'); await page.getByRole('button', { name: 'Object details', exact: true }).click()
    // The filter carries over to the 3D view, and its list always matches what is drawn.
    await chooseOption(page, 'Preview mode', '3D overview')
    const list = page.getByRole('complementary', { name: 'Meshes in this level' }), rows = list.getByRole('button'), canvas = page.locator('.uar-level canvas')
    // Inside the border, whose rounded corners are not drawn the same way every time.
    const look = async () => { const box = await canvas.boundingBox(); return (await page.screenshot({ clip: { x: box.x + 10, y: box.y + 10, width: box.width - 20, height: box.height - 20 } })).toString('base64') }
    await expect(rows).toHaveText([/Crate.*Gone/]); const removed = await look()
    await chooseOption(page, 'Show changes', 'Added'); await expect(rows).toHaveText([/New.*Fresh.*shown as a cube/]); await expect.poll(async () => await look() !== removed).toBe(true)
    await chooseOption(page, 'Show changes', 'Changed'); await expect(rows).toHaveText([/Crate.*Edited/])
    await chooseOption(page, 'Show changes', 'All changes'); await expect(rows).toHaveText([/Crate.*Edited/, /Crate.*Gone/, /New.*Fresh/]); await expect(list).toContainText('3 of 4')
    // A click on what the filter left names the right actor, not the one that had its place in the buffer.
    await chooseOption(page, 'Show changes', 'Removed'); await page.getByRole('button', { name: 'Fit level', exact: true }).click(); await page.waitForTimeout(100); await canvas.click()
    await expect(page.locator('.uar-level [role=status]')).toHaveText('Crate · Gone · removed')
    await chooseOption(page, 'Show changes', 'Show everything'); await expect(rows).toHaveCount(4)
    await page.addStyleTag({ content: '.uar-level canvas{outline:none!important}' })
    // Before and After: each revision shows its own actors, at once, from the same camera and the same read.
    const before = page.getByRole('button', { name: 'Before', exact: true }), after = page.getByRole('button', { name: 'After', exact: true })
    await page.getByRole('button', { name: 'Fit level', exact: true }).click(); await page.mouse.wheel(0, -100); await page.waitForTimeout(100)
    await expect(after).toHaveAttribute('aria-pressed', 'true'); await expect(page.locator('.uar-level')).toContainText('1 added, 1 changed, 1 removed.')
    await canvas.click({ position: { x: 5, y: 60 } }); await expect(page.locator('.uar-level [role=status]')).toHaveCount(0)
    const reads = await page.evaluate(() => window.levels.length), newer = await look()
    await before.click(); await expect(rows).toHaveText([/Crate.*Edited/, /Crate.*Gone/, /Crate.*Kept/]); await expect.poll(async () => await look() !== newer).toBe(true)
    await canvas.focus(); await page.keyboard.press('b'); await expect(after).toHaveAttribute('aria-pressed', 'true'); await page.keyboard.press('b'); await expect(before).toHaveAttribute('aria-pressed', 'true'); await page.waitForTimeout(100); const older = await look()
    await page.keyboard.press('b'); await expect(after).toHaveAttribute('aria-pressed', 'true'); await expect(rows).toHaveText([/Crate.*Edited/, /Crate.*Gone/, /Crate.*Kept/, /New.*Fresh/]); await expect.poll(async () => await look() !== older).toBe(true)
    await page.keyboard.press('b'); await expect(before).toHaveAttribute('aria-pressed', 'true'); await expect.poll(look).toBe(older)
    // Another tab and back keeps the view and reads nothing again.
    await page.getByRole('button', { name: /^Changes/ }).click(); await expect(canvas).toBeHidden(); await page.getByRole('button', { name: 'Preview', exact: true }).click()
    // Preview highlights the change that was open there; clear it to compare the views.
    await expect(page.locator('.uar-level [role=status]')).toHaveText('Gone'); await canvas.click({ position: { x: 5, y: 60 } }); await expect(page.locator('.uar-level [role=status]')).toHaveCount(0)
    await page.keyboard.press('b'); await page.keyboard.press('b'); await expect.poll(look).toBe(older)
    await page.getByRole('button', { name: 'Blame', exact: true }).click(); await expect(canvas).toHaveCount(0); await page.getByRole('button', { name: 'Preview', exact: true }).click(); await expect(canvas).toBeVisible()
    expect(await page.evaluate(() => window.levels.length)).toBe(reads)
    expect((await canvas.boundingBox()).height).toBeGreaterThan(550); expect(errors).toEqual([])
  } finally { await close() }
})

test('Before is plain and After colors only what really differs, also when a name was reused', async ({ page }) => {
  const level = '/Game/Arena.Arena.PersistentLevel'
  const actor = (name, guid, tag = 1) => ({ ...object(name, level, '/Script/Engine.StaticMeshActor', { ActorLabel: name, Tag: tag }), id: guid })
  const side = (ref, objects) => ({ status: 'ready', ref, path: 'Content/Arena.umap', contentHash: ref, documentKey: ref, document: document('/Script/Engine.World', 'map', objects) })
  // Repainted changed without a visible trace. Reused was deleted, and an unrelated actor took its name.
  const left = side('HEAD', [actor('Repainted', 'A', 1), actor('Moved', 'B', 1), actor('Reused', 'C')]), right = side('WORKING', [actor('Repainted', 'A', 2), actor('Moved', 'B', 2), actor('Reused', 'D')])
  const at = (x, y) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, 0, 1], names = ['Repainted', 'Moved', 'Reused']
  const overview = { schemaVersion: 1, actors: names.map(id => ({ id, label: id })), skipped: {}, stats: { placements: 5, placeholders: 0, omitted: 0, triangles: 5, packages: 2, totalPackages: 2, failed: 0, actorMs: 1, totalMs: 1 },
    meshes: [{ name: '/Game/Kit/Crate', exact: true, simplified: false, vertexCount: 3, triangleCount: 1, positions: floats([-90, -90, 0, 90, -90, 0, 0, 90, 0]).toString('base64'), indices: ints([0, 1, 2]).toString('base64'),
      matrices: floats([...at(0, 0), ...at(305, 0), ...at(300, 0), ...at(0, 300), ...at(300, 300)]).toString('base64'), actors: ints([0, 1, 1, 2, 2]).toString('base64'), sides: Buffer.from([3, 2, 1, 2, 1]).toString('base64') }] }
  const close = await review(page, tmpDir('lg-level-colors-'), { left, right }, `levelOverview:async()=>(${JSON.stringify(overview)})`), { chooseOption } = require('./helpers')
  try {
    const canvas = page.locator('.uar-level canvas'); await expect(canvas).toBeVisible()
    await page.addStyleTag({ content: '.uar-level-help,.uar-level-note{visibility:hidden}.uar-level canvas{outline:none!important}' })
    // Which change colors are on screen.
    const hues = async () => page.evaluate(async data => {
      const image = new Image(); image.src = 'data:image/png;base64,' + data; await image.decode()
      const flat = document.createElement('canvas'); flat.width = image.width; flat.height = image.height
      const context = flat.getContext('2d'); context.drawImage(image, 0, 0); const { data: pixels } = context.getImageData(0, 0, flat.width, flat.height), count = { green: 0, orange: 0, red: 0 }
      for (let i = 0; i < pixels.length; i += 4) { const [r, g, b] = pixels.subarray(i, i + 3); if (g > r + 40 && g > b + 25) count.green++; else if (r > g + 25 && g > b + 40) count.orange++; else if (r > g + 40 && r > b + 40) count.red++ }
      return Object.keys(count).filter(name => count[name] > 50).join()
    }, (await canvas.screenshot()).toString('base64'))
    await expect.poll(hues).toBe('green,orange,red')
    await expect(page.locator('.uar-level')).toContainText('1 added, 1 changed, 1 removed. 1 more actor changed in ways this view cannot draw')
    const rows = page.getByRole('complementary', { name: 'Meshes in this level' }).getByRole('button'), note = page.locator('.uar-level [role=status]')
    await expect(rows.locator('.uar-modified')).toHaveCount(2)
    await rows.filter({ hasText: 'Moved' }).click(); await expect(note).toHaveText('Crate · Moved · moved 5.0 cm')
    await rows.filter({ hasText: 'Reused' }).click(); await expect(note).toHaveText('Crate · Reused · replaced by another actor with the same name')
    await rows.filter({ hasText: 'Repainted' }).click(); await expect(note).toHaveText('Crate · Repainted')
    // One color per filter, and none at all in Before.
    for (const [name, color] of [['Added', 'green'], ['Changed', 'orange'], ['Removed', 'red']]) { await chooseOption(page, 'Show changes', name); await expect.poll(hues).toBe(color) }
    await chooseOption(page, 'Show changes', 'Show everything'); await page.getByRole('button', { name: 'Before', exact: true }).click()
    await expect.poll(hues).toBe(''); await expect(rows).toHaveCount(3); await expect(rows.locator('[class^=uar-]')).toHaveCount(0)
    await chooseOption(page, 'Show changes', 'Added'); await expect(page.locator('.uar-level')).toContainText('Switch to After to see them.')
  } finally { await close() }
})

test('Materials shows saved base colors per placement and what a new material changed', async ({ page }) => {
  const level = '/Game/Arena.Arena.PersistentLevel', actor = (name, tag) => ({ ...object(name, level, '/Script/Engine.StaticMeshActor', { ActorLabel: name, Tag: tag }), id: name })
  const side = (ref, tag) => ({ status: 'ready', ref, path: 'Content/Arena.umap', contentHash: ref, documentKey: ref, document: document('/Script/Engine.World', 'map', [actor('Wall', tag), actor('Floor', 1)]) })
  const at = (x, y) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, 0, 1], stats = { placements: 2, placeholders: 0, omitted: 0, triangles: 4, packages: 2, totalPackages: 2, failed: 0, actorMs: 1, totalMs: 1 }
  // The second triangle comes first in slot order, so a mixed-up order would swap the colors.
  const mesh = { name: '/Game/Kit/Tile', exact: true, simplified: false, vertexCount: 4, triangleCount: 2, positions: floats([-90, -90, 0, 90, -90, 0, 90, 90, 0, -90, 90, 0]).toString('base64'), indices: ints([0, 1, 2, 0, 2, 3]).toString('base64'), matrices: floats([...at(0, 0), ...at(0, 300)]).toString('base64'), actors: ints([0, 1]).toString('base64') }
  const plain = { schemaVersion: 1, actors: ['Wall', 'Floor'].map(id => ({ id, label: id })), skipped: {}, stats, meshes: [mesh] }
  const dressed = { ...plain, materials: ['/Game/M_Red', '/Game/M_Blue', '/Game/M_Lost'], meshes: [{ ...mesh, uvs: floats([0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1]).toString('base64'), slots: ints([1, 0]).toString('base64'), looks: [[0, 2], [1, 2]], look: ints([1, 0]).toString('base64'), lookBefore: ints([0, 0]).toString('base64') }] }
  const close = await review(page, tmpDir('lg-level-materials-'), { left: side('HEAD', 1), right: side('WORKING', 2) }, `log:async()=>[],logRendererEvent:async()=>{},levelOverview:async(repo,request)=>{window.levels.push(!!request.surfaces);if(window.broken)throw new Error('Disk is gone.');return request.surfaces?${JSON.stringify(dressed)}:${JSON.stringify(plain)}},
    levelMaterials:async(repo,request)=>{(window.asked??=[]).push([request.packages.length,request.detail,request.leftRef,request.rightRef]);const flat=document.createElement('canvas');flat.width=flat.height=4;const pen=flat.getContext('2d');pen.fillStyle='#ff0000';pen.fillRect(0,0,4,4);return{schemaVersion:1,unread:0,materials:[{package:'/Game/M_Red',texture:'/Game/T_Red'},{package:'/Game/M_Blue',color:[0,0,1]},{package:'/Game/M_Lost',reason:'Not in this project'}],textures:{'/Game/T_Red':{mime:'image/png',data:flat.toDataURL().split(',')[1]}}}}`)
  try {
    const canvas = page.locator('.uar-level canvas'), toggle = page.getByRole('button', { name: 'Materials', exact: true }), view = page.locator('.uar-level'); await expect(canvas).toBeVisible()
    await page.addStyleTag({ content: '.uar-level-help,.uar-level-note{visibility:hidden}.uar-level canvas{outline:none!important}' })
    const hues = async () => page.evaluate(async data => {
      const image = new Image(); image.src = 'data:image/png;base64,' + data; await image.decode()
      const flat = document.createElement('canvas'); flat.width = image.width; flat.height = image.height
      const context = flat.getContext('2d'); context.drawImage(image, 0, 0); const { data: pixels } = context.getImageData(0, 0, flat.width, flat.height), count = { blue: 0, orange: 0, red: 0 }
      for (let i = 0; i < pixels.length; i += 4) { const [r, g, b] = pixels.subarray(i, i + 3); if (b > r + 90 && b > g + 90) count.blue++; else if (r > 90 && g > 40 && r > g + 25) count.orange++; else if (r > g + 90 && r > b + 90) count.red++ }
      return Object.keys(count).filter(name => count[name] > 800).join()
    }, (await canvas.screenshot()).toString('base64'))
    // Off by default: nothing extra is read, and a new material is only mentioned.
    await expect(toggle).toHaveAttribute('aria-pressed', 'false'); expect(await page.evaluate(() => [window.levels, window.asked])).toEqual([[false], undefined]); expect(await hues()).toBe('')
    await expect(view).toContainText('Nothing looks different here. 1 actor changed in ways this view cannot draw, such as materials')
    // A failed read keeps the plain view and says why.
    await page.evaluate(() => { window.broken = true }); await toggle.click(); await expect(view).toContainText('Materials could not be read: Disk is gone.'); await expect(toggle).toHaveAttribute('aria-pressed', 'false'); await expect(canvas).toBeVisible()
    await page.evaluate(() => { window.broken = false }); await toggle.click(); await expect(canvas).toHaveAttribute('data-textures', '1')
    await expect(view).toContainText('1 changed.'); await expect(view).toContainText('1 without a readable color stays gray.')
    expect(await page.evaluate(() => window.asked)).toEqual([[3, false, 'HEAD', 'WORKING']])
    // After: the floor is red and the repainted wall carries the change color. Before: both are red.
    const rows = page.getByRole('complementary', { name: 'Meshes in this level' }).getByRole('button')
    await expect.poll(hues).toBe('orange,red')
    await rows.filter({ hasText: 'Wall' }).click(); await expect(page.locator('.uar-level [role=status]')).toHaveText('Tile · Wall · new material')
    // On its own, the wall shows its new material without the change color.
    const { chooseOption } = require('./helpers'); await canvas.click({ position: { x: 5, y: 60 } }); await chooseOption(page, 'Show changes', 'Changed'); await expect.poll(hues).toBe('blue'); await chooseOption(page, 'Show changes', 'Show everything')
    await canvas.click({ position: { x: 5, y: 60 } }); await page.getByRole('button', { name: 'Before', exact: true }).click(); await expect.poll(hues).toBe('red')
    // Off and on again, also after another tab, reads nothing twice.
    const reads = await page.evaluate(() => window.levels.length)
    await toggle.click(); await expect.poll(hues).toBe(''); await toggle.click(); await expect.poll(hues).toBe('red')
    await page.getByRole('button', { name: 'Blame', exact: true }).click(); await expect(canvas).toHaveCount(0); await page.getByRole('button', { name: 'Preview', exact: true }).click(); await expect(toggle).toHaveAttribute('aria-pressed', 'true'); await expect.poll(hues).toBe('red')
    expect(await page.evaluate(() => [window.levels.length, window.asked.length])).toEqual([reads, 1])
  } finally { await close() }
})

test('maps fall back to saved positions when 3D cannot be shown, and say why', async ({ page }) => {
  const level = '/Game/Arena.Arena.PersistentLevel', side = ref => ({ status: 'ready', ref, path: 'Content/Arena.umap', contentHash: ref, documentKey: ref, document: document('/Script/Engine.World', 'map', [object('Root', level + '.Wall', '/Script/Engine.SceneComponent', { RelativeLocation: { X: 1, Y: 2, Z: 3 } })]) })
  const close = await review(page, tmpDir('lg-level-fallback-'), { left: side('HEAD'), right: side('WORKING') }, "levelOverview:async()=>{throw new Error('No engine here.')},logRendererEvent:async()=>{}")
  try {
    await expect(page.locator('.uar-map-dot')).toHaveCount(1); await expect(page.getByText('3D overview is not available')).toHaveText('3D overview is not available for this map: No engine here.')
    await expect(page.getByRole('combobox', { name: 'Preview mode' })).toContainText('Saved positions'); await expect(page.getByRole('button', { name: 'Base', exact: true })).toBeVisible()
    // Asking for 3D shows the problem in place, with a retry.
    await require('./helpers').chooseOption(page, 'Preview mode', '3D overview'); await expect(page.getByRole('alert')).toContainText('No engine here.'); await expect(page.getByRole('alert').getByRole('button', { name: 'Retry' })).toBeVisible()
  } finally { await close() }
})
