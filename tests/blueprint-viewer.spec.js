const { test, expect } = require('@playwright/test')
const fs = require('node:fs'), path = require('node:path'), http = require('node:http')
const { execFileSync } = require('node:child_process')
const { DIST, git, tmpDir, cleanup } = require('./helpers')
const root = path.resolve(__dirname, '..')
const helper = path.join(root, 'tools/BlueprintExtractor/bin/Release/net10.0')
const fixture = path.join(root, 'third_party/UAssetAPI/UAssetAPI.Tests/TestAssets/TestEditorAssets/TestActorBP.uasset')
const { BlueprintRevisionService } = require(path.join(DIST, 'services/BlueprintRevisionService'))
const read = file => JSON.parse(execFileSync('dotnet', [path.join(helper, 'BlueprintExtractor.dll'), file], { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 }))
test.afterAll(cleanup)

test('serialized class routes arbitrarily named Blueprints and misleading non-Blueprint names', async () => {
  const repo = tmpDir('lg-blueprint-classes-'), cache = tmpDir('lg-blueprint-classes-cache-')
  git(repo, 'init', '-q')
  const reader = new BlueprintRevisionService(helper, cache)
  for (const [name, asset, assetClass, status] of [
    ['Ordinary.UASSET', 'TestActorBP', '/Script/Engine.Blueprint', 'complete'],
    ['M_ActuallyVisualScript.uasset', 'TestActorBP', '/Script/Engine.Blueprint', 'complete'],
    ['BP_NotABlueprint.uasset', 'TestMaterial', '/Script/Engine.Material', 'unsupported'],
    ['WBP_NotAWidget.uasset', 'TestSoundClass', '/Script/Engine.SoundClass', 'unsupported'],
  ]) {
    fs.copyFileSync(path.join(path.dirname(fixture), asset + '.uasset'), path.join(repo, name))
    const result = await reader.compare(repo, { filePath: name, leftRef: 'ABSENT', rightRef: 'WORKING', requestId: name })
    expect(result.right.document.assetClass).toBe(assetClass)
    expect(result.right.document.status).toBe(status)
    expect(result.right.document.graphs.length > 0).toBe(status === 'complete')
  }
})

test('UE 5.8 localized text keeps pin fields aligned and rejects truncated notes', () => {
  const output = execFileSync('dotnet', ['run', '--project', path.join(root, 'tests/blueprint-reader/ReaderTests.csproj'), '-c', 'Release', '--verbosity', 'quiet', '--', fixture], { encoding: 'utf8', windowsHide: true, timeout: 120000 })
  expect(output).toContain('5 localized-text alignment checks passed.')
  expect(output).toContain('8 native cast/pin retention checks passed.')
  expect(output).toContain('3 native pin-type property normalization checks passed.')
  expect(output).toContain('8 component-bound event signature checks passed.')
  expect(output).toContain('3 tagged export static-index/empty/ambiguity checks passed.')
  expect(output).toContain('5 compiled tagged-text overlay checks passed.')
  expect(output).toContain('4 tagged-recovery boundary/profile checks passed.')
  expect(output).toContain('2 editor utility Blueprint class/graph/inventory checks passed.')
})



test('old cached graphs are re-extracted and an outdated helper is rejected', async () => {
  const cache = tmpDir('lg-blueprint-version-cache-'), key = 'old-document'
  fs.writeFileSync(path.join(cache, key + '.json'), JSON.stringify({ schemaVersion: 1, readerVersion: 16, status: 'partial', graphs: [], diagnostics: ['Unparsed native node data (4 bytes).'] }))
  const reader = new BlueprintRevisionService(helper, cache)
  const document = await reader.extract(key, fixture)
  expect(document.readerVersion).toBe(17)
  expect(document.graphs.length).toBeGreaterThan(0)
  expect(JSON.parse(fs.readFileSync(path.join(cache,key + '.json'),'utf8')).readerVersion).toBe(17)
  const stale = { ...document, graphs: [] }
  reader.cache.set(key, stale)
  fs.writeFileSync(path.join(cache,key + '.json'),JSON.stringify(stale))
  expect((await reader.extract(key,fixture)).graphs).toHaveLength(0)
  expect((await reader.extract(key,fixture,true)).graphs.length).toBeGreaterThan(0)
  const { component } = require('./renderer-harness')
  const { BlueprintRevisionService: OldReader } = component('electron/services/BlueprintRevisionService.ts', {
    electron: { app: { getPath: () => cache } },
    './BlueprintReaderWorker': { BlueprintReaderWorker: class { busy=false; async read() { return JSON.stringify({schemaVersion:1,readerVersion:7,graphs:[]}) } stop() {} } },
  }, { process, Buffer, __dirname: path.join(root, 'electron/services') }).exports
  const outdated = new OldReader(helper, tmpDir('lg-blueprint-old-helper-'))
  await expect(outdated.extract('old-helper', fixture)).rejects.toThrow('installed Blueprint reader is outdated')
})

test('reader preserves saved identities, positions and reciprocal pins without modifying input', () => {
  const before = fs.readFileSync(fixture), document = read(fixture)
  expect(document.status).toBe('complete')
  expect(document.graphs.map(g => g.nodes.length)).toEqual([3, 1])
  expect(document.graphs.flatMap(g => g.nodes).every(n => /^[A-F0-9]{32}$/.test(n.id))).toBe(true)
  expect(document.graphs.flatMap(g => g.nodes).flatMap(n => n.pins)).toHaveLength(9)
  for (const node of document.graphs.flatMap(g => g.nodes)) for (const id of [node.id, ...node.pins.map(p => p.id)]) {
    const wire = Buffer.alloc(16)
    for (let part = 0; part < 4; part++) wire.writeUInt32LE(parseInt(id.slice(part * 8, part * 8 + 8), 16), part * 4)
    expect(before.includes(wire)).toBe(true)
  }
  expect(fs.readFileSync(fixture).equals(before)).toBe(true)
  const modernPath = path.join(root, 'third_party/UAssetAPI/UAssetAPI.Tests/TestAssets/TestEditorUE5_7/Blueprints/BP_FirstPersonCharacter.uasset')
  const modernBytes = fs.readFileSync(modernPath), modern = read(modernPath)
  expect(modern.status).toBe('complete'); expect(modern.engineVersion).toBe('5.7.4')
  let connections = 0
  for (const graph of modern.graphs) for (const node of graph.nodes) for (const pin of node.pins) for (const link of pin.links) {
    const target = graph.nodes.find(n => n.id === link.node).pins.find(p => p.id === link.pin)
    expect(target.links.some(l => l.node === node.id && l.pin === pin.id)).toBe(true)
    connections++
  }
  expect(connections).toBe(70)
  expect(fs.readFileSync(modernPath).equals(modernBytes)).toBe(true)
})

