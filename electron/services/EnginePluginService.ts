import { app } from 'electron'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import zlib from 'node:zlib'
import type {
  DriveZip, EngineInfo, EnginePluginConfig, EnginePluginInstallResult, EnginePluginOverview, EnginePluginPlan,
  EnginePluginProgress, PluginPlanItem, PublishedPackage, PublishedPlugin, PublishResult,
} from '../enginePluginTypes'
import { isRecord, readJson, writeJson } from '../util/json-store'
import { readZipEntries, readZipIndex, type ZipEntry, type ZipIndex, type ZipSource } from '../util/zip-reader'
import { driveFolderService, parseDriveFolderId } from './DriveFolderService'
import { unrealService } from './UnrealService'

// Installs the team's Unreal Engine plugins from a shared zip.
//
// Only Engine/Plugins/Marketplace is ever changed. Epic ships plugins elsewhere
// under Engine/Plugins that can share a name with a team plugin (GitSourceControl
// does), and removing those would damage the engine.

const CONFIG_PATH = '.lucid-git/engine-plugins.json'
const WORK_DIR = '.lucid-git-plugins'
const SHA256 = /^[\da-f]{64}$/
const COMPARE_CONTENT = /\.(dll|modules|uplugin)$/i
const SPARE_BYTES = 1024 ** 3
/** Recognised by isCancellation. */
const CANCELLED = 'Engine plugin update cancelled.'
const STALE = 'The installed plugins or the published package changed since you reviewed this update. Check again before installing.'

type Progress = (progress: EnginePluginProgress) => void
interface PackagePlugin { name: string; path: string; root: string; descriptor: ZipEntry; entries: ZipEntry[] }
interface InstalledPlugin { name: string; dir: string; descriptor: string }
interface Descriptor { friendlyName: string; version: string; engineVersion: string | null }
interface Receipt { digest: string; dir: string }
interface Move { from: string; to: string }
interface Journal { names: string[]; moves: Move[] }

interface Deps {
  drive: { listZips(url: string, signal?: AbortSignal): Promise<DriveZip[]>; openZip(id: string, signal?: AbortSignal): Promise<ZipSource> }
  detect(repoPath: string): Promise<{ engineAssociation?: string; uprojectPath: string } | null>
  /** Install folders registered for an engine association, best first. */
  engineCandidates(association: string): Promise<string[]>
  /** Slower or less certain places, used when none of those is an engine. */
  moreEngineCandidates(association: string): Promise<string[]>
  /** File remembering the engine folders picked by hand on this computer. */
  chosenEnginesFile(): string
  editorRunning(): Promise<boolean>
  freeBytes(dir: string): Promise<number>
}

const key = (value: string) => value.toLowerCase()
const isInside = (parent: string, child: string) => key(child).startsWith(key(parent) + path.sep)
const exists = (file: string) => fs.promises.lstat(file).then(() => true, () => false)
const majorMinor = (version: unknown) => typeof version === 'string' ? version.match(/^\d+\.\d+/)?.[0] ?? null : null
const run = (file: string, args: string[], env?: Record<string, string>) => new Promise<string>((resolve, reject) =>
  execFile(file, args, { windowsHide: true, timeout: 10_000, env: { ...process.env, ...env }, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout)))

async function registeredEngines(association: string): Promise<string[]> {
  if (process.platform !== 'win32' || !/^[\w{}. -]+$/.test(association)) return []
  const query = async (hive: string, name: string) => {
    const output = await run('reg', ['query', hive, '/v', name]).catch(() => '')
    return output.match(/\sREG_SZ\s+(.+)/)?.[1].trim()
  }
  const [launcher, custom] = await Promise.all([
    query(`HKLM\\SOFTWARE\\EpicGames\\Unreal Engine\\${association}`, 'InstalledDirectory'),
    query('HKCU\\SOFTWARE\\Epic Games\\Unreal Engine\\Builds', association),
  ])
  return [launcher, custom].filter((dir): dir is string => !!dir)
}

const REGISTERED = `[Console]::OutputEncoding = [Text.Encoding]::UTF8
[Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\\SOFTWARE\\EpicGames\\Unreal Engine\\' + $env:LG_ENGINE, 'InstalledDirectory', '')
[Microsoft.Win32.Registry]::GetValue('HKEY_CURRENT_USER\\SOFTWARE\\Epic Games\\Unreal Engine\\Builds', $env:LG_ENGINE, '')`

