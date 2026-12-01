import type { LocalizationDocument, LocalizationEntry } from '../localizationTypes'

export const LOCALIZATION_MAX_BYTES = 32 * 1024 * 1024
const MAX_ENTRIES = 100_000
const MAGIC = Buffer.from('0e147475674a03fc4a15909dc3377f1b', 'hex')

// Binary layout reference: https://github.com/akintos/UnrealLocres/blob/master/LocresLib/LocresFile.cs
export function readLocalization(bytes: Buffer, file: string): LocalizationDocument {
  if (bytes.length > LOCALIZATION_MAX_BYTES) throw new Error('Localization preview exceeds the 32 MB limit.')
  if (!/\.locres$/i.test(file)) return readJson(bytes, /\.manifest$/i.test(file) ? 'manifest' : 'archive')
  let position = 0, end = bytes.length
  const need = (size: number) => {
    if (size < 0 || position + size > end) throw new Error('Truncated or invalid localization resource.')
  }
  const int = () => { need(4); const value = bytes.readInt32LE(position); position += 4; return value }
  const count = () => { const value = int(); if (value < 0 || value > MAX_ENTRIES) throw new Error('Invalid localization entry count (limit 100,000).'); return value }
  const string = () => {
    const length = int(), size = Math.abs(length) * (length < 0 ? 2 : 1)
    need(size)
    if (!length) return ''
    if (bytes[position + size - 1] !== 0 || (length < 0 && bytes[position + size - 2] !== 0)) throw new Error('Invalid localization string terminator.')
    const value = bytes.toString(length < 0 ? 'utf16le' : 'utf8', position, position + size - (length < 0 ? 2 : 1))
    position += size
    return value
  }
  let version = 0
  if (bytes.subarray(0, 16).equals(MAGIC)) { position = 16; need(1); version = bytes[position++] }
  if (version > 3) throw new Error(`Unsupported locres version ${version}.`)
  const strings: string[] = []
  if (version >= 1) {
    need(8)
    const offset = Number(bytes.readBigInt64LE(position)); position += 8
    const resume = position
    if (offset !== -1) {
      if (!Number.isSafeInteger(offset) || offset < resume || offset > bytes.length - 4) throw new Error('Invalid localization string table offset.')
      position = offset
      const size = count()
      for (let i = 0; i < size; i++) { strings.push(string()); if (version >= 2) int() }
      if (position !== bytes.length) throw new Error('Unexpected localization string table data.')
      end = offset
    }
    position = resume
  }
  const expected = version >= 2 ? count() : undefined
  const namespaces = count(), entries: LocalizationEntry[] = []
  for (let i = 0; i < namespaces; i++) {
    if (version >= 2) int() // precomputed namespace hash (32-bit in both optimized formats)
    const namespace = string(), size = count()
    if (entries.length + size > MAX_ENTRIES) throw new Error('Localization preview exceeds 100,000 entries.')
    for (let j = 0; j < size; j++) {
      if (version >= 2) int()
      const key = string(), sourceHash = (int() >>> 0).toString(16).padStart(8, '0')
      let translation: string
      if (version >= 1) {
        const index = int()
        if (index < 0 || index >= strings.length) throw new Error('Invalid localization string index.')
        translation = strings[index]
      } else translation = string()
      entries.push({ namespace, key, sourceHash, translation })
    }
  }
  if (position !== end || (expected !== undefined && expected !== entries.length)) throw new Error('Localization resource entry count or size mismatch.')
  return { format: 'locres', version, entries }
}

function readJson(bytes: Buffer, format: 'manifest' | 'archive'): LocalizationDocument {
  const text = bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.subarray(2).toString('utf16le') : bytes.toString('utf8').replace(/^\uFEFF/, '')
  const root = JSON.parse(text)
  if (!root || !Number.isInteger(root.FormatVersion) || typeof root.Namespace !== 'string') throw new Error('Not an Unreal localization manifest/archive.')
  const entries: LocalizationEntry[] = []
  // JSON contents are data. Only known localization fields are displayed.
  type Node = { Namespace?: string; Children?: Child[]; Subnamespaces?: Node[] }
  type Child = { Source?: { Text?: string }; Translation?: { Text?: string }; Key?: string; Keys?: { Key: string; Path?: string }[] }
  const visit = (node: Node, parent: string, depth: number) => {
    if (depth > 64) throw new Error('Localization namespaces are too deeply nested.')
    const namespace = [parent, node.Namespace].filter(Boolean).join('.')
    for (const child of node.Children ?? []) {
      const keys = format === 'manifest' ? child.Keys ?? [] : [{ Key: child.Key ?? '', Path: undefined }]
      for (const key of keys) {
        if (entries.length >= MAX_ENTRIES) throw new Error('Localization preview exceeds 100,000 entries.')
        entries.push({ namespace, key: key.Key, source: child.Source?.Text, translation: child.Translation?.Text, location: key.Path })
      }
    }
    for (const child of node.Subnamespaces ?? []) visit(child, namespace, depth + 1)
  }
  visit(root, '', 0)
  return { format, version: root.FormatVersion, entries }
}
