const { test, expect } = require('@playwright/test')
const fs = require('node:fs'), path = require('node:path'), http = require('node:http')
const { DIST, git, tmpDir, cleanup } = require('./helpers')
const { readLocalization } = require(path.join(DIST, 'services/LocalizationReader'))
const { previewLocalization } = require(path.join(DIST, 'services/LocalizationService'))
const root = path.resolve(__dirname, '..')
const { component } = require('./renderer-harness')
const { localizationRows } = component('src/components/viewer/LocalizationPreview.tsx').exports
const json = (translation = '日本語\nÜbersetzung') => Buffer.from(JSON.stringify({ FormatVersion: 2, Namespace: '', Subnamespaces: [{ Namespace: 'Dialogue', Children: [{ Source: { Text: 'Hello {Player}' }, Translation: { Text: translation }, Key: 'Greeting', Keys: [{ Key: 'Greeting', Path: '/Game/Text' }] }] }] }))
test.afterAll(cleanup)

test('localization comparisons preserve empty values, metadata and unknown sides without false additions', () => {
  const entry = (key, source, extra = {}) => ({ namespace: 'UI', key, source, ...extra })
  const side = entries => ({ document: { format: 'stringtable', version: 1, entries } })
  const left = side([entry('Changed', 'Before'), entry('Removed', 'Old'), entry('Empty', ''), entry('Notes', 'Same', { notes: 'Old note' })])
  const right = side([entry('Changed', 'After'), entry('Added', 'New'), entry('Empty', ''), entry('Notes', 'Same', { notes: 'New note' })])
  expect(localizationRows(left, right, true).map(row => row.status)).toEqual(['modified', 'removed', 'unchanged', 'modified', 'added'])
  expect(localizationRows({ error: 'Unavailable' }, right, true).every(row => row.status === 'unknown')).toBe(true)
  expect(localizationRows({ absent: true }, right, true).every(row => row.status === 'added')).toBe(true)
  expect(localizationRows(left, { absent: true }, true).every(row => row.status === 'removed')).toBe(true)
  expect(() => localizationRows(side([entry('Duplicate', 'one'), entry('Duplicate', 'two')]), right, true)).toThrow('ambiguous')
  const { stringTableSide } = component('src/components/diff/StringTableReview.tsx').exports
  expect(stringTableSide({ status: 'ready', document: { assetReview: { objects: [{ classPath: '/Script/Engine.StringTable', decoded: true, properties: { StringTableNamespace: 'UI', StringTableEntries: [entry('Key', 'Saved source')] } }] } } }).document.entries[0].source).toBe('Saved source')
  expect(stringTableSide({ status: 'unavailable', reason: 'Offline' })).toEqual({ error: 'Offline' })
})

function locres(version) {
  const parts = [], int = value => { const b = Buffer.alloc(4); b.writeInt32LE(value); parts.push(b) }
  const string = value => { int(-value.length - 1); parts.push(Buffer.from(value + '\0', 'utf16le')) }
  let offset
  if (version) { parts.push(Buffer.from('0e147475674a03fc4a15909dc3377f1b', 'hex'), Buffer.from([version])); offset = Buffer.alloc(8); parts.push(offset) }
  if (version >= 2) int(1)
  int(1)
  if (version >= 2) int(123)
  string('Dialogue'); int(1)
  if (version >= 2) int(456)
  string('Greeting'); int(789)
  if (version) {
    int(0); offset.writeBigInt64LE(BigInt(Buffer.concat(parts).length))
    int(1); string('日本語\nÜbersetzung'); if (version >= 2) int(1)
  } else string('日本語\nÜbersetzung')
  return Buffer.concat(parts)
}

test('manifest/archive flatten keys and preserve Unicode, placeholders, multiline and empty translations', () => {
  expect(readLocalization(json(), 'Game.manifest').entries[0]).toMatchObject({ namespace: 'Dialogue', key: 'Greeting', source: 'Hello {Player}', location: '/Game/Text' })
  expect(readLocalization(json(), 'Game.archive').entries[0].translation).toBe('日本語\nÜbersetzung')
  expect(readLocalization(json(''), 'Game.archive').entries[0].translation).toBe('')
  expect(() => readLocalization(Buffer.from('{}'), 'Game.archive')).toThrow('Not an Unreal')
})

