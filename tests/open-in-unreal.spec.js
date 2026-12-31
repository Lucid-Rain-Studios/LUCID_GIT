const { test, expect } = require('@playwright/test')
const fs = require('fs')
const net = require('net')
const dgram = require('dgram')
const path = require('path')
const { tmpDir, cleanup, DIST } = require('./helpers')
const { component, find, store } = require('./renderer-harness')
const { resolveEditorAsset, openScript, runInEditor } = require(path.join(DIST, 'services/UnrealEditorLinkService'))
test.afterAll(cleanup)

function repo(...files) {
  const dir = tmpDir('lg-ue-open-')
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), '{}')
  }
  return dir
}

test('working-copy files map to the package names Unreal uses', async () => {
  const actor = 'Game/Content/__ExternalActors__/Maps/Main/A/BC/0123456789ABCDEFGHIJKL.uasset'
  const object = 'Game/Content/__ExternalObjects__/Maps/Main/A/BC/0123456789ABCDEFGHIJKL.uasset'
  const dir = repo('Game/Sample.uproject', 'Game/Content/Characters/BP_Hero.uasset', 'Game/Content/Maps/Main.umap', actor, object,
    'Game/Plugins/Folder/Tools.uplugin', 'Game/Plugins/Folder/Content/Sub/M_Tool.uasset', 'Loose/Content/Lost.uasset', 'Game/Readme.txt')
  const projectDir = path.join(dir, 'Game')
  expect(await resolveEditorAsset(dir, 'Game/Content/Characters/BP_Hero.uasset')).toEqual({ projectDir, packageName: '/Game/Characters/BP_Hero', kind: 'asset' })
  expect(await resolveEditorAsset(dir, 'Game\\Content\\Maps\\Main.umap')).toEqual({ projectDir, packageName: '/Game/Maps/Main', kind: 'map' })
  // The mount name is the .uplugin file name, not its folder.
  expect(await resolveEditorAsset(dir, 'Game/Plugins/Folder/Content/Sub/M_Tool.uasset')).toEqual({ projectDir, packageName: '/Tools/Sub/M_Tool', kind: 'asset' })
  expect(await resolveEditorAsset(dir, actor)).toMatchObject({ projectDir, kind: 'actor', levelPackage: '/Game/Maps/Main' })
  await expect(resolveEditorAsset(dir, object)).rejects.toThrow(/level data/)
  await expect(resolveEditorAsset(dir, 'Loose/Content/Lost.uasset')).rejects.toThrow(/not inside the Content folder/)
  await expect(resolveEditorAsset(dir, 'Game/Content/Deleted.uasset')).rejects.toThrow(/not in your working copy/)
  await expect(resolveEditorAsset(dir, 'Game/Readme.txt')).rejects.toThrow(/Only \.uasset/)
  await expect(resolveEditorAsset(dir, '../Game/Content/Maps/Main.umap')).rejects.toThrow(/Only \.uasset/)
})

test('level changes are guarded and file names are escaped in the editor script', () => {
  const script = openScript({ projectDir: 'x', packageName: '/Game/It"s\n', kind: 'map' })
  expect(script).toContain(String.raw`_lucid_git_open("/Game/It\"s\n", "map", "")`)
  expect(script.indexOf("return 'unsaved-level'")).toBeLessThan(script.indexOf('.load_map('))
})

// Speaks the editor side of Epic's protocol on a private port.
async function fakeEditor(project, reply) {
  const port = 20000 + Math.floor(Math.random() * 20000), commands = [], id = 'editor-' + port
  const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true })
  const send = (type, dest, data) => Buffer.from(JSON.stringify({ version: 1, magic: 'ue_py', type, source: id, dest, data }))
  udp.on('message', bytes => {
    const message = JSON.parse(bytes)
    if (message.type === 'ping') udp.send(send('pong', message.source, { project_root: project, project_name: path.basename(project) }), port, '239.0.0.1')
    if (message.type === 'open_connection' && message.dest === id) {
      const socket = net.connect(message.data.command_port, message.data.command_ip)
      socket.on('error', () => {})
      socket.once('data', data => {
        commands.push(JSON.parse(data).data)
        const bytes = send('command_result', message.source, reply)
        // Split inside the message: TCP gives no message boundaries.
        socket.write(bytes.subarray(0, 25)); setTimeout(() => socket.write(bytes.subarray(25)), 30)
      })
    }
  })
  await new Promise(resolve => udp.bind(port, '127.0.0.1', resolve))
  udp.setMulticastInterface('127.0.0.1'); udp.setMulticastTTL(0); udp.addMembership('239.0.0.1', '127.0.0.1')
  return { port, commands, close: () => udp.close() }
}

test('a script runs in the editor that has the project open', async () => {
  const dir = repo('Sample.uproject')
  const editor = await fakeEditor(dir.replace(/\\/g, '/') + '/', { success: true, result: 'None', output: [{ type: 'Info', output: 'hello é' }] })
  try {
    expect(await runInEditor(dir, 'print(1)', { port: editor.port })).toBe('hello é')
    expect(editor.commands).toEqual([{ command: 'print(1)', unattended: false, exec_mode: 'ExecuteFile' }])
  } finally { editor.close() }
})

test('an editor with another project is never sent a script', async () => {
  const dir = repo('Sample.uproject'), other = repo('Other.uproject')
  const editor = await fakeEditor(other, { success: true, result: 'None', output: [] })
  try {
    await expect(runInEditor(dir, 'print(1)', { port: editor.port, discoverMs: 700 })).rejects.toThrow(/open with a different project/)
    expect(editor.commands).toEqual([])
  } finally { editor.close() }
})

test('script errors reach the caller', async () => {
  const dir = repo('Sample.uproject')
  const editor = await fakeEditor(dir, { success: false, result: 'Traceback: boom', output: [] })
  try { await expect(runInEditor(dir, 'x', { port: editor.port })).rejects.toThrow(/boom/) } finally { editor.close() }
})

test('menu item needs a detected project, respects the hide setting and reports failures', async () => {
  const calls = [], alerts = [], removed = [], shown = []
  let closed = 0, fail = false
  const render = (unrealProject, unreal) => component('src/components/shared/OpenInUnrealAction.tsx', {
    '@/ipc': { ipc: { ueOpenInEditor: async (...args) => { calls.push(args); if (fail) throw new Error('Not open') } } },
    '@/stores/repoStore': { useRepoStore: store({ unrealProject }) },
    '@/stores/featureStore': { useFeatureStore: store({ unreal }) },
    '@/stores/dialogStore': { useDialogStore: store({ alert: async opts => { alerts.push(opts) } }) },
    '@/stores/statusToastStore': { useStatusToastStore: store({ show: message => { shown.push(message); return 7 }, remove: id => removed.push(id) }) },
  }, { Error }).render('OpenInUnrealAction', { repoPath: 'repo', filePath: 'Content/A.uasset', onClose: () => { closed++ } })
  expect(render(null, 'auto')).toBeNull()
  expect(render(null, 'show')).toBeNull()
  expect(render({ name: 'G' }, 'hide')).toBeNull()
  const item = find(render({ name: 'G' }, 'auto'), node => node.props?.label === 'Open in Unreal Editor')
  item.props.onClick(); await new Promise(setImmediate)
  expect(calls).toEqual([['repo', 'Content/A.uasset']]); expect(closed).toBe(1)
  expect(shown[0]).toContain('A.uasset'); expect(alerts).toEqual([])
  fail = true
  item.props.onClick(); await new Promise(setImmediate)
  expect(removed).toEqual([7]); expect(alerts[0].message).toBe('Not open')
})
