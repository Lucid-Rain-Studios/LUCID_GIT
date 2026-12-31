import type { BlueprintNode, BlueprintPin } from '../../electron/blueprintTypes'

// One place decides how engine identifiers read. The change list, inspector and
// canvas share it, so a node never has two names.

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** Turn an identifier into words: `bIsAIReady` reads "Is AI Ready". */
export function words(name: string): string {
  return name.replace(/_\d+_[a-f0-9]{32}(?=\b|\.|\s|$)/gi, '').replace(/^(K2Node|AnimGraphNode|EdGraphNode)_/, '').replace(/^K2_/, '')
    .replace(/__?Delegate(Signature)?$/, '').replace(/^b(?=[A-Z])/, '').replace(/_/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').replace(/([a-z])(\d{2,})/g, '$1 $2')
    .replace(/\s+/g, ' ').trim() || name
}

// A package path, or an object inside the same package such as `WBP_Hud_C.WidgetTree.Title`.
const isPath = (value: string) => /^\/[A-Za-z0-9_]+\/\S/.test(value) || /^[A-Za-z_][\w-]*(\.[A-Za-z_][\w-]*)+$/.test(value)
const lastSegment = (path: string) => path.split(/[.:/]/).pop() || path
/** Name of a saved object, without its package, class or template suffix. */
export function objectLabel(path: unknown): string | undefined {
  if (typeof path !== 'string' || !path || path === 'None') return undefined
  const name = lastSegment(path.replace(/'$/, '')).replace(/_GEN_VARIABLE$/, '').replace(/_C$/, '')
  if (/^Default__/.test(name)) return 'Class Defaults'
  if (/^NewEnumerator\d+$/.test(name)) return words(name)
  return name.replace(/(_C)?_UAID_[0-9A-F]+_?(\d+)?$/i, '').replace(/^NODE_/, '') || name
}

const enumLabel = (value: string) => {
  const name = value.split('::').pop()!
  return words(/^[A-Z][A-Za-z]{0,10}_[A-Z]/.test(name) ? name.slice(name.indexOf('_') + 1) : name)
}
const numberLabel = (value: number) => Number.isInteger(value) ? String(value) : String(+value.toPrecision(Math.abs(value) >= 1000 ? 7 : 4))
const cut = (text: string, length: number) => text.length > length ? text.slice(0, length - 1).trimEnd() + '…' : text

/** `(X=1.080000,Y=2.000000)` is how Unreal saves struct defaults. */
function structText(value: string): string | undefined {
  const fields = /^\(([^()"]+)\)$/.exec(value)?.[1].split(',').map(part => part.split('='))
  if (!fields?.every(field => field.length === 2 && field[0])) return undefined
  return fieldsLabel(fields.map(([key, text]) => [key, valueLabel(text)]))
}
function fieldsLabel(fields: string[][]): string {
  const plain = /^(XYZ?W?|RGBA?|PitchYawRoll|RollPitchYaw)$/.test(fields.map(field => field[0]).join(''))
  return fields.map(([key, text]) => plain ? text : `${words(key)} ${text}`).join(', ')
}
// Structs save a single inner field under the same name; only its content matters.
function unwrap(value: unknown): unknown {
  let current = value
  for (let depth = 0; depth < 4 && isRecord(current); depth++) {
    const keys = Object.keys(current)
    if (keys.length === 1 && isRecord(current[keys[0]])) current = current[keys[0]]
    else break
  }
  return current
}
const enumValue = (value: Record<string, unknown>) => typeof value.EnumValue === 'string' && 'EnumType' in value ? value.EnumValue : undefined

/** Short text for a saved value. The raw value stays available in the details. */
export function valueLabel(input: unknown, length = 60): string {
  const value = unwrap(input)
  if (value === undefined || value === null) return 'None'
  if (typeof value === 'number') return numberLabel(value)
  if (typeof value === 'boolean') return String(value)
  if (typeof value === 'string') {
    if (!value) return 'empty'
    if (/^[+-]?\d+(\.\d+)?$/.test(value)) return value.length < 16 ? numberLabel(Number(value)) : value
    const text = /^(?:NSLOCTEXT|LOCTEXT|INVTEXT)\((.*)\)$/s.exec(value)?.[1].match(/"((?:[^"\\]|\\.)*)"\s*$/)?.[1]
    if (text !== undefined) return cut(`“${text}”`, length)
    if (isPath(value)) return objectLabel(value)!
    if (value === 'None') return 'None'
    if (/^[A-Za-z]\w*::\w+$/.test(value)) return enumLabel(value)
    const nested = /^\(\w+=(\([^()]*\))\)$/.exec(value)?.[1]
    if (nested) return valueLabel(nested, length)
    if (/^[-+\d.]+(,[-+\d.]+){1,3}$/.test(value)) return value.split(',').map(part => valueLabel(part)).join(', ')
    return cut((structText(value) ?? value).replace(/\s+/g, ' '), length)
  }
  if (Array.isArray(value)) {
    if (!value.length) return 'empty list'
    const shown = value.slice(0, 3).map(item => valueLabel(item, 24)).join(', ')
    return cut(value.length > 3 ? `${shown} and ${value.length - 3} more` : shown, length)
  }
  const record = value as Record<string, unknown>, named = enumValue(record)
  if (named) return enumLabel(named)
  if (typeof record.Delegate === 'string' && 'Object' in record) return words(record.Delegate.replace(/^BndEvt__.*?_K2Node_\w*?BoundEvent_\d+_/, ''))
  if (typeof record.MemberName === 'string') return words(record.MemberName)
  const fields = Object.entries(record).filter(([key]) => !key.startsWith('$'))
  if (!fields.length) return 'empty'
  return cut(fieldsLabel(fields.slice(0, 4).map(([key, item]) => [key, valueLabel(item, 24)])) + (fields.length > 4 ? '…' : ''), length)
}

/** Text for both sides of an edit. Never shows two equal texts for different values. */
export function valueLabels(before: unknown, after: unknown): [string, string] {
  const a = valueLabel(before), b = valueLabel(after)
  if (a !== b) return [a, b]
  if (typeof before === 'string' && typeof after === 'string' && isPath(before) && isPath(after)) {
    // The same asset name in another folder: add folders until the paths differ.
    const parts = [before, after].map(path => path.replace(/\.[^./]*$/, '').split('/'))
    for (let depth = 2; depth <= Math.max(parts[0].length, parts[1].length); depth++) {
      const [x, y] = parts.map(part => part.slice(-depth).join('/'))
      if (x !== y) return [x, y]
    }
  }
  const raw = [before, after].map(value => typeof value === 'string' ? value : JSON.stringify(value) ?? 'None')
  if (raw[0].length <= 40 && raw[1].length <= 40) return [raw[0], raw[1]]
  let start = 0
  while (raw[0][start] === raw[1][start] && start < raw[0].length) start++
  return raw.map(text => (start > 12 ? '…' : '') + cut(text.slice(Math.max(0, start - 12)), 40)) as [string, string]
}

/** What changed, for one field: `0.2 → 0.5`, or the entries that differ in a list. */
export function editLabel(before: unknown, after: unknown, beforePresent = true, afterPresent = true): string {
  if (!beforePresent) return `default → ${valueLabel(after)}`
  if (!afterPresent) return `${valueLabel(before)} → default`
  const a = unwrap(before), b = unwrap(after)
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length === b.length) {
      const changed = a.map((item, index) => index).filter(index => JSON.stringify(a[index]) !== JSON.stringify(b[index]))
      if (changed.length) return `${a.length > 1 ? `[${changed[0]}] ` : ''}${valueLabels(a[changed[0]], b[changed[0]]).join(' → ')}${changed.length > 1 ? ` and ${changed.length - 1} more` : ''}`
    }
    const keys = [a, b].map(list => list.map(item => JSON.stringify(item))), sets = keys.map(list => new Set(list))
    const removed = a.filter((_, index) => !sets[1].has(keys[0][index])), added = b.filter((_, index) => !sets[0].has(keys[1][index]))
    const list = (sign: string, items: unknown[]) => items.length ? sign + items.slice(0, 2).map(item => valueLabel(item, 30)).join(', ') + (items.length > 2 ? ` and ${items.length - 2} more` : '') : ''
    return [list('added ', added), list('removed ', removed)].filter(Boolean).join(', ') || `${a.length} → ${b.length} entries`
  }
  return valueLabels(before, after).join(' → ')
}

/** Readable field name: `Property · Node.AlphaBlend.AlphaBlend.BlendTime` reads "Alpha Blend › Blend Time". */
export function fieldLabel(path: string): string {
  const pin = /^Pin /.test(path)
  const text = path.replace(/^(Pin |Property · )/, '').replace(/ · Default (value|text|object)$/, '')
  if (pin || text.includes(' · ')) return text.split(' · ').map(part => part === 'self' ? 'Target' : words(part)).join(' · ')
  const parts = text.split(/\.(?![^[]*\])/).filter((part, index, all) => part !== all[index - 1])
  if (parts.length > 1 && parts[0] === 'Node') parts.shift()
  return parts.map(part => { const [, name, index] = /^([^[]*)(\[.*)?$/.exec(part)!; return words(name) + (index ? ' ' + index : '') }).join(' › ')
}

export const isExecPin = (pin?: BlueprintPin) => pin?.type.category === 'exec'
/** Pin name as Unreal shows it. Plain execution pins have none. */
export function pinName(pin: BlueprintPin | undefined, friendly?: string): string {
  if (!pin) return ''
  if (isExecPin(pin) && /^(execute|then|exec|in|out)$/i.test(pin.name)) return ''
  if (friendly?.trim()) return friendly.trim()
  return pin.name === 'self' ? 'Target' : words(pin.name)
}

const operators: Record<string, string> = { EqualEqual: 'Equal', Equals: 'Equal', NotEqual: 'Not Equal', GreaterEqual: 'Greater or Equal', LessEqual: 'Less or Equal', Percent: 'Modulo', BooleanAND: 'AND', BooleanOR: 'OR', BooleanXOR: 'XOR', BooleanNAND: 'NAND', BooleanNOR: 'NOR', Not: 'NOT', Concat: 'Append', EqualExactly: 'Equal Exactly' }
const knownFunctions: Record<string, string> = { K2_SetTimer: 'Set Timer by Function Name', K2_SetTimerDelegate: 'Set Timer by Event', K2_SetTimerForNextTickDelegate: 'Set Timer for Next Tick by Event' }
/** Function name without library prefixes and operand types. */
export function functionLabel(member: string, library = ''): string {
  if (Object.hasOwn(knownFunctions, member)) return knownFunctions[member]
  const engine = /^\/Script\/(Engine|UMG|BlueprintGraph)\.\w*Library$/.test(library) || !library
  if (engine) {
    const conversion = /^Conv_(\w+?)To(\w+)$/.exec(member)
    if (conversion) return `${words(conversion[1])} to ${words(conversion[2])}`
    const operator = /^(Add|Subtract|Multiply|Divide|Percent|Greater|Less|GreaterEqual|LessEqual|EqualEqual|EqualExactly|NotEqual|Equals|Not|Concat|And|Or|Xor)_\w+$/.exec(member)?.[1] ?? (/^Boolean(AND|OR|XOR|NAND|NOR)$/.test(member) ? member : undefined)
    if (operator) return operators[operator] ?? operator
    if (/^F(Max|Min|Clamp|Trunc|Ceil|Floor|Abs)\b|^F(Max|Min|Clamp|Trunc|Ceil|Floor|InterpTo)/.test(member)) return words(member.slice(1))
  }
  return words(member.replace(/^BP_(?=[A-Z])/, ''))
}
const eventLabel = (member: string) => functionLabel(member).replace(/^Receive (?=\S)/, '')

/** Name what a node does, as close to its title in the Unreal editor as saved data allows. */
export function blueprintNodeTitle(node: BlueprintNode): string {
  const p = node.properties ?? {}, type = (node.classPath ?? '').split('.').pop() ?? '', short = type.replace(/^(K2Node|AnimGraphNode|EdGraphNode)_/, '')
  const record = (key: string) => isRecord(p[key]) ? p[key] as Record<string, unknown> : {}
  const saved = (key: string) => objectLabel(p[key]), text = (key: string) => typeof p[key] === 'string' && p[key] !== 'None' ? p[key] as string : ''
  const member = (key: string) => { const name = record(key).MemberName; return typeof name === 'string' && name !== 'None' ? name : '' }
  const classPin = (name = 'Class') => objectLabel(node.pins?.find(pin => pin.name === name)?.defaultObject)
  const named = (prefix: string, target: string | undefined | false, fallback = prefix) => target ? `${prefix} ${target}` : fallback
  const native = (label: string | undefined) => label && /^\/Script\//.test(String(p.TemplateType ?? p.CustomClass ?? '')) ? words(label) : label
  const delegate = member('DelegateReference') && words(member('DelegateReference'))
  const animation = record('Node'), asset = (key: string) => objectLabel(animation[key])
  const key = () => { const name = record('InputKey').KeyName ?? record('InputAxisKey').KeyName ?? record('AxisKey').KeyName; return typeof name === 'string' ? words(name) : '' }
  const parentClass = record('FunctionReference').MemberParent

  if (type.startsWith('AnimGraphNode_')) {
    const titles: Record<string, () => string> = {
      Root: () => 'Output Pose', StateResult: () => 'Output Animation Pose', TransitionResult: () => 'Transition Result', LinkedInputPose: () => 'Input Pose',
      SequencePlayer: () => named('Play', asset('Sequence'), 'Sequence Player'), SequenceEvaluator: () => named('Evaluate', asset('Sequence'), 'Sequence Evaluator'),
      BlendSpacePlayer: () => named('Blend Space', asset('BlendSpace'), 'Blend Space Player'), RandomPlayer: () => 'Random Sequence Player',
      Slot: () => named('Slot', typeof animation.SlotName === 'string' && animation.SlotName !== 'None' && animation.SlotName),
      SaveCachedPose: () => named('Save Pose', text('CacheName'), 'Save Cached Pose'), UseCachedPose: () => named('Use Pose', text('NameOfCache'), 'Use Cached Pose'),
      StateMachine: () => named('State Machine', saved('EditorStateMachineGraph')), ControlRig: () => named('Control Rig', asset('ControlRigClass')),
      ModifyBone: () => { const bone = record('Node').BoneToModify; const name = isRecord(bone) ? (unwrap(bone) as Record<string, unknown>).BoneName : undefined; return named('Modify Bone', typeof name === 'string' && name !== 'None' && name) },
      LinkedAnimLayer: () => named('Layer', typeof animation.Layer === 'string' && animation.Layer !== 'None' && words(animation.Layer), 'Linked Anim Layer'), LinkedAnimGraph: () => named('Linked Graph', asset('InstanceClass'), 'Linked Anim Graph'),
      ComponentToLocalSpace: () => 'Component to Local', LocalToComponentSpace: () => 'Local to Component',
    }
    return Object.hasOwn(titles, short) ? titles[short]() : words(short)
  }
  if (type.startsWith('AnimState')) {
    if (type === 'AnimStateEntryNode') return 'Entry'
    if (type === 'AnimStateTransitionNode') return 'Transition'
    if (type === 'AnimStateAliasNode') return text('StateAliasName') || 'State Alias'
    return (typeof p.BoundGraph === 'string' && p.BoundGraph !== 'None' && p.BoundGraph.split('.').pop()) || words(type.replace(/Node$/, ''))
  }
  const titles: Record<string, () => string> = {
    Knot: () => 'Reroute', IfThenElse: () => 'Branch', ExecutionSequence: () => 'Sequence', Comment: () => (node.comment || node.title || '').replace(/^EdGraphNode_Comment$/, '').replace(/\s+/g, ' ').trim() || 'Comment', Self: () => 'Self',
    VariableGet: () => named('Get', member('VariableReference') && words(member('VariableReference')), 'Get Variable'), VariableSet: () => named('Set', member('VariableReference') && words(member('VariableReference')), 'Set Variable'),
    VariableSetRef: () => 'Set by Reference', DynamicCast: () => named('Cast to', saved('TargetType'), 'Cast'), ClassDynamicCast: () => named('Cast to class', saved('TargetType'), 'Cast to class'),
    Event: () => named('Event', eventLabel(member('EventReference') || text('CustomFunctionName'))), CustomEvent: () => words(text('CustomFunctionName')) || 'Custom Event',
    ComponentBoundEvent: () => words(text('DelegatePropertyName')) + (text('ComponentPropertyName') ? ` (${text('ComponentPropertyName')})` : ''), ActorBoundEvent: () => words(text('DelegatePropertyName')) || 'Actor Event',
    CallParentFunction: () => `Parent: ${eventLabel(member('FunctionReference'))}`,
    FunctionEntry: () => words(member('FunctionReference') || text('CustomGeneratedFunctionName')) || 'Function Entry', FunctionResult: () => 'Return Node',
    Tunnel: () => p.bCanHaveOutputs === true ? 'Inputs' : 'Outputs', Composite: () => saved('BoundGraph') ?? 'Collapsed Graph', Timeline: () => text('TimelineName') || 'Timeline',
    MacroInstance: () => { const macro = objectLabel(record('MacroGraphReference').MacroGraph); return macro ? words(macro) : 'Macro' },
    EnhancedInputAction: () => named('Input', saved('InputAction')), InputAction: () => named('Input', text('InputActionName')), InputActionEvent: () => named('Input', text('InputActionName')), InputAxisEvent: () => named('Input Axis', text('InputAxisName')),
    InputKey: () => named('Key', key(), 'Input Key'), InputKeyEvent: () => named('Key', key(), 'Input Key'), GetInputAxisKeyValue: () => named('Get', key(), 'Get Input Axis Value'), GetInputAxisValue: () => named('Get Axis', text('InputAxisName'), 'Get Input Axis Value'),
    SwitchEnum: () => named('Switch on', saved('Enum'), 'Switch on Enum'), SwitchInteger: () => 'Switch on Int', SwitchString: () => 'Switch on String', SwitchName: () => 'Switch on Name',
    EnumEquality: () => 'Equal (Enum)', EnumInequality: () => 'Not Equal (Enum)', EnumLiteral: () => named('Literal', saved('Enum'), 'Enum Literal'), GetEnumeratorNameAsString: () => 'Enum to String', GetEnumeratorName: () => 'Enum to Name',
    SpawnActorFromClass: () => named('Spawn', classPin(), 'Spawn Actor from Class'), CreateWidget: () => named('Create', classPin(), 'Create Widget'), GenericCreateObject: () => named('Construct', classPin(), 'Construct Object from Class'),
    AddComponent: () => named('Add', native(saved('TemplateType'))?.replace(/ Component$/, ''), 'Add Component'), AddComponentByClass: () => 'Add Component by Class',
    BreakStruct: () => named('Break', saved('StructType'), 'Break Struct'), MakeStruct: () => named('Make', saved('StructType'), 'Make Struct'), SetFieldsInStruct: () => named('Set Members in', saved('StructType'), 'Set Members in Struct'),
    AddDelegate: () => named('Bind Event to', delegate, 'Bind Event'), RemoveDelegate: () => named('Unbind Event from', delegate, 'Unbind Event'), ClearDelegate: () => named('Unbind All from', delegate, 'Unbind All Events'),
    CallDelegate: () => named('Call', delegate, 'Call Dispatcher'), AssignDelegate: () => named('Assign', delegate, 'Assign Event'), CreateDelegate: () => named('Create Event', text('SelectedFunctionName') && `(${words(text('SelectedFunctionName'))})`),
    GetSubsystem: () => named('Get', native(saved('CustomClass')), 'Get Subsystem'), GetDataTableRow: () => named('Get Row from', classPin('DataTable'), 'Get Data Table Row'),
    ConvertAsset: () => /^soft/.test(node.pins?.find(pin => pin.direction === 'input')?.type.category ?? '') ? 'Resolve Soft Reference' : 'Make Soft Reference', LoadAsset: () => 'Async Load Asset', LoadAssetClass: () => 'Async Load Class',
    GetArrayItem: () => 'Get Array Item', MapForEach: () => 'For Each Loop (Map)', SetForEach: () => 'For Each Loop (Set)', AIMoveTo: () => 'AI Move To', GenericToText: () => 'To Text',
  }
  for (const variant of ['GetEngineSubsystem', 'GetEditorSubsystem', 'GetSubsystemFromPC']) titles[variant] = titles.GetSubsystem
  if (Object.hasOwn(titles, short)) return titles[short]()
  const call = text('ProxyFactoryFunctionName') || member('FunctionReference')
  if (call) return functionLabel(call, typeof parentClass === 'string' ? parentClass : '')
  if (type === node.classPath || !type) return words(node.title)
  // A plugin node: its saved title beats its class when it has one.
  return words(node.title && node.title !== short && node.title !== type ? node.title : short)
}
