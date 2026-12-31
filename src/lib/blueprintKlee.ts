export interface BlueprintCamera { x: number; y: number; zoom: number }
export interface BlueprintArea { x: number; y: number; width: number; height: number }
export interface BlueprintHover { text: string; x: number; y: number }
export interface KleeCanvas {
  setCamera(camera: BlueprintCamera, notify?: boolean): void
  getCamera(): BlueprintCamera
  /** Show an area, or the whole graph, without enlarging past 100%. */
  fit(area?: BlueprintArea): void
  /** Center areas at a readable zoom; the first wins when they are too far apart. */
  reveal(areas: BlueprintArea[]): void
  bounds(): BlueprintArea
  nodeBounds(id: string): BlueprintArea | undefined
  select(id: string): void
  setChanges(changes: Record<string, string>): void
  setWireChanges(changes: Record<string, 'added' | 'removed' | 'modified'>): void
  destroy(): void
}
interface KleeModule {
  createKleeCanvas(canvas: HTMLCanvasElement, text: string, options: { titles?: Record<string, string>; camera?: BlueprintCamera; changes: Record<string, string>; wireChanges?: Record<string, 'added' | 'removed' | 'modified'>; onCamera(camera: BlueprintCamera): void; onSelect(id: string): void; onHover?(hover: BlueprintHover | null): void }): KleeCanvas
}
let loading: Promise<KleeModule> | undefined
// Start the shared import during asset IO. The canvas still reports failures
// through loadKlee; a speculative preload must never produce an unhandled error.
export function preloadKlee(): void { void loadKlee().catch(() => {}) }
export function loadKlee(): Promise<KleeModule> {
  if (!loading) {
    const url = new URL('blueprint/klee.js', document.baseURI).href
    loading = import(/* @vite-ignore */ url).catch(() => { loading = undefined; throw new Error('Graph renderer is unavailable. Build the Blueprint tools and restart the app.') })
  }
  return loading
}
