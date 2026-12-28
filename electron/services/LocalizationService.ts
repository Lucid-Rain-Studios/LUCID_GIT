import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { assetDiffService } from './AssetDiffService'
import { execSafe } from '../util/dugite-exec'
import { withRepoSlot as claimRepoSlot } from '../util/repo-gate'
import { isLocalizationFile, type LocalizationDocument } from '../localizationTypes'
import { LOCALIZATION_MAX_BYTES, readLocalization } from './LocalizationReader'

/** Names this work in "repository is busy" messages and logs. */
const withRepoSlot = <T>(repo: string, kind: 'read' | 'write', fn: () => Promise<T>): Promise<T> =>
  claimRepoSlot(repo, kind, fn, undefined, 'localization scan')

const pending = new Map<string, Promise<LocalizationDocument>>()

export async function previewLocalization(repo: string, file: string, ref: string): Promise<LocalizationDocument> {
  if (typeof repo !== 'string' || typeof file !== 'string' || !isLocalizationFile(file) || path.isAbsolute(file) || file.includes('\0') || file.split(/[\\/]/).some(p => p === '..' || p.toLowerCase() === '.git')) throw new Error('Select a repository-relative localization file.')
  if (!['WORKING', 'INDEX', 'HEAD'].includes(ref) && !/^[a-f0-9]{40}(?:\^1)?$/i.test(ref)) throw new Error('Invalid localization revision.')
  const key = JSON.stringify([repo, file, ref])
  const existing = pending.get(key)
  if (existing) return existing
  const task = withRepoSlot(repo, 'read', async () => {
    let resolved = ref
    if (ref === 'WORKING') {
      const root = await fs.realpath(repo), target = await fs.realpath(path.join(repo, file))
      const relative = path.relative(root, target)
      if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Localization file is outside the repository.')
      if ((await fs.stat(target)).size > LOCALIZATION_MAX_BYTES) throw new Error('Localization preview exceeds the 32 MB limit.')
    } else {
      const blob = await execSafe(['rev-parse', '--verify', ref === 'INDEX' ? ':' + file : ref + ':' + file], repo)
      if (blob.exitCode !== 0 || !/^[a-f0-9]{40}$/i.test(blob.stdout.trim())) throw new Error('Localization file is unavailable in this revision.')
      resolved = 'BLOB:' + blob.stdout.trim()
      const size = await execSafe(['cat-file', '-s', blob.stdout.trim()], repo)
      if (size.exitCode !== 0 || Number(size.stdout) > LOCALIZATION_MAX_BYTES) throw new Error('Localization file is unavailable or exceeds the 32 MB limit.')
    }
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'lucid-localization-'))
    try {
      // Reuse authenticated, deduplicated LFS recovery and exact-byte extraction.
      const result = await assetDiffService.extractBlob(repo, file, resolved, temp, 'right', undefined, LOCALIZATION_MAX_BYTES)
      if (!result.blobPath) throw new Error(result.reason ?? 'Localization file unavailable.')
      if (result.sizeBytes > LOCALIZATION_MAX_BYTES) throw new Error('Localization preview exceeds the 32 MB limit.')
      let bytes: Buffer = await fs.readFile(result.blobPath)
      if (bytes.subarray(0, 43).toString().startsWith('version https://git-lfs.github.com/spec/v1')) {
        const declared = Number(bytes.toString().match(/^size (\d+)$/m)?.[1])
        if (!Number.isSafeInteger(declared) || declared > LOCALIZATION_MAX_BYTES) throw new Error('LFS localization exceeds the 32 MB limit or has an invalid size.')
        bytes = await assetDiffService.resolveLfsPointer(repo, file, bytes)
      }
      return readLocalization(bytes, file)
    } finally { await fs.rm(temp, { recursive: true, force: true }) }
  }).finally(() => pending.delete(key))
  pending.set(key, task)
  return task
}
