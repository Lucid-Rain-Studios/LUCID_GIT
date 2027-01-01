import { app } from 'electron'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { BlueprintReaderWorker } from './BlueprintReaderWorker'
import { assetDiffService } from './AssetDiffService'
import { fastGeometryService, type LevelActorChange, type ReadMaterial } from './FastGeometryService'
import { nativeMeshService } from './NativeMeshService'
import { nativeSceneService } from './NativeSceneService'
import { captureSceneSnapshot } from './SceneSnapshot'
import { externalActorPrefix } from '../util/external-actors'
import { execSafe, withGitTimeout } from '../util/dugite-exec'
import { owningMapCandidate } from '../util/external-actors'
import { changedPackages, confirmsMapOwnership, discoverExternalActors, emptyExternalReview, estimatedCaptureBytes, mutableActorStamp } from './ExternalActorReview'
import { withRepoSlot as claimRepoSlot } from '../util/repo-gate'
import type { AnimationRequest, AnimationReview, BlueprintComparison, BlueprintDocument, BlueprintRequest, BlueprintSide, LevelMaterials, LevelMaterialsRequest, LevelOverview, LevelRequest, SurfaceMaterial } from '../blueprintTypes'

/** Names this work in "repository is busy" messages and logs. */
const withRepoSlot = <T>(repo: string, kind: 'read' | 'write', fn: () => Promise<T>): Promise<T> =>
  claimRepoSlot(repo, kind, fn, undefined, 'asset review')

const EXTRACTOR_VERSION = '17-widget-event-graphs-arrays-v1-uassetapi-3228c1e8-utf8'
const READER_VERSION = 19
const MAX_BYTES = 256 * 1024 * 1024
const MAX_CACHE_BYTES = 256 * 1024 * 1024
/** Earlier and later versions of edited materials and textures, for one batch of a level. */
const MAX_MATERIAL_BYTES = 384 * 1024 * 1024

// One listing entry is about 160 bytes. A project with 64,000 One File Per Actor packages needs 10 MB.
const MAX_SCENE_MANIFEST_BYTES = 64 * 1024 * 1024
const sha = (b: string | Buffer) => crypto.createHash('sha256').update(b).digest('hex')

function validatePath(file: string) {
  if (typeof file !== 'string' || !file || file.includes('\0') || path.isAbsolute(file) || file.split(/[\\/]/).some(p => p === '..' || p.toLowerCase() === '.git') || !/\.(uasset|umap)$/i.test(file))
    throw new Error('Select a repository-relative .uasset or .umap path.')
}
function validateRef(ref: string) {
  if (!['HEAD', 'INDEX', 'WORKING', 'ABSENT'].includes(ref) && !/^[a-f0-9]{40}(?:\^1)?$/i.test(ref)) throw new Error('Invalid Blueprint revision.')
}

export class BlueprintRevisionService {
  private cache = new Map<string, BlueprintDocument>()
  private inFlight = new Map<string, Promise<BlueprintDocument>>()
  private identities = new Map<string, Promise<BlueprintSide>>()
  private active = 0
  private waiting: Array<{ wake(): void; reject(error: Error): void }> = []
  private readers = [new BlueprintReaderWorker(), new BlueprintReaderWorker()]
  private stopping = false
  private changed = new Map<string, { at: number; files: Promise<Set<string>> }>()
  private pruneAt = 0
  private readonly helperDirectory: string
  private readonly cacheDirectory: string

  constructor(helperDirectory?: string, cacheDirectory?: string) {
    this.helperDirectory = helperDirectory ?? (app.isPackaged
      ? path.join(process.resourcesPath, 'blueprint-extractor', `${process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'osx' : 'linux'}-${process.arch}`)
      : path.join(__dirname, '../../tools/BlueprintExtractor/bin/Release/net10.0'))
    this.cacheDirectory = cacheDirectory ?? path.join(app.getPath('userData'), 'cache', 'blueprints')
  }

