import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import * as crypto from 'crypto'
import { execBinary, execSafe, gitAuthArgs } from '../util/dugite-exec'
import { authService } from './AuthService'
import { gitService } from './GitService'
import { ueHeadlessService } from './UEHeadlessService'
import { performanceService } from './PerformanceService'

// ── Types ─────────────────────────────────────────────────────────────────────

export type AssetType =
  | 'texture' | 'audio' | 'video'
  | 'level' | 'generic-ue'
  | 'binary'

export interface PreviewData {
  previewPath: string | null   // absolute path to cached PNG, or null
  sizeBytes: number
  width?: number
  height?: number
  format?: string
}

export type AssetDelta =
  | { kind: 'texture'
      sizeDelta: number
      widthBefore: number; heightBefore: number
      widthAfter: number;  heightAfter: number
      formatBefore: string; formatAfter: string }
  | { kind: 'metadata'
      before: Record<string, string>
      after:  Record<string, string> }
  | { kind: 'unavailable'; reason: string }

export interface AssetDiffResult {
  assetType: AssetType
  left:  PreviewData
  right: PreviewData
  delta: AssetDelta
  cacheKey: string
  ueAvailable: boolean
  fallbackReason: string | null
}

export interface AssetDiffRequest {
  repoPath:  string
  filePath:  string
  leftRef:   string   // commit SHA, 'HEAD', 'INDEX', or 'WORKING'
  rightRef:  string
  editorBinaryOverride?: string
}

// ── Constants ─────────────────────────────────────────────────────────────────

const TEXTURE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.tga', '.bmp', '.gif', '.tiff', '.tif', '.exr', '.hdr', '.psd', '.dds', '.webp'])
const AUDIO_EXTS   = new Set(['.wav', '.mp3', '.ogg', '.flac', '.aif', '.aiff', '.wem'])
const VIDEO_EXTS   = new Set(['.mp4', '.avi', '.mov', '.wmv', '.mkv', '.bk2'])
const LFS_POINTER  = 'version https://git-lfs.github.com/spec/v1'
const CACHE_BASE   = path.join(os.homedir(), '.lucid-git', 'cache', 'asset-diffs')

// ── Thumbnail concurrency ────────────────────────────────────────────────────
//
// A file list asks for every visible thumbnail at once, and each request runs
// a `git cat-file`, scans the blob for an embedded PNG, and may hand it to
// sharp to decode. Caught in the act during a 13,000-file merge: fifteen of
// these in flight simultaneously, all twelve seconds old, while the main
// process was already blocked for eight seconds. Ungated they compete with the
// git operation the user is actually waiting on.
//
// The cap is small on purpose. These are previews — arriving a moment later
// costs nothing, where starving a merge of CPU costs the whole window. It comes
// from the Performance settings (1–2 workers by preset).
let activeThumbnails = 0
const waitingThumbnails: (() => void)[] = []

async function withThumbnailSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeThumbnails >= performanceService.get().thumbnailWorkers) {
    await new Promise<void>(resolve => { waitingThumbnails.push(resolve) })
  }
  activeThumbnails++
  try {
    return await fn()
  } finally {
    activeThumbnails--
    // Hand the slot straight to whoever has been waiting longest.
    waitingThumbnails.shift()?.()
  }
}
const PREVIEW_MAX_BYTES = 256 * 1024 * 1024
// Embedded thumbnail scan: bounded windows, never the whole asset in memory.
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
const PNG_SCAN_WINDOW = 4 * 1024 * 1024
const PNG_MAX_BYTES = 16 * 1024 * 1024
const PNG_MAX_CHUNKS = 4096
const PNG_MIN_BYTES = 67 // smallest valid PNG
const CACHE_MAX_BYTES = 5 * 1024 * 1024 * 1024 // 5 GB

// ── Sharp (optional native dep) ───────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let sharpLib: any = null
// eslint-disable-next-line @typescript-eslint/no-require-imports -- optional native dep, must stay lazy
try { sharpLib = require('sharp') } catch { /* not installed */ }

// ── Helpers ───────────────────────────────────────────────────────────────────

function hash8(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 8)
}

function cacheDir(req: AssetDiffRequest): string {
  return path.join(
    CACHE_BASE,
    hash8(req.repoPath),
    `${hash8(req.filePath)}-${hash8(req.leftRef)}-${hash8(req.rightRef)}`,
  )
}

