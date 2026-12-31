// Long lists in a real browser: few elements, every row reachable, and nothing
// a user started in a row is lost when that row scrolls away.
const { test, expect, chromium } = require('@playwright/test')
const fs = require('fs'), http = require('http'), path = require('path')
const { tmpDir, cleanup } = require('./helpers')
const root = path.resolve(__dirname, '..')
let browser, server, page, errors

test.beforeAll(async () => {
  const dir = tmpDir('virtual-lists-')
  await require('esbuild').build({ stdin: { contents: `
    import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
    import {FileTree} from './src/components/changes/FileTree';import {LockedFilesPanel} from './src/components/locks/LockedFilesPanel';
    import {useRepoStore} from './src/stores/repoStore';import {useAuthStore} from './src/stores/authStore';import {useLockStore} from './src/stores/lockStore';import './src/index.css';
    useRepoStore.setState({repoPath:'repo',currentBranch:'main'});useAuthStore.setState({accounts:[{userId:'me',login:'me'}],currentAccountId:'me',isAdmin:()=>false});
    const pad=i=>String(i).padStart(5,'0');
    window.make=(count,offset=0)=>Array.from({length:count},(_,i)=>({path:'Content/Set'+pad(Math.floor((i+offset)/50))+'/F'+pad(i+offset)+'.uasset',staged:false,indexStatus:' ',workingStatus:'M'}));
    function Changes(){const [files,setFiles]=useState(()=>window.make(6000));const [picked,setPicked]=useState(new Set());window.setFiles=setFiles;window.picked=picked;
      return <div style={{height:600,width:420,display:'flex',flexDirection:'column'}}><FileTree files={files} repoPath="repo" locks={[]} currentUserName="me" selectedPath={null} onSelect={()=>{}} onRefresh={()=>{}} deferredStagePaths={picked} onSetDeferredStagePaths={paths=>setPicked(new Set(paths))} onToggleDeferredStagePath={p=>setPicked(prev=>{const next=new Set(prev);next.has(p)?next.delete(p):next.add(p);return next})}/></div>}
    const mount=createRoot(document.getElementById('root'));
    window.showChanges=()=>mount.render(<Changes key={Math.random()}/>);
    window.showLocks=()=>{useLockStore.setState({locks:window.make(4000).map((f,i)=>({id:'L'+i,path:f.path,owner:{login:i<3000?'me':i%2?'ann':'bob',name:i<3000?'me':i%2?'Ann':'Bob'},lockedAt:new Date().toISOString()}))});
      mount.render(<div style={{height:700,width:900,display:'flex',flexDirection:'column'}}><LockedFilesPanel repoPath="repo"/></div>)};
  `, loader: 'tsx', resolveDir: root }, alias: { '@': path.join(root, 'src') }, define: { __APP_VERSION__: '"test"' }, outfile: path.join(dir, 'app.js'), bundle: true, format: 'esm' })
  server = http.createServer((req, res) => {
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); return res.end(`<link rel="stylesheet" href="/app.css"><style>html,body{margin:0}</style><div id="root"></div><script>
      window.lucidGit=new Proxy({mergeInProgress:async()=>false,pausedOperation:async()=>null},{get:(o,k)=>o[k]||(()=>Promise.resolve(null))});</script><script type="module" src="/app.js"></script>`) }
    if (!['/app.js', '/app.css'].includes(req.url)) return res.writeHead(404).end()
    res.setHeader('Content-Type', req.url.endsWith('.js') ? 'text/javascript' : 'text/css'); res.end(fs.readFileSync(path.join(dir, req.url.slice(1))))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
  browser = await chromium.launch(fs.existsSync(chrome) ? { executablePath: chrome } : {})
})
test.beforeEach(async () => {
  page = await browser.newPage(); errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto('http://127.0.0.1:' + server.address().port)
})
test.afterEach(async () => { expect(errors).toEqual([]); await page.close() })
test.afterAll(async () => { await browser?.close(); await new Promise(resolve => server ? server.close(resolve) : resolve()); cleanup() })

