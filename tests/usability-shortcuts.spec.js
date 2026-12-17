const { test, expect, chromium } = require('@playwright/test')
const { component, find, store } = require('./renderer-harness')
const fs = require('node:fs'), path = require('node:path'), http = require('node:http')
const { tmpDir, cleanup } = require('./helpers')
const flush = () => new Promise(resolve => setImmediate(resolve))
test.afterAll(cleanup)

const mouse = { preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 10 }
const action = (tree, label) => find(tree, n => n.props?.label === label || (n.type === 'button' && n.props.children.includes(label)))
for (const staged of [false, true]) for (const deferred of [false, true]) {
  test(`Changes whole-file action and history: staged=${staged}, deferred=${deferred}`, async () => {
    const writes = [], toggles = [], file = { path: 'Content/Hero.uasset', staged, indexStatus: staged ? 'M' : ' ', workingStatus: 'M' }
    const h = component('src/components/changes/FileRow.tsx', {
      '@/ipc': { ipc: { stage: async (...args) => writes.push(['stage', ...args]), unstage: async (...args) => writes.push(['unstage', ...args]) } },
      '@/stores/forecastStore': { useForecastStore: store({ conflicts: [] }) },
      '@/stores/authStore': { useAuthStore: store({ isAdmin: () => false }) },
      '@/stores/assetViewerStore': { useAssetViewerStore: store({ open() {} }) },
      '@/stores/lockStore': { useLockStore: store({}) },
      '@/stores/dialogStore': { useDialogStore: store({ alert: async () => {} }) },
    })
    const props = { file, repoPath: 'repo', lock: null, onRefresh() {}, onToggleCheckbox: deferred ? () => toggles.push(file.path) : undefined }
    const menu = () => { find(h.render('FileRow', props), n => n.props?.onContextMenu).props.onContextMenu(mouse); return h.render('FileRow', props) }
    const label = deferred ? (staged ? 'Deselect for commit' : 'Select for commit') : (staged ? 'Unstage whole file' : 'Stage whole file')
    await action(menu(), label).props.onClick(); await flush()
    expect(writes).toEqual(deferred ? [] : [[staged ? 'unstage' : 'stage', 'repo', [file.path]]])
    expect(toggles).toEqual(deferred ? [file.path] : [])
    action(menu(), 'File history').props.onClick()
    expect(find(h.render('FileRow', props), n => n.type === 'FileHistoryDialog').props.filePath).toBe(file.path)
    props.lock = { path: file.path, owner: { login: 'other', name: 'Other' } }
    expect(action(menu(), label).props.disabled).toBe(true)
  })
}

test('Changes copies unique selected relative paths without Git writes', () => {
  let copied
  const files = ['a.txt', 'b.txt'].map(path => ({ path, staged: false, indexStatus: ' ', workingStatus: 'M' }))
  const h = component('src/components/changes/FileTree.tsx', {
    '@/stores/repoStore': { useRepoStore: store({ error: null }) },
    '@/stores/authStore': { useAuthStore: store({ accounts: [], currentAccountId: null }) },
    '@/stores/lockStore': { useLockStore: store({}) },
    '@/stores/dialogStore': { useDialogStore: store({}) },
    '@/stores/operationStore': { useOperationStore: store({ run() { throw Error('Unexpected Git operation') } }) },
  }, { navigator: { clipboard: { writeText: text => { copied = text; return Promise.resolve() } } } })
  const props = { files, repoPath: 'repo', locks: [], onSelect() {}, onRefresh() {} }
  const row = path => find(h.render('FileTree', props), n => n.props?.file?.path === path)
  row('a.txt').props.onSelect(mouse)
  row('b.txt').props.onSelect({ ...mouse, ctrlKey: true })
  row('b.txt').props.onMultiContextMenu(mouse)
  action(h.render('FileTree', props), 'Copy selected paths').props.onClick()
  expect(copied).toBe('a.txt\nb.txt')
  expect(action(h.render('FileTree', props), 'Copy selected paths')).toBeNull()
})

for (const remote of [false, true]) for (const dirty of [false, true]) {
  test(`Branch copy/switch retains safeguards: remote=${remote}, dirty=${dirty}`, async () => {
    const copied = [], switched = []
    const branch = { name: remote ? 'origin/topic' : 'topic', displayName: 'topic', isRemote: remote, current: false, ahead: 0, behind: 0, remoteName: remote ? 'origin' : undefined }
    const h = component('src/components/branches/BranchPanel.tsx', {
      '@/stores/repoStore': { useRepoStore: store({ repoPath: 'repo', branches: [branch], currentBranch: 'main', fileStatus: dirty ? [{}] : [], checkout: async name => switched.push(name), loadBranches: async () => {}, bumpSyncTick() {} }) },
      '@/stores/operationStore': { useOperationStore: store({ run: (_, fn) => fn() }) },
      '@/stores/dialogStore': { useDialogStore: store({}) },
      '@/stores/prStore': { usePRStore: store({}) },
    }, { navigator: { clipboard: { writeText: text => { copied.push(text); return Promise.resolve() } } } })
    const props = { onRefresh() {}, onMergePreview() {} }
    const menu = () => { find(h.render('BranchPanel', props), n => n.props?.onContextMenu).props.onContextMenu(mouse); return h.render('BranchPanel', props) }
    action(menu(), 'Copy branch name').props.onClick()
    expect(copied).toEqual([branch.name])
    action(menu(), 'Switch to branch').props.onClick(); await flush()
    if (dirty) {
      expect(switched).toEqual([])
      expect(find(h.render('BranchPanel', props), n => n.type?.name === 'BranchStashDialog').props.to).toBe(remote ? branch.displayName : branch.name)
    } else expect(switched).toEqual([remote ? branch.displayName : branch.name])
  })
}

