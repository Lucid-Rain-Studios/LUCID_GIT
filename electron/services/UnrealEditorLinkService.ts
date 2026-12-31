import * as dgram from 'dgram'
import * as fs from 'fs'
import * as net from 'net'
import * as path from 'path'
import { randomUUID } from 'crypto'
import { execFile } from 'child_process'
import { editorRunning } from './EnginePluginService'
import { logService } from './LogService'

// Opens assets in an Unreal Editor that is already running, through the engine's
// Python remote execution (see remote_execution.py in PythonScriptPlugin): editors
// answer a loopback multicast ping, then connect back over TCP to receive a script.
// Launching UnrealEditor.exe instead would always start a second editor.

const GROUP = '239.0.0.1'
const PORT = 6766
const HOST = '127.0.0.1'
const MARKER = 'LUCID_GIT_RESULT:'

export type AssetKind = 'asset' | 'map' | 'actor'
export interface EditorAsset {
  projectDir: string
  /** Long package name, e.g. /Game/Characters/BP_Hero */
  packageName: string
  kind: AssetKind
  /** The level that owns an external actor file. */
  levelPackage?: string
}
interface Message {
  type: string
  source: string
  dest?: string
  data?: Record<string, unknown>
}
export interface LinkOptions {
  port?: number
  discoverMs?: number
  connectMs?: number
  /** Loading a large level can take minutes. */
  replyMs?: number
}

async function manifestName(dir: string, extension: string): Promise<string | null> {
  try {
    const name = (await fs.promises.readdir(dir)).find(entry => entry.toLowerCase().endsWith(extension))
    return name ? name.slice(0, -extension.length) : null
  } catch { return null }
}

/** Map a working-copy file to the package name the editor knows it by. */
export async function resolveEditorAsset(repoPath: string, filePath: string): Promise<EditorAsset> {
  const root = path.resolve(repoPath)
  const parts = filePath.replace(/\\/g, '/').split('/').filter(Boolean)
  const match = /^(.+)\.(uasset|umap)$/i.exec(parts[parts.length - 1] ?? '')
  if (!match || parts.includes('..') || path.isAbsolute(filePath)) throw new Error('Only .uasset and .umap files can be opened in Unreal Editor.')
  if (!fs.existsSync(path.join(root, ...parts))) throw new Error(`"${filePath}" is not in your working copy, so Unreal Editor cannot open it.`)

  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i].toLowerCase() !== 'content') continue
    const owner = path.join(root, ...parts.slice(0, i))
    let projectDir = owner
    let mount: string | null = await manifestName(owner, '.uproject') ? 'Game' : null
    if (!mount) {
      mount = await manifestName(owner, '.uplugin')
      if (!mount) continue
      // A plugin's content mounts under the plugin name, inside the project above it.
      let found = false
      for (let up = i - 1; up >= 0 && !found; up--) {
        projectDir = path.join(root, ...parts.slice(0, up))
        found = await manifestName(projectDir, '.uproject') !== null
      }
      if (!found) continue
    }
    const inside = [...parts.slice(i + 1, -1), match[1]]
    const packageName = `/${mount}/${inside.join('/')}`
    if (/^__External(Actors|Objects)__$/i.test(inside[0])) {
      if (/^__ExternalObjects__$/i.test(inside[0])) throw new Error('This file stores level data, such as a folder or data layer. Unreal Editor cannot open it on its own.')
      // __ExternalActors__/<level path>/<x>/<xx>/<hash>
      return { projectDir, packageName, kind: 'actor', levelPackage: `/${mount}/${inside.slice(1, -3).join('/')}` }
    }
    return { projectDir, packageName, kind: match[2].toLowerCase() === 'umap' ? 'map' : 'asset' }
  }
  throw new Error(`"${filePath}" is not inside the Content folder of an Unreal project or plugin.`)
}

