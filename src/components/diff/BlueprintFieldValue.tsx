import React from 'react'
import { displayValue } from '@/lib/unrealAssetReview'
import { objectLabel, valueLabel, words } from '@/lib/blueprintNames'

const isText = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')
/** One line per saved entry, or nothing when the value is too deep to read this way. */
function readableLines(value: object): string[] | undefined {
  const lines: string[] = []
  const add = (item: unknown, label: string, depth: number): boolean => {
    if (lines.length > 60 || depth > 5) return false
    if (item && typeof item === 'object' && !('EnumValue' in item)) {
      const entries = Object.entries(item)
      if (!entries.length) { lines.push(label ? label + ': empty' : 'Empty'); return true }
      return entries.every(([key, child]) => {
        const name = Array.isArray(item) ? `[${key}]` : words(key)
        return add(child, !label || label.endsWith(name) ? label || name : `${label} › ${name}`, depth + 1)
      })
    }
    lines.push(`${label}: ${valueLabel(item, 200)}`)
    return true
  }
  return add(value, '', 0) ? lines : undefined
}

/** A saved value as readable text. Lists mark the entries that `other` lacks. */
export function BlueprintFieldValue({ value, other, present, side }: { value: unknown; other?: unknown; present: boolean; side: 'before' | 'after' }) {
  if (!present) return <span className="bp-value-absent">Not saved</span>
  if (isText(value)) {
    if (!value.length) return <span className="bp-value-absent">None</span>
    const same = new Set(isText(other) ? other : [])
    return <ul className="bp-value-list">{value.map((item, index) => <li key={index} className={same.has(item) ? undefined : 'bp-value-' + side}>{same.has(item) ? '' : side === 'before' ? '− ' : '+ '}{item}</li>)}</ul>
  }
  // Asset name first; the folder only matters when two names are equal.
  if (typeof value === 'string' && /^\/[A-Za-z0-9_]+\/\S+$/.test(value)) return <span title={value}>{objectLabel(value)}<small className="bp-value-path">{value}</small></span>
  if (Array.isArray(value) || value && typeof value === 'object') {
    const lines = readableLines(value)
    // Deep native records stay exact rather than being cut.
    return lines ? <pre title={displayValue(value)}>{lines.join('\n')}</pre> : <pre>{displayValue(value)}</pre>
  }
  return <pre>{typeof value === 'string' ? value === '' ? '(empty)' : /^\(|^(NSLOCTEXT|LOCTEXT|INVTEXT)\(|^[+-]?\d+\.\d+$/.test(value) ? valueLabel(value, 400) : value : valueLabel(value)}</pre>
}
