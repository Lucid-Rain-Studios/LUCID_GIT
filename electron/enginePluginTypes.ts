/** Engine plugin updates, shared by the main process and the renderer. */

export interface DriveZip {
  fileId: string
  name: string
  /** Subfolder path inside the shared folder; empty at its root. */
  folder: string
  modified: string
}

export interface PublishedPlugin {
  /** `.uplugin` file name without its extension: how Unreal identifies a plugin. */
  name: string
  friendlyName: string
  version: string
  /** Folder below Engine/Plugins/Marketplace, with forward slashes. */
  path: string
  /** SHA-256 over every file's path, size and SHA-256. */
  digest: string
}

export interface PublishedPackage {
  fileId: string
  name: string
  folder: string
  size: number
  /** SHA-256 of the zip's file index, which changes whenever the zip does. */
  indexSha256: string
  /** `major.minor`, or null when no plugin states one. */
  engineVersion: string | null
  publishedAt: string
  plugins: PublishedPlugin[]
  /** Plugins earlier versions of this package shipped and this one dropped. */
  retired: string[]
}

export interface EnginePluginConfig {
  version: 1
  folderUrl: string
  packages: PublishedPackage[]
  /** Whether Tools offers these plugins to the whole team. Missing means yes. */
  showInTools?: boolean
}

export interface EngineInfo {
  root: string
  version: string
}

export interface EnginePluginOverview {
  config: EnginePluginConfig | null
  engine: EngineInfo | null
  /** Why no engine could be used, when `engine` is null. */
  engineProblem: string | null
}

export type PluginPlanStatus = 'new' | 'update' | 'current' | 'retired' | 'blocked'

export interface PluginPlanItem {
  name: string
  friendlyName: string
  status: PluginPlanStatus
  installedVersion: string | null
  version: string | null
  /** Absolute folder the plugin is installed to; null for retired plugins. */
  target: string | null
  /** Absolute folders deleted when this item is applied. */
  removes: string[]
  downloadBytes: number
  installedBytes: number
  /** Whether Lucid Git installed the copy that is there now. */
  managed: boolean
  note: string | null
}

export interface EnginePluginPlan {
  fileId: string
  engine: EngineInfo
  /** Identifies exactly what was reviewed, so an install cannot do something else. */
  token: string
  items: PluginPlanItem[]
}

export interface PublishResult {
  package: PublishedPackage
  warnings: string[]
}

export interface EnginePluginInstallResult {
  installed: string[]
  removed: string[]
}

export interface EnginePluginProgress {
  /** `waiting`: everything is downloaded, but Unreal Editor has to close first. */
  phase: 'reading' | 'downloading' | 'waiting' | 'installing'
  doneBytes: number
  totalBytes: number
}
