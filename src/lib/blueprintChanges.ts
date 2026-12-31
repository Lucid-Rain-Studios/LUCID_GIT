import type { BlueprintComparison, BlueprintGraph, BlueprintNode } from '@/ipc'
import type { UnrealAssetObject } from '../../electron/blueprintTypes'
import { pairGraphs, graphChanges, wireChanges, wireId, blueprintNodeValues, blueprintDisplayText, pinReferences, transitionTitle, type PinReferences, type GraphPair, type GraphChange } from './blueprintGraph'
import { blueprintNodeTitle, editLabel, fieldLabel, isExecPin, objectLabel, pinName, valueLabel, words } from './blueprintNames'
import { assetChanges, propertyChanges, reviewObjects, type AssetObjectChange, type AssetPropertyChange } from './unrealAssetReview'

export interface BlueprintChangeItem {
  key: string; group: string; title: string; kind: string; category: 'logic' | 'presentation' | 'properties' | 'unknown'
  /** Preview visibility: layout and comment edits are optional there. */
  layer?: 'logic' | 'layout' | 'comment'
  /** Tells apart nodes that share a title. */
  context?: string
  /** The node is only partly decoded, so its details may be incomplete. */
  incomplete?: boolean
  /** Every node this change should frame; a wire has two. */
  nodeIds?: string[]
  summary: string; graphKey?: string; nodeId?: string; details: AssetPropertyChange[]; paths: string[]
  left?: BlueprintNode | UnrealAssetObject; right?: BlueprintNode | UnrealAssetObject
}
export { blueprintNodeTitle }
export { titleOf as nodeTitle }
export const readableBlueprintName = fieldLabel
const shortClass = (path: string) => path.split('.').pop() ?? path

// Decoded graphs are immutable. Index each once so large graphs stay linear.
interface GraphIndex { nodes: Map<string, BlueprintNode>; names: Map<BlueprintNode, string>; titles: Map<string, number>; comments: BlueprintNode[] }
const graphIndexes = new WeakMap<BlueprintGraph, GraphIndex>()
const emptyIndex: GraphIndex = { nodes: new Map(), names: new Map(), titles: new Map(), comments: [] }
function graphIndex(graph?: BlueprintGraph): GraphIndex {
  if (!graph) return emptyIndex
  let index = graphIndexes.get(graph)
  if (!index) {
    const titles = new Map<string, number>()
    const names = new Map(graph.nodes.map(node => [node, node.classPath.endsWith('AnimStateTransitionNode') && transitionTitle(node, graph) || blueprintNodeTitle(node)]))
    for (const title of names.values()) titles.set(title, (titles.get(title) ?? 0) + 1)
    index = { names, nodes: new Map(graph.nodes.filter(node => node.id).map(node => [node.id, node])), titles, comments: graph.nodes.filter(node => /EdGraphNode_Comment$/.test(node.classPath) && node.width > 0) }
    graphIndexes.set(graph, index)
  }
  return index
}
const titleOf = (node: BlueprintNode, graph?: BlueprintGraph) => graphIndex(graph).names.get(node) ?? blueprintNodeTitle(node)

