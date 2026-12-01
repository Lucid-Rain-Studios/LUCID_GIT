import type { BlueprintComparison, BlueprintGraph, BlueprintNode } from '@/ipc'
import type { UnrealAssetObject } from '../../electron/blueprintTypes'
import { pairGraphs, graphChanges, blueprintNodeValues, type GraphPair, type GraphChange } from './blueprintGraph'
import { assetChanges, propertyChanges, type AssetObjectChange, type AssetPropertyChange } from './unrealAssetReview'

export interface BlueprintChangeItem {
  key: string; group: string; title: string; kind: string; category: 'logic' | 'presentation' | 'properties' | 'unknown'
  summary: string; graphKey?: string; nodeId?: string; details: AssetPropertyChange[]; paths: string[]
  left?: BlueprintNode | UnrealAssetObject; right?: BlueprintNode | UnrealAssetObject
}
export const readableBlueprintName = (name: string) => name.replace(/_\d+_[a-f0-9]{32}(?=\b|\.|\s|$)/gi, '').replace(/^K2Node_/, '').replace(/_/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').trim()
const shortClass = (path: string) => path.split('.').pop() ?? path
function nodeTitle(node: BlueprintNode) {
  const structure = typeof node.properties.StructType === 'string' ? node.properties.StructType.split('.').pop() : undefined
  const title = ({ Knot: 'Reroute', IfThenElse: 'Branch', ExecutionSequence: 'Sequence', EdGraphNode_Comment: 'Graph comment' } as Record<string, string>)[node.title] ?? readableBlueprintName(node.title)
  return title + (structure && /^(BreakStruct|MakeStruct)$/.test(node.title) ? ' · ' + readableBlueprintName(structure) : '')
}
function links(graph: BlueprintGraph | undefined, value: unknown) {
  if (!Array.isArray(value)) return value
  const nodes = new Map(graph?.nodes.map(node => [node.id, node]) ?? [])
  const titles = new Map<string, number>()
  for (const node of nodes.values()) titles.set(nodeTitle(node), (titles.get(nodeTitle(node)) ?? 0) + 1)
  return value.map(link => {
    const target = nodes.get(link.node), pin = target?.pins.find(pin => pin.id === link.pin)
    return target ? `${nodeTitle(target)}${(titles.get(nodeTitle(target)) ?? 0) > 1 ? ` at (${target.x}, ${target.y}) [${target.id.slice(0, 8)}]` : ''} · ${pin?.friendlyName || pin?.name || link.pin}` : `Unresolved node ${link.node ?? '?'} · ${link.pin}`
  })
}
export function blueprintChangeDetails(change: GraphChange, pair: GraphPair): AssetPropertyChange[] {
  const old = change.left, current = change.right
  const a = old ? blueprintNodeValues(old, pair.left) : undefined, b = current ? blueprintNodeValues(current, pair.right) : undefined
  const details = propertyChanges(a?.properties ?? {}, b?.properties ?? {}).map(field => ({ ...field, path: 'Property · ' + field.path }))
  const pins = (values: typeof a) => {
    const result = new Map<string, NonNullable<typeof a>['pins'][number]>()
    for (const pin of values?.pins ?? []) {
      const key = pin.id ?? JSON.stringify([pin.name, pin.direction])
      // Ambiguous hidden pin identities cannot support an invented match.
      if (result.has(key)) return null
      result.set(key, pin)
    }
    return result
  }
  const before = pins(a), after = pins(b)
  if (before && after) for (const id of new Set([...before.keys(), ...after.keys()])) {
    const oldPin = before.get(id), newPin = after.get(id), pin = newPin ?? oldPin!
    if (!oldPin || !newPin) {
      const summary = (value: typeof oldPin) => value ? `${value.direction} · ${value.type.category}${value.type.container !== 'None' ? ` (${value.type.container})` : ''}${value.defaultValue ? ` · default ${value.defaultValue}` : ''}${value.links.length ? ` · ${value.links.length} connections` : ''}` : 'Pin absent'
      details.push({ path: `Pin ${pin.name} · ${newPin ? 'Added' : 'Removed'}`, before: summary(oldPin), after: summary(newPin), beforePresent: true, afterPresent: true })
      continue
    }
    const fieldNames: Record<string, string> = { defaultValue: 'Default value', defaultText: 'Default text', defaultObject: 'Default object', links: 'Connections', type: 'Type', name: 'Name', direction: 'Direction', flags: 'Flags' }
    for (const field of propertyChanges(oldPin ?? {}, newPin ?? {})) {
      if (field.path === 'id') continue
      if (field.path === 'flags') {
        const names = ['Hidden', 'Not connectable', 'Default value read-only', 'Ignore default value', 'Advanced view', 'Orphaned pin', 'Snapped child', 'Snapped parent']
        const oldFlags = Number(field.before) >>> 0, newFlags = Number(field.after) >>> 0
        names.forEach((name, bit) => { if ((oldFlags ^ newFlags) & (1 << bit)) details.push({ path: `Pin ${pin.name} · ${name}`, before: !!(oldFlags & (1 << bit)), after: !!(newFlags & (1 << bit)), beforePresent: true, afterPresent: true }) })
        if ((oldFlags & ~255) !== (newFlags & ~255)) details.push({ ...field, path: `Pin ${pin.name} · Other flags (hex)`, before: '0x' + oldFlags.toString(16), after: '0x' + newFlags.toString(16) })
        continue
      }
      details.push({ ...field, path: `Pin ${pin.name} · ${fieldNames[field.path] ?? field.path}`,
        before: field.path === 'links' ? links(pair.left, field.before) : field.before,
        after: field.path === 'links' ? links(pair.right, field.after) : field.after })
    }
  } else details.push({ path: 'Pin comparison', beforePresent: true, afterPresent: true, before: 'Ambiguous hidden pin identities', after: 'Compare saved pin records in raw details.' })
  if (old?.comment !== current?.comment) details.push({ path: 'Comment', before: old?.comment, after: current?.comment, beforePresent: !!old, afterPresent: !!current })
  if (change.layoutChanged || change.kind === 'moved') details.push({ path: 'Node position / size', before: old && { x: old.x, y: old.y, width: old.width, height: old.height }, after: current && { x: current.x, y: current.y, width: current.width, height: current.height }, beforePresent: !!old, afterPresent: !!current })
  if (a?.class !== b?.class) details.unshift({ path: 'Node class', before: a?.class, after: b?.class, beforePresent: !!a, afterPresent: !!b })
  return details
}

export function blueprintChanges(comparison: BlueprintComparison, raw = assetChanges(comparison)) {
  const pairs = pairGraphs(comparison.left.document?.graphs ?? [], comparison.right.document?.graphs ?? [])
  const comparable = [comparison.left, comparison.right].every(side => side.status === 'absent' || side.status === 'ready' && side.document?.status !== 'unsupported')
  const items: BlueprintChangeItem[] = [], covered = new Set<string>(), graphPaths = new Set<string>()
  let decodedNodes = 0, incompleteNodes = 0
  for (const pair of pairs) {
    for (const graph of [pair.left, pair.right]) if (graph) {
      covered.add(graph.path); graphPaths.add(graph.path)
      for (const node of graph.nodes) { covered.add(graph.path + '.' + node.name); if (node.complete && node.id) decodedNodes++; else incompleteNodes++ }
    }
    if (comparable) {
      if (pair.left?.name !== pair.right?.name || pair.left?.schema !== pair.right?.schema) items.push({ key: pair.key + ':graph', group: pair.name, title: pair.left && pair.right ? 'Graph renamed or schema changed' : pair.right ? 'Graph added' : 'Graph removed', kind: !pair.left ? 'added' : !pair.right ? 'removed' : 'modified', category: 'logic', summary: pair.name, graphKey: pair.key, details: propertyChanges(pair.left ? { name: pair.left.name, schema: pair.left.schema } : {}, pair.right ? { name: pair.right.name, schema: pair.right.schema } : {}), paths: [pair.left?.path, pair.right?.path].filter(Boolean) as string[] })
      for (const change of graphChanges(pair)) {
        if (change.left?.complete === false || change.right?.complete === false) continue
        const details = blueprintChangeDetails(change, pair), node = change.right ?? change.left!
        items.push({ key: pair.key + ':' + change.id, group: pair.name, title: nodeTitle(node), kind: change.kind,
          category: /EdGraphNode_Comment$/.test(node.classPath) || change.kind === 'moved' || change.kind === 'commented' ? 'presentation' : 'logic', summary: change.kind === 'moved' ? 'Node moved or resized' : change.kind === 'commented' ? 'Comment edited' : change.kind === 'added' ? 'Node added' : change.kind === 'removed' ? 'Node removed' : details.some(field => field.path.endsWith('Connections')) ? 'Connections changed' : details.some(field => /· (Added|Removed)$/.test(field.path)) ? 'Pins added or removed' : details.some(field => field.path.includes('Default')) ? 'Pin default changed' : 'Saved node values changed',
          graphKey: pair.key, nodeId: node.id, details, paths: [pair.left && change.left ? pair.left.path + '.' + change.left.name : '', pair.right && change.right ? pair.right.path + '.' + change.right.name : ''].filter(Boolean), left: change.left, right: change.right })
      }
    }
    const unknown = new Map<string, { node: BlueprintNode; path: string }>()
    for (const graph of [pair.left, pair.right]) if (graph) for (const node of graph.nodes) if (!comparable || !node.complete || !node.id) unknown.set(node.id || graph.path + '.' + node.name, { node, path: graph.path + '.' + node.name })
    for (const [id, { node, path }] of unknown) items.push({ key: pair.key + ':unknown:' + id, group: pair.name, title: nodeTitle(node), kind: 'unknown', category: 'unknown', summary: 'Node comparison is incomplete', graphKey: pair.key, nodeId: node.id || undefined, details: [], paths: [path], right: node })
    if (pair.left?.complete === false || pair.right?.complete === false) items.push({ key: pair.key + ':coverage', group: pair.name, title: 'Graph coverage incomplete', kind: 'unknown', category: 'unknown', summary: [...new Set([...(pair.left?.diagnostics ?? []), ...(pair.right?.diagnostics ?? [])])].join(' ') || 'Graph contains unsupported saved data.', graphKey: pair.key, details: [], paths: [] })
  }
  const generated: AssetObjectChange[] = []
  for (const change of raw) {
    const object = change.right ?? change.left!
    if (covered.has(object.path) || change.left && covered.has(change.left.path) || change.right && covered.has(change.right.path)) continue
    if (/BlueprintGeneratedClass|WidgetBlueprintGeneratedClass|ComponentDelegateBinding|Input.*DelegateBinding|(^|\.)Function$/.test(object.classPath)) { generated.push(change); continue }
    const graph = /EdGraph|K2Node_|AnimGraphNode_/.test(object.classPath)
    const editorView = change.properties.length > 0 && change.properties.every(field => field.path.startsWith('LastEditedDocuments.'))
    const group = editorView ? 'Editor layout' : graph ? 'Unsupported graph data' : object.classPath.startsWith('/Script/UMG.') || object.path.includes('.WidgetTree.') ? 'Widget designer' : object.name.startsWith('Default__') ? 'Defaults' : 'Components and asset properties'
    const opaque = change.opaqueChanged || change.kind === 'unknown'
    items.push({ key: 'object:' + change.key, group, title: readableBlueprintName(object.name), kind: graph || opaque && !change.properties.length ? 'unknown' : change.kind, category: graph || opaque && !change.properties.length ? 'unknown' : editorView ? 'presentation' : 'properties', summary: graph ? 'This graph record has no semantic decoder.' : editorView ? 'Saved editor camera or document layout changed' : change.kind === 'added' ? `${shortClass(object.classPath)} added` : change.kind === 'removed' ? `${shortClass(object.classPath)} removed` : `${change.properties.length} saved field changes${opaque ? ' · native data also changed' : ''}`, details: change.properties, paths: [change.left?.path, change.right?.path].filter(Boolean) as string[], left: change.left, right: change.right })
  }
  // A graph omitted by the native decoder is still a coverage issue even when
  // its raw bytes happen to be identical across revisions.
  const missing = new Map<string, UnrealAssetObject>()
  for (const side of [comparison.left, comparison.right]) for (const object of side.document?.assetReview?.objects ?? []) if (/\.EdGraph$/.test(object.classPath) && !graphPaths.has(object.path)) missing.set(object.path, object)
  for (const [path, object] of missing) if (!items.some(item => item.paths.includes(path))) items.push({ key: 'unsupported:' + path, group: 'Unsupported graph data', title: object.name, kind: 'unknown', category: 'unknown', summary: `Unsupported graph schema: ${String(object.properties.Schema ?? 'not serialized')}`, details: [], paths: [path], right: object })
  return { items, pairs, raw, generated, comparable, decodedNodes, incompleteNodes,
    diagnostics: [...new Set([...(comparison.left.document?.diagnostics ?? []), ...(comparison.right.document?.diagnostics ?? [])])] }
}