test('Content Browser opens history for the right-clicked file on demand; lock ranges follow visible owners', async () => {
  const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
  const browser = await chromium.launch(fs.existsSync(chrome) ? { executablePath: chrome } : {})
  const page = await browser.newPage()
  const root = path.resolve(__dirname, '..'), dir = tmpDir('usability-browser-')
  await require('esbuild').build({ stdin: { contents: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {ContentBrowserPanel} from './src/components/map/ContentBrowserPanel';
    import {LockedFilesPanel} from './src/components/locks/LockedFilesPanel';
    import {useAuthStore} from './src/stores/authStore';import {useLockStore} from './src/stores/lockStore';
    import {useRepoStore} from './src/stores/repoStore';import './src/index.css';
    useRepoStore.setState({repoPath:'repo'});useAuthStore.setState({accounts:[{userId:'me',login:'me'}],currentAccountId:'me',isAdmin:()=>true});
    useLockStore.setState({locks:['A1','B1','A2','A3'].map(id=>({id,path:id+'.txt',owner:{login:id[0]==='A'?'alice':'bob',name:id[0]==='A'?'Alice':'Bob'},lockedAt:new Date().toISOString()}))});
    const root=createRoot(document.getElementById('root'));window.showLocks=()=>root.render(<LockedFilesPanel repoPath="repo"/>);
    root.render(<ContentBrowserPanel repoPath="repo" onNavigate={()=>{throw Error('Unexpected navigation')}}/>);
  `, loader: 'tsx', resolveDir: root }, alias: { '@': path.join(root, 'src') }, outfile: path.join(dir, 'app.js'), bundle: true, format: 'esm' })
  const server = http.createServer((req,res) => {
    if (req.url === '/') { res.setHeader('Content-Type','text/html'); return res.end(`<link rel="stylesheet" href="/app.css"><style>html,body,#root{margin:0;width:100%;height:100%;display:flex}</style><div id="root"></div><script>
      window.reads=[];window.lucidGit=new Proxy({gitLsFiles:async()=>['First.txt','Target.umap'],getRemoteUrl:async()=>null,
      gitFileLog:async(...args)=>{window.reads.push(args);if(window.failHistory)throw Error('History offline');return [{hash:'123456789',message:'Target saved',author:'Artist',timestamp:1000}]},gitBlame:async()=>[],
      assetExtractMetadata:async()=>{throw Error('History must not extract assets')}},{get:(o,k)=>o[k]||(()=>Promise.resolve(null))});
      </script><script type="module" src="/app.js"></script>`) }
    if (!['/app.js','/app.css'].includes(req.url)) return res.writeHead(404).end()
    res.setHeader('Content-Type',req.url.endsWith('.js')?'text/javascript':'text/css');res.end(fs.readFileSync(path.join(dir,req.url.slice(1))))
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  const errors=[];page.on('pageerror',e=>errors.push(e.message))
  try {
    await page.goto('http://127.0.0.1:'+server.address().port)
    await page.getByText('Target.umap',{exact:true}).click({button:'right'})
    expect(await page.evaluate(()=>window.reads)).toEqual([])
    await page.getByRole('button',{name:'View History',exact:true}).click()
    const dialog=page.getByRole('dialog',{name:'File history',exact:true})
    await expect(dialog).toContainText('Target.umap');await expect(dialog).toContainText('Target saved')
    expect(await page.evaluate(()=>window.reads)).toEqual([['repo','Target.umap',12]])
    fs.mkdirSync(path.join(root,'audit/evidence/usability-shortcuts'),{recursive:true})
    await page.screenshot({path:path.join(root,'audit/evidence/usability-shortcuts/history.png')})
    await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0)
    await page.evaluate(()=>window.failHistory=true)
    await page.getByText('Target.umap',{exact:true}).click({button:'right'})
    await page.getByRole('button',{name:'View History',exact:true}).click()
    await expect(dialog.getByRole('alert')).toContainText('History offline')
    await page.evaluate(()=>window.failHistory=false)
    await dialog.getByRole('button',{name:'Retry history',exact:true}).click()
    await expect(dialog).toContainText('Target saved')
    await dialog.getByRole('button',{name:'Close file history'}).click()
    await page.evaluate(()=>window.showLocks())
    await page.getByRole('button',{name:/Team Locks/}).click()
    const owner=name=>page.getByRole('button').filter({has:page.getByText(name,{exact:true})})
    await owner('Alice').click()
    await page.getByText('A1.txt',{exact:true}).click()
    await page.getByText('A3.txt',{exact:true}).click({modifiers:['Shift']})
    await expect(page.getByText('3 selected',{exact:false})).toBeVisible()
    await page.screenshot({path:path.join(root,'audit/evidence/usability-shortcuts/locks.png')})
    await owner('Bob').click()
    const bob=page.locator('[tabindex="0"]').filter({has:page.getByText('B1.txt',{exact:true})})
    await expect(bob).not.toHaveAttribute('style',/rgba\(74,158,255,0.5\)/)
    await page.getByText('A1.txt',{exact:true}).click()
    await page.getByText('B1.txt',{exact:true}).click({modifiers:['Shift']})
    await expect(page.getByText('4 selected',{exact:false})).toBeVisible()
    await page.getByPlaceholder('Filter by file or user…').fill('A')
    await page.getByText('A3.txt',{exact:true}).click()
    await page.getByText('A1.txt',{exact:true}).click({modifiers:['Shift']})
    await expect(page.getByText('3 selected',{exact:false})).toBeVisible()
    expect(errors).toEqual([])
  } finally {await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
})
