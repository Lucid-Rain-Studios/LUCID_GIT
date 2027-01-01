import type { DriveZip, EngineInfo, EnginePluginConfig, EnginePluginInstallResult, EnginePluginOverview, EnginePluginPlan, EnginePluginProgress, PublishResult } from '../electron/enginePluginTypes'
import { useBackgroundRepoTaskStore } from '@/stores/backgroundRepoTaskStore'
import { useMergeWindowStore } from '@/stores/mergeWindowStore'
import { usePRReviewStore } from '@/stores/prReviewStore'
// Typed wrappers around window.lucidGit.*
import type { IndexDiagnosis, IndexRepairResult, IndexRecoveryBlockers, IndexLockRecoveryResult, RecoveryGitTask } from '../electron/indexRecoveryTypes'
import type { AnimationMeshes, AnimationMeshesRequest, AnimationRequest, AnimationReview, BlueprintRequest, BlueprintComparison, LevelMaterials, LevelMaterialsRequest, LevelOverview, LevelRequest, LevelShapes, MeshMaterials } from '../electron/blueprintTypes'
import { runFetch, type FetchActivity } from './lib/fetchActivity'
import { isCancellation } from '../electron/cancellation'
import { createBlueprintClient } from './lib/blueprintClient'
import { observeRepositoryDiagnostic } from './stores/repositoryIssueStore'
import type { PushLockCheck, PushLockOverride } from '../electron/pushTypes'
import type { PerformanceSettings } from '../electron/util/performance'
export type { PerformanceSettings, PreviewMode, ThumbnailMode, AnimationMode } from '../electron/util/performance'
export type { BlueprintRequest, BlueprintComparison, BlueprintDocument, BlueprintGraph, BlueprintNode, BlueprintPin, BlueprintSide } from '../electron/blueprintTypes'
export type { IndexDiagnosis, IndexRepairResult, IndexRecoveryBlockers, IndexLockRecoveryResult, RecoveryGitTask } from '../electron/indexRecoveryTypes'
// This file is the single source of truth for the renderer-side IPC contract.

// ── Domain types ─────────────────────────────────────────────────────────────

export interface DeviceFlowStart {
  deviceCode: string
  userCode: string
  verificationUri: string
  expiresIn: number
  interval: number
}

export interface UnlockTarget {
  filePath: string
  force?: boolean
  lockId?: string
}

export interface BulkUnlockResult {
  unlocked: string[]
  failed: Array<{ filePath: string; error: string }>
  locks?: Lock[]
  refreshError?: string
}

export interface Account {
  userId: string
  login: string
  name: string
  avatarUrl: string
}

export interface FileStatus {
  path: string
  originalPath?: string
  indexStatus: string
  workingStatus: string
  staged: boolean
}

export interface CommitEntry {
  hash: string
  parentHashes: string[]
  author: string
  email: string
  timestamp: number
  message: string
}

export interface ChangelogEntry {
  hash: string
  timestamp: number
  subject: string
  body: string
}

export interface ChangelogQuery {
  fromDate?: string
  toDate?: string
  fromCommit?: string
  toCommit?: string
  ref?: string
}

export interface CommitFileChange {
  status:   string   // 'M' | 'A' | 'D' | 'R' | 'C' | 'T'
  path:     string
  oldPath?: string   // only for renames/copies
}

export interface BranchInfo {
  name: string          // full short name: "main" or "origin/main"
  displayName: string   // name without remote prefix: always "main"
  current: boolean
  tipHash?: string     // commit ID from the same for-each-ref snapshot
  upstream?: string
  ahead: number
  behind: number
  isRemote: boolean
  remoteName?: string
  hasLocal?: boolean    // remote branches: true if a local tracking branch exists
}

export interface ContributorInfo {
  branch: string
  lastContributor: { name: string; email: string }
  lastEditedAt: string   // ISO date string
  lastCommitMessage: string
  sizeBytes: number
}

/**
 * A cherry-pick, revert or rebase that stopped and waits for the user.
 * In all three, Git's "ours" is what HEAD has and "theirs" is the incoming
 * side. During a rebase HEAD is the updated base, so the user's own commit is "theirs".
 */
export interface PausedOperation {
  kind: 'cherry-pick' | 'revert' | 'rebase'
  /** Commit being applied; null when only later commits of a series are waiting. */
  head: string | null
  subject: string
  branch: string
  /** Commits still to apply after this one. */
  remaining: number
  unresolvedFiles: string[]
}

export interface ConflictPreviewFile {
  path: string
  type: 'text' | 'binary' | 'ue-asset'
  conflictType: 'content' | 'binary' | 'delete-modify'
  ours: ContributorInfo
  theirs: ContributorInfo
  /**
   * True when this file was modified on both sides but git auto-resolved it
   * during the merge (typically a binary/LFS file with a `merge=ours` driver).
   * The UI still surfaces it so the user can review/override the silent pick.
   */
  autoResolved?: boolean
}

export interface PotentialMergeConflictBranch {
  branch: string
  isRemote: boolean
  files: string[]
  conflictCount: number
}

export interface PotentialMergeConflictReport {
  checkedAt: number
  mode: 'lightweight' | 'deep'
  changedFiles: string[]
  branchesChecked: number
  branchesWithConflicts: PotentialMergeConflictBranch[]
}


export interface MergeConflictText {
  ours: string
  theirs: string
}

export interface SyncStatus {
  /** Whether origin has this branch's own ref, independently of an inherited upstream. */
  hasPublishedBranch?: boolean
  ahead: number
  behind: number
  remoteName: string
  remoteBranch: string
  hasUpstream: boolean
}

export interface Lock {
  id: string
  path: string
  owner: { name: string; login: string }
  lockedAt: string   // ISO date string
  isGhost?: boolean  // true when the file no longer exists on disk
  // Set on synthetic locks predicted from an open PR. There is no LFS lock behind these.
  prOverlay?: { number: number; author: string; htmlUrl: string }
}

export interface LFSStatus {
  tracked: string[]
  untracked: string[]
  objects: number
  totalBytes: number
}