for (const version of [0, 1, 2, 3]) test(`locres v${version} decodes strings and rejects truncation`, () => {
  const bytes = locres(version), doc = readLocalization(bytes, 'Game.locres')
  expect(doc.entries).toEqual([{ namespace: 'Dialogue', key: 'Greeting', translation: '日本語\nÜbersetzung', sourceHash: '00000315' }])
  for (const size of [0, 4, Math.floor(bytes.length / 2), bytes.length - 1]) expect(() => readLocalization(bytes.subarray(0, size), 'Game.locres')).toThrow()
})

test('locres rejects unsupported versions, corrupt offsets, indices and unbounded counts', () => {
  const future = locres(3); future[16] = 4
  expect(() => readLocalization(future, 'Game.locres')).toThrow('Unsupported')
  const offset = locres(3); offset.writeBigInt64LE(1n, 17)
  expect(() => readLocalization(offset, 'Game.locres')).toThrow('offset')
  const index = locres(3), table = Number(index.readBigInt64LE(17)); index.writeInt32LE(55, table - 4)
  expect(() => readLocalization(index, 'Game.locres')).toThrow('index')
  const count = Buffer.alloc(4); count.writeInt32LE(2147483647)
  expect(() => readLocalization(count, 'Game.locres')).toThrow('count')
})

test('real Git preview pins revisions, follows index/working edits, deduplicates requests and leaves files unchanged', async () => {
  const repo = tmpDir('lg-localization-git-'), file = 'Game.archive'
  git(repo, 'init', '-q'); git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.com')
  fs.writeFileSync(path.join(repo, file), json('Committed')); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'Localization')
  const commit = git(repo, 'rev-parse', 'HEAD').trim()
  fs.writeFileSync(path.join(repo, file), json('Staged')); git(repo, 'add', '.')
  fs.writeFileSync(path.join(repo, file), json('Working'))
  const before = git(repo, 'status', '--porcelain=v1'), work = fs.readFileSync(path.join(repo, file))
  const [a, b] = await Promise.all([previewLocalization(repo, file, commit), previewLocalization(repo, file, commit)])
  expect(a).toBe(b); expect(a.entries[0].translation).toBe('Committed')
  expect((await previewLocalization(repo, file, 'INDEX')).entries[0].translation).toBe('Staged')
  expect((await previewLocalization(repo, file, 'WORKING')).entries[0].translation).toBe('Working')
  fs.writeFileSync(path.join(repo, file), json('New working'))
  expect((await previewLocalization(repo, file, 'WORKING')).entries[0].translation).toBe('New working')
  fs.writeFileSync(path.join(repo, file), work)
  expect(git(repo, 'status', '--porcelain=v1')).toBe(before)
  expect(fs.readFileSync(path.join(repo, file))).toEqual(work)
  await expect(previewLocalization(repo, '../outside.archive', 'WORKING')).rejects.toThrow('repository-relative')
  await expect(previewLocalization(repo, file, '--all')).rejects.toThrow('revision')
  await expect(previewLocalization(repo, 'Missing.archive', 'HEAD')).rejects.toThrow('unavailable')
})

test('real local LFS objects decode for committed and pointer-only working copies without changing them', async () => {
  const repo = tmpDir('lg-localization-lfs-'), file = 'Game.locres', bytes = locres(3)
  git(repo, 'init', '-q'); git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'lfs', 'install', '--local'); git(repo, 'lfs', 'track', '*.locres')
  fs.writeFileSync(path.join(repo, file), bytes); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'Strings')
  const pointer = git(repo, 'show', 'HEAD:' + file)
  fs.writeFileSync(path.join(repo, file), pointer)
  expect((await previewLocalization(repo, file, 'HEAD')).entries[0].translation).toBe('日本語\nÜbersetzung')
  expect((await previewLocalization(repo, file, 'WORKING')).entries[0].translation).toBe('日本語\nÜbersetzung')
  expect(fs.readFileSync(path.join(repo, file), 'utf8')).toBe(pointer)
})