test('exact root, rename, index, working and deletion sides; concurrent caching and validation', async () => {
  const repo = tmpDir('lg-blueprint-'), cache = tmpDir('lg-blueprint-cache-')
  git(repo, 'init', '-q'); git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.com')
  fs.copyFileSync(fixture, path.join(repo, 'Old name.uasset'))
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'root')
  const first = git(repo, 'rev-parse', 'HEAD').trim()
  const service = new BlueprintRevisionService(helper, cache)
  const compare = (leftRef, rightRef, filePath = 'Old name.uasset', oldPath) => service.compare(repo, { leftRef, rightRef, filePath, oldPath, requestId: 'test' })
  const initial = await compare('ABSENT', first)
  expect(initial.left.status).toBe('absent'); expect(initial.right.document.status).toBe('complete')
  git(repo, 'mv', 'Old name.uasset', 'New name.uasset'); git(repo, 'commit', '-qm', 'rename')
  const second = git(repo, 'rev-parse', 'HEAD').trim()
  const renamed = await compare(first, second, 'New name.uasset', 'Old name.uasset')
  expect(renamed.left.contentHash).toBe(renamed.right.contentHash)
  expect(renamed.right.ref).toBe(second)
  const staged = await compare('HEAD', 'INDEX', 'New name.uasset')
  expect(staged.left.ref).toBe('HEAD'); expect(staged.right.ref).toBe('INDEX')
  expect(staged.left.resolvedRef).toBe(second); expect(staged.right.resolvedRef).toBe('INDEX')
  git(repo, 'commit', '--allow-empty', '-qm', 'advance HEAD after capture')
  expect(staged.left.resolvedRef).not.toBe(git(repo, 'rev-parse', 'HEAD').trim())
  const concurrent = await Promise.all(Array.from({ length: 6 }, () => compare('INDEX', 'WORKING', 'New name.uasset')))
  expect(concurrent.every(r => r.right.document.status === 'complete')).toBe(true)
  expect(fs.readdirSync(cache).filter(f => f.endsWith('.json'))).toHaveLength(1)
  const extract = service.extract.bind(service); let forcedExtractions = 0
  service.extract = (...args) => { if (args[2]) forcedExtractions++; return extract(...args) }
  const refreshed = await service.compare(repo, { filePath: 'New name.uasset', leftRef: 'INDEX', rightRef: 'WORKING', requestId: 'retry', force: true })
  expect(refreshed.left.document.status).toBe('complete'); expect(refreshed.right.document.status).toBe('complete')
  expect(forcedExtractions).toBe(1) // Identical sides share one deliberate refresh.
  const compact = await service.compare(repo, { filePath:'New name.uasset', leftRef:'INDEX', rightRef:'WORKING', requestId:'compact', knownDocuments:[] })
  expect(compact.left.document.status).toBe('complete')
  expect(compact.right.document).toBeUndefined()
  expect(compact.left.documentKey).toBe(compact.right.documentKey)
  const reused = await service.compare(repo, { filePath:'New name.uasset', leftRef:'INDEX', rightRef:'WORKING', requestId:'cached', knownDocuments:[compact.left.documentKey] })
  expect(reused.left.document).toBeUndefined(); expect(reused.right.document).toBeUndefined()
  expect(JSON.stringify(reused).length).toBeLessThan(1000)
  await expect(service.compare(repo, {filePath:'New name.uasset',leftRef:'INDEX',rightRef:'WORKING',knownDocuments:['invalid']})).rejects.toThrow('cache keys')

  fs.writeFileSync(path.join(repo, 'New name.uasset'), 'malformed')
  const bad = await compare('INDEX', 'WORKING', 'New name.uasset')
  expect(bad.left.status).toBe('ready'); expect(bad.right.status).toBe('unavailable')
  fs.unlinkSync(path.join(repo, 'New name.uasset'))
  expect((await compare('INDEX', 'WORKING', 'New name.uasset')).right.status).toBe('absent')
  await expect(compare('HEAD', 'WORKING', '../escape.uasset')).rejects.toThrow('repository-relative')
  await expect(compare('--help', 'WORKING')).rejects.toThrow('Invalid Blueprint revision')
  const controller = new AbortController(); controller.abort()
  await expect(service.compare(repo, { filePath: 'New name.uasset', leftRef: 'HEAD', rightRef: 'WORKING', requestId: 'cancel' }, controller.signal)).rejects.toThrow('cancelled')
})

test('LFS pointers resolve exact local content without modifying pointer, index or worktree', async () => {
  const repo = tmpDir('lg-blueprint-lfs-')
  git(repo, 'init', '-q'); git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'lfs', 'install', '--local'); git(repo, 'lfs', 'track', '*.uasset')
  fs.copyFileSync(fixture, path.join(repo, 'BP_Test.uasset')); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'asset')
  const pointer = git(repo, 'show', 'HEAD:BP_Test.uasset')
  fs.writeFileSync(path.join(repo, 'BP_Test.uasset'), pointer)
  const before = git(repo, 'status', '--porcelain'), index = git(repo, 'write-tree')
  const service = new BlueprintRevisionService(helper, tmpDir('lg-blueprint-lfs-cache-'))
  const result = await service.compare(repo, { filePath: 'BP_Test.uasset', leftRef: 'HEAD', rightRef: 'WORKING', requestId: 'lfs' })
  expect(result.left.document.status).toBe('complete'); expect(result.right.document.status).toBe('complete')
  expect(result.left.contentHash).toBe(result.right.contentHash)
  expect(fs.readFileSync(path.join(repo, 'BP_Test.uasset'), 'utf8')).toBe(pointer)
  expect(git(repo, 'status', '--porcelain')).toBe(before); expect(git(repo, 'write-tree')).toBe(index)
})

test('comparison overlaps distinct revision extractions and preserves side identities', async () => {
  const repo = tmpDir('lg-blueprint-overlap-')
  git(repo, 'init', '-q'); git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.com')
  fs.copyFileSync(fixture, path.join(repo, 'BP_Test.uasset'))
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base')
  fs.copyFileSync(path.join(root, 'third_party/UAssetAPI/UAssetAPI.Tests/TestAssets/TestEditorUE5_7/Blueprints/BP_FirstPersonCharacter.uasset'), path.join(repo, 'BP_Test.uasset'))
  const service = new BlueprintRevisionService(helper, tmpDir('lg-blueprint-overlap-cache-'))
  const original = service.extract.bind(service)
  let release, started = 0
  const paused = new Promise(resolve => { release = resolve })
  service.extract = async (...args) => { started++; await paused; return original(...args) }
  const reading = service.compare(repo, { filePath: 'BP_Test.uasset', leftRef: 'HEAD', rightRef: 'WORKING', requestId: 'overlap' })
  try {
    // Neither extraction may finish before the other starts: this detects
    // sequential loading without a machine-dependent timing threshold.
    await expect.poll(() => started).toBe(2)
    release()
    const result = await reading
    expect(result.left.ref).toBe('HEAD'); expect(result.right.ref).toBe('WORKING')
    expect(result.left.document.status).toBe('complete'); expect(result.right.document.status).toBe('complete')
    expect(result.left.contentHash).not.toBe(result.right.contentHash)
  } finally { release(); await reading; service.stop() }
})

