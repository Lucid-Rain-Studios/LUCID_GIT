const { test, expect } = require('@playwright/test')
const fs = require('node:fs'), path = require('node:path'), http = require('node:http')
const { execFileSync } = require('node:child_process')
const { DIST, git, tmpDir, cleanup } = require('./helpers')
const { component } = require('./renderer-harness')
const root = path.resolve(__dirname, '..')
const assetTools = component('src/lib/unrealAssetReview.ts').exports
const tools = component('src/lib/dataTableReview.ts', { './unrealAssetReview': assetTools }).exports
const row = (name, fields, extra = {}) => ({ name, fields, decoded: true, opaqueProperties: [], diagnostics: [], ...extra })
const side = rows => ({ rows })
const read = file => JSON.parse(execFileSync('dotnet', [path.join(root, 'tools/BlueprintExtractor/bin/Release/net10.0/BlueprintExtractor.dll'), file], { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 }))
test.afterAll(cleanup)

test('Data Table rows compare exact saved fields, preserve unknown values and reject duplicate names', () => {
  const left = side([row('Changed', { Empty: '', Value: 0, Array: [1], Nested: { Flag: false } }), row('Removed', { Flag: true }), row('Same', {})])
  const right = side([row('Changed', { Empty: '', Value: null, Array: [1, 2], Nested: { Flag: true } }), row('Added', { Flag: false }), row('Same', {})])
  const changes = tools.dataTableChanges(left, right)
  expect(changes.map(item => item.status)).toEqual(['modified', 'removed', 'unchanged', 'added'])
  expect(changes[0].changes.map(item => item.path)).toEqual(['Array', 'Nested.Flag', 'Value'])
  expect(tools.dataTableChanges({ rows: [], error: 'Offline' }, right).every(item => item.status === 'unknown' && !item.changes.length)).toBe(true)
  expect(tools.dataTableChanges(side([row('Raw', { Raw: 'one' }, { decoded: false, opaqueProperties: ['Raw'] })]), side([row('Raw', { Raw: 'two' })]))[0]).toMatchObject({ status: 'unknown', changes: [] })
  const document = rows => ({ status: 'ready', document: { assetReview: { objects: [{ classPath: '/Script/Engine.DataTable', decoded: true, properties: { RowStruct: '/Game/Row.Row', DataTableRows: rows } }] } } })
  expect(tools.dataTableSide(document([]))).toEqual({ rows: [], structure: '/Game/Row.Row' })
  expect(tools.dataTableSide(document([row('Same', {}), row('Same', {})])).error).toContain('duplicate')
  expect(tools.dataTableFieldLabel('Binding_2_' + 'A'.repeat(32) + '.World_4_' + 'B'.repeat(32))).toBe('Binding.World')
})

test('real Data Table rows survive revision capture and expose removal without changing source/index/worktree', async () => {
  const base = process.env.DATATABLE_FIXTURE_DIR
  test.skip(!base, 'Set DATATABLE_FIXTURE_DIR to the story Data Table directory')
  const repo = tmpDir('lg-datatable-git-'), source = path.join(base, 'DT_StoryAct01.uasset'), empty = path.join(base, 'DT_StoryAct02.uasset')
  const bytes = fs.readFileSync(source), emptyBytes = fs.readFileSync(empty)
  git(repo, 'init', '-q'); git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.com')
  fs.writeFileSync(path.join(repo, 'Table.uasset'), bytes); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'Rows')
  fs.writeFileSync(path.join(repo, 'Table.uasset'), emptyBytes); git(repo, 'add', '.')
  const index = fs.readFileSync(path.join(repo, '.git/index')), status = git(repo, 'status', '--porcelain')
  const { BlueprintRevisionService } = require(path.join(DIST, 'services/BlueprintRevisionService'))
  const reader = new BlueprintRevisionService(path.join(root, 'tools/BlueprintExtractor/bin/Release/net10.0'), tmpDir('lg-datatable-cache-'))
  try {
    const capture = await reader.compare(repo, { filePath: 'Table.uasset', leftRef: 'HEAD', rightRef: 'INDEX', requestId: 'rows' })
    const before = tools.dataTableSide(capture.left), after = tools.dataTableSide(capture.right)
    expect(before.rows).toHaveLength(4); expect(after.rows).toHaveLength(0)
    expect(before.rows.every(row => row.decoded)).toBe(true)
    expect(before.rows[0].fields).toHaveProperty('DisplayOrder_4_6150CF924071E70E7644308756DD3CE8', 10)
    expect(tools.dataTableChanges(before, after).every(row => row.status === 'removed')).toBe(true)
    expect(git(repo, 'status', '--porcelain')).toBe(status); expect(fs.readFileSync(path.join(repo, '.git/index'))).toEqual(index)
    expect(fs.readFileSync(path.join(repo, 'Table.uasset'))).toEqual(emptyBytes)
    expect(fs.readFileSync(source)).toEqual(bytes); expect(fs.readFileSync(empty)).toEqual(emptyBytes)
  } finally { reader.stop() }
})

