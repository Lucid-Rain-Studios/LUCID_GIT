const { test, expect } = require('@playwright/test')
const fs = require('node:fs'), path = require('node:path'), http = require('node:http'), Module = require('node:module'), { spawnSync } = require('node:child_process')
const { DIST, git, tmpDir, cleanup, previewAsset, chooseOption } = require('./helpers')
const root = path.resolve(__dirname, '..'), helper = path.join(root, 'tools/BlueprintExtractor/bin/Release/net10.0')
const { playbackRig, playbackClip, poseAt, advance } = (() => {
  const module = { exports: {} }
  new Function('module', 'exports', require('esbuild').buildSync({ entryPoints: [path.join(root, 'src/lib/animationPlayback.ts')], bundle: true, write: false, format: 'cjs', platform: 'node' }).outputFiles[0].text)(module, module.exports)
  return module.exports
})()
test.afterAll(cleanup)

const pack = (Type, values) => Buffer.from(new Type(values).buffer).toString('base64'), floats = values => pack(Float32Array, values)
const pose = (x, y, z, degrees = 0) => [x, y, z, 0, 0, Math.sin(degrees * Math.PI / 360), Math.cos(degrees * Math.PI / 360), 1, 1, 1]
// A root, an arm that turns around it, a hand, and a helper bone that shapes nothing.
const bones = { bones: ['root', 'arm', 'hand', 'ik_target'], parents: [-1, 0, 1, 0], rest: floats([...pose(0, 0, 0), ...pose(0, 0, 50), ...pose(100, 0, 0), ...pose(900, 0, 0)]) }
const geometry = { vertexCount: 4, triangleCount: 2, sourceTriangles: 9000, positions: floats([0, 0, 30, 0, 0, 70, 120, 0, 70, 120, 0, 30]), indices: pack(Int32Array, [0, 1, 2, 0, 2, 3]),
  joints: pack(Uint16Array, [1, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0]), weights: floats([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]) }
const rig = { skeleton: '/Game/SK_Arm', mesh: 'SKM_Arm', meshPackage: '/Game/SKM_Arm', reason: null, ...bones, geometry }
const clip = (turns, more = {}) => ({ rig: 0, frames: turns.length, frameRate: 10, seconds: (turns.length - 1) / 10, rateScale: 1, unknownBones: 0, additive: false, bones: [1], samples: turns.map((_, index) => index), poses: floats(turns.flatMap(turn => pose(0, 0, 50, turn))), ...more })
const turnOf = (out, bone) => Math.atan2(out[bone * 10 + 5], out[bone * 10 + 6]) * 360 / Math.PI

test('poses blend between saved frames, turn the short way and keep bones without keys at rest', () => {
  const ready = playbackRig(rig), out = new Float32Array(40)
  expect(ready.shown).toEqual([true, true, true, false]); expect(playbackRig({ ...rig, geometry: undefined }).shown).toEqual([true, true, true, true])
  const plain = playbackClip(clip([0, 40, 80]))
  expect(turnOf(poseAt(ready, plain, .05, out), 1)).toBeCloseTo(20, 1); expect([...out.slice(20, 23)]).toEqual([100, 0, 0])
  // Before the start and after the end the clip holds still.
  expect(turnOf(poseAt(ready, plain, -5, out), 1)).toBeCloseTo(0, 3); expect(turnOf(poseAt(ready, plain, 99, out), 1)).toBeCloseTo(80, 3)
  // The same rotation with every sign flipped must not spin the bone around.
  const flipped = playbackClip(clip([10, 30])); for (let i = 13; i < 17; i++) flipped.poses[i] *= -1
  poseAt(ready, flipped, .05, out); expect(Math.abs(turnOf(out, 1))).toBeCloseTo(20, 1); expect(Math.hypot(...out.slice(13, 17))).toBeCloseTo(1, 5)
  // Long clips keep fewer frames, and the ones between are blended by time.
  const sparse = playbackClip(clip([0, 80, 90], { frames: 10, seconds: .9, samples: [0, 8, 9] }))
  expect(turnOf(poseAt(ready, sparse, .4, out), 1)).toBeCloseTo(40, 1); expect(turnOf(poseAt(ready, sparse, .85, out), 1)).toBeCloseTo(85, 1)
  const still = playbackClip(clip([30])); expect(turnOf(poseAt(ready, still, 3, out), 1)).toBeCloseTo(30, 3)
})

