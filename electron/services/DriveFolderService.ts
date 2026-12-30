import type { DriveZip } from '../enginePluginTypes'
import type { ZipSource } from '../util/zip-reader'

// Reads a Google Drive folder shared as "Anyone with the link", without an
// account or API key. This uses the pages Drive serves to browsers rather than
// a supported API: if Google changes them, fix it here, or move to the Drive API.

const IDLE_TIMEOUT_MS = 45_000
const MAX_FOLDERS = 40
const MAX_DEPTH = 3
const ID = /^[\w-]{10,128}$/

export class DriveError extends Error {
  /** Repeating the request would not help. */
  permanent = true
}

export function parseDriveFolderId(url: string): string {
  let parsed: URL
  try { parsed = new URL(url.trim()) } catch { throw new DriveError('Paste the full Google Drive folder link.') }
  const id = parsed.pathname.match(/\/folders\/([^/]+)/)?.[1] ?? ''
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'drive.google.com' || !ID.test(id)) {
    throw new DriveError('That is not a Google Drive folder link. It should look like https://drive.google.com/drive/folders/…')
  }
  return id
}

const decode = (html: string) => html.replace(/&(?:#(\d+)|#x([\da-f]+)|(amp|lt|gt|quot|apos|nbsp));/gi, (_, dec, hex, name) =>
  name ? ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' } as Record<string, string>)[name.toLowerCase()]
    : String.fromCodePoint(Math.min(0x10ffff, dec ? Number(dec) : parseInt(hex, 16))))

export function parseFolderPage(html: string): Array<{ id: string; name: string; modified: string; folder: boolean }> {
  if (!html.includes('flip-entries')) {
    throw new DriveError('Google Drive did not return this folder. Check that it is shared as "Anyone with the link".')
  }
  return html.split(/<div class="flip-entry" id="entry-/).slice(1).flatMap(block => {
    const id = block.match(/^([\w-]+)"/)?.[1]
    const name = block.match(/class="flip-entry-title">([^<]*)</)?.[1]
    if (!id || !ID.test(id) || name === undefined) throw new DriveError('Google Drive changed how it lists folders, so Lucid Git can no longer read this one.')
    return [{ id, name: decode(name).trim(), modified: decode(block.match(/class="flip-entry-last-modified"><div>([^<]*)</)?.[1] ?? ''), folder: /href="[^"]*\/folders\//.test(block) }]
  })
}

export class DriveFolderService {
  constructor(private hosts = { list: 'https://drive.google.com', download: 'https://drive.usercontent.google.com' }) {}

  /** Every zip in the folder and its subfolders. */
  async listZips(folderUrl: string, signal?: AbortSignal): Promise<DriveZip[]> {
    const queue = [{ id: parseDriveFolderId(folderUrl), path: '', depth: 0 }]
    const seen = new Set<string>(), zips: DriveZip[] = []
    while (queue.length) {
      const { id, path, depth } = queue.shift()!
      if (seen.has(id)) continue
      if (seen.add(id).size > MAX_FOLDERS) throw new DriveError(`This link has more than ${MAX_FOLDERS} subfolders. Share a folder that only holds plugin zips.`)
      const response = await this.request(`${this.hosts.list}/embeddedfolderview?id=${id}`, {}, signal)
      if (!response.ok) {
        await response.body?.cancel()
        throw new DriveError(`Google Drive could not open the folder (${response.status}). Check that it is shared as "Anyone with the link".`)
      }
      for (const entry of parseFolderPage(await response.text())) {
        if (entry.folder) { if (depth < MAX_DEPTH) queue.push({ id: entry.id, path: path ? `${path}/${entry.name}` : entry.name, depth: depth + 1 }) }
        else if (/\.zip$/i.test(entry.name)) zips.push({ fileId: entry.id, name: entry.name, folder: path, modified: entry.modified })
      }
    }
    return zips
  }

  async openZip(fileId: string, signal?: AbortSignal): Promise<ZipSource> {
    if (!ID.test(fileId)) throw new DriveError('The Google Drive file ID is not valid.')
    const probe = await this.range(fileId, 0, 1, signal)
    await probe.response.body?.cancel()
    const size = probe.total
    const range = this.range.bind(this)
    return {
      size,
      async *open(start, end, signal) {
        if (start === end) return
        const idle = new AbortController()
        const { response, total } = await range(fileId, start, end, signal ? AbortSignal.any([signal, idle.signal]) : idle.signal)
        if (total !== size) { await response.body?.cancel(); throw new DriveError('The zip changed on Google Drive during the download. Try again.') }
        const reader = response.body!.getReader()
        try {
          for (;;) {
            const timer = setTimeout(() => idle.abort(new Error('Google Drive stopped sending data.')), IDLE_TIMEOUT_MS)
            const { done, value } = await reader.read().finally(() => clearTimeout(timer))
            if (done) return
            yield value
          }
        } finally { await reader.cancel().catch(() => {}) }
      },
    }
  }

  private async range(fileId: string, start: number, end: number, signal?: AbortSignal): Promise<{ response: Response; total: number }> {
    // `confirm=t` answers the "too large to scan for viruses" page.
    const url = `${this.hosts.download}/download?id=${fileId}&export=download&confirm=t`
    const response = await this.request(url, { Range: `bytes=${start}-${end - 1}` }, signal)
    const range = response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/)
    if (response.status === 206 && range && Number(range[1]) === start && Number(range[2]) === end - 1) return { response, total: Number(range[3]) }
    await response.body?.cancel()
    if (response.status === 429 || response.status >= 500) throw new Error(`Google Drive is busy (${response.status}). Try again later.`)
    if (response.status === 404) throw new DriveError('The zip is no longer on Google Drive. Ask an admin to publish the plugins again.')
    throw new DriveError(`Google Drive refused the download (${response.status}). It may not be shared as "Anyone with the link", or it was downloaded too often today. Try again later.`)
  }

  private async request(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<Response> {
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(new Error('Google Drive did not answer.')), IDLE_TIMEOUT_MS)
    try {
      return await fetch(url, { headers, signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal })
    } catch (error) {
      if (signal?.aborted || timeout.signal.aborted) throw error
      throw new Error(`Could not reach Google Drive. Check your internet connection. (${(error as { cause?: Error }).cause?.message ?? error})`)
    } finally { clearTimeout(timer) }
  }
}

export const driveFolderService = new DriveFolderService()