test('normal file selection reads actual rows, fields and empty tables, and shows field-level changes', async ({ page }) => {
  const base = process.env.DATATABLE_FIXTURE_DIR
  test.skip(!base, 'Set DATATABLE_FIXTURE_DIR to the story Data Table directory')
  const dir = tmpDir('lg-datatable-browser-'), captures = {}, originals = []
  for (const file of ['DT_StoryAct01.uasset', 'DT_StoryAct02.uasset']) {
    const source = path.join(base, file), bytes = fs.readFileSync(source), copy = path.join(dir, file)
    originals.push([source, bytes]); fs.writeFileSync(copy, bytes); captures[file] = read(copy)
  }
  await require('esbuild').build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {FileDetailsSidePanel} from './src/components/shared/FileDetailsSidePanel';import {applyAppearanceSettings} from './src/lib/appearance';import './src/index.css';applyAppearanceSettings({});const root=createRoot(document.getElementById('root'));window.show=(filePath,leftRef='HEAD',rightRef='INDEX')=>root.render(<FileDetailsSidePanel key={[filePath,leftRef,rightRef].join('|')} repoPath="repo" filePath={filePath} hash={rightRef} blueprintRequest={{filePath,leftRef,rightRef}} blame={[]} blameLoading={false}/>);window.show('DT_StoryAct01.uasset');`, resolveDir: root, loader: 'tsx' }, alias: { '@': path.join(root, 'src') }, outfile: path.join(dir, 'app.js'), bundle: true, format: 'esm' })
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/capture?')) {
      const args = new URL(req.url, 'http://localhost').searchParams, doc = structuredClone(captures[args.get('file')])
      if (args.get('change') === 'true') {
        const rows = doc.assetReview.objects.find(object => object.properties.DataTableRows).properties.DataTableRows
        rows[0].fields[Object.keys(rows[0].fields).find(key => key.startsWith('DisplayOrder_'))] = 999
        rows.splice(1, 1); rows.push(row('Added.StoryRow', { Visible: true }))
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8'); return res.end(JSON.stringify(doc))
    }
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.end(`<html><link rel="stylesheet" href="/app.css"><style>html,body,#root{margin:0;width:100%;height:100%;display:flex}</style><div id="root"></div><script>
      window.change=false;window.fail=false;window.reads=[];async function capture(file,change){return (await fetch('/capture?file='+file+'&change='+change)).json()}
      window.lucidGit=new Proxy({logRendererEvent:async()=>{},blueprintCancel:async()=>{},blueprintStamp:async()=>'',blueprintCompare:async(repo,request)=>{window.reads.push(request);return {left:window.fail?{status:'unavailable',reason:'Offline revision',ref:request.leftRef}:request.leftRef==='ABSENT'?{status:'absent',ref:'ABSENT'}:{status:'ready',ref:request.leftRef,document:await capture(request.filePath,false)},right:request.rightRef==='ABSENT'?{status:'absent',ref:'ABSENT'}:{status:'ready',ref:request.rightRef,document:await capture(request.filePath,window.change)}}}},{get:(object,key)=>object[key]||(()=>Promise.resolve(null))});
      </script><script type="module" src="/app.js"></script></html>`) }
    const target = req.url === '/blueprint/klee.js' ? path.join(root, 'public/blueprint/klee.js') : path.join(dir, req.url.slice(1))
    if (!fs.existsSync(target)) { res.writeHead(404); return res.end() }
    res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(fs.readFileSync(target))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  try {
    await page.setViewportSize({ width: 1200, height: 850 }); await page.goto(`http://127.0.0.1:${server.address().port}`)
    await expect(page.getByRole('region', { name: 'Data Table review' })).toBeVisible()
    await expect(page.getByRole('navigation', { name: 'Data Table rows' }).getByRole('button')).toHaveCount(4)
    await expect(page.getByRole('cell', { name: 'DisplayOrder', exact: true })).toBeVisible()
    await expect(page.getByRole('cell', { name: '10', exact: true })).toBeVisible()
    await page.getByLabel('Search Data Table rows').fill('ShopUnlock')
    await expect(page.getByRole('navigation').getByRole('button')).toHaveCount(1)
    await page.getByLabel('Search Data Table rows').fill('')
    await page.screenshot({ path: path.join(root, 'test-results/data-table-contents.png') })
    await page.getByRole('button', { name: 'Changes', exact: true }).click(); await expect(page.getByText('No changes in decoded rows. Open Contents to read the saved rows.')).toBeVisible()
    await page.evaluate(() => { window.change = true; window.show('DT_StoryAct01.uasset', 'INDEX', 'WORKING') })
    await page.getByRole('button', { name: 'Changes', exact: true }).click()
    await expect(page.getByLabel('Data Table change counts')).toContainText('1 modified')
    await expect(page.getByRole('cell', { name: '999', exact: true })).toBeVisible()
    await page.screenshot({ path: path.join(root, 'test-results/data-table-changes.png') })
    await page.evaluate(() => { window.change = false; window.show('DT_StoryAct02.uasset') })
    await expect(page.getByText('This revision contains no serialized rows.')).toBeVisible()
    await page.evaluate(() => { window.fail = true; window.show('DT_StoryAct01.uasset', 'HEAD', 'WORKING') })
    await page.getByRole('button', { name: 'Changes', exact: true }).click()
    await expect(page.getByRole('alert')).toContainText('Offline revision')
    await expect(page.getByLabel('Data Table change counts')).toHaveCount(0)
    expect(errors).toEqual([])
    for (const [source, bytes] of originals) expect(fs.readFileSync(source)).toEqual(bytes)
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})
