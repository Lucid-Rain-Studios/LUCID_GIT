const { test, expect } = require('@playwright/test')
const fs = require('node:fs'), path = require('node:path'), http = require('node:http')
const { execFileSync } = require('node:child_process')
const { tmpDir, cleanup } = require('./helpers')
const { readLocalization } = require('../dist-electron/services/LocalizationReader')
const root = path.resolve(__dirname, '..')
test.afterAll(cleanup)

test('normal file selection shows real String Tables, archives and resources as readable revision tables', async ({ page }) => {
  const tableBase = process.env.STRINGTABLE_FIXTURE_DIR, localizationBase = process.env.LOCALIZATION_FIXTURE
  test.skip(!tableBase || !localizationBase, 'Set STRINGTABLE_FIXTURE_DIR and LOCALIZATION_FIXTURE for real localization acceptance')
  const dir = tmpDir('lg-localization-selection-'), captures = {}, originals = []
  for (const file of ['ST_FirstPerson.uasset', 'ST_Menu.uasset']) {
    const source = path.join(tableBase, file), bytes = fs.readFileSync(source), copy = path.join(dir, file)
    originals.push([source, bytes]); fs.writeFileSync(copy, bytes)
    const doc = JSON.parse(execFileSync('dotnet', [path.join(root, 'tools/BlueprintExtractor/bin/Release/net10.0/BlueprintExtractor.dll'), copy], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true }))
    const table = doc.assetReview.objects.find(object => object.classPath === '/Script/Engine.StringTable')
    expect(table.decoded).toBe(true); expect(table.opaqueBytes).toBe(0); expect(table.properties.StringTableEntries.length).toBeGreaterThan(50)
    captures[file] = doc
  }
  for (const file of ['Game.manifest', 'en/Game.archive', 'de/Game.locres']) {
    const source = path.join(localizationBase, file), bytes = fs.readFileSync(source)
    originals.push([source, bytes]); captures[file] = readLocalization(bytes, file)
  }
  await require('esbuild').build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {FileDetailsSidePanel} from './src/components/shared/FileDetailsSidePanel';import {applyAppearanceSettings} from './src/lib/appearance';import './src/index.css';applyAppearanceSettings({});const root=createRoot(document.getElementById('root'));window.show=(filePath,leftRef='HEAD',rightRef='INDEX',oldPath)=>root.render(<FileDetailsSidePanel key={[filePath,leftRef,rightRef,oldPath].join('|')} repoPath="repo" filePath={filePath} hash={rightRef} blueprintRequest={{filePath,leftRef,rightRef,oldPath}} blame={[]} blameLoading={false}/>);window.show('ST_FirstPerson.uasset');`, resolveDir: root, loader: 'tsx' }, alias: { '@': path.join(root, 'src') }, outfile: path.join(dir, 'app.js'), bundle: true, format: 'esm' })
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/capture?')) {
      const query = new URL(req.url, 'http://localhost').searchParams, file = query.get('file'), ref = query.get('ref')
      const data = structuredClone(captures[file === 'Old.archive' ? 'en/Game.archive' : file])
      if (query.get('change') === 'true') {
        const entries = data.assetReview.objects.find(object => object.classPath === '/Script/Engine.StringTable').properties.StringTableEntries
        entries[0].source = 'Changed source 日本語'; entries.splice(1, 1); entries.push({ key: 'Added.Key', source: 'Added string', notes: '', metadata: {} })
      }
      if (ref === 'BAD') { res.writeHead(500); return res.end('Unavailable revision') }
      res.setHeader('Content-Type', 'application/json; charset=utf-8'); return res.end(JSON.stringify(data))
    }
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.end(`<html><link rel="stylesheet" href="/app.css"><style>html,body,#root{margin:0;width:100%;height:100%;display:flex}</style><div id="root"></div><script>
      window.reads=[];window.textReads=0;window.change=false;
      async function capture(file,ref,change=false){const response=await fetch('/capture?file='+encodeURIComponent(file)+'&ref='+ref+'&change='+change);if(!response.ok)throw Error('Unavailable revision');return response.json()}
      window.lucidGit=new Proxy({logRendererEvent:async()=>{},blueprintCancel:async()=>{},blueprintStamp:async()=>'',
        blueprintCompare:async(repo,request)=>{window.reads.push(request);return {left:request.leftRef==='ABSENT'?{ref:'ABSENT',status:'absent'}:{status:'ready',ref:request.leftRef,path:request.filePath,document:await capture(request.filePath,request.leftRef)},right:request.rightRef==='ABSENT'?{ref:'ABSENT',status:'absent'}:{status:'ready',ref:request.rightRef,path:request.filePath,document:await capture(request.filePath,request.rightRef,window.change)}}},
        localizationPreview:async(repo,file,ref)=>{window.reads.push([file,ref]);return capture(file,ref)},diff:async()=>{window.textReads++;throw Error('Raw bytes must not render')}
      },{get:(object,key)=>object[key]||(()=>Promise.resolve(null))});</script><script type="module" src="/app.js"></script></html>`) }
    if (req.url === '/favicon.ico') { res.writeHead(404); return res.end() }
    const target = req.url === '/blueprint/klee.js' ? path.join(root, 'public/blueprint/klee.js') : path.join(dir, req.url.slice(1))
    if (!fs.existsSync(target)) { res.writeHead(404); return res.end() }
    res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(fs.readFileSync(target))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  try {
    await page.setViewportSize({ width: 1100, height: 850 }); await page.goto(`http://127.0.0.1:${server.address().port}`)
    await expect(page.getByRole('region', { name: 'Localization preview' })).toContainText('Saving')
    await expect(page.getByLabel('Localization change counts')).toContainText('90 unchanged')
    await page.evaluate(() => { window.change = true; window.show('ST_Menu.uasset') })
    await expect(page.getByLabel('Localization change counts')).toContainText('1 modified')
    await page.getByLabel('Changes only').check(); await expect(page.locator('tbody tr')).toHaveCount(3)
    await expect(page.getByText('Changed source 日本語')).toBeVisible()
    await page.screenshot({ path: path.join(root, 'test-results/string-table-changes.png') })
    for (const file of ['Game.manifest', 'en/Game.archive', 'de/Game.locres']) {
      await page.evaluate(file => window.show(file, 'INDEX', 'WORKING'), file)
      await expect(page.getByRole('region', { name: 'Localization preview' })).toContainText('Working copy')
      await expect(page.locator('tbody tr')).toHaveCount(100)
      await expect(page.getByRole('alert')).toHaveCount(0)
      expect(await page.evaluate(() => window.reads.slice(-2))).toEqual([[file, 'INDEX'], [file, 'WORKING']])
      await page.getByLabel('Search localization strings').fill('Tutorial.Card.BrandPassive')
      await expect(page.locator('tbody tr')).toHaveCount(1)
      if (file.endsWith('.locres')) await expect(page.locator('tbody')).toContainText('Fähigkeiten')
    }
    await page.screenshot({ path: path.join(root, 'test-results/localization-selection.png') })
    await page.evaluate(() => window.show('en/Game.archive', 'ABSENT', 'INDEX'))
    await expect(page.getByLabel('Localization change counts')).toContainText('added')
    await page.evaluate(() => window.show('en/Game.archive', 'INDEX', 'ABSENT'))
    await expect(page.getByLabel('Localization change counts')).toContainText('removed')
    await page.evaluate(() => window.show('en/Game.archive', 'BAD', 'INDEX', 'Old.archive'))
    await expect(page.getByRole('alert')).toContainText('Unavailable revision')
    await expect(page.getByLabel('Localization change counts')).toHaveCount(0)
    expect(await page.evaluate(() => window.reads.slice(-2))).toEqual([['Old.archive', 'BAD'], ['en/Game.archive', 'INDEX']])
    expect(errors).toEqual([]); expect(await page.evaluate(() => window.textReads)).toBe(0)
    for (const [source, bytes] of originals) expect(fs.readFileSync(source)).toEqual(bytes)
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})
