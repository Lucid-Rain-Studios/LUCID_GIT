const { test, expect, chromium } = require('@playwright/test')
const fs = require('fs'), path = require('path'), esbuild = require('esbuild')
const root = path.join(__dirname, '..')
let browser, bundle

test.beforeAll(async () => {
  const built = await esbuild.build({
    absWorkingDir: root, bundle: true, write: false, jsx: 'automatic',
    stdin: { resolveDir: root, loader: 'jsx', contents: `
      import {createRoot} from 'react-dom/client';
      import {GlobalDialogs} from './src/components/ui/GlobalDialogs';
      import {ToolsPanel} from './src/components/tools/ToolsPanel';
      import {EnginePluginsSection} from './src/components/unreal/EnginePluginsSection';
      import {useRepoStore} from '@/stores/repoStore';
      import {useEnginePluginNotice} from './src/lib/useEnginePluginNotice';
      import {StatusToastStack} from './src/components/notifications/StatusToastStack';
      import {useState} from 'react';
      window.pull=()=>useRepoStore.setState(s=>({syncTick:s.syncTick+1}));
      function App(){const [tab,setTab]=useState(window.startTab||'tools');window.leave=()=>setTab('home');window.enter=()=>setTab('tools');useEnginePluginNotice('C:/repo',()=>setTab('tools'));return <>
        <StatusToastStack/>
        {tab==='tools'&&<div style={{display:'flex',height:460}}><ToolsPanel repoPath="C:/repo" onRefresh={()=>{}}/></div>}
        {window.role==='admin'&&<section aria-label="Unreal panel"><EnginePluginsSection repoPath="C:/repo"/></section>}
        <GlobalDialogs/></>}
      createRoot(document.getElementById('root')).render(<App/>);` },
    plugins: [{ name: 'fixture', setup(build) {
      build.onResolve({ filter: /^@\/(ipc|stores\/(operationStore|repoStore|authStore))$/ }, args => ({ path: args.path, namespace: 'fixture' }))
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ loader: 'js', resolveDir: root, contents:
        args.path === '@/ipc' ? `export const ipc=new Proxy({
            uePluginsOffered:async()=>window.config?.packages.length&&window.config.showInTools!==false?window.config.packages.map(p=>p.indexSha256).join():null,
            uePluginsOverview:async()=>({config:window.config&&structuredClone(window.config),engine:window.noEngine?null:{root:'E:/UE',version:'5.8'},engineProblem:window.noEngine?'Unreal Engine 5.8 was not found on this computer. If it is installed, choose its folder.':null}),
            uePluginsChooseEngine:async()=>{window.noEngine=false;return {root:'E:/UE',version:'5.8'}},
            uePluginsCheck:async()=>structuredClone(window.plan),
            uePluginsInstall:async(repo,request)=>{window.installs.push([repo,request]);if(window.hold)await new Promise((done,fail)=>{window.finish=done;window.fail=text=>fail(Error(text))});window.plan.items.forEach(i=>{i.status='current'});return {installed:request.names,removed:[]}},
            uePluginsShowInTools:async(_,show)=>{window.config.showInTools=show;window.pull();return window.config},
            onEnginePluginsProgress:cb=>{window.progress=cb;return ()=>{}}},{get:(t,k)=>t[k]||(()=>Promise.resolve([]))});`
        : args.path.endsWith('operationStore') ? `export const useOperationStore=s=>s({run:async(_,fn)=>fn()});`
        : args.path.endsWith('authStore') ? `export const useAuthStore=s=>s({isAdmin:()=>window.role==='admin'});`
        : `import {create} from 'zustand';export const useRepoStore=create(()=>({syncTick:0,bumpSyncTick:()=>{}}));` }))
      build.onResolve({ filter: /\.\/IndexRecoveryTool$/ }, () => ({ path: 'recovery', namespace: 'recovery' }))
      build.onLoad({ filter: /.*/, namespace: 'recovery' }, () => ({ contents: 'export function IndexRecoveryTool(){return null}' }))
      build.onResolve({ filter: /^@\// }, args => {
        const base = path.join(root, 'src', args.path.slice(2))
        return { path: ['.tsx', '.ts'].map(ext => base + ext).find(fs.existsSync) }
      })
    } }],
  })
  bundle = built.outputFiles[0].text
  const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
  browser = await chromium.launch({ headless: true, ...(fs.existsSync(chrome) ? { executablePath: chrome } : {}) })
})
test.afterAll(async () => { await browser?.close() })

const pack = { fileId: 'z', name: 'Marketplace.zip', folder: '', size: 1, indexSha256: 'i', engineVersion: '5.8', plugins: [], retired: [], publishedAt: '2026-12-30T00:00:00Z' }
async function mount(role, config, startTab) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } })
  // A real origin, so localStorage works.
  await page.route('http://fixture.test/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  await page.goto('http://fixture.test/')
  await page.evaluate(([role, config, startTab]) => {
    Object.assign(window, { role, config, startTab, installs: [], plan: { fileId: 'z', token: 't', engine: { root: 'E:/UE', version: '5.8' }, items: [
      { name: 'Walk', friendlyName: 'Procedural Walk', status: 'new', installedVersion: null, version: '1.2', target: 'E:/UE/Walk', removes: [], downloadBytes: 5e6, installedBytes: 1, managed: false, note: null }] } })
  }, [role, config, startTab])
  await page.addScriptTag({ content: bundle })
  return page
}
const tool = page => page.getByRole('button', { name: 'Engine Plugins', exact: false }).filter({ hasText: /Engine Plugins$/ })