test('real project resources decode every language and match a known archive entry', () => {
  const base = process.env.LOCALIZATION_FIXTURE
  test.skip(!base, 'Set LOCALIZATION_FIXTURE to a local localization target directory')
  const manifest = readLocalization(fs.readFileSync(path.join(base, 'Game.manifest')), 'Game.manifest')
  expect(manifest.entries.length).toBeGreaterThan(0)
  for (const culture of ['de', 'en', 'es', 'fr', 'ja']) {
    const archive = readLocalization(fs.readFileSync(path.join(base, culture, 'Game.archive')), 'Game.archive')
    const bytes = fs.readFileSync(path.join(base, culture, 'Game.locres')), resource = readLocalization(bytes, 'Game.locres')
    const byKey = new Map(archive.entries.map(entry => [JSON.stringify([entry.namespace, entry.key]), entry.translation]))
    expect(resource.entries.length).toBeGreaterThan(0)
    // Compiled resources may be older than archives and may use native fallback
    // for empty translations. Compare a known translated key, not all entries.
    const sample = resource.entries.find(entry => entry.namespace === 'ST_CardGameplay' && entry.key === 'Tutorial.Card.BrandPassive')
    expect(sample.translation).toBe(byKey.get(JSON.stringify([sample.namespace, sample.key])))
    expect(fs.readFileSync(path.join(base, culture, 'Game.locres'))).toEqual(bytes)
  }
})

test('preview opens on demand from shared menu, searches, pages, retries, preserves revision and closes with Escape', async ({ page }) => {
  const dir = tmpDir('lg-localization-ui-')
  await require('esbuild').build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {BlueprintFileAction} from './src/components/shared/BlueprintFileAction';import {AssetViewerPanel} from './src/components/viewer/AssetViewerPanel';import {applyAppearanceSettings} from './src/lib/appearance';import './src/index.css';applyAppearanceSettings({});createRoot(document.getElementById('root')).render(<><BlueprintFileAction repoPath="repo" filePath="de/Game.archive" revision={'a'.repeat(40)} onClose={()=>{}}/><AssetViewerPanel/></>);`, resolveDir: root, loader: 'tsx' }, alias: { '@': path.join(root, 'src') }, outfile: path.join(dir, 'app.js'), bundle: true, format: 'esm' })
  const server = http.createServer((req, res) => {
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.end(`<html><link rel="stylesheet" href="/app.css"><div id="root"></div><script>window.reads=[];window.fail=true;window.lucidGit={logRendererEvent:async()=>{},localizationPreview:async(...args)=>{window.reads.push(args);if(window.fail)throw Error('Unavailable object');return {format:'archive',version:2,entries:Array.from({length:205},(_,i)=>({namespace:'Dialogue',key:'Key'+i,source:'Hello {Player} '+i,translation:i===204?'日本語 — Fähigkeiten':'Translation '+i}))}}};</script><script type="module" src="/app.js"></script></html>`) }
    res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(fs.readFileSync(path.join(dir, req.url.slice(1))))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  try {
    await page.setViewportSize({ width: 1280, height: 800 }); await page.goto(`http://127.0.0.1:${server.address().port}`)
    expect(await page.evaluate(() => window.reads)).toEqual([])
    await page.getByRole('button', { name: 'Open localization preview' }).click()
    await expect(page.getByRole('alert')).toContainText('Unavailable object')
    await page.evaluate(() => { window.fail = false }); await page.getByRole('button', { name: 'Retry', exact: true }).click()
    await expect(page.getByText('Page 1 of 3')).toBeVisible()
    expect(await page.evaluate(() => window.reads.at(-1))).toEqual(['repo', 'de/Game.archive', 'a'.repeat(40)])
    await expect(page.locator('tbody tr')).toHaveCount(100)
    await page.getByRole('button', { name: 'Next', exact: true }).click(); await expect(page.getByText('Page 2 of 3')).toBeVisible()
    await page.getByRole('textbox', { name: 'Search localization strings' }).fill('日本語')
    await expect(page.locator('tbody tr')).toHaveCount(1); await expect(page.getByText('日本語 — Fähigkeiten')).toBeVisible()
    await page.screenshot({ path: path.join(root, 'test-results/localization-preview.png') })
    await page.getByRole('textbox').fill('no match'); await expect(page.getByText('No matching strings.')).toBeVisible()
    await page.keyboard.press('Escape'); await expect(page.getByRole('dialog')).toHaveCount(0)
    expect(errors).toEqual([])
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})
