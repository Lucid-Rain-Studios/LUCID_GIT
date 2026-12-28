import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { exec, execBinary, execWithStdin } from './dugite-exec'

const POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\n[\s\S]*?^size (\d+)$/m
const MAX_POINTER_BYTES = 1024
const FLAG_EXTENDED = 0x4000
const FLAG_ASSUME_VALID = 0x8000
const STAGE_MASK = 0x3000

interface UnsizedEntry { path: string; oid: string; sizeAt: number }

/**
 * Entries that Git wrote without looking at the file: no size and no times.
 * A zero size next to a real time means the opposite. Git sets it on purpose for
 * a file that was edited in the instant it was staged, and it must stay zero:
 * with a size, Git would take the edited file for the staged one.
 * Returns null for anything but a complete, checksummed SHA-1 index.
 */
export function findUnsizedEntries(index: Buffer): UnsizedEntry[] | null {
  if (index.length < 32 || index.toString('latin1', 0, 4) !== 'DIRC') return null
  const version = index.readUInt32BE(4)
  if (version < 2 || version > 4) return null
  const body = index.length - 20
  if (!createHash('sha1').update(index.subarray(0, body)).digest().equals(index.subarray(body))) return null
  const found: UnsizedEntry[] = []
  let at = 12
  let previous: Buffer = Buffer.alloc(0)
  for (let left = index.readUInt32BE(8); left > 0; left--) {
    if (at + 62 > body) return null
    const start = at
    const flags = index.readUInt16BE(at + 60)
    at += flags & FLAG_EXTENDED ? 64 : 62
    let strip = 0
    if (version === 4) {
      let byte = index[at++]
      strip = byte & 0x7f
      while (byte & 0x80) { byte = index[at++]; strip = ((strip + 1) << 7) | (byte & 0x7f) }
    }
    const end = index.indexOf(0, at)
    if (end < 0 || end >= body) return null
    let name = index.subarray(at, end)
    if (version === 4) {
      name = Buffer.concat([previous.subarray(0, previous.length - strip), name])
      previous = name
      at = end + 1
    } else {
      at = start + ((end - start + 8) & ~7)
    }
    const regular = (index.readUInt32BE(start + 24) & 0o170000) === 0o100000
    // Conflicted, sparse, intent-to-add and assume-unchanged entries keep Git's own rules.
    const unseen = [0, 4, 8, 12, 36].every(field => index.readUInt32BE(start + field) === 0)
    if (regular && unseen && !(flags & (STAGE_MASK | FLAG_EXTENDED | FLAG_ASSUME_VALID))) {
      found.push({ path: name.toString('utf8'), oid: index.toString('hex', start + 40, start + 60), sizeAt: start + 36 })
    }
  }
  return found
}

/** Content sizes named by the LFS pointers among these blobs. */
async function pointerSizes(repoPath: string, oids: string[]): Promise<Map<string, number>> {
  const sizes = new Map<string, number>()
  const { stdout } = await execWithStdin(['cat-file', '--batch-check'], repoPath, oids.join('\n') + '\n')
  const small = stdout.split('\n').map(line => line.split(' '))
    .filter(([, type, size]) => type === 'blob' && Number(size) <= MAX_POINTER_BYTES).map(([oid]) => oid)
  if (!small.length) return sizes
  const output = await execBinary(['cat-file', '--batch'], repoPath, Buffer.from(small.join('\n') + '\n'))
  for (let at = 0; at < output.length;) {
    const line = output.indexOf(10, at)
    if (line < 0) break
    const [oid, , length] = output.toString('latin1', at, line).split(' ')
    const end = line + 1 + Number(length)
    const size = Number(POINTER.exec(output.toString('latin1', line + 1, end))?.[1])
    // The index holds 32 bits, and zero would still mean "unknown".
    if (size > 0 && size < 2 ** 32) sizes.set(oid, size)
    at = end + 1
  }
  return sizes
}

/**
 * A file that LFS never downloaded holds the pointer itself, so its size is not
 * the asset's. A file dated 1970 would match the missing time in the index.
 */
async function mustStayUnsized(file: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(file)
    if (stat.mtimeMs < 1000) return true
    if (stat.size > MAX_POINTER_BYTES) return false
    return POINTER.test(await fs.readFile(file, 'latin1'))
  } catch { return true }
}

/**
 * Unstaging and popping a stash make Git forget the size of every file they
 * touch. Until those files are committed or reverted, each status then reads
 * all of them again through Git LFS, and a stash reads them four times.
 *
 * The LFS pointer names the size, so put it back. This is what the entry held
 * after a checkout: a file of another size is changed without being read, and a
 * file of the same size is still compared by content, because the time stays
 * unknown. Best effort: whatever is unusual is left as Git wrote it. Call it
 * while holding the repository's write slot.
 */
export async function restoreIndexSizes(repoPath: string): Promise<number> {
  const file = path.resolve(repoPath, (await exec(['rev-parse', '--git-path', 'index'], repoPath)).stdout.trim())
  const unsized = findUnsizedEntries(await fs.readFile(file))
  if (!unsized?.length) return 0
  const attributes = (await execWithStdin(['check-attr', '-z', '--stdin', 'filter'], repoPath, unsized.map(e => e.path + '\0').join(''))).stdout.split('\0')
  const lfs = new Set<string>()
  for (let i = 0; i + 2 < attributes.length; i += 3) if (attributes[i + 2] === 'lfs') lfs.add(attributes[i])
  const candidates = unsized.filter(entry => lfs.has(entry.path))
  if (!candidates.length) return 0
  const sizes = await pointerSizes(repoPath, [...new Set(candidates.map(entry => entry.oid))])
  const wanted = new Map<string, number>()
  for (let i = 0; i < candidates.length; i += 32) {
    await Promise.all(candidates.slice(i, i + 32).map(async entry => {
      const size = sizes.get(entry.oid)
      if (size && !await mustStayUnsized(path.join(repoPath, entry.path))) wanted.set(`${entry.oid} ${entry.path}`, size)
    }))
  }
  if (!wanted.size) return 0

  // The same protocol Git uses: own index.lock, write it, rename it into place.
  const lock = file + '.lock'
  const handle = await fs.open(lock, 'wx')
  let renamed = false
  try {
    const before = await fs.stat(file)
    const index = await fs.readFile(file)
    let restored = 0
    for (const entry of findUnsizedEntries(index) ?? []) {
      const size = wanted.get(`${entry.oid} ${entry.path}`)
      if (size) { index.writeUInt32BE(size, entry.sizeAt); restored++ }
    }
    if (!restored) return 0
    createHash('sha1').update(index.subarray(0, index.length - 20)).digest().copy(index, index.length - 20)
    await handle.writeFile(index)
    // Git trusts an entry only if it is older than the index. A newer index time
    // would hide an edit made in the same instant; an older one costs a re-read.
    const time = Math.floor(before.mtimeMs / 1000)
    await handle.utimes(time, time)
    await handle.close()
    await fs.rename(lock, file)
    renamed = true
    return restored
  } finally {
    await handle.close().catch(() => {})
    if (!renamed) await fs.unlink(lock).catch(() => {})
  }
}