export interface LfsLockCacheFile {
  path: string
  sizeBytes: number
  exists: boolean
  integrity: 'ok' | 'missing' | 'empty' | 'stale' | 'corrupt' | 'unknown'
  error?: string
}

export interface LfsLocksMaintenanceResult {
  lockCacheFiles: LfsLockCacheFile[]
  deletedLockCacheFiles: string[]
  verifyExitCode: number
  verifyOutput: string
  verifyError: string
  usedVerify: boolean
  lockCount: number | null
  hasErrors: boolean
  summary: string
}

export interface SizeBreakdown {
  totalBytes: number
  objectsBytes: number
  packsBytes: number
  lfsCacheBytes: number
  logsBytes: number
  /** True when the LFS/logs walk hit its time budget and the byte totals are a
   *  lower bound (large UE LFS caches can't be fully scanned in time). */
  approximate?: boolean
}

export interface CleanupResult {
  beforeBytes: number
  afterBytes: number
  savedBytes: number
}

export interface LockChange {
  path: string
  ownerLogin: string
  ownerName: string
}

export interface AppNotification {
  id: number
  type: string
  title: string
  body: string
  repoPath: string
  createdAt: string  // ISO date string
  read: boolean
  meta?: Record<string, unknown>  // structured payload for pr-merged / pr-closed
  /** Every lock behind a summarized 'lock' event. Sent live only, never saved. */
  lockChanges?: LockChange[]
}

export interface PRMonitorMergedInfo {
  prNumber: number
  title: string
  htmlUrl: string
  availableToUnlock: string[]
  containsLocalChanges: string[]
}

export interface PRMonitorDeniedInfo {
  prNumber: number
  title: string
  htmlUrl: string
}

export interface PRMonitorStatus {
  pending: number
  merged:  PRMonitorMergedInfo[]
  denied:  PRMonitorDeniedInfo[]
  mergedToMain: { availableToUnlock: string[]; containsLocalChanges: string[] } | null
}

export interface RepoSearchResult {
  commits:  { hash: string; subject: string; author: string }[]
  branches: string[]
  files:    string[]
}

export interface WebhookConfig {
  url: string
  enabled: boolean
  events: {
    fileLocked: boolean
    fileUnlocked: boolean
    mergeConflictDetected: boolean
    pushToMain: boolean
    branchCreated: boolean
    forceUnlock: boolean
    largeFileWarning: boolean
    fatalError: boolean
    cleanupCompleted: boolean
    branchDeleted: boolean
  }
  mentionRoles?: string[]
  quietHours?: { start: string; end: string }
}

export interface UEProject {
  engineAssociation?: string
  name: string
  uprojectPath: string
  engineVersion: string
}

export interface HookInfo {
  name: string
  enabled: boolean
  isBuiltin: boolean
  scriptPreview: string
}

export interface HookRunResult {
  exists: boolean
  exitCode: number
  output: string
  durationMs: number
}

export interface BuiltinDef {
  id: string
  hookName: string
  description: string
  script: string
}

export interface UESetupStatus {
  hasGitattributes: boolean
  hasUeGitattributes: boolean
  hasGitignore: boolean
  hasUeGitignore: boolean
}

export interface UEPluginStatus {
  installed: boolean
  location: 'project' | 'engine' | null
  pluginFolder: string | null
}

export interface UEConfigStatus {
  editorConfigExists: boolean
  editorConfigHasSccSettings: boolean
  editorConfigHasCheckoutSettings: boolean
  engineConfigExists: boolean
  engineConfigHasSkipCheck: boolean
}

export interface GitIdentity {
  name: string
  email: string
}

export interface OperationStep {
  id: string
  label: string
  status: 'pending' | 'running' | 'done' | 'error'
  progress?: number
  overallProgress?: number
  current?: number
  total?: number
  detail?: string
  duration?: number
}

export interface StashEntry {
  index:   number
  ref:     string
  hash:    string
  baseHash: string
  untrackedHash?: string
  message: string
  branch:  string
  date:    string
}

export interface DiffContent {
  oldContent: string
  newContent: string
  isBinary: boolean
  language: string
}

export interface BlameEntry {
  hash:      string
  author:    string
  timestamp: number   // Unix ms
  summary:   string
  lineNo:    number
  line:      string
}

// ── Asset diff (Phase 17) ─────────────────────────────────────────────────────

export type AssetType = 'texture' | 'audio' | 'video' | 'level' | 'generic-ue' | 'binary'

export interface AssetPreviewData {
  previewPath: string | null   // absolute path to cached PNG preview
  sizeBytes: number
  width?: number
  height?: number
  format?: string
}

export type AssetDelta =
  | { kind: 'texture'
      sizeDelta: number
      widthBefore: number; heightBefore: number
      widthAfter: number;  heightAfter: number
      formatBefore: string; formatAfter: string }
  | { kind: 'metadata'
      before: Record<string, string>
      after:  Record<string, string> }
  | { kind: 'unavailable'; reason: string }

export interface AssetDiffResult {
  assetType: AssetType
  left:  AssetPreviewData
  right: AssetPreviewData
  delta: AssetDelta
  cacheKey: string
  ueAvailable: boolean
  fallbackReason: string | null
}

export interface UpdateInfo {
  version: string
  releaseDate: string
  releaseNotes?: string
}

export interface UpdateCheckResult {
  available: boolean
  version: string | null
  source: 'dev' | 'release' | 'unavailable'
}

export type DesktopNotificationEvent =
  | 'appUpdate'
  | 'prResolved'
  | 'forceUnlock'
  | 'operationComplete'
  | 'fatalError'
  | 'conflictForecast'
  | 'lockOnDirtyFile'

export interface DesktopNotificationEvents {
  appUpdate:         boolean
  prResolved:        boolean
  forceUnlock:       boolean
  operationComplete: boolean
  fatalError:        boolean
  conflictForecast:  boolean
  lockOnDirtyFile:   boolean
}

export interface DesktopNotifyRequest {
  event: DesktopNotificationEvent
  title: string
  body:  string
  urgent?: boolean
}

