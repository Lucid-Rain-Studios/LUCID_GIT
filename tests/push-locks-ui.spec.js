const { test, expect, chromium } = require('@playwright/test')
const fs = require('fs'), path = require('path'), esbuild = require('esbuild')
const root = path.join(__dirname, '..')
let browser, bundle, css

test.beforeAll(async () => {
  const built = await esbuild.build({ absWorkingDir: root, bundle: true, write: false, outdir: 'fixture', jsx: 'automatic',
    stdin: { resolveDir: root, loader: 'jsx', contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {PausedOperationDialog} from './src/components/merge/PausedOperationDialog';import {PushBlockedByLocksDialog} from './src/components/locks/PushBlockedByLocksDialog';createRoot(document.getElementById('root')).render(<><button onClick={()=>window.browsed=true}>Browse repository</button><footer id="dismissed-progress"/><div id="repository-progress"/>{window.cherry ? <PausedOperationDialog onClose={()=>window.closedDialog=true} onResolved={()=>window.resolved=true}/> : <PushBlockedByLocksDialog errorMessage="Cannot update locked files." onClose={()=>window.closedDialog=true} onPushed={()=>window.pushed=true}/>}</>);` },
    plugins: [{ name: 'fixture', setup(build) {
      build.onResolve({ filter: /^@\/(ipc|stores\/(operationStore|repoStore|authStore))$/ }, args => ({ path: args.path, namespace: 'fixture' }))
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ loader: 'js', contents:
        args.path === '@/ipc' ? `export const ipc={currentBranch:async()=> 'recovery',
          pausedOperation:async()=>({kind:'cherry-pick',head:'abc123abcd',subject:'Incoming commit',branch:'recovery',remaining:0,...window.paused,conflicts:[{path:'conflict.txt',conflictType:'content',type:'text',ours:{branch:'recovery',lastContributor:{}},theirs:{branch:'incoming',lastContributor:{}}}].flatMap(f=>window.cherryPaths?window.cherryPaths.map(path=>({...f,path})):[f])}),
          mergeResolveText:async(...args)=>window.resolutions.push(args),
          pausedOperationAbort:async()=>{window.aborted=true},pausedOperationContinue:async()=>new Promise((resolve,reject)=>{window.finishCherry=resolve;window.failCherry=()=>reject(Error("Unable to create 'index.lock': File exists"))}),
          getIndexLockInfo:async()=>({path:'.git/index.lock',ageSeconds:10}),
          pushLockCheck:async()=>{if(window.failChecks)throw Error('offline');return {branch:'recovery',head:'abc',remoteUrl:'url',targetBranch:'recovery',files:window.paths,overrideReason:window.protectedBranch?'Lock verification stays enabled for pushes to the default branch.':null}},listLocks:async()=>window.paths.map((path,i)=>({id:String(i),path,owner:{login:'peer',name:'Peer'}})),push:async(...args)=>{window.pushes.push(args);await new Promise((resolve,reject)=>{window.finishPush=resolve;window.failPush=()=>reject(Error('Blocked again'))})}};export const backgroundTaskIpc=ipc;`
        : args.path.endsWith('operationStore') ? `export const useOperationStore=s=>s({run:async(_,fn)=>fn()});`
        : args.path.endsWith('authStore') ? `export const useAuthStore=()=>({accounts:[{userId:'me',login:'me'}],currentAccountId:'me'});`
        : `export const useRepoStore=()=>({repoPath:'repo',currentBranch:'recovery',refreshStatus:async()=>{}});` }))
      build.onResolve({ filter: /^@\// }, args => {
        const base = path.join(root, 'src', args.path.slice(2))
        return { path: ['.tsx', '.ts'].map(ext => base+ext).find(fs.existsSync) }
      })
    }}],
  })
  bundle = built.outputFiles.find(file=>file.path.endsWith('.js')).text
  css = (await require('postcss')([require('tailwindcss')(require('../tailwind.config'))]).process(fs.readFileSync(path.join(root, 'src/index.css'), 'utf8'), { from: path.join(root, 'src/index.css') })).css + built.outputFiles.find(file=>file.path.endsWith('.css')).text
  const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
  browser = await chromium.launch({ headless: true, ...(fs.existsSync(chrome) ? { executablePath: chrome } : {}) })
})
test.afterAll(async () => { await browser?.close() })
async function mount(options = {}) {
  const page = await browser.newPage({ viewport: options.narrow ? { width: 390, height: 700 } : { width: 1000, height: 800 } })
  await page.setContent('<div id="root"></div>')
  await page.addStyleTag({ content: css })
  await page.evaluate(options => {
    window.failChecks = options.fail; window.protectedBranch = options.protected
    window.paths = ['Content/Inferius/Maps/02_Lust/Streaming_Levels/02_Lust_Sub_CarnalColosseum.umap', 'Content/Inferius/Mesh_Module/Architecture/Traversal/Stairs/SM_Steps_Curved_Group_04.uasset']
    window.pushes=[]; window.cherry=options.cherry; window.cherryPaths=options.cherryPaths; window.paused=options.paused; window.resolutions=[]
  }, options)
  await page.addScriptTag({ content: bundle })
  return page
}

test('rendered lock dialog shows exact files, requires confirmation and collapses during a pending push', async () => {
  const page = await mount()
  await expect(page.getByText('2 outgoing files locked by other users')).toBeVisible()
  await expect(page.getByText('Content/Inferius/Maps/02_Lust/Streaming_Levels/02_Lust_Sub_CarnalColosseum.umap', { exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: 'Push anyway' }).click()
  await expect(page.getByRole('group', { name: 'Confirm push with locks retained' })).toBeVisible()
  expect(await page.evaluate(() => window.pushes)).toEqual([])
  await page.screenshot({ path: 'test-results/push-locks-confirm.png' })
  await page.getByRole('button', { name: 'Publish branch with locks retained' }).focus()
  await page.keyboard.press('Enter')
  const card = page.getByRole('region', { name: 'Push progress' })
  await expect(card).toContainText('Publishing branch with locks retained')
  await expect(page.getByRole('dialog')).toBeHidden()
  await page.getByRole('button',{name:'Browse repository'}).click()
  expect(await page.evaluate(() => window.browsed)).toBe(true)
  await card.getByRole('button',{name:'View details'}).click()
  await page.getByRole('button',{name:'Hide progress'}).click()
  expect(await page.evaluate(() => !!window.closedDialog)).toBe(false)
  expect(await page.evaluate(() => window.pushes)).toEqual([['repo', false, { branch: 'recovery', head: 'abc', remoteUrl: 'url', targetBranch: 'recovery' }]])
  await page.evaluate(() => window.failPush())
  await expect(card).toContainText('Blocked again')
  await card.getByRole('button',{name:'Review issue'}).click()
  await expect(page.getByRole('dialog')).toContainText('Blocked again')
  await page.getByRole('button',{name:'Retry push'}).click()
  await expect.poll(() => page.evaluate(() => window.pushes.length)).toBe(2)
  await page.evaluate(() => window.finishPush())
  await expect.poll(() => page.evaluate(() => window.pushed)).toBe(true)
  await page.close()
})

test('narrow rendered dialog wraps long paths and failure/default states never offer override', async () => {
  const page = await mount({ narrow: true })
  await page.getByRole('button', { name: 'Push anyway' }).click()
  const bounds = await page.getByRole('dialog').evaluate(node => ({ scroll: node.scrollWidth, width: node.clientWidth }))
  expect(bounds.scroll).toBeLessThanOrEqual(bounds.width)
  await page.screenshot({ path: 'test-results/push-locks-narrow.png' })
  await page.close()
  const failed = await mount({ fail: true })
  await expect(failed.getByRole('alert')).toContainText('determine blocking locks')
  await expect(failed.getByRole('button', { name: 'Push anyway' })).toHaveCount(0)
  await expect(failed.getByRole('button', { name: 'Retry push' })).toBeDisabled()
  await failed.evaluate(() => window.failChecks=false)
  await failed.getByRole('button', { name: 'Retry checks' }).click()
  await expect(failed.getByText('2 outgoing files locked by other users')).toBeVisible()
  await failed.close()
  const protectedPage = await mount({ protected: true })
  await expect(protectedPage.getByText('Lock verification stays enabled for pushes to the default branch.')).toBeVisible()
  await expect(protectedPage.getByRole('button', { name: 'Push anyway' })).toHaveCount(0)
  await protectedPage.close()
})


test('cherry-pick restores the same choices and lock recovery after a background failure', async () => {
  const page = await mount({ cherry: true })
  const card = page.getByRole('region', { name: 'Cherry-pick progress' })
  await page.getByRole('button', { name: 'Accept incoming' }).click()
  await page.getByRole('button', { name: 'Complete cherry-pick' }).click()
  await expect(card).toContainText('Finalizing cherry-pick')
  await expect(page.getByRole('dialog')).toBeHidden()
  await page.getByRole('button', { name: 'Browse repository' }).click()
  await page.evaluate(() => window.failCherry())
  await expect(card).toContainText('index.lock')
  await card.getByRole('button', { name: 'Review issue' }).click()
  await expect(page.getByText('Git index lock detected')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Complete cherry-pick' })).toBeEnabled()
  await page.getByRole('button', { name: 'Complete cherry-pick' }).click()
  await expect(card).toContainText('Finalizing cherry-pick')
  expect(await page.evaluate(() => window.resolutions)).toEqual([
    ['repo', 'conflict.txt', 'theirs'],
    ['repo', 'conflict.txt', 'theirs'],
  ])
  await page.evaluate(() => window.finishCherry())
  await expect.poll(() => page.evaluate(() => window.resolved)).toBe(true)
  await page.close()
})

test('progress cards collapse and dismiss, stay reachable, and reopen for a new failure', async () => {
  const page = await mount({ cherry: true })
  const card = page.getByRole('region', { name: 'Cherry-pick progress' })
  const parked = page.locator('#dismissed-progress').getByRole('button')
  await page.getByRole('button', { name: 'Accept incoming' }).click()
  await page.getByRole('button', { name: 'Complete cherry-pick' }).click()
  await expect(card).toContainText('Finalizing cherry-pick')

  // A running task can be dismissed; its failure brings the card back.
  await card.getByRole('button', { name: 'Dismiss' }).click()
  await expect(card).toHaveCount(0)
  await expect(parked).toContainText('Finalizing cherry-pick')
  await page.evaluate(() => window.failCherry())
  await expect(card).toContainText('index.lock')
  await expect(parked).toHaveCount(0)

  const open = await card.boundingBox()
  await page.screenshot({ path: 'test-results/progress-card-open.png' })
  await card.getByRole('button', { name: 'Collapse message' }).click()
  await expect(card).toContainText('Cherry-pick needs attention')
  await expect(card).not.toContainText('index.lock')
  await expect(card.getByRole('button', { name: 'Review issue' })).toHaveCount(0)
  const small = await card.boundingBox()
  expect(small.height).toBeLessThan(45)
  expect(small.width).toBeLessThan(open.width)
  await page.screenshot({ path: 'test-results/progress-card-collapsed.png' })
  await card.getByRole('button', { name: 'Expand message' }).press('Enter')
  await expect(card).toContainText('index.lock')

  // Dismissing a failure neither closes nor aborts the unfinished cherry-pick.
  await card.getByRole('button', { name: 'Dismiss' }).click()
  await expect(card).toHaveCount(0)
  expect(await page.evaluate(() => !!window.closedDialog)).toBe(false)
  await page.screenshot({ path: 'test-results/progress-card-dismissed.png' })
  await parked.click()
  await card.getByRole('button', { name: 'Review issue' }).click()
  await expect(page.getByText('Git index lock detected')).toBeVisible()
  await page.close()
})

test('cherry-pick accepts one side for every file, with per-file choices collapsed by default', async () => {
  const page = await mount({ cherry: true, cherryPaths: ['a.umap', 'b.umap', 'Content/Inferius/Maps/00_Abyss/Streaming_Levels/00_TheAbyss_Sub_01_StartingArea.umap'] })
  const yours = page.getByRole('button', { name: 'Accept yours' })
  const incoming = page.getByRole('button', { name: 'Accept incoming' })
  const section = page.getByRole('button', { name: 'Choose file by file' })
  const complete = page.getByRole('button', { name: 'Complete cherry-pick' })
  await expect(section).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByRole('button', { name: 'Incoming for b.umap' })).toHaveCount(0)
  await expect(complete).toBeDisabled()
  await yours.click()
  await expect(yours).toHaveAttribute('aria-pressed', 'true')
  await expect(complete).toBeEnabled()
  await incoming.click()
  await expect(yours).toHaveAttribute('aria-pressed', 'false')
  await page.screenshot({ path: 'test-results/cherry-pick-accept-all.png' })

  // A single file can still differ from the side accepted for the rest.
  await section.click()
  await page.getByRole('button', { name: 'Yours for b.umap' }).click()
  const details = page.getByRole('button', { name: 'Details for b.umap' })
  const card = page.getByTitle('Use incoming version for b.umap')
  await expect(details).toHaveAttribute('aria-expanded', 'false')
  await expect(card).toHaveCount(0)
  const row = await details.locator('..').boundingBox()
  expect(row.height).toBeLessThan(30)
  await details.click()
  await expect(card).toBeVisible()
  await page.getByRole('button', { name: /^Details for Content/ }).click()
  await expect(incoming).toHaveAttribute('aria-pressed', 'false')
  await expect(section).toContainText('1 yours · 2 incoming')
  await page.waitForTimeout(250) // let the highlight transition finish
  await page.screenshot({ path: 'test-results/cherry-pick-file-by-file.png' })
  await details.click()
  await expect(card).toHaveCount(0)
  const name = page.getByText('00_TheAbyss_Sub_01_StartingArea.umap', { exact: true })
  expect(await name.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
  await section.click()
  await complete.click()
  await expect.poll(() => page.evaluate(() => window.resolutions)).toEqual([
    ['repo', 'a.umap', 'theirs'], ['repo', 'b.umap', 'ours'], ['repo', 'Content/Inferius/Maps/00_Abyss/Streaming_Levels/00_TheAbyss_Sub_01_StartingArea.umap', 'theirs'],
  ])
  await page.close()
})

test('the same dialog finishes a revert and steps through a rebase', async () => {
  let page = await mount({ cherry: true, paused: { kind: 'revert' } })
  await expect(page.getByText('Revert conflict')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Keep current' })).toContainText('Keep recovery')
  await page.getByRole('button', { name: 'Undo the commit' }).click()
  await page.getByRole('button', { name: 'Complete revert' }).click()
  await expect.poll(() => page.evaluate(() => window.resolutions)).toEqual([['repo', 'conflict.txt', 'theirs']])
  await page.evaluate(() => window.finishCherry(null))
  await expect.poll(() => page.evaluate(() => window.closedDialog)).toBe(true)
  await page.close()

  page = await mount({ cherry: true, paused: { kind: 'rebase', remaining: 1 } })
  await expect(page.getByText('1 more commit after this one')).toBeVisible()
  // During a rebase Git calls your own commit "theirs".
  await page.getByRole('button', { name: 'Accept yours' }).click()
  await page.getByRole('button', { name: 'Continue rebase' }).click()
  await expect.poll(() => page.evaluate(() => window.resolutions)).toEqual([['repo', 'conflict.txt', 'theirs']])
  await page.evaluate(() => { window.paused = { kind: 'rebase', head: 'def4567890', subject: 'Second', remaining: 0 }; window.finishCherry(window.paused) })
  await expect(page.getByText('def4567 — Second').first()).toBeVisible()
  const finish = page.getByRole('button', { name: 'Complete rebase' })
  await expect(finish).toBeDisabled() // Choices for the previous commit are not reused.
  await page.screenshot({ path: 'test-results/paused-rebase.png' })
  expect(await page.evaluate(() => !!window.resolved)).toBe(false)

  // Closing leaves the operation waiting; only Abort cancels it.
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  expect(await page.evaluate(() => [window.closedDialog, !!window.aborted])).toEqual([true, false])
  await page.close()
})