test('a collaborator installs published plugins from Tools without seeing admin controls', async () => {
  const page = await mount('write', { version: 1, folderUrl: 'u', packages: [pack] })
  await tool(page).click()
  await expect(page.getByText('Procedural Walk')).toBeVisible()
  await expect(page.getByText('Publish plugins (admin)')).toHaveCount(0)
  await expect(page.getByLabel('Google Drive folder link')).toHaveCount(0)
  await page.getByRole('button', { name: /^Update 1 plugin / }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Update plugins' }).click()
  await expect(page.getByText('The team plugin is up to date.')).toBeVisible()
  expect(await page.evaluate(() => window.installs)).toEqual([['C:/repo', { fileId: 'z', token: 't', names: ['Walk'] }]])
  await page.close()
})

test('the tool stays out of Tools until plugins are published, then follows the admin setting after a pull', async () => {
  const page = await mount('write', null)
  await expect(page.getByText('Restore File').first()).toBeVisible()
  await expect(tool(page)).toHaveCount(0)
  const pull = config => page.evaluate(config => { window.config = config; window.pull() }, config)
  await pull({ version: 1, folderUrl: 'u', packages: [pack] })
  await tool(page).click()
  await expect(page.getByText('Procedural Walk')).toBeVisible()
  await pull({ version: 1, folderUrl: 'u', packages: [pack], showInTools: false })
  await expect(tool(page)).toHaveCount(0)
  await expect(page.getByText('Bring a file back to its exact state from any past commit.')).toBeVisible()
  await page.close()
})

test('the admin switch hides and shows the tool', async () => {
  const page = await mount('admin', { version: 1, folderUrl: 'u', packages: [pack] })
  const box = page.getByRole('checkbox', { name: 'Show Engine Plugins in Tools' })
  await expect(box).toHaveAttribute('aria-checked', 'true')
  await expect(tool(page)).toHaveCount(1)
  await box.click()
  await expect(box).toHaveAttribute('aria-checked', 'false')
  await expect(tool(page)).toHaveCount(0)
  expect(await page.evaluate(() => window.config.showInTools)).toBe(false)
  await box.click()
  await expect(tool(page)).toHaveCount(1)
  await page.close()
})

const published = { version: 1, folderUrl: 'u', packages: [pack] }
async function start(page) {
  await page.evaluate(() => { window.hold = true })
  await page.getByRole('button', { name: /^Update 1 plugin / }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Update plugins' }).click()
  await expect(page.getByRole('status')).toBeVisible()
}

test('newly published plugins are announced until they are opened', async () => {
  const page = await mount('write', null, 'home')
  const notice = page.getByText('Your team published Unreal Engine plugins for this project.')
  await expect(notice).toHaveCount(0)
  await page.evaluate(config => { window.config = config; window.pull() }, published)
  await expect(notice).toBeVisible()
  await page.getByRole('button', { name: 'View' }).click()
  await expect(page.getByText('Procedural Walk')).toBeVisible()
  await page.evaluate(() => window.pull())
  await expect(notice).toHaveCount(0)
  await page.evaluate(() => window.leave())
  await expect(page.getByText('Procedural Walk')).toHaveCount(0)
  await page.evaluate(() => { window.config = { ...window.config, packages: [{ ...window.config.packages[0], indexSha256: 'j' }] }; window.pull() })
  await expect(notice).toBeVisible()
  // Opening Tools by hand also counts as seeing them.
  await page.evaluate(() => window.enter())
  await tool(page).click()
  await expect(page.getByText('Procedural Walk')).toBeVisible()
  await expect(notice).toHaveCount(0)
  await page.close()
})

test('progress, waiting for Unreal, cancelling and failures are each explained', async () => {
  const page = await mount('write', published)
  await tool(page).click()
  await start(page)
  await page.evaluate(() => window.progress({ phase: 'downloading', doneBytes: 2 ** 20, totalBytes: 4 * 2 ** 20 }))
  await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '25')
  await page.evaluate(() => window.progress({ phase: 'waiting', doneBytes: 0, totalBytes: 0 }))
  await expect(page.getByRole('status')).toContainText('Close every Unreal Editor window')
  await expect(page.getByRole('button', { name: 'Cancel' })).toBeVisible()
  await page.evaluate(() => window.fail('Engine plugin update cancelled.'))
  await expect(page.getByText('Cancelled. Nothing was changed.')).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await start(page)
  await page.evaluate(() => window.fail('Google Drive is busy (503). Try again later.'))
  await expect(page.getByRole('alert')).toHaveText('Google Drive is busy (503). Try again later.')
  await page.close()
})

test('an update that finishes while another screen is open is announced there', async () => {
  const page = await mount('write', published)
  await tool(page).click()
  await start(page)
  await page.evaluate(() => window.leave())
  await expect(page.getByText('Procedural Walk')).toHaveCount(0)
  await page.evaluate(() => window.finish())
  await expect(page.getByText('Engine plugins updated. Open Unreal Editor to load them.')).toBeVisible()
  await page.close()
})

test('a member whose engine was not found can choose its folder and continue', async () => {
  const page = await mount('write', published)
  await page.evaluate(() => { window.noEngine = true })
  await tool(page).click()
  await expect(page.getByText(/Unreal Engine 5\.8 was not found/)).toBeVisible()
  await page.getByRole('button', { name: 'Choose engine folder' }).click()
  await expect(page.getByText('Engine: E:/UE')).toBeVisible()
  await expect(page.getByText('Procedural Walk')).toBeVisible()
  await page.close()
})