/**
 * Visibility mode for an optional feature area (Unreal, LFS).
 *  - 'auto': show only when the open repo actually uses the feature
 *  - 'show': always show, even on plain repos
 *  - 'hide': always hide, even when the repo uses the feature
 */
export type FeatureVisibility = 'auto' | 'show' | 'hide'

export interface FeatureVisibilitySettings {
  unreal: FeatureVisibility
  lfs:    FeatureVisibility
}

export interface AppSettings {
  autoFetchIntervalMinutes: number
  updateCheckIntervalMinutes: number
  defaultCloneDepth: number
  largeFileWarnMB: number
  scheduledCleanup: {
    enabled: boolean
    frequencyDays: number
    includeGc: boolean
    includePruneLfs: boolean
  }
  // Appearance
  fontFamily: string
  fontSize: number
  uiDensity: 'compact' | 'normal' | 'relaxed'
  theme: 'dark' | 'darker' | 'midnight' | 'dracula' | 'nord' | 'catppuccin' | 'tokyo-night' | 'ocean' | 'forest' | 'rose-pine' | 'monokai'
  codeFontFamily?: string
  fontWeight?: 300 | 400 | 500 | 600
  borderRadius?: 'sharp' | 'default' | 'rounded' | 'pill'
  accentColor?: string
  defaultBranchName?: string
  desktopNotificationEvents?: DesktopNotificationEvents
  featureVisibility?: FeatureVisibilitySettings
  /** Background work and preview limits. */
  performance?: PerformanceSettings
  /** Terminal id from listTerminals(), or 'auto' to use the first installed one. */
  preferredTerminal?: string
  /** Scan only files Windows reported as changed. */
  fastRefresh?: boolean
}

/** A terminal emulator Lucid Git can launch, and whether it's installed. */
export interface TerminalProfile {
  id: string
  label: string
  available: boolean
  path?: string
}

export interface TeamConfig {
  lfsPatterns: string[]
  webhookEvents: Record<string, boolean>
  hookIds: string[]
  largeFileWarnMB?: number
}

export interface BranchActivity {
  ref: string
  author: string
  email: string
  date: string
  message: string
}

/** One branch measured against the integration branch it will merge into. */
export interface BranchHealth {
  name: string
  displayName: string
  isRemote: boolean
  /** Commits this branch has that the base does not. 0 means already merged. */
  ahead: number
  /** Commits on the base this branch has not picked up — how stale it is. */
  behind: number
  conflicts: string[]
  status: 'clean' | 'conflicted' | 'merged' | 'skipped' | 'error'
  lastCommitAt?: string
  lastAuthor?: string
}

export interface BranchHealthReport {
  base: string
  branches: BranchHealth[]
  checked: number
  skipped: number
}

export interface PresenceEntry {
  status?: 'active' | 'away' | 'offline'
  login: string
  name: string
  branch: string
  modifiedCount: number
  modifiedFiles: string[]
  lastSeen: string
  lastPush?: string
}


export interface FirebasePresenceConfig {
  enabled: boolean
  apiKey: string
  authDomain: string
  projectId: string
  databaseURL: string
  workspaceId: string
}

export interface FirebasePresenceTest {
  uid: string
  canRead: boolean
  canPublish: boolean
  message: string
}

export interface PresenceFile {
  source?: 'local' | 'firebase'
  version: number
  entries: Record<string, PresenceEntry>
}

// ── Lock Heatmap & Conflict Forecasting (Phase 19) ───────────────────────────

export interface HeatmapNode {
  name: string
  path: string
  score: number
  value: number
  lockCount: number
  conflictCount: number
  uniqueContributors: number
  meanDurationMs: number
  children?: HeatmapNode[]
}

export interface HeatmapTimelineEntry {
  id: number
  timestamp: number
  eventType: string
  actor: string
  durationMs: number
  source: 'lock' | 'conflict'
}

export interface ForecastConflict {
  filePath: string
  remoteBranch: string
  remoteLastCommit: string
  remoteLastAuthor: string
  remoteLastMessage: string
  severity: 'high' | 'medium' | 'low'
}

export interface ForecastStatus {
  error?: string | null
  repoPath: string
  enabled: boolean
  lastPolledAt: number | null
  intervalMinutes: number
  conflicts: ForecastConflict[]
}

// ── Dependency-Aware Blame (Phase 18) ─────────────────────────────────────────

export interface DepNodeInfo {
  packageName: string
  filePath: string
  assetClass: string
  hardRefs: string[]
  softRefs: string[]
}

export interface DepCommit {
  hash: string
  author: string
  email: string
  timestamp: number
  message: string
  churnCount: number
}

export interface DepBlameEntry {
  filePath: string
  packageName: string
  assetClass: string
  hopDistance: number
  recentCommits: DepCommit[]
}

export interface SuspectEntry {
  hash: string
  author: string
  email: string
  timestamp: number
  message: string
  score: number
  reasons: string[]
  filePath: string
}

export interface DepBlameResult {
  target: DepBlameEntry
  dependencies: DepBlameEntry[]
  suspects: SuspectEntry[]
}

export interface DepGraphStatus {
  cacheKey: string
  nodeCount: number
  edgeCount: number
  builtAt: number
}

export interface DepRefResult {
  packageName: string
  referencedBy: DepNodeInfo[]
}

// ── Branch diff ───────────────────────────────────────────────────────────────

export interface BranchDiffCommit {
  hash: string
  message: string
  author: string
  date: string
}

export interface BranchDiffFile {
  path: string
  oldPath?: string
  status: 'A' | 'M' | 'D' | 'R' | 'C'
  additions: number
  deletions: number
}

export interface BranchDiffSummary {
  aheadCommits:  BranchDiffCommit[]
  behindCommits: BranchDiffCommit[]
  files:         BranchDiffFile[]
  totalAdditions: number
  totalDeletions: number
}

// ── GitHub Pull Requests ──────────────────────────────────────────────────────

