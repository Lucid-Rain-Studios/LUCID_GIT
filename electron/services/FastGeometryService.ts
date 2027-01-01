import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { app } from 'electron'
import type { AnimationMeshes, AnimationReview, LevelOverview, LevelShapes, MeshMaterials, NativeMeshGeometry, SurfaceMaterial } from '../blueprintTypes'
import { BlueprintReaderWorker } from './BlueprintReaderWorker'
import { ueHeadlessService } from './UEHeadlessService'

/** Above this a preview shape is simplified, so dense scans still open at once. */
const MAX_PREVIEW_TRIANGLES = 150_000, MAX_TOTAL_VERTICES = 250_000, MAX_TOTAL_TRIANGLES = 500_000
const MAX_ACTOR_FILES = 20_000
const MAX_ANIMATED_TRIANGLES = 60_000

/** An actor package that differs between the compared revisions: its repository paths and captured copies. */
export interface LevelActorChange { paths: string[]; before?: string; after?: string }
/** Textures in `held` are not sent again. `files` lists what each material was read from; `replacements` reads other files in place of those, or none for null. */
export interface MaterialOptions { detail?: boolean; held?: string[]; files?: boolean; replacements?: Record<string, string | null> }
export type ReadMaterial = SurfaceMaterial & { files?: string[]; digest?: string }
const validPackages = (packages: unknown, limit: number): packages is string[] => Array.isArray(packages) && packages.length > 0 && packages.length <= limit && packages.every(item => typeof item === 'string' && item.length <= 1024 && /^\/[^/]/.test(item) && !item.split('/').includes('..'))
interface ReaderMesh { vertexCount: number; triangleCount: number; simplified: boolean; sourceTriangles: number; positions: string; indices: string; uvs?: string; slots?: string }

/**
 * Geometry read straight from saved packages in milliseconds, without starting Unreal.
 * The decompressor is loaded from the user's own engine install; without one, callers fall back.
 */
export class FastGeometryService {
  private reader = new BlueprintReaderWorker()
  private queue: Promise<unknown> = Promise.resolve()
  private libraries = new Map<string, Promise<{ library: string; engine: string } | null>>()
  private enginePlugins = new Map<string, Promise<Array<[string, string]>>>()
  private stopping = false

  constructor(private helperDirectory = app?.isPackaged
    ? path.join(process.resourcesPath, 'blueprint-extractor', `${process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'osx' : 'linux'}-${process.arch}`)
    : path.join(__dirname, '../../tools/BlueprintExtractor/bin/Release/net10.0')) {}

  /** Source LODs of one captured mesh package, or null when only Unreal can read it. */
  async mesh(blobPath: string, engineVersion: string, provider: NativeMeshGeometry['provider'], signal?: AbortSignal): Promise<NativeMeshGeometry | null> {
    const found = await this.library(engineVersion)
    if (!found || signal?.aborted) return null
    const reply = await this.run<{ lods: ReaderMesh[]; materials?: NativeMeshGeometry['materials'] }>({ geometry: 'mesh', library: found.library, maxTriangles: MAX_PREVIEW_TRIANGLES }, blobPath, signal).catch(() => null)
    if (!reply?.lods.length) return null
    let vertexTotal = 0, triangleTotal = 0
    return { status: 'ready', provider, engineVersion, totalLods: reply.lods.length, ...(reply.materials?.length ? { materials: reply.materials } : {}),
      diagnostics: reply.lods.flatMap((lod, index) => lod.simplified ? [`LOD ${index} is simplified for preview: ${lod.sourceTriangles.toLocaleString()} triangles saved, ${lod.triangleCount.toLocaleString()} shown.`] : []),
      lods: reply.lods.map((lod, index) => {
        if (vertexTotal + lod.vertexCount > MAX_TOTAL_VERTICES || triangleTotal + lod.triangleCount > MAX_TOTAL_TRIANGLES) return { index, vertexCount: lod.vertexCount, triangleCount: lod.triangleCount, vertices: [], indices: [], reason: 'This LOD exceeds the shared preview budget.' }
        vertexTotal += lod.vertexCount; triangleTotal += lod.triangleCount
        const flat = floats(lod.positions), vertices: [number, number, number][] = new Array(flat.length / 3)
        for (let i = 0; i < vertices.length; i++) vertices[i] = [flat[i * 3], flat[i * 3 + 1], flat[i * 3 + 2]]
        return { index, vertexCount: lod.vertexCount, triangleCount: lod.triangleCount, vertices, indices: Array.from(integers(lod.indices)), ...(lod.uvs && lod.slots ? { uvs: lod.uvs, slots: lod.slots } : {}) }
      }) }
  }

