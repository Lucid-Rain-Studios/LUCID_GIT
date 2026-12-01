import type { BlueprintSide } from '@/ipc'
import { canonical, propertyChanges } from './unrealAssetReview'

export interface DataTableRow { name: string; fields: Record<string, unknown>; decoded: boolean; opaqueProperties: string[]; diagnostics: string[] }
export interface DataTableSide { rows: DataTableRow[]; absent?: boolean; error?: string; structure?: string }

export function dataTableSide(side: BlueprintSide): DataTableSide {
  if (side.status === 'absent') return { rows: [], absent: true }
  if (side.status !== 'ready') return { rows: [], error: side.reason ?? 'Data Table revision unavailable.' }
  const tables = side.document?.assetReview?.objects.filter(object => object.classPath === '/Script/Engine.DataTable') ?? []
  if (tables.length !== 1 || !tables[0].decoded || !Array.isArray(tables[0].properties.DataTableRows)) return { rows: [], error: 'Data Table rows could not be decoded.' }
  const rows = tables[0].properties.DataTableRows as DataTableRow[]
  if (rows.some(row => !row || typeof row.name !== 'string' || !row.fields || typeof row.fields !== 'object') || new Set(rows.map(row => row.name)).size !== rows.length) return { rows: [], error: 'Invalid or duplicate Data Table row names. Comparison is ambiguous.' }
  return { rows, structure: String(tables[0].properties.RowStruct ?? '') }
}

export function dataTableChanges(left: DataTableSide, right: DataTableSide) {
  const before = new Map(left.rows.map(row => [row.name, row])), after = new Map(right.rows.map(row => [row.name, row]))
  const known = !left.error && !right.error
  return [...new Set([...before.keys(), ...after.keys()])].map(name => {
    const old = before.get(name), current = after.get(name)
    const opaque = new Set([...(old?.opaqueProperties ?? []), ...(current?.opaqueProperties ?? [])])
    const fields = (row?: DataTableRow) => Object.fromEntries(Object.entries(row?.fields ?? {}).filter(([key]) => !opaque.has(key)))
    const changes = known ? propertyChanges(fields(old), fields(current)) : []
    const status = !known || old?.decoded === false || current?.decoded === false ? 'unknown' : !old ? 'added' : !current ? 'removed' : canonical(old.fields) !== canonical(current.fields) ? 'modified' : 'unchanged'
    return { name, left: old, right: current, status, changes }
  })
}

// Preserve exact saved names for identity/comparison; shorten only the label.
export const dataTableFieldLabel = (name: string) => name.replace(/_\d+_[a-f0-9]{32}(?=\.|\[|$)/gi, '')