/** Python run inside the editor. JSON strings are valid Python string literals. */
export function openScript(asset: EditorAsset): string {
  return `import json, os, unreal

def _lucid_git_restore_window():
    # A minimized editor cannot be brought forward from outside.
    try:
        import ctypes
        from ctypes import wintypes
        user32 = ctypes.windll.user32
        def visit(hwnd, _):
            pid = wintypes.DWORD()
            user32.GetWindowThreadProcessId(wintypes.HWND(hwnd), ctypes.byref(pid))
            if pid.value == os.getpid() and user32.IsWindowVisible(wintypes.HWND(hwnd)) and user32.IsIconic(wintypes.HWND(hwnd)):
                user32.ShowWindow(wintypes.HWND(hwnd), 9)
            return True
        user32.EnumWindows(ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)(visit), 0)
    except Exception:
        pass

# Worlds and packages must not stay referenced while a level loads, or the engine
# treats them as leaked. These helpers hand back plain strings only.
def _lucid_git_level():
    world = unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem).get_editor_world()
    return world.get_outermost().get_name() if world else ''

def _lucid_git_playing():
    return unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem).get_game_world() is not None

def _lucid_git_unsaved_level():
    return len(unreal.EditorLoadingAndSavingUtils.get_dirty_map_packages()) > 0

def _lucid_git_open(package, kind, level):
    if kind == 'actor':
        if _lucid_git_level().lower() != level.lower():
            return 'level-not-open'
        actors = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
        for actor in actors.get_all_level_actors():
            if actor.get_package().get_name().lower() == package.lower():
                actors.set_selected_level_actors([actor])
                unreal.SystemLibrary.execute_console_command(None, 'CAMERA ALIGN ACTIVEVIEWPORTONLY')
                return 'ok'
        return 'actor-not-loaded'
    if kind == 'map':
        if _lucid_git_level().lower() == package.lower():
            return 'ok'
        if _lucid_git_playing():
            return 'playing'
        # Loading a level discards unsaved changes without asking.
        if _lucid_git_unsaved_level():
            return 'unsaved-level'
        unreal.EditorLoadingAndSavingUtils.load_map(package)
        return 'ok' if _lucid_git_level().lower() == package.lower() else 'failed'
    found = unreal.AssetRegistryHelpers.get_asset_registry().get_assets_by_package_name(package)
    if not found:
        return 'not-found'
    asset = found[0].get_asset()
    if not asset:
        return 'failed'
    return 'ok' if unreal.get_editor_subsystem(unreal.AssetEditorSubsystem).open_editor_for_assets([asset]) else 'failed'

_lucid_git_restore_window()
_lucid_git_status = _lucid_git_open(${JSON.stringify(asset.packageName)}, ${JSON.stringify(asset.kind)}, ${JSON.stringify(asset.levelPackage ?? '')})
print(${JSON.stringify(MARKER)} + json.dumps({'status': _lucid_git_status, 'pid': os.getpid()}))
`
}

function failure(status: string, asset: EditorAsset): string {
  switch (status) {
    case 'unsaved-level': return 'The level open in Unreal Editor has unsaved changes. Save it there first, then try again.'
    case 'playing': return 'Unreal Editor is running a play session. Stop it first, then try again.'
    case 'level-not-open': return `This file is an actor in the level ${asset.levelPackage}. Open that level in Unreal Editor first, then try again to select the actor.`
    case 'actor-not-loaded': return `The level ${asset.levelPackage} is open, but this actor is not loaded. Load its World Partition region first, then try again.`
    case 'not-found': return `Unreal Editor does not know the asset ${asset.packageName}. It may still be scanning files.`
    default: return `Unreal Editor could not open ${asset.packageName}. Its Output Log may say why.`
  }
}

function parse(bytes: Buffer): Message | null {
  try {
    const value = JSON.parse(bytes.toString('utf8'))
    return value?.magic === 'ue_py' && value.version === 1 && typeof value.type === 'string' && typeof value.source === 'string' ? value : null
  } catch { return null }
}

const samePath = (a: string, b: string) => {
  const clean = (value: string) => {
    let full = path.resolve(value)
    try { full = fs.realpathSync.native(full) } catch { /* compare as written */ }
    return process.platform === 'linux' ? full : full.toLowerCase()
  }
  return clean(a) === clean(b)
}