async function dirSizeBytes(dir: string): Promise<number> {
  let total = 0
  try {
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) total += await dirSizeBytes(full)
      else try { total += (await fs.promises.stat(full)).size } catch { /* skip */ }
    }
  } catch { /* skip */ }
  return total
}

// ── Service ───────────────────────────────────────────────────────────────────

class AssetDiffService {
  private lfsReads = new Map<string, Promise<Buffer>>()
  private lfsFailures = new Map<string, { reason: string; until: number }>()
  private async identity(repoPath: string, filePath: string, ref: string): Promise<{ key: string; ref: string }> {
    if (ref === 'WORKING') {
      const stat = await fs.promises.stat(path.join(repoPath, filePath), { bigint: true }).catch(() => null)
      if (!stat) return { key: 'working:missing', ref }
      return { key: 'working:' + stat.size + ':' + stat.mtimeNs + ':' + stat.ctimeNs, ref }
    }
    const blob = await execSafe(['rev-parse', '--verify', ref === 'INDEX' ? ':' + filePath : ref + ':' + filePath], repoPath)
    if (blob.exitCode !== 0) return { key: 'missing:' + ref, ref }
    const sha = blob.stdout.trim()
    return { key: sha, ref: 'BLOB:' + sha }
  }

  classify(filePath: string): AssetType {
    const ext = path.extname(filePath).toLowerCase()
    if (TEXTURE_EXTS.has(ext)) return 'texture'
    if (AUDIO_EXTS.has(ext))   return 'audio'
    if (VIDEO_EXTS.has(ext))   return 'video'
    if (ext === '.umap')       return 'level'
    if (ext === '.uasset' || ext === '.upk' || ext === '.udk') return 'generic-ue'
    return 'binary'
  }

  /**
   * Extract one side of a diff to the cache directory.
   * Returns the path to the extracted file, or null if unavailable.
   */
  async extractBlob(
    repoPath: string,
    filePath: string,
    ref: string,
    destDir: string,
    side: 'left' | 'right',
    retryLfs?: Set<string>,
    maxBytes = PREVIEW_MAX_BYTES,
  ): Promise<{ blobPath: string | null; sizeBytes: number; reason?: string }> {
    const ext      = path.extname(filePath)
    const destFile = path.join(destDir, `${side}${ext}`)

    // Working-tree file — copy directly
    if (ref === 'WORKING') {
      const src = path.join(repoPath, filePath)
      try {
        const stat = await fs.promises.stat(src)
        if (stat.size > PREVIEW_MAX_BYTES) return { blobPath: null, sizeBytes: stat.size, reason: 'Asset exceeds the 256 MB preview limit' }
        await fs.promises.copyFile(src, destFile)
        return { blobPath: destFile, sizeBytes: stat.size }
      } catch (error) {
        return { blobPath: null, sizeBytes: 0, reason: 'Working file unavailable: ' + String(error) }
      }
    }

    // Git blob extraction
    const gitRef = ref.startsWith('BLOB:') ? ref.slice(5) : ref === 'INDEX' ? `:${filePath}` : `${ref}:${filePath}`
    let binary: Buffer
    try {
      binary = await execBinary(['cat-file', '-p', gitRef], repoPath)
    } catch (error) {
      return { blobPath: null, sizeBytes: 0, reason: 'Git asset unavailable: ' + String(error) }
    }
    if (binary.subarray(0, LFS_POINTER.length).toString() === LFS_POINTER) {
      const pointer = binary.toString('utf8')
      try {
        const declared = Number(pointer.match(/size (\d+)/)?.[1] ?? 0)
        if (declared > maxBytes) return { blobPath: null, sizeBytes: declared, reason: `LFS asset exceeds the ${maxBytes / 1024 / 1024} MB preview limit` }
        binary = await this.resolveLfsPointer(repoPath, filePath, binary, retryLfs)
      } catch (error) {
        const sizeMatch = pointer.match(/size (\d+)/)
        return { blobPath: null, sizeBytes: sizeMatch ? parseInt(sizeMatch[1]) : 0, reason: 'LFS content unavailable: ' + String(error) }
      }
    }
    try {
      await fs.promises.writeFile(destFile, binary)
    return { blobPath: destFile, sizeBytes: binary.length }
    } catch (error) {
      return { blobPath: null, sizeBytes: binary.length, reason: 'Unable to write asset preview: ' + String(error) }
    }
  }