export interface PullRequest {
  headSha: string
  baseSha: string
  number: number
  title: string
  htmlUrl: string
  author: string
  headBranch: string
  headRepo: string | null
  /** Comes from another repository. The app never merges these. */
  fromFork?: boolean
  baseBranch: string
  draft: boolean
  createdAt: string
  updatedAt: string
}

export interface PullRequestDetails {
  number: number
  htmlUrl: string
  title: string
  body: string
  baseBranch: string
  state: 'open' | 'closed'
}

export interface GitHubRepo {
  fullName: string
  name: string
  owner: string
  private: boolean
  cloneUrl: string
  description: string | null
  updatedAt: string
}

// ── Permissions (Phase 20) ────────────────────────────────────────────────────

export type RepoPermission = 'admin' | 'write' | 'read'

// ── API surface type ──────────────────────────────────────────────────────────

export interface LucidGitAPI {
  openMergeWindow: (context: import('../electron/mergeWindowTypes').MergeWindowContext) => Promise<void>
  mergeWindowContext: () => Promise<import('../electron/mergeWindowTypes').MergeWindowContext>
  reportMergeWindowProgress: (progress: import('../electron/mergeWindowTypes').MergeWindowProgress | null, hide?: boolean) => Promise<void>
  showMergeWindow: () => Promise<void>
  onMergeWindowProgress: (cb: (progress: import('../electron/mergeWindowTypes').MergeWindowProgress | null, context: import('../electron/mergeWindowTypes').MergeWindowContext) => void) => () => void
  reportMergeWindowOperation: (operation: import('../electron/mergeWindowTypes').MergeWindowOperation) => Promise<void>
  onMergeWindowOperation: (cb: (operation: import('../electron/mergeWindowTypes').MergeWindowOperation | null) => void) => () => void
  closeMergeWindow: () => Promise<void>
  onMergeWindowCloseRequest: (cb: () => void) => () => void
  onMergeWindowClosed: (cb: (repoPath: string) => void) => () => void
  // OS dialogs + shell
  openDirectory:  () => Promise<string | null>
  openFile:       (defaultPath?: string) => Promise<string | null>
  openExternal:   (url: string) => Promise<void>
  showInFolder:   (fullPath: string, relativePath?: string) => Promise<void>
  openPath:       (fullPath: string, relativePath?: string) => Promise<void>
  openTerminal:   (cwd?: string, terminalId?: string) => Promise<void>
  listTerminals:  () => Promise<TerminalProfile[]>

  // Auth
  cancelDeviceFlow: (code?: string) => Promise<void>
  startDeviceFlow: () => Promise<DeviceFlowStart>
  pollDeviceFlow: (deviceCode: string) => Promise<{ token: string; userId: string } | null>
  listAccounts: () => Promise<{ accounts: Account[]; currentAccountId: string | null }>
  logout: (userId: string) => Promise<void>
  setCurrentAccount: (userId: string) => Promise<void>

  // Permissions — Phase 20
  fetchRepoPermission: (repoPath: string) => Promise<RepoPermission>
  getRepoPermission: (repoPath: string) => Promise<RepoPermission | null>

  // Git core
  isRepo: (repoPath: string) => Promise<boolean>
  repoRoot: (repoPath: string) => Promise<string>
  clone: (args: { url: string; dir: string; depth?: number }) => Promise<void>
  status: (repoPath: string, panel?: boolean, background?: boolean) => Promise<FileStatus[]>
  diagnoseIndex: (repoPath: string) => Promise<IndexDiagnosis>
  repairIndex: (repoPath: string, token: string) => Promise<IndexRepairResult>
  undoIndexRepair: (repoPath: string, id: string) => Promise<void>
  checkIndexBlockers: (repoPath: string) => Promise<IndexRecoveryBlockers>
  stopIndexTasks: (repoPath: string, tasks: Array<Pick<RecoveryGitTask, 'pid' | 'startedAt'>>, confirmed: boolean) => Promise<number>
  recoverIndexLock: (repoPath: string, token: string, confirmed: boolean) => Promise<IndexLockRecoveryResult>
  currentBranch: (repoPath: string) => Promise<string>
  stage: (repoPath: string, paths: string[]) => Promise<void>
  unstage: (repoPath: string, paths: string[]) => Promise<void>
  commit: (repoPath: string, message: string, noVerify?: boolean) => Promise<void>
  push: (repoPath: string, force?: boolean, lockOverride?: PushLockOverride) => Promise<void>
  pushLockCheck: (repoPath: string) => Promise<PushLockCheck>
  pull: (repoPath: string) => Promise<void>
  fetch: (repoPath: string, background?: boolean, activity?: (data: FetchActivity) => void) => Promise<void>
  log: (repoPath: string, args?: { limit?: number; all?: boolean; filePath?: string; refs?: string[]; since?: string; until?: string }) => Promise<CommitEntry[]>
  changelog: (repoPath: string, query: ChangelogQuery) => Promise<ChangelogEntry[]>
  commitFiles: (repoPath: string, hash: string) => Promise<CommitFileChange[]>
  branchList:    (repoPath: string) => Promise<BranchInfo[]>
  createBranch:  (repoPath: string, name: string, from?: string) => Promise<void>
  renameBranch:  (repoPath: string, oldName: string, newName: string) => Promise<void>
  deleteBranch:        (repoPath: string, name: string, force: boolean) => Promise<void>
  deleteRemoteBranch:  (repoPath: string, remoteName: string, branch: string) => Promise<void>
  getRemoteUrl:  (repoPath: string) => Promise<string | null>
  getSyncStatus: (repoPath: string) => Promise<SyncStatus>
  updateFromMain:(repoPath: string) => Promise<void>
  mergeOverlapFiles:(repoPath: string, mergeRef: string) => Promise<string[]>
  updateFromMainConflicts:(repoPath: string) => Promise<string[]>
  diff:           (repoPath: string, filePath: string, staged: boolean) => Promise<DiffContent>
  discard:        (repoPath: string, paths: string[], isUntracked: boolean) => Promise<void>
  discardAll:     (repoPath: string) => Promise<void>
  addToGitignore: (repoPath: string, pattern: string) => Promise<void>
  stashList:      (repoPath: string) => Promise<StashEntry[]>
  stashSave:      (repoPath: string, message?: string, paths?: string[], stagedOnly?: boolean) => Promise<void>
  stashPop:       (repoPath: string, ref: string) => Promise<void>
  stashApply:     (repoPath: string, ref: string) => Promise<void>
  stashDrop:      (repoPath: string, ref: string) => Promise<void>
  stashShowFiles: (repoPath: string, ref: string) => Promise<Array<CommitFileChange & { untracked?: boolean }>>
  stashFileDiff:  (repoPath: string, ref: string, filePath: string) => Promise<DiffContent>
  commitAmend:    (repoPath: string, message: string, noVerify?: boolean) => Promise<void>
  lastCommitMessage: (repoPath: string) => Promise<string | null>
  commitMessage:  (repoPath: string, hash: string) => Promise<string | null>
  isHeadPushed:   (repoPath: string) => Promise<boolean>
  diffRaw:        (repoPath: string, filePath: string, staged: boolean) => Promise<string>
  applyPatch:     (repoPath: string, patch: string, reverse?: boolean) => Promise<void>
  checkout: (repoPath: string, branch: string) => Promise<void>
  branchDiff: (repoPath: string, base: string, compare: string) => Promise<BranchDiffSummary>
  mergePreview: (repoPath: string, targetBranch: string, baseBranch?: string) => Promise<ConflictPreviewFile[]>
  potentialMergeConflicts: (repoPath: string, mode: 'lightweight' | 'deep') => Promise<PotentialMergeConflictReport>
  merge: (repoPath: string, targetBranch: string) => Promise<void>
  mergeGetConflictText: (repoPath: string, filePath: string) => Promise<MergeConflictText>
  mergeResolveText: (repoPath: string, filePath: string, choice: 'ours' | 'theirs') => Promise<void>
  mergeContinue: (repoPath: string, targetBranch: string) => Promise<void>
  mergeAbort: (repoPath: string) => Promise<void>
  /** Abort a blocked Update from main and run it once more. Rejects if the merge did not come from an update. */
  mergeAbortRetryUpdate: (repoPath: string) => Promise<void>
  mergeInProgress: (repoPath: string) => Promise<{
    /**
     * 'merge' when MERGE_HEAD exists and the merge can be concluded or aborted.
     * 'conflict' when the working tree has unmerged files but no merge to
     * finish — what `git stash apply` leaves behind. Same resolution per file,
     * but nothing to commit and nothing to abort.
     */
    kind: 'merge' | 'conflict'
    mergeHead: string | null
    mergedBranch: string
    unresolvedFiles: string[]
    blockingReason?: string
    /** Set when the blocked merge came from Update from main and can be aborted and re-run in one step. */
    retryOperation?: 'update-from-main'
    conflicts: ConflictPreviewFile[]
  } | null>