test('time loops, stops at the end without looping and survives clips without length', () => {
  expect(advance(.9, .3, 1, true).time).toBeCloseTo(.2, 6); expect(advance(.1, -.3, 1, true).time).toBeCloseTo(.8, 6); expect(advance(.5, 7, 1, true).time).toBeCloseTo(.5, 6)
  expect(advance(.9, .3, 1, false)).toEqual({ time: 1, ended: true }); expect(advance(.1, -.3, 1, false)).toEqual({ time: 0, ended: true }); expect(advance(0, 1, 0, true)).toEqual({ time: 0, ended: true })
})

test('the reader refuses what is not an animation and keeps working', () => {
  const dir = tmpDir('lg-animation-bad-'), file = path.join(dir, 'A.uasset'); fs.writeFileSync(file, 'not a package')
  const ask = (id, extra) => JSON.stringify({ id, geometry: 'animation', file, mounts: { '/Game/': dir }, ...extra })
  const run = spawnSync('dotnet', [path.join(helper, 'BlueprintExtractor.dll'), '--worker'], { input: [ask('1', { before: file, after: file }), ask('2', {})].join('\n') + '\n', encoding: 'utf8', timeout: 20000 })
  const replies = run.stdout.trim().split('\n').map(line => JSON.parse(line)); expect(replies.map(reply => reply.id)).toEqual(['1', '2'])
  for (const side of ['left', 'right']) expect(replies[0].error ?? replies[0].document[side].reason).toBeTruthy()
})

test('each revision is captured for playback, absence is not an error and copies are removed', async () => {
  const load = Module._load, home = tmpDir('lg-animation-home-')
  Module._load = function (name, ...rest) { return name === 'electron' ? { app: { isPackaged: false, getPath: () => home } } : load.call(this, name, ...rest) }
  let service, reader
  try {
    const { BlueprintRevisionService } = require(path.join(DIST, 'services/BlueprintRevisionService'))
    reader = require(path.join(DIST, 'services/FastGeometryService')).fastGeometryService; service = new BlueprintRevisionService(helper, path.join(home, 'cache'))
  } finally { Module._load = load }
  const repo = fs.realpathSync(tmpDir('lg-animation-repo-')), file = 'Content/A.uasset', full = path.join(repo, file), animation = reader.animation, calls = []
  const commit = message => { git(repo, 'add', '-A'); git(repo, 'commit', '-m', message); return git(repo, 'rev-parse', 'HEAD').toString().trim() }
  fs.mkdirSync(path.dirname(full)); git(repo, 'init'); git(repo, 'config', 'user.name', 'T'); git(repo, 'config', 'user.email', 't@example.com')
  fs.writeFileSync(path.join(repo, 'note.txt'), 'x'); const none = commit('none'); fs.writeFileSync(full, 'first'); const first = commit('first'); fs.writeFileSync(full, 'second')
  const read = item => item && fs.readFileSync(item, 'utf8')
  reader.animation = async (_repo, name, clips) => { calls.push({ name, before: read(clips.before), after: read(clips.after) }); return { schemaVersion: 1, left: null, right: null, rigs: [] } }
  // The document itself is not under test: these files are not packages.
  service.extract = async () => ({ schemaVersion: 1, graphs: [] })
  try {
    const request = { filePath: file, leftRef: first, rightRef: 'WORKING' }
    await service.animation(repo, request); expect(calls.pop()).toEqual({ name: file, before: 'first', after: 'second' })
    await service.animation(repo, { ...request, leftRef: none }); expect(calls.pop()).toEqual({ name: file, before: undefined, after: 'second' })
    await expect(service.animation(repo, { ...request, leftRef: none, rightRef: none })).rejects.toThrow('absent in both'); expect(calls).toEqual([])
    await expect(service.animation(repo, { ...request, leftRef: '--output=x' })).rejects.toThrow('Invalid Blueprint revision'); await expect(service.animation(repo, { ...request, filePath: '../A.uasset' })).rejects.toThrow()
    const stopped = new AbortController(); stopped.abort(); await expect(service.animation(repo, request, stopped.signal)).rejects.toThrow(); expect(calls).toEqual([])
    expect(fs.readdirSync(path.join(home, 'cache')).filter(name => name.startsWith('animation-read'))).toEqual([])
  } finally { reader.animation = animation; service.stop(); reader.stopping = false }
})