  async compare(repoPath: string, req: BlueprintRequest, signal?: AbortSignal): Promise<BlueprintComparison> {
    if (this.stopping) throw new Error('Blueprint reader is shutting down.')
    if (!req || typeof repoPath !== 'string') throw new Error('Invalid Blueprint request.')
    if (req.externalActors !== undefined && typeof req.externalActors !== 'boolean') throw new Error('Invalid external actor review scope.')
    if (req.nativeGeometry !== undefined && typeof req.nativeGeometry !== 'boolean') throw new Error('Invalid native geometry review scope.')
    if (req.nativeGeometrySide !== undefined && !['left', 'right'].includes(req.nativeGeometrySide)) throw new Error('Invalid native geometry revision.')
    if (req.nativeGeometryFast !== undefined && typeof req.nativeGeometryFast !== 'boolean') throw new Error('Invalid native geometry read mode.')
    if (req.nativeScene !== undefined && typeof req.nativeScene !== 'boolean') throw new Error('Invalid native scene review scope.')
    if (req.nativeSceneSide !== undefined && !['left', 'right'].includes(req.nativeSceneSide)) throw new Error('Invalid native scene revision.')
    if (req.sceneRenderOnly !== undefined && typeof req.sceneRenderOnly !== 'boolean') throw new Error('Invalid scene render dependency scope.')
    if (req.sceneBakeMaterials !== undefined && typeof req.sceneBakeMaterials !== 'boolean') throw new Error('Invalid scene material profile.')
    if (req.sceneLod !== undefined && (!Number.isInteger(req.sceneLod) || req.sceneLod < 0 || req.sceneLod > 7)) throw new Error('Render LOD must be an integer from 0 to 7.')
    validatePath(req.filePath); validatePath(req.oldPath ?? req.filePath)
    validateRef(req.leftRef); validateRef(req.rightRef)
    if (req.knownDocuments !== undefined && (!Array.isArray(req.knownDocuments) || req.knownDocuments.length > 8 || req.knownDocuments.some(key => typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)))) throw new Error('Invalid Blueprint document cache keys.')
    const repo = await fs.realpath(repoPath)
    const refreshKeys = req.force === true ? new Set<string>() : undefined
    return withGitTimeout(async () => {
      if (signal?.aborted) throw new Error('Blueprint review cancelled.')
      const maps = [req.oldPath ?? req.filePath, req.filePath]
      const refs = [req.leftRef, req.rightRef]
      if (req.externalActors || req.nativeScene) for (let i = 0; i < refs.length; i++) {
        if (refs[i] === 'HEAD' || refs[i].endsWith('^1')) {
          const frozen = await execSafe(['rev-parse', '--verify', refs[i] + '^{commit}'], repo)
          if (frozen.exitCode === 0) refs[i] = frozen.stdout.trim()
        }
      }
      let manifest: Awaited<ReturnType<typeof discoverExternalActors>> | undefined, stamp = '', discoveryError = ''
      if (req.externalActors) try {
        await withRepoSlot(repo, 'read', async () => {
          manifest = await discoverExternalActors(repo, maps[0], maps[1], refs[0], refs[1], signal)
          stamp = await mutableActorStamp(repo, maps, manifest.packages.flatMap(p => [p.leftPath, p.rightPath]), refs)
        })
      } catch (error) { discoveryError = error instanceof Error ? error.message : String(error) }
      // Overlap ordinary revision capture/extraction using the existing bounded
      // reader pool. Keep heavyweight native exports sequential to bound memory.
      const readLeft = () => this.side(repo, maps[0], refs[0], signal, refreshKeys, MAX_BYTES, req.nativeGeometry && req.nativeGeometrySide !== 'right', req.nativeGeometryFast)
      const readRight = () => this.side(repo, maps[1], refs[1], signal, refreshKeys, MAX_BYTES, req.nativeGeometry && req.nativeGeometrySide !== 'left', req.nativeGeometryFast)
      const [left, right] = req.nativeGeometry || req.nativeScene
        ? [await readLeft(), await readRight()]
        : await Promise.all([readLeft(), readRight()])
      if (signal?.aborted) throw new Error('Blueprint review cancelled.')
      if (req.nativeScene) for (const side of req.nativeSceneSide ? [req.nativeSceneSide === 'left' ? left : right] : [left, right]) {
        if (side.status === 'ready') side.scene = await this.scene(repo, side, signal, refreshKeys, req.sceneBakeMaterials, req.sceneLod, req.sceneRenderOnly)
        if (signal?.aborted) throw new Error('Scene review cancelled.')
      }
      const owningMaps: BlueprintComparison['owningMaps'] = {}
      for (const [index, side] of [left, right].entries()) {
        const owner = owningMapCandidate(maps[index])
        if (owner && confirmsMapOwnership(side, owner)) {
          const snapshot = await withRepoSlot(repo, 'read', () => this.resolveSide(repo, owner, refs[index], signal))
          if (!('status' in snapshot)) owningMaps[index === 0 ? 'left' : 'right'] = owner
        }
      }
      let externalActors: BlueprintComparison['externalActors']
      if (req.externalActors) {
        externalActors = emptyExternalReview(discoveryError || 'Changed external actor packages only; unchanged actors and full-world dependencies are not loaded.')
        if (manifest && !discoveryError) {
          externalActors.total = manifest.total; externalActors.omitted = manifest.omitted
          let remaining = 64 * 1024 * 1024, output = 0
          for (const [index, entry] of manifest.packages.entries()) {
            if (signal?.aborted) throw new Error('Asset review cancelled.')
            validatePath(entry.leftPath); validatePath(entry.rightPath)
            if (remaining <= 0 || output >= 16 * 1024 * 1024) {
              externalActors.omitted += manifest.packages.length - index
              externalActors.diagnostics.push('External actor byte/output budget reached. Review remaining packages individually.'); break
            }
            const captured = []
            for (let i = 0; i < 2; i++) {
              const root = i === 0 ? left : right, file = i === 0 ? entry.leftPath : entry.rightPath
              let actor: BlueprintSide
              if (root.status === 'unavailable' || root.status === 'ready' && root.document?.assetClass !== '/Script/Engine.World') {
                actor = { ref: refs[i], path: file, status: 'unavailable', reason: 'The owning map is not a decoded World package.' }
              } else {
                actor = await this.side(repo, file, refs[i], signal, refreshKeys, remaining)
                remaining -= actor.sourceBytes ?? 0
                if (actor.status === 'ready' && (root.status === 'absent' || !confirmsMapOwnership(actor, maps[i]))) actor = { ...actor, status: 'unavailable', document: undefined, reason: 'Map ownership is unresolved or the owning map is absent in this revision.' }
              }
              captured.push(actor)
            }
            const bytes = Buffer.byteLength(JSON.stringify(captured))
            if (output + bytes > 16 * 1024 * 1024) {
              externalActors.omitted += manifest.packages.length - index
              externalActors.diagnostics.push('External actor output exceeds the 16 MB aggregate budget. Review remaining packages individually.'); break
            }
            output += bytes; externalActors.packages.push({ left: captured[0], right: captured[1] })
          }
          const current = await withRepoSlot(repo, 'read', () => mutableActorStamp(repo, maps, manifest!.packages.flatMap(p => [p.leftPath, p.rightPath]), refs))
          if (stamp !== current) externalActors = { ...externalActors, packages: [], omitted: manifest.total, diagnostics: ['The index or selected package files changed during capture. Retry; actor changes have been discarded.'] }
          else {
            const after = await withRepoSlot(repo, 'read', () => discoverExternalActors(repo, maps[0], maps[1], refs[0], refs[1], signal))
            if (JSON.stringify(after) !== JSON.stringify(manifest)) externalActors = { ...externalActors, packages: [], omitted: after.total, total: after.total, diagnostics: ['External actor membership changed during capture. Retry; actor changes have been discarded.'] }
          }
        }
      }
      const known = req.knownDocuments ? new Set(req.force ? [] : req.knownDocuments) : undefined
      const transfer = (side: BlueprintSide): BlueprintSide => {
        if (!known || !side.documentKey || !side.document) return side
        if (known.has(side.documentKey)) return { ...side, document: undefined }
        known.add(side.documentKey)
        return side
      }
      return { left: transfer(left), right: transfer(right), ...(Object.keys(owningMaps).length ? { owningMaps } : {}), ...(externalActors ? { externalActors: { ...externalActors, packages: externalActors.packages.map(p => ({ left: transfer(p.left), right: transfer(p.right) })) } } : {}) }
    }, req.nativeScene ? 1500_000 : req.nativeGeometry ? 300_000 : 120_000, 'Blueprint revision read')
  }

  /** Both compared revisions of a level in one simplified 3D model, so a viewer can switch between them at once. */
  async level(repoPath: string, req: LevelRequest, signal?: AbortSignal): Promise<LevelOverview> {
    if (this.stopping) throw new Error('Blueprint reader is shutting down.')
    if (!req || typeof repoPath !== 'string') throw new Error('Invalid level request.')
    if (req.externalActors !== undefined && typeof req.externalActors !== 'boolean') throw new Error('Invalid external actor review scope.')
    if (req.surfaces !== undefined && typeof req.surfaces !== 'boolean') throw new Error('Invalid level request.')
    const files = [req.oldPath ?? req.filePath, req.filePath], refs = [req.leftRef, req.rightRef]
    files.forEach(validatePath); refs.forEach(validateRef)
    const repo = await fs.realpath(repoPath)
    await fs.mkdir(this.cacheDirectory, { recursive: true })
    const directory = await fs.mkdtemp(path.join(this.cacheDirectory, 'level-read-'))
    try {
      return await withGitTimeout(async () => {
        const capture = async (file: string, index: number, name: string, limit = MAX_BYTES) => {
          const snapshot = await withRepoSlot(repo, 'read', () => this.resolveSide(repo, file, refs[index], signal))
          if ('status' in snapshot) return { copy: undefined, bytes: 0, reason: snapshot.reason }
          const copy = path.join(directory, name + path.extname(file))
          const side = await this.loadSide(repo, file, snapshot.resolved, refs[index], snapshot.companionResolved, snapshot.companionIdentity, undefined, limit, signal, false, copy)
          return side.status === 'ready' ? { copy, bytes: side.sourceBytes ?? 0, reason: undefined } : { copy: undefined, bytes: 0, reason: side.reason }
        }
        const [before, after] = await Promise.all([capture(files[0], 0, 'before'), capture(files[1], 1, 'after')])
        if (signal?.aborted) throw new Error('Level overview cancelled.')
        if (!before.copy && !after.copy) throw new Error(after.reason ?? before.reason ?? 'This level is absent in both revisions.')
        const changed: LevelActorChange[] = []
        if (req.externalActors && before.copy && after.copy) {
          const manifest = await withRepoSlot(repo, 'read', () => discoverExternalActors(repo, files[0], files[1], refs[0], refs[1], signal))
          let remaining = 64 * 1024 * 1024
          for (const [index, entry] of manifest.packages.entries()) {
            if (signal?.aborted) throw new Error('Level overview cancelled.')
            if (remaining <= 0) break
            const was = await capture(entry.leftPath, 0, `actor-${index}-before`, remaining), now = await capture(entry.rightPath, 1, `actor-${index}-after`, remaining)
            remaining -= was.bytes + now.bytes
            // An unreadable revision must not look like a removed or added actor.
            if (!was.reason && !now.reason) changed.push({ paths: [entry.leftPath, entry.rightPath], before: was.copy, after: now.copy })
          }
        }
        return fastGeometryService.level(repo, files[after.copy ? 1 : 0], { before: before.copy, after: after.copy }, changed, signal, req.surfaces)
      }, 120_000, 'Level overview read')
    } finally { await fs.rm(directory, { recursive: true, force: true }).catch(() => {}) }
  }

  /** Both compared revisions of an animation sequence, ready to play. */
  async animation(repoPath: string, req: AnimationRequest, signal?: AbortSignal): Promise<AnimationReview> {
    if (this.stopping) throw new Error('Blueprint reader is shutting down.')
    if (!req || typeof repoPath !== 'string') throw new Error('Invalid animation request.')
    const files = [req.oldPath ?? req.filePath, req.filePath], refs = [req.leftRef, req.rightRef]
    files.forEach(validatePath); refs.forEach(validateRef)
    const repo = await fs.realpath(repoPath)
    await fs.mkdir(this.cacheDirectory, { recursive: true })
    const directory = await fs.mkdtemp(path.join(this.cacheDirectory, 'animation-read-'))
    try {
      return await withGitTimeout(async () => {
        const [before, after] = await Promise.all((['before', 'after'] as const).map(async (name, index) => {
          const snapshot = await withRepoSlot(repo, 'read', () => this.resolveSide(repo, files[index], refs[index], signal))
          if ('status' in snapshot) return { reason: snapshot.status === 'absent' ? undefined : snapshot.reason }
          const copy = path.join(directory, name + path.extname(files[index]))
          const side = await this.loadSide(repo, files[index], snapshot.resolved, refs[index], snapshot.companionResolved, snapshot.companionIdentity, undefined, MAX_BYTES, signal, false, copy)
          return side.status === 'ready' ? { copy } : { reason: side.reason }
        }))
        if (signal?.aborted) throw new Error('Animation preview cancelled.')
        if (!before.copy && !after.copy) throw new Error(after.reason ?? before.reason ?? 'This animation is absent in both revisions.')
        const review = await fastGeometryService.animation(repo, files[after.copy ? 1 : 0], { before: before.copy, after: after.copy }, signal, req.meshes)
        // An unreadable revision must not look like an absent one.
        if (!before.copy && before.reason) review.left = { reason: before.reason }
        if (!after.copy && after.reason) review.right = { reason: after.reason }
        return review
      }, 60_000, 'Animation read')
    } finally { await fs.rm(directory, { recursive: true, force: true }).catch(() => {}) }
  }

  /**
   * Looks of the materials in a level. Those edited between the compared revisions, or that use an edited
   * parent or texture, are read once per revision and carry their earlier look in `before`.
   */
  async levelMaterials(repoPath: string, req: LevelMaterialsRequest, signal?: AbortSignal): Promise<LevelMaterials> {
    if (this.stopping) throw new Error('Blueprint reader is shutting down.')
    if (!req || typeof repoPath !== 'string' || req.detail !== undefined && typeof req.detail !== 'boolean') throw new Error('Invalid material request.')
    const refs = [req.leftRef, req.rightRef];
    [req.filePath, req.oldPath ?? req.filePath].forEach(validatePath); refs.forEach(validateRef)
    if (req.held !== undefined && (!Array.isArray(req.held) || req.held.some(name => typeof name !== 'string'))) throw new Error('Invalid material request.')
    // The reader takes one line of limited length; a texture left off the list is only sent twice.
    let room = 40_000
    const held = req.held?.filter(name => (room -= name.length + 3) > 0)
    const repo = await fs.realpath(repoPath), size = req.detail ? 512 : 256
    const strip = ({ files: _files, digest: _digest, ...item }: ReadMaterial): SurfaceMaterial => item
    const relative = (file: string) => path.relative(repo, file).replace(/\\/g, '/').toLowerCase()
    const now = await fastGeometryService.materials(repo, req.filePath, req.packages, size, { detail: req.detail, files: true, held })
    // The shapes and pictures on disk stay useful when Git cannot say what changed.
    const changed = refs.includes('ABSENT') || refs[0] === refs[1] ? new Set<string>() : await this.changedPackages(repo, refs).catch(() => new Set<string>())
    const edited = now.materials.filter(item => item.files?.some(file => changed.has(relative(file)))).map(item => item.package)
    const result: LevelMaterials = { schemaVersion: 1, materials: now.materials.map(strip), textures: now.textures, unread: 0 }
    if (!edited.length) return result
    await fs.mkdir(this.cacheDirectory, { recursive: true })
    const directory = await fs.mkdtemp(path.join(this.cacheDirectory, 'materials-read-'))
    try {
      return await withGitTimeout(async () => {
        const known = new Set<string>(), unread = new Set<string>()
        const sides = refs.map(ref => ({ ref, replacements: {} as Record<string, string | null>, read: now }))
        let files = now.materials.flatMap(item => item.files ?? []), remaining = MAX_MATERIAL_BYTES
        // An edited material can use textures that its version on disk does not, so look again until nothing new turns up.
        for (let round = 0; round < 4; round++) {
          const wanted = [...new Set(files)].filter(file => changed.has(relative(file)) && !known.has(file))
          if (!wanted.length) break
          const jobs = wanted.flatMap(file => sides.map((side, index) => ({ file, side, copy: path.join(directory, `${known.size + wanted.indexOf(file)}-${index}`) })))
          for (const file of wanted) known.add(file)
          const work = async () => {
            for (let job = jobs.shift(); job; job = jobs.shift()) {
              const { file, side, copy } = job
              // Listed as its own replacement, so both sides compare the same pictures.
              if (side.ref === 'WORKING') { side.replacements[file] = await fs.stat(file).then(() => file, () => null); continue }
              if (signal?.aborted) throw new Error('Material read cancelled.')
              const found = remaining > 0 ? await this.bytes(repo, path.relative(repo, file).replace(/\\/g, '/'), side.ref, copy, Math.min(MAX_BYTES, remaining)).catch(() => undefined) : undefined
              if (found === undefined) unread.add(file)
              else { side.replacements[file] = found && found.copy; remaining -= found?.size ?? 0 }
            }
          }
          await Promise.all([work(), work(), work(), work()])
          if (signal?.aborted) throw new Error('Material read cancelled.')
          for (const side of sides) side.read = await fastGeometryService.materials(repo, req.filePath, edited, size, { detail: req.detail, files: true, replacements: side.replacements })
          files = sides.flatMap(side => side.read.materials.flatMap(item => item.files ?? []))
        }
        result.unread = unread.size
        const [was, is] = sides.map(side => side.read)
        // Both versions can use the same texture name for different pictures.
        const own = (read: typeof now, item: ReadMaterial, version: string): SurfaceMaterial => {
          const copy = strip(item)
          for (const use of ['texture', 'normal', 'packed'] as const) { const name = copy[use]; if (name && read.textures[name]) { copy[use] = name + version; result.textures[name + version] = read.textures[name] } }
          return copy
        }
        for (const name of edited) {
          const index = result.materials.findIndex(item => item.package === name), before = was.materials.find(item => item.package === name), after = is.materials.find(item => item.package === name)
          // A version that could not be read must not look like an edit.
          if (index < 0 || !before || !after || [...before.files ?? [], ...after.files ?? []].some(file => unread.has(file))) continue
          result.materials[index] = { ...own(is, after, '@after'), ...(before.digest !== after.digest ? { before: own(was, before, '@before') } : {}) }
        }
        return result
      }, 100_000, 'Level material read')
    } finally { await fs.rm(directory, { recursive: true, force: true }).catch(() => {}) }
  }

  /** One file as a commit or the index holds it, without reading what is in it. Null when that revision has no such file. */
  private async bytes(repo: string, file: string, ref: string, directory: string, limit: number): Promise<{ copy: string; size: number } | null> {
    return withRepoSlot(repo, 'read', async () => {
      const blob = await execSafe(['rev-parse', '--verify', '--quiet', (ref === 'INDEX' ? '' : ref) + ':' + file], repo)
      if (blob.exitCode !== 0) return null
      const source = 'BLOB:' + blob.stdout.trim()
      if (await estimatedCaptureBytes(repo, file, source) > limit) throw new Error('This file exceeds the remaining capture budget.')
      await fs.mkdir(directory, { recursive: true })
      const saved = await assetDiffService.extractBlob(repo, file, source, directory, 'left')
      if (!saved.blobPath) throw new Error(saved.reason ?? 'Revision content is unavailable.')
      const bytes = await fs.readFile(saved.blobPath)
      if (!bytes.subarray(0, 42).toString().startsWith('version https://git-lfs.github.com/spec/v1')) return { copy: saved.blobPath, size: bytes.length }
      const content = await assetDiffService.resolveLfsPointer(repo, file, bytes)
      await fs.writeFile(saved.blobPath, content)
      return { copy: saved.blobPath, size: content.length }
    })
  }

  /** Lowercase repository paths of packages that differ. Shared by the batches of one view, and by views opened soon after. */
  private changedPackages(repo: string, refs: string[]) {
    const key = JSON.stringify([repo, ...refs]), saved = this.changed.get(key)
    if (saved && Date.now() - saved.at < 20_000) return saved.files
    const files = withRepoSlot(repo, 'read', () => changedPackages(repo, refs[0], refs[1])).then(names => new Set(names.map(name => name.toLowerCase())))
    this.changed.set(key, { at: Date.now(), files }); files.catch(() => this.changed.delete(key))
    while (this.changed.size > 4) this.changed.delete(this.changed.keys().next().value!)
    return files
  }

  /**
   * Cheap identity of both compared sides: resolves HEAD, the index and the working file
   * to blob/stat identities without reading or extracting any content. The renderer polls
   * it on repository ticks and re-compares only when the value changes.
   */
  async stamp(repoPath: string, req: Pick<BlueprintRequest, 'filePath' | 'oldPath' | 'leftRef' | 'rightRef'>): Promise<string> {
    if (this.stopping) throw new Error('Blueprint reader is shutting down.')
    if (!req || typeof repoPath !== 'string') throw new Error('Invalid Blueprint request.')
    validatePath(req.filePath); validatePath(req.oldPath ?? req.filePath)
    validateRef(req.leftRef); validateRef(req.rightRef)
    const repo = await fs.realpath(repoPath)
    return withGitTimeout(async () => {
      const parts: string[] = []
      for (const [file, ref] of [[req.oldPath ?? req.filePath, req.leftRef], [req.filePath, req.rightRef]] as const) {
        const side = await withRepoSlot(repo, 'read', () => this.resolveSide(repo, file, ref))
        parts.push('status' in side ? [side.status, side.reason ?? ''].join(':') : [side.identity, side.companionIdentity].join(':'))
      }
      return parts.join('|')
    }, 30_000, 'Blueprint revision stamp')
  }

  private async side(repo: string, file: string, ref: string, signal?: AbortSignal, refreshKeys?: Set<string>, byteLimit = MAX_BYTES, nativeGeometry = false, fastGeometry = false): Promise<BlueprintSide> {
    const snapshot = await withRepoSlot(repo, 'read', () => this.resolveSide(repo, file, ref, signal))
    if ('status' in snapshot) return snapshot
    const { identity, resolved, companionIdentity, companionResolved, revisionRef } = snapshot
    if (byteLimit < MAX_BYTES) {
      const estimate = await withRepoSlot(repo, 'read', async () => await estimatedCaptureBytes(repo, file, resolved) + await estimatedCaptureBytes(repo, file.replace(/\.(uasset|umap)$/i, '.uexp'), companionResolved))
      if (estimate > byteLimit) return { ref, path: file, status: 'unavailable', reason: 'External actor package exceeds the remaining 64 MB capture budget.' }
    }
    const key = sha([repo, file, ref, identity, companionIdentity, EXTRACTOR_VERSION].join('\0'))
    // Native exports are cancellable per request; never share an abort signal between viewers.
    if (nativeGeometry) return { ...await this.loadSide(repo, file, resolved, ref, companionResolved, companionIdentity, refreshKeys, byteLimit, signal, true, undefined, false, fastGeometry), resolvedRef: revisionRef }
    if (refreshKeys) this.identities.delete(key)
    let promise = this.identities.get(key)
    if (!promise) {
      promise = this.loadSide(repo, file, resolved, ref, companionResolved, companionIdentity, refreshKeys, byteLimit)
      this.identities.set(key, promise)
      void promise.then(side => {
        if (side.status === 'unavailable') this.identities.delete(key)
        while (this.identities.size > 8) this.identities.delete(this.identities.keys().next().value!)
      }, () => { this.identities.delete(key) })
    }
    const result = await promise
    return (result.sourceBytes ?? 0) > byteLimit ? { ref, path: file, status: 'unavailable', reason: 'External actor package exceeds the remaining 64 MB capture budget.' } : { ...result, resolvedRef: revisionRef }
  }

  private async resolveSide(repo: string, file: string, ref: string, signal?: AbortSignal): Promise<BlueprintSide | { identity: string; resolved: string; companionIdentity: string; companionResolved: string; revisionRef: string }> {
    if (signal?.aborted) throw new Error('Blueprint review cancelled.')
    if (ref === 'ABSENT') return { ref, path: file, status: 'absent' }
    let identity: string, resolved = ref, companionRef = ref
    if (ref === 'WORKING') {
      const absolute = await fs.realpath(path.join(repo, file)).catch(() => null)
      if (!absolute) return { ref, path: file, status: 'absent' }
      const relative = path.relative(repo, absolute)
      if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Blueprint path leaves the repository.')
      const stat = await fs.stat(absolute, { bigint: true })
      if (stat.size > BigInt(MAX_BYTES)) return { ref, path: file, status: 'unavailable', reason: 'Asset exceeds the 256 MB review limit.' }
      identity = `working:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
    } else {
      // Separate an absent path from an invalid or unavailable commit.
      if (ref !== 'INDEX') {
        const commit = await execSafe(['rev-parse', '--verify', ref + '^{commit}'], repo)
        if (commit.exitCode !== 0) return { ref, path: file, status: 'unavailable', reason: 'The selected revision is unavailable.' }
        resolved = commit.stdout.trim()
        companionRef = resolved
      }
      const blob = await execSafe(['rev-parse', '--verify', ref === 'INDEX' ? ':' + file : resolved + ':' + file], repo)
      if (blob.exitCode !== 0) return { ref, path: file, status: 'absent' }
      identity = blob.stdout.trim(); resolved = 'BLOB:' + identity
      const size = await execSafe(['cat-file', '-s', identity], repo)
      if (size.exitCode !== 0 || Number(size.stdout) > MAX_BYTES) return { ref, path: file, status: 'unavailable', reason: 'Revision content is unavailable or exceeds the 256 MB review limit.' }
    }
    if (signal?.aborted) throw new Error('Blueprint review cancelled.')
    const companion = file.replace(/\.(uasset|umap)$/i, '.uexp')
    let companionIdentity = '', companionResolved = 'ABSENT'
    if (ref === 'WORKING') {
      const extraPath = await fs.realpath(path.join(repo, companion)).catch(() => null)
      if (extraPath) {
        const relative = path.relative(repo, extraPath)
        if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Companion path leaves the repository.')
        const stat = await fs.stat(extraPath, { bigint: true })
        if (stat.size > BigInt(MAX_BYTES)) return { ref, path: file, status: 'unavailable', reason: 'Companion exports exceed the 256 MB review limit.' }
        companionIdentity = `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
        companionResolved = 'WORKING'
      }
    } else {
      const extra = await execSafe(['rev-parse', '--verify', companionRef === 'INDEX' ? ':' + companion : companionRef + ':' + companion], repo)
      if (extra.exitCode === 0) {
        companionIdentity = extra.stdout.trim()
        const size = await execSafe(['cat-file', '-s', companionIdentity], repo)
        if (size.exitCode !== 0 || Number(size.stdout) > MAX_BYTES) return { ref, path: file, status: 'unavailable', reason: 'Companion exports are unavailable or exceed the 256 MB review limit.' }
        companionResolved = 'BLOB:' + companionIdentity
      }
    }
    return { identity, resolved, companionIdentity, companionResolved, revisionRef: companionRef }
  }

  private async loadSide(repo: string, file: string, resolved: string, ref: string, companionRef: string, companionIdentity: string, refreshKeys?: Set<string>, byteLimit = MAX_BYTES, signal?: AbortSignal, nativeGeometry = false, copyTo?: string, packagesOnly = false, fastGeometry = false): Promise<BlueprintSide> {
    await fs.mkdir(this.cacheDirectory, { recursive: true })
    const temporary = await fs.mkdtemp(path.join(this.cacheDirectory, 'read-'))
    try {
      // Only byte capture holds a repository read slot. CPU extraction runs
      // after release, so a graph reader cannot delay staging or checkout.
      const snapshot = await withRepoSlot(repo, 'read', async (): Promise<BlueprintSide | { contentHash: string; key: string; blobPath: string; sourceBytes: number }> => {
      const before = ref === 'WORKING' ? await fs.stat(path.join(repo, file), { bigint: true }) : null
      const blob = await assetDiffService.extractBlob(repo, file, resolved, temporary, 'left', refreshKeys)
      if (!blob.blobPath) return { ref, path: file, status: 'unavailable', reason: blob.reason ?? 'Revision content is unavailable.' }
      if ((await fs.stat(blob.blobPath)).size > byteLimit) throw new Error('External actor package exceeds the remaining capture budget.')
      let bytes: Buffer = await fs.readFile(blob.blobPath)
      if (bytes.subarray(0, 42).toString().startsWith('version https://git-lfs.github.com/spec/v1')) {
        if (Number(/^size (\d+)$/m.exec(bytes.toString())?.[1] ?? 0) > byteLimit) throw new Error('External actor LFS object exceeds the remaining capture budget.')
        bytes = await assetDiffService.resolveLfsPointer(repo, file, bytes, refreshKeys)
        await fs.writeFile(blob.blobPath, bytes)
      }
      // Resolve companion exports from exactly the same revision/path.
      const companion = file.replace(/\.(uasset|umap)$/i, '.uexp')
      let companionHash = '', sourceBytes = bytes.length
      if (companionRef !== 'ABSENT') {
        const extra = await assetDiffService.extractBlob(repo, companion, companionRef, temporary, 'left', refreshKeys)
        if (!extra.blobPath) return { ref, path: file, status: 'unavailable', reason: extra.reason ?? 'Companion exports are unavailable.' }
        if ((await fs.stat(extra.blobPath)).size + sourceBytes > byteLimit) throw new Error('External actor exports exceed the remaining capture budget.')
        let extraBytes: Buffer = await fs.readFile(extra.blobPath)
        if (extraBytes.subarray(0, 42).toString().startsWith('version https://git-lfs.github.com/spec/v1')) {
          if (Number(/^size (\d+)$/m.exec(extraBytes.toString())?.[1] ?? 0) + sourceBytes > byteLimit) throw new Error('External actor LFS exports exceed the remaining capture budget.')
          extraBytes = await assetDiffService.resolveLfsPointer(repo, companion, extraBytes, refreshKeys)
          await fs.writeFile(extra.blobPath, extraBytes)
        }
        companionHash = sha(extraBytes); sourceBytes += extraBytes.length
        if (companionRef === 'WORKING') {
          const stat = await fs.stat(path.join(repo, companion), { bigint: true })
          if (`${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` !== companionIdentity) return { ref, path: file, status: 'unavailable', reason: 'Companion exports changed while being read. Retry the comparison.' }
        }
      }
      if (before) {
        const after = await fs.stat(path.join(repo, file), { bigint: true })
        if (before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || before.size !== after.size) return { ref, path: file, status: 'unavailable', reason: 'The file changed while being read. Retry the comparison.' }
      }
      const contentHash = sha(bytes)
      const key = sha(contentHash + companionHash + EXTRACTOR_VERSION)
      return { contentHash, key, blobPath: blob.blobPath, sourceBytes }
      })
      if ('status' in snapshot) return snapshot
      const force = refreshKeys !== undefined && !refreshKeys.has(snapshot.key)
      refreshKeys?.add(snapshot.key)
      const document = await this.extract(packagesOnly ? sha(snapshot.key + ':packages') : snapshot.key, snapshot.blobPath, force, packagesOnly)
      if (copyTo) {
        await fs.mkdir(path.dirname(copyTo), { recursive: true })
        await fs.copyFile(snapshot.blobPath, copyTo)
        if (companionRef !== 'ABSENT') await fs.copyFile(snapshot.blobPath.replace(/\.(uasset|umap)$/i, '.uexp'), copyTo.replace(/\.(uasset|umap)$/i, '.uexp'))
      }
      const geometry = nativeGeometry ? await nativeMeshService.extract(snapshot.blobPath, file, document, signal, fastGeometry) : undefined
      return { ref, path: file, status: 'ready', sourceBytes: snapshot.sourceBytes, contentHash: snapshot.contentHash, documentKey: snapshot.key, document, ...(geometry ? { geometry } : {}) }
    } catch (error) {
      return { ref, path: file, status: 'unavailable', reason: error instanceof Error ? error.message : String(error) }
    } finally { await fs.rm(temporary, { recursive: true, force: true }).catch(() => {}) }
  }

  private async extract(key: string, file: string, force = false, packagesOnly = false): Promise<BlueprintDocument> {
    if (this.stopping) throw new Error('Blueprint reader is shutting down.')
    if (force) this.cache.delete(key)
    const cached = this.cache.get(key)
    if (cached) return cached
    const running = this.inFlight.get(key)
    if (running) return running
    const run = async () => {
      const disk = path.join(this.cacheDirectory, key + '.json')
      const saved = force ? null : await fs.stat(disk).then(stat => stat.size <= 32 * 1024 * 1024 ? fs.readFile(disk, 'utf8') : null).then(text => text ? JSON.parse(text) as BlueprintDocument : null).catch(() => null)
      if (saved?.schemaVersion === 1 && saved.readerVersion === READER_VERSION && Array.isArray(saved.graphs)) return saved
      if (this.active >= 2) {
        if (this.waiting.length >= 8) throw new Error('Blueprint reader is busy. Retry after the current reads finish.')
        await new Promise<void>((wake, reject) => this.waiting.push({ wake, reject }))
      } else this.active++
      try {
        if (this.stopping) throw new Error('Blueprint reader is shutting down.')
        const reader = this.readers.find(reader => !reader.busy)
        if (!reader) throw new Error('Blueprint reader is busy.')
        const text = await reader.read(this.helperDirectory, file, packagesOnly)
        const document = JSON.parse(text) as BlueprintDocument
        if (document.readerVersion !== READER_VERSION) throw new Error('The installed Blueprint reader is outdated. Update or rebuild the Blueprint tools, then restart the app.')
        if (document.schemaVersion !== 1 || !Array.isArray(document.graphs)) throw new Error('Unexpected Blueprint reader response.')
        await fs.writeFile(disk, text)
        await this.prune()
        return document
      } finally { const next = this.waiting.shift(); if (next) next.wake(); else this.active-- }
    }
    const promise = run().then(document => {
      this.cache.set(key, document)
      while (this.cache.size > 8) this.cache.delete(this.cache.keys().next().value!)
      return document
    }).finally(() => this.inFlight.delete(key))
    this.inFlight.set(key, promise)
    return promise
  }

  private async scene(repo: string, root: BlueprintSide, signal?: AbortSignal, refreshKeys?: Set<string>, bakeMaterials = false, lod = 0, renderOnly = false) {
    root = { ...root, path: root.path.replace(/\\/g,'/') }
    const directory = await fs.mkdtemp(path.join(this.cacheDirectory, 'scene-read-'))
    const ref = root.resolvedRef ?? root.ref
    try {
      const content = root.path.slice(0, root.path.indexOf('Content/') + 8)
      if (!content.endsWith('Content/') || /(?:^|\/)Plugins\//i.test(content)) throw new Error('Scene snapshots require a conventional Content mount.')
      const frozenIndex = new Map<string, string>()
      const projectSpec = ':(glob)' + content.slice(0,-8).replace(/[[\]*?\\]/g,'\\$&') + '*.uproject'
      if (ref !== 'WORKING') await withRepoSlot(repo, 'read', async () => {
        const index = await execSafe(ref === 'INDEX' ? ['ls-files', '--stage', '-z', '--', ':(literal)' + content,projectSpec] : ['ls-tree','-r','-z',ref,'--',':(literal)' + content], repo)
        if (index.exitCode !== 0 || Buffer.byteLength(index.stdout) > MAX_SCENE_MANIFEST_BYTES) throw new Error('Index scene manifest is unavailable or too large.')
        for (const entry of index.stdout.split('\0').filter(Boolean)) {
          const match = (ref === 'INDEX' ? /^\d+ ([a-f0-9]{40}) (\d)\t(.+)$/ : /^\d+ (blob) ([a-f0-9]{40})\t(.+)$/).exec(entry)
          if (!match || ref === 'INDEX' && match[2] !== '0') throw new Error('Resolve index conflicts before reconstructing this scene.')
          frozenIndex.set(match[3], ref === 'INDEX' ? match[1] : match[2])
        }
        if (ref !== 'INDEX') {
          const folder = content.slice(0,-8)
          const top = await execSafe(['ls-tree','-z',ref + (folder ? ':' + folder.replace(/\/$/,'') : '')],repo)
          if (top.exitCode !== 0 || Buffer.byteLength(top.stdout) > 1024 * 1024) throw new Error('Captured project folder is unavailable.')
          for (const entry of top.stdout.split('\0').filter(Boolean)) {
            const match = /^\d+ blob ([a-f0-9]{40})\t(.+\.uproject)$/i.exec(entry)
            if (match) frozenIndex.set(folder + match[2],match[1])
          }
        }
      })
      const locate = async (file: string): Promise<string | null> => {
        if (ref !== 'WORKING') return frozenIndex.has(file) ? 'BLOB:' + frozenIndex.get(file) : null
        if (ref === 'WORKING') {
          const absolute = await fs.realpath(path.join(repo, file)).catch(() => null)
          if (!absolute) return null
          const relative = path.relative(repo, absolute)
          if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Scene dependency leaves the repository.')
          return 'WORKING'
        }
        return null
      }
      let projectStamp: { file: string; identity: string } | undefined
      const projectIdentity = async (file: string) => {
        const stat = await fs.stat(path.join(repo, file), { bigint: true })
        return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
      }
      const exportEngineVersion = await withRepoSlot(repo, 'read', async () => {
        const folder = content.slice(0,-8)
        const spec = ':(glob)' + folder.replace(/[[\]*?\\]/g,'\\$&') + '*.uproject'
        const manifest = ref === 'WORKING' ? await execSafe(['ls-files','-z','--cached','--others','--exclude-standard','--',spec],repo) : { exitCode: 0, stdout: [...frozenIndex.keys()].filter(file => /\.uproject$/i.test(file)).join('\0') }
        if (manifest.exitCode !== 0 || Buffer.byteLength(manifest.stdout) > 4 * 1024 * 1024) return undefined
        const candidates = [...new Set(manifest.stdout.split('\0').filter(file => file.startsWith(folder) && !file.slice(folder.length).includes('/') && /\.uproject$/i.test(file)))]
        if (candidates.length !== 1) return undefined
        const source = await locate(candidates[0])
        if (!source) return undefined
        if (ref === 'WORKING') projectStamp = { file: candidates[0], identity: await projectIdentity(candidates[0]) }
        const size = await estimatedCaptureBytes(repo,candidates[0],source)
        if (size > 1024 * 1024) throw new Error('Project association metadata exceeds 1 MB.')
        const project = await assetDiffService.extractBlob(repo,candidates[0],source,directory,'left',refreshKeys)
        if (!project.blobPath) throw new Error('Captured project association is unavailable.')
        const config = JSON.parse(await fs.readFile(project.blobPath,'utf8'))
        const association = config.EngineAssociation
        return typeof association === 'string' && /^5\.\d+(?:\.\d+)?$/.test(association) ? association : undefined
      })
      const snapshot = await captureSceneSnapshot({ root, directory, signal, renderOnly: renderOnly && root.document?.assetClass === '/Script/Engine.World',
        stamp: async files => {
          if (ref === 'INDEX') return '' // OIDs and paths are already frozen as one index manifest.
          if (ref !== 'WORKING') return ''
          const variants = files.flatMap(file => ['.uasset','.umap','.uexp','.ubulk','.uptnl'].map(ext => file.replace(/\.(uasset|umap)$/i, ext)))
          const values = []
          for (const file of variants) {
            await locate(file)
            const stat = await fs.stat(path.join(repo, file), { bigint: true }).catch(() => null)
            values.push(file + ':' + (stat ? `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : 'absent'))
          }
          return values.join('\0')
        },
        external: map => withRepoSlot(repo, 'read', async () => {
          const actors = externalActorPrefix(map)
          if (!actors) return []
          const prefixes = [actors, actors.replace('/__ExternalActors__/', '/__ExternalObjects__/')]
          if (ref !== 'WORKING') return [...frozenIndex.keys()].filter(file => prefixes.some(prefix => file.startsWith(prefix)) && /\.uasset$/i.test(file)).sort()
          const result = await execSafe(ref === 'WORKING' ? ['ls-files','-z','--cached','--others','--exclude-standard','--',...prefixes.map(p => ':(literal)' + p)] : ['ls-tree','-r','--name-only','-z',ref,'--',...prefixes.map(p => ':(literal)' + p)], repo)
          if (result.exitCode !== 0 || Buffer.byteLength(result.stdout) > 2 * 1024 * 1024) throw new Error('World external-package manifest is unavailable or too large.')
          return [...new Set(result.stdout.split('\0').filter(file => /\.uasset$/i.test(file)))].sort()
        }),
        capture: async (requested, destination, remaining) => {
          let file = requested
          const version = await withRepoSlot(repo, 'read', async () => {
            let source = await locate(file)
            if (file !== root.path && /\.uasset$/i.test(file) && source && await locate(file.replace(/\.uasset$/i,'.umap'))) throw new Error('Dependency has competing asset and map packages in this revision.')
            if (!source && /\.uasset$/i.test(file)) { file = file.replace(/\.uasset$/i,'.umap'); source = await locate(file) }
            if (!source) return null
            const companion = await locate(file.replace(/\.(umap|uasset)$/i,'.uexp'))
            const companionStat = companion === 'WORKING' ? await fs.stat(path.join(repo,file.replace(/\.(umap|uasset)$/i,'.uexp')), {bigint:true}) : null
            return { source, companion: companion ?? 'ABSENT', companionIdentity: companionStat ? `${companionStat.size}:${companionStat.mtimeNs}:${companionStat.ctimeNs}` : '' }
          })
          if (!version) return { status: 'unavailable' as const, ref, path: requested, reason: 'Dependency is absent in the selected revision.' }
          destination = destination.replace(/\.(uasset|umap)$/i, path.extname(file))
          const captured = await this.loadSide(repo,file,version.source,ref,version.companion,version.companionIdentity,refreshKeys,Math.min(MAX_BYTES,remaining),signal,false,destination,file !== root.path && !/\.umap$/i.test(file))
          if (captured.status !== 'ready') return captured
          let bytes = captured.sourceBytes ?? 0
          const hashes = [captured.documentKey!]
          for (const ext of ['.ubulk','.uptnl']) await withRepoSlot(repo, 'read', async () => {
            const bulkFile = file.replace(/\.(uasset|umap)$/i,ext), source = await locate(bulkFile)
            if (!source) return
            const estimate = await estimatedCaptureBytes(repo, bulkFile, source)
            if (estimate > Math.min(MAX_BYTES, remaining - bytes)) throw new Error('Scene bulk data exceeds the capture byte budget.')
            const temporary = await fs.mkdtemp(path.join(directory,'bulk-'))
            try {
              const blob = await assetDiffService.extractBlob(repo,bulkFile,source,temporary,'left',refreshKeys)
              if (!blob.blobPath) throw new Error(blob.reason ?? 'Bulk revision is unavailable.')
              let data: Buffer = await fs.readFile(blob.blobPath)
              if (data.subarray(0,42).toString().startsWith('version https://git-lfs.github.com/spec/v1')) data = await assetDiffService.resolveLfsPointer(repo,bulkFile,data,refreshKeys)
              if (data.length > Math.min(MAX_BYTES,remaining-bytes)) throw new Error('Scene bulk data exceeds the capture byte budget.')
              await fs.writeFile(destination.replace(/\.(uasset|umap)$/i,ext),data)
              hashes.push(sha(data)); bytes += data.length
            } finally { await fs.rm(temporary,{recursive:true,force:true}) }
          })
          return { ...captured, sourceBytes: bytes, snapshotHash: sha(hashes.join('\0')) }
        }
      })
      if (projectStamp && await projectIdentity(projectStamp.file) !== projectStamp.identity) throw new Error('Working project association changed during scene capture. Retry.')
      return await nativeSceneService.extract(root,directory,{...snapshot,exportEngineVersion},signal,bakeMaterials,refreshKeys !== undefined,lod)
    } catch (error) {
      return { status: 'unavailable' as const, engineVersion: root.document?.engineVersion ?? '', packages: [], complete: false, diagnostics: [], reason: error instanceof Error ? error.message : String(error) }
    } finally { await fs.rm(directory,{recursive:true,force:true}).catch(() => {}) }
  }

  private async prune() {
    if (Date.now() - this.pruneAt < 60_000) return
    this.pruneAt = Date.now()
    const files = await fs.readdir(this.cacheDirectory)
    const entries = await Promise.all(files.filter(f => /^[a-f0-9]{64}\.json$/.test(f)).map(async f => ({ file: path.join(this.cacheDirectory, f), stat: await fs.stat(path.join(this.cacheDirectory, f)) })))
    let total = entries.reduce((sum, e) => sum + e.stat.size, 0)
    for (const entry of entries.sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs)) {
      if (total <= MAX_CACHE_BYTES) break
      await fs.unlink(entry.file); total -= entry.stat.size
    }
  }

  stop() {
    nativeMeshService.stop()
    nativeSceneService.stop()
    this.stopping = true
    for (const reader of this.readers) reader.stop()
    for (const waiter of this.waiting.splice(0)) waiter.reject(new Error('Blueprint reader is shutting down.'))
    this.cache.clear(); this.identities.clear()
  }
}
export const blueprintRevisionService = new BlueprintRevisionService()