  // Locks
  listLocks: (repoPath: string) => Promise<Lock[]>
  lockFile: (repoPath: string, filePath: string) => Promise<Lock>
  unlockFile: (repoPath: string, filePath: string, force?: boolean, lockId?: string) => Promise<void>
  unlockFiles: (repoPath: string, targets: UnlockTarget[]) => Promise<BulkUnlockResult>
  watchLock: (repoPath: string, filePath: string) => Promise<void>
  startLockPolling: (repoPath: string) => Promise<void>
  stopLockPolling: (repoPath: string) => Promise<void>
  clearLockCache: (repoPath: string) => Promise<Lock[]>
  lockFolder: (repoPath: string, folderPath: string) => Promise<{ locked: number; skipped: number; failed: number }>
  unlockFolderMine: (repoPath: string, folderPath: string) => Promise<{ unlocked: number; failed: number }>

  // LFS
  lfsSummary:   (repoPath: string, detectionOnly?: boolean) => Promise<{ inUse: boolean; untracked: string[] }>
  lfsStatus:    (repoPath: string, force?: boolean) => Promise<LFSStatus>
  lfsRestore:   (repoPath: string, download?: boolean) => Promise<{ restored: number; remaining: number; remainingBytes: number }>
  lfsTrack:     (repoPath: string, patterns: string[]) => Promise<void>
  lfsUntrack:   (repoPath: string, pattern: string) => Promise<void>
  lfsMigrate:   (repoPath: string, patterns: string[]) => Promise<void>
  lfsAutodetect:(repoPath: string) => Promise<string[]>
  lfsLocksCheck: (repoPath: string) => Promise<LfsLocksMaintenanceResult>
  lfsLocksRepair: (repoPath: string) => Promise<LfsLocksMaintenanceResult>

  // Cleanup
  cleanupSize: (repoPath: string) => Promise<SizeBreakdown>
  cleanupGc: (repoPath: string, aggressive?: boolean) => Promise<CleanupResult>
  cleanupPruneLfs: (repoPath: string) => Promise<void>
  cleanupShallow: (repoPath: string, depth: number) => Promise<void>
  cleanupUnshallow: (repoPath: string) => Promise<void>

  // Notifications + webhooks
  notificationList: (repoPath: string) => Promise<AppNotification[]>
  notificationMarkRead: (id: number | number[]) => Promise<void>
  notificationClearAll: () => Promise<void>
  notifyDesktop: (request: DesktopNotifyRequest) => Promise<void>
  webhookTest: (url: string) => Promise<boolean>
  webhookLoad: (repoPath: string) => Promise<WebhookConfig | null>
  webhookSave: (repoPath: string, config: WebhookConfig) => Promise<void>

  // Auto-updater
  updateCheck: () => Promise<UpdateCheckResult>
  updateDownload: () => Promise<void>
  updateInstall: () => Promise<void>
  onUpdateReady: (cb: () => void) => () => void
  onUpdateError: (cb: (message: string) => void) => () => void