/** `reg` prints in the console code page, which loses some non-English folder names, so read those again as UTF-8. */
async function unregisteredEngines(association: string): Promise<string[]> {
  if (process.platform !== 'win32' || !/^[\w{}. -]+$/.test(association)) return []
  const registry = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', REGISTERED], { LG_ENGINE: association }).catch(() => '')
  const launcher = await fs.promises.readFile(path.join(process.env['PROGRAMDATA'] ?? 'C:\\ProgramData', 'Epic', 'UnrealEngineLauncher', 'LauncherInstalled.dat'), 'utf8').catch(() => '')
  return [
    ...registry.split(/\r?\n/).map(line => line.trim()),
    ...launcherEngines(launcher, association),
    path.join(process.env['PROGRAMFILES'] ?? 'C:\\Program Files', 'Epic Games', `UE_${association}`),
  ].filter(Boolean)
}

/** Epic Games Launcher's own list of installs, on whichever drive they are. */
export function launcherEngines(text: string, association: string): string[] {
  let value: unknown
  try { value = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { return [] }
  const list = isRecord(value) && Array.isArray(value.InstallationList) ? value.InstallationList : []
  return list.flatMap(item => isRecord(item) && item.AppName === `UE_${association}` && isText(item.InstallLocation, 4096) ? [item.InstallLocation] : [])
}

async function readEngine(dir: string): Promise<EngineInfo | null> {
  const root = path.resolve(dir)
  try {
    const build = JSON.parse(await fs.promises.readFile(path.join(root, 'Engine', 'Build', 'Build.version'), 'utf8'))
    return { root, version: `${build.MajorVersion}.${build.MinorVersion}` }
  } catch { return null } // stale registration, or not an engine
}

export async function editorRunning(): Promise<boolean> {
  const output = await run('tasklist', ['/fo', 'csv', '/nh'])
  return /^"(UnrealEditor|UE4Editor)[^"]*\.exe"/im.test(output)
}

const defaultDeps: Deps = {
  drive: driveFolderService,
  detect: repoPath => unrealService.detect(repoPath),
  engineCandidates: registeredEngines,
  moreEngineCandidates: unregisteredEngines,
  chosenEnginesFile: () => path.join(app.getPath('userData'), 'lucid-git-engine-folders.json'),
  editorRunning,
  freeBytes: async dir => { const stat = await fs.promises.statfs(dir); return stat.bavail * stat.bsize },
}

function readDescriptor(content: Buffer): Descriptor {
  let value: unknown
  try { value = JSON.parse(content.toString('utf8').replace(/^\uFEFF/, '')) } catch { value = null }
  const raw = isRecord(value) ? value : {}
  const text = (field: unknown) => typeof field === 'string' || typeof field === 'number' ? String(field).trim().slice(0, 120) : ''
  return { friendlyName: text(raw.FriendlyName), version: text(raw.VersionName) || text(raw.Version), engineVersion: majorMinor(raw.EngineVersion) }
}

/** Group a zip's files by plugin. Like Unreal, a folder with a `.uplugin` is a plugin and anything below belongs to it. */
export function packagePlugins(index: ZipIndex): { plugins: PackagePlugin[]; loose: string[] } {
  const roots = new Map<string, ZipEntry>()
  for (const entry of index.entries) {
    if (!/\.uplugin$/i.test(entry.path)) continue
    const root = path.posix.dirname(entry.path)
    if (root === '.') throw new Error('Put each plugin in its own folder inside the zip.')
    if (roots.has(key(root))) throw new Error(`${root} contains more than one .uplugin file.`)
    roots.set(key(root), entry)
  }
  const rootOf = (file: string) => {
    let found: string | null = null
    for (let at = file.indexOf('/'); at >= 0 && !found; at = file.indexOf('/', at + 1)) if (roots.has(key(file.slice(0, at)))) found = file.slice(0, at)
    return found
  }
  const plugins = new Map<string, PackagePlugin>(), loose: string[] = []
  for (const entry of index.entries) {
    const root = rootOf(entry.path)
    if (!root) { loose.push(entry.path); continue }
    let plugin = plugins.get(key(root))
    if (!plugin) {
      const descriptor = roots.get(key(root))!
      const parts = root.split('/'), marketplace = parts.findIndex(part => key(part) === 'marketplace')
      const below = parts.slice(marketplace + 1)
      if (!below.length) throw new Error('Put each plugin in its own folder inside Marketplace.')
      plugin = { name: path.posix.basename(descriptor.path).replace(/\.uplugin$/i, ''), path: below.join('/'), root, descriptor, entries: [] }
      plugins.set(key(root), plugin)
    }
    plugin.entries.push(entry)
  }
  const names = new Set<string>()
  for (const plugin of plugins.values()) {
    if (names.has(key(plugin.name))) throw new Error(`The zip contains the plugin ${plugin.name} more than once.`)
    names.add(key(plugin.name))
  }
  return { plugins: [...plugins.values()], loose }
}

const relative = (plugin: PackagePlugin, entry: ZipEntry) => entry.path.slice(plugin.root.length + 1)