test('CPU extraction releases the repository slot before a write needs it', async () => {
  const repo = tmpDir('lg-blueprint-gate-')
  git(repo, 'init', '-q'); git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.com')
  fs.copyFileSync(fixture, path.join(repo, 'BP_Test.uasset')); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'asset')
  const service = new BlueprintRevisionService(helper, tmpDir('lg-blueprint-gate-cache-'))
  let entered, release
  const started = new Promise(resolve => { entered = resolve }), paused = new Promise(resolve => { release = resolve })
  const original = service.extract.bind(service)
  service.extract = async (...args) => { entered(); await paused; return original(...args) }
  const reading = service.compare(repo, { filePath: 'BP_Test.uasset', leftRef: 'ABSENT', rightRef: 'HEAD', requestId: 'gate' })
  await started
  const { withRepoSlot } = require(path.join(DIST, 'util/repo-gate'))
  let timeout
  try {
    await Promise.race([withRepoSlot(repo, 'write', async () => { release() }), new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Reader retained the repository slot during CPU extraction.')), 2000) })])
  } finally { clearTimeout(timeout); release() }
  expect((await reading).right.document.status).toBe('complete')
})

test('real Blueprint with empty EventGraph opens populated functions and still permits the empty graph', async ({ page }) => {
  const asset = process.env.BLUEPRINT_EMPTY_EVENT_ASSET
  test.skip(!asset, 'Set BLUEPRINT_EMPTY_EVENT_ASSET to a Blueprint with an empty EventGraph')
  const before = fs.readFileSync(asset), document = read(asset), dir = tmpDir('lg-blueprint-empty-event-')
  expect(document.status).toBe('complete')
  expect(document.graphs.find(graph => graph.name === 'EventGraph').nodes).toHaveLength(0)
  const populated = document.graphs.find(graph => graph.nodes.length)
  expect(populated).toBeTruthy()
  const result = { left: { ref: 'ABSENT', status: 'absent' }, right: { ref: 'WORKING', path: path.basename(asset), status: 'ready', document } }
  await require('esbuild').build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {BlueprintDiff} from './src/components/diff/BlueprintDiff';import './src/index.css';createRoot(document.getElementById('root')).render(<BlueprintDiff single repoPath="test" request={{filePath:'SaveGame.uasset',leftRef:'ABSENT',rightRef:'WORKING'}} onFallback={()=>{}}/>);`, resolveDir: root, loader: 'tsx' }, alias: { '@': path.join(root, 'src') }, outfile: path.join(dir, 'app.js'), bundle: true, format: 'esm' })
  const server = http.createServer((req, res) => {
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.end(`<html><link rel="stylesheet" href="/app.css"><style>html,body,#root{margin:0;width:100%;height:100%;display:flex}</style><div id="root"></div><script>window.lucidGit=new Proxy({blueprintCompare:async()=>(${JSON.stringify(result)}),blueprintCancel:async()=>{}},{get:(o,k)=>o[k]||(()=>{})});</script><script type="module" src="/app.js"></script></html>`) }
    const target = req.url === '/blueprint/klee.js' ? path.join(root, 'public/blueprint/klee.js') : path.join(dir, req.url.slice(1))
    res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(fs.readFileSync(target))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  try {
    await page.setViewportSize({ width: 1280, height: 800 }); await page.goto(`http://127.0.0.1:${server.address().port}`)
    await expect(page.locator('.bp-active-graph')).toHaveText('Viewing: ' + populated.name)
    await expect(page.locator('.bp-empty')).toHaveCount(0)
    await expect.poll(() => page.locator('canvas').evaluate(canvas => canvas.toDataURL().length)).toBeGreaterThan(10000)
    await page.getByLabel('Select function or graph').click()
    await page.getByRole('combobox', { name: 'Blueprint graph', exact: true }).click()
    await page.getByRole('option').filter({ has: page.locator('.bp-choice-name', { hasText: /^EventGraph$/ }) }).click()
    await expect(page.getByText('This graph has no serialized nodes.')).toBeVisible()
    expect(errors).toEqual([])
    expect(fs.readFileSync(asset)).toEqual(before)
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})

test('real Klee canvas renders, pans, inspects and expands read-only without browser errors', async ({ page }) => {
  const dir = tmpDir('lg-blueprint-browser-'), document = read(process.env.BLUEPRINT_ACCEPTANCE_ASSET || path.join(root, 'third_party/UAssetAPI/UAssetAPI.Tests/TestAssets/TestEditorUE5_7/Blueprints/BP_FirstPersonCharacter.uasset'))
  const baseDocument = process.env.BLUEPRINT_ACCEPTANCE_BASE_ASSET ? read(process.env.BLUEPRINT_ACCEPTANCE_BASE_ASSET) : document
  const modified = structuredClone(document)
  modified.graphs.find(g => g.name === 'EventGraph').nodes[0].x += 160
  const result = { left: { ref: 'HEAD', path: 'BP_Test.uasset', status: 'ready', document: baseDocument }, right: { ref: 'WORKING', path: 'BP_Test.uasset', status: 'ready', document: modified } }
  await require('esbuild').build({ stdin: { contents: `import React from 'react'; import {createRoot} from 'react-dom/client'; import {BlueprintDiff} from './src/components/diff/BlueprintDiff'; import './src/index.css'; createRoot(document.getElementById('root')).render(<BlueprintDiff files={[{path:"Content/OGS/Items/BP_Pickup.uasset",stage:"Unstaged",selected:true,onSelect:()=>{}},{path:"Other.uasset",onSelect:()=>{window.chosenFile="Other.uasset"}}]} project={{name:"Test Project",engineVersion:"5.7",uprojectPath:"test/Game.uproject"}} repoPath="test" request={{filePath:'BP_Test.uasset',leftRef:'HEAD',rightRef:'WORKING'}} onFallback={()=>{window.fallback=true}}/>);`, resolveDir: root, loader: 'tsx' }, alias: { '@': path.join(root, 'src') }, outfile: path.join(dir, 'app.js'), bundle: true, format: 'esm' })
  let rendererRequests = 0
  const server = http.createServer((req, res) => {
    if (req.url === '/blueprint/klee.js') rendererRequests++
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); res.end(`<html><link rel="stylesheet" href="/app.css"><style>html,body,#root{margin:0;width:100%;height:100%;display:flex}</style><div id="root"></div><script>window.lucidGit=new Proxy({blueprintCompare:()=>new Promise(resolve=>{window.finishBlueprintRead=()=>resolve(${JSON.stringify(result)})}),blueprintCancel:async()=>{}},{get:(o,k)=>o[k]||(()=>{})})</script><script type="module" src="/app.js"></script></html>`); return }
    const target = req.url === '/blueprint/klee.js' ? path.join(root, 'public/blueprint/klee.js') : path.join(dir, req.url.slice(1))
    if (!fs.existsSync(target)) { res.writeHead(404); res.end(); return }
    res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(fs.readFileSync(target))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  await page.addInitScript(() => {
    window.wireDraws = 0
    const segments = new WeakMap(), curve = CanvasRenderingContext2D.prototype.bezierCurveTo, fill = CanvasRenderingContext2D.prototype.fillRect
    window.getWireCount = canvas => segments.get(canvas)?.size ?? 0
    CanvasRenderingContext2D.prototype.fillRect = function(x,y,w,h) {
      if (x === 0 && y === 0 && w === this.canvas.clientWidth && h === this.canvas.clientHeight) segments.set(this.canvas,new Set())
      return fill.call(this,x,y,w,h)
    }
    CanvasRenderingContext2D.prototype.bezierCurveTo = function(...args) {
      if (this.lineWidth === 1.5 || this.lineWidth === 2.5) { window.wireDraws++; segments.get(this.canvas)?.add(args.join(',')) }
      return curve.apply(this,args)
    }
  })
  const errors = []; page.on('pageerror', e => { errors.push(e.message); console.log('Browser error:', e.message) })
  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto(`http://127.0.0.1:${server.address().port}`)
    await expect(page.getByText('Test Project · UE 5.7 · Read-only revision review')).toBeVisible()
  await expect(page.getByText('Test Project · UE 5.7 · Read-only revision review')).toHaveAttribute('title', /test\/Game\.uproject/)
    await expect(page.getByText('Reading Blueprint revisions…')).toBeVisible()
    await expect.poll(() => rendererRequests).toBe(1)
    await page.evaluate(() => window.finishBlueprintRead())
    await expect(page.getByText('Views synchronized')).toBeVisible()
    await expect(page.locator('.bp-empty')).toHaveCount(0)
    await page.waitForTimeout(500)
    expect(errors).toEqual([])
    expect(await page.evaluate(() => window.wireDraws)).toBeGreaterThan(0)
    for (const [index, doc] of [baseDocument, document].entries()) {
      const eventGraph = doc.graphs.find(g => g.name === 'EventGraph')
      const connections = new Set(eventGraph.nodes.flatMap(n => n.pins.flatMap(p => p.links.filter(l => l.node).map(l => [n.id + ':' + p.id, l.node + ':' + l.pin].sort().join('|')))))
      await expect.poll(() => page.locator('canvas').nth(index).evaluate(c => window.getWireCount(c))).toBe(connections.size)
    }
    await page.getByLabel('Select function or graph').click()
    const graphMenu = page.getByRole('combobox', { name: 'Blueprint graph', exact: true })
    const functionFilter = page.getByRole('checkbox', { name: 'Only show functions with changes' })
    await expect(functionFilter).toBeChecked()
    await graphMenu.click()
    await expect(page.getByRole('option')).toHaveCount(1)
    await expect(page.getByRole('option')).toContainText('EventGraph')
    await page.keyboard.press('Escape')
    await functionFilter.uncheck()
    const otherGraph = document.graphs.find(g => g.name !== 'EventGraph').name
    await graphMenu.click(); await page.getByRole('option').filter({ has: page.locator('.bp-choice-name', { hasText: otherGraph }) }).click()
    await expect(page.locator('.bp-active-graph')).toHaveText('Viewing: ' + otherGraph)
    await page.getByLabel('Select function or graph').click()
    await graphMenu.click()
    await expect(page.getByRole('option').filter({ hasText: /^EventGraph/ })).toHaveText(/EventGraph\s*\(\d+\)/)
    expect(await page.getByRole('option').filter({ hasText: /^EventGraph/ }).locator('.bp-choice-detail').evaluate(element => { const probe = document.createElement('span'); probe.style.color = 'var(--lg-warning)'; element.append(probe); const matches = getComputedStyle(element).color === getComputedStyle(probe).color; probe.remove(); return matches })).toBe(true)
    await page.getByRole('option').filter({ hasText: /^EventGraph/ }).click()
    expect(await page.getByRole('dialog').count()).toBe(0)
    if (process.env.BLUEPRINT_SCREENSHOT_EMBEDDED) { await page.getByLabel('Select function or graph').click(); await graphMenu.click(); await page.screenshot({ path: process.env.BLUEPRINT_SCREENSHOT_EMBEDDED }); await page.keyboard.press('Escape'); await page.keyboard.press('Escape') }
    expect(await page.locator('canvas').first().evaluate(c => c.width)).toBeGreaterThan(100)
    await page.getByRole('button', { name: 'Toggle node inspector' }).click()
    await expect(page.getByText('Saved layout changed')).toBeVisible()
    await page.getByText('Saved layout changed').click()
    await expect(page.getByText('Serialized node data decoded.')).toBeVisible()
    const before = await page.locator('canvas').first().evaluate(c => c.toDataURL())
    await page.locator('canvas').first().hover(); await page.mouse.wheel(0, -150)
    await expect.poll(() => page.locator('canvas').first().evaluate(c => c.toDataURL())).not.toBe(before)
    await page.getByRole('button', { name: 'Full screen', exact: true }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await page.getByRole('button', { name: 'Zoom in', exact: true }).click()
    if (process.env.BLUEPRINT_SCREENSHOT) await page.screenshot({ path: process.env.BLUEPRINT_SCREENSHOT })
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Full screen', exact: true })).toBeFocused()
    await expect(page.getByText('Saved layout changed')).toBeVisible()
    await page.getByRole('button', { name: 'Binary details', exact: true }).click()
    expect(await page.evaluate(() => window.fallback)).toBe(true)
    expect(errors).toEqual([])
    await page.getByRole('button', { name: 'Toggle node inspector' }).click()
    await page.setViewportSize({ width: 560, height: 640 })
    await expect(page.getByRole('button', { name: 'Full screen', exact: true })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.setViewportSize({ width: 560, height: 400 })
    await page.getByLabel('Select function or graph').click()
    await expect(graphMenu).toBeVisible()
    await graphMenu.focus(); await page.keyboard.press('ArrowDown')
    await expect(page.getByRole('option', { selected: true })).toBeFocused()
    await page.keyboard.press('End'); await expect(page.getByRole('option').last()).toBeFocused()
    await page.keyboard.press('Escape'); await expect(graphMenu).toBeFocused()
    await expect(page.locator('.bp-navigation')).toHaveAttribute('open', '')
    await page.getByRole('combobox', { name: 'Blueprint file', exact: true }).click()
    await expect(page.getByRole('option').filter({ hasText: 'BP_Pickup.uasset' })).toHaveText(/Unstaged\s*\.\.\.\/BP_Pickup.uasset/)
    await page.getByRole('option', { name: 'Other.uasset', exact: true }).click()
    expect(await page.evaluate(() => window.chosenFile)).toBe('Other.uasset')
  } finally { await page.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})


test('Klee sizes macro nodes using the short name from saved graph references', async ({ page }) => {
  const { graphText } = require('./renderer-harness').component('src/lib/blueprintGraph.ts').exports
  const node = macroGraph => ({
    classPath: '/Script/BlueprintGraph.K2Node_MacroInstance', name: 'K2Node_MacroInstance_0',
    id: 'A'.repeat(32), x: 0, y: 0, properties: { MacroGraphReference: { MacroGraph: macroGraph } }, pins: [],
  })
  const paths = [
    'IsValid',
    '/Engine/EditorBlueprintResources/StandardMacros.StandardMacros.IsValid',
    '/Engine/EditorBlueprintResources/StandardMacros.StandardMacros:IsValid',
  ]
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', req.url === '/' ? 'text/html' : 'text/javascript')
    res.end(req.url === '/' ? '<canvas style="width:600px;height:400px"></canvas>' : fs.readFileSync(path.join(root, 'public/blueprint/klee.js')))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}`)
    const results = await page.evaluate(async texts => {
      const { createKleeCanvas } = await import('/klee.js')
      const original = CanvasRenderingContext2D.prototype.fillText
      let labels = []
      CanvasRenderingContext2D.prototype.fillText = function(label, ...args) { labels.push(label); return original.call(this, label, ...args) }
      try {
        const results = []
        for (const text of texts) {
          labels = []
          const canvas = createKleeCanvas(document.querySelector('canvas'), text)
          try {
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
            results.push({ labels, width: canvas.bounds().width })
          } finally { canvas.destroy() }
        }
        return results
      } finally { CanvasRenderingContext2D.prototype.fillText = original }
    }, paths.map(path => graphText({ nodes: [node(path)] })))
    expect(results[0].labels).toContain('Is Valid')
    expect(results[0].width).toBeGreaterThan(0)
    expect(results).toEqual(paths.map(() => results[0]))
  } finally { await page.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})

test('Klee respects saved pin visibility and keeps crowded node text compact', async ({ page }) => {
  const { graphText } = require('./renderer-harness').component('src/lib/blueprintGraph.ts').exports
  const pin = (id, name, fields = {}) => ({
    id: id.repeat(32), name, type: { category: 'string' }, defaultValue: '', links: [], ...fields,
  })
  const node = (id, kind, x, y, properties, pins = []) => ({
    id: id.repeat(32), name: `${kind}_99`, classPath: `/Script/${kind === 'EdGraphNode_Comment' ? 'UnrealEd' : 'BlueprintGraph'}.${kind}`,
    x, y, properties, pins,
  })
  const long = 'a long value '.repeat(30)
  const functionNode = node('A', 'K2Node_CallFunction', 0, 0, {
    FunctionReference: { MemberName: 'Format_Preview' }, AdvancedPinDisplay: 'Hidden',
  }, [
    pin('1', 'AdvancedOnly', { flags: 16 }),
    pin('2', 'ConnectedAdvanced', { flags: 16, links: [{ nodeName: 'K2Node_CustomEvent_99', pin: '8'.repeat(32) }] }),
    pin('3', 'ActionValue_X', {
      friendlyName: JSON.stringify({ format: '{PinDisplayName} {ProtoPinDisplayName}', arguments: { PinDisplayName: 'Action Value', ProtoPinDisplayName: 'X' } }),
      defaultText: JSON.stringify({ format: 'Hello, "{Name}"', arguments: { Name: 'Blueprint' } }),
    }),
    pin('4', 'LongInput', { friendlyName: `Pin ${long}`, defaultValue: `Default ${long}` }),
    pin('5', 'IgnoredInput', { flags: 8, defaultValue: 'Never draw this' }),
    pin('6', 'Asset', { defaultObject: '/Game/Folder/Package.Container.SavedAsset_C' }),
    pin('7', 'Settings', { flags: 1 }),
    pin('D', 'Position', { type: { category: 'struct', object: '/Script/CoreUObject.Vector' }, defaultValue: '1,2,3' }),
    pin('E', 'ItemData', { type: { category: 'struct', object: '/Game/Structs/ItemData.ItemData' }, defaultValue: `(Description=${long},Count=2)` }),
  ])
  const customEvent = node('B', 'K2Node_CustomEvent', 0, -82, { CustomFunctionName: 'Refresh_Preview' }, [
    pin('8', 'ReturnValue', { direction: 'output', links: [{ nodeName: functionNode.name, pin: '2'.repeat(32) }] }),
  ])
  const fallback = node('C', 'K2Node_UnrecognizedWidget', 420, 80, {}, [
    pin('9', 'OnAccepted', { direction: 'output', type: { category: 'exec' } }),
    pin('0', 'OnRejected', { direction: 'output', type: { category: 'exec' } }),
  ])
  const comment = node('D', 'EdGraphNode_Comment', -20, -120, { NodeWidth: 520, NodeHeight: 370, NodeComment: `Comment "notes"\n${long}` })
  const nodes = [functionNode, customEvent, fallback, comment]
  const shown = { ...functionNode, properties: { ...functionNode.properties, AdvancedPinDisplay: 'Shown' } }
  await page.route('http://blueprint.test/**', route => route.request().url().endsWith('/klee.js')
    ? route.fulfill({ path: path.join(root, 'public/blueprint/klee.js'), contentType: 'text/javascript' })
    : route.fulfill({ body: '<canvas style="width:600px;height:400px"></canvas>', contentType: 'text/html' }))
  await page.goto('http://blueprint.test/')
  const result = await page.evaluate(async ({ hiddenText, shownText, id }) => {
    const { createKleeCanvas } = await import('/klee.js')
    const context = CanvasRenderingContext2D.prototype
    const { fillText, clearRect, strokeRect } = context
    const nextDraw = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    let labels = []
    context.fillText = function(label, ...args) { labels.push(label); return fillText.call(this, label, ...args) }
    context.clearRect = function(...args) { labels = []; return clearRect.apply(this, args) }
    context.strokeRect = function(...args) {
      if (args[0] === -3 && args[1] === -3 && this.strokeStyle === '#f5a623') labels.push('modified-outline')
      return strokeRect.apply(this, args)
    }
    try {
      const element = document.querySelector('canvas')
      const camera = { x: 200, y: 50, zoom: 1 }
      window.preview = createKleeCanvas(element, hiddenText, { camera, changes: { [id]: 'modified' }, onSelect: value => { window.selectedNode = value } })
      await nextDraw()
      const hidden = labels
      labels = []
      window.preview.setCamera({ ...camera, zoom: .35 })
      await nextDraw()
      const zoomedOut = labels
      window.preview.destroy()
      labels = []
      window.preview = createKleeCanvas(element, shownText, { camera, onSelect: value => { window.selectedNode = value } })
      await nextDraw()
      return { hidden, shown: labels, zoomedOut }
    } finally { Object.assign(context, { fillText, clearRect, strokeRect }) }
  }, { hiddenText: graphText({ nodes }), shownText: graphText({ nodes: [shown, ...nodes.slice(1)] }), id: functionNode.id })
  expect(result.hidden).toEqual(expect.arrayContaining(['Format Preview', 'Refresh Preview', 'Unrecognized Widget', 'Connected Advanced', 'Action Value X', 'Hello, "Blueprint"', 'SavedAsset']))
  expect(result.hidden).toEqual(expect.arrayContaining(['X', 'Y', 'Z', '1.0', '2.0', '3.0']))
  expect(result.hidden).not.toContain('Advanced Only')
  expect(result.hidden).not.toContain('Never draw this')
  expect(result.shown).toContain('Advanced Only')
  expect(result.hidden.filter(text => text === 'On Accepted')).toHaveLength(1)
  for (const prefix of ['Pin ', 'Default ', 'Comment "notes" a long', 'Description=']) {
    expect(result.hidden.find(label => label.startsWith(prefix)), `Truncated label starting with ${prefix}`).toMatch(/…$/)
  }
  expect(result.hidden.indexOf('~ Modified')).toBeGreaterThanOrEqual(0)
  expect(result.hidden.indexOf('~ Modified')).toBeLessThan(result.hidden.indexOf('Refresh Preview'))
  expect(result.hidden.indexOf('modified-outline')).toBeGreaterThan(result.hidden.indexOf('Format Preview'))
  expect(result.hidden.indexOf('modified-outline')).toBeLessThan(result.hidden.indexOf('Refresh Preview'))
  expect(result.zoomedOut).not.toContain('~ Modified')
  expect(result.zoomedOut).toContain('modified-outline')
  await page.locator('canvas').click({ position: { x: 115, y: 165 } })
  expect(await page.evaluate(() => window.selectedNode)).toBe(functionNode.id)
})

test('Klee draws compiler errors only for an active saved compiler message', async ({ page }) => {
  const { graphText } = require('./renderer-harness').component('src/lib/blueprintGraph.ts').exports
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', req.url === '/' ? 'text/html' : 'text/javascript')
    res.end(req.url === '/' ? '<canvas style="width:600px;height:400px"></canvas>' : fs.readFileSync(path.join(root, 'public/blueprint/klee.js')))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}`)
    for (const flag of [undefined, false, true]) {
      const properties = { ErrorType: 1, ErrorMsg: '', ...(flag === undefined ? {} : { bHasCompilerMessage: flag }) }
      const text = graphText({ nodes: [{ classPath: '/Script/BlueprintGraph.K2Node_VariableGet', name: 'K2Node_VariableGet_0', id: 'A'.repeat(32), x: 0, y: 0, properties, pins: [] }] })
      const labels = await page.evaluate(async text => {
        window.compilerCanvas?.destroy()
        const labels = [], original = CanvasRenderingContext2D.prototype.fillText
        CanvasRenderingContext2D.prototype.fillText = function(label, ...args) { labels.push(label); return original.call(this, label, ...args) }
        try {
          const { createKleeCanvas } = await import('/klee.js')
          window.compilerCanvas = createKleeCanvas(document.querySelector('canvas'), text)
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          return labels
        } finally { CanvasRenderingContext2D.prototype.fillText = original }
      }, text)
      expect(labels.includes('ERROR!')).toBe(flag === true)
    }
  } finally { await page.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})

test('changed wires have text and stroke indicators; mutation shortcuts and node dragging remain read-only', async ({ page }) => {
  const { graphText, wireId } = require('./renderer-harness').component('src/lib/blueprintGraph.ts').exports
  const document = read(path.join(root, 'third_party/UAssetAPI/UAssetAPI.Tests/TestAssets/TestEditorUE5_7/Blueprints/BP_FirstPersonCharacter.uasset'))
  const graph = document.graphs.find(g => g.name === 'EventGraph')
  const startNode = graph.nodes.find(n => n.pins.some(p => p.direction === 'output' && p.links.some(l => l.node)))
  const startPin = startNode.pins.find(p => p.direction === 'output' && p.links.some(l => l.node)), end = startPin.links.find(l => l.node)
  const id = wireId(startNode.id, startPin.id, end.node, end.pin), text = graphText(graph)
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', req.url === '/' ? 'text/html' : 'text/javascript')
    res.end(req.url === '/' ? '<canvas tabindex="0" style="width:600px;height:400px;--lg-success:#00bb66;--lg-error:#ee3344"></canvas>' : fs.readFileSync(path.join(root, 'public/blueprint/klee.js')))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}`)
    await page.evaluate(async ({ text, id }) => {
      window.wireLabels = []; window.wireStrokes = []
      window.themeReads = 0
      const computedStyle = window.getComputedStyle
      window.getComputedStyle = (...args) => { window.themeReads++; return computedStyle(...args) }
      const fill = CanvasRenderingContext2D.prototype.fillText, stroke = CanvasRenderingContext2D.prototype.stroke
      CanvasRenderingContext2D.prototype.fillText = function(label, ...args) { if (String(label).endsWith(' Wire')) window.wireLabels.push(label); return fill.call(this,label,...args) }
      CanvasRenderingContext2D.prototype.stroke = function(...args) { window.wireStrokes.push({ color:this.strokeStyle, dash:this.getLineDash() }); return stroke.apply(this,args) }
      const { createKleeCanvas } = await import('/klee.js')
      window.review = createKleeCanvas(document.querySelector('canvas'), text, { wireChanges:{[id]:'removed'} })
    }, { text, id })
    await expect.poll(() => page.evaluate(() => window.wireLabels.includes('\u2212 Wire'))).toBe(true)
    expect(await page.evaluate(() => window.wireStrokes.some(s => s.color === '#ee3344' && s.dash.length === 2))).toBe(true)
    await page.evaluate(id => { window.wireLabels=[]; window.wireStrokes=[]; window.review.setWireChanges({[id]:'added'}) },id)
    await expect.poll(() => page.evaluate(() => window.wireLabels.includes('+ Wire'))).toBe(true)
    expect(await page.evaluate(() => window.wireStrokes.some(s => s.color === '#00bb66' && s.dash.length === 0))).toBe(true)
    await page.evaluate(id => { window.wireLabels=[]; window.review.setWireChanges({[id]:'modified'}) },id)
    await expect.poll(() => page.evaluate(() => window.wireLabels.includes('~ Wire'))).toBe(true)
    const readsBeforePan = await page.evaluate(() => window.themeReads)
    await page.evaluate(async () => {
      const camera = window.review.getCamera()
      for (let i = 0; i < 5; i++) {
        window.review.setCamera({ ...camera, x: camera.x + i * 10 })
        await new Promise(requestAnimationFrame)
      }
      window.review.setCamera(camera)
      await new Promise(requestAnimationFrame)
    })
    expect(await page.evaluate(() => window.themeReads)).toBe(readsBeforePan)
    await page.evaluate(() => {
      window.wireStrokes = []
      document.documentElement.style.setProperty('--lg-warning', '#123456')
    })
    await expect.poll(() => page.evaluate(() => window.wireStrokes.some(s => s.color === '#123456'))).toBe(true)

    await page.evaluate(() => { window.wireLabels=[]; window.review.setWireChanges({}) })
    await page.waitForTimeout(60)
    expect(await page.evaluate(() => window.wireLabels)).toEqual([])
    const before = await page.locator('canvas').evaluate(c => c.toDataURL())
    const bounds = await page.evaluate(() => window.review.bounds())
    await page.locator('canvas').focus()
    for (const key of ['Delete', 'Backspace', 'Control+v', 'Control+x', 'Control+z']) await page.keyboard.press(key)
    await page.locator('canvas').evaluate(c => c.dispatchEvent(new ClipboardEvent('paste', { bubbles:true })))
    const camera = await page.evaluate(() => window.review.getCamera())
    const rect = await page.locator('canvas').boundingBox()
    const grab = { x:rect.x + rect.width/2 + (startNode.x + 10 - camera.x)*camera.zoom, y:rect.y + rect.height/2 + (startNode.y + 10 - camera.y)*camera.zoom }
    await page.mouse.move(grab.x,grab.y); await page.mouse.down(); await page.mouse.move(grab.x+80,grab.y+20); await page.mouse.up()
    await page.keyboard.press('Home')
    await expect.poll(() => page.locator('canvas').evaluate(c => c.toDataURL())).toBe(before)
    expect(await page.evaluate(() => window.review.bounds())).toEqual(bounds)
    await page.evaluate(() => window.review.destroy())
    expect(await page.locator('canvas').evaluate(c => [c.width,c.height])).toEqual([1,1])
  } finally { await page.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})

test('extraction queue is bounded, shared reads deduplicate, and shutdown releases queued work', async () => {
  const cache = tmpDir('lg-blueprint-queue-'), calls = [], nativeStops = []
  const { component } = require('./renderer-harness')
  const { BlueprintRevisionService: Reader } = component('electron/services/BlueprintRevisionService.ts', {
    electron: { app: { getPath: () => cache } },
    './NativeMeshService': { nativeMeshService: { stop: () => nativeStops.push(true) } },
    './NativeSceneService': { nativeSceneService: { stop() {} } },
    './BlueprintReaderWorker': { BlueprintReaderWorker: class {
      busy=false
      read() {
        this.busy=true
        return new Promise((resolve,reject)=>{
          this.current={killed:false,callback:(error,text)=>{this.busy=false;error?reject(error):resolve(text)}}
          calls.push(this.current)
        })
      }
      stop() { if(this.busy){this.current.killed=true;this.current.callback(new Error('killed'))} }
    } },
  }, { process, Buffer, __dirname: path.join(root,'electron/services') }).exports
  const reader = new Reader(helper, cache)
  const outcomes = []
  const track = promise => promise.then(value => { const result={value}; outcomes.push(result); return result }, error => { const result={error}; outcomes.push(result); return result })
  const first = track(reader.extract('queue-first', fixture))
  await expect.poll(() => calls.length).toBe(1)
  const shared = reader.extract('queue-first', fixture).catch(error => ({error}))
  const jobs = [first, ...Array.from({length:10}, (_, i) => track(reader.extract('queue-' + i, fixture)))]
  await expect.poll(() => calls.length).toBe(2)
  await expect.poll(() => reader.waiting.length).toBe(8)
  await expect.poll(() => outcomes.filter(r => r.error?.message.includes('busy')).length).toBe(1)
  calls[0].callback(null, JSON.stringify({schemaVersion:1,readerVersion:17,status:'complete',graphs:[],diagnostics:[]}), '')
  expect((await jobs[0]).value.status).toBe('complete')
  expect((await shared).status).toBe('complete')
  await expect.poll(() => calls.length).toBe(3)
  reader.stop()
  expect(nativeStops).toHaveLength(1)
  const results = await Promise.all(jobs)
  expect(results.slice(1,10).every(r => r.error)).toBe(true)
  expect(calls.slice(1).every(call => call.killed)).toBe(true)
  expect(reader.waiting).toHaveLength(0)
  expect(reader.readers.every(reader=>!reader.busy)).toBe(true)
  expect(reader.inFlight.size).toBe(0)
  expect(reader.active).toBe(0)
})


test('Content Browser previews one read-only graph and shared file actions open the exact revision', async ({ page }) => {
  const dir = tmpDir('lg-blueprint-browse-'), document = read(fixture)
  const otherGraph = document.graphs.find(g => g.name !== 'EventGraph').name
  fs.writeFileSync(path.join(dir,'stores.js'), 'export const useLockStore=fn=>{const state={locks:[]};return fn?fn(state):state}; export const useAuthStore=()=>({accounts:[],currentAccountId:null}); export const useRepoStore=fn=>fn({repoPath:"test",unrealProject:null});')
  await require('esbuild').build({ stdin: { contents: `import React from 'react'; import {createRoot} from 'react-dom/client'; import {ContentBrowserPanel} from './src/components/map/ContentBrowserPanel'; import {AssetViewerPanel} from './src/components/viewer/AssetViewerPanel'; import {BlueprintFileAction} from './src/components/shared/BlueprintFileAction'; import {useBlueprintFileMenu} from './src/lib/useBlueprintFileMenu'; import './src/index.css'; function Rows(){const menu=useBlueprintFileMenu('test');return <><button onContextMenu={e=>menu.onContextMenu(e,'Clicked.uasset')}>Locked row</button>{menu.menu}<BlueprintFileAction repoPath="test" filePath="Historical.uasset" revision={'a'.repeat(40)} onClose={()=>{}} /></>} createRoot(window.document.getElementById('root')).render(<><ContentBrowserPanel repoPath="test" onNavigate={()=>{}}/><Rows/><AssetViewerPanel/></>);`, resolveDir: root, loader: 'tsx' }, alias: { '@': path.join(root, 'src'), '@/stores/lockStore':path.join(dir,'stores.js'), '@/stores/authStore':path.join(dir,'stores.js'), '@/stores/repoStore':path.join(dir,'stores.js') }, outfile: path.join(dir, 'app.js'), bundle: true, format: 'esm' })
  const server = http.createServer((req, res) => {
    if(req.url === '/') {res.setHeader('Content-Type','text/html');res.end(`<html><link rel="stylesheet" href="/app.css"><style>html,body{margin:0;height:100%}#root{height:100%;display:flex}#root>button{position:fixed;bottom:0;left:0}#root>button+button{left:130px}</style><div id="root"></div><script>window.reads=[];window.lucidGit=new Proxy({gitLsFiles:async()=>['Ordinary.uasset','BP_Material.uasset','Readme.txt'],getRemoteUrl:async()=>null,gitBlame:async()=>[],gitFileLog:async()=>[],assetExtractMetadata:async()=>({}),assetRenderThumbnail:async()=>null,blueprintCancel:async()=>{},blueprintCompare:async(_,request)=>{window.reads.push(request);return {left:{status:'absent',ref:'ABSENT'},right:{status:'ready',ref:request.rightRef,path:request.filePath,document:request.filePath==='BP_Material.uasset'?{status:'unsupported',assetClass:'/Script/Engine.Material',graphs:[],diagnostics:['No Blueprint graph.']}:${JSON.stringify(document)}}}}},{get:(o,k)=>o[k]||(()=>Promise.resolve(null))});</script><script type="module" src="/app.js"></script></html>`);return}
    const target=req.url==='/blueprint/klee.js'?path.join(root,'public/blueprint/klee.js'):path.join(dir,req.url.slice(1))
    if(!fs.existsSync(target)){res.writeHead(404);res.end();return}res.setHeader('Content-Type',req.url.endsWith('.css')?'text/css':'text/javascript');res.end(fs.readFileSync(target))
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  const errors=[];page.on('pageerror',e=>errors.push(e.message))
  try {
    await page.setViewportSize({width:1280,height:800});await page.goto(`http://127.0.0.1:${server.address().port}`)
    await page.getByText('Ordinary.uasset',{exact:true}).click()
    await expect(page.locator('canvas')).toHaveCount(1)
    await expect.poll(()=>page.locator('canvas').evaluate(c=>c.width)).toBeGreaterThan(100)
    await expect(page.getByRole('button',{name:'Changes',exact:true})).toBeDisabled()
    expect(await page.evaluate(()=>window.reads.at(-1))).toMatchObject({filePath:'Ordinary.uasset',leftRef:'ABSENT',rightRef:'WORKING'})
    await page.getByLabel('Select function or graph').click();await page.getByRole('combobox',{name:'Blueprint graph',exact:true}).click()
    await expect(page.getByRole('option').filter({hasText:/added|removed|change/})).toHaveCount(0)
    await page.getByRole('option').filter({has:page.locator('.bp-choice-name',{hasText:otherGraph})}).click();await expect(page.locator('.bp-active-graph')).toHaveText('Viewing: ' + otherGraph)
    await page.getByRole('button',{name:'Full screen',exact:true}).click();await expect(page.getByRole('dialog')).toBeVisible()
    await page.keyboard.press('Escape');await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByRole('button',{name:'Full screen',exact:true})).toBeFocused()
    await page.getByText('BP_Material.uasset',{exact:true}).click();await expect(page.getByRole('status')).toContainText('/Script/Engine.Material')
    await expect(page.locator('canvas')).toHaveCount(0)
    await page.getByText('Readme.txt',{exact:true}).first().click();await expect(page.locator('canvas')).toHaveCount(0)
    await page.getByText('Ordinary.uasset',{exact:true}).click({button:'right'})
    await page.getByRole('button',{name:'Open Unreal asset details',exact:true}).first().click()
    await expect(page.getByRole('dialog',{name:'Read-only Unreal asset review',exact:true})).toBeVisible()
    await expect.poll(()=>page.evaluate(()=>window.reads.at(-1).filePath)).toBe('Ordinary.uasset')
    await page.getByRole('button',{name:'Close review',exact:true}).click()
    await page.getByText('Readme.txt',{exact:true}).first().click({button:'right'})
    await expect(page.getByRole('button',{name:'Open Unreal asset details',exact:true})).toHaveCount(1)
    await page.keyboard.press('Escape')
    const before=await page.evaluate(()=>window.reads.length)
    await page.getByRole('button',{name:'Locked row',exact:true}).click({button:'right'})
    expect(await page.evaluate(()=>window.reads.length)).toBe(before)
    await page.getByRole('button',{name:'Open Unreal asset details',exact:true}).last().click()
    await expect(page.getByRole('dialog',{name:'Read-only Unreal asset review',exact:true})).toBeVisible()
    await expect.poll(()=>page.evaluate(()=>window.reads.at(-1).filePath)).toBe('Clicked.uasset')
    await page.getByRole('button',{name:'Close review',exact:true}).click()
    await expect(page.getByRole('button',{name:'Locked row',exact:true})).toBeFocused()
    await page.getByRole('button',{name:'Open Unreal asset details',exact:true}).click()
    await expect.poll(()=>page.evaluate(()=>window.reads.at(-1).rightRef)).toBe('a'.repeat(40))
    await expect(page.locator('canvas')).toHaveCount(1)
    await page.keyboard.press('Escape');await expect(page.getByRole('dialog')).toHaveCount(0)
    expect(errors).toEqual([])
  } finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
})

