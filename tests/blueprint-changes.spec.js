const { test, expect } = require('@playwright/test')
const fs = require('node:fs'), path = require('node:path'), http = require('node:http')
const { component } = require('./renderer-harness')
const { tmpDir, cleanup } = require('./helpers')
const root = path.resolve(__dirname, '..')
const graphs = component('src/lib/blueprintGraph.ts').exports
const assets = component('src/lib/unrealAssetReview.ts').exports
const model = component('src/lib/blueprintChanges.ts', { './blueprintGraph': graphs, './unrealAssetReview': assets }).exports
const pin = (id, name, extra = {}) => ({ id, name, friendlyName: '', direction: 'input', type: { category: 'int', subcategory: 'None', object: 'None', container: 'None' }, defaultValue: '', defaultText: '', defaultObject: 'None', flags: 0, links: [], ...extra })
const node = (id, extra = {}) => ({ id, exportIndex: 1, name: 'K2Node_CallFunction_0', title: 'SetVolume', classPath: '/Script/BlueprintGraph.K2Node_CallFunction', x: 0, y: 0, width: 0, height: 0, comment: '', complete: true, properties: {}, pins: [pin('p', 'Volume')], ...extra })
const graph = (nodes, extra = {}) => ({ id: 'graph', name: 'EventGraph', path: 'BP.EventGraph', schema: '/Script/BlueprintGraph.EdGraphSchema_K2', complete: true, diagnostics: [], nodes, ...extra })
const object = (path, extra = {}) => ({ id: '', path, name: path.split('.').pop(), classPath: '/Script/BlueprintGraph.K2Node_CallFunction', outer: 'BP.EventGraph', properties: {}, decoded: true, opaqueProperties: [], opaqueHash: '', opaqueBytes: 0, diagnostics: [], ...extra })
const side = (graphs, objects = []) => ({ status: 'ready', ref: 'HEAD', document: { status: 'complete', graphs, diagnostics: [], assetClass: '/Script/Engine.Blueprint', assetReview: { objects } } })
test.afterAll(cleanup)

test('semantic change list explains node defaults and connections and avoids duplicate serialized graph rows', () => {
  const a = node('a'), b = node('b', { name: 'K2Node_CallFunction_1', title: 'PlaySound', exportIndex: 2, pins: [pin('sound', 'Target')] })
  const old = graph([a, b]), current = structuredClone(old)
  current.nodes[0].pins[0].defaultValue = '0.5'
  current.nodes[0].pins[0].links = [{ node: 'b', pin: 'sound' }]
  const result = model.blueprintChanges({ left: side([old]), right: side([current]) }, [{ key: 'raw', kind: 'modified', right: object('BP.EventGraph.K2Node_CallFunction_0'), properties: [], opaqueChanged: true }])
  expect(result.items).toHaveLength(1)
  expect(result.items[0]).toMatchObject({ title: 'Set Volume', group: 'EventGraph', category: 'logic', graphKey: 'graph', nodeId: 'a' })
  expect(result.items[0].details).toContainEqual(expect.objectContaining({ path: 'Pin Volume · Default value', before: '', after: '0.5' }))
  expect(result.items[0].details).toContainEqual(expect.objectContaining({ path: 'Pin Volume · Connections', after: ['Play Sound · Target'] }))
  expect(result.raw).toHaveLength(1)
})

test('case-insensitive pin categories and package renumbering do not become logic edits; presentation stays distinct', () => {
  const before = node('a', { pins: [pin('p', 'Class', { type: { category: 'Class', subcategory: 'None', object: 'None', container: 'None' } })] })
  const after = structuredClone(before); after.pins[0].type.category = 'class'; after.pins[0].type.subcategory = 'none'; after.exportIndex = 999
  expect(graphs.graphChanges({ left: graph([before]), right: graph([after]) })).toEqual([])
  after.x = 400
  let report = model.blueprintChanges({ left: side([graph([before])]), right: side([graph([after])]) }, [])
  expect(report.items[0]).toMatchObject({ category: 'presentation', kind: 'moved' })
  const comment = node('comment', { classPath: '/Script/UnrealEd.EdGraphNode_Comment', pins: [], properties: { CommentDepth: 1 } }), updated = structuredClone(comment)
  updated.properties.CommentDepth = 2
  report = model.blueprintChanges({ left: side([graph([comment])]), right: side([graph([updated])]) }, [])
  expect(report.items[0].category).toBe('presentation')
  after.pins[0].type.category = 'float'
  expect(graphs.graphChanges({ left: graph([before]), right: graph([after]) })[0].kind).toBe('modified')
})

