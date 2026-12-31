import { Scene } from '../third_party/klee/src/scene'
import { Canvas2D } from '../third_party/klee/src/canvas'
import { BlueprintParser } from '../third_party/klee/src/parser/blueprint-parser'
import { Constants } from '../third_party/klee/src/constants'
import { NodeParserRegistry } from '../third_party/klee/src/parser/node-parser-registry'
import { NodeConnectionControl } from '../third_party/klee/src/controls/node-connection.control'
import { PinDirection } from '../third_party/klee/src/data/pin/pin-direction'
import { NodePartialConnectionControl } from '../third_party/klee/src/controls/partial-node-connection.control'
import { NodeControl } from '../third_party/klee/src/controls/nodes/node.control'
import { CommentNodeControl } from '../third_party/klee/src/controls/nodes/comment-node.control'
import { StructBoxControl } from '../third_party/klee/src/controls/struct-box.control'
import { TextBoxControl } from '../third_party/klee/src/controls/text-box.control'
import { isDrawableControl } from '../third_party/klee/src/controls/interfaces/drawable'
import { insertSpacesBetweenCapitalizedWords, prettifyText } from '../third_party/klee/src/utils/text-utils'
import { connectBlueprintPins } from './blueprint-connections'
import { wireId } from '../src/lib/blueprintGraph'

// The pinned upstream discovery uses webpack require.context. Only reviewed core
// parsers are bundled here; unknown classes keep Klee's generic node rendering.
NodeParserRegistry.prototype.loadPlugins = () => {}

const nodeChangeLabel = { added: '+ Added', removed: '− Removed', modified: '~ Modified', moved: '↔ Layout', commented: '✎ Comment' }

function fitLabel(context, text, font, width) {
  const label = text.replace(/[\r\n\t]+/g, ' ')
  context.font = font
  if (context.measureText(label).width <= width) return label
  if (context.measureText('…').width > width) return ''
  const characters = Array.from(label)
  let start = 0, end = characters.length
  while (start < end) {
    const middle = Math.ceil((start + end) / 2)
    if (context.measureText(characters.slice(0, middle).join('') + '…').width <= width) start = middle
    else end = middle - 1
  }
  return characters.slice(0, start).join('').trimEnd() + '…'
}

// Adapt Klee's presentation controls before they measure their contents.
// Returns the full text, so hovering can reveal what the canvas shortens.
function formatNode(context, control, name) {
  const node = control.node
  const labels = control.header?.titlePanel.getChildren() ?? []
  const pins = new Map()
  // The app names nodes; Klee's own titles keep engine prefixes and operand types.
  if (labels.length && name) {
    labels[0].text = name
  } else if (labels.length && (!node.title || node.title === node.name)) {
    labels[0].text = prettifyText(node.class.split('.').pop().replace(/^(K2Node|EdGraphNode|AnimGraphNode)_/, ''))
  } else if (labels.length && /^\/Script\/BlueprintGraph\.K2Node_(CustomEvent|Event|CallFunction|CallParentFunction|FunctionEntry)$/.test(node.class)) {
    labels[0].text = insertSpacesBetweenCapitalizedWords(labels[0].text.replace(/[_ ]+/g, ' ')).trim()
  }
  const title = labels.length ? labels.map(label => label.text).filter(Boolean).join(' · ') : node.title || prettifyText(node.class.split('.').pop().replace(/^(K2Node|EdGraphNode|AnimGraphNode)_/, ''))
  for (const label of labels) label.text = fitLabel(context, label.text, label.font, 240)
  if (control instanceof CommentNodeControl) node.title = fitLabel(context, node.title, '600 18px sans-serif', control.width - 18)
  const shortened = labels.length ? labels.map(label => label.text).filter(Boolean).join(' · ') !== title : control instanceof CommentNodeControl && node.title !== title

  for (const pin of control.pins) {
    const property = pin.pinProperty
    const name = property.formattedName ?? '', value = property.defaultValue
    const text = property.defaultValueIsIgnored || value === undefined ? '' : typeof value === 'string' ? value : Array.isArray(value) ? value.map(({ key, value }) => value === undefined ? key : `${key}=${value}`).join(', ') : ''
    if (property.formattedName) property.friendlyName = fitLabel(context, property.formattedName, Constants.NODE_FONT, 150)
    if (!pin.visible || property.defaultValueIsIgnored) property.defaultValueControlClass = undefined
    if (property.defaultValueControlClass === TextBoxControl && typeof property.defaultValue === 'string') {
      property.defaultValue = fitLabel(context, property.defaultValue, Constants.NODE_FONT, 170)
    } else if (property.defaultValueControlClass === StructBoxControl) {
      const entries = property.defaultValue
      const summary = entries.map(({ key, value }) => value === undefined ? key : `${key}=${value}`).join(', ')
      const compact = fitLabel(context, summary, Constants.NODE_FONT, 170)
      if (entries.length > 3 || compact !== summary) {
        property.defaultValue = compact
        property.defaultValueControlClass = TextBoxControl
      }
    }
    const cut = (property.formattedName ?? '') !== name || !!text && typeof property.defaultValue === 'string' && property.defaultValue !== text
    if (cut) pins.set(pin, text ? `${name}: ${text}` : name)
  }
  return { title, shortened, pins }
}