const isReroute = (node?: BlueprintNode) => !!node && /\.K2Node_Knot$/.test(node.classPath)
const contracted = new WeakMap<BlueprintGraph, BlueprintGraph>()
/** Reroute nodes only bend a wire. Join the real ends, so tidying wires is not a logic change. */
function withoutReroutes(graph?: BlueprintGraph): BlueprintGraph | undefined {
  if (!graph?.nodes.some(isReroute)) return graph
  let result = contracted.get(graph)
  if (!result) {
    const nodes = new Map(graph.nodes.map(node => [node.id, node]))
    const resolve = (link: BlueprintNode['pins'][number]['links'][number], direction: string, seen: Set<string>): typeof link[] => {
      const target = link.node ? nodes.get(link.node) : undefined
      if (!target || !isReroute(target)) return [link]
      if (seen.has(target.id)) return []
      seen.add(target.id)
      return target.pins.filter(pin => pin.direction === direction).flatMap(pin => pin.links.flatMap(next => resolve(next, direction, seen)))
    }
    const joined = (node: BlueprintNode) => node.pins.some(pin => pin.links.some(link => link.node && isReroute(nodes.get(link.node))))
    result = { ...graph, nodes: graph.nodes.filter(node => !isReroute(node)).map(node => !joined(node) ? node : { ...node, pins: node.pins.map(pin => {
      const seen = new Set<string>(), ends = pin.links.flatMap(link => resolve(link, pin.direction, seen))
      return { ...pin, links: [...new Map(ends.map(link => [link.node + ':' + link.pin, link])).values()] }
    }) }) }
    contracted.set(graph, result)
  }
  return result
}
/** Tell repeated titles apart by the smallest comment box around them, or by position. */
function nodeContext(node: BlueprintNode, graph?: BlueprintGraph): string | undefined {
  const { titles, comments } = graphIndex(graph)
  if ((titles.get(titleOf(node, graph)) ?? 0) < 2) return undefined
  const box = comments.filter(comment => comment !== node && node.x >= comment.x && node.x <= comment.x + comment.width && node.y >= comment.y && node.y <= comment.y + comment.height).sort((a, b) => a.width * a.height - b.width * b.height)[0]
  const name = box?.comment.replace(/\s+/g, ' ').trim()
  return name ? 'in ' + (name.length > 40 ? name.slice(0, 39) + '…' : name) : `at (${node.x}, ${node.y})`
}
function pinLabel(node: BlueprintNode | undefined, id: string) {
  const pin = node?.pins.find(pin => pin.id === id)
  return pin ? pinName(pin, blueprintDisplayText(pin.friendlyName)) : 'unknown pin'
}
const end = (title: string, pin: string) => pin ? `${title} · ${pin}` : title
function links(graph: BlueprintGraph | undefined, value: unknown) {
  if (!Array.isArray(value)) return value
  const { nodes, titles } = graphIndex(graph)
  return value.map(link => {
    const target = nodes.get(link.node)
    if (!target) return 'Unresolved node'
    const title = titleOf(target, graph)
    return end(`${title}${(titles.get(title) ?? 0) > 1 ? ` at (${target.x}, ${target.y})` : ''}`, pinLabel(target, link.pin))
  })
}
/** What a new or removed node is for: its own inputs, else what it is wired to. */
function nodeSummary(node: BlueprintNode, graph?: BlueprintGraph): string {
  if (/EdGraphNode_Comment$/.test(node.classPath)) return 'Comment box'
  const inputs = node.pins.filter(pin => pin.direction === 'input' && !(pin.flags & 1) && !pin.links.length && pin.type.category !== 'exec').flatMap(pin => {
    const value = pin.defaultObject && pin.defaultObject !== 'None' ? pin.defaultObject : blueprintDisplayText(pin.defaultText) || (pin.defaultValue !== pin.autogeneratedDefault ? pin.defaultValue : '')
    return value ? [`${pinName(pin, blueprintDisplayText(pin.friendlyName))}: ${valueLabel(value, 30)}`] : []
  })
  if (inputs.length) return inputs.slice(0, 2).join(', ') + (inputs.length > 2 ? ` and ${inputs.length - 2} more` : '')
  const { nodes } = graphIndex(graph)
  const wired = (direction: string) => { const pins = node.pins.filter(pin => pin.direction === direction && pin.links.length), link = (pins.find(isExecPin) ?? pins[0])?.links[0], target = link?.node ? nodes.get(link.node) : undefined; return target && titleOf(target, graph) }
  const from = wired('input'), to = wired('output')
  return from && to ? `Between ${from} and ${to}` : from ? `After ${from}` : to ? `Feeds ${to}` : 'Not connected'
}
const isConnection = (field: AssetPropertyChange) => field.path.endsWith('· Connections')
const isPresentation = (field: AssetPropertyChange) => field.path === 'Node position / size' || field.path === 'Comment'
/** One line with the actual edit, e.g. "Duration: 0.2 → 0.5". */
export function changeSummary(details: AssetPropertyChange[]): string | undefined {
  const edits = details.filter(field => field.path !== 'Node position / size')
  const field = edits.find(item => !isConnection(item) && item.path !== 'Comment') ?? edits[0]
  if (!field) return undefined
  const more = edits.length > 1 ? ` · +${edits.length - 1} more` : ''
  const label = isConnection(field) ? fieldLabel(field.path.replace(/ · Connections$/, '')) : fieldLabel(field.path)
  if (isConnection(field)) {
    const before = Array.isArray(field.before) ? field.before : [], after = Array.isArray(field.after) ? field.after : []
    const parts = [...before.filter(item => !after.includes(item)).map(item => 'disconnected ' + item), ...after.filter(item => !before.includes(item)).map(item => 'connected ' + item)]
    return `${label}: ${parts[0] ?? 'connections changed'}${more}`
  }
  if (/ · (Added|Removed)$/.test(field.path)) return `Pin ${label.replace(/ · (Added|Removed)$/, (_, change) => ' ' + change.toLowerCase())}${more}`
  return `${label}: ${editLabel(field.before, field.after, field.beforePresent, field.afterPresent)}${more}`
}
export function blueprintChangeDetails(change: GraphChange, pair: GraphPair, references: { left: PinReferences; right: PinReferences }): AssetPropertyChange[] {
  const old = change.left, current = change.right
  const a = old ? blueprintNodeValues(old, references.left) : undefined, b = current ? blueprintNodeValues(current, references.right) : undefined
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
      const summary = (value: typeof oldPin, graph?: BlueprintGraph) => value ? `${value.direction === 'input' ? 'Input' : 'Output'} · ${words(value.type.category)}${value.type.container !== 'None' ? ` (${value.type.container})` : ''}${value.defaultValue ? ` · default ${valueLabel(value.defaultValue)}` : ''}${value.links.length ? ` · connected to ${(links(graph, value.links) as string[]).join(', ')}` : ''}` : 'Pin absent'
      details.push({ path: `Pin ${pin.name} · ${newPin ? 'Added' : 'Removed'}`, before: summary(oldPin, pair.left), after: summary(newPin, pair.right), beforePresent: true, afterPresent: true })
      continue
    }
    const fieldNames: Record<string, string> = { defaultValue: 'Default value', defaultText: 'Default text', defaultObject: 'Default object', links: 'Connections', type: 'Type', name: 'Name', direction: 'Direction', flags: 'Flags' }
    for (const field of propertyChanges(oldPin ?? {}, newPin ?? {}, new Set(['links']))) {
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

function rerouteItem(pair: GraphPair): BlueprintChangeItem | undefined {
  const [left, right] = [pair.left, pair.right].map(graph => new Map(graph?.nodes.filter(node => isReroute(node) && node.id).map(node => [node.id, node])))
  const added = [...right.values()].filter(node => !left.has(node.id)), removed = [...left.values()].filter(node => !right.has(node.id))
  const moved = [...right.values()].filter(node => { const old = left.get(node.id); return old && (old.x !== node.x || old.y !== node.y) })
  const nodes = [...added, ...moved, ...removed]
  if (!nodes.length) return undefined
  const parts = ([['added', added], ['removed', removed], ['moved', moved]] as const).filter(([, list]) => list.length)
  return { key: pair.key + ':reroutes', group: pair.name, title: 'Reroute points', kind: 'moved', category: 'presentation', layer: 'layout', summary: parts.map(([kind, list]) => `${list.length} ${kind}`).join(', '), graphKey: pair.key, nodeId: nodes[0].id, nodeIds: nodes.map(node => node.id), details: [], paths: [], left: left.get(nodes[0].id), right: right.get(nodes[0].id) }
}
/** People edit actors, not their components: list a level by actor. */
function groupActors(items: BlueprintChangeItem[], comparison: BlueprintComparison) {
  const actors = new Map<string, BlueprintChangeItem[]>(), owner = (item: BlueprintChangeItem) => item.key.startsWith('object:') && item.group === 'Level' && item.category !== 'unknown' ? /^.*\.PersistentLevel\.[^.]+/.exec(((item.right ?? item.left) as UnrealAssetObject).path)?.[0] : undefined
  for (const item of items) { const actor = owner(item); if (actor) actors.set(actor, [...(actors.get(actor) ?? []), item]) }
  // An unchanged actor still names the group its components are listed under.
  const saved = new Map<string, UnrealAssetObject>()
  if (actors.size) for (const side of ['left', 'right'] as const) for (const object of reviewObjects(comparison, side)) if (actors.has(object.path)) saved.set(object.path, object)
  const replaced = new Map<BlueprintChangeItem, BlueprintChangeItem | undefined>()
  for (const [path, list] of actors) {
    const own = list.find(item => item.paths.includes(path)), parts = list.filter(item => item !== own)
    if (!parts.length) continue
    // A placed or deleted actor brings its components along.
    const whole = own && own.kind !== 'modified'
    const names = [...new Set(parts.map(item => item.title))], first = own ?? parts[0]
    const verb = parts.every(item => item.kind === parts[0].kind) ? parts[0].kind : 'changed'
    const components = `${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''} ${verb === 'modified' ? 'changed' : verb}`
    for (const item of list) replaced.set(item, undefined)
    replaced.set(list[0], { ...first, key: 'actor:' + path, title: own?.title ?? (saved.has(path) ? objectTitle(saved.get(path)!) : objectLabel(path)!), context: undefined, kind: own?.kind ?? 'modified',
      summary: whole ? own.summary : parts.length === 1 && !own ? `${parts[0].title} › ${parts[0].summary}` : [own?.summary, components].filter(Boolean).join(' · '),
      details: whole ? own.details : [...(own?.details ?? []), ...parts.flatMap(item => item.kind === 'modified' ? item.details.map(field => ({ ...field, path: `${item.title}.${field.path}` })) : [{ path: item.title, before: item.kind === 'removed' ? 'Present' : undefined, after: item.kind === 'added' ? 'Present' : undefined, beforePresent: item.kind === 'removed', afterPresent: item.kind === 'added' }])],
      paths: list.flatMap(item => item.paths) })
  }
  if (replaced.size) items.splice(0, items.length, ...items.flatMap(item => { const next = replaced.has(item) ? replaced.get(item) : item; return next ? [next] : [] }))
}
/** Say once that many objects are unreadable; a map can hold hundreds. The objects stay listed in the details. */
function groupUnreadable(items: BlueprintChangeItem[]) {
  const groups = new Map<string, BlueprintChangeItem[]>()
  for (const item of items) if (item.key.startsWith('object:') && item.category === 'unknown' && !item.details.length) groups.set(item.group, [...(groups.get(item.group) ?? []), item])
  for (const [group, list] of groups) {
    if (list.length < 4) continue
    const members = new Set(list), names = list.map(item => item.context ? `${item.title} ${item.context}` : item.title)
    const at = items.indexOf(list[0]), kept = items.filter(item => !members.has(item))
    kept.splice(items.slice(0, at).filter(item => !members.has(item)).length, 0, { ...list[0], key: 'unreadable:' + group, title: `${list.length} objects with unreadable data`, context: undefined, paths: list.flatMap(item => item.paths), left: undefined, right: undefined,
      summary: [...new Set(list.map(item => item.title))].slice(0, 3).join(', ') + (new Set(list.map(item => item.title)).size > 3 ? '…' : ''),
      details: [{ path: 'Objects', before: undefined, after: names, beforePresent: false, afterPresent: true }] })
    items.splice(0, items.length, ...kept)
  }
}
/** A new or removed graph is one change; its nodes are its contents, not separate edits. */
function wholeGraphItem(pair: GraphPair): BlueprintChangeItem {
  const graph = (pair.right ?? pair.left)!, kind = pair.right ? 'added' : 'removed'
  const nodes = graph.nodes.filter(node => !isReroute(node) && !/EdGraphNode_Comment$/.test(node.classPath))
  const calls = [...new Set(nodes.filter(node => node.pins.some(isExecPin) && !/K2Node_(FunctionEntry|FunctionResult|Tunnel)$/.test(node.classPath)).map(node => titleOf(node, graph)))]
  const value = [`${nodes.length} node${nodes.length === 1 ? '' : 's'}`, ...calls.slice(0, 40), ...(calls.length > 40 ? [`and ${calls.length - 40} more`] : [])]
  return { key: pair.key + ':graph', group: pair.name, title: pair.name, kind, category: 'logic', layer: 'logic', graphKey: pair.key, paths: [graph.path],
    summary: `${pair.right ? 'New' : 'Removed'} graph with ${value[0]}${calls.length ? ': ' + calls.slice(0, 3).join(', ') + (calls.length > 3 ? '…' : '') : ''}`,
    details: [{ path: 'Contents', before: pair.left && value, after: pair.right && value, beforePresent: !!pair.left, afterPresent: !!pair.right }] }
}

/** Changes for one matched graph. Preview and Changes share this list, so their counts agree. */
export function pairChangeItems(saved: GraphPair): BlueprintChangeItem[] {
  if (!saved.left || !saved.right) return [wholeGraphItem(saved)]
  const pair = { ...saved, left: withoutReroutes(saved.left), right: withoutReroutes(saved.right) }
  const items: BlueprintChangeItem[] = [], paths = (left?: BlueprintNode, right?: BlueprintNode) => [pair.left && left ? pair.left.path + '.' + left.name : '', pair.right && right ? pair.right.path + '.' + right.name : ''].filter(Boolean)
  if (pair.left?.name !== pair.right?.name || pair.left?.schema !== pair.right?.schema) items.push({ key: pair.key + ':graph', group: pair.name, title: pair.left?.name !== pair.right?.name ? 'Graph renamed' : 'Graph type changed', kind: 'modified', category: 'logic', layer: 'logic', summary: pair.name, graphKey: pair.key, details: propertyChanges(pair.left ? { name: pair.left.name, schema: pair.left.schema } : {}, pair.right ? { name: pair.right.name, schema: pair.right.schema } : {}), paths: [pair.left?.path, pair.right?.path].filter(Boolean) as string[] })
  const references = { left: pinReferences(pair.left), right: pinReferences(pair.right) }
  const edits = graphChanges(pair).map(change => {
    const details = blueprintChangeDetails(change, pair, references)
    const wireIds = (node?: BlueprintNode) => new Set(node?.pins.flatMap(pin => pin.links.filter(link => link.node).map(link => wireId(node.id, pin.id, link.node!, link.pin))) ?? [])
    const before = wireIds(change.left), after = wireIds(change.right)
    const rewired = [...before].filter(id => !after.has(id)).concat([...after].filter(id => !before.has(id)))
    const onlyRewired = change.kind === 'modified' && rewired.length > 0 && details.some(isConnection) && details.every(field => isConnection(field) || isPresentation(field))
    return { change, details, rewired, onlyRewired }
  })
  // Moving one wire edits both of its nodes. Report the wire once, unless a node
  // that is listed for another reason already names it. Graphs without a
  // rewired-only node skip the wire scan.
  const wires = edits.some(edit => edit.onlyRewired) ? new Map(wireChanges(pair).map(wire => [wire.id, wire])) : new Map<string, ReturnType<typeof wireChanges>[number]>()
  const replaced = new Set(edits.filter(edit => edit.onlyRewired && edit.rewired.every(id => wires.has(id))))
  const described = new Set(edits.filter(edit => !replaced.has(edit)).flatMap(edit => edit.rewired))
  const reported = new Set([...replaced].flatMap(edit => edit.rewired).filter(id => !described.has(id)))
  for (const id of reported) {
    const wire = wires.get(id)!, graph = wire.kind === 'removed' ? pair.left : pair.right, { nodes } = graphIndex(graph)
    const from = nodes.get(wire.from.node)!, to = nodes.get(wire.to.node)!
    const ends = [pinLabel(from, wire.from.pin), pinLabel(to, wire.to.pin)]
    const connection = ends[0] === ends[1] ? ends[0] || 'Execution' : ends.map((name, side) => name || (side ? titleOf(to, graph) : 'Execution')).join(' → ')
    items.push({ key: pair.key + ':wire:' + id, group: pair.name, title: `${titleOf(from, graph)} → ${titleOf(to, graph)}`, context: nodeContext(from, graph) ?? nodeContext(to, graph), kind: wire.kind === 'removed' ? 'disconnected' : 'connected', category: 'logic', layer: 'logic', summary: connection, graphKey: pair.key, nodeId: from.id, nodeIds: [from.id, to.id],
      details: [{ path: 'Connection', before: wire.kind === 'removed' ? connection : 'Not connected', after: wire.kind === 'removed' ? 'Not connected' : connection, beforePresent: true, afterPresent: true }],
      paths: paths(from, to), left: graphIndex(pair.left).nodes.get(from.id), right: graphIndex(pair.right).nodes.get(from.id) })
  }
  for (const edit of edits) {
    const { change } = edit, node = change.right ?? change.left!
    const details = replaced.has(edit) ? edit.details.filter(field => !isConnection(field)) : edit.details
    if (!details.length && replaced.has(edit)) continue
    const kind = !replaced.has(edit) ? change.kind : change.commentChanged ? 'commented' : 'moved'
    const presentation = /EdGraphNode_Comment$/.test(node.classPath) || kind === 'moved' || kind === 'commented'
    items.push({ key: pair.key + ':' + change.id, group: pair.name, title: titleOf(node, change.right ? pair.right : pair.left), context: nodeContext(node, change.right ? pair.right : pair.left), kind, category: presentation ? 'presentation' : 'logic', layer: !presentation ? 'logic' : kind === 'moved' ? 'layout' : 'comment',
      summary: kind === 'moved' ? 'Node moved or resized' : kind === 'commented' ? 'Comment edited' : kind === 'added' || kind === 'removed' ? nodeSummary(node, change.right ? pair.right : pair.left) : changeSummary(details) ?? 'Saved node values changed',
      incomplete: change.left?.complete === false || change.right?.complete === false || undefined,
      graphKey: pair.key, nodeId: node.id, nodeIds: [node.id], details, paths: paths(change.left, change.right), left: change.left, right: change.right })
  }
  const reroutes = rerouteItem(saved)
  if (reroutes) items.push(reroutes)
  // Read logic first, then comments and layout.
  const order = { logic: 0, comment: 1, layout: 2 }
  return items.sort((a, b) => order[a.layer!] - order[b.layer!])
}

const derivedObject = /BlueprintGeneratedClass$|DelegateBinding$|^Function$|^AnimGraphNodeBinding|^AnimBlueprintExtension|^MetaData$|^AssetImportData$|^NavCollision$/
const derivedField = /^(Cached[A-Z]|AllWidgets|InstanceReorderTable|BuiltInstanceBounds|LightingGuid|StateId|WidgetVariableNameToGuidMap|bIsEditorPreviewActor|UCSModifiedProperties|UCSSerializationIndex|EditorData\.(View|Work)(Start|End))/
function objectGroup(object: UnrealAssetObject): string {
  if (object.classPath.startsWith('/Script/UMG.') || object.path.includes('.WidgetTree.')) return 'Widget designer'
  if (object.name.startsWith('Default__')) return 'Defaults'
  if (/_GEN_VARIABLE$/.test(object.name) || /^\/Script\/Engine\.(SCS_Node|SimpleConstructionScript|InheritableComponentHandler)$/.test(object.classPath)) return 'Components'
  if (/\.MaterialExpression\w*$/.test(object.classPath)) return 'Material nodes'
  if (object.path.includes('.PersistentLevel.')) return 'Level'
  return 'Asset properties'
}
/** Name an object after what the user sees in the editor, not its export. */
export function objectTitle(object: UnrealAssetObject): string {
  const type = shortClass(object.classPath), properties = object.properties
  if (object.name.startsWith('Default__')) return 'Class Defaults'
  if (type === 'SCS_Node' || type === 'SimpleConstructionScript') return 'Component hierarchy'
  if (type === 'InheritableComponentHandler') return 'Inherited component overrides'
  if (typeof properties.ActorLabel === 'string' && properties.ActorLabel) return properties.ActorLabel
  if (/Slot$/.test(type) && typeof properties.Content === 'string') return `${objectLabel(properties.Content) ?? 'Widget'} layout`
  if (/^MaterialExpression/.test(type)) {
    const name = properties.ParameterName ?? properties.FunctionName, asset = objectLabel(properties.Texture ?? properties.MaterialFunction)
    return words(type.slice(18)) + (typeof name === 'string' && name !== 'None' ? ` ${name}` : asset ? ` ${asset}` : '')
  }
  const name = (objectLabel(object.name) ?? object.name).replace(/_C_(\d+)$/, ' $1')
  // Unnamed exports are the class plus a counter.
  const base = name.replace(/_?\d+$/, '')
  return base === type || base === type.replace(/_C$/, '') ? words(base) : name
}
/** Which actor owns a component, when the component name alone is generic. */
function objectContext(object: UnrealAssetObject): string | undefined {
  const owner = /\.PersistentLevel\.([^.]+)\./.exec(object.path)?.[1]
  return owner && owner !== object.name ? 'on ' + objectLabel(owner) : undefined
}

export type BlueprintReview = ReturnType<typeof blueprintChanges>
export function blueprintChanges(comparison: BlueprintComparison, raw = assetChanges(comparison)) {
  const pairs = pairGraphs(comparison.left.document?.graphs ?? [], comparison.right.document?.graphs ?? [])
  const comparable = [comparison.left, comparison.right].every(side => side.status === 'absent' || side.status === 'ready' && side.document?.status !== 'unsupported')
  const hasGraphs = pairs.length > 0
  const items: BlueprintChangeItem[] = [], covered = new Set<string>(), graphPaths = new Set<string>()
  const pairItems = new Map<string, BlueprintChangeItem[]>()
  let decodedNodes = 0, incompleteNodes = 0
  for (const pair of pairs) {
    for (const graph of [pair.left, pair.right]) if (graph) {
      covered.add(graph.path); graphPaths.add(graph.path)
      for (const node of graph.nodes) { covered.add(graph.path + '.' + node.name); if (node.complete && node.id) decodedNodes++; else incompleteNodes++ }
    }
    if (comparable) {
      const changed = pairChangeItems(pair)
      pairItems.set(pair.key, changed)
      items.push(...changed.filter(item => !item.incomplete)) // Incomplete nodes are reported as unknown below.
    }
    const unknown = new Map<string, { node: BlueprintNode; path: string }>()
    for (const graph of [pair.left, pair.right]) if (graph) for (const node of graph.nodes) if (!comparable || !node.complete || !node.id) unknown.set(node.id || graph.path + '.' + node.name, { node, path: graph.path + '.' + node.name })
    for (const [id, { node, path }] of unknown) items.push({ key: pair.key + ':unknown:' + id, group: pair.name, title: blueprintNodeTitle(node), kind: 'unknown', category: 'unknown', summary: 'Partly readable; compare it in Unreal', graphKey: pair.key, nodeId: node.id || undefined, details: [], paths: [path], right: node })
    if (pair.left?.complete === false || pair.right?.complete === false) items.push({ key: pair.key + ':coverage', group: pair.name, title: 'Graph coverage incomplete', kind: 'unknown', category: 'unknown', summary: [...new Set([...(pair.left?.diagnostics ?? []), ...(pair.right?.diagnostics ?? [])])].join(' ') || 'Graph contains unsupported saved data.', graphKey: pair.key, details: [], paths: [] })
  }
  const generated: AssetObjectChange[] = []
  const componentsChanged = raw.some(change => change.kind !== 'modified' && /_GEN_VARIABLE$/.test((change.right ?? change.left)!.name))
  for (const saved of raw) {
    const object = saved.right ?? saved.left!
    if (covered.has(object.path) || saved.left && covered.has(saved.left.path) || saved.right && covered.has(saved.right.path)) continue
    const type = shortClass(object.classPath)
    // Unreal rebuilds these on save. They stay in Serialized details.
    let properties = saved.properties.filter(field => !derivedField.test(field.path))
    // Open tabs matter only when nothing else changed.
    // Construction scripts create new material instances on every load.
    properties = properties.filter(field => !(field.path.startsWith('OverrideMaterials') && /\bMID_/.test(JSON.stringify([field.before, field.after]))))
    const edited = properties.filter(field => !field.path.startsWith('LastEditedDocuments'))
    if (edited.length) properties = edited
    const derivedOnly = saved.kind === 'modified' && saved.properties.length > 0 && !properties.length && !saved.opaqueChanged
    if (derivedObject.test(type) || derivedOnly || componentsChanged && /^(SCS_Node|SimpleConstructionScript)$/.test(type) || type === 'SCS_Node' && saved.kind !== 'modified') { generated.push(saved); continue }
    const change = { ...saved, properties }, graph = /EdGraph|K2Node_|AnimGraphNode_/.test(object.classPath)
    const editorView = properties.length > 0 && properties.every(field => field.path.startsWith('LastEditedDocuments'))
    const opaque = change.opaqueChanged || change.kind === 'unknown', unreadable = graph || opaque && !properties.length
    const moved = type === 'ObjectRedirector' && !!change.left && !change.left.classPath.endsWith('.ObjectRedirector')
    items.push({ key: 'object:' + change.key, group: editorView ? 'Editor layout' : graph ? 'Unsupported graph data' : objectGroup(object), title: objectTitle(object), context: objectContext(object),
      kind: moved ? 'modified' : unreadable ? 'unknown' : change.kind, category: moved ? 'properties' : unreadable ? 'unknown' : editorView ? 'presentation' : 'properties',
      summary: moved ? `Moved or renamed; a redirect to ${objectLabel(change.right!.properties.DestinationObject) ?? 'the new asset'} remains` : graph ? 'This graph data cannot be read yet' : editorView ? 'Open tabs or camera changed' : change.kind === 'added' || change.kind === 'removed' ? words(type.replace(/_C$/, '')) : changeSummary(properties) ?? 'Binary data changed; its contents cannot be read',
      details: moved ? [] : properties, paths: [change.left?.path, change.right?.path].filter(Boolean) as string[], left: change.left, right: change.right })
  }
  groupActors(items, comparison)
  groupUnreadable(items)
  // A graph omitted by the native decoder is still a coverage issue even when
  // its raw bytes happen to be identical across revisions.
  const missing = new Map<string, UnrealAssetObject>()
  for (const side of [comparison.left, comparison.right]) for (const object of side.document?.assetReview?.objects ?? []) if (/\.EdGraph$/.test(object.classPath) && !graphPaths.has(object.path)) missing.set(object.path, object)
  for (const [path, object] of missing) if (!items.some(item => item.paths.includes(path))) items.push({ key: 'unsupported:' + path, group: 'Unsupported graph data', title: objectTitle(object), kind: 'unknown', category: 'unknown', summary: `This graph type cannot be read yet (${words(shortClass(String(object.properties.Schema ?? 'unknown schema')))})`, details: [], paths: [path], right: object })
  return { comparison, items, pairItems, hasGraphs, pairs, raw, generated, comparable, decodedNodes, incompleteNodes,
    diagnostics: [...new Set([...(comparison.left.document?.diagnostics ?? []), ...(comparison.right.document?.diagnostics ?? [])])] }
}