test('incomplete, missing-schema and unavailable graphs remain unknown and generated data stays accessible', () => {
  const unknown = node('', { complete: false })
  const missing = object('BP.CustomGraph', { classPath: '/Script/Engine.EdGraph', properties: { Schema: '/Plugin.CustomSchema' } })
  const generated = { key: 'compiled', kind: 'unknown', right: object('BP.Generated', { classPath: '/Script/Engine.BlueprintGeneratedClass' }), properties: [], opaqueChanged: true }
  let report = model.blueprintChanges({ left: side([]), right: side([graph([unknown], { complete: false, diagnostics: ['Unparsed node tail'] })], [missing]) }, [generated])
  expect(report.items.every(item => item.category === 'unknown' || item.title === 'Graph added')).toBe(true)
  expect(report.items.find(item => item.title === 'CustomGraph').summary).toContain('CustomSchema')
  expect(report.generated).toEqual([generated]); expect(report.raw).toEqual([generated])
  report = model.blueprintChanges({ left: { status: 'unavailable', reason: 'Offline', ref: 'HEAD' }, right: side([graph([node('a')])]) }, [])
  expect(report.comparable).toBe(false); expect(report.items.every(item => item.kind === 'unknown')).toBe(true)
})

test('widget designer/default field edits retain readable before/after values and raw names', () => {
  const old = object('BP.WidgetTree.MyButton', { classPath: '/Script/UMG.Button', outer: 'BP.WidgetTree', properties: { IsEnabled: true } }), current = { ...old, properties: { IsEnabled: false } }
  const report = model.blueprintChanges({ left: side([], [old]), right: side([], [current]) })
  expect(report.items[0]).toMatchObject({ group: 'Widget designer', category: 'properties', title: 'My Button' })
  expect(report.items[0].details[0]).toMatchObject({ path: 'IsEnabled', before: true, after: false })
  expect(model.readableBlueprintName('Pin DisplayOrder_4_' + 'A'.repeat(32) + ' · DefaultValue')).toBe('Pin Display Order · Default Value')
  const editorBefore = object('BP', { classPath: '/Script/Engine.Blueprint', properties: { LastEditedDocuments: { Zoom: 1 } } })
  const editorAfter = { ...editorBefore, properties: { LastEditedDocuments: { Zoom: 2 } } }
  expect(model.blueprintChanges({ left: side([], [editorBefore]), right: side([], [editorAfter]) }).items[0]).toMatchObject({ group: 'Editor layout', category: 'presentation' })
})