const rows = () => page.locator('[data-index]')
const scrollTo = position => page.evaluate(async where => {
  const list = document.querySelector('[data-index]').parentElement.parentElement
  list.scrollTop = where === 'end' ? list.scrollHeight : where
  await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 30)))
}, position)

test('Changes mounts only nearby rows, reaches every file and keeps ticks that scrolled away', async () => {
  await page.evaluate(() => window.showChanges())
  await expect(page.getByText('F00000.uasset', { exact: true })).toBeVisible()
  expect(await rows().count()).toBeLessThan(60)
  await page.getByText('F00001.uasset', { exact: true }).locator('xpath=ancestor::*[@data-index]').getByRole('checkbox').click()
  expect(await page.evaluate(() => [...window.picked])).toEqual(['Content/Set00000/F00001.uasset'])
  await scrollTo('end')
  await expect(page.getByText('F05999.uasset', { exact: true })).toBeVisible()
  // The ticked row still has keyboard focus, so it stays; once focus leaves, it goes.
  await expect(page.getByText('F00001.uasset', { exact: true })).toHaveCount(1)
  await page.evaluate(() => document.activeElement.blur())
  await scrollTo(5000); await scrollTo('end')
  await expect(page.getByText('F00001.uasset', { exact: true })).toHaveCount(0)
  expect(await rows().count()).toBeLessThan(60)
  await scrollTo(0)
  await expect(page.getByText('F00001.uasset', { exact: true }).locator('xpath=ancestor::*[@data-index]').getByRole('checkbox')).toHaveAttribute('aria-checked', 'true')

  // Every file appears exactly once on the way down, without gaps or overlaps.
  const walk = await page.evaluate(async () => {
    const list = document.querySelector('[data-index]').parentElement.parentElement, seen = new Set(); let overlap = 0
    for (let top = 0; ; top += list.clientHeight * 0.8) {
      list.scrollTop = top; await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)))
      const boxes = [...document.querySelectorAll('[data-index]')].map(row => row.getBoundingClientRect())
      for (let i = 1; i < boxes.length; i++) if (Math.abs(boxes[i].top - boxes[i - 1].bottom) > 1) overlap++
      for (const name of list.textContent.match(/F\d{5}\.uasset/g) ?? []) seen.add(name)
      if (top >= list.scrollHeight - list.clientHeight) return { seen: seen.size, overlap }
    }
  })
  expect(walk).toEqual({ seen: 6000, overlap: 0 })
})

test('an open file menu survives scrolling and list updates, and acts on its own file', async () => {
  await page.evaluate(() => window.showChanges())
  await page.getByText('F00003.uasset', { exact: true }).click({ button: 'right' })
  const item = page.getByText('Copy relative path')
  await expect(item).toBeVisible()
  const before = await item.boundingBox()
  await scrollTo('end')
  await expect(page.getByText('F05999.uasset', { exact: true })).toBeVisible()
  await expect(item).toBeVisible()
  expect(await item.boundingBox()).toEqual(before)
  // A refresh that inserts files above must not move the menu to another file.
  await page.evaluate(() => { window.copied = []; navigator.clipboard.writeText = async text => { window.copied.push(text) }; window.setFiles([...window.make(20, 6000), ...window.make(6000)]) })
  await item.click()
  expect(await page.evaluate(() => window.copied[0])).toContain('F00003.uasset')
  await expect(item).toHaveCount(0)
  await page.evaluate(() => document.activeElement?.blur())
  await scrollTo(5000); await scrollTo('end')
  await expect(page.getByText('F00003.uasset', { exact: true })).toHaveCount(0)
})

test('the list shrinks and grows safely while scrolled to the end', async () => {
  await page.evaluate(() => window.showChanges())
  await scrollTo('end')
  await page.evaluate(() => window.setFiles(window.make(3)))
  await expect(page.getByText('F00002.uasset', { exact: true })).toBeVisible()
  await page.evaluate(() => window.setFiles([]))
  await expect(page.getByText('F00002.uasset', { exact: true })).toHaveCount(0)
  await page.evaluate(() => window.setFiles(window.make(6000)))
  await expect(rows().first()).toBeVisible()
  expect(await rows().count()).toBeLessThan(60)
})