function pluginDigest(plugin: PackagePlugin, hashes: Map<string, string>): string {
  const hash = createHash('sha256')
  const files = plugin.entries.map(entry => ({ file: relative(plugin, entry), entry })).sort((a, b) => a.file < b.file ? -1 : 1)
  for (const { file, entry } of files) hash.update(`${file}\0${entry.size}\0${hashes.get(entry.path)}\n`)
  return hash.digest('hex')
}

/** Every plugin below `dir`. Folders inside a plugin are not searched, matching Unreal. */
export async function findInstalledPlugins(dir: string): Promise<InstalledPlugin[]> {
  const found: InstalledPlugin[] = []
  let level = [dir]
  for (let depth = 0; level.length && depth < 8; depth++) {
    const next: string[] = []
    await eachLimit(level, 32, async folder => {
      const entries = await fs.promises.readdir(folder, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return []
        throw error
      })
      const descriptors = entries.filter(entry => entry.isFile() && /\.uplugin$/i.test(entry.name))
      if (descriptors.length && folder !== dir) {
        for (const entry of descriptors) found.push({ name: entry.name.replace(/\.uplugin$/i, ''), dir: folder, descriptor: path.join(folder, entry.name) })
      } else for (const entry of entries) {
        if (entry.isDirectory()) next.push(path.join(folder, entry.name))
        else if (entry.isSymbolicLink() && (await fs.promises.stat(path.join(folder, entry.name)).catch(() => null))?.isDirectory()) next.push(path.join(folder, entry.name))
      }
    })
    level = next
  }
  return found
}

async function eachLimit<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) await work(items[next++]) }))
}

/** Whether an installed copy that has no receipt holds the same files as the zip. */
async function matchesPackage(dir: string, plugin: PackagePlugin, contents: boolean): Promise<boolean> {
  let same = true
  await eachLimit(plugin.entries, 16, async entry => {
    if (!same) return
    const file = path.join(dir, ...relative(plugin, entry).split('/'))
    const stat = await fs.promises.stat(file).catch(() => null)
    if (!stat?.isFile() || stat.size !== entry.size) { same = false; return }
    if (!contents || !COMPARE_CONTENT.test(entry.path)) return
    let crc = 0
    for await (const chunk of fs.createReadStream(file)) crc = zlib.crc32(chunk as Buffer, crc)
    if (crc !== entry.crc) same = false
  })
  return same
}

/** Antivirus and indexers hold new files briefly; Windows refuses the rename until they let go. */
async function move(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try { return await fs.promises.rename(from, to) } catch (error) {
      if (attempt >= 6 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      await new Promise(resolve => setTimeout(resolve, 100 * 2 ** attempt))
    }
  }
}

function explain(error: unknown): Error {
  const code = (error as NodeJS.ErrnoException)?.code
  if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
    return new Error('Windows did not allow changes to the engine folder. Close Unreal Engine and any program using the plugins, then try again. If it still fails, run Lucid Git as administrator.', { cause: error })
  }
  if (code === 'ENOSPC') return new Error('The engine drive is full. Free some space and try again.', { cause: error })
  return error instanceof Error ? error : new Error(String(error))
}

const isText = (value: unknown, max = 512): value is string => typeof value === 'string' && value.length <= max
function isPackage(value: unknown): value is PublishedPackage {
  return isRecord(value) && isText(value.fileId, 128) && /^[\w-]+$/.test(value.fileId) && isText(value.name) && isText(value.folder) && Number.isSafeInteger(value.size) &&
    isText(value.indexSha256) && SHA256.test(value.indexSha256) && (value.engineVersion === null || majorMinor(value.engineVersion) === value.engineVersion) && isText(value.publishedAt) &&
    Array.isArray(value.retired) && value.retired.every(name => isText(name)) &&
    Array.isArray(value.plugins) && value.plugins.every(plugin => isRecord(plugin) && isText(plugin.name) && isText(plugin.friendlyName) && isText(plugin.version) && isText(plugin.path) && isText(plugin.digest) && SHA256.test(plugin.digest))
}

export class EnginePluginService {
  private active: { controller: AbortController; cancellable: boolean } | null = null
  private indexes = new Map<string, ZipIndex>()
  private deps: Deps
  constructor(deps: Partial<Deps> = {}) { this.deps = { ...defaultDeps, ...deps } }