  /** Resolve a captured pointer without checking out or modifying its worktree file. */
  async resolveLfsPointer(repoPath: string, filePath: string, pointer: Buffer, retryLfs?: Set<string>): Promise<Buffer> {
    const text = pointer.toString('utf8')
    const oid = text.match(/^oid sha256:([a-f0-9]{64})$/m)?.[1]
    const size = Number(text.match(/^size (\d+)$/m)?.[1])
    if (!oid || !Number.isSafeInteger(size) || size < 0) throw new Error('Invalid LFS pointer.')
    if (size > PREVIEW_MAX_BYTES) throw new Error('LFS asset exceeds the 256 MB preview limit.')
    const [token, remoteUrl] = await Promise.all([authService.getCurrentToken(), gitService.getRemoteUrl(repoPath)])
    const key = crypto.createHash('sha256').update(JSON.stringify([path.resolve(repoPath), remoteUrl, oid, size, token ?? ''])).digest('hex')
    const force = retryLfs !== undefined && !retryLfs.has('lfs:' + key)
    retryLfs?.add('lfs:' + key)
    if (force) this.lfsFailures.delete(key)
    const failed = this.lfsFailures.get(key)
    if (failed && failed.until > Date.now()) throw new Error(failed.reason)
    this.lfsFailures.delete(key)
    const existing = this.lfsReads.get(key)
    if (existing) return existing
    const pending = (async () => {
      try {
        const content = await execBinary([...gitAuthArgs(token, remoteUrl), 'lfs', 'smudge', '--', filePath], repoPath, pointer)
        if (content.length !== size || crypto.createHash('sha256').update(content).digest('hex') !== oid) throw new Error('LFS content is unavailable or does not match the selected pointer.')
        return content
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        this.lfsFailures.set(key, { reason, until: Date.now() + 15_000 })
        while (this.lfsFailures.size > 32) this.lfsFailures.delete(this.lfsFailures.keys().next().value!)
        throw error
      }
    })().finally(() => this.lfsReads.delete(key))
    this.lfsReads.set(key, pending)
    return pending
  }

  /**
   * Find the first complete PNG stream embedded in a file (UE assets store
   * their thumbnail as raw PNG). Reads fixed-size windows through a file handle
   * instead of loading the whole asset, which can be hundreds of megabytes, and
   * stops at the first valid stream. Each window is one async read, so the main
   * process keeps servicing IPC between windows.
   */
  private async findFirstPng(blobPath: string): Promise<Buffer | null> {
    const handle = await fs.promises.open(blobPath, 'r')
    try {
      const { size } = await handle.stat()
      // The extra bytes let a signature that straddles two windows be seen once.
      const window = Buffer.allocUnsafe(PNG_SCAN_WINDOW + PNG_SIGNATURE.length - 1)
      for (let offset = 0; offset < size; offset += PNG_SCAN_WINDOW) {
        const { bytesRead } = await handle.read(window, 0, window.length, offset)
        const view = window.subarray(0, bytesRead)
        // A hit belongs to the window that contains its first byte.
        for (let at = view.indexOf(PNG_SIGNATURE); at !== -1 && at < PNG_SCAN_WINDOW; at = view.indexOf(PNG_SIGNATURE, at + 1)) {
          const png = await this.readPngAt(handle, offset + at, size)
          if (png) return png
        }
        if (bytesRead < window.length) break
      }
      return null
    } finally { await handle.close() }
  }

  /** Walk PNG chunks from a signature to IEND with small positional reads; null when the stream is not a bounded, complete PNG. */
  private async readPngAt(handle: fs.promises.FileHandle, start: number, size: number): Promise<Buffer | null> {
    const header = Buffer.allocUnsafe(8)
    let position = start + PNG_SIGNATURE.length
    for (let chunks = 0; chunks < PNG_MAX_CHUNKS && position + 12 <= size; chunks++) {
      await handle.read(header, 0, 8, position)
      const length = header.readUInt32BE(0)
      const end = position + 12 + length  // length(4) + type(4) + data + crc(4)
      if (end > size || end - start > PNG_MAX_BYTES) return null
      if (header.toString('latin1', 4, 8) === 'IEND') {
        if (end - start < PNG_MIN_BYTES) return null
        const png = Buffer.allocUnsafe(end - start)
        const { bytesRead } = await handle.read(png, 0, png.length, start)
        return bytesRead === png.length ? png : null
      }
      position = end
    }
    return null
  }