test('Locked Files: shift selection spans rows that are not on screen, groups expand and filter', async () => {
  await page.evaluate(() => window.showLocks())
  await expect(rows().filter({ hasText: 'F00000.uasset' })).toBeVisible()
  expect(await rows().count()).toBeLessThan(60)
  await rows().filter({ hasText: 'F00000.uasset' }).click()
  await scrollTo('end')
  await rows().filter({ hasText: 'F02999.uasset' }).click({ modifiers: ['Shift'] })
  await expect(page.getByText('3000 selected')).toBeVisible()
  await page.getByPlaceholder('Filter by file or user…').fill('F01234')
  await expect(rows().filter({ hasText: 'F01234.uasset' })).toBeVisible()
  await expect(rows()).toHaveCount(1)
  await page.getByPlaceholder('Filter by file or user…').fill('')
  await page.getByRole('button', { name: /Team Locks/ }).click()
  await expect(rows()).toHaveCount(2)
  await page.getByRole('button', { name: /Ann/ }).click()
  await expect(rows().filter({ hasText: 'F03001.uasset' })).toBeVisible()
  expect(await rows().count()).toBeLessThan(60)
  await scrollTo('end')
  await expect(rows().filter({ hasText: 'F03998.uasset' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Ann|Bob/ }).last()).toBeVisible()
})

test('lock checkboxes add to the selection and work from the keyboard, inside the list only', async () => {
  await page.evaluate(() => window.showLocks())
  const box = number => page.getByRole('checkbox', { name: `Select Content/Set${String(Math.floor(number / 50)).padStart(5, '0')}/F${String(number).padStart(5, '0')}.uasset`, exact: true })
  const ticked = () => page.locator('[role=checkbox][aria-checked=true]').count()
  const count = text => expect(page.getByText(text + ' selected ·')).toBeVisible()
  // The title is the file name; its folder is listed once below.
  await expect(page.getByText('F00000.uasset', { exact: true })).toBeVisible()
  await box(0).click(); await box(2).click(); await count(2)
  await box(0).click(); await count(1); await box(0).click()
  await box(4).click({ modifiers: ['Shift'] }); await count(5)
  await page.getByText('F00001.uasset', { exact: true }).click(); await count(1); expect(await ticked()).toBe(1)

  await box(0).focus(); await page.keyboard.press('Space'); await count(2)
  for (let i = 0; i < 40; i++) { await page.keyboard.press('ArrowDown'); await page.waitForTimeout(5) }
  await expect(box(40)).toBeFocused(); await expect(box(40)).toBeInViewport()
  await page.keyboard.press('Space'); await count(3)
  await page.keyboard.press('ArrowUp'); await expect(box(39)).toBeFocused()

  // Only the filtered locks are selected, and the search box keeps its own keys.
  const search = page.getByRole('textbox')
  await search.fill('Set00001/'); await search.press('Control+a'); await search.press('Escape')
  await scrollTo(0); await expect(box(50)).toBeVisible(); await count(0)
  await box(50).focus(); await page.keyboard.press('Control+a'); await count(50)
  await search.fill(''); await count(50); await scrollTo(0)
  await box(0).focus(); await page.keyboard.press('Escape'); await count(0)

  await page.getByRole('button', { name: /^Team/ }).click()
  const owner = page.locator('[data-index="0"] [role=button]')
  await expect(owner).toHaveAttribute('aria-expanded', 'false')
  await owner.focus(); await page.keyboard.press('Enter'); await expect(owner).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('ArrowDown')
  // Someone else's lock cannot be selected without admin rights, but it can still be reached and read.
  await expect(page.locator('[data-index="1"] [role=group]')).toBeFocused()
  await expect(page.locator('[data-index="1"] [role=checkbox]')).toBeDisabled()
  await page.keyboard.press('Space'); await page.keyboard.press('Control+a'); await count(0)
})