  /**
   * Rough 3D overview of a level as one or two captured map files saved it.
   * Meshes, and actors in their own files unless `changed` replaces them, come from the files on disk.
   */
  async level(repo: string, file: string, maps: { before?: string; after?: string }, changed: LevelActorChange[] = [], signal?: AbortSignal, surfaces = false): Promise<LevelOverview> {
    const map = file.replace(/\\/g, '/'), content = /^((?:.*\/)?Content\/)(.+)\.umap$/i.exec(map)
    if (!content || map.split('/').includes('..')) throw new Error('3D overview needs a level under a Content folder.')
    const root = path.join(repo, content[1]), shown = maps.after ?? maps.before
    if (!shown) throw new Error('This level could not be read in either revision.')
    const found = await this.library('')
    if (!found) throw new Error('3D overview needs an installed Unreal Engine 5 to unpack mesh data.')
    const folder = path.join(root, '__ExternalActors__', content[2])
    const replaced = new Set(changed.flatMap(item => item.paths.map(name => path.normalize(path.join(repo, name)).toLowerCase())))
    const actors = (await fs.readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []))
      .filter(entry => entry.isFile() && /\.uasset$/i.test(entry.name)).slice(0, MAX_ACTOR_FILES).map(entry => path.join(entry.parentPath, entry.name)).filter(name => !replaced.has(path.normalize(name).toLowerCase())).sort()
    for (const item of changed) { if (item.before) actors.push('1\t' + item.before); if (item.after) actors.push('2\t' + item.after) }
    const mounts = await this.mounts(root, found.engine)
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lucid-git-level-'))
    try {
      const list = path.join(directory, 'actors.txt')
      await fs.writeFile(list, actors.join('\n'))
      return await this.run<LevelOverview>({ geometry: 'level', library: found.library, list, mounts, seconds: surfaces ? 12 : 8, ...(surfaces ? { surfaces } : {}), ...(maps.after && maps.before ? { before: maps.before } : {}) }, shown, signal)
    } finally { await fs.rm(directory, { recursive: true, force: true }).catch(() => {}) }
  }

  /** Base color of materials on disk now, for a mesh stored anywhere in the same project. */
  async materials(repo: string, file: string, packages: string[], size?: number, options: MaterialOptions = {}): Promise<Omit<MeshMaterials, 'materials'> & { materials: ReadMaterial[] }> {
    const root = this.content(repo, file, 'Materials need a mesh inside an Unreal project.')
    if (!validPackages(packages, 64)) throw new Error('Invalid material list.')
    if (size !== undefined && (!Number.isInteger(size) || size < 64 || size > 1024)) throw new Error('Invalid texture size.')
    const found = await this.library('')
    if (!found) throw new Error('Materials need an installed Unreal Engine 5 to unpack texture data.')
    const { detail, files, replacements, held } = options, directory = replacements && await fs.mkdtemp(path.join(os.tmpdir(), 'lucid-git-materials-'))
    try {
      const list = directory && path.join(directory, 'replacements.json')
      if (list) await fs.writeFile(list, JSON.stringify(replacements))
      return await this.run({ geometry: 'materials', library: found.library, packages, mounts: await this.mounts(root, found.engine), size: size ?? (packages.length > 6 ? 512 : 1024), ...(detail ? { detail } : {}), ...(files ? { files } : {}), ...(held?.length ? { held } : {}), ...(list ? { replacements: list } : {}) }, root)
    } finally { if (directory) await fs.rm(directory, { recursive: true, force: true }).catch(() => {}) }
  }

  /** Bone motion of one or two captured copies of an animation. Their skeleton and mesh come from the files on disk. */
  async animation(repo: string, file: string, clips: { before?: string; after?: string }, signal?: AbortSignal, meshes?: Record<string, string>): Promise<AnimationReview> {
    const chosen = Object.entries(meshes ?? {})
    if (chosen.length && !validPackages(chosen.flat(), 128)) throw new Error('Invalid mesh choice.')
    const root = this.content(repo, file, 'Playback needs an animation inside an Unreal project.')
    const found = await this.library('')
    return this.run<AnimationReview>({ geometry: 'animation', ...(found ? { library: found.library } : {}), ...clips, ...(chosen.length ? { meshes } : {}), maxTriangles: MAX_ANIMATED_TRIANGLES, mounts: await this.mounts(root, found?.engine ?? root) }, clips.after ?? clips.before ?? root, signal)
  }

  /** Skeletal meshes of the project that use one of these skeletons. Short slices let other previews in between. */
  async animationMeshes(repo: string, file: string, skeletons: string[], signal?: AbortSignal): Promise<AnimationMeshes> {
    const root = this.content(repo, file, 'Meshes need an animation inside an Unreal project.')
    if (!validPackages(skeletons, 8) || !skeletons.length) throw new Error('Invalid skeleton list.')
    const found = await this.library(''), mounts = await this.mounts(root, found?.engine ?? root)
    const roots = [root, ...(await pluginContent(path.join(root, '..', 'Plugins'))).map(([, folder]) => folder)]
    const directory = path.join(app.getPath('userData'), 'animation-meshes'), index = path.join(directory, createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 32) + '.txt')
    await fs.mkdir(directory, { recursive: true })
    return this.run<AnimationMeshes>({ geometry: 'animation-meshes', skeletons, roots, index, seconds: 2, mounts }, root, signal)
  }

  /** Closer shapes of meshes on disk now, each up to its own number of triangles. */
  async shapes(repo: string, file: string, packages: string[], limits: number[]): Promise<LevelShapes> {
    const root = this.content(repo, file, 'Shapes need a level inside an Unreal project.')
    if (!validPackages(packages, 32) || !Array.isArray(limits) || limits.length !== packages.length || limits.some(limit => !Number.isInteger(limit) || limit < 1)) throw new Error('Invalid mesh list.')
    const found = await this.library('')
    if (!found) throw new Error('Detailed shapes need an installed Unreal Engine 5 to unpack mesh data.')
    return this.run<LevelShapes>({ geometry: 'shapes', library: found.library, packages, limits, mounts: await this.mounts(root, found.engine) }, root)
  }

  /** Content folder of the project a file belongs to. */
  private content(repo: string, file: string, problem: string) {
    const name = String(file).replace(/\\/g, '/'), project = /^((?:.*?\/)?)(?:Content|Plugins)\//i.exec(name)
    if (!project || name.split('/').includes('..')) throw new Error(problem)
    return path.join(repo, project[1], 'Content')
  }

  /** Folders behind /Game, /Engine and each project plugin. */
  private async mounts(content: string, engine: string) {
    // Engine plugins number about a thousand and do not change while the app runs; a project has a few.
    let shared = this.enginePlugins.get(engine)
    if (!shared) this.enginePlugins.set(engine, shared = pluginContent(path.join(engine, 'Plugins')))
    const mounts: Record<string, string> = {}
    for (const [name, folder] of [...await shared, ...await pluginContent(path.join(content, '..', 'Plugins'))]) mounts[`/${name}/`] = folder
    mounts['/Game/'] = content; mounts['/Engine/'] = path.join(engine, 'Content')
    return mounts
  }

  stop() { this.stopping = true; this.reader.stop() }

  /** One request at a time: a level pass already uses several cores. */
  private run<T>(options: Record<string, unknown>, file: string, signal?: AbortSignal): Promise<T> {
    const job = this.queue.then(async () => {
      if (this.stopping || signal?.aborted) throw new Error('Asset preview cancelled.')
      // Only one read runs at a time, so stopping the reader ends exactly this one.
      const stop = () => this.reader.stop()
      signal?.addEventListener('abort', stop, { once: true })
      try { return JSON.parse(await this.reader.read(this.helperDirectory, file, false, options)) as T } finally { signal?.removeEventListener('abort', stop) }
    })
    this.queue = job.catch(() => {})
    return job
  }

  private library(engineVersion: string) {
    const version = /^(5\.\d+)/.exec(engineVersion)?.[1] ?? ''
    let search = this.libraries.get(version)
    if (!search) {
      search = this.findLibrary(version).catch(() => null)
      this.libraries.set(version, search)
      // An engine can be installed while the app runs: remember only what was found.
      void search.then(found => { if (!found) this.libraries.delete(version) })
    }
    return search
  }
  private async findLibrary(version: string) {
    if (process.platform !== 'win32') return null
    const engines: string[] = []
    const editor = version && await ueHeadlessService.findEditorBinary(version)
    if (editor) engines.push(path.resolve(path.dirname(editor), '../..'))
    const installs = await folders(path.join(process.env['PROGRAMFILES'] ?? 'C:\\Program Files', 'Epic Games'))
    engines.push(...installs.filter(folder => /UE_5\.\d+$/.test(folder)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map(folder => path.join(folder, 'Engine')))
    for (const engine of engines) {
      const scripts = path.join(engine, 'Binaries/DotNET/AutomationTool/AutomationScripts')
      for (const script of (await folders(scripts)).slice(0, 4)) {
        // Known locations only: walking these folders takes seconds on a cold disk.
        const flat = (await fs.readdir(script).catch(() => [])).find(name => process.arch === 'x64' && /^oo2core_\d+_win64\.dll$/i.test(name))
        if (flat) return { library: path.join(script, flat), engine }
        for (const target of await folders(script)) {
          const library = path.join(target, 'runtimes', `win-${process.arch}`, 'native', 'oo2core.dll')
          if (/^net\d/i.test(path.basename(target)) && await fs.stat(library).then(stat => stat.isFile(), () => false)) return { library, engine }
        }
      }
    }
    return null
  }
}

const folders = async (parent: string) => (await fs.readdir(parent, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory()).map(entry => path.join(parent, entry.name))
/** Content folders by plugin name. The name comes from the .uplugin file; its folder can be called anything. */
async function pluginContent(folder: string, depth = 0): Promise<Array<[string, string]>> {
  const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => [])
  const plugin = entries.find(entry => entry.isFile() && /\.uplugin$/i.test(entry.name))
  if (plugin) return entries.some(entry => entry.isDirectory() && entry.name === 'Content') ? [[plugin.name.slice(0, -'.uplugin'.length), path.join(folder, 'Content')]] : []
  if (depth >= 5) return []
  return (await Promise.all(entries.filter(entry => entry.isDirectory()).map(entry => pluginContent(path.join(folder, entry.name), depth + 1)))).flat()
}
const bytes = (text: string) => { const data = Buffer.from(text, 'base64'); return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer }
const floats = (text: string) => new Float32Array(bytes(text))
const integers = (text: string) => new Int32Array(bytes(text))

export const fastGeometryService = new FastGeometryService()
