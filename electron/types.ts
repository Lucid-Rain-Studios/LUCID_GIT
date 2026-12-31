// Shared types for the Electron main process.
// Mirror of the domain types in src/ipc.ts — kept separate because
// the main and renderer processes are compiled independently.

import type { PerformanceSettings } from './util/performance'

export type RepoPermission = 'admin' | 'write' | 'read'

export interface PermissionCacheEntry {
  permission: RepoPermission
  fetchedAt: number  // unix ms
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

export interface FileStatus {
  path: string
  originalPath?: string
  indexStatus: string   // staged status  (X in XY)
  workingStatus: string // working status (Y in XY)
  staged: boolean
}

export interface BranchInfo {
  name: string          // full short name: "main" or "origin/main"
  displayName: string   // name without remote prefix: always "main"
  current: boolean      // true only for the checked-out local branch
  tipHash?: string     // commit ID from the same for-each-ref snapshot
  upstream?: string     // tracking remote ref, e.g. "origin/main"
  ahead: number
  behind: number
  isRemote: boolean
  remoteName?: string   // e.g. "origin"
  hasLocal?: boolean    // remote branches: whether a local tracking branch exists
}

/** One branch measured against the integration branch it will eventually merge into. */
export interface BranchHealth {
  name: string           // "dev_Dylan" or "origin/dev_Dylan"
  displayName: string    // without the remote prefix
  isRemote: boolean
  /** Commits on this branch that the base does not have. 0 means already merged. */
  ahead: number
  /** Commits on the base this branch has not picked up — how stale it is. */
  behind: number
  /** Paths that conflict when this branch is merged into the base. */
  conflicts: string[]
  /**
   * Why `conflicts` is empty. 'clean' merges without conflict; 'merged' is
   * fully contained in the base so there is nothing to merge; 'skipped' hit
   * the check budget; 'error' means git could not compute the merge.
   */
  status: 'clean' | 'conflicted' | 'merged' | 'skipped' | 'error'
  lastCommitAt?: string
  lastAuthor?: string
}

export interface BranchHealthReport {
  /** Ref everything was compared against, e.g. "origin/main". */
  base: string
  branches: BranchHealth[]
  /** Branches a real merge was computed for. */
  checked: number
  /** Branches left unchecked because the budget ran out. */
  skipped: number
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
  timestamp: number   // unix ms (author date)
  subject: string
  body: string        // commit body without subject; empty string if none
}

export interface RepoSearchResult {
  commits:  { hash: string; subject: string; author: string }[]
  branches: string[]
  files:    string[]
}

export interface ChangelogQuery {
  /** ISO date 'YYYY-MM-DD' (inclusive). Ignored if fromCommit is set. */
  fromDate?: string
  /** ISO date 'YYYY-MM-DD' (inclusive). Ignored if toCommit is set. */
  toDate?: string
  /** Commit ref. Range becomes fromCommit..toCommit. */
  fromCommit?: string
  /** Commit ref. Defaults to HEAD when fromCommit is set. */
  toCommit?: string
  /** Ref to walk (branch). Defaults to HEAD. Only used in date mode. */
  ref?: string
}

export interface Account {
  userId: string
  login: string
  name: string
  avatarUrl: string
}

export interface DeviceFlowStart {
  deviceCode: string
  userCode: string
  verificationUri: string
  expiresIn: number
  interval: number
}

export interface Lock {
  id: string
  path: string
  owner: { name: string; login: string }
  lockedAt: string  // ISO date string
  isGhost?: boolean  // true when the file no longer exists on disk
}

export interface StashEntry {
  index:   number
  ref:     string   // stash@{0}
  hash:    string
  baseHash: string
  untrackedHash?: string
  message: string
  branch:  string
  date:    string   // ISO date string
}

export interface DiffContent {
  oldContent: string
  newContent: string
  isBinary: boolean
  language: string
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
  meta?: Record<string, unknown>  // structured payload for pr-merged / pr-closed notifications
  /** Every lock behind a summarized 'lock' event. Sent live only, never saved. */
  lockChanges?: LockChange[]
}

export interface PRMonitorMergedInfo {
  prNumber: number
  title: string
  htmlUrl: string
  availableToUnlock: string[]      // merged files safe to unlock (not currently being edited)
  containsLocalChanges: string[]   // merged files kept locked because they have uncommitted changes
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
  // Files whose committed work is now present in the default branch (merged
  // directly or via an externally-created PR), detected purely from git state.
  mergedToMain: { availableToUnlock: string[]; containsLocalChanges: string[] } | null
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
   * True when this file was modified on both sides since the merge base but
   * git auto-resolved it during the merge (typically a binary/LFS file with
   * a `merge=ours` or similar driver, where neither version has stages 1/2/3
   * in the index). The dialog still surfaces it so the user can pick a side;
   * the override is applied via `checkout HEAD/MERGE_HEAD -- <path>`.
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

export interface LFSStatus {
  tracked: string[]    // patterns from .gitattributes with filter=lfs
  untracked: string[]  // suggested patterns (binary exts in repo not yet tracked)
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

export interface SyncStatus {
  hasPublishedBranch?: boolean
  ahead: number
  behind: number
  remoteName: string
  remoteBranch: string
  hasUpstream: boolean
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

export interface UEProject {
  engineAssociation?: string
  name: string
  uprojectPath: string
  engineVersion: string
}

export interface DesktopNotificationEvents {
  // Tier 1 — high signal, default ON
  appUpdate:         boolean   // A new app version is available
  prResolved:        boolean   // PR you authored was merged or closed
  forceUnlock:       boolean   // Someone force-unlocked one of your locks
  operationComplete: boolean   // Long op finished while window unfocused
  fatalError:        boolean   // Uncaught exception / fatal log entry
  // Tier 2 — opt-in, default OFF
  conflictForecast:  boolean   // Forecast detected a conflict with your work
  lockOnDirtyFile:   boolean   // Someone locked a file you have local changes on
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

/** A terminal emulator Lucid Git can launch, and whether it's installed. */
export interface TerminalProfile {
  id: string
  label: string
  available: boolean
  /** Resolved executable / .app bundle, when detected. */
  path?: string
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
  /** Background work and preview limits; see util/performance. */
  performance?: PerformanceSettings
  /** Terminal id from TerminalService, or 'auto' to use the first installed one. */
  preferredTerminal?: string
  /** Scan only files Windows reported as changed; see FastRefreshService. */
  fastRefresh?: boolean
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

export interface PresenceEntry {
  status?: 'active' | 'away' | 'offline'
  login: string
  name: string
  branch: string
  modifiedCount: number
  modifiedFiles: string[]
  lastSeen: string   // ISO
  lastPush?: string  // ISO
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