/** Opens the review on an animation whose playback data is `reply`, a JavaScript expression. */
async function review(page, reply, { left = true, assetClass = 'AnimSequence', meshes = 'null' } = {}) {
  const sequence = { id: '', name: 'A_Wave', path: 'A_Wave', outer: 'None', classPath: '/Script/Engine.' + assetClass, properties: { SequenceLength: 1 }, references: [], decoded: true, opaqueProperties: [], opaqueBytes: 0, opaqueHash: '', diagnostics: [] }
  const side = ref => ({ status: 'ready', ref, path: 'Content/A_Wave.uasset', contentHash: ref, documentKey: ref, document: { schemaVersion: 1, readerVersion: 19, packagePath: 'x', engineVersion: '5.8.0', assetClass: '/Script/Engine.' + assetClass, status: 'unsupported', diagnostics: [], graphs: [], assetReview: { family: 'animation-sequence', objects: [sequence], packages: [], coverage: [], cooked: false } } })
  const comparison = { left: left ? side('HEAD') : { status: 'absent', ref: 'HEAD', path: 'Content/A_Wave.uasset' }, right: side('WORKING') }, dir = tmpDir('lg-animation-page-')
  await require('esbuild').build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {UnrealAssetReview} from './src/components/diff/UnrealAssetReview';import './src/index.css';createRoot(document.getElementById('root')).render(<UnrealAssetReview repoPath="test" request={{filePath:'Content/A_Wave.uasset',leftRef:'HEAD',rightRef:'WORKING'}}/>)`, resolveDir: root, loader: 'tsx' }, outfile: path.join(dir, 'app.js'), bundle: true, format: 'iife', jsx: 'automatic', alias: { '@': path.join(root, 'src') }, loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl' }, define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' }, external: ['/blueprint/klee.js'] })
  const bridge = `window.asked=[];window.cancelled=[];window.draws=0;for(const type of [WebGL2RenderingContext])for(const name of ['drawElements','drawArrays']){const real=type.prototype[name];type.prototype[name]=function(...args){window.draws++;return real.apply(this,args)}}
    window.lucidGit={log:async()=>[],logRendererEvent:async()=>{},blueprintCancel:async id=>{window.cancelled.push(id)},blueprintStamp:async()=>'',blueprintCompare:async()=>(${JSON.stringify(comparison)}),animationReview:async(repo,request)=>{window.asked.push(request);return ${reply}},animationMeshes:async(repo,request)=>{(window.searched??=[]).push(request);return ${meshes}}}`
  const server = http.createServer((req, res) => {
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); return res.end(`<html data-theme="dark"><link rel="stylesheet" href="/app.css"><style>html,body,#root{margin:0;width:100%;height:100%;display:flex}</style><div id="root"></div><script>${bridge}</script><script src="/app.js"></script></html>`) }
    res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(previewAsset(dir, req.url))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  await page.setViewportSize({ width: 1000, height: 760 }); await page.goto(`http://127.0.0.1:${server.address().port}`)
  return () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) })
}
const watch = page => { const errors = []; page.on('pageerror', error => errors.push(error.message)); return errors }
const answer = (left, right, rigs = [rig]) => JSON.stringify({ schemaVersion: 1, left, right, rigs })

