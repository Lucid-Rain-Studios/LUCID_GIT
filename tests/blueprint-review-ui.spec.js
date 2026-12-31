// Preview and Changes behavior on a real Blueprint enlarged past one screen.
const { test, expect } = require('@playwright/test')
const fs = require('node:fs'), path = require('node:path'), http = require('node:http')
const { execFileSync } = require('node:child_process')
const { tmpDir, cleanup } = require('./helpers')
const root = path.resolve(__dirname, '..')
const clone = value => JSON.parse(JSON.stringify(value))
const id = value => value.toString(16).toUpperCase().padStart(32, '0')
const eventGraph = document => document.graphs.find(graph => graph.name === 'EventGraph')
let server, url, cases

function enlarge(document, copies) {
  const graph = eventGraph(document), source = clone(graph.nodes)
  for (let copy = 1; copy < copies; copy++) {
    const ids = new Map(source.map((node, i) => [node.id, id(0xA0000 + copy * 1000 + i)]))
    for (const original of source) {
      const node = clone(original)
      node.id = node.properties.NodeGuid = ids.get(original.id); node.name += '_c' + copy; node.exportIndex += copy * 10000
      node.x += copy % 6 * 1800; node.y += Math.floor(copy / 6) * 1500
      for (const pin of node.pins) for (const link of pin.links) { link.node = ids.get(link.node); link.nodeName += '_c' + copy }
      graph.nodes.push(node)
    }
  }
  return document
}
test.beforeAll(async () => {
  const asset = path.join(root, 'third_party/UAssetAPI/UAssetAPI.Tests/TestAssets/TestEditorUE5_7/Blueprints/BP_FirstPersonCharacter.uasset')
  const document = JSON.parse(execFileSync('dotnet', [path.join(root, 'tools/BlueprintExtractor/bin/Release/net10.0/BlueprintExtractor.dll'), asset], { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 }))
  // Large graph: one pin default, one cut wire, one node removed far to the right, three nodes nudged.
  const before = enlarge(clone(document), 24), after = clone(before), old = eventGraph(before).nodes, nodes = eventGraph(after).nodes
  const copy = number => nodes.filter(node => node.name.endsWith('_c' + number))
  copy(3).slice(0, 3).forEach(node => { node.x += 40 })
  const from = copy(8).find(node => node.pins.some(pin => pin.links.length)), pin = from.pins.find(pin => pin.links.length), link = pin.links.shift()
  const target = nodes.find(node => node.id === link.node).pins.find(entry => entry.id === link.pin); target.links = target.links.filter(entry => entry.pin !== pin.id || entry.node !== from.id)
  copy(14).flatMap(node => node.pins).find(entry => entry.direction === 'input' && entry.type.category !== 'exec' && !(entry.flags & 1)).defaultValue = '0.5'
  const removed = { ...clone(old[0]), id: id(0xF00001), name: 'FarRemoved', exportIndex: 999999, x: 30000, y: 0 }; removed.properties.NodeGuid = removed.id; removed.pins.forEach(entry => { entry.links = [] }); old.push(removed)
  // A second changed graph, so stepping has somewhere to continue.
  const aim = after.graphs.find(graph => graph.name === 'Aim').nodes.flatMap(node => node.pins).find(entry => entry.direction === 'input' && entry.type.category !== 'exec' && !(entry.flags & 1)); aim.defaultValue = '7'
  const defaults = clone(document); defaults.assetReview.objects.find(object => object.name.startsWith('Default__')).properties.MaxHealth = 250
  const added = clone(document); added.graphs.push({ ...clone(eventGraph(document)), id: id(0xE1), name: 'CalculateDamage', path: eventGraph(document).path + '_new' })
  const pair = (left, right) => ({ left: { status: 'ready', ref: 'a'.repeat(40), path: 'BP.uasset', document: left }, right: { status: 'ready', ref: 'b'.repeat(40), path: 'BP.uasset', document: right } })
  cases = { large: pair(before, after), defaults: pair(document, defaults), added: pair(document, added) }
  const dir = tmpDir('lg-blueprint-review-ui-')
  await require('esbuild').build({ stdin: { contents: "import React from 'react';import {createRoot} from 'react-dom/client';import {UnrealAssetReview} from './src/components/diff/UnrealAssetReview';import './src/index.css';createRoot(document.getElementById('root')).render(<UnrealAssetReview repoPath='test' request={{filePath:'BP.uasset',leftRef:'a'.repeat(40),rightRef:'b'.repeat(40)}} onFallback={()=>{}}/>);", resolveDir: root, loader: 'tsx' }, alias: { '@': path.join(root, 'src') }, outfile: path.join(dir, 'app.js'), bundle: true, format: 'esm' })
  // Record each canvas so a test can read its camera.
  const klee = fs.readFileSync(path.join(root, 'public/blueprint/klee.js'), 'utf8').replace(/export\s*\{\s*(\w+) as createKleeCanvas\s*\}/, 'const record=(...args)=>{const canvas=$1(...args);(window.canvases??=new Map()).set(args[0],canvas);return canvas};export{record as createKleeCanvas}')
  server = http.createServer((req, res) => {
    const { pathname, search } = new URL(req.url, 'http://localhost')
    if (pathname === '/') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.end('<html><link rel="stylesheet" href="/app.css"><style>html,body,#root{margin:0;width:100%;height:100%;display:flex}</style><div id="root"></div><script>window.lucidGit=new Proxy({blueprintCancel:async()=>{},blueprintCompare:async()=>(await fetch("/case' + search + '")).json()},{get:(o,k)=>o[k]||(()=>Promise.resolve(null))})</script><script type="module" src="/app.js"></script></html>') }
    if (pathname === '/case') { res.setHeader('Content-Type', 'application/json; charset=utf-8'); return res.end(JSON.stringify(cases[search.slice(1)])) }
    if (pathname === '/blueprint/klee.js') { res.setHeader('Content-Type', 'text/javascript; charset=utf-8'); return res.end(klee) }
    const file = path.join(dir, path.basename(pathname))
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end() }
    res.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : 'text/javascript; charset=utf-8'); res.end(fs.readFileSync(file))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); url = 'http://127.0.0.1:' + server.address().port + '/?'
})
test.afterAll(async () => { if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) } cleanup() })