// Own the camera/input lifecycle; upstream's editable Controller and Application
// are never constructed. Only Klee's parser, node controls, and wires are used.
export function createKleeCanvas(element, text, options = {}) {
  const canvas = new Canvas2D(element), context = canvas.getContext()
  let theme
  function applyTheme() {
    const style = getComputedStyle(element), token = (name, fallback) => style.getPropertyValue(name).trim() || fallback
    Constants.NODE_FONT = `${token('--lg-font-size', '13px')} ${token('--lg-font-ui', 'system-ui')}`
    Constants.NODE_HEADER_FONT = `600 ${Constants.NODE_FONT}`
    Constants.NODE_TEXT_COLOR = token('--lg-text-primary', '#e2e6f4')
    Constants.NODE_SUBTITLE_COLOR = token('--lg-text-secondary', '#7b8499')
    Constants.NODE_BACKGROUND_COLOR = token('--lg-bg-elevated', '#161a27')
    Constants.NODE_MATHFUNC_TITLE_FONT = `600 20px ${token('--lg-font-ui', 'system-ui')}`
    Constants.NODE_MATHFUNC_SUBTITLE_FONT = Constants.NODE_FONT
    theme = {
      background: token('--lg-bg-primary', '#0b0d13'), panel: token('--lg-bg-secondary', '#10131c'), muted: token('--lg-text-secondary', '#7b8499'), border: token('--lg-border', '#1d2535'),
      accent: token('--lg-accent', '#4a9eff'), added: token('--lg-success', '#2dbd6e'),
      removed: token('--lg-error', '#e84040'), modified: token('--lg-warning', '#f5a623'),
    }
  }
  applyTheme()
  const host = { canvas, refresh: () => draw() }
  const scene = new Scene(canvas, host); host.scene = scene
  scene.createBackground = () => {} // App theme grid replaces Klee's stock image.
  scene.createConnectionLines = () => {
    scene._pins = connectBlueprintPins(scene._pins, PinDirection.EGPD_Output,
      (from, to) => scene._controls.push(new NodeConnectionControl(from, to)),
      pin => scene._controls.push(new NodePartialConnectionControl(pin)))
  }
  const nodes = new BlueprintParser().parseBlueprint(text)
  const nodeIds = new Map(nodes.map(node => [node, /NodeGuid=([^\r\n]+)/.exec(node.sourceText)?.[1]?.trim() ?? '']))
  const fullText = new Map(nodes.map(node => [node, formatNode(context, node, options.titles?.[nodeIds.get(node)])]))
  scene.load(nodes); scene.updateLayout()
  let camera = options.camera ?? { x: 0, y: 0, zoom: 1 }, disposed = false, drag = null
  let selected = '', changes = options.changes ?? {}, wireChanges = options.wireChanges ?? {}, frame = 0
  let hoveredNode = '', hoveredWire = '', hoverText = '', hoverFrame = 0, graphBounds = null, map = null
  // Read-only controls and their Z order remain fixed for this canvas lifetime.
  const drawables = [...scene._controls].sort((a, b) => a.ZIndex - b.ZIndex).filter(isDrawableControl)
  const backgroundControls = drawables.filter(control => control.ZIndex < 0)
  const foregroundControls = drawables.filter(control => control.ZIndex >= 0)
  const hitOrder = [...nodes].reverse().sort((a, b) => b.ZIndex - a.ZIndex)
  scene.refresh = () => draw()
  scene.camera.prepareViewport = () => {
    const rect = element.getBoundingClientRect(), dpr = window.devicePixelRatio || 1
    context.setTransform(dpr, 0, 0, dpr, 0, 0)
    context.fillStyle = theme.background; context.fillRect(0, 0, rect.width, rect.height)
    const spacing = Math.max(8, 32 * camera.zoom), ox = rect.width / 2 - camera.x * camera.zoom, oy = rect.height / 2 - camera.y * camera.zoom
    context.beginPath(); context.strokeStyle = theme.border; context.lineWidth = .5
    for (let x = ((ox % spacing) + spacing) % spacing; x < rect.width; x += spacing) { context.moveTo(x, 0); context.lineTo(x, rect.height) }
    for (let y = ((oy % spacing) + spacing) % spacing; y < rect.height; y += spacing) { context.moveTo(0, y); context.lineTo(rect.width, y) }
    context.stroke(); context.setTransform(dpr * camera.zoom, 0, 0, dpr * camera.zoom, dpr * ox, dpr * oy)
  }
  const nodeId = node => nodeIds.get(node) ?? ''
  const nodesById = new Map()
  for (const node of nodes) if (!nodesById.has(nodeId(node))) nodesById.set(nodeId(node), node)
  const identities = new Map(nodes.map(node => [/Name="([^"\r\n]+)"/.exec(node.sourceText)?.[1], nodeId(node)]))
  // Pinned Klee exposes these TypeScript-private fields in its JS controls.
  // Adapt each instance; leave the upstream checkout and other canvases intact.
  const wires = new Map()
  for (const connection of scene._controls) {
    if (!(connection instanceof NodeConnectionControl)) continue
    const originalDraw = connection.onDraw.bind(connection)
    const start = connection.pinStart.pinProperty, end = connection.pinEnd.pinProperty
    const id = wireId(identities.get(start.nodeName), start.id, identities.get(end.nodeName), end.id)
    const ends = [identities.get(start.nodeName), identities.get(end.nodeName)]
    wires.set(id, connection)
    connection.onDraw = canvas => {
      const change = wireChanges[id]
      if (!change) { originalDraw(canvas); return }
      const from = connection.pinStart.getPinAbsolutePosition(), to = connection.pinEnd.getPinAbsolutePosition()
      const curve = (Math.hypot(to.x - from.x, to.y - from.y) - 12) * .4
      const color = theme[change]
      canvas.save().strokeStyle(color).lineWidth(start.category === 'exec' ? 2.5 : 1.5)
        .setLineDash(change === 'removed' ? [6 / camera.zoom, 4 / camera.zoom] : [])
        .beginPath().moveTo(from.x, from.y).lineTo(from.x + 6, from.y)
        .bezierCurveTo(from.x + curve + 6, from.y, to.x - curve - 6, to.y, to.x - 6, to.y)
        .lineTo(to.x, to.y).stroke()
      // Label only the wires in question; the stroke already marks every change.
      if (hoveredWire === id || ends.some(end => end && (end === selected || end === hoveredNode))) canvas.fillStyle(color).font(Constants.NODE_FONT).fillText(({ added: '+ Wire', removed: '− Wire', modified: '~ Wire' })[change], (from.x + to.x) / 2, (from.y + to.y) / 2 - 6)
      canvas.restore()
    }
  }
  function drawControl(control) {
    control.draw(canvas)
    const id = nodeIds.get(control)
    if (!id) return
    const change = changes[id]
    if (!change && selected !== id) return
    context.save()
    context.strokeStyle = selected === id ? theme.accent : nodeChangeColor(change)
    context.lineWidth = 2 / camera.zoom
    if (change === 'removed') context.setLineDash([6 / camera.zoom, 4 / camera.zoom])
    context.strokeRect(control.position.x - 3, control.position.y - 3, control.size.x + 6, control.size.y + 6)
    context.restore()
  }
  function draw() {
    if (disposed) return
    canvas.clear()
    scene.camera.prepareViewport()
    for (const control of backgroundControls) drawControl(control)
    // Draw labels behind node bodies so close neighbors can never have their text overwritten.
    if (camera.zoom >= .65) {
      context.save()
      context.font = Constants.NODE_FONT
      context.textAlign = 'left'
      for (const node of nodes) {
        const change = changes[nodeId(node)]
        if (!change) continue
        context.fillStyle = nodeChangeColor(change)
        context.fillText(nodeChangeLabel[change], node.position.x, node.position.y - 10)
      }
      context.restore()
    }
    for (const control of foregroundControls) drawControl(control)
    drawMap()
  }
  function nodeChangeColor(change) { return change === 'moved' ? '#9c8de3' : change === 'commented' ? theme.modified : theme[change] }
  function renderSoon() { if (!frame) frame = requestAnimationFrame(() => { frame = 0; draw() }) }
  function resize() {
    const rect = element.getBoundingClientRect(), dpr = window.devicePixelRatio || 1
    element.width = Math.max(1, Math.round(rect.width * dpr)); element.height = Math.max(1, Math.round(rect.height * dpr)); renderSoon()
  }
  // Nodes never move here, so measure them once per layout.
  function bounds() { return graphBounds ??= measure() }
  function measure() {
    if (!nodes.length) return { x: 0, y: 0, width: 500, height: 300 }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const { position, size } of nodes) { minX = Math.min(minX, position.x); minY = Math.min(minY, position.y); maxX = Math.max(maxX, position.x + size.x); maxY = Math.max(maxY, position.y + size.y) }
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
  }
  function nodeBounds(id) { const node = nodesById.get(id); return node && { x: node.position.x, y: node.position.y, width: node.size.x, height: node.size.y } }
  function fitZoom(area) { const rect = element.getBoundingClientRect(); return Math.max(.01, Math.min((rect.width - 60) / Math.max(1, area.width), (rect.height - 60) / Math.max(1, area.height))) }
  function center(area, zoom) { setCamera({ x: area.x + area.width / 2, y: area.y + area.height / 2, zoom }, true) }
  // Bring areas to a readable size. Keep a closer zoom the user already chose.
  // Areas too far apart to read together give way to the first one.
  function reveal(areas) {
    const x = Math.min(...areas.map(area => area.x)), y = Math.min(...areas.map(area => area.y))
    const all = { x, y, width: Math.max(...areas.map(area => area.x + area.width)) - x, height: Math.max(...areas.map(area => area.y + area.height)) - y }
    const area = fitZoom(all) >= .55 ? all : areas[0]
    center(area, Math.min(Math.max(camera.zoom, .85), fitZoom(area)))
  }

  // Overview for graphs that extend past the view, drawn over the canvas corner.
  const mapWidth = 168, mapHeight = 112, mapMargin = 10
  function mapPlacement() {
    const rect = element.getBoundingClientRect(), area = bounds()
    if (!nodes.length || rect.width < 340 || rect.height < 280) return null
    const width = rect.width / camera.zoom, height = rect.height / camera.zoom
    const view = { x: camera.x - width / 2, y: camera.y - height / 2, width, height }
    if (view.x <= area.x && view.y <= area.y && view.x + width >= area.x + area.width && view.y + height >= area.y + area.height) return null
    const scale = Math.min((mapWidth - 12) / Math.max(1, area.width), (mapHeight - 12) / Math.max(1, area.height))
    const x = rect.width - mapWidth - mapMargin, y = rect.height - mapHeight - mapMargin
    return { x, y, scale, view, left: x + (mapWidth - area.width * scale) / 2, top: y + (mapHeight - area.height * scale) / 2, area }
  }
  // The node layer is cached; panning only redraws the view rectangle.
  function mapLayer(place) {
    const dpr = window.devicePixelRatio || 1
    if (map?.dpr === dpr) return map.layer
    const layer = document.createElement('canvas'), target = layer.getContext('2d')
    layer.width = mapWidth * dpr; layer.height = mapHeight * dpr
    target.scale(dpr, dpr); target.globalAlpha = .92; target.fillStyle = theme.panel; target.fillRect(0, 0, mapWidth, mapHeight)
    const mark = (node, color, minimum) => {
      target.fillStyle = color
      target.fillRect(place.left - place.x + (node.position.x - place.area.x) * place.scale, place.top - place.y + (node.position.y - place.area.y) * place.scale, Math.max(minimum, node.size.x * place.scale), Math.max(minimum, node.size.y * place.scale))
    }
    target.globalAlpha = .45
    for (const node of nodes) if (!(node instanceof CommentNodeControl)) mark(node, theme.muted, 1)
    target.globalAlpha = 1
    for (const node of nodes) { const change = changes[nodeId(node)]; if (change && !(node instanceof CommentNodeControl)) mark(node, nodeChangeColor(change), 4) }
    for (const [id, change] of Object.entries(wireChanges)) { const node = wires.get(id)?.pinStart.findParent?.(NodeControl); if (node) mark(node, theme[change], 4) }
    target.strokeStyle = theme.border; target.strokeRect(.5, .5, mapWidth - 1, mapHeight - 1)
    map = { dpr, layer }
    return layer
  }
  function drawMap() {
    const place = mapPlacement()
    if (!place) return
    const dpr = window.devicePixelRatio || 1
    context.save()
    context.setTransform(dpr, 0, 0, dpr, 0, 0)
    context.drawImage(mapLayer(place), place.x, place.y, mapWidth, mapHeight)
    context.beginPath(); context.rect(place.x, place.y, mapWidth, mapHeight); context.clip()
    const onMap = area => [place.left + (area.x - place.area.x) * place.scale, place.top + (area.y - place.area.y) * place.scale, area.width * place.scale, area.height * place.scale]
    const current = nodeBounds(selected)
    context.setLineDash([]); context.strokeStyle = theme.accent; context.lineWidth = 1.5
    if (current) { const [x, y, width, height] = onMap(current); context.fillStyle = theme.accent; context.fillRect(x, y, Math.max(4, width), Math.max(4, height)) }
    context.strokeRect(...onMap(place.view))
    context.restore()
  }
  /** Graph position under a pointer inside the overview, or null outside it. */
  function mapPoint(event) {
    const place = mapPlacement(), rect = element.getBoundingClientRect()
    if (!place) return null
    const x = event.clientX - rect.left, y = event.clientY - rect.top
    if (x < place.x || y < place.y || x > place.x + mapWidth || y > place.y + mapHeight) return null
    return { x: place.area.x + (x - place.left) / place.scale, y: place.area.y + (y - place.top) / place.scale }
  }
  function setCamera(next, notify = false) { camera = { ...next }; renderSoon(); if (notify) options.onCamera?.(camera) }
  function fit(area = bounds()) { center(area, Math.min(1, fitZoom(area))) }
  function point(event) { const r = element.getBoundingClientRect(); return { x: camera.x + (event.clientX - r.left - r.width / 2) / camera.zoom, y: camera.y + (event.clientY - r.top - r.height / 2) / camera.zoom } }
  function down(e) { if (e.button > 1) return; element.focus(); hover(null); const target = mapPoint(e); if (target) { drag = { map: true, moved: true }; element.setPointerCapture(e.pointerId); setCamera({ ...camera, ...target }, true); return } drag = { x: e.clientX, y: e.clientY, camera: { ...camera }, moved: false }; element.setPointerCapture(e.pointerId) }
  function move(e) { if (!drag) { const { clientX, clientY } = e; cancelAnimationFrame(hoverFrame); hoverFrame = requestAnimationFrame(() => hover({ clientX, clientY })); return } if (drag.map) { const target = mapPoint(e); if (target) setCamera({ ...camera, ...target }, true); return } const dx = e.clientX - drag.x, dy = e.clientY - drag.y; if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true; setCamera({ ...camera, x: drag.camera.x - dx / camera.zoom, y: drag.camera.y - dy / camera.zoom }, true) }
  function up(e) { if (drag && !drag.moved) { const node = nodeAt(point(e)); selected = node ? nodeId(node) : ''; options.onSelect?.(selected); renderSoon() } drag = null }
  function nodeAt(p) { return hitOrder.find(n => p.x >= n.position.x && p.x <= n.position.x + n.size.x && p.y >= n.position.y && p.y <= n.position.y + n.size.y) }
  function wireAt(p) {
    const reach = 6 / camera.zoom
    for (const id of Object.keys(wireChanges)) {
      const wire = wires.get(id)
      if (!wire) continue
      const from = wire.pinStart.getPinAbsolutePosition(), to = wire.pinEnd.getPinAbsolutePosition(), curve = (Math.hypot(to.x - from.x, to.y - from.y) - 12) * .4
      const xs = [from.x + 6, from.x + curve + 6, to.x - curve - 6, to.x - 6], ys = [from.y, from.y, to.y, to.y]
      if (p.x < Math.min(...xs) - reach || p.x > Math.max(...xs) + reach || p.y < Math.min(...ys) - reach || p.y > Math.max(...ys) + reach) continue
      const at = (v, t) => (1 - t) ** 3 * v[0] + 3 * (1 - t) ** 2 * t * v[1] + 3 * (1 - t) * t * t * v[2] + t ** 3 * v[3]
      for (let i = 0, x = xs[0], y = ys[0]; i < 24; i++) {
        const nx = at(xs, (i + 1) / 24), ny = at(ys, (i + 1) / 24), length = (nx - x) ** 2 + (ny - y) ** 2
        const along = length ? Math.max(0, Math.min(1, ((p.x - x) * (nx - x) + (p.y - y) * (ny - y)) / length)) : 0
        if (Math.hypot(p.x - x - along * (nx - x), p.y - y - along * (ny - y)) <= reach) return id
        x = nx; y = ny
      }
    }
    return ''
  }
  // Reveal wire labels and any text the canvas shortens or draws too small to read.
  function hover(e) {
    if (disposed) return
    const p = e && !mapPoint(e) ? point(e) : null, node = p && nodeAt(p), solid = node && !(node instanceof CommentNodeControl)
    const wire = p && !solid ? wireAt(p) : '', id = solid ? nodeId(node) : ''
    if (wire !== hoveredWire || id !== hoveredNode) { hoveredWire = wire; hoveredNode = id; if (Object.keys(wireChanges).length) renderSoon() }
    const full = node && fullText.get(node), lines = []
    if (full && !wire) {
      if (full.shortened || solid && camera.zoom < .65) lines.push(full.title)
      for (const [pin, text] of full.pins) { const at = pin.getPinAbsolutePosition(); if (pin.visible && Math.abs(p.y - at.y) <= 13 && Math.abs(p.x - at.x) <= node.size.x / 2) lines.push(text) }
    }
    const text = lines.join('\n')
    if (text === hoverText) return
    hoverText = text
    const rect = element.getBoundingClientRect()
    options.onHover?.(text ? { text, x: e.clientX - rect.left, y: e.clientY - rect.top } : null)
  }
  function wheel(e) { e.preventDefault(); hover(null); const p = point(e), zoom = Math.max(.01, Math.min(3, camera.zoom * Math.exp(-e.deltaY * .001))); setCamera({ x: p.x + (camera.x - p.x) * camera.zoom / zoom, y: p.y + (camera.y - p.y) * camera.zoom / zoom, zoom }, true) }
  function key(e) { if (['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','+','-','='].includes(e.key)) { e.preventDefault(); if(e.key==='Home')fit(); else if(['+','-','='].includes(e.key))setCamera({...camera,zoom:Math.max(.01,Math.min(3,camera.zoom*(e.key==='-'?.85:1.15)))},true); else setCamera({...camera,x:camera.x+(e.key==='ArrowLeft'?-60:e.key==='ArrowRight'?60:0)/camera.zoom,y:camera.y+(e.key==='ArrowUp'?-60:e.key==='ArrowDown'?60:0)/camera.zoom},true) } }
  const events = { pointerdown: down, pointermove: move, pointerup: up, pointercancel: () => { drag = null }, pointerleave: () => { cancelAnimationFrame(hoverFrame); hover(null) }, wheel, keydown: key }
  for (const [name, fn] of Object.entries(events)) element.addEventListener(name, fn, { passive: false })
  const observer = new ResizeObserver(resize); observer.observe(element); resize()
  const appearance = new MutationObserver(() => { applyTheme(); scene.updateLayout(); graphBounds = map = null; resize() }); appearance.observe(document.documentElement, { attributes: true, attributeFilter: ['style','class'] })
  if (!options.camera) fit()
  return { setCamera, getCamera: () => ({ ...camera }), fit, reveal, bounds, nodeBounds, setChanges: next => { changes = next; map = null; renderSoon() }, setWireChanges: next => { wireChanges = next; map = null; renderSoon() }, select: id => { selected = id; renderSoon() }, destroy: () => { disposed = true; cancelAnimationFrame(frame); cancelAnimationFrame(hoverFrame); observer.disconnect(); appearance.disconnect(); for(const [name,fn]of Object.entries(events))element.removeEventListener(name,fn);scene.unload();element.width=1;element.height=1 } }
}