test('an animation plays at once, and every control does what it says', async ({ page }, testInfo) => {
  const errors = watch(page), close = await review(page, answer(clip(Array.from({ length: 11 }, (_, i) => i * 3)), clip(Array.from({ length: 21 }, (_, i) => i * 6), { rateScale: 2, unknownBones: 1 })))
  try {
    const view = page.locator('.uar-animation'), canvas = view.locator('canvas'), button = name => page.getByRole('button', { name, exact: true }), frame = async () => Number(await canvas.getAttribute('data-frame')), time = view.getByLabel('Animation time')
    await expect(canvas).toHaveAttribute('data-ready', 'true'); await expect(button('Pause')).toBeVisible()
    const from = await frame(); await expect.poll(frame).not.toBe(from)
    await expect(view).toContainText('Shown on SKM_Arm, simplified.'); await expect(view).toContainText('Before runs 1.00 s, After 2.00 s.'); await expect(view).toContainText('saved rate of 2×'); await expect(view).toContainText('1 animated bone is not in this skeleton')
    await button('Pause').click(); await expect(button('Play')).toBeVisible()
    // Paused means idle: nothing is drawn until something changes.
    await page.waitForTimeout(150); const draws = await page.evaluate(() => window.draws); await page.waitForTimeout(300); expect(await page.evaluate(() => window.draws)).toBe(draws)
    const picture = async () => (await canvas.screenshot()).toString('base64'), set = value => time.fill(String(value))
    await set(0); expect(await frame()).toBe(0); const start = await picture(); await set(1.5); expect(await frame()).toBe(15); await expect(view).toContainText('1.50 / 2.00 s · frame 15 / 20'); await expect.poll(async () => await picture() !== start).toBe(true)
    await button('Next frame').click(); expect(await frame()).toBe(16); await button('Previous frame').click(); await button('Previous frame').click(); expect(await frame()).toBe(14)
    // The same moment in the other revision. The shorter one ends earlier.
    await set(.5); const after = await picture(); await canvas.press('b'); await expect(button('Before')).toHaveAttribute('aria-pressed', 'true'); expect(await frame()).toBe(5); await expect.poll(async () => await picture() !== after).toBe(true); await expect(view).toContainText('/ 1.00 s')
    await canvas.press('.'); expect(await frame()).toBe(6); await canvas.press(','); expect(await frame()).toBe(5); await canvas.press('b'); await expect(button('After')).toHaveAttribute('aria-pressed', 'true')
    for (const name of ['Mesh', 'Skeleton']) { const both = await picture(); await button(name).click(); await expect(button(name)).toHaveAttribute('aria-pressed', 'false'); await expect.poll(async () => await picture() !== both).toBe(true); await button(name).click() }
    // Without looping it stops at the end, and Play starts over.
    await button('Loop').click(); await set(1.9); await canvas.press(' '); await expect(button('Play')).toBeVisible(); expect(await frame()).toBe(20)
    await button('0.25×').click(); await button('Play').click(); await expect.poll(frame).toBeLessThan(8); await button('Pause').click()
    await page.screenshot({ path: testInfo.outputPath('playback.png') })
    // Saved timing stays one choice away, and coming back needs no second read.
    await chooseOption(page, 'Preview mode', 'Timing'); await expect(canvas).toHaveCount(0); await chooseOption(page, 'Preview mode', 'Playback'); await expect(canvas).toHaveAttribute('data-ready', 'true')
    const asked = await page.evaluate(() => window.asked); expect(asked).toHaveLength(1); expect(asked[0]).toMatchObject({ filePath: 'Content/A_Wave.uasset', leftRef: 'HEAD', rightRef: 'WORKING' }); expect(asked[0].requestId).toBeTruthy(); expect(errors).toEqual([])
  } finally { await close() }
})

test('a moving body stays in view while it travels', async ({ page }) => {
  const errors = watch(page), far = { ...clip([0, 0, 0]), bones: [0], poses: floats([...pose(0, 0, 0), ...pose(5000, 0, 0), ...pose(10000, 0, 0)]) }, close = await review(page, answer(null, far), { left: false })
  try {
    const canvas = page.locator('.uar-animation canvas'), button = name => page.getByRole('button', { name, exact: true }); await expect(canvas).toHaveAttribute('data-ready', 'true'); await button('Pause').click(); await button('Skeleton').click()
    const filled = async () => page.evaluate(async data => {
      const image = new Image(); image.src = 'data:image/png;base64,' + data; await image.decode(); const flat = document.createElement('canvas'); flat.width = image.width; flat.height = image.height; const context = flat.getContext('2d'); context.drawImage(image, 0, 0)
      const pixels = context.getImageData(flat.width / 4, flat.height / 4, flat.width / 2, flat.height / 2).data; let bright = 0; for (let i = 0; i < pixels.length; i += 4) if (pixels[i] > 60) bright++; return bright
    }, (await canvas.screenshot()).toString('base64'))
    const time = page.getByLabel('Animation time'); await time.fill('0'); await page.waitForTimeout(100); const near = await filled(); expect(near).toBeGreaterThan(2000)
    await time.fill('0.2'); await page.waitForTimeout(100); expect(Math.abs(await filled() - near) / near).toBeLessThan(.2)
    await button('Follow').click(); await time.fill('0'); await page.waitForTimeout(100); expect(await filled()).toBeLessThan(near / 2); expect(errors).toEqual([])
  } finally { await close() }
})