  loadConfig(repoPath: string): EnginePluginConfig | null {
    let text: string
    try { text = fs.readFileSync(path.join(repoPath, CONFIG_PATH), 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    let value: unknown
    try { value = JSON.parse(text) } catch { value = null }
    if (!isRecord(value) || value.version !== 1 || !isText(value.folderUrl) || !Array.isArray(value.packages) || !value.packages.every(isPackage) ||
        (value.showInTools !== undefined && typeof value.showInTools !== 'boolean')) {
      throw new Error(`${CONFIG_PATH} is not valid. Restore it from Git, or update Lucid Git if a newer version wrote it.`)
    }
    return value as unknown as EnginePluginConfig
  }

  private async saveConfig(repoPath: string, config: EnginePluginConfig): Promise<void> {
    const file = path.join(repoPath, CONFIG_PATH), temp = `${file}.${randomUUID()}.tmp`
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    try {
      await fs.promises.writeFile(temp, JSON.stringify(config, null, 2) + '\n', 'utf8')
      await fs.promises.rename(temp, file)
    } finally { await fs.promises.rm(temp, { force: true }) }
  }

  async saveFolder(repoPath: string, folderUrl: string): Promise<EnginePluginConfig> {
    const id = parseDriveFolderId(folderUrl)
    const config: EnginePluginConfig = { ...(this.loadConfig(repoPath) ?? { version: 1, packages: [] }), folderUrl: `https://drive.google.com/drive/folders/${id}` }
    // Reading it once proves the link is public before it is shared with the team.
    await this.deps.drive.listZips(config.folderUrl)
    await this.saveConfig(repoPath, config)
    return config
  }

  async setShowInTools(repoPath: string, showInTools: boolean): Promise<EnginePluginConfig> {
    const current = this.loadConfig(repoPath)
    if (!current) throw new Error('Set the Google Drive folder first.')
    const config = { ...current, showInTools: showInTools === true }
    await this.saveConfig(repoPath, config)
    return config
  }

  /** Identifies what the team is offered in Tools; null when nothing is published or an admin turned it off. */
  offered(repoPath: string): string | null {
    const config = this.loadConfig(repoPath)
    return config?.packages.length && config.showInTools !== false ? config.packages.map(pack => pack.indexSha256).join() : null
  }

  /** False when an admin has turned plugin updates off for the rest of the team. */
  isOpenToTeam(repoPath: string): boolean {
    return this.loadConfig(repoPath)?.showInTools !== false
  }

  async listZips(repoPath: string): Promise<DriveZip[]> {
    const config = this.loadConfig(repoPath)
    if (!config) throw new Error('Set the Google Drive folder first.')
    return this.deps.drive.listZips(config.folderUrl)
  }

  async overview(repoPath: string): Promise<EnginePluginOverview> {
    const config = this.loadConfig(repoPath)
    try { return { config, engine: await this.findEngine(repoPath), engineProblem: null } } catch (error) {
      return { config, engine: null, engineProblem: (error as Error).message }
    }
  }

  async findEngine(repoPath: string): Promise<EngineInfo> {
    const project = await this.deps.detect(repoPath)
    if (!project) throw new Error('No Unreal project was found in this repository.')
    const association = project.engineAssociation ?? '', wanted = majorMinor(association)
    const firstOf = async (candidates: string[]) => {
      for (const candidate of candidates) {
        const engine = await readEngine(candidate)
        if (engine && (!wanted || engine.version === wanted)) return engine
      }
      return null
    }
    const chosen = this.chosenEngines()[association || key(project.uprojectPath)]
    let engine = chosen ? await firstOf([chosen]) : null
    if (association) {
      engine ??= await firstOf(await this.deps.engineCandidates(association)) ?? await firstOf(await this.deps.moreEngineCandidates(association))
    } else {
      // A project without an association belongs to the engine source tree that contains it.
      engine ??= await firstOf(parents(path.dirname(project.uprojectPath)))
    }
    if (engine) return engine
    throw new Error(association
      ? `Unreal Engine ${wanted ?? 'for this project'} was not found on this computer. If it is installed, choose its folder.`
      : 'This project does not say which Unreal Engine it uses. Choose the engine folder.')
  }

  private chosenEngines(): Record<string, string> {
    try {
      const value = readJson(this.deps.chosenEnginesFile(), isRecord, {})
      return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => isText(entry[1], 4096)))
    } catch { return {} } // Automatic lookup still works.
  }

  /** Use a folder picked by hand on this computer, for every project with the same engine association. */
  async chooseEngine(repoPath: string, dir: string): Promise<EngineInfo> {
    const project = await this.deps.detect(repoPath)
    if (!project) throw new Error('No Unreal project was found in this repository.')
    const association = project.engineAssociation ?? '', wanted = majorMinor(association)
    let engine: EngineInfo | null = null
    // Any folder inside the engine will do.
    for (const candidate of parents(path.resolve(dir))) if ((engine = await readEngine(candidate))) break
    if (!engine) throw new Error(`${dir} is not an Unreal Engine folder. Choose the folder that contains "Engine", for example D:\\UE_${wanted ?? '5.8'}.`)
    if (wanted && engine.version !== wanted) throw new Error(`${engine.root} is Unreal Engine ${engine.version}, but this project uses ${wanted}.`)
    writeJson(this.deps.chosenEnginesFile(), { ...this.chosenEngines(), [association || key(project.uprojectPath)]: engine.root })
    return engine
  }

