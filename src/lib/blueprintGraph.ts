import type { BlueprintGraph, BlueprintNode } from '@/ipc'
import { blueprintNodeTitle } from './blueprintNames'

export type NodeChange = 'added' | 'removed' | 'modified' | 'moved' | 'commented'
export interface GraphChange { id: string; kind: NodeChange; title: string; left?: BlueprintNode; right?: BlueprintNode; commentChanged?: boolean; layoutChanged?: boolean }
export interface WireEnd { node: string; pin: string }
export interface WireChange { id: string; kind: 'added' | 'removed' | 'modified'; category: string; from: WireEnd; to: WireEnd }
export interface GraphPair { key: string; name: string; left?: BlueprintGraph; right?: BlueprintGraph; matchedByName: boolean }

/** "Idle → Run" for a transition node, from the states it is wired to. */
export function transitionTitle(node: BlueprintNode, graph?: BlueprintGraph): string | undefined {
  const state = (direction: string) => { const link = node.pins.find(pin => pin.direction === direction && pin.links.length)?.links[0]; const target = link && graph?.nodes.find(other => other.id === link.node); return target && blueprintNodeTitle(target) }
  const from = state('input'), to = state('output')
  return from && to ? `${from} → ${to}` : undefined
}

export function pairGraphs(left: BlueprintGraph[], right: BlueprintGraph[]): GraphPair[] {
  const unused = new Set(right)
  const pairs: GraphPair[] = left.map(l => {
    const byId = l.id && right.find(r => unused.has(r) && r.id === l.id)
    const candidates = right.filter(r => unused.has(r) && r.name === l.name)
    const r = byId || (candidates.length === 1 && left.filter(g => g.name === l.name).length === 1 ? candidates[0] : undefined)
    if (r) unused.delete(r)
    return { key: l.id || l.path, name: l.name === r?.name || !r ? l.name : `${l.name} → ${r.name}`, left: l, right: r, matchedByName: !!r && !byId }
  })
  for (const r of unused) pairs.push({ key: 'added:' + (r.id || r.path), name: r.name, left: undefined, right: r, matchedByName: false })
  // Every transition graph is saved as "Transition". Name it after the states it joins.
  const machines = pairs.flatMap(pair => pair.right ?? pair.left!).filter(graph => graph.kind === 'state-machine')
  if (machines.length) for (const pair of pairs) {
    const graph = pair.right ?? pair.left!
    if (graph.kind !== 'transition') continue
    for (const machine of machines) {
      const owner = machine.nodes.find(node => node.properties.BoundGraph === graph.path)
      if (owner?.classPath.endsWith('AnimStateTransitionNode')) pair.name = transitionTitle(owner, machine) ?? pair.name
    }
  }
  return pairs
}

// Plain comparison: locale collation dominated large graph comparisons.
const byText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const byKey = (a: [string, unknown], b: [string, unknown]) => byText(a[0], b[0])
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(byKey).map(([key, v]) => JSON.stringify(key) + ':' + canonical(v)).join(',') + '}'
  return JSON.stringify(value) ?? 'null'
}
const presentationProperties = new Set(['NodePosX', 'NodePosY', 'NodeWidth', 'NodeHeight', 'NodeGuid', 'NodeComment',
  'AdvancedPinDisplay', 'CachedRotation', 'bCommentBubblePinned', 'bCommentBubbleVisible', 'bCommentBubbleMakeVisible'])

// Parent/sub-pin/pass-through references retain package export indices in the
// reader response. Export ordering can change on save; compare proven targets
// by node GUID + pin GUID instead. Keep unresolved/ambiguous references intact.
export type PinReferences = (value: unknown) => unknown
export function pinReferences(graph?: BlueprintGraph) {
  const exports = new Map<number, BlueprintNode>(), duplicates = new Set<number>()
  const pinIds = new Map<BlueprintNode, Set<string>>()
  for (const node of graph?.nodes ?? []) {
    if (exports.has(node.exportIndex)) duplicates.add(node.exportIndex)
    exports.set(node.exportIndex, node)
    pinIds.set(node, new Set(node.pins.map(pin => pin.id)))
  }
  return (value: unknown): unknown => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    const reference = value as Record<string, unknown>
    if (typeof reference.export !== 'number' || typeof reference.pin !== 'string' || duplicates.has(reference.export)) return value
    const target = exports.get(reference.export)
    if (!target?.id || !target.complete || !pinIds.get(target)?.has(reference.pin)) return value
    const normalized: Record<string, unknown> = { ...reference, node: target.id }
    delete normalized.export
    delete normalized.nodeName
    return normalized
  }
}