test('a skeleton without a readable mesh still plays, and an unreadable revision says why', async ({ page }) => {
  const errors = watch(page), close = await review(page, answer({ reason: 'This animation has damaged bone keys.' }, clip([0, 30, 60]), [{ ...bones, skeleton: 'SK_Arm', mesh: null, reason: 'No skeletal mesh uses this skeleton.' }]))
  try {
    const view = page.locator('.uar-animation'), button = name => page.getByRole('button', { name, exact: true }); await expect(view.locator('canvas')).toHaveAttribute('data-ready', 'true')
    await expect(view).toContainText('Skeleton only. No skeletal mesh uses this skeleton.'); await expect(button('Mesh')).toBeDisabled()
    await button('Before').click(); await expect(view).toContainText('This revision cannot be played: This animation has damaged bone keys.'); await expect(button('Play')).toHaveCount(0); await expect(button('Pause')).toBeDisabled()
    await button('After').click(); await expect(view).toContainText('Skeleton only.'); expect(errors).toEqual([])
  } finally { await close() }
})

test('the view is framed by the first revision that can be played', async ({ page }) => {
  const errors = watch(page), close = await review(page, answer(clip([0, 30, 60]), { reason: 'Damaged.' }))
  try {
    const canvas = page.locator('.uar-animation canvas'), button = name => page.getByRole('button', { name, exact: true }), picture = async () => (await canvas.screenshot()).toString('base64')
    await expect(page.locator('.uar-animation')).toContainText('This revision cannot be played: Damaged.'); await button('Before').click(); await button('Pause').click(); await page.getByLabel('Animation time').fill('0'); await page.waitForTimeout(100)
    const shown = await picture(); await button('Fit animation').click(); await page.waitForTimeout(100); await canvas.focus(); await page.mouse.move(0, 0)
    await button('Mesh').click(); await expect.poll(async () => await picture() !== shown).toBe(true); await button('Mesh').click(); await button('Fit animation').focus(); await expect.poll(async () => await picture() === shown).toBe(true); expect(errors).toEqual([])
  } finally { await close() }
})

test('the saved timing is shown with a reason when nothing can be played, and only sequences are asked for', async ({ page }) => {
  const errors = watch(page); let close = await review(page, answer({ reason: 'x' }, { reason: 'This animation has no readable bone keys.' }, []))
  try {
    await expect(page.getByText('Playback is not available for this animation: This animation has no readable bone keys.')).toBeVisible(); await expect(page.locator('.uar-animation')).toHaveCount(0)
    await expect(page.getByRole('combobox', { name: 'Preview mode' })).toContainText('Timing')
  } finally { await close() }
  close = await review(page, '(()=>{throw new Error("Animation read timed out")})()')
  try { await expect(page.getByText('Animation read timed out')).toBeVisible() } finally { await close() }
  close = await review(page, 'null', { assetClass: 'AnimMontage' })
  try { await expect(page.getByRole('navigation', { name: 'Unreal asset view' })).toBeVisible(); await page.waitForTimeout(200); expect(await page.evaluate(() => window.asked)).toEqual([]); await expect(page.locator('.uar-animation')).toHaveCount(0); expect(errors).toEqual([]) } finally { await close() }
})

test('leaving before the keys are read cancels the read', async ({ page }) => {
  const errors = watch(page), close = await review(page, 'new Promise(()=>{})')
  try {
    await expect(page.getByText('Reading bone keys…')).toBeVisible(); await page.getByRole('button', { name: /^Changes/ }).click()
    const id = await page.evaluate(() => window.asked[0].requestId); await expect.poll(() => page.evaluate(() => window.cancelled)).toContain(id); expect(errors).toEqual([])
  } finally { await close() }
})