  // Auto-fix helpers
  rebaseAbort: (repoPath: string) => Promise<void>
  setUpstream: (repoPath: string, branch: string) => Promise<void>
  setGitConfig: (repoPath: string, key: string, value: string) => Promise<void>
  /** Add this repo to git's global safe.directory list; reports whether it now opens. */
  trustRepoDirectory: (repoPath: string) => Promise<{ trusted: boolean; alreadyTrusted: boolean; value: string }>
  getGitConfig: (repoPath: string, key: string) => Promise<string | null>

  // Hooks
  hookList: (repoPath: string) => Promise<HookInfo[]>
  hookEnable: (repoPath: string, name: string) => Promise<void>
  hookDisable: (repoPath: string, name: string) => Promise<void>
  hookBuiltins: () => Promise<BuiltinDef[]>
  hookInstallBuiltin: (repoPath: string, id: string) => Promise<void>
  hookRunPreCommit: (repoPath: string) => Promise<HookRunResult>

  // Unreal
  ueDetect: (repoPath: string) => Promise<UEProject | null>
  ueOpenInEditor: (repoPath: string, filePath: string) => Promise<void>
  ueSetupStatus: (repoPath: string) => Promise<UESetupStatus>
  ueTemplates: () => Promise<{ gitattributes: string; gitignore: string }>
  ueWriteGitattributes: (repoPath: string) => Promise<void>
  ueWriteGitignore: (repoPath: string) => Promise<void>
  uePakSize: (repoPath: string, stagedPaths: string[]) => Promise<number>
  uePluginStatus: (repoPath: string) => Promise<UEPluginStatus>
  ueConfigStatus: (repoPath: string) => Promise<UEConfigStatus>
  ueWriteEditorConfig: (repoPath: string) => Promise<void>
  ueWriteEngineConfig: (repoPath: string) => Promise<void>
  uePluginsOverview: (repoPath: string) => Promise<EnginePluginOverview>
  uePluginsOffered: (repoPath: string) => Promise<string | null>
  uePluginsSaveFolder: (repoPath: string, folderUrl: string) => Promise<EnginePluginConfig>
  uePluginsListZips: (repoPath: string) => Promise<DriveZip[]>
  uePluginsShowInTools: (repoPath: string, show: boolean) => Promise<EnginePluginConfig>
  uePluginsPublish: (repoPath: string, fileId: string) => Promise<PublishResult>
  /** Asks for the engine folder; null when the user cancels. */
  uePluginsChooseEngine: (repoPath: string) => Promise<EngineInfo | null>
  uePluginsCheck: (repoPath: string, fileId: string) => Promise<EnginePluginPlan>
  uePluginsInstall: (repoPath: string, request: { fileId: string; token: string; names: string[] }) => Promise<EnginePluginInstallResult>
  uePluginsCancel: () => Promise<void>

  // Git identity + locking config
  gitGetIdentity: (repoPath: string) => Promise<GitIdentity>
  gitLinkIdentity: (repoPath: string, login: string, name: string) => Promise<void>
  getGlobalGitIdentity: () => Promise<GitIdentity>
  setGlobalGitIdentity: (name: string, email: string) => Promise<void>
  openGlobalGitConfig: () => Promise<void>

  // App Settings
  settingsGet: () => Promise<AppSettings>
  settingsSave: (settings: Partial<AppSettings>) => Promise<void>

  // Team Config
  teamConfigLoad: (repoPath: string) => Promise<TeamConfig | null>
  teamConfigSave: (repoPath: string, config: TeamConfig) => Promise<void>
  teamConfigApply: (repoPath: string, config: TeamConfig) => Promise<void>

  // Git Tools
  gitRestoreFile: (repoPath: string, filePath: string, fromHash: string) => Promise<void>
  /** Several commits run as one series, in the given order, that can be continued or aborted as a whole. */
  gitRevert: (repoPath: string, hashes: string | string[], noCommit: boolean) => Promise<void>
  gitCherryPick: (repoPath: string, hashes: string | string[], noCommit?: boolean) => Promise<void>
  /** The cherry-pick, revert or rebase waiting for the user. Without details it only reads a few marker files. */
  pausedOperation: (repoPath: string, includeConflictDetails?: boolean) => Promise<(PausedOperation & { conflicts: ConflictPreviewFile[] }) | null>
  /** Resolves with the operation again when it stopped at a later commit. */
  pausedOperationContinue: (repoPath: string) => Promise<PausedOperation | null>
  pausedOperationAbort: (repoPath: string) => Promise<void>
  getIndexLockInfo: (repoPath: string) => Promise<{ path: string; ageSeconds: number; mtimeMs: number } | null>
  removeIndexLock: (repoPath: string) => Promise<boolean>
  aheadFilePaths: (repoPath: string) => Promise<string[]>
  gitResetTo: (repoPath: string, hash: string, mode: 'soft' | 'mixed' | 'hard', expectedHead?: string) => Promise<void>
  gitLsFiles: (repoPath: string) => Promise<string[]>
  gitFileLog: (repoPath: string, filePath: string, limit?: number) => Promise<CommitEntry[]>
  gitBranchActivity: (repoPath: string) => Promise<BranchActivity[]>
  /** Drift + real merge outcome for every branch, measured against the default branch. */
  branchHealth: (repoPath: string, options?: { base?: string; maxChecks?: number }) => Promise<BranchHealthReport>
  gitDefaultBranch: (repoPath: string) => Promise<string>
  gitBlame: (repoPath: string, filePath: string, rev: string) => Promise<BlameEntry[]>
  gitCommitFileDiff: (repoPath: string, filePath: string, hash: string, baseHash?: string, oldPath?: string) => Promise<DiffContent>