// Unreal writes the same default in several ways: "0.000000" and "0.0", or "None" and nothing.
function defaultValue(value: unknown, category: string): unknown {
  if (typeof value !== 'string' || category === 'string' || category === 'text') return value
  if (value === 'None' || value === '()') return ''
  return value.replace(/(^|[=,(])([+-]?\d+\.\d*?)0*(?=$|[,)])/g, (_, start, number) => start + number.replace(/\.$/, ''))
}
// Only the shown/hidden choice is the user's; labels and tooltips are copied from the struct.
function shownPins(value: unknown): unknown {
  return Array.isArray(value) ? value.map(item => {
    const saved = item && typeof item === 'object' ? (item as Record<string, unknown>).ShowPinForProperties ?? item : item
    return saved && typeof saved === 'object' ? { PropertyName: (saved as Record<string, unknown>).PropertyName, bShowPin: (saved as Record<string, unknown>).bShowPin } : item
  }) : value
}

function semanticValues(node: BlueprintNode, reference: (value: unknown) => unknown) {
  const properties = Object.fromEntries(Object.entries(node.properties).filter(([key]) => {
    if (presentationProperties.has(key)) return false
    // Stale compiler text/severity has no effect while its banner is inactive.
    if (key === 'ErrorType' || key === 'ErrorMsg') return node.properties.bHasCompilerMessage === true
    if (key === 'bHasCompilerMessage') return node.properties[key] === true
    return true
  }).map(([key, value]) => [key, key === 'ShowPinForProperties' ? shownPins(value) : value]))
  const referenced = new Set(node.pins.flatMap(pin => [pin.parent, pin.passThrough, ...(Array.isArray(pin.subPins) ? pin.subPins : []), ...pin.links.filter(link => link.node === node.id).map(link => link.pin)])
    .map(value => typeof value === 'string' ? value : value && typeof value === 'object' ? (value as { pin?: string }).pin : undefined).filter(Boolean))
  const pins = node.pins.map(pin => {
    const { links, ...rest } = pin
    // Reconstructing a Blueprint can regenerate an unused hidden pin's GUID.
    // Its type/default/flags still matter; a connected or referenced ID does too.
    const unusedHidden = !!(pin.flags & 1) && !links.length && !(Array.isArray(pin.subPins) && pin.subPins.length) && !pin.parent && !pin.passThrough && !referenced.has(pin.id)
    return { ...rest, type: { ...pin.type, category: pin.type.category.toLowerCase(), subcategory: pin.type.subcategory?.toLowerCase() }, id: unusedHidden ? undefined : pin.id, tooltip: undefined, defaultValue: defaultValue(pin.defaultValue, pin.type.category.toLowerCase()), defaultObject: pin.defaultObject === 'None' ? undefined : pin.defaultObject, autogeneratedDefault: undefined, sourceIndex: undefined, // Unreal recomputes these.
      parent: reference(pin.parent), passThrough: reference(pin.passThrough),
      subPins: Array.isArray(pin.subPins) ? pin.subPins.map(reference) : pin.subPins,
      links: links.map(link => ({ node: link.node, pin: link.pin })).sort((a, b) => byText(a.node + ':' + a.pin, b.node + ':' + b.pin)) }
  })
  // Only hidden pins without an identity need their content to order them.
  const order = new Map(pins.map(pin => [pin, pin.id ?? '~' + canonical(pin)]))
  pins.sort((a, b) => byText(order.get(a)!, order.get(b)!))
  return { class: node.classPath, properties, pins }
}
/** Pass one `pinReferences(graph)` to every node of a graph; building it visits all nodes. */
export function blueprintNodeValues(node: BlueprintNode, references: PinReferences) { return semanticValues(node, references) }
export function graphChanges(pair: GraphPair): GraphChange[] {
  const result: GraphChange[] = [], right = new Map(pair.right?.nodes.map(n => [n.id, n]) ?? [])
  const leftReference = pinReferences(pair.left), rightReference = pinReferences(pair.right)
  for (const l of pair.left?.nodes ?? []) {
    if (!l.id) continue
    const r = l.id ? right.get(l.id) : undefined
    if (r) right.delete(l.id)
    if (!r) result.push({ id: l.id || l.name, kind: 'removed', title: l.title, left: l })
    else if (!l.complete || !r.complete) continue // Unknown pin data is not a diff.
    else {
      const commentChanged = l.comment !== r.comment
      const layoutChanged = l.x !== r.x || l.y !== r.y || l.width !== r.width || l.height !== r.height
      const kind = canonical(semanticValues(l, leftReference)) !== canonical(semanticValues(r, rightReference)) ? 'modified' : commentChanged ? 'commented' : layoutChanged ? 'moved' : undefined
      if (kind) result.push({ id: l.id, kind, title: r.title, left: l, right: r, commentChanged, layoutChanged })
    }
  }
  for (const r of right.values()) if (r.id) result.push({ id: r.id, kind: 'added', title: r.title, right: r })
  return result
}