let errors
test.beforeEach(async ({ page }) => { errors = []; page.on('pageerror', error => errors.push(error.message)); await page.setViewportSize({ width: 1440, height: 900 }) })
test.afterEach(() => expect(errors).toEqual([]))
const button = (page, name) => page.getByRole('button', { name, exact: true })
const position = page => page.getByLabel('Change position')
/** For each pane: its zoom, and which of the named nodes are fully inside it. */
const views = (page, ids = []) => page.evaluate(ids => [...document.querySelectorAll('.bp-pane canvas')].map(element => {
  const canvas = window.canvases.get(element), camera = canvas.getCamera(), rect = element.getBoundingClientRect(), width = rect.width / camera.zoom, height = rect.height / camera.zoom
  return { zoom: camera.zoom, visible: ids.filter(id => { const area = canvas.nodeBounds(id); return area && area.x >= camera.x - width / 2 && area.x + area.width <= camera.x + width / 2 && area.y >= camera.y - height / 2 && area.y + area.height <= camera.y + height / 2 }) }
}), ids)
const open = async (page, name) => { await page.goto(url + name); await expect.poll(() => page.evaluate(() => window.canvases?.size ?? 0)).toBeGreaterThan(0) }

test('a large graph opens on a readable logic change, and Fit covers nodes only one revision has', async ({ page }) => {
  await open(page, 'large')
  await expect.poll(async () => (await views(page)).every(view => view.zoom > .5)).toBe(true)
  await button(page, 'Fit graph').click()
  const removed = id(0xF00001)
  expect((await views(page, [removed]))[0].visible).toEqual([removed])
})