  // Asset diff previews — Phase 17
  assetDiffPreview: (repoPath: string, filePath: string, leftRef: string, rightRef: string, editorBinaryOverride?: string) => Promise<AssetDiffResult>
  blueprintCompare: (repoPath: string, request: BlueprintRequest) => Promise<BlueprintComparison>
  blueprintCancel: (requestId: string) => Promise<void>
  blueprintStamp: (repoPath: string, request: Pick<BlueprintRequest, 'filePath' | 'oldPath' | 'leftRef' | 'rightRef'>) => Promise<string>
  levelOverview: (repoPath: string, request: LevelRequest) => Promise<LevelOverview>
  levelMaterials: (repoPath: string, request: LevelMaterialsRequest) => Promise<LevelMaterials>
  levelShapes: (repoPath: string, filePath: string, packages: string[], limits: number[]) => Promise<LevelShapes>
  animationReview: (repoPath: string, request: AnimationRequest) => Promise<AnimationReview>
  animationMeshes: (repoPath: string, request: AnimationMeshesRequest) => Promise<AnimationMeshes>
  meshMaterials: (repoPath: string, filePath: string, packages: string[], size?: number) => Promise<MeshMaterials>
  nativeSceneRead: (key: string) => Promise<Uint8Array>
  assetRenderThumbnail: (repoPath: string, filePath: string, ref: string) => Promise<string | null>
  assetExtractMetadata: (repoPath: string, filePath: string, ref: string) => Promise<Record<string, string>>
  localizationPreview: (repoPath: string, filePath: string, ref: string) => Promise<import('../electron/localizationTypes').LocalizationDocument>

  // File-system watcher
  watchStatusChanges: (repoPath: string) => Promise<void>
  unwatchStatusChanges: (repoPath: string) => Promise<void>

  // Presence
  presenceConfigLoad: (repoPath: string) => Promise<FirebasePresenceConfig | null>
  presenceConfigSave: (repoPath: string, config: FirebasePresenceConfig) => Promise<void>
  presenceConfigTest: (repoPath: string, config: FirebasePresenceConfig) => Promise<FirebasePresenceTest>
  presenceRead: (repoPath: string) => Promise<PresenceFile>
  presenceUpdate: (repoPath: string, login: string, entry: PresenceEntry) => Promise<void>

  // Lock Heatmap & Conflict Forecasting — Phase 19
  heatmapCompute: (repoPath: string, timeWindowDays: number, groupBy: 'folder' | 'type') => Promise<HeatmapNode>
  heatmapTimeline: (repoPath: string, filePath: string, timeWindowDays: number) => Promise<HeatmapTimelineEntry[]>
  heatmapTop: (repoPath: string, timeWindowDays: number, limit?: number) => Promise<HeatmapNode[]>
  forecastStart: (repoPath: string, intervalMinutes?: number) => Promise<ForecastStatus>
  forecastStop: (repoPath: string) => Promise<void>
  forecastStatus: (repoPath: string) => Promise<ForecastStatus | null>
  forecastPause: () => Promise<void>
  forecastResume: () => Promise<void>
  onForecastConflict: (cb: (status: ForecastStatus) => void) => () => void

  // Dependency-Aware Blame — Phase 18
  depBuildGraph: (repoPath: string) => Promise<DepGraphStatus>
  depGraphStatus: (repoPath: string) => Promise<DepGraphStatus | null>
  depBlameAsset: (repoPath: string, filePath: string) => Promise<DepBlameResult>
  depLookupReferences: (repoPath: string, packageName: string) => Promise<DepRefResult>
  depRefreshCache: (repoPath: string) => Promise<void>

  // GitHub API
  githubCreatePR: (args: { owner: string; repo: string; head: string; base: string; title: string; body: string; draft: boolean }) => Promise<{ number: number; htmlUrl: string; title: string }>
  githubComparePR: (args: { owner: string; repo: string; head: string; base: string }) => Promise<BranchDiffCommit[]>
  publishPRBranch: (repoPath: string, branch: string, remoteUrl: string) => Promise<void>
  githubGetPR: (args: { owner: string; repo: string; prNumber: number }) => Promise<PullRequestDetails>
  githubUpdatePR: (args: { owner: string; repo: string; prNumber: number; title?: string; body?: string; base?: string }) => Promise<{ number: number; htmlUrl: string; title: string }>
  githubListPRs:  (args: { owner: string; repo: string }) => Promise<PullRequest[]>
  githubPrFiles:  (args: { owner: string; repo: string; prNumber: number; expectedSha?: string }) => Promise<string[]>
  githubMergePR:  (args: { owner: string; repo: string; prNumber: number; repoPath: string; expectedSha: string }) => Promise<void>
  githubClosePR:  (args: { owner: string; repo: string; prNumber: number }) => Promise<void>
  githubListRepos: () => Promise<GitHubRepo[]>

  // PR Monitor
  prMonitorStart:  (repoPath: string) => Promise<void>
  prMonitorStop:   (repoPath: string) => Promise<void>
  prMonitorRecord: (repoPath: string, prNumber: number, owner: string, repo: string, lockedFiles: string[], title: string) => Promise<void>
  prMonitorCheck:  (repoPath: string) => Promise<void>
  prMonitorStatus: (repoPath: string) => Promise<PRMonitorStatus>
  prMonitorResolve:(repoPath: string, prNumber: number) => Promise<void>

  // Global search
  searchRepo: (repoPath: string, query: string) => Promise<RepoSearchResult>

  // Bug logs
  logGetText: (sessionCount?: number) => Promise<string>
  /** Resolves to the path of the backup holding the cleared logs, or null when there was nothing to keep. */
  logClear: () => Promise<string | null | void>
  logGetSuggestion: () => Promise<string | null>
  logSaveDialog: (sessionCount?: number) => Promise<string | null>
  logRendererEvent: (source: string, message: string, detail?: unknown) => Promise<void>

  // Window controls (frameless)
  windowMinimize: () => Promise<void>
  windowMaximizeToggle: () => Promise<void>
  windowClose: () => Promise<void>
  windowIsMaximized: () => Promise<boolean>

  // Events: main → renderer — each returns an unsubscribe function
  onOperationProgress: (cb: (step: OperationStep) => void) => () => void
  onEnginePluginsProgress: (cb: (progress: EnginePluginProgress) => void) => () => void
  onLockChanged: (cb: (event: { repoPath: string; locks: Lock[]; error?: string }) => void) => () => void
  onNotification: (cb: (notification: AppNotification) => void) => () => void
  onUpdateAvailable: (cb: (info: UpdateInfo) => void) => () => void
  onStatusChanged: (cb: (kind?: 'content' | 'remote' | 'full' | 'both', repo?: string) => void) => () => void
}