test('stash View renders Blueprint graphs from the captured Git trees', async ({ page }) => {
  const repo = tmpDir('lg-blueprint-stash-')
  const web = tmpDir('lg-blueprint-stash-web-')
  const reader = new BlueprintRevisionService(helper, tmpDir('lg-blueprint-stash-cache-'))
  const { gitService } = require(path.join(DIST, 'services/GitService'))
  const copy = (name, source = fixture) => fs.copyFileSync(source, path.join(repo, name))
  const write = (name, contents) => fs.writeFileSync(path.join(repo, name), contents)
  git(repo, 'init', '-q')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.com')
  copy('Changed.uasset', path.join(path.dirname(fixture), 'TestMaterial.uasset'))
  copy('Old.uasset')
  copy('Removed.uasset', path.join(path.dirname(fixture), 'TestMaterial.uasset'))
  write('Notes.txt', 'before\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'base')
  copy('Changed.uasset')
  copy('Added.uasset')
  // Give the addition a distinct blob so Git pairs the exact rename unambiguously.
  fs.appendFileSync(path.join(repo, 'Added.uasset'), Buffer.from([0]))
  copy('Untracked.uasset')
  git(repo, 'add', 'Added.uasset')
  fs.mkdirSync(path.join(repo, 'Renamed'))
  git(repo, 'mv', 'Old.uasset', 'Renamed/Old.uasset')
  git(repo, 'rm', 'Removed.uasset')
  write('Notes.txt', 'stashed\n')
  await gitService.stashSave(repo, 'Blueprint edits')
  const [entry] = await gitService.stashList(repo)
  expect(entry.hash).toBe(git(repo, 'rev-parse', 'stash@{0}').trim())
  expect(entry.untrackedHash).toBe(git(repo, 'rev-parse', 'stash@{0}^3').trim())
  write('Notes.txt', 'newer stash\n')
  await gitService.stashSave(repo, 'Newer edits')
  const stashes = git(repo, 'stash', 'list')
  const index = fs.readFileSync(path.join(repo, '.git/index'))

  const reads = []
  await page.exposeFunction('stashFiles', ref => {
    expect(ref).toBe(entry.hash)
    return gitService.stashShowFiles(repo, ref)
  })
  await page.exposeFunction('stashText', (ref, file) => gitService.stashFileDiff(repo, ref, file))
  await page.exposeFunction('readBlueprint', async request => {
    const result = await reader.compare(repo, request)
    reads.push({ request, result })
    return result
  })
  await page.addInitScript(({ entry }) => {
    window.lucidGit = {
      stashList: async () => [entry],
      stashShowFiles: (_, ref) => window.stashFiles(ref),
      stashFileDiff: async (_, ref, file) => {
        const result = await window.stashText(ref, file)
        window.textDiff = result
        return result
      },
      blueprintCompare: (_, request) => window.readBlueprint(request),
      blueprintCancel: async () => {},
    }
  }, { entry })
  await require('esbuild').build({
    stdin: { contents: `
      import React from 'react'
      import { createRoot } from 'react-dom/client'
      import { StashPanel } from './src/components/changes/StashPanel'
      import './src/index.css'
      createRoot(document.getElementById('root')).render(<StashPanel repoPath="test" />)
    `, resolveDir: root, loader: 'tsx' },
    alias: { '@': path.join(root, 'src') },
    outfile: path.join(web, 'app.js'), bundle: true, format: 'esm',
  })
  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.setHeader('Content-Type', 'text/html')
      res.end('<link rel="stylesheet" href="/app.css"><div id="root"></div><script type="module" src="/app.js"></script>')
      return
    }
    const target = req.url === '/blueprint/klee.js' ? path.join(root, 'public/blueprint/klee.js') : path.join(web, req.url.slice(1))
    if (!fs.existsSync(target)) { res.writeHead(404).end(); return }
    res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'text/javascript')
    res.end(fs.readFileSync(target))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto(`http://127.0.0.1:${server.address().port}`)
    await expect(page.getByRole('button', { name: 'View', exact: true })).toBeVisible()
    expect(reads).toHaveLength(0)
    await page.getByRole('button', { name: 'View', exact: true }).click()
    const overlay = page.getByRole('dialog', { name: 'Stash changes' })
    for (const [filePath, leftRef, rightRef, oldPath] of [
      ['Changed.uasset', entry.baseHash, entry.hash],
      ['Added.uasset', 'ABSENT', entry.hash],
      ['Removed.uasset', entry.baseHash, 'ABSENT'],
      ['Renamed/Old.uasset', entry.baseHash, entry.hash, 'Old.uasset'],
      ['Untracked.uasset', 'ABSENT', entry.untrackedHash],
    ]) {
      await overlay.getByTitle(filePath, { exact: true }).click()
      await expect.poll(() => reads.at(-1)?.request.filePath).toBe(filePath)
      expect(reads.at(-1).request).toMatchObject({ filePath, leftRef, rightRef })
      expect(reads.at(-1).request.oldPath).toBe(oldPath)
      const { left, right } = reads.at(-1).result
      expect(left.status).toBe(leftRef === 'ABSENT' ? 'absent' : 'ready')
      expect(right.status).toBe(rightRef === 'ABSENT' ? 'absent' : 'ready')
      if (rightRef === 'ABSENT') {
        await expect(overlay.getByText(/− \d+ removed/).first()).toBeVisible()
      } else {
        await expect(overlay.locator('canvas').first()).toBeVisible()
      }
    }
    await overlay.getByTitle('Notes.txt', { exact: true }).click()
    await page.waitForFunction(() => window.textDiff?.newContent)
    expect(await page.evaluate(() => window.textDiff)).toMatchObject({ oldContent: 'before\n', newContent: 'stashed\n' })
    await expect(overlay.locator('canvas')).toHaveCount(0)
    expect(git(repo, 'stash', 'list')).toBe(stashes)
    expect(fs.readFileSync(path.join(repo, '.git/index'))).toEqual(index)
    expect(git(repo, 'status', '--porcelain')).toBe('')
    expect(errors).toEqual([])
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('revision stamp follows HEAD, the index and the working file without reading content', async () => {
  const repo = tmpDir('lg-blueprint-stamp-'), cache = tmpDir('lg-blueprint-stamp-cache-')
  git(repo, 'init', '-q'); git(repo, 'config', 'user.email', 'test@example.com'); git(repo, 'config', 'user.name', 'Test')
  const file = 'Asset.uasset', asset = path.join(repo, file)
  fs.writeFileSync(asset, 'one'); git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'one')
  const reader = new BlueprintRevisionService(helper, cache)
  const stamp = (leftRef, rightRef) => reader.stamp(repo, { filePath: file, leftRef, rightRef })
  const committed = await stamp('HEAD', 'WORKING')
  // A new commit changes what HEAD names, so a preview keyed on the string 'HEAD' must refresh.
  fs.writeFileSync(asset, 'two'); git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'two')
  const afterCommit = await stamp('HEAD', 'WORKING')
  expect(afterCommit).not.toBe(committed)
  expect(await stamp('HEAD', 'WORKING')).toBe(afterCommit)
  // Saving the working file changes the right side only.
  const [leftBefore, rightBefore] = afterCommit.split('|')
  fs.writeFileSync(asset, 'three')
  const [leftAfter, rightAfter] = (await stamp('HEAD', 'WORKING')).split('|')
  expect(leftAfter).toBe(leftBefore)
  expect(rightAfter).not.toBe(rightBefore)
  // Staging moves the index side without touching HEAD.
  const unstaged = await stamp('INDEX', 'WORKING')
  git(repo, 'add', '.')
  const staged = await stamp('INDEX', 'WORKING')
  expect(staged.split('|')[0]).not.toBe(unstaged.split('|')[0])
  // Unresolvable and absent sides produce a stable, distinct stamp instead of throwing.
  expect(await stamp('ABSENT', 'HEAD')).toMatch(/^absent:/)
  await expect(reader.stamp(repo, { filePath: file, leftRef: 'main', rightRef: 'HEAD' })).rejects.toThrow('Invalid Blueprint revision.')
  reader.stop()
})