/** Run a script in the editor that has this project open, and return its printed output. */
export async function runInEditor(projectDir: string, script: string, options: LinkOptions = {}): Promise<string> {
  const { port = PORT, discoverMs = 3000, connectMs = 10_000, replyMs = 600_000 } = options
  const self = randomUUID()
  const encode = (type: string, dest?: string, data?: object) => Buffer.from(JSON.stringify({ version: 1, magic: 'ue_py', type, source: self, dest, data }))
  const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true })
  const server = net.createServer()
  const timers: NodeJS.Timeout[] = []
  let channel: net.Socket | undefined
  let node: string | undefined
  try {
    return await new Promise<string>((resolve, reject) => {
      const others = new Set<string>()
      const send = (message: Buffer) => udp.send(message, port, GROUP, error => { if (error) reject(error) })
      const expire = (ms: number, error: () => Error | Promise<Error>) => {
        const timer = setTimeout(() => { void Promise.resolve(error()).then(reject, reject) }, ms)
        timers.push(timer)
        return timer
      }
      const discovery = expire(discoverMs, async () => {
        if (others.size) return new Error(`Unreal Editor is open with a different project (${[...others].join(', ')}). Open this repository's project first.`)
        if (!await editorRunning().catch(() => true)) return new Error('Unreal Editor is not open. Open this project in Unreal Editor first, then try again.')
        return new Error('Unreal Editor did not answer. It may be busy or showing a dialog. If this keeps happening, turn on Project Settings > Plugins > Python > "Enable Remote Execution" in Unreal Editor.')
      })
      udp.on('error', reject)
      server.on('error', reject)

      udp.on('message', bytes => {
        const message = parse(bytes)
        if (!message || node || message.type !== 'pong' || message.source === self || (message.dest && message.dest !== self)) return
        const project = message.data?.project_root
        if (typeof project !== 'string') return
        if (!samePath(project, projectDir)) { others.add(String(message.data?.project_name ?? project)); return }
        node = message.source
        clearTimeout(discovery)
        const target = node
        server.listen(0, HOST, () => {
          const open = () => send(encode('open_connection', target, { command_ip: HOST, command_port: (server.address() as net.AddressInfo).port }))
          open()
          const connecting = expire(connectMs, () => new Error('Unreal Editor did not accept the connection. It may be busy; try again in a moment.'))
          server.once('connection', socket => {
            clearTimeout(connecting)
            channel = socket
            expire(replyMs, () => new Error('Unreal Editor has not finished opening the file. Check whether it is showing a dialog.'))
            const chunks: Buffer[] = []
            socket.on('data', chunk => {
              // Replies are unframed JSON, so keep collecting until it parses.
              chunks.push(chunk)
              const reply = parse(Buffer.concat(chunks))
              if (reply?.type !== 'command_result') return
              const output = Array.isArray(reply.data?.output) ? reply.data.output as Array<{ output?: unknown }> : []
              if (reply.data?.success) resolve(output.map(line => String(line?.output ?? '')).join('\n'))
              else reject(new Error(`Unreal Editor reported an error: ${String(reply.data?.result ?? 'unknown')}`))
            })
            socket.on('error', reject)
            socket.on('close', () => reject(new Error('Unreal Editor closed the connection before finishing.')))
            // Not "unattended": that mode suppresses prompts the user should see.
            socket.write(encode('command', target, { command: script, unattended: false, exec_mode: 'ExecuteFile' }))
          })
        })
      })

      udp.bind(port, HOST, () => {
        try {
          udp.setMulticastInterface(HOST)
          udp.setMulticastLoopback(true)
          udp.setMulticastTTL(0) // never leaves this computer
          udp.addMembership(GROUP, HOST)
        } catch (error) { reject(error); return }
        const ping = () => { if (!node) send(encode('ping')) }
        ping()
        timers.push(setInterval(ping, 500))
      })
    })
  } finally {
    timers.forEach(timer => clearTimeout(timer))
    if (node) await new Promise<void>(done => udp.send(encode('close_connection', node), port, GROUP, () => done()))
    channel?.destroy()
    if (server.listening) server.close()
    udp.close()
  }
}

/** Windows only lets the foreground app, or a process it starts, hand focus over. */
function focusEditor(pid: number): void {
  if (process.platform !== 'win32' || !Number.isInteger(pid)) return
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$null = (New-Object -ComObject WScript.Shell).AppActivate(${pid})`],
    { windowsHide: true, timeout: 10_000 }, error => {
      if (error) logService.warn('unreal.openInEditor', `Could not bring Unreal Editor forward: ${error.message}`)
    })
}

class UnrealEditorLinkService {
  private opening: string | null = null

  async open(repoPath: string, filePath: string): Promise<void> {
    // An editor serves one command connection at a time.
    if (this.opening) throw new Error(`Unreal Editor is still opening "${this.opening}".`)
    this.opening = filePath
    try {
      const asset = await resolveEditorAsset(repoPath, filePath)
      const output = await runInEditor(asset.projectDir, openScript(asset))
      const line = output.split(/\r?\n/).find(entry => entry.startsWith(MARKER))
      if (!line) throw new Error(failure('failed', asset))
      const { status, pid } = JSON.parse(line.slice(MARKER.length)) as { status: string; pid: number }
      if (status !== 'ok') throw new Error(failure(status, asset))
      focusEditor(pid)
    } finally { this.opening = null }
  }
}

export const unrealEditorLinkService = new UnrealEditorLinkService()