// Undirected endpoint identity deduplicates reciprocal serialized pin links.
export function wireId(node: string, pin: string, otherNode: string, otherPin: string): string {
  return JSON.stringify([[node, pin], [otherNode, otherPin]].sort((a, b) => byText(a[0], b[0]) || byText(a[1], b[1])))
}
export function wireChanges(pair: GraphPair): WireChange[] {
  if (pair.left?.complete === false || pair.right?.complete === false) return []
  const connections = (graph?: BlueprintGraph) => {
    const result = new Map<string, Omit<WireChange, 'id' | 'kind'>>(), nodes = new Map(graph?.nodes.map(n => [n.id, n]) ?? [])
    for (const node of nodes.values()) for (const pin of node.pins) for (const link of pin.links) {
      const target = link.node ? nodes.get(link.node) : undefined
      if (!node.complete || !target?.complete || !target.pins.some(p => p.id === link.pin)) continue
      const id = wireId(node.id, pin.id, target.id, link.pin)
      if (pin.direction === 'output' || !result.has(id)) result.set(id, { category: pin.type.category, from: { node: node.id, pin: pin.id }, to: { node: target.id, pin: link.pin } })
    }
    return result
  }
  const left = connections(pair.left), right = connections(pair.right)
  return [...Array.from(left, ([id, wire]) => ({ id, ...wire, kind: 'removed' as const })).filter(c => !right.has(c.id)),
    ...Array.from(right, ([id, wire]) => ({ id, ...wire, kind: 'added' as const })).filter(c => !left.has(c.id)),
    ...Array.from(right, ([id, wire]) => ({ id, ...wire, kind: 'modified' as const })).filter(c => left.has(c.id) && left.get(c.id)!.category !== c.category)]
}
const quote = (value: string) => JSON.stringify(value)
const shortReferenceName = (path: string) => path.slice(Math.max(path.lastIndexOf('.'), path.lastIndexOf(':'), path.lastIndexOf('/')) + 1) || path