// ── Window augmentation ───────────────────────────────────────────────────────

declare global {
  interface Window {
    lucidGit: LucidGitAPI
  }
}

// ── Typed accessor ────────────────────────────────────────────────────────────

function describeUnknown(value: unknown): string {
  if (value instanceof Error) return value.message
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function logRendererEvent(source: string, message: string, detail?: unknown): void {
  window.lucidGit.logRendererEvent(source, message, detail).catch(() => {})
}

/**
 * Electron wraps every main-process error as "Error invoking remote method
 * 'channel': Error: …". The channel is already in the log, and in front of the
 * user the wrapper only hides the sentence that says what went wrong.
 */
function withoutIpcPrefix(error: unknown): unknown {
  if (error instanceof Error) {
    error.message = error.message.replace(/^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )*/, '')
  }
  return error
}

// Merge resolution may span several writes. Keep competing renderer actions
// out between steps while leaving read-only browsing usable.
const mergeConflictingCalls = new Set([
  'openMergeWindow', 'checkout', 'stage', 'unstage', 'commit', 'commitAmend', 'applyPatch', 'push', 'pull', 'fetch',
  'createBranch', 'renameBranch', 'deleteBranch', 'deleteRemoteBranch', 'updateFromMain',
  'merge', 'mergeResolveText', 'mergeContinue', 'mergeAbort', 'mergeAbortRetryUpdate',
  'gitRestoreFile', 'gitRevert', 'gitCherryPick', 'pausedOperationContinue', 'pausedOperationAbort',
  'gitResetTo', 'discard', 'discardAll', 'stashSave', 'stashApply', 'stashPop', 'stashDrop',
  'repairIndex', 'undoIndexRepair', 'stopIndexTasks', 'recoverIndexLock', 'removeIndexLock', 'rebaseAbort',
  'lfsRestore', 'lfsTrack', 'lfsUntrack', 'lfsMigrate', 'lfsLocksRepair',
  'cleanupGc', 'cleanupPruneLfs', 'cleanupShallow', 'cleanupUnshallow',
  'lockFile', 'unlockFile', 'unlockFiles', 'lockFolder', 'unlockFolderMine',
  'githubMergePR', 'githubClosePR', 'githubCreatePR', 'githubUpdatePR', 'publishPRBranch',
])

function wrapApi<T extends LucidGitAPI>(api: T, owner?: 'pr' | 'background'): T {
  const wrapped: Partial<T> = {}
  const diagnosticRequests = new Map<string, symbol>()

  for (const key of Object.keys(api) as Array<keyof T>) {
    const value = api[key]
    if (typeof value !== 'function' || key === 'logRendererEvent') {
      wrapped[key] = value
      continue
    }

    wrapped[key] = ((...args: unknown[]) => {
        if (mergeConflictingCalls.has(String(key))) {
          const phase = useMergeWindowStore.getState().task?.phase
          if (phase === 'attention') return Promise.reject(new Error('Review the local merge issue before changing the repository.'))
          if (phase === 'running') return Promise.reject(new Error('A local merge is running. Wait for it to finish before changing the repository.'))
          const taskRepo = useBackgroundRepoTaskStore.getState().repoPath
          const writesOtherRepo = typeof args[0] === 'string' && args[0] !== taskRepo
          if (owner !== 'background' && taskRepo && !writesOtherRepo) {
            return Promise.reject(new Error('A repository operation is running. Wait for it to finish before making changes.'))
          }
          if (owner !== 'pr' && usePRReviewStore.getState().busy) {
            return Promise.reject(new Error('A pull request operation is running. Wait for it to finish before changing the repository.'))
          }
        }
        const group = ['diagnoseIndex', 'repairIndex', 'undoIndexRepair'].includes(String(key)) ? 'index'
          : ['lfsLocksCheck', 'lfsLocksRepair', 'clearLockCache'].includes(String(key)) ? 'lock-cache' : null
        const requestKey = group && typeof args[0] === 'string' ? `${args[0]}\0${group}` : null
        const request = Symbol()
        if (requestKey) diagnosticRequests.set(requestKey, request)
        const observe = (value: unknown, failure = false) => {
          if (!requestKey || diagnosticRequests.get(requestKey) === request) observeRepositoryDiagnostic(String(key), args[0], value, failure)
        }
        const finish = () => { if (requestKey && diagnosticRequests.get(requestKey) === request) diagnosticRequests.delete(requestKey) }
        try {
          const result = key === 'fetch'
            ? runFetch(String(args[0]), update => api.fetch(String(args[0]), !!args[1], update))
            : value.apply(api, args)
          if (result && typeof result.then === 'function') {
            return result.then((value: unknown) => { observe(value); return value }).catch((error: unknown) => {
              observe(error, true)
              // The main process already noted a cancellation at INFO; logging it again here would add an error.
              if (!isCancellation(error)) logRendererEvent(`renderer.ipc.${String(key)}`, `IPC call failed: ${describeUnknown(error)}`, { args, error })
              throw withoutIpcPrefix(error)
            }).finally(finish)
          }
          finish()
          return result
        } catch (error) {
          observe(error, true)
          finish()
          logRendererEvent(`renderer.ipc.${String(key)}`, `IPC call threw synchronously: ${describeUnknown(error)}`, { args, error })
          throw error
        }
      }) as T[typeof key]
  }

  return wrapped as T
}

export const logUiError = logRendererEvent

export const ipc: LucidGitAPI = wrapApi({ ...window.lucidGit, blueprintCompare: createBlueprintClient((repo, request) => window.lucidGit.blueprintCompare(repo, request)) })

/** Only the persistent PR task controller may bypass its own write guard. */
export const prTaskIpc: LucidGitAPI = wrapApi(window.lucidGit, 'pr')
export const backgroundTaskIpc = wrapApi(window.lucidGit, 'background')