test('another mesh can be chosen, keeps time and view, and is remembered for the skeleton', async ({ page }) => {
  const errors = watch(page), tall = { ...rig, mesh: 'SKM_Tall', meshPackage: '/Game/Kit/SKM_Tall', geometry: { ...geometry, positions: floats([0, 0, 0, 0, 0, 100, 120, 0, 100, 120, 0, 0]) } }
  const turns = clip([0, 20, 40, 60]), reply = `(request.meshes?.['/Game/SK_Arm']?${answer(turns, turns, [tall])}:${answer(turns, turns)})`
  // The search comes in slices: the first has one mesh, the second is complete.
  const meshes = `(window.searched.length<2?{schemaVersion:1,complete:false,checked:10,total:1200,meshes:[{package:'/Game/SKM_Arm',skeleton:'/Game/SK_Arm'}]}:await new Promise(done=>setTimeout(()=>done({schemaVersion:1,complete:true,checked:1200,total:1200,meshes:[{package:'/Game/SKM_Arm',skeleton:'/Game/SK_Arm'},{package:'/Game/Kit/SKM_Tall',skeleton:'/Game/SK_Arm'}]}),300)))`
  const close = await review(page, reply, { meshes })
  try {
    const view = page.locator('.uar-animation'), canvas = view.locator('canvas'), button = name => page.getByRole('button', { name, exact: true }), menu = page.locator('.uar-menu').filter({ has: page.locator('summary[title^="Choose the mesh"]') }), list = page.getByRole('group', { name: 'Meshes for this skeleton' }), asked = () => page.evaluate(() => window.asked)
    await expect(canvas).toHaveAttribute('data-ready', 'true'); await button('Pause').click(); await page.getByLabel('Animation time').fill('0.2'); expect((await asked())[0].meshes).toEqual({}); expect(await page.evaluate(() => window.searched)).toBeUndefined()
    await canvas.hover(); await page.mouse.wheel(0, 300); await page.waitForTimeout(150); const before = (await canvas.screenshot()).toString('base64')
    await expect(menu.locator('summary')).toHaveText('SKM_Arm'); await menu.locator('summary').click()
    await expect(menu).toContainText('Searching… 10 of 1,200 files'); await expect(menu).toContainText('2 meshes use this skeleton'); await expect(list.getByRole('button')).toHaveText([/^Automatic/, /^SKM_Arm.*shown now/, /^SKM_Tall/]); await expect(list.getByRole('button', { name: /Automatic/ })).toHaveAttribute('aria-pressed', 'true')
    await list.getByRole('button', { name: /SKM_Tall/ }).click(); await expect(menu.locator('summary')).toHaveText('SKM_Tall'); await expect(list).toHaveCount(0); await expect(canvas).toHaveAttribute('data-ready', 'true'); await expect(view).toContainText('Shown on SKM_Tall')
    expect((await asked()).at(-1).meshes).toEqual({ '/Game/SK_Arm': '/Game/Kit/SKM_Tall' }); await expect(view).toContainText('0.20 / 0.30 s · frame 2 / 3'); await expect(button('Play')).toBeVisible()
    // Going back to the first mesh gives the very same picture: time and camera never moved.
    await page.reload(); await expect(menu.locator('summary')).toHaveText('SKM_Tall'); expect((await asked())[0].meshes).toEqual({ '/Game/SK_Arm': '/Game/Kit/SKM_Tall' })
    await expect(canvas).toHaveAttribute('data-ready', 'true'); await button('Pause').click(); await page.getByLabel('Animation time').fill('0.2'); await canvas.hover(); await page.mouse.wheel(0, 300); await page.waitForTimeout(150); const moved = (await canvas.screenshot()).toString('base64'); expect(moved).not.toBe(before)
    const choose = async name => { await menu.locator('summary').click(); await list.getByRole('button', { name }).click(); await page.waitForTimeout(250) }
    await choose(/Automatic/); await expect(menu.locator('summary')).toHaveText('SKM_Arm'); expect((await asked()).at(-1).meshes).toEqual({}); await choose(/SKM_Tall/); await expect(menu.locator('summary')).toHaveText('SKM_Tall'); await canvas.hover(); await page.waitForTimeout(100)
    expect((await canvas.screenshot()).toString('base64')).toBe(moved); expect(errors).toEqual([])
  } finally { await close() }
})