export function blueprintDisplayText(text?: string): string | undefined {
  if (!text?.startsWith('{"format":')) return text
  // The reader preserves named FText format arguments as JSON. Expand simple placeholders for display.
  try {
    const { format, arguments: args } = JSON.parse(text)
    if (typeof format !== 'string' || !args || typeof args !== 'object' || /[|`]/.test(format)) return undefined
    const display = format.replace(/\{(\w+)\}/g, (placeholder, name) => typeof args[name] === 'string' ? args[name] : placeholder)
    return /[{}]/.test(display) ? undefined : display
  } catch {
    return undefined
  }
}

function unreal(value: unknown): string {
  if (typeof value === 'string') return quote(value)
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (value && typeof value === 'object') return '(' + Object.entries(value).map(([key, v]) => `${key}=${unreal(v)}`).join(',') + ')'
  return String(value ?? '')
}
export function graphText(graph: BlueprintGraph): string {
  return graph.nodes.map(n => {
    const lines = [`Begin Object Class=${n.classPath} Name=${quote(n.name)}`, `NodePosX=${n.x}`, `NodePosY=${n.y}`, `NodeGuid=${n.id}`]
    const advanced = n.properties.AdvancedPinDisplay
    if (advanced === 'Hidden' || advanced === 'Shown' || n.pins.some(pin => pin.flags & 16)) {
      lines.push(`AdvancedPinDisplay=${advanced === 'Hidden' ? 'Hidden' : 'Shown'}`)
    }
    for (const [key, value] of Object.entries(n.properties)) {
      if (['NodePosX','NodePosY','NodeGuid','AdvancedPinDisplay'].includes(key)) continue
      // Unreal gates its compiler banner on this flag; Klee only checks severity.
      // Keep inactive saved metadata in the inspector, but out of the canvas.
      if ((key === 'ErrorType' || key === 'ErrorMsg') && n.properties.bHasCompilerMessage !== true) continue
      if (key === 'MacroGraphReference' && value && typeof value === 'object' && 'MacroGraph' in value && typeof value.MacroGraph === 'string') {
        // The reader joins Unreal outers with dots, while Klee expects a colon before the macro name.
        lines.push(`${key}=${unreal({ ...value, MacroGraph: shortReferenceName(value.MacroGraph) })}`)
        continue
      }
      lines.push(`${key}=${unreal(value)}`)
    }
    for (const p of n.pins) {
      const category = p.type.category === 'real' ? p.type.subcategory || 'double' : p.type.category
      const fields = [`PinId=${p.id}`, `PinName=${quote(p.name)}`, `Direction=${quote(p.direction === 'output' ? 'EGPD_Output' : 'EGPD_Input')}`,
        `PinType.PinCategory=${quote(category)}`, `PinType.PinSubCategory=${quote(p.type.subcategory ?? '')}`, `PinType.ContainerType=${p.type.container ?? 'None'}`]
      if (p.type.object && p.type.object !== 'None') {
        const kind = category === 'struct' ? 'ScriptStruct' : category === 'byte' ? 'Enum' : 'Class'
        fields.push(`PinType.PinSubCategoryObject=${kind}'${quote(p.type.object)}'`)
      }
      const mapValue = p.type.valueType
      if (mapValue && typeof mapValue === 'object' && 'category' in mapValue && typeof mapValue.category === 'string') {
        fields.push(`PinType.PinValueType=(TerminalCategory=${quote(mapValue.category)})`)
      }
      if (p.type.reference === true) fields.push('PinType.bIsReference=True')
      if (p.flags & 1) fields.push('bHidden=True')
      if (p.flags & 8) fields.push('bDefaultValueIsIgnored=True')
      if (p.flags & 16) fields.push('bAdvancedView=True')
      const defaultValue = p.defaultValue || blueprintDisplayText(p.defaultText)
      if (defaultValue) fields.push(`DefaultValue=${quote(defaultValue)}`)
      const friendlyName = blueprintDisplayText(p.friendlyName)
      if (friendlyName) fields.push(`PinFriendlyName=${quote(friendlyName)}`)
      if (p.defaultObject && p.defaultObject !== 'None') fields.push(`DefaultObject=${quote(shortReferenceName(p.defaultObject).replace(/_C$/, ''))}`)
      const links = p.links.filter(l => l.nodeName).map(l => `${l.nodeName} ${l.pin},`).join('')
      if (links) fields.push(`LinkedTo=(${links})`)
      lines.push(`CustomProperties Pin (${fields.join(',')},)`)
    }
    lines.push('End Object')
    return lines.join('\n')
  }).join('\n')
}