test('embedded graph review keeps one header and maximizes usable canvas space', async ({ page }, testInfo) => {
  const dir = tmpDir('lg-blueprint-compact-')
  const document = read(path.join(root, 'third_party/UAssetAPI/UAssetAPI.Tests/TestAssets/TestEditorUE5_7/Blueprints/BP_FirstPersonCharacter.uasset'))
  const result = { left: { status:'ready', ref:'a'.repeat(40), path:'Content/BP_Player.uasset', document }, right:{ status:'ready', ref:'b'.repeat(40), path:'Content/BP_Player.uasset', document } }
  await require('esbuild').build({ stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';import {UnrealAssetReview} from './src/components/diff/UnrealAssetReview';import './src/index.css';createRoot(document.getElementById('root')).render(<UnrealAssetReview repoPath="test" files={[{path:'Content/BP_Player.uasset',selected:true,onSelect(){}},{path:'Other.uasset',onSelect(){window.picked=true}}]} request={{filePath:'Content/BP_Player.uasset',leftRef:'a'.repeat(40),rightRef:'b'.repeat(40)}} onFallback={()=>window.fallback=true}/>);`,resolveDir:root,loader:'tsx'},alias:{'@':path.join(root,'src')},outfile:path.join(dir,'app.js'),bundle:true,format:'esm' })
  const server=http.createServer((req,res)=>{
    if(req.url==='/'){res.setHeader('Content-Type','text/html');res.end(`<html><link rel="stylesheet" href="/app.css"><style>html,body,#root{margin:0;width:100%;height:100%;display:flex}</style><div id="root"></div><script>window.lucidGit=new Proxy({settingsGet:async()=>({performance:{previews:'auto'}}),blueprintCompare:async()=>(${JSON.stringify(result)}),blueprintCancel:async()=>{}},{get:(o,k)=>o[k]||(()=>Promise.resolve(null))})</script><script type="module" src="/app.js"></script></html>`);return}
    const file=req.url==='/blueprint/klee.js'?path.join(root,'public/blueprint/klee.js'):path.join(dir,req.url.slice(1))
    if(!fs.existsSync(file)){res.writeHead(404);res.end();return}
    res.setHeader('Content-Type',req.url.endsWith('.css')?'text/css':'text/javascript');res.end(fs.readFileSync(file))
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  const errors=[];page.on('pageerror',e=>errors.push(e.message))
  await page.addInitScript(() => {
    window.blueprintLabels = new Set()
    const drawText = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function(label, ...args) {
      window.blueprintLabels.add(label)
      return drawText.call(this, label, ...args)
    }
  })
  try {
    await page.setViewportSize({width:1280,height:900});await page.goto(`http://127.0.0.1:${server.address().port}`)
    await page.getByRole('button',{name:'Preview',exact:true}).click()
    await expect(page.locator('.uar-graph-preview')).toBeVisible()
    await expect(page.locator('.bp-pane')).toHaveCount(2)
    await expect(page.getByRole('button',{name:'Binary details',exact:true})).toHaveCount(1)
    await expect(page.getByRole('button',{name:'Full screen',exact:true})).toHaveCount(1)
    await expect(page.locator('.uar-revisions,.uar-view-tools,.bp-info,.bp-canvas-hint')).toHaveCount(0)
    await expect(page.locator('.bp-pane header').first()).toContainText('Base · aaaaaaa')
    await expect(page.locator('.bp-pane header').last()).toContainText('Selected · bbbbbbb')
    await expect(page.getByRole('combobox',{name:'Unreal asset',exact:true})).toHaveCount(1)
    await expect.poll(()=>page.locator('.bp-pane canvas').first().evaluate(c=>c.height)).toBeGreaterThan(500)
    await expect.poll(() => page.evaluate(() => window.blueprintLabels.has('Action Value X') && window.blueprintLabels.has('Axis Y'))).toBe(true)
    expect(await page.evaluate(() => [...window.blueprintLabels].some(label => label.startsWith('{"format"')))).toBe(false)
    await page.screenshot({path:testInfo.outputPath('compact-blueprint.png')})
    await page.getByRole('button',{name:'Toggle node inspector'}).click()
    await expect(page.locator('.bp-sidebar')).toBeVisible()
    await page.getByRole('button',{name:'Full screen',exact:true}).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button',{name:'Full screen',exact:true})).toBeFocused()
    await page.setViewportSize({width:560,height:800})
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true)
    await page.getByRole('combobox',{name:'Unreal asset',exact:true}).click()
    await page.getByRole('option').filter({hasText:'Other.uasset'}).click()
    expect(await page.evaluate(()=>window.picked)).toBe(true)
    expect(errors).toEqual([])
  } finally {await page.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
})
