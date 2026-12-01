const { test, expect } = require('@playwright/test')
const fs = require('node:fs'), path = require('node:path'), http = require('node:http')
const { execFileSync } = require('node:child_process')
const { DIST, git, tmpDir, cleanup } = require('./helpers')
const { BlueprintRevisionService } = require(path.join(DIST, 'services/BlueprintRevisionService'))
const root = path.resolve(__dirname, '..')
const helper = path.join(root, 'tools/BlueprintExtractor/bin/Release/net10.0')
let fixtures
test.beforeAll(() => {
  fixtures = tmpDir('lg-utility-fixtures-')
  execFileSync('dotnet', ['run', '--project', path.join(root, 'tests/blueprint-reader/ReaderTests.csproj'), '-c', 'Release', '--verbosity', 'quiet', '--', path.join(root, 'third_party/UAssetAPI/UAssetAPI.Tests/TestAssets/TestEditorAssets/TestActorBP.uasset'), fixtures], { windowsHide: true, timeout: 120000 })
})
test.afterAll(cleanup)

test('Editor Utility Blueprint classes retain graphs through revision extraction and cache reuse', async () => {
  const repo = tmpDir('lg-utility-classes-'), cache = tmpDir('lg-utility-cache-')
  git(repo, 'init', '-q')
  const reader = new BlueprintRevisionService(helper, cache)
  try {
    for (const name of ['EditorUtilityWidgetBlueprint', 'EditorUtilityBlueprint']) {
      const filePath = name + '.uasset', bytes = fs.readFileSync(path.join(fixtures, filePath))
      fs.writeFileSync(path.join(repo, filePath), bytes)
      const request = { filePath, leftRef: 'ABSENT', rightRef: 'WORKING' }
      const result = await reader.compare(repo, request)
      expect(result.right.document).toMatchObject({ assetClass: '/Script/Blutility.' + name, status: 'complete', assetReview: { family: 'blueprint' } })
      expect(result.right.document.graphs.map(graph => graph.nodes.length)).toEqual([3, 1])
      expect((await reader.compare(repo, request)).right.document.graphs).toEqual(result.right.document.graphs)
      expect(fs.readFileSync(path.join(repo, filePath))).toEqual(bytes)
    }
  } finally { reader.stop() }
})

test('Editor Utility Widget renders nodes in the shared asset preview', async ({ page }, testInfo) => {
  const source = process.env.LUCID_EDITOR_UTILITY_WIDGET || path.join(fixtures, 'EditorUtilityWidgetBlueprint.uasset')
  const bytes = fs.readFileSync(source), repo = tmpDir('lg-utility-preview-'), web = tmpDir('lg-utility-web-')
  const filePath = path.basename(source)
  git(repo, 'init', '-q'); fs.writeFileSync(path.join(repo, filePath), bytes)
  const reader = new BlueprintRevisionService(helper, tmpDir('lg-utility-preview-cache-'))
  await page.exposeFunction('readUtility', request => reader.compare(repo, request))
  await page.addInitScript(() => {
    window.lucidGit = new Proxy({ settingsGet: async () => ({ performance: { previews: 'auto' } }), blueprintCompare: (_, request) => window.readUtility(request), blueprintCancel: async () => {} }, { get: (object, key) => object[key] || (() => Promise.resolve(null)) })
  })
  await require('esbuild').build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {UnrealAssetReview} from './src/components/diff/UnrealAssetReview';import './src/index.css';createRoot(document.getElementById('root')).render(<UnrealAssetReview single repoPath="test" request={{filePath:${JSON.stringify(filePath)},leftRef:'ABSENT',rightRef:'WORKING'}} onFallback={()=>{}}/>);`, resolveDir: root, loader: 'tsx' }, alias: { '@': path.join(root, 'src') }, outfile: path.join(web, 'app.js'), bundle: true, format: 'esm' })
  const server = http.createServer((req, res) => {
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); res.end('<link rel="stylesheet" href="/app.css"><style>html,body,#root{margin:0;width:100%;height:100%;display:flex}</style><div id="root"></div><script type="module" src="/app.js"></script>'); return }
    const file = req.url === '/blueprint/klee.js' ? path.join(root, 'public/blueprint/klee.js') : path.join(web, req.url.slice(1))
    if (!fs.existsSync(file)) { res.writeHead(404).end(); return }
    res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(fs.readFileSync(file))
  })
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.goto(`http://127.0.0.1:${server.address().port}`)
    await expect(page.locator('.uar-graph-preview')).toBeVisible()
    await expect(page.locator('.bp-active-graph')).toContainText('EventGraph')
    await expect(page.getByText('No visual decoder is available', { exact: false })).toHaveCount(0)
    await expect.poll(() => page.locator('.bp-pane canvas').evaluate(canvas => canvas.height)).toBeGreaterThan(300)
    // Klee paints asynchronously; verify actual painted node pixels, not just a canvas element.
    await expect.poll(() => page.locator('.bp-pane canvas').evaluate(canvas => {
      const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
      let colored = 0
      for (let i = 0; i < pixels.length; i += 4) if (Math.max(pixels[i], pixels[i + 1], pixels[i + 2]) - Math.min(pixels[i], pixels[i + 1], pixels[i + 2]) > 50) colored++
      return colored
    })).toBeGreaterThan(100)
    await page.screenshot({ path: testInfo.outputPath('editor-utility-nodes.png') })
    expect(errors).toEqual([])
    expect(fs.readFileSync(source)).toEqual(bytes)
  } finally { await page.close(); reader.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})