  cancel(): void { if (this.active?.cancellable) this.active.controller.abort(new Error(CANCELLED)) }

  private async exclusive<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.active) throw new Error('Another engine plugin operation is still running.')
    const active = this.active = { controller: new AbortController(), cancellable: true }
    try { return await work(active.controller.signal) } catch (error) {
      if (active.controller.signal.aborted) throw new Error(CANCELLED)
      throw explain(error)
    } finally { this.active = null }
  }

  /** Admin: hash everything in a zip, so teammates install exactly these files. */
  publish(repoPath: string, fileId: string, onProgress: Progress): Promise<PublishResult> {
    return this.exclusive(async signal => {
      const listed = (await this.listZips(repoPath)).find(zip => zip.fileId === fileId)
      if (!listed) throw new Error('That zip is no longer in the Google Drive folder. Refresh the list.')
      const source = await this.deps.drive.openZip(fileId, signal)
      const index = await readZipIndex(source, signal)
      const { plugins, loose } = packagePlugins(index)
      if (!plugins.length) throw new Error('No .uplugin files were found in this zip.')

      const entries = plugins.flatMap(plugin => plugin.entries), hashes = new Map<string, string>(), descriptors = new Map<string, Descriptor>()
      const descriptorPaths = new Set(plugins.map(plugin => plugin.descriptor.path))
      await readZipEntries(source, entries, async (entry, content) => {
        const hash = createHash('sha256'), chunks: Uint8Array[] = []
        for await (const chunk of content) { hash.update(chunk); if (descriptorPaths.has(entry.path)) chunks.push(chunk) }
        hashes.set(entry.path, hash.digest('hex'))
        if (chunks.length) descriptors.set(entry.path, readDescriptor(Buffer.concat(chunks)))
      }, { signal, onBytes: counter('reading', entries, onProgress) })

      const published: PublishedPlugin[] = plugins.map(plugin => {
        const descriptor = descriptors.get(plugin.descriptor.path)
        return { name: plugin.name, friendlyName: descriptor?.friendlyName || plugin.name, version: descriptor?.version ?? '', path: plugin.path, digest: pluginDigest(plugin, hashes) }
      }).sort((a, b) => a.name.localeCompare(b.name))
      const versions = new Map<string, number>()
      for (const { engineVersion } of descriptors.values()) if (engineVersion) versions.set(engineVersion, (versions.get(engineVersion) ?? 0) + 1)
      const engineVersion = [...versions].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null

      const config = this.loadConfig(repoPath)
      if (!config) throw new Error('Set the Google Drive folder first.')
      const replaces = (old: PublishedPackage) => old.fileId === fileId || (old.name === listed.name && old.folder === listed.folder)
      const shipped = new Set(published.map(plugin => key(plugin.name)))
      const others = config.packages.filter(old => !replaces(old))
      const retired = [...new Set(config.packages.filter(replaces).flatMap(old => [...old.retired, ...old.plugins.map(plugin => plugin.name)]))].filter(name => !shipped.has(key(name)))
      const result: PublishedPackage = { fileId, name: listed.name, folder: listed.folder, size: source.size, indexSha256: index.sha256, engineVersion, publishedAt: new Date().toISOString(), plugins: published, retired }

      const warnings: string[] = []
      const mismatched = plugins.filter(plugin => { const version = descriptors.get(plugin.descriptor.path)?.engineVersion; return version && version !== engineVersion })
      if (mismatched.length) warnings.push(`Built for a different engine version than the rest: ${mismatched.map(plugin => plugin.name).join(', ')}.`)
      if (loose.length) warnings.push(`${loose.length} file(s) are outside any plugin folder and will not be installed, for example ${loose[0]}.`)
      for (const other of others) {
        const shared = other.engineVersion === engineVersion ? other.plugins.filter(plugin => shipped.has(key(plugin.name))).map(plugin => plugin.name) : []
        if (shared.length) warnings.push(`${other.name} also contains ${shared.join(', ')}. Installing one zip will replace the other's copy.`)
      }
      signal.throwIfAborted()
      await this.saveConfig(repoPath, { ...config, packages: [...others, result] })
      return { package: result, warnings }
    })
  }

  private findPackage(repoPath: string, fileId: string): PublishedPackage {
    const found = this.loadConfig(repoPath)?.packages.find(item => item.fileId === fileId)
    if (!found) throw new Error('This plugin package is no longer published. Refresh and try again.')
    return found
  }

  private async readPackage(pack: PublishedPackage, source: ZipSource, signal: AbortSignal): Promise<PackagePlugin[]> {
    let cached = this.indexes.get(pack.indexSha256)
    if (!cached) {
      cached = await readZipIndex(source, signal)
      if (cached.sha256 !== pack.indexSha256) throw new Error('The zip on Google Drive was changed after it was published. Ask an admin to publish it again.')
      this.indexes.clear()
      this.indexes.set(pack.indexSha256, cached)
    }
    return packagePlugins(cached).plugins
  }

  check(repoPath: string, fileId: string): Promise<EnginePluginPlan> {
    return this.exclusive(async signal => {
      const pack = this.findPackage(repoPath, fileId), engine = await this.findEngine(repoPath)
      await this.recover(engine)
      return (await this.plan(pack, engine, await this.deps.drive.openZip(fileId, signal), signal)).plan
    })
  }

  private async plan(pack: PublishedPackage, engine: EngineInfo, source: ZipSource, signal: AbortSignal): Promise<{ plan: EnginePluginPlan; plugins: Map<string, PackagePlugin> }> {
    if (pack.engineVersion && pack.engineVersion !== engine.version) {
      throw new Error(`${pack.name} is for Unreal Engine ${pack.engineVersion}, but this project uses ${engine.version}.`)
    }
    if (source.size !== pack.size) throw new Error('The zip on Google Drive was changed after it was published. Ask an admin to publish it again.')
    const plugins = new Map((await this.readPackage(pack, source, signal)).map(plugin => [key(plugin.name), plugin]))
    const pluginsDir = path.join(engine.root, 'Engine', 'Plugins'), marketplace = path.join(pluginsDir, 'Marketplace')
    const all = await findInstalledPlugins(pluginsDir)
    const installed = all.filter(plugin => isInside(marketplace, plugin.dir)), elsewhere = all.filter(plugin => !isInside(marketplace, plugin.dir))
    const receipts = await this.readReceipts(engine)
    const versionOf = async (plugin?: InstalledPlugin) => plugin ? readDescriptor(await fs.promises.readFile(plugin.descriptor)).version || null : null

    const items: PluginPlanItem[] = []
    for (const published of pack.plugins) {
      signal.throwIfAborted()
      const plugin = plugins.get(key(published.name))
      if (!plugin) throw new Error(`${published.name} is missing from the zip. Ask an admin to publish it again.`)
      const copies = installed.filter(copy => key(copy.name) === key(published.name)), receipt = receipts[key(published.name)]
      const target = path.join(marketplace, ...plugin.path.split('/'))
      const known = copies.length === 1 && receipt && key(receipt.dir) === key(copies[0].dir) ? receipt : null
      const current = copies.length === 1 && (!known || known.digest === published.digest) && await matchesPackage(copies[0].dir, plugin, !known)
      const stock = elsewhere.filter(copy => key(copy.name) === key(published.name))
      items.push({
        name: published.name, friendlyName: published.friendlyName, version: published.version || null, installedVersion: await versionOf(copies[0]),
        status: current ? 'current' : copies.length ? 'update' : 'new', target, removes: current ? [] : copies.map(copy => copy.dir),
        downloadBytes: plugin.entries.reduce((sum, entry) => sum + entry.compressedSize, 0), installedBytes: plugin.entries.reduce((sum, entry) => sum + entry.size, 0),
        managed: !!known,
        note: [copies.length > 1 ? `${copies.length} copies are installed; all will be replaced by one.` : '',
          stock.length ? `Another copy outside Marketplace is left alone: ${stock.map(copy => path.relative(pluginsDir, copy.dir)).join(', ')}` : ''].filter(Boolean).join(' ') || null,
      })
    }
    for (const name of pack.retired) {
      const copies = installed.filter(copy => key(copy.name) === key(name))
      if (!copies.length || plugins.has(key(name))) continue
      items.push({ name, friendlyName: name, status: 'retired', installedVersion: await versionOf(copies[0]), version: null, target: null, removes: copies.map(copy => copy.dir),
        downloadBytes: 0, installedBytes: 0, managed: copies.every(copy => key(receipts[key(name)]?.dir ?? '') === key(copy.dir)), note: 'No longer part of the team package.' })
    }

    // A plugin may only land on free space, or on the copy of itself it replaces.
    for (const item of items) {
      if (!item.target || (item.status !== 'new' && item.status !== 'update')) continue
      const target = item.target
      const conflict = installed.find(other => !item.removes.includes(other.dir) && (key(other.dir) === key(target) || isInside(other.dir, target) || isInside(target, other.dir)))
      if (conflict || (await exists(target) && !item.removes.some(dir => key(dir) === key(target)))) {
        Object.assign(item, { status: 'blocked', removes: [], note: conflict ? `Its folder is used by another plugin: ${conflict.dir}` : `Its folder already exists but is not this plugin: ${target}` })
      }
    }
    const token = createHash('sha256').update(JSON.stringify([engine.root, pack.indexSha256, pack.plugins, items.map(item => [item.name, item.status, item.target, item.removes])])).digest('hex')
    return { plan: { fileId: pack.fileId, engine, token, items }, plugins }
  }

  install(repoPath: string, request: { fileId: string; token: string; names: string[] }, onProgress: Progress): Promise<EnginePluginInstallResult> {
    return this.exclusive(async signal => {
      const pack = this.findPackage(repoPath, request.fileId), engine = await this.findEngine(repoPath)
      await this.requireEditorClosed()
      await this.recover(engine)
      const source = await this.deps.drive.openZip(pack.fileId, signal)
      const { plan, plugins } = await this.plan(pack, engine, source, signal)
      if (plan.token !== request.token) throw new Error(STALE)
      const wanted = new Set(request.names.map(key))
      const items = plan.items.filter(item => wanted.has(key(item.name)) && ['new', 'update', 'retired'].includes(item.status))
      if (!items.length || items.length !== wanted.size) throw new Error('Select at least one plugin that can be updated.')

      const work = path.join(engine.root, WORK_DIR), staging = path.join(work, 'staging'), backup = path.join(work, 'backup')
      try {
        await fs.promises.mkdir(staging, { recursive: true })
        await fs.promises.mkdir(backup, { recursive: true })
        const needed = items.reduce((sum, item) => sum + item.installedBytes, 0)
        const free = await this.deps.freeBytes(work)
        if (free < needed + SPARE_BYTES) throw new Error(`The engine drive needs ${gigabytes(needed + SPARE_BYTES)} free but has ${gigabytes(free)}.`)

        const incoming = items.filter(item => item.status !== 'retired')
        await this.download(source, incoming.map(item => plugins.get(key(item.name))!), pack, staging, signal, onProgress)

        let waited = false
        while (await this.deps.editorRunning()) {
          waited = true
          onProgress({ phase: 'waiting', doneBytes: 0, totalBytes: 0 })
          await delay(1000, undefined, { signal })
        }
        // The plugin folders may have been changed while Unreal was open.
        if (waited && (await this.plan(pack, engine, source, signal)).plan.token !== plan.token) throw new Error(STALE)
        signal.throwIfAborted()
        if (this.active) this.active.cancellable = false
        onProgress({ phase: 'installing', doneBytes: 0, totalBytes: 0 })
        const moves: Move[] = [
          ...items.flatMap(item => item.removes).map((from, i) => ({ from, to: path.join(backup, String(i)) })),
          ...incoming.map(item => ({ from: path.join(staging, key(item.name)), to: item.target! })),
        ]
        await this.swap(engine, items.map(item => item.name), moves)
        const receipts = await this.readReceipts(engine)
        for (const item of items) {
          if (item.status === 'retired') delete receipts[key(item.name)]
          else receipts[key(item.name)] = { digest: pack.plugins.find(plugin => plugin.name === item.name)!.digest, dir: item.target! }
        }
        await this.writeWorkFile(engine, 'installed.json', receipts)
        await fs.promises.rm(path.join(work, 'journal.json'), { force: true })
        await this.removeEmptyParents(engine, items.flatMap(item => item.removes))
        return { installed: incoming.map(item => item.name), removed: items.filter(item => item.status === 'retired').map(item => item.name) }
      } finally {
        // While a journal exists the backup is the only copy of the old plugins.
        if (!await exists(path.join(work, 'journal.json'))) await this.clearWork(work)
      }
    })
  }

  private async download(source: ZipSource, plugins: PackagePlugin[], pack: PublishedPackage, staging: string, signal: AbortSignal, onProgress: Progress): Promise<void> {
    const files = new Map<string, string>(), folders = new Set<string>()
    for (const plugin of plugins) for (const entry of plugin.entries) {
      const file = path.join(staging, key(plugin.name), ...relative(plugin, entry).split('/'))
      files.set(entry.path, file)
      folders.add(path.dirname(file))
    }
    await eachLimit([...folders], 16, async folder => { await fs.promises.mkdir(folder, { recursive: true }) })
    const hashes = new Map<string, string>(), entries = plugins.flatMap(plugin => plugin.entries)
    await readZipEntries(source, entries, async (entry, content) => {
      const hash = createHash('sha256'), handle = await fs.promises.open(files.get(entry.path)!, 'w')
      try { for await (const chunk of content) { hash.update(chunk); await handle.writeFile(chunk) } } finally { await handle.close() }
      hashes.set(entry.path, hash.digest('hex'))
    }, { signal, onBytes: counter('downloading', entries, onProgress) })
    for (const plugin of plugins) {
      if (pluginDigest(plugin, hashes) !== pack.plugins.find(item => key(item.name) === key(plugin.name))!.digest) {
        throw new Error(`${plugin.name} does not match the published version, so nothing was installed. Ask an admin to publish the plugins again.`)
      }
    }
  }

  private async requireEditorClosed(): Promise<void> {
    if (await this.deps.editorRunning()) throw new Error('Close every Unreal Editor window before updating engine plugins.')
  }

  /** Move everything, or put everything back. The journal lets a crash be undone on the next run. */
  private async swap(engine: EngineInfo, names: string[], moves: Move[]): Promise<void> {
    await this.writeWorkFile(engine, 'journal.json', { names, moves } satisfies Journal)
    try {
      for (const { from, to } of moves) {
        await fs.promises.mkdir(path.dirname(to), { recursive: true })
        await move(from, to)
      }
    } catch (error) {
      await this.recover(engine)
      throw error
    }
  }

  private async recover(engine: EngineInfo): Promise<void> {
    const work = path.join(engine.root, WORK_DIR), file = path.join(work, 'journal.json')
    let text: string
    try { text = await fs.promises.readFile(file, 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      // No swap was interrupted, so anything left here is from a download that never finished.
      return this.clearWork(work)
    }
    try {
      const journal = JSON.parse(text) as Journal
      for (const { from, to } of [...journal.moves].reverse()) {
        if (await exists(from) || !await exists(to)) continue
        await fs.promises.mkdir(path.dirname(from), { recursive: true })
        await move(to, from)
      }
      const receipts = await this.readReceipts(engine)
      // Receipts may describe either side of the interrupted swap; without one, files are compared instead.
      for (const name of journal.names) delete receipts[key(name)]
      await this.writeWorkFile(engine, 'installed.json', receipts)
      await fs.promises.rm(file)
    } catch (error) {
      throw new Error(`An interrupted plugin update could not be undone. Your previous plugins are safe in ${path.join(work, 'backup')}. Close Unreal Engine and try again.`, { cause: error })
    }
    await this.clearWork(work)
  }

  private async clearWork(work: string): Promise<void> {
    for (const name of ['staging', 'backup']) await fs.promises.rm(path.join(work, name), { recursive: true, force: true, maxRetries: 3 }).catch(() => { /* cleared on the next run */ })
  }

  /** Remove group folders the old plugins left empty. rmdir refuses anything that still has content. */
  private async removeEmptyParents(engine: EngineInfo, removed: string[]): Promise<void> {
    const marketplace = path.join(engine.root, 'Engine', 'Plugins', 'Marketplace')
    for (const dir of removed) {
      for (let parent = path.dirname(dir); isInside(marketplace, parent); parent = path.dirname(parent)) {
        if (!await fs.promises.rmdir(parent).then(() => true, () => false)) break
      }
    }
  }

  private async readReceipts(engine: EngineInfo): Promise<Record<string, Receipt>> {
    try {
      const value: unknown = JSON.parse(await fs.promises.readFile(path.join(engine.root, WORK_DIR, 'installed.json'), 'utf8'))
      return isRecord(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, Receipt & Record<string, unknown>] => isRecord(entry[1]) && isText(entry[1].digest) && isText(entry[1].dir, 4096))) : {}
    } catch { return {} } // Without receipts, installed files are compared directly.
  }

  private async writeWorkFile(engine: EngineInfo, name: string, value: unknown): Promise<void> {
    const file = path.join(engine.root, WORK_DIR, name), temp = `${file}.tmp`
    const handle = await fs.promises.open(temp, 'w')
    try { await handle.writeFile(JSON.stringify(value, null, 2)); await handle.sync() } finally { await handle.close() }
    await move(temp, file)
  }
}

/** `dir` and every folder above it, including the drive itself. */
function parents(dir: string): string[] {
  const all = [dir]
  while (path.dirname(dir) !== dir) all.push(dir = path.dirname(dir))
  return all
}

const gigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`

function counter(phase: EnginePluginProgress['phase'], entries: ZipEntry[], onProgress: Progress): (count: number) => void {
  const totalBytes = entries.reduce((sum, entry) => sum + entry.end - entry.offset, 0)
  let doneBytes = 0, reported = 0
  onProgress({ phase, doneBytes, totalBytes })
  return count => {
    doneBytes += count
    if (Date.now() - reported < 200) return
    reported = Date.now()
    onProgress({ phase, doneBytes: Math.min(doneBytes, totalBytes), totalBytes })
  }
}

export const enginePluginService = new EnginePluginService()