test('a long mesh list can be searched by name or folder', async ({ page }) => {
  const list = count => `({schemaVersion:1,complete:true,checked:50,total:50,meshes:Array.from({length:${count}},(_,i)=>({package:(i%2?'/Game/Knights/':'/Game/Pilgrims/')+'SKM_Body_'+i,skeleton:'/Game/SK_Arm'}))})`, errors = watch(page)
  const rows = page.getByRole('group', { name: 'Meshes for this skeleton' }).getByRole('button'), search = page.getByLabel('Filter meshes'), summary = page.locator('summary[title^="Choose the mesh"]'), panel = page.locator('.uar-menu[open]')
  // The mesh shown now is listed too, so seven found make eight: short enough to read.
  let close = await review(page, answer(clip([0, 30]), clip([0, 30])), { meshes: list(7) })
  try { await summary.click(); await expect(rows).toHaveCount(9); await expect(search).toHaveCount(0) } finally { await close() }
  close = await review(page, answer(clip([0, 30]), clip([0, 30])), { meshes: list(40) })
  try {
    await summary.click(); await expect(rows).toHaveCount(42); await search.fill('knights'); await expect(rows).toHaveCount(21); await expect(panel).toContainText('20 of 41 meshes match')
    await search.fill(' BODY_17 '); await expect(rows).toHaveText([/^Automatic/, /^SKM_Body_17/]); await search.fill('dragon'); await expect(rows).toHaveText([/^Automatic/]); await expect(panel).toContainText('0 of 41 meshes match')
    // Letters typed here must not reach the playback shortcuts.
    await search.fill(''); await search.pressSequentially('b f.'); await expect(search).toHaveValue('b f.'); await expect(page.getByRole('button', { name: 'After', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await search.fill('body_17'); await rows.nth(1).click(); await expect.poll(() => page.evaluate(() => window.asked.at(-1).meshes)).toEqual({ '/Game/SK_Arm': '/Game/Knights/SKM_Body_17' }); expect(errors).toEqual([])
  } finally { await close() }
})

test('closing the mesh list stops the search', async ({ page }) => {
  const errors = watch(page), close = await review(page, answer(clip([0, 30]), clip([0, 30])), { meshes: 'await new Promise(()=>{})' })
  try {
    const summary = page.locator('summary[title^="Choose the mesh"]'); await page.setViewportSize({ width: 440, height: 760 }); await summary.click(); await expect(page.getByText('Looking for meshes that use this skeleton…')).toBeVisible()
    // In a narrow pane the whole list stays visible.
    const box = await page.locator('.uar-menu[open] .uar-menu-panel').boundingBox(); expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(440)
    await summary.press('Escape')
    const id = await page.evaluate(() => window.searched[0].requestId); await expect.poll(() => page.evaluate(() => window.cancelled)).toContain(id); expect(await page.evaluate(() => window.searched.length)).toBe(1); expect(errors).toEqual([])
  } finally { await close() }
})

test('meshes are found by the skeleton in their header, in slices, and only changed files are read again', () => {
  const dir = tmpDir('lg-mesh-search-'), index = path.join(dir, 'index.txt'), content = path.join(dir, 'Content'), put = (name, bytes) => { const file = path.join(content, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes) }
  const int = value => { const bytes = Buffer.alloc(4); bytes.writeInt32LE(value); return bytes }, text = value => Buffer.concat([int(value.length + 1), Buffer.from(value + '\0', 'latin1')])
  // Name table first, then the asset registry data: path, class, number of tags, tags.
  const asset = (type, skeleton, pad = 0) => Buffer.concat([Buffer.from('c1832a9e', 'hex'), text('SkeletalMesh'), int(99), Buffer.alloc(pad, 1), text('Thing'), text(type), int(2), text('Triangles'), text('12'), text('Skeleton'), text(skeleton), Buffer.alloc(64)])
  const mine = "/Script/Engine.Skeleton'/Game/Rig/SK_Arm.SK_Arm'"
  put('Rig/SK_Arm.uasset', asset('/Script/Engine.Skeleton', mine)); put('Rig/SKM_Arm.uasset', asset('/Script/Engine.SkeletalMesh', mine)); put('Old/Body.uasset', asset('SkeletalMesh', "Skeleton'/Game/Rig/SK_Arm.SK_Arm'")); put('Far/Deep.uasset', asset('/Script/Engine.SkeletalMesh', mine, 200000))
  put('Other.uasset', asset('/Script/Engine.SkeletalMesh', "/Script/Engine.Skeleton'/Game/SK_Else.SK_Else'")); put('Clip.uasset', asset('/Script/Engine.AnimSequence', mine)); put('Pointer.uasset', 'version https://git-lfs.github.com/spec/v1'); put('__ExternalActors__/Lost.uasset', asset('/Script/Engine.SkeletalMesh', mine)); put('Cut.uasset', asset('/Script/Engine.SkeletalMesh', mine).subarray(0, 60))
  const find = (seconds = 5) => { const run = spawnSync('dotnet', [path.join(helper, 'BlueprintExtractor.dll'), '--worker'], { input: JSON.stringify({ id: '1', geometry: 'animation-meshes', skeletons: ['/Game/Rig/SK_Arm'], roots: [content], index, seconds, mounts: { '/Game/': content } }) + '\n', encoding: 'utf8', timeout: 20000 }); const reply = JSON.parse(run.stdout); expect(reply.error).toBeUndefined(); return reply.document }
  const first = find(); expect(first).toMatchObject({ complete: true, checked: 8, total: 8 }); expect(first.meshes.map(item => item.package)).toEqual(['/Game/Old/Body', '/Game/Far/Deep', '/Game/Rig/SKM_Arm'])
  // Believe the index for files that did not change, and nothing else.
  fs.writeFileSync(index, fs.readFileSync(index, 'utf8').split(/\r?\n/).filter(line => line && !line.includes('SKM_Arm')).map(line => line.includes('Clip.uasset') ? line.replace('||', '|/Game/Rig/SK_Arm|') : line).join('\n')); fs.rmSync(path.join(content, 'Old/Body.uasset'))
  expect(find().meshes.map(item => item.package)).toEqual(['/Game/Clip', '/Game/Far/Deep', '/Game/Rig/SKM_Arm']); put('Clip.uasset', 'changed'); expect(find().meshes.map(item => item.package)).toEqual(['/Game/Far/Deep', '/Game/Rig/SKM_Arm'])
  fs.writeFileSync(index, 'broken\n|||'); expect(find()).toMatchObject({ complete: true, checked: 7 }); expect(fs.readdirSync(dir).sort()).toEqual(['Content', 'index.txt'])
})

// A sequence inside an Unreal project, with its skeleton and a skeletal mesh next to it.
test('a real sequence plays on its mesh with sound weights and poses and without changing bytes', async () => {
  const file = process.env.UNREAL_REVIEW_PLAYBACK; test.skip(!file, 'Set a real animation sequence inside an Unreal project')
  const project = file.slice(0, file.replaceAll('\\', '/').indexOf('/Content/')), bytes = fs.readFileSync(file), { fastGeometryService } = require(path.join(DIST, 'services/FastGeometryService'))
  const reply = await fastGeometryService.animation(project, file.slice(project.length + 1), { after: file }); fastGeometryService.stop(); expect(reply.left).toBe(null); expect(reply.right.reason).toBeUndefined()
  const ready = playbackRig(reply.rigs[reply.right.rig]), moving = playbackClip(reply.right), out = new Float32Array(ready.rest.length)
  expect(ready.geometry.triangles).toBeGreaterThan(0); expect(ready.geometry.triangles).toBeLessThanOrEqual(60000); expect(moving.poses.every(Number.isFinite)).toBe(true); expect(moving.poses).toHaveLength(moving.samples.length * moving.bones.length * 10)
  let off = 0; for (let i = 0; i < ready.geometry.weights.length; i += 4) off = Math.max(off, Math.abs(ready.geometry.weights[i] + ready.geometry.weights[i + 1] + ready.geometry.weights[i + 2] + ready.geometry.weights[i + 3] - 1))
  expect(off).toBeLessThan(.001); expect(Math.max(...new Set(ready.geometry.joints))).toBeLessThan(ready.bones.length)
  for (const part of [0, .5, 1]) { poseAt(ready, moving, moving.seconds * part, out); for (const bone of moving.bones) expect(Math.hypot(...out.slice(bone * 10 + 3, bone * 10 + 7))).toBeCloseTo(1, 4) }
  expect(fs.readFileSync(file).equals(bytes)).toBe(true)
})

// More than 100,000 bone keys: listing them all would exceed what a review may wait for.
test('a long real sequence lists a fingerprint for each bone instead of every key', () => {
  const file = process.env.UNREAL_REVIEW_LONG_PLAYBACK; test.skip(!file, 'Set a real animation sequence with more than 100,000 bone keys')
  const run = spawnSync('dotnet', [path.join(helper, 'BlueprintExtractor.dll'), file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 25000 }), { assetReview } = JSON.parse(run.stdout)
  const tracks = assetReview.objects.find(item => item.classPath.endsWith('.MovieSceneControlRigParameterSection')).properties.TransformParameterNamesAndCurves
  expect(run.stdout.length).toBeLessThan(5_000_000); expect(tracks.length).toBeGreaterThan(10); expect(tracks[0].ParameterName).toBeTruthy(); expect(tracks.some(track => track['Rotation[0]'].Keys > 100)).toBe(true)
  expect(tracks[0]['Rotation[0]'].Fingerprint).toMatch(/^[0-9A-F]{16}$/); expect(assetReview.coverage.some(line => line.includes('too many bone keys'))).toBe(true)
})
