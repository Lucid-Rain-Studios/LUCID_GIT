const { test, expect } = require('@playwright/test')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const esbuild = require('esbuild')
const { tmpDir, cleanup } = require('./helpers')
const root = path.join(__dirname, '..')
let server, origin

// Real panel, store and dialogs in a browser; only the main process is replaced.
test.beforeAll(async () => {
  const dir = tmpDir('lock-selection-')
  await esbuild.build({ stdin: { contents: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {LockedFilesPanel} from './src/components/locks/LockedFilesPanel';
    import {GlobalDialogs} from './src/components/ui/GlobalDialogs';
    import {useAuthStore} from './src/stores/authStore';import {useLockStore} from './src/stores/lockStore';
    import {useRepoStore} from './src/stores/repoStore';import './src/index.css';
    useRepoStore.setState({repoPath:'repo'});
    useAuthStore.setState({accounts:[{userId:'me',login:'me'}],currentAccountId:'me',isAdmin:()=>true});
    const lock=(file,name)=>({id:file,path:file,owner:{login:name.toLowerCase(),name},lockedAt:new Date().toISOString()});
    useLockStore.setState({locks:[lock('A1.txt','Alice'),lock('A2.uasset','Alice'),lock('B1.txt','Bob'),lock('B2.uasset','Bob'),lock('B3.txt','Bob'),lock('Mine.txt','Me')]
      .concat({...lock('Predicted.txt','Carol'),prOverlay:{number:7}})});
    createRoot(document.getElementById('root')).render(<><LockedFilesPanel repoPath="repo"/><GlobalDialogs/></>);
  `, loader: 'tsx', resolveDir: root }, alias: { '@': path.join(root, 'src') }, outfile: path.join(dir, 'app.js'), bundle: true, format: 'esm' })
  server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.setHeader('Content-Type', 'text/html')
      return res.end(`<link rel="stylesheet" href="/app.css"><style>html,body,#root{margin:0;width:100%;height:100%;display:flex}</style><div id="root"></div><script>
        window.unlocks=[];window.lucidGit=new Proxy({
          unlockFiles:async(repo,targets)=>{window.unlocks.push(targets.map(t=>t.filePath));return {unlocked:targets.map(t=>t.filePath),failed:[]}},
          unlockFile:async(repo,file)=>{window.unlocks.push([file])}},{get:(o,k)=>o[k]||(()=>Promise.resolve(null))});
        </script><script type="module" src="/app.js"></script>`)
    }
    if (!['/app.js', '/app.css'].includes(req.url)) return res.writeHead(404).end()
    res.setHeader('Content-Type', req.url.endsWith('.js') ? 'text/javascript' : 'text/css')
    res.end(fs.readFileSync(path.join(dir, req.url.slice(1))))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = 'http://127.0.0.1:' + server.address().port
})
test.afterAll(async () => { await new Promise(resolve => server.close(resolve)); cleanup() })

const errors = []
test.beforeEach(async ({ page }) => {
  errors.length = 0
  page.on('pageerror', e => errors.push(e.message))
  await page.goto(origin)
  await page.getByRole('button', { name: /Team Locks/ }).click()
})
test.afterEach(() => expect(errors).toEqual([]))

const owner = (page, name) => page.locator('[data-row-focus][aria-expanded]').filter({ has: page.getByText(name, { exact: true }) })
const row = (page, file) => page.getByRole('group').filter({ has: page.getByText(file, { exact: true }) })
const box = (page, file) => page.getByRole('checkbox', { name: 'Select ' + file, exact: true })
const unlocks = page => page.evaluate(() => window.unlocks)

test('right-click on an unselected row acts on that row, never on the earlier selection', async ({ page }) => {
  await owner(page, 'Alice').click(); await owner(page, 'Bob').click()
  // A text file and an Unreal asset open different menus.
  for (const [selected, clicked, who] of [['A1.txt', 'B1.txt', 'Bob'], ['B1.txt', 'A2.uasset', 'Alice']]) {
    await row(page, selected).click()
    await row(page, clicked).click({ button: 'right' })
    await expect(box(page, selected)).not.toBeChecked()
    await expect(box(page, clicked)).toBeChecked()
    await expect(page.getByRole('button', { name: /^Force unlock/ })).toHaveText(`Force unlock 1 file (${who} 1)…`)
    expect(await unlocks(page)).toEqual([])
    await page.getByRole('button', { name: /^Force unlock/ }).click()
    await expect(page.getByText(`${clicked} (${who})`)).toBeVisible()
    await expect(page.getByText(`${selected} (`)).toHaveCount(0)
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  }
  expect(await unlocks(page)).toEqual([])
})

test('right-click inside a selection keeps it, and the confirmation names every owner and file', async ({ page }) => {
  await owner(page, 'Alice').click(); await owner(page, 'Bob').click()
  await box(page, 'A1.txt').click(); await box(page, 'B1.txt').click(); await box(page, 'B3.txt').click()
  await row(page, 'B1.txt').click({ button: 'right' })
  await page.getByRole('button', { name: 'Force unlock 3 files (Alice 1, Bob 2)…', exact: true }).click()
  const detail = page.getByText('Owners: Alice 1, Bob 2', { exact: false })
  for (const text of ['A1.txt (Alice)', 'B1.txt (Bob)', 'B3.txt (Bob)']) await expect(detail).toContainText(text)
  await page.getByLabel('Force unlock selected files').getByRole('button', { name: 'Force Unlock', exact: true }).click()
  await expect.poll(() => unlocks(page)).toEqual([['A1.txt', 'B1.txt', 'B3.txt']])
})

test('rows that cannot be unlocked, owner headers and empty space offer no unlock', async ({ page }) => {
  await owner(page, 'Alice').click()
  await owner(page, 'Carol · PR #7').click()
  await row(page, 'A1.txt').click()
  const unlock = page.getByRole('button', { name: /^(Force unlock|Unlock) \d/ })
  await row(page, 'Predicted.txt').click({ button: 'right' })
  await expect(unlock).toHaveCount(0)
  await owner(page, 'Bob').click({ button: 'right' })
  await expect(unlock).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Select only Bob', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Select only Bob', exact: true }).click()
  await expect(page.getByText('3 selected · Bob 3 · 3 in collapsed groups', { exact: false })).toBeVisible()
  const list = await page.locator('[data-index]').last().evaluate(el => { const r = el.parentElement.parentElement.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.bottom - 6 } })
  await page.mouse.click(list.x, list.y, { button: 'right' })
  await expect(unlock).toHaveCount(0)
  expect(await unlocks(page)).toEqual([])
})

test('selections in collapsed groups stay visible as counts and can be dropped or replaced', async ({ page }) => {
  await page.getByRole('checkbox', { name: 'Select all locks of Bob' }).click()
  await page.getByRole('checkbox', { name: 'Select all locks of Alice' }).click()
  await expect(page.getByText('5 selected · Alice 2, Bob 3 · 5 in collapsed groups', { exact: false })).toBeVisible()
  await expect(owner(page, 'Bob')).toContainText('3 selected')
  fs.mkdirSync(path.join(root, 'audit/evidence/lock-selection'), { recursive: true })
  await page.screenshot({ path: path.join(root, 'audit/evidence/lock-selection/owners.png') })
  await owner(page, 'Alice').getByRole('button', { name: 'Select only this owner' }).click()
  await expect(page.getByText('2 selected · Alice 2 · 2 in collapsed groups', { exact: false })).toBeVisible()
  await expect(owner(page, 'Alice')).toHaveAttribute('aria-expanded', 'false')
  await expect(owner(page, 'Alice').getByRole('button', { name: 'Select only this owner' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Unlock Selected', exact: true }).click()
  await expect(page.getByText('Owners: Alice 2', { exact: false })).not.toContainText('Bob')
  await page.waitForTimeout(400) // the dialog fades in
  await page.screenshot({ path: path.join(root, 'audit/evidence/lock-selection/confirm.png') })
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await page.getByRole('button', { name: 'Clear selection', exact: true }).click()
  await expect(page.getByText('0 selected', { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Unlock Selected', exact: true })).toBeDisabled()
})

test('a Shift range does not start from a row chosen before the owner scope changed', async ({ page }) => {
  await owner(page, 'Alice').click(); await owner(page, 'Bob').click()
  await row(page, 'A1.txt').click()
  await owner(page, 'Bob').getByRole('button', { name: 'Select only this owner' }).click()
  await row(page, 'B3.txt').click({ modifiers: ['Shift'] })
  await expect(box(page, 'A1.txt')).not.toBeChecked()
  await expect(box(page, 'A2.uasset')).not.toBeChecked()
  await expect(box(page, 'B3.txt')).toBeChecked()
})

test('my own files unlock from the menu without being called a force unlock', async ({ page }) => {
  await page.getByRole('button', { name: /My Locks/ }).click()
  await row(page, 'Mine.txt').click({ button: 'right' })
  await page.getByRole('button', { name: 'Unlock 1 file', exact: true }).click()
  await expect.poll(() => unlocks(page)).toEqual([['Mine.txt']])
})