  /** Extract the embedded PNG thumbnail from a UE asset binary file. */
  private async extractUEThumbnail(blobPath: string, outPng: string): Promise<boolean> {
    try {
      const png = await this.findFirstPng(blobPath)
      if (!png) return false
      await fs.promises.writeFile(outPng, png)
      return true
    } catch {
      return false
    }
  }

  /** Build a PreviewData (PNG thumbnail) for an image blob using sharp. */
  private async renderTexturePreview(
    blobPath: string,
    outPng: string,
  ): Promise<{ width: number; height: number; format: string } | null> {
    if (!sharpLib || !blobPath) return null
    try {
      const img = sharpLib(blobPath)
      const meta = await img.metadata()
      // Write a capped-size preview PNG (max 800px wide)
      await img
        .resize({ width: 800, withoutEnlargement: true })
        .png()
        .toFile(outPng)
      return {
        width:  meta.width  ?? 0,
        height: meta.height ?? 0,
        format: meta.format ?? 'unknown',
      }
    } catch {
      return null
    }
  }

  /** Evict cache entries (oldest-first) until total size is under CACHE_MAX_BYTES. */
  private async evictCache(): Promise<void> {
    const total = await dirSizeBytes(CACHE_BASE)
    if (total <= CACHE_MAX_BYTES) return

    // Collect all entry dirs with their mtimes
    const entries: { dir: string; mtime: number }[] = []
    try {
      for (const repo of await fs.promises.readdir(CACHE_BASE)) {
        const repoDir = path.join(CACHE_BASE, repo)
        for (const entry of await fs.promises.readdir(repoDir)) {
          const entryDir = path.join(repoDir, entry)
          try {
            const stat = await fs.promises.stat(entryDir)
            entries.push({ dir: entryDir, mtime: stat.mtimeMs })
          } catch { /* skip */ }
        }
      }
    } catch { return }

    entries.sort((a, b) => a.mtime - b.mtime)
    let remaining = total

    for (const { dir } of entries) {
      if (remaining <= CACHE_MAX_BYTES * 0.8) break
      const size = await dirSizeBytes(dir)
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {})
      remaining -= size
    }
  }

  /** Main entry point: diff two refs of one file. Results are cached. */
  async diff(req: AssetDiffRequest): Promise<AssetDiffResult> {
    const assetType = this.classify(req.filePath)
    const [leftIdentity, rightIdentity] = await Promise.all([this.identity(req.repoPath, req.filePath, req.leftRef), this.identity(req.repoPath, req.filePath, req.rightRef)])
    const dir = cacheDir({ ...req, leftRef: leftIdentity.key, rightRef: rightIdentity.key })
    const resultFile = path.join(dir, 'result.json')
    const key = `${hash8(req.repoPath)}-${hash8(req.filePath)}-${hash8(req.leftRef)}-${hash8(req.rightRef)}`

    // Cache hit
    if (fs.existsSync(resultFile)) {
      try {
        const cached = JSON.parse(fs.readFileSync(resultFile, 'utf8')) as AssetDiffResult
        // Touch to update mtime for LRU eviction
        fs.utimesSync(dir, new Date(), new Date())
        return cached
      } catch { /* corrupt cache — re-render */ }
    }

    fs.mkdirSync(dir, { recursive: true })

    // Extract both blobs
    const [leftBlob, rightBlob] = await Promise.all([
      this.extractBlob(req.repoPath, req.filePath, leftIdentity.ref, dir, 'left'),
      this.extractBlob(req.repoPath, req.filePath, rightIdentity.ref, dir, 'right'),
    ])

    let left:  PreviewData = { previewPath: null, sizeBytes: leftBlob.sizeBytes }
    let right: PreviewData = { previewPath: null, sizeBytes: rightBlob.sizeBytes }
    let delta: AssetDelta  = { kind: 'unavailable', reason: 'No preview available' }
    let ueAvailable        = false
    let fallbackReason: string | null = null

    // ── Texture / image ────────────────────────────────────────────────────────
    if (assetType === 'texture') {
      if (!sharpLib) {
        fallbackReason = 'Image processing library (sharp) not available'
      } else {
        const leftOut  = path.join(dir, 'left.preview.png')
        const rightOut = path.join(dir, 'right.preview.png')

        const [leftMeta, rightMeta] = await Promise.all([
          leftBlob.blobPath  ? this.renderTexturePreview(leftBlob.blobPath, leftOut)   : Promise.resolve(null),
          rightBlob.blobPath ? this.renderTexturePreview(rightBlob.blobPath, rightOut) : Promise.resolve(null),
        ])

        if (leftMeta)  left  = { previewPath: leftOut,  sizeBytes: leftBlob.sizeBytes,  ...leftMeta }
        if (rightMeta) right = { previewPath: rightOut, sizeBytes: rightBlob.sizeBytes, ...rightMeta }

        delta = {
          kind: 'texture',
          sizeDelta:    rightBlob.sizeBytes - leftBlob.sizeBytes,
          widthBefore:  leftMeta?.width  ?? 0,
          heightBefore: leftMeta?.height ?? 0,
          widthAfter:   rightMeta?.width  ?? 0,
          heightAfter:  rightMeta?.height ?? 0,
          formatBefore: leftMeta?.format  ?? 'unknown',
          formatAfter:  rightMeta?.format ?? 'unknown',
        }
      }
    }

    // ── UE assets / levels — extract embedded thumbnails, then try commandlet ───
    if (assetType === 'generic-ue' || assetType === 'level') {
      const project = req.repoPath
      let editorBin: string | null = null
      try {
        const entries = fs.readdirSync(req.repoPath)
        const uproject = entries.find(f => f.endsWith('.uproject'))
        if (uproject) {
          const raw = JSON.parse(fs.readFileSync(path.join(req.repoPath, uproject), 'utf8'))
          editorBin = await ueHeadlessService.findEditorBinary(
            raw['EngineAssociation'] ?? '',
            req.editorBinaryOverride,
          )
        }
      } catch { /* no uproject */ }

      if (!editorBin) {
        fallbackReason = 'Unreal Editor not found — showing metadata only'
      } else if (ueHeadlessService.isEditorRunning(project)) {
        fallbackReason = 'Unreal Editor is open — cannot spawn commandlet while editor is running'
      } else {
        ueAvailable = true
        fallbackReason = 'UE commandlet diff not yet available in this build'
      }

      // Try to extract embedded PNG thumbnails from each side's binary
      const leftThumbOut  = path.join(dir, 'left.preview.png')
      const rightThumbOut = path.join(dir, 'right.preview.png')
      const [leftHasThumb, rightHasThumb] = await Promise.all([
        leftBlob.blobPath  ? this.extractUEThumbnail(leftBlob.blobPath,  leftThumbOut)  : Promise.resolve(false),
        rightBlob.blobPath ? this.extractUEThumbnail(rightBlob.blobPath, rightThumbOut) : Promise.resolve(false),
      ])

      if (leftHasThumb)  left  = { ...left,  previewPath: leftThumbOut }
      if (rightHasThumb) right = { ...right, previewPath: rightThumbOut }

      if (leftHasThumb || rightHasThumb) {
        // Use texture-kind delta so AssetDiffViewer renders image panes
        delta = {
          kind:         'texture',
          sizeDelta:    rightBlob.sizeBytes - leftBlob.sizeBytes,
          widthBefore:  0, heightBefore: 0,
          widthAfter:   0, heightAfter:  0,
          formatBefore: assetType === 'level' ? 'Level (.umap)'    : 'UE Asset (.uasset)',
          formatAfter:  assetType === 'level' ? 'Level (.umap)'    : 'UE Asset (.uasset)',
        }
        if (leftHasThumb && rightHasThumb) fallbackReason = null
      } else {
        // No embedded thumbnail — metadata fallback
        delta = {
          kind: 'metadata',
          before: {
            'File size': formatBytes(leftBlob.sizeBytes),
            'Type':      assetType === 'level' ? 'Level (.umap)' : 'UE Asset (.uasset)',
            'Ref':       req.leftRef,
          },
          after: {
            'File size': formatBytes(rightBlob.sizeBytes),
            'Type':      assetType === 'level' ? 'Level (.umap)' : 'UE Asset (.uasset)',
            'Ref':       req.rightRef,
          },
        }
      }
    }

    // ── Audio / video / other binary — metadata only ───────────────────────────
    if (assetType === 'audio' || assetType === 'video' || assetType === 'binary') {
      delta = {
        kind: 'metadata',
        before: { 'File size': formatBytes(leftBlob.sizeBytes),  'Ref': req.leftRef },
        after:  { 'File size': formatBytes(rightBlob.sizeBytes), 'Ref': req.rightRef },
      }
    }

    const unavailable = [leftBlob.reason, rightBlob.reason].filter(Boolean).join('; ')
    if (unavailable) { delta = { kind: 'unavailable', reason: unavailable }; fallbackReason = unavailable }
    const result: AssetDiffResult = {
      assetType, left, right, delta, cacheKey: key, ueAvailable, fallbackReason,
    }

    if (!unavailable) await fs.promises.writeFile(resultFile, JSON.stringify(result, null, 2), 'utf8')
    this.evictCache().catch(() => {})

    return result
  }

  /** Single-ref thumbnail — used by file row, BinaryDiff, and history panel. */
  async renderThumbnail(repoPath: string, filePath: string, ref: string): Promise<string | null> {
    if (performanceService.get().thumbnails === 'off') return null
    const identity = await this.identity(repoPath, filePath, ref).catch(() => null)
    if (!identity) return null
    const dir = path.join(CACHE_BASE, hash8(repoPath), `thumb-${hash8(filePath)}-${hash8(identity.key)}`)
    fs.mkdirSync(dir, { recursive: true })

    // A cache hit costs nothing, so it answers without taking a slot — a
    // scrolled-back file list is almost entirely cache hits and should not
    // queue behind three cold renders.
    const outPng = path.join(dir, 'thumb.png')
    if (fs.existsSync(outPng)) return outPng

    return withThumbnailSlot(async () => {
      // Another request may have rendered this while we waited for the slot.
      if (fs.existsSync(outPng)) return outPng
      return this.renderThumbnailUncapped(repoPath, filePath, identity.ref, dir, outPng)
    })
  }

  private async renderThumbnailUncapped(
    repoPath: string, filePath: string, ref: string, dir: string, outPng: string,
  ): Promise<string | null> {
    const blob = await this.extractBlob(repoPath, filePath, ref, dir, 'left')
    if (!blob.blobPath) return null

    // UE assets: try to extract the embedded PNG thumbnail first
    const ext = path.extname(filePath).toLowerCase()
    if (ext === '.uasset' || ext === '.umap' || ext === '.upk' || ext === '.udk') {
      if (await this.extractUEThumbnail(blob.blobPath, outPng)) return outPng
    }

    // Image files: use sharp
    if (!sharpLib) return null
    const meta = await this.renderTexturePreview(blob.blobPath, outPng)
    return meta ? outPng : null
  }

  /** Lightweight metadata — no rendering. */
  async extractMetadata(repoPath: string, filePath: string, ref: string): Promise<Record<string, string>> {
    const assetType = this.classify(filePath)
    const dir = path.join(CACHE_BASE, hash8(repoPath), `meta-${hash8(filePath)}-${hash8(ref)}`)
    fs.mkdirSync(dir, { recursive: true })

    const blob = await this.extractBlob(repoPath, filePath, ref, dir, 'left')
    const meta: Record<string, string> = {
      'File size': formatBytes(blob.sizeBytes),
      'Type':      assetType,
      'Ref':       ref,
    }

    if (assetType === 'texture' && blob.blobPath && sharpLib) {
      try {
        const info = await sharpLib(blob.blobPath).metadata()
        meta['Width']  = `${info.width ?? '?'}px`
        meta['Height'] = `${info.height ?? '?'}px`
        meta['Format'] = info.format ?? 'unknown'
      } catch { /* ignore */ }
    }

    return meta
  }
}

function formatBytes(b: number): string {
  if (b <= 0)             return '0 B'
  if (b < 1_024)          return `${b} B`
  if (b < 1_048_576)      return `${(b / 1_024).toFixed(1)} KB`
  if (b < 1_073_741_824)  return `${(b / 1_048_576).toFixed(1)} MB`
  return `${(b / 1_073_741_824).toFixed(2)} GB`
}

export const assetDiffService = new AssetDiffService()
