import { createHash } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'

// Reads a zip through byte ranges, so a remote multi-gigabyte archive can be
// listed, and single folders taken from it, without downloading all of it.

export interface ZipSource {
  size: number
  /** Stream bytes [start, end). */
  open(start: number, end: number, signal?: AbortSignal): AsyncIterable<Uint8Array>
}

export interface ZipEntry {
  path: string
  method: number
  crc: number
  compressedSize: number
  size: number
  offset: number
  /** Where the next record starts; bounds this entry's data. */
  end: number
}

export interface ZipIndex { entries: ZipEntry[]; sha256: string }

const MAX_INDEX_BYTES = 128 * 1024 * 1024
const SPAN_BYTES = 64 * 1024 * 1024
const SPAN_GAP = 256 * 1024
const ATTEMPTS = 4
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i

export async function readRange(source: ZipSource, start: number, end: number, signal?: AbortSignal): Promise<Buffer> {
  return retry(async () => {
    const chunks: Uint8Array[] = []
    let length = 0
    for await (const chunk of source.open(start, end, signal)) { chunks.push(chunk); length += chunk.length }
    if (length !== end - start) throw new Error('The download ended early.')
    return Buffer.concat(chunks)
  }, signal)
}

async function retry<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted()
    try { return await run() } catch (error) {
      if (signal?.aborted || attempt >= ATTEMPTS || (error as { permanent?: boolean }).permanent) throw error
      await new Promise(resolve => setTimeout(resolve, 300 * 2 ** attempt))
    }
  }
}