test('stepping zooms in, starts from either end and continues into the next changed graph', async ({ page }) => {
  await open(page, 'large')
  await expect(position(page)).toHaveText('4 changes')
  await button(page, 'Fit graph').click(); expect((await views(page))[0].zoom).toBeLessThan(.1)
  await button(page, 'Previous change').click()
  // Aim is listed first, so EventGraph holds steps 2 to 4 and ends with the removed node.
  await expect(position(page)).toHaveText('4 of 4')
  await expect(page.locator('.bp-change-list button').last()).toHaveAttribute('aria-pressed', 'true')
  expect((await views(page, [id(0xF00001)]))[0]).toMatchObject({ visible: [id(0xF00001)] })
  expect((await views(page))[0].zoom).toBeGreaterThan(.5)
  await button(page, 'Next change').click()
  await expect(position(page)).toHaveText('1 of 4'); await expect(page.locator('.bp-active-graph')).toHaveText('Viewing: Aim')
  await expect(page.locator('.bp-inspector')).toContainText('7')
  await button(page, 'Next change').click()
  await expect(position(page)).toHaveText('2 of 4'); await expect(page.locator('.bp-active-graph')).toHaveText('Viewing: EventGraph')
  await expect.poll(async () => (await views(page)).every(view => view.zoom > .5)).toBe(true)
})

test('layout edits stay out of the list and steps until asked for', async ({ page }) => {
  await open(page, 'large')
  await button(page, 'Toggle node inspector').click()
  await expect(page.locator('.bp-change-list button')).toHaveCount(3)
  await page.getByRole('button', { name: /^Layout \d/ }).click()
  await expect(page.locator('.bp-change-list button')).toHaveCount(6); await expect(position(page)).toHaveText('7 changes')
})

test('the inspector shows the changed field, and clicking a node opens it', async ({ page }) => {
  await open(page, 'large')
  await expect(page.locator('.bp-sidebar')).toHaveCount(0)
  const point = await page.evaluate(() => {
    const element = [...document.querySelectorAll('.bp-pane canvas')].at(-1), canvas = window.canvases.get(element), rect = element.getBoundingClientRect(), camera = canvas.getCamera()
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, camera }
  })
  const node = eventGraph(cases.large.right.document).nodes.find(entry => entry.name.endsWith('_c8') && entry.pins.length && !entry.classPath.endsWith('Comment'))
  await page.mouse.click(point.x + (node.x + 20 - point.camera.x) * point.camera.zoom, point.y + (node.y + 8 - point.camera.y) * point.camera.zoom)
  await expect(page.locator('.bp-inspector')).toBeVisible()
  await page.locator('.bp-change-list button').filter({ hasText: '0.5' }).click()
  await expect(page.locator('.bp-fields')).toContainText('0.5')
  await expect(page.getByText(/^All pins/)).toBeVisible(); await expect(page.locator('.bp-pin-values')).toBeHidden()
  await page.locator('.bp-change-list button').filter({ hasText: 'Disconnected' }).click()
  await expect(page.locator('.bp-fields')).toContainText('Not connected'); await expect(page.locator('.bp-inspector')).not.toContainText('K2Node_Event_')
})

