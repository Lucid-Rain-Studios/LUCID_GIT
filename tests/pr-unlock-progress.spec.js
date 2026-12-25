const { test, expect, chromium } = require('@playwright/test')
const fs = require('node:fs'), path = require('node:path'), http = require('node:http')
const { tmpDir, cleanup } = require('./helpers')
test.afterAll(cleanup)

test('merged-PR unlock sends one batch and shows how many files remain', async ({}, info) => {
  const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
  const browser = await chromium.launch(fs.existsSync(chrome) ? { executablePath: chrome } : {})
  const page = await browser.newPage()
  const root = path.resolve(__dirname, '..'), dir = tmpDir('pr-unlock-browser-')
  await require('esbuild').build({ stdin: { contents: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {PRUnlockDialog} from './src/components/pr/PRUnlockDialog';import {StatusBar} from './src/components/layout/StatusBar';
    import {useLockStore} from './src/stores/lockStore';import {useRepoStore} from './src/stores/repoStore';
    import {usePRUnlockStore} from './src/stores/prUnlockStore';import {useOperationStore} from './src/stores/operationStore';import './src/index.css';
    const files=Array.from({length:2000},(_,i)=>'Content/A'+i+'.uasset');
    const lock=(path,i)=>({id:String(i),path,owner:{login:'me',name:'me'},lockedAt:new Date().toISOString()});
    window.lock=lock;window.files=files;window.step=s=>useOperationStore.getState().updateStep(s);
    window.close=()=>usePRUnlockStore.getState().closeDialog();
    window.open=()=>usePRUnlockStore.getState().openDialog('repo',{kind:'pr',prNumber:898,title:'Fix up asset redirectors',htmlUrl:'',availableToUnlock:files,containsLocalChanges:[]});
    useRepoStore.setState({repoPath:'repo',currentBranch:'topic'});useLockStore.setState({locks:files.map(lock)});window.open();
    createRoot(document.getElementById('root')).render(<><PRUnlockDialog/><div style={{position:'fixed',bottom:0,left:0,right:0,zIndex:2000}}><StatusBar/></div></>);
  `, loader: 'tsx', resolveDir: root }, alias: { '@': path.join(root, 'src') }, define: { __APP_VERSION__: '"test"' }, outfile: path.join(dir, 'app.js'), bundle: true, format: 'esm' })
  const server = http.createServer((req, res) => {
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); return res.end(`<link rel="stylesheet" href="/app.css"><div id="root"></div><script>
      window.batches=[];window.singles=0;window.lucidGit=new Proxy({
      ...Object.fromEntries(['forecastPause','forecastResume','notifyDesktop','prMonitorStatus','logRendererEvent','getRepoPermission','getRemoteUrl'].map(k=>[k,async()=>null])),
      unlockFile:async()=>{window.singles++},unlockFiles:(repo,targets)=>{window.batches.push(targets);return new Promise(resolve=>{window.finishBatch=resolve})}},
      {get:(o,k)=>o[k]||(()=>Promise.resolve(null))});</script><script type="module" src="/app.js"></script>`) }
    if (!['/app.js', '/app.css'].includes(req.url)) return res.writeHead(404).end()
    res.setHeader('Content-Type', req.url.endsWith('.js') ? 'text/javascript' : 'text/css'); res.end(fs.readFileSync(path.join(dir, req.url.slice(1))))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const errors = []; page.on('pageerror', e => errors.push(e.message))
  try {
    await page.goto('http://127.0.0.1:' + server.address().port)
    await page.getByRole('button', { name: 'Unlock all (2000)' }).click()
    await expect(page.getByText('Preparing unlocks…')).toBeVisible()
    expect(await page.evaluate(() => [window.singles, window.batches.length, window.batches[0].length, window.batches[0][7]]))
      .toEqual([0, 1, 2000, { filePath: 'Content/A7.uasset', lockId: '7' }])
    // Locks leave the store optimistically; no row may claim success yet.
    await expect(page.getByText('✓ Unlocked')).toHaveCount(0)
    await page.evaluate(() => {
      window.step({ id: 'unlock-batch', label: 'Unlocking files', status: 'running', progress: 26, current: 500, total: 2000 })
      window.step({ id: 'unlock-batch-file-500', label: 'Unlocking file', status: 'running', detail: 'Content/A500.uasset' })
    })
    await expect(page.getByText('500 of 2,000 processed')).toBeVisible()
    await expect(page.getByText('1,500 remaining · 25%')).toBeVisible()
    await expect(page.getByRole('progressbar', { name: 'Unlock progress' })).toHaveAttribute('aria-valuenow', '25')
    await expect(page.locator('footer')).toContainText('500/2,000')
    await expect(page.locator('footer')).not.toContainText('100%')
    await expect(page.getByRole('button', { name: 'Done' })).toBeDisabled()
    await page.screenshot({ path: info.outputPath('progress.png') })

    // Closing does not stop the batch; reopening still shows it.
    await page.evaluate(() => window.close())
    await expect(page.getByText('Pull Request Accepted')).toHaveCount(0)
    await page.evaluate(() => window.open())
    await expect(page.getByText('1,500 remaining · 25%')).toBeVisible()
    await expect(page.getByText('✓ Unlocked')).toHaveCount(0)

    await page.evaluate(() => {
      const f = window.files
      window.finishBatch({ unlocked: f.slice(1), failed: [{ filePath: f[0], error: 'denied' }], locks: [window.lock(f[0], 0)] })
    })
    await expect(page.getByRole('alert')).toContainText('1 of 2,000 files failed to unlock. First error: denied')
    await expect(page.getByRole('button', { name: 'Unlock all (1)' })).toBeEnabled()
    await expect(page.getByText('Ready to unlock (1)')).toBeVisible()
    // Only rows near the viewport exist; every other row must still be reachable.
    await expect(page.getByRole('button', { name: 'Unlock', exact: true })).toHaveCount(1)
    expect(await page.getByText('✓ Unlocked').count()).toBeLessThan(60)
    await page.getByText('✓ Unlocked').first().evaluate(row => {
      let list = row.parentElement
      while (!/(auto|scroll)/.test(getComputedStyle(list).overflowY)) list = list.parentElement
      list.scrollTop = list.scrollHeight
    })
    await expect(page.getByText('A1999.uasset')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Unlock', exact: true })).toHaveCount(0)
    expect(errors).toEqual([])
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)) }
})