/** Rejects any name that could land outside, or alias another file inside, the target folder. */
function safePath(name: string): string {
  const parts = name.split('/')
  // eslint-disable-next-line no-control-regex
  if (!name || /[\\:*?"<>|\x00-\x1f]/.test(name) || parts.some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part) || RESERVED.test(part))) {
    throw new Error(`The zip contains an unsafe file path: ${JSON.stringify(name)}`)
  }
  return name
}

export async function readZipIndex(source: ZipSource, signal?: AbortSignal): Promise<ZipIndex> {
  const tailStart = Math.max(0, source.size - 65_557 - 20)
  const tail = await readRange(source, tailStart, source.size, signal)
  let at = tail.length - 22
  while (at >= 0 && !(tail.readUInt32LE(at) === 0x06054b50 && at + 22 + tail.readUInt16LE(at + 20) === tail.length)) at--
  if (at < 0) throw new Error('This file is not a complete zip archive.')
  let count = tail.readUInt16LE(at + 10), length = tail.readUInt32LE(at + 12), offset = tail.readUInt32LE(at + 16)
  if (at >= 20 && tail.readUInt32LE(at - 20) === 0x07064b50) {
    const recordAt = Number(tail.readBigUInt64LE(at - 12))
    if (recordAt + 56 > source.size) throw new Error('The zip index is damaged.')
    const record = await readRange(source, recordAt, recordAt + 56, signal)
    if (record.readUInt32LE(0) !== 0x06064b50) throw new Error('The zip index is damaged.')
    count = Number(record.readBigUInt64LE(32)); length = Number(record.readBigUInt64LE(40)); offset = Number(record.readBigUInt64LE(48))
  }
  if (length > MAX_INDEX_BYTES || offset + length > source.size) throw new Error('The zip index is damaged or too large.')

  const index = await readRange(source, offset, offset + length, signal)
  const entries: ZipEntry[] = [], starts: number[] = [], seen = new Set<string>()
  let p = 0, records = 0
  while (p + 46 <= index.length && index.readUInt32LE(p) === 0x02014b50) {
    const flags = index.readUInt16LE(p + 8), method = index.readUInt16LE(p + 10)
    const nameLength = index.readUInt16LE(p + 28), extraLength = index.readUInt16LE(p + 30), commentLength = index.readUInt16LE(p + 32)
    let compressedSize = index.readUInt32LE(p + 20), size = index.readUInt32LE(p + 24), entryOffset = index.readUInt32LE(p + 42)
    const name = index.toString('utf8', p + 46, p + 46 + nameLength)
    const extra = index.subarray(p + 46 + nameLength, p + 46 + nameLength + extraLength)
    for (let x = 0; x + 4 <= extra.length; x += 4 + extra.readUInt16LE(x + 2)) {
      if (extra.readUInt16LE(x) !== 1) continue
      let y = x + 4
      const next = () => { const value = Number(extra.readBigUInt64LE(y)); y += 8; return value }
      if (size === 0xffffffff) size = next()
      if (compressedSize === 0xffffffff) compressedSize = next()
      if (entryOffset === 0xffffffff) entryOffset = next()
    }
    if (entryOffset + compressedSize > offset) throw new Error('The zip index is damaged.')
    starts.push(entryOffset)
    if (!name.endsWith('/')) {
      if (flags & 1) throw new Error('Password-protected zips are not supported.')
      if (method !== 0 && method !== 8) throw new Error(`${name} uses an unsupported compression method. Create a standard zip.`)
      if (((index.readUInt32LE(p + 38) >>> 16) & 0xf000) === 0xa000) throw new Error(`The zip contains a link, which is not supported: ${name}`)
      const key = safePath(name).toLowerCase()
      if (seen.has(key)) throw new Error(`The zip contains the same file twice: ${name}`)
      seen.add(key)
      entries.push({ path: name, method, crc: index.readUInt32LE(p + 16), compressedSize, size, offset: entryOffset, end: 0 })
    }
    records++
    p += 46 + nameLength + extraLength + commentLength
  }
  if (records !== count) throw new Error('The zip index is damaged.')

  starts.sort((a, b) => a - b)
  const ends = new Map(starts.map((start, i) => [start, starts[i + 1] ?? offset]))
  for (const entry of entries) entry.end = ends.get(entry.offset)!
  return { entries, sha256: createHash('sha256').update(index).digest('hex') }
}

/** Sequential reader over a chunked stream. */
class ByteReader {
  position = 0
  private pending: Uint8Array = new Uint8Array(0)
  private iterator: AsyncIterator<Uint8Array>
  constructor(stream: AsyncIterable<Uint8Array>, private onBytes: (count: number) => void) { this.iterator = stream[Symbol.asyncIterator]() }

  async *take(count: number): AsyncGenerator<Uint8Array> {
    while (count > 0) {
      if (!this.pending.length) {
        const next = await this.iterator.next()
        if (next.done) throw new Error('The download ended early.')
        this.pending = next.value
        this.onBytes(next.value.length)
      }
      const chunk = this.pending.subarray(0, count)
      this.pending = this.pending.subarray(chunk.length)
      this.position += chunk.length
      count -= chunk.length
      yield chunk
    }
  }
  async skipTo(position: number): Promise<void> { for await (const chunk of this.take(position - this.position)) void chunk }
  async read(count: number): Promise<Buffer> {
    const chunks: Uint8Array[] = []
    for await (const chunk of this.take(count)) chunks.push(chunk)
    return Buffer.concat(chunks)
  }
  async close(): Promise<void> { await this.iterator.return?.() }
}

/**
 * Stream the content of `entries`, verifying size and CRC. `consume` may be
 * called again for an entry whose download was interrupted, so it must start over.
 */
export async function readZipEntries(
  source: ZipSource,
  entries: ZipEntry[],
  consume: (entry: ZipEntry, content: AsyncIterable<Uint8Array>) => Promise<void>,
  options: { signal?: AbortSignal; concurrency?: number; onBytes?: (count: number) => void } = {},
): Promise<void> {
  const spans: ZipEntry[][] = []
  for (const entry of [...entries].sort((a, b) => a.offset - b.offset)) {
    const span = spans.at(-1), last = span?.at(-1)
    if (span && last && entry.offset - last.end <= SPAN_GAP && entry.end - span[0].offset <= SPAN_BYTES) span.push(entry)
    else spans.push([entry])
  }

  const stop = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal
  const readSpan = async (span: ZipEntry[]) => {
    let done = 0, counted = 0
    await retry(async () => {
      // Bytes of an interrupted attempt are fetched again; take them back out of the count.
      options.onBytes?.(-counted)
      counted = 0
      const base = span[done].offset
      const reader = new ByteReader(source.open(base, span.at(-1)!.end, signal), count => { counted += count; options.onBytes?.(count) })
      try {
        while (done < span.length) {
          signal.throwIfAborted()
          const entry = span[done]
          await reader.skipTo(entry.offset - base)
          const header = await reader.read(30)
          if (header.readUInt32LE(0) !== 0x04034b50) throw new Error(`The zip is damaged near ${entry.path}.`)
          await reader.skipTo(reader.position + header.readUInt16LE(26) + header.readUInt16LE(28))
          const dataEnd = reader.position + entry.compressedSize
          await readEntry(entry, reader.take(entry.compressedSize), consume, signal)
          await reader.skipTo(dataEnd)
          done++
          // Progress already made is kept if a later entry fails.
          counted = 0
        }
      } finally { await reader.close().catch(() => {}) }
    }, signal)
  }

  let next = 0
  const workers = Array.from({ length: Math.min(options.concurrency ?? 4, spans.length) }, async () => {
    while (next < spans.length) await readSpan(spans[next++])
  })
  try { await Promise.all(workers) } catch (error) {
    stop.abort()
    await Promise.allSettled(workers)
    throw error
  }
}

async function readEntry(entry: ZipEntry, data: AsyncIterable<Uint8Array>, consume: (entry: ZipEntry, content: AsyncIterable<Uint8Array>) => Promise<void>, signal: AbortSignal): Promise<void> {
  let size = 0, crc = 0
  const checked = async (content: AsyncIterable<Uint8Array>) => {
    await consume(entry, (async function* () {
      for await (const chunk of content) {
        size += chunk.length
        if (size > entry.size) throw new Error(`${entry.path} is larger than the zip states.`)
        crc = zlib.crc32(chunk, crc)
        yield chunk
      }
    })())
  }
  if (entry.method === 8) await pipeline(data, zlib.createInflateRaw(), checked, { signal })
  else await pipeline(data, checked, { signal })
  if (size !== entry.size || crc !== entry.crc) throw new Error(`${entry.path} is damaged in the zip or was corrupted during download.`)
}