test('hovering reveals names too small to read, and the overview moves both views', async ({ page }) => {
  await open(page, 'large'); await button(page, 'Selected').click()
  await expect(page.locator('.bp-pane')).toHaveCount(1); await button(page, 'Fit graph').click()
  const node = eventGraph(cases.large.right.document).nodes.find(entry => entry.pins.length)
  const box = await page.locator('.bp-pane canvas').boundingBox()
  const camera = () => page.evaluate(() => window.canvases.get(document.querySelector('.bp-pane canvas')).getCamera())
  let now = await camera()
  await page.mouse.move(box.x + box.width / 2 + (node.x + 40 - now.x) * now.zoom, box.y + box.height / 2 + (node.y + 30 - now.y) * now.zoom)
  await expect(page.locator('.bp-hover')).toBeVisible()
  await page.mouse.move(box.x + 2, box.y + 2); await expect(page.locator('.bp-hover')).toHaveCount(0)
  // Zoom in so the graph extends past the view, then press the overview's left edge.
  await button(page, 'Next change').click(); now = await camera()
  const canvas = await page.locator('.bp-pane canvas').boundingBox()
  await page.mouse.click(canvas.x + canvas.width - 168, canvas.y + canvas.height - 66)
  expect((await camera()).x).toBeLessThan(now.x); expect((await camera()).zoom).toBe(now.zoom)
  await button(page, 'Split').click(); await expect(page.locator('.bp-pane')).toHaveCount(2)
})

test('choosing a node the visible revision lacks brings the other revision back', async ({ page }) => {
  await open(page, 'large'); await button(page, 'Toggle node inspector').click(); await button(page, 'Selected').click()
  await expect(page.locator('.bp-pane')).toHaveCount(1)
  await page.locator('.bp-change-list button').filter({ has: page.locator('[title="Removed"]') }).click()
  await expect(page.locator('.bp-pane')).toHaveCount(2)
  await expect.poll(async () => (await views(page, [id(0xF00001)]))[0].visible).toEqual([id(0xF00001)])
})

test('a change outside the graphs is announced in Preview, and an added graph uses one pane', async ({ page }) => {
  await open(page, 'defaults')
  await expect(page.locator('.bp-outside')).toContainText('No logic changes in the graphs.')
  await button(page, '1 property change outside graphs').click()
  await expect(page.locator('.bpc-change')).toHaveCount(1); await expect(page.locator('.bpc-change')).toContainText('Max Health: default → 250')
  await open(page, 'added')
  await expect(page.locator('.bp-active-graph')).toHaveText('Viewing: CalculateDamage')
  await expect(page.locator('.bp-pane')).toHaveCount(1); await expect(page.locator('.bp-pane header')).toContainText('Added graph')
  await expect(position(page)).toHaveText('1 of 1')
})

test('Changes keeps its search and selection across Preview, and hides empty filters', async ({ page }) => {
  await open(page, 'large'); await button(page, 'Changes').click()
  await expect(page.locator('.bpc-filters button')).toHaveText([/^All changes/, /^Graph logic/, /^Layout/])
  await expect(page.locator('.bpc-change').filter({ hasText: 'Disconnected' })).toHaveCount(1)
  const colors = await page.locator('.bpc-change .bpc-kind').evaluateAll(chips => Object.fromEntries(chips.map(chip => [chip.textContent, getComputedStyle(chip).color])))
  expect(new Set([colors.Modified, colors.Removed, colors.Moved]).size).toBe(3)
  await page.getByRole('textbox', { name: 'Search Blueprint changes' }).fill('jump')
  const row = page.locator('.bpc-change').filter({ hasText: 'Removed' }); await row.click()
  await button(page, 'Show node in Preview').click()
  await expect(page.locator('.bp-inspector')).toContainText('Removed'); await expect.poll(async () => (await views(page, [id(0xF00001)]))[0].visible).toEqual([id(0xF00001)])
  await button(page, 'Changes').click()
  await expect(page.getByRole('textbox', { name: 'Search Blueprint changes' })).toHaveValue('jump'); await expect(row).toHaveAttribute('aria-pressed', 'true')
})

test('narrow windows keep the graph list in the toolbar without overflowing', async ({ page }) => {
  await page.setViewportSize({ width: 620, height: 700 }); await open(page, 'large')
  await expect(page.locator('.bp-rail')).toBeHidden()
  await page.getByLabel('Select function or graph').click()
  await page.locator('.bp-navigation li button').filter({ hasText: 'Aim' }).click()
  await expect(page.locator('.bp-active-graph')).toHaveText('Viewing: Aim')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})
