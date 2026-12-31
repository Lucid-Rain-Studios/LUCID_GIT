const { test, expect, chromium } = require('@playwright/test')
const fs = require('node:fs')
const path = require('node:path')

test('Timeline file ranges follow visible order, keep an anchor, and prune hidden or refreshed rows', async () => {
  const root = path.resolve(__dirname, '..')
  const { outputFiles } = await require('esbuild').build({
    absWorkingDir: root, bundle: true, write: false, outfile: 'timeline-selection.js',
    stdin: { resolveDir: root, loader: 'jsx', contents: `
      import React, {useState} from 'react'
      import {createRoot} from 'react-dom/client'
      import {FileTree} from './src/components/changes/FileTree'
      import {useDialogStore} from './src/stores/dialogStore'
      useDialogStore.setState({confirm: async args => {window.confirmations.push(args); return false}})
      const initial = ['root.txt','Folder/a.txt','Folder/b.txt','last.txt'].map((path,i)=>({path,
        staged:i===1,indexStatus:i===1?'M':' ',workingStatus:'M'}))
      function Fixture() {
        const [files,setFiles]=useState(initial), [selected,setSelected]=useState(null)
        const [repo,setRepo]=useState('repo'), [checked,setChecked]=useState(new Set())
        window.remove = () => setFiles(previous=>previous.filter(f=>f.path!=='Folder/b.txt'))
        window.switchRepo = () => setRepo('other')
        return <FileTree files={files} repoPath={repo} selectedPath={selected} locks={[]}
          currentUserName={null} isLoading={false} onSelect={file=>setSelected(file.path)} onRefresh={()=>{}}
          deferredStagePaths={checked} onSetDeferredStagePaths={paths=>setChecked(new Set(paths))}
          onToggleDeferredStagePath={path=>setChecked(previous=>new Set([...previous,path]))}/>
      }
      createRoot(document.getElementById('root')).render(<Fixture/>)
    ` },
  })
  const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
  const browser = await chromium.launch(fs.existsSync(chrome) ? { executablePath: chrome } : {})
  try {
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.setContent('<div id="root" style="width:650px;height:650px;display:flex"></div>')
    await page.evaluate(() => {
      window.confirmations = []; window.writes = []
      window.lucidGit = { mergeInProgress: async () => null, pausedOperation: async () => null,
        stage: async () => window.writes.push('stage'), unstage: async () => window.writes.push('unstage'),
        discard: async () => window.writes.push('discard') }
    })
    await page.addScriptTag({content: outputFiles.find(file=>file.path.endsWith('.js')).text})
    await page.getByText('root.txt', {exact:true}).click()
    await page.getByText('b.txt', {exact:true}).click({modifiers:['Shift']})
    await expect(page.getByText('3 files selected', {exact:true})).toBeVisible()
    // Shrinking keeps the first clicked anchor instead of using the last range endpoint.
    await page.getByText('a.txt', {exact:true}).click({modifiers:['Shift']})
    await expect(page.getByText('2 files selected', {exact:true})).toBeVisible()
    await page.getByRole('button', {name:'Discard selected',exact:true}).click()
    expect(await page.evaluate(()=>window.confirmations[0].message)).toContain('2 selected files')
    await expect(page.getByText('2 files selected', {exact:true})).toBeVisible()
    await page.getByRole('button', {name:'Clear',exact:true}).click()
    await page.getByText('root.txt', {exact:true}).click()
    await page.getByText('last.txt', {exact:true}).click({modifiers:['Control']})
    await expect(page.getByText('2 files selected', {exact:true})).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', {name:'Discard selected',exact:true})).toHaveCount(0)

    await page.getByTitle('Content Browser', {exact:true}).click()
    // Tree display puts folder children before root files, unlike input order.
    await page.getByText('b.txt', {exact:true}).click()
    await page.getByText('root.txt', {exact:true}).click({modifiers:['Shift']})
    await expect(page.getByText('2 files selected', {exact:true})).toBeVisible()
    await page.getByText('Folder', {exact:true}).click()
    await expect(page.getByText('1 file selected', {exact:true})).toBeVisible()
    await page.getByText('Folder', {exact:true}).click()
    await page.getByText('a.txt', {exact:true}).click()
    await page.getByText('b.txt', {exact:true}).click({modifiers:['Shift']})
    await page.evaluate(()=>window.remove())
    await expect(page.getByText('1 file selected', {exact:true})).toBeVisible()
    await page.evaluate(()=>window.switchRepo())
    await expect(page.getByRole('button', {name:'Discard selected',exact:true})).toHaveCount(0)
    expect(await page.evaluate(()=>window.writes)).toEqual([])
    expect(errors).toEqual([])
  } finally { await browser.close() }
})