for (const label of ['widget', 'cinematic']) test(`actual ${label} revision comparison groups semantic changes and focuses the selected graph/node`, async ({ page }) => {
  const base = process.env.BLUEPRINT_CHANGE_FIXTURES
  test.skip(!base, 'Set BLUEPRINT_CHANGE_FIXTURES to immutable JSON captures of the screenshot revisions')
  const documents = [0, 1].map(index => JSON.parse(fs.readFileSync(path.join(base, label + '-' + index + '.json'), 'utf8')))
  if (label === 'widget') {
    expect(documents[1].graphs.find(graph => graph.name === 'EventGraph').schema).toContain('WidgetGraphSchema')
    expect(documents[1].graphs.reduce((count, graph) => count + graph.nodes.length, 0)).toBe(232)
  }
  const result = { left: { status: 'ready', ref: 'a'.repeat(40), path: 'BP.uasset', document: documents[0] }, right: { status: 'ready', ref: 'b'.repeat(40), path: 'BP.uasset', document: documents[1] } }
  const report = model.blueprintChanges(result), logic = report.items.filter(item => item.category === 'logic')
  expect(report.raw.length).toBeGreaterThan(200); expect(logic.length).toBeGreaterThan(0); expect(logic.length).toBeLessThan(50)
  if (label === 'cinematic') expect(logic).toHaveLength(1)
  const dir = tmpDir('lg-blueprint-changes-')
  await require('esbuild').build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {UnrealAssetReview} from './src/components/diff/UnrealAssetReview';import {applyAppearanceSettings} from './src/lib/appearance';import './src/index.css';applyAppearanceSettings({});createRoot(document.getElementById('root')).render(<UnrealAssetReview repoPath="test" request={{filePath:'BP.uasset',leftRef:'HEAD',rightRef:'WORKING'}} onFallback={()=>{}}/>);`, resolveDir: root, loader: 'tsx' }, alias: { '@': path.join(root, 'src') }, outfile: path.join(dir, 'app.js'), bundle: true, format: 'esm' })
  const server = http.createServer((req, res) => {
    if (req.url === '/capture') { res.setHeader('Content-Type', 'application/json; charset=utf-8'); return res.end(JSON.stringify(result)) }
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.end(`<html><link rel="stylesheet" href="/app.css"><style>html,body,#root{margin:0;width:100%;height:100%;display:flex}</style><div id="root"></div><script>window.reads=0;window.lucidGit=new Proxy({logRendererEvent:async()=>{},blueprintCancel:async()=>{},blueprintStamp:async()=>'',blueprintCompare:async()=>{window.reads++;return(await fetch('/capture')).json()}},{get:(o,k)=>o[k]||(()=>Promise.resolve(null))});</script><script type="module" src="/app.js"></script></html>`) }
    const target = req.url === '/blueprint/klee.js' ? path.join(root, 'public/blueprint/klee.js') : path.join(dir, req.url.slice(1))
    if (!fs.existsSync(target)) { res.writeHead(404); return res.end() }
    res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(fs.readFileSync(target))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  try {
    await page.setViewportSize({ width: 1260, height: 940 }); await page.goto(`http://127.0.0.1:${server.address().port}`)
    await expect(page.locator('.bp-active-graph')).toBeVisible()
    await page.getByRole('navigation', { name: 'Unreal asset view' }).getByRole('button', { name: 'Changes', exact: true }).click()
    const changes = page.getByRole('region', { name: 'Blueprint changes' })
    await expect(changes).toBeVisible()
    await changes.getByRole('button', { name: /^Graph nodes/ }).click()
    await expect(changes.locator('.bpc-change')).toHaveCount(logic.length)
    await expect(changes.locator('.bpc-detail h3')).toHaveText(logic[0].title)
    await expect(changes.locator('.bpc-values tbody tr').first()).toBeVisible()
    await page.screenshot({ path: path.join(root, 'test-results/blueprint-' + label + '-changes.png') })
    await changes.getByRole('textbox', { name: 'Search Blueprint changes' }).fill('nothing matches')
    await expect(changes.getByText('No matching changes.')).toBeVisible()
    await changes.getByRole('textbox').fill('')
    await changes.getByRole('button', { name: 'Show node in Preview', exact: true }).click()
    await expect(page.locator('.bp-active-graph')).toHaveText('Viewing: ' + logic[0].group)
    await expect(page.locator('.bp-inspector>strong')).toBeVisible()
    await expect.poll(() => page.locator('canvas').last().evaluate(canvas => canvas.toDataURL().length)).toBeGreaterThan(10000)
    await page.getByRole('navigation', { name: 'Unreal asset view' }).getByRole('button', { name: 'Changes', exact: true }).click()
    await changes.getByRole('button', { name: /^Serialized details/ }).click()
    await expect(page.getByRole('button', { name: 'Back to Blueprint changes' })).toBeVisible()
    await page.getByRole('button', { name: 'Back to Blueprint changes' }).click()
    await expect(changes).toBeVisible()
    await page.setViewportSize({ width: 480, height: 850 })
    await expect(changes.getByRole('textbox')).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    expect(await page.evaluate(() => window.reads)).toBe(1)
    expect(errors).toEqual([])
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})
