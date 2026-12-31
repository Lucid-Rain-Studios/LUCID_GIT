const fs = require('fs')
const path = require('path')
const vm = require('vm')
const ts = require('typescript')

// Exercise component callbacks with deterministic hook state and controlled IPC.
// Effects and rerenders are explicit so response order can be tested without Electron.
const blueprintChangeModule = globals => component('src/lib/blueprintChanges.ts', {}, { ...globals, __privateExports: [] }).exports
function component(file, mocks = {}, globals = {}) {
  const slots = [], effects = [], refs = []
  let cursor = 0, refCursor = 0
  const React = globals.__react ?? {
    // Virtual lists hand rows out through a function; expand every row so tests can find them.
    createElement: (type, props, ...children) => type?.__everyRow ? type(props, children[0]) : ({ type, props: { ...props, children } }),
    Fragment: 'fragment',
    Suspense: 'suspense',
    lazy: () => 'LazyScenePreview',
    useState: initial => {
      const index = cursor++
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
      return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value }]
    },
    useRef: initial => { const index = refCursor++; return refs[index] ||= { current: initial } },
    useEffect: effect => { effects.push(effect) },
    useMemo: fn => fn(),
    useCallback: fn => fn,
  }
  const module = { exports: {} }
  const source = ts.transpileModule(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true },
  }).outputText
  const exposed = (globals.__privateExports ?? []).map(name => {
    if (!/^[A-Za-z]+$/.test(name)) throw Error('Invalid test export')
    return `\nmodule.exports.${name} = ${name};`
  }).join('')
  vm.runInNewContext(source + exposed, {
    module, exports: module.exports,
    require: name => name === 'react' ? React : mocks[name] || (
      name.endsWith('/fetchActivity') ? { useFetchBusy: () => false, useFetchActivity: () => undefined, currentFetch: () => undefined, runFetch: (_, start) => start(() => {}) } :
      name === '@/lib/useBackgroundRepoTask' ? component('src/lib/useBackgroundRepoTask.ts', mocks, { __react: React }).exports :
      name === '@/stores/backgroundRepoTaskStore' ? { useBackgroundRepoTaskStore: store({repoPath:null}) } :
      name === '@/stores/mergeWindowStore' ? { useMergeWindowStore: store({task:null}) } :
      name === '@/stores/prReviewStore' ? { usePRReviewStore: store({ busy: false, request: null }) } :
      name === '@/stores/enginePluginStore' ? { useEnginePluginStore: store({ task: null, plan: null, outcome: null, openRequested: false }) } :
      name === '@/lib/useEnginePluginNotice' ? { useEnginePluginNotice() {}, markEnginePluginsSeen() {} } :
      name === '@/lib/useOpenPRs' ? { useOpenPRs: () => [], findBranchPR: () => null } :
      name === '@/components/ui/VirtualRows' ? { VirtualRows, useRowPin() {} } :
      name === 'react-dom' ? { createPortal: node => node } :
      name === '@/lib/blueprintKlee' ? { preloadKlee() {}, loadKlee: async () => ({}) } :
      // Scan logging only observes; services under test run without it.
      name === '../util/status-telemetry' ? { beginStatusScan: () => ({ started() {}, finish() {}, fail() {} }), noteWatcherFire() {}, flushStatusTelemetry() {}, statusScanPause: () => 0 } :
      // Permission behavior has real Git/LFS coverage in unlock-permissions;
      // other isolated service fixtures focus on cache recovery and routing.
      name === '../util/unlock-permissions' ? { prepareUnlockPermissions: async () => ({ gitArgs: [], apply: async () => {} }) } :
      // Logging only observes; tests that check it pass their own.
      name === './LogService' ? { logService: { info() {}, warn() {}, error() {} } } :
      name === '@/lib/blueprintNames' || name === './blueprintNames' ? component('src/lib/blueprintNames.ts', {}, globals).exports :
      name === '@/lib/blueprintChanges' ? blueprintChangeModule(globals) :
      name === './blueprintGraph' && file === 'src/lib/blueprintChanges.ts' ? component('src/lib/blueprintGraph.ts', {}, globals).exports :
      name === './unrealAssetReview' && file === 'src/lib/blueprintChanges.ts' ? component('src/lib/unrealAssetReview.ts', {}, globals).exports :
      name === './stateTreeReview' ? component('src/lib/stateTreeReview.ts', {}, globals).exports :
      // Performance settings: real defaults (Medium), so components and services behave as shipped.
      name === './PerformanceService' ? component('electron/services/PerformanceService.ts', {}, { ...globals, __privateExports: [] }).exports :
      name === '../util/performance' || name.endsWith('electron/util/performance') ? component('electron/util/performance.ts', {}, { ...globals, __privateExports: [] }).exports :
      name === '@/stores/performanceStore' ? { usePerformanceStore: store({ settings: component('electron/util/performance.ts', {}, { ...globals, __privateExports: [] }).exports.DEFAULT_PERFORMANCE }) } :
      name === '@/lib/pausedOperation' ? component('src/lib/pausedOperation.ts').exports :
      name === '@/lib/visiblePolling' ? component('src/lib/visiblePolling.ts', {}, { ...globals, __privateExports: [] }).exports :
      name.endsWith('/util/github-login') ? component('electron/util/github-login.ts').exports :
      name.endsWith('/electron/localizationTypes') ? component('electron/localizationTypes.ts').exports :
      ['../util/network', '../util/git-paths', '../util/json-store', '../util/external-actors', '@/lib/staging', '@/lib/branchTips'].includes(name)
        ? component(name === '@/lib/branchTips' ? 'src/lib/branchTips.ts' : name === '@/lib/staging' ? 'src/lib/staging.ts' : 'electron/util/' + name.split('/').pop() + '.ts', {}, globals).exports
        : name.startsWith('node:') || ['fs', 'path', 'crypto'].includes(name) ? require(name)
        : name === '@/lib/utils' ? { cn: (...args) => args.filter(Boolean).join(' ') } : new Proxy({}, { get: (_, key) => key })),
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    document: { addEventListener() {}, removeEventListener() {} },
    navigator: { clipboard: { writeText() {} } },
    localStorage: { getItem() { return null }, setItem() {}, removeItem() {} },
    window: { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} },
    ...globals,
  }, { filename: file })
  return {
    exports: module.exports, slots, effects,
    render(name, props) { cursor = 0; refCursor = 0; effects.length = 0; return module.exports[name](props) },
  }
}
const VirtualRows = Object.assign(({ count, getKey, size, measure, gap, paddingStart, paddingEnd, ...rest }, row) =>
  ({ type: 'div', props: { ...rest, children: Array.from({ length: count }, (_, index) => ({ type: 'row', key: getKey(index), props: { children: [row(index)] } })) } }), { __everyRow: true })
function find(tree, predicate) {
  if (!tree || typeof tree !== 'object') return null
  if (Array.isArray(tree)) { for (const child of tree) { const found = find(child, predicate); if (found) return found } }
  else { if (predicate(tree)) return tree; return find(tree.props?.children, predicate) }
  return null
}
const store = state => Object.assign(selector => selector ? selector(state) : state, { getState: () => state })
module.exports = { component, find, store }
