import React from 'react'
import type { BlueprintComparison, BlueprintSide } from '@/ipc'
import { LocalizationTable, type LocalizationSide } from '../viewer/LocalizationPreview'
import type { LocalizationEntry } from '../../../electron/localizationTypes'

export function stringTableSide(side: BlueprintSide): LocalizationSide {
  if (side.status === 'absent') return { absent: true }
  if (side.status !== 'ready') return { error: side.reason ?? 'String table revision unavailable.' }
  const tables = side.document?.assetReview?.objects.filter(object => object.classPath === '/Script/Engine.StringTable') ?? []
  if (!tables.length || tables.some(object => !object.decoded || !Array.isArray(object.properties.StringTableEntries))) return { error: 'String table entries could not be decoded.' }
  const entries: LocalizationEntry[] = tables.flatMap(object => (object.properties.StringTableEntries as Array<Omit<LocalizationEntry, 'namespace'>>).map(entry => ({ ...entry, namespace: String(object.properties.StringTableNamespace ?? '') })))
  return { document: { format: 'stringtable', version: 1, entries } }
}

export function StringTableReview({ result, single, title, labels, onRetry }: { result: BlueprintComparison; single: boolean; title: string; labels: { left: string; right: string }; onRetry(): void }) {
  const revision = (ref: string) => ref === 'WORKING' ? 'Working copy' : ref === 'INDEX' ? 'Index' : ref === 'ABSENT' ? 'Absent' : ref === 'HEAD' ? 'HEAD' : ref.slice(0, 12)
  return <LocalizationTable title={title} left={single ? { absent: true } : stringTableSide(result.left)} right={stringTableSide(result.right)} compare={!single} labels={{ left: labels.left + ' · ' + revision(result.left.ref), right: labels.right + ' · ' + revision(result.right.ref) }} onRetry={onRetry} />
}
