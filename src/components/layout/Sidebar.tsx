import { isGitHubLockOwner } from '../../../electron/util/github-login'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useRepoStore } from '@/stores/repoStore'
import { useAuthStore } from '@/stores/authStore'
import { useLockStore } from '@/stores/lockStore'
import { ipc, FeatureVisibility, TerminalProfile } from '@/ipc'
import { AppTooltip } from '@/components/ui/AppTooltip'
import { AppCheckbox } from '@/components/ui/AppCheckbox'
import { SETTINGS_CHANGED_EVENT } from '@/components/settings/GeneralSettings'
import { usePerformanceStore } from '@/stores/performanceStore'
import { pollWhileVisible, whenVisible } from '@/lib/visiblePolling'

export type TabId =
  | 'dashboard' | 'timeline' | 'branches'
  | 'tools'     | 'presence' | 'map'      | 'heatmap'  | 'forecast' | 'locks'
  | 'lfs'       | 'cleanup'  | 'unreal'   | 'hooks'    | 'overview' | 'changelog'
  | 'settings'  | 'content'  | 'logs'     | 'activity'

interface SidebarProps {
  active: TabId
  onChange: (tab: TabId) => void
  collapsed: boolean
  onToggle: () => void
  width: number
  onWidthChange: (w: number) => void
  repoPath: string | null
  /** `terminalId` picks a specific terminal; omitted uses the saved preference. */
  onOpenTerminal: (terminalId?: string) => void
  onOpenRepo: () => void
  onOpenExplorer: () => void
}

type NavItem  = { id: TabId; label: string; Icon: React.FC<{ size?: number }> }
type NavGroup = { key: string; label: string; items: NavItem[]; adminOnly?: boolean }

const NAV_GROUPS: NavGroup[] = [
  {
    key: 'workspace', label: 'Workspace',
    items: [
      { id: 'dashboard', label: 'Dashboard', Icon: DashboardIcon },
      { id: 'timeline',  label: 'Timeline',  Icon: TimelineIcon },
      { id: 'branches',  label: 'Branches',  Icon: BranchNavIcon },
    ],
  },
  {
    key: 'tools', label: 'Tools',
    items: [
      { id: 'tools',    label: 'Tools',            Icon: ToolsIcon },
      { id: 'activity', label: 'Activity',         Icon: ActivityIcon },
      { id: 'locks',    label: 'Locked Files',     Icon: LocksIcon },
      { id: 'content',  label: 'Content Browser',  Icon: ContentBrowserIcon },
      { id: 'map',      label: 'File Map',         Icon: MapIcon },
      { id: 'heatmap',  label: 'Heatmap',          Icon: HeatmapIcon },
      { id: 'forecast', label: 'Forecast',         Icon: ForecastIcon },
      { id: 'logs',     label: 'Bug Logs',         Icon: LogsIcon },
    ],
  },
  {
    key: 'admin', label: 'Admin', adminOnly: true,
    items: [
      { id: 'presence', label: 'Team', Icon: PresenceIcon },
      { id: 'overview',  label: 'Overview',  Icon: OverviewIcon },
      { id: 'changelog', label: 'Changelog', Icon: ChangelogIcon },
      { id: 'lfs',       label: 'LFS',       Icon: LFSIcon },
      { id: 'cleanup',   label: 'Cleanup',   Icon: CleanupIcon },
      { id: 'unreal',    label: 'Unreal',    Icon: UnrealIcon },
      { id: 'hooks',     label: 'Hooks',     Icon: HooksIcon },
    ],
  },
]

const COLLAPSED_KEY   = 'lucid-git:sidebar-groups'
const VISIBILITY_KEY  = 'lucid-git:sidebar-visibility'

const VISIBILITY_DEFAULTS: Record<string, string[]> = {
  workspace: ['dashboard', 'timeline', 'branches'],
  tools:     ['tools', 'activity', 'locks', 'content', 'logs'],
  admin:     ['presence', 'overview', 'changelog', 'lfs', 'cleanup', 'unreal', 'hooks'],
}

function parseGitHubSlug(url: string): string | null {
  const ssh = url.match(/^git@github\.com:(.+?)\/(.+?)(?:\.git)?$/i)
  if (ssh) return `${ssh[1]}/${ssh[2]}`
  const https = url.match(/^https?:\/\/github\.com\/(.+?)\/(.+?)(?:\.git)?$/i)
  if (https) return `${https[1]}/${https[2]}`
  return null
}

function loadCollapsed(): Record<string, boolean> {
  try { return JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '{}') } catch { return {} }
}

function loadVisibility(): Record<string, string[]> {
  try {
    const stored = JSON.parse(localStorage.getItem(VISIBILITY_KEY) ?? '{}') as Record<string, string[]>
    // Migrate Team's old location while preserving other visibility choices.
    if (stored.tools?.includes('presence')) {
      if (Array.isArray(stored.admin) && !stored.admin.includes('presence')) stored.admin.push('presence')
      stored.tools = stored.tools.filter(id => id !== 'presence')
    }
    const result: Record<string, string[]> = {}
    for (const key of Object.keys(VISIBILITY_DEFAULTS)) {
      if (!Array.isArray(stored[key])) {
        result[key] = [...VISIBILITY_DEFAULTS[key]]
      } else {
        // Merge: keep user preferences but add any new defaults that aren't stored yet
        const newDefaults = VISIBILITY_DEFAULTS[key].filter(id => {
          // Find IDs that are in defaults but were never seen in any stored section
          const allStored = Object.values(stored).flat()
          return !allStored.includes(id)
        })
        result[key] = [...stored[key], ...newDefaults]
      }
    }
    return result
  } catch {
    return Object.fromEntries(Object.entries(VISIBILITY_DEFAULTS).map(([k, v]) => [k, [...v]]))
  }
}

export function Sidebar({ active, onChange, collapsed, onToggle, width, onWidthChange, repoPath, onOpenTerminal, onOpenRepo, onOpenExplorer }: SidebarProps) {
  const fileStatus = useRepoStore(s => s.fileStatus)
  const currentBranch = useRepoStore(s => s.currentBranch)
  const syncTick = useRepoStore(s => s.syncTick)
  const prTick = useRepoStore(s => s.prTick)
  const unrealProject = useRepoStore(s => s.unrealProject)
  const { accounts, currentAccountId } = useAuthStore()
  const currentLogin = accounts.find(a => a.userId === currentAccountId)?.login ?? null
  const lockedFileCount = useLockStore(s =>
    currentLogin && s.hasLockSnapshot && !s.error
      ? s.locks.filter(lock => isGitHubLockOwner(lock, currentLogin)).length
      : null,
  )
  const isAdmin = useAuthStore(s => s.isAdmin(repoPath ?? ''))
  const totalChanges = fileStatus.length
  const [syncCounts, setSyncCounts] = useState<{ ahead: number; behind: number }>({ ahead: 0, behind: 0 })
  const [openPrCount, setOpenPrCount] = useState(0)
  const syncPollMs = usePerformanceStore(s => s.settings.syncPollSeconds) * 1000
  const panelPollMs = usePerformanceStore(s => s.settings.panelPollSeconds) * 1000

  useEffect(() => {
    let cancelled = false
    const loadSync = async () => {
      if (!repoPath) {
        if (!cancelled) setSyncCounts({ ahead: 0, behind: 0 })
        return
      }
      try {
        const sync = await ipc.getSyncStatus(repoPath)
        if (!cancelled) setSyncCounts({ ahead: sync.ahead, behind: sync.behind })
      } catch {
        if (!cancelled) setSyncCounts({ ahead: 0, behind: 0 })
      }
    }
    const stop = pollWhileVisible(loadSync, syncPollMs, true)
    return () => {
      cancelled = true
      stop()
    }
  }, [repoPath, currentBranch, syncTick, syncPollMs])

  useEffect(() => {
    let cancelled = false
    const loadOpenPrCount = async () => {
      if (!repoPath || !isAdmin) {
        setOpenPrCount(0)
        return
      }
      try {
        const remoteUrl = await ipc.getRemoteUrl(repoPath)
        const slug = remoteUrl ? parseGitHubSlug(remoteUrl) : null
        if (!slug) {
          if (!cancelled) setOpenPrCount(0)
          return
        }
        const [owner, repo] = slug.split('/')
        const prs = await ipc.githubListPRs({ owner, repo })
        if (!cancelled) setOpenPrCount(prs.length)
      } catch {
        if (!cancelled) setOpenPrCount(0)
      }
    }

    const stop = pollWhileVisible(loadOpenPrCount, panelPollMs, true)
    return () => {
      cancelled = true
      stop()
    }
  }, [repoPath, isAdmin, prTick, panelPollMs])

  // ── Optional-feature visibility (Unreal / LFS): auto-detect + manual override ──
  const [settingsReady, setSettingsReady] = useState(false)
  const [featureVis, setFeatureVis]   = useState<{ unreal: FeatureVisibility; lfs: FeatureVisibility }>({ unreal: 'auto', lfs: 'auto' })
  const [featureDetected, setFeatureDetected] = useState<{ lfs: boolean }>({ lfs: false })

  // ── Terminal picker ──────────────────────────────────────────────────────────
  const [preferredTerminal, setPreferredTerminal] = useState('auto')
  const [terminals, setTerminals] = useState<TerminalProfile[]>([])
  const [terminalMenu, setTerminalMenu] = useState<{ x: number; bottom: number } | null>(null)
  const terminalMenuRef = useRef<HTMLDivElement>(null)

  // Load the visibility + terminal preferences, and reload when settings are saved.
  useEffect(() => {
    const load = () => {
      ipc.settingsGet()
        .then(s => {
          setFeatureVis(s.featureVisibility ?? { unreal: 'auto', lfs: 'auto' })
          setPreferredTerminal(s.preferredTerminal ?? 'auto')
        })
        .catch(() => {})
        .finally(() => setSettingsReady(true))
    }
    load()
    window.addEventListener(SETTINGS_CHANGED_EVENT, load)
    return () => window.removeEventListener(SETTINGS_CHANGED_EVENT, load)
  }, [])

  useEffect(() => {
    if (!terminalMenu) return
    const handler = (e: MouseEvent) => {
      if (terminalMenuRef.current && !terminalMenuRef.current.contains(e.target as Node)) setTerminalMenu(null)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [terminalMenu])

  // Detection touches the filesystem, so only probe when the picker is opened.
  const openTerminalMenu = useCallback((anchor: DOMRect) => {
    setTerminalMenu({ x: anchor.right + 6, bottom: window.innerHeight - anchor.bottom })
    ipc.listTerminals().then(setTerminals).catch(() => setTerminals([]))
  }, [])

  // Picking a terminal launches it and makes it the new default for this button.
  const chooseTerminal = useCallback(async (id: string) => {
    setTerminalMenu(null)
    setPreferredTerminal(id)
    onOpenTerminal(id)
    try {
      await ipc.settingsSave({ preferredTerminal: id })
      window.dispatchEvent(new Event(SETTINGS_CHANGED_EVENT))
    } catch { /* the terminal still opened — a failed save just isn't sticky */ }
  }, [onOpenTerminal])

  // Unreal metadata is shared by the repository store; LFS has its own probe.
  useEffect(() => {
    let cancelled = false
    if (!repoPath) {
      setFeatureDetected({ lfs: false })
      return
    }
    if (!settingsReady || featureVis.lfs !== 'auto') return
    const stop = whenVisible(() => {
      ipc.lfsSummary(repoPath, true).then(result => {
        if (!cancelled) setFeatureDetected({ lfs: result.inUse })
      }).catch(() => { if (!cancelled) setFeatureDetected({ lfs: false }) })
    })
    return () => { cancelled = true; stop() }
  }, [repoPath, syncTick, settingsReady, featureVis.lfs])

  // Resolve a nav item to whether the feature gate allows it (non-gated items pass).
  const featureAllows = useCallback((id: TabId): boolean => {
    const resolve = (mode: FeatureVisibility, detected: boolean) =>
      mode === 'show' ? true : mode === 'hide' ? false : detected
    if (id === 'unreal') return resolve(featureVis.unreal, unrealProject != null)
    if (id === 'lfs')    return resolve(featureVis.lfs,    featureDetected.lfs)
    return true
  }, [featureVis, featureDetected, unrealProject])

  // If the active tab gets gated away (e.g. user hides the feature), fall back.
  useEffect(() => {
    if (!featureAllows(active)) onChange('dashboard')
  }, [active, featureAllows, onChange])

  const [groupsCollapsed,   setGroupsCollapsed]   = useState<Record<string, boolean>>(loadCollapsed)
  const [sectionVisibility, setSectionVisibility] = useState<Record<string, string[]>>(loadVisibility)
  const [popover, setPopover] = useState<{ key: string; x: number; y: number } | null>(null)

  const popoverRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!popover) return
    const handler = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) setPopover(null)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [popover])

  const asideRef   = useRef<HTMLElement>(null)
  const dragging   = useRef(false)
  const dragStartX = useRef(0)
  const dragStartW = useRef(0)

  const onDragStart = useCallback((e: React.MouseEvent) => {
    dragging.current   = true
    dragStartX.current = e.clientX
    dragStartW.current = width
    document.body.style.cursor     = 'col-resize'
    document.body.style.userSelect = 'none'
    const clamp = (v: number) => Math.max(160, Math.min(300, v))
    const onMove = (ev: MouseEvent) => {
      if (!dragging.current) return
      const w = clamp(dragStartW.current + (ev.clientX - dragStartX.current))
      if (asideRef.current) asideRef.current.style.width = `${w}px`
    }
    const onUp = (ev: MouseEvent) => {
      dragging.current = false
      document.body.style.cursor     = ''
      document.body.style.userSelect = ''
      onWidthChange(clamp(dragStartW.current + (ev.clientX - dragStartX.current)))
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [width, onWidthChange])

  const toggleGroup = (key: string) => {
    const next = { ...groupsCollapsed, [key]: !groupsCollapsed[key] }
    setGroupsCollapsed(next)
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next))
  }

  const toggleItemVisibility = (groupKey: string, itemId: string) => {
    setSectionVisibility(prev => {
      const current = prev[groupKey] ?? VISIBILITY_DEFAULTS[groupKey] ?? []
      const next    = current.includes(itemId)
        ? current.filter(id => id !== itemId)
        : [...current, itemId]
      const updated = { ...prev, [groupKey]: next }
      localStorage.setItem(VISIBILITY_KEY, JSON.stringify(updated))
      return updated
    })
  }

  const openPopoverFor = (e: React.MouseEvent, groupKey: string) => {
    e.stopPropagation()
    if (popover?.key === groupKey) { setPopover(null); return }
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    setPopover({ key: groupKey, x: rect.right + 8, y: rect.top - 2 })
  }

  const visibleGroups = NAV_GROUPS.filter(g => !g.adminOnly || (isAdmin && !!repoPath))
  const panelWidth = collapsed ? 48 : width

  return (
    <div style={{ display: 'flex', flexShrink: 0 }}>
      <aside
        ref={asideRef as React.RefObject<HTMLDivElement>}
        style={{
          display: 'flex', flexDirection: 'column',
          background: 'var(--lg-bg-secondary)',
          borderRight: '1px solid var(--lg-border)',
          width: panelWidth,
          transition: collapsed ? 'width 0.2s ease' : 'none',
          overflow: 'hidden', flexShrink: 0,
        }}
      >
        {/* ── Collapse toggle ── */}
        <button
          onClick={onToggle}
          title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          style={{
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            height: 36, background: 'transparent', border: 'none',
            borderBottom: '1px solid var(--lg-border)',
            color: 'var(--lg-text-secondary)', cursor: 'pointer', flexShrink: 0, opacity: 0.5,
          }}
          onMouseEnter={e => { e.currentTarget.style.opacity = '1' }}
          onMouseLeave={e => { e.currentTarget.style.opacity = '0.5' }}
        >
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
            {collapsed
              ? <path d="M5 3 L9 7 L5 11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              : <path d="M9 3 L5 7 L9 11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            }
          </svg>
        </button>

        {/* ── Nav groups ── */}
        <nav style={{ flex: 1, overflowY: 'auto', overflowX: 'hidden', paddingTop: 4, paddingBottom: 4 }}>
          {!repoPath && !collapsed && (
            <div style={{ padding: '16px 14px 8px', fontFamily: 'var(--lg-font-ui)', fontSize: 11, color: 'var(--lg-text-secondary)', opacity: 0.4, textAlign: 'center' }}>
              No repository open
            </div>
          )}

          {visibleGroups.map((group, gi) => {
            const isGroupCollapsed = groupsCollapsed[group.key] ?? false
            return (
              <div key={group.key}>
                {/* Group separator (not before first group) */}
                {gi > 0 && !collapsed && (
                  <div style={{ height: 1, background: 'var(--lg-border)', margin: '4px 10px', opacity: 0.5 }} />
                )}

                {/* Group header — only when expanded sidebar */}
                {!collapsed && (
                  <div style={{
                    display: 'flex', alignItems: 'center',
                    paddingLeft: 13, paddingRight: 6,
                    paddingTop: gi === 0 ? 8 : 6, paddingBottom: 3,
                  }}>
                    {/* Label — clicks collapse/expand */}
                    <button
                      className="lg-sidebar-section-label"
                      onClick={() => toggleGroup(group.key)}
                      style={{ flex: 1, display: 'flex', alignItems: 'center', background: 'transparent', border: 'none', cursor: 'pointer', padding: 0, minWidth: 0 }}
                    >
                      <span style={{
                        fontFamily: 'var(--lg-font-ui)', fontSize: 10, fontWeight: 700,
                        color: 'var(--lg-text-secondary)', letterSpacing: '0.12em', textTransform: 'uppercase',
                        opacity: 0.55, userSelect: 'none',
                      }}>
                        {group.label}
                      </span>
                    </button>

                    {/* Customise button */}
                    <button
                      className="lg-sidebar-section-icon lg-compact-icon-button"
                      onClick={(e) => openPopoverFor(e, group.key)}
                      title="Customise section"
                      aria-label={`Customise ${group.label} section`}
                      style={{
                        width: 18, height: 18, borderRadius: 4, flexShrink: 0,
                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                        background: popover?.key === group.key ? 'rgba(232,98,47,0.15)' : 'transparent',
                        border: `1px solid ${popover?.key === group.key ? 'rgba(232,98,47,0.35)' : 'transparent'}`,
                        color: popover?.key === group.key ? 'var(--lg-accent)' : 'var(--lg-text-secondary)',
                        cursor: 'pointer', opacity: popover?.key === group.key ? 1 : 0.4,
                        transition: 'all 0.12s',
                        marginRight: 2,
                      }}
                      onMouseEnter={e => { if (popover?.key !== group.key) { e.currentTarget.style.opacity = '1'; e.currentTarget.style.background = 'rgba(255,255,255,0.06)'; e.currentTarget.style.borderColor = 'rgba(255,255,255,0.1)' } }}
                      onMouseLeave={e => { if (popover?.key !== group.key) { e.currentTarget.style.opacity = '0.4'; e.currentTarget.style.background = 'transparent'; e.currentTarget.style.borderColor = 'transparent' } }}
                    >
                      <svg width="9" height="9" viewBox="0 0 10 10" fill="none" style={{ display: 'block', flexShrink: 0 }}>
                        <path d="M5 2v6M2 5h6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                      </svg>
                    </button>

                    {/* Chevron — clicks collapse/expand */}
                    <button
                      className="lg-sidebar-section-icon lg-compact-icon-button"
                      onClick={() => toggleGroup(group.key)}
                      title={isGroupCollapsed ? `Expand ${group.label}` : `Collapse ${group.label}`}
                      aria-label={isGroupCollapsed ? `Expand ${group.label}` : `Collapse ${group.label}`}
                      style={{ width: 18, height: 18, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'transparent', border: 'none', cursor: 'pointer', padding: 0, flexShrink: 0 }}
                    >
                      <svg
                        width="10" height="10" viewBox="0 0 10 10" fill="none"
                        style={{ color: 'var(--lg-text-secondary)', opacity: 0.4, transform: isGroupCollapsed ? 'rotate(-90deg)' : 'none', transition: 'transform 0.15s ease', display: 'block', flexShrink: 0 }}
                      >
                        <path d="M2 3.5l3 3 3-3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </button>
                  </div>
                )}

                {/* Group items */}
                {(!isGroupCollapsed || collapsed) && group.items
                  .filter(item => (sectionVisibility[group.key] ?? VISIBILITY_DEFAULTS[group.key]).includes(item.id))
                  .filter(item => featureAllows(item.id))
                  .map(item => (
                    <NavBtn
                      key={item.id}
                      item={item}
                      isActive={active === item.id}
                      collapsed={collapsed}
                      badge={
                        item.id === 'timeline'
                          ? totalChanges
                          : item.id === 'locks'
                            ? lockedFileCount ?? '—'
                            : item.id === 'overview'
                              ? openPrCount
                              : 0
                      }
                      showBadge={item.id === 'timeline' || item.id === 'locks' || item.id === 'overview'}
                      timelineAhead={item.id === 'timeline' ? syncCounts.ahead : 0}
                      timelineBehind={item.id === 'timeline' ? syncCounts.behind : 0}
                      disabled={item.id !== 'settings' && item.id !== 'logs' && !repoPath}
                      onClick={() => { if (repoPath || item.id === 'settings' || item.id === 'logs') onChange(item.id) }}
                    />
                  ))}
              </div>
            )
          })}
        </nav>

        {/* ── Bottom action buttons ── */}
        <div style={{ borderTop: '1px solid var(--lg-border)', flexShrink: 0 }}>
          <BottomBtn
            Icon={SettingsIcon}
            label="Settings"
            collapsed={collapsed}
            active={active === 'settings'}
            onClick={() => onChange('settings')}
          />
          <BottomBtn
            Icon={ExplorerIcon}
            label="View in Explorer"
            collapsed={collapsed}
            disabled={!repoPath}
            onClick={onOpenExplorer}
          />
          <BottomBtn
            Icon={TerminalIcon}
            label="Open Terminal"
            collapsed={collapsed}
            disabled={!repoPath}
            onClick={() => onOpenTerminal()}
            onContextMenu={e => {
              if (!repoPath) return
              e.preventDefault()
              openTerminalMenu(e.currentTarget.getBoundingClientRect())
            }}
            trailing={
              <button
                className="lg-compact-icon-button"
                title="Choose terminal"
                aria-label="Choose terminal"
                disabled={!repoPath}
                onClick={e => {
                  e.stopPropagation()
                  openTerminalMenu(e.currentTarget.getBoundingClientRect())
                }}
                onMouseEnter={e => { if (repoPath) e.currentTarget.style.opacity = '1' }}
                onMouseLeave={e => { if (repoPath) e.currentTarget.style.opacity = '0.75' }}
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  width: 20, height: 20, padding: 0, borderRadius: 4,
                  background: 'transparent', border: 'none',
                  color: 'var(--lg-text-secondary)',
                  cursor: repoPath ? 'pointer' : 'default',
                  opacity: repoPath ? 0.75 : 0.25,
                }}
              >
                <svg width="11" height="11" viewBox="0 0 10 10" fill="none">
                  <path d="M2 3.5l3 3 3-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            }
          />
          <BottomBtn
            Icon={SwitchRepoIcon}
            label="Switch Repository"
            collapsed={collapsed}
            onClick={onOpenRepo}
            accent
          />
        </div>
      </aside>

      {/* Drag handle */}
      {!collapsed && (
        <div
          onMouseDown={onDragStart}
          style={{ width: 3, flexShrink: 0, cursor: 'col-resize', background: 'transparent', transition: 'background 0.15s', zIndex: 5 }}
          onMouseEnter={e => (e.currentTarget.style.background = 'rgba(232,98,47,0.5)')}
          onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
        />
      )}

      {/* ── Section visibility popover ── */}
      {popover && (() => {
        const group = NAV_GROUPS.find(g => g.key === popover.key)
        if (!group) return null
        const visibleIds = sectionVisibility[popover.key] ?? VISIBILITY_DEFAULTS[popover.key]
        return (
          <div
            ref={popoverRef}
            style={{
              position: 'fixed', top: popover.y, left: popover.x, zIndex: 200,
              background: '#1a2030', border: '1px solid #283047',
              borderRadius: 8, boxShadow: '0 10px 36px rgba(0,0,0,0.6)',
              minWidth: 170, paddingTop: 6, paddingBottom: 6,
            }}
          >
            {/* Header */}
            <div style={{
              paddingLeft: 12, paddingRight: 12, paddingBottom: 6,
              fontFamily: 'var(--lg-font-ui)', fontSize: 9.5, fontWeight: 700,
              color: '#7b8499', letterSpacing: '0.12em', textTransform: 'uppercase',
              borderBottom: '1px solid #202838', marginBottom: 4,
            }}>
              {group.label}
            </div>

            {/* Items */}
            {group.items.filter(item => featureAllows(item.id)).map(item => {
              const visible = visibleIds.includes(item.id)
              return (
                <button
                  key={item.id}
                  onClick={() => toggleItemVisibility(group.key, item.id)}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 8,
                    width: '100%', padding: '5px 12px',
                    background: 'transparent', border: 'none', cursor: 'pointer',
                    color: visible ? 'var(--lg-text-primary)' : '#4a566a',
                    fontFamily: 'var(--lg-font-ui)', fontSize: 12,
                    transition: 'background 0.1s',
                  }}
                  onMouseEnter={e => { e.currentTarget.style.background = 'rgba(255,255,255,0.04)' }}
                  onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}
                >
                  <AppCheckbox checked={visible} onChange={() => toggleItemVisibility(group.key, item.id)} color="#e8622f" size={14} />
                  <span style={{ color: 'var(--lg-text-secondary)', flexShrink: 0, display: 'flex' }}>
                    <item.Icon size={13} />
                  </span>
                  {item.label}
                </button>
              )
            })}

            {/* Reset footer */}
            <div style={{ borderTop: '1px solid #202838', marginTop: 4, paddingTop: 4 }}>
              <button
                onClick={() => {
                  setSectionVisibility(prev => {
                    const updated = { ...prev, [popover.key]: [...VISIBILITY_DEFAULTS[popover.key]] }
                    localStorage.setItem(VISIBILITY_KEY, JSON.stringify(updated))
                    return updated
                  })
                }}
                style={{
                  display: 'flex', alignItems: 'center', gap: 6,
                  width: '100%', padding: '4px 12px',
                  background: 'transparent', border: 'none', cursor: 'pointer',
                  color: '#7b8499', fontFamily: 'var(--lg-font-ui)', fontSize: 11,
                  transition: 'color 0.1s',
                }}
                onMouseEnter={e => { e.currentTarget.style.color = '#5a6880' }}
                onMouseLeave={e => { e.currentTarget.style.color = '#344057' }}
              >
                <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
                  <path d="M10 6a4 4 0 1 1-.8-2.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                  <path d="M9 2.5v2.5H11.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                Reset to defaults
              </button>
            </div>
          </div>
        )
      })()}

      {/* ── Terminal picker ── */}
      {terminalMenu && (
        <div
          ref={terminalMenuRef}
          style={{
            position: 'fixed', bottom: terminalMenu.bottom, left: terminalMenu.x, zIndex: 200,
            background: '#1a2030', border: '1px solid #283047',
            borderRadius: 8, boxShadow: '0 10px 36px rgba(0,0,0,0.6)',
            minWidth: 190, paddingTop: 6, paddingBottom: 6,
          }}
        >
          <div style={{
            paddingLeft: 12, paddingRight: 12, paddingBottom: 6,
            fontFamily: 'var(--lg-font-ui)', fontSize: 9.5, fontWeight: 700,
            color: '#7b8499', letterSpacing: '0.12em', textTransform: 'uppercase',
            borderBottom: '1px solid #202838', marginBottom: 4,
          }}>
            Open Terminal In
          </div>

          {terminals.length === 0 && (
            <div style={{ padding: '6px 12px', fontFamily: 'var(--lg-font-ui)', fontSize: 11.5, color: '#4a566a' }}>
              Detecting…
            </div>
          )}

          {[{ id: 'auto', label: 'Auto (first installed)', available: true } as TerminalProfile, ...terminals].map(term => {
            const selected = preferredTerminal === term.id
            return (
              <button
                key={term.id}
                disabled={!term.available}
                onClick={() => chooseTerminal(term.id)}
                title={term.available ? term.path : 'Not installed'}
                style={{
                  display: 'flex', alignItems: 'center', gap: 8,
                  width: '100%', padding: '5px 12px',
                  background: 'transparent', border: 'none',
                  cursor: term.available ? 'pointer' : 'default',
                  color: !term.available ? '#3b4657' : selected ? 'var(--lg-accent)' : 'var(--lg-text-primary)',
                  fontFamily: 'var(--lg-font-ui)', fontSize: 12, textAlign: 'left',
                  transition: 'background 0.1s',
                }}
                onMouseEnter={e => { if (term.available) e.currentTarget.style.background = 'rgba(255,255,255,0.04)' }}
                onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}
              >
                <span style={{ width: 10, flexShrink: 0, display: 'flex', color: 'var(--lg-accent)' }}>
                  {selected && (
                    <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
                      <path d="M2 6.3l2.6 2.6L10 3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  )}
                </span>
                <span style={{ flex: 1, whiteSpace: 'nowrap' }}>{term.label}</span>
                {!term.available && (
                  <span style={{ fontSize: 9.5, color: '#3b4657', whiteSpace: 'nowrap' }}>not found</span>
                )}
              </button>
            )
          })}

          <div style={{
            borderTop: '1px solid #202838', marginTop: 4, paddingTop: 5,
            paddingLeft: 12, paddingRight: 12,
            fontFamily: 'var(--lg-font-ui)', fontSize: 10, color: '#7b8499',
          }}>
            Your pick becomes the default.
          </div>
        </div>
      )}
    </div>
  )
}

// ── Nav button ─────────────────────────────────────────────────────────────────

function NavBtn({ item, isActive, collapsed, badge, showBadge, timelineAhead, timelineBehind, disabled, onClick }: {
  item: NavItem; isActive: boolean; collapsed: boolean
  badge: number | '—'; showBadge: boolean; timelineAhead: number; timelineBehind: number; disabled: boolean; onClick: () => void
}) {
  const [hover, setHover] = React.useState(false)
  const { Icon } = item
  const dim = disabled && !isActive

  const btn = (
    <button
      onClick={onClick}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: 'flex', alignItems: 'center',
        gap: collapsed ? 0 : 8,
        width: '100%', height: 'var(--lg-row-height)',
        paddingLeft: collapsed ? 0 : 11,
        paddingRight: collapsed ? 0 : 9,
        justifyContent: collapsed ? 'center' : 'flex-start',
        background: isActive
          ? 'linear-gradient(90deg, rgba(var(--lg-accent-rgb), 0.16) 0%, rgba(var(--lg-accent-rgb), 0.05) 100%)'
          : hover && !dim ? 'rgba(255,255,255,0.04)' : 'transparent',
        border: 'none',
        borderLeft: `2.5px solid ${isActive ? 'var(--lg-accent)' : 'transparent'}`,
        color: isActive ? 'var(--lg-text-primary)' : hover && !dim ? 'var(--lg-text-primary)' : 'var(--lg-text-secondary)',
        cursor: dim ? 'default' : 'pointer',
        opacity: dim ? 0.3 : 1,
        transition: 'background 0.12s ease, color 0.12s ease, opacity 0.12s ease',
        position: 'relative', flexShrink: 0,
      }}
    >
      <span style={{
        color: isActive ? 'var(--lg-accent)' : 'currentColor',
        flexShrink: 0, display: 'flex',
        filter: isActive ? 'drop-shadow(0 0 5px rgba(var(--lg-accent-rgb), 0.5))' : 'none',
        transition: 'filter 0.12s ease, color 0.12s ease',
      }}>
        <Icon size={15} />
      </span>

      {!collapsed && (
        <span style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 12.5, fontWeight: isActive ? 600 : 400, flex: 1, textAlign: 'left', whiteSpace: 'nowrap', letterSpacing: '-0.01em' }}>
          {item.label}
        </span>
      )}

      {!collapsed && showBadge && (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          {timelineAhead > 0 && (
            <span
              title="Needs push"
              style={{
                width: 16, height: 16, borderRadius: '50%', flexShrink: 0,
                display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                background: 'rgba(125, 211, 252, 0.14)',
                border: '1px solid rgba(125, 211, 252, 0.5)',
                color: '#c4eeff', fontSize: 11, fontWeight: 700, lineHeight: 1,
                boxShadow: '0 0 0 1px rgba(9, 12, 19, 0.35) inset',
              }}
            >↑</span>
          )}
          {timelineBehind > 0 && (
            <span
              title="Needs pull"
              style={{
                width: 16, height: 16, borderRadius: '50%', flexShrink: 0,
                display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                background: 'rgba(252, 165, 165, 0.14)',
                border: '1px solid rgba(252, 165, 165, 0.5)',
                color: '#ffd1d1', fontSize: 11, fontWeight: 700, lineHeight: 1,
                boxShadow: '0 0 0 1px rgba(9, 12, 19, 0.35) inset',
              }}
            >↓</span>
          )}
          <span title={badge === '—' ? 'Current lock count unavailable' : undefined} style={{
            background: isActive ? 'rgba(var(--lg-accent-rgb), 0.25)' : 'rgba(255,255,255,0.07)',
            color: isActive ? 'var(--lg-accent)' : 'var(--lg-text-secondary)',
            fontFamily: 'var(--lg-font-mono)', fontSize: 10, fontWeight: 700,
            borderRadius: 9, minWidth: 17, height: 17,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            paddingLeft: 4, paddingRight: 4,
            border: isActive ? '1px solid rgba(var(--lg-accent-rgb), 0.3)' : '1px solid rgba(255,255,255,0.07)',
          }}>{badge}</span>
        </span>
      )}

      {collapsed && showBadge && (
        <span style={{
          position: 'absolute', top: 5, right: 5,
          width: 6, height: 6, borderRadius: '50%',
          background: 'var(--lg-accent)', boxShadow: '0 0 6px rgba(var(--lg-accent-rgb), 0.7)',
          border: '1.5px solid var(--lg-bg-secondary)',
        }} />
      )}
    </button>
  )

  return collapsed ? (
    <AppTooltip content={item.label} side="right" delay={300}>{btn}</AppTooltip>
  ) : btn
}

// ── Bottom action button ───────────────────────────────────────────────────────

function BottomBtn({ Icon, label, collapsed, disabled, onClick, active, accent, trailing, onContextMenu }: {
  Icon: React.FC<{ size?: number }>; label: string; collapsed: boolean
  disabled?: boolean; onClick: () => void; active?: boolean; accent?: boolean
  /** Overlaid at the row's right edge — kept a sibling so it isn't a nested button. */
  trailing?: React.ReactNode
  onContextMenu?: (e: React.MouseEvent<HTMLElement>) => void
}) {
  const [hover, setHover] = React.useState(false)
  const color = active
    ? 'var(--lg-accent)'
    : accent
      ? hover ? 'var(--lg-accent)' : 'var(--lg-text-secondary)'
      : hover && !disabled ? 'var(--lg-text-primary)' : 'var(--lg-text-secondary)'

  const btn = (
    <button
      onClick={disabled ? undefined : onClick}
      onContextMenu={onContextMenu}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: 'flex', alignItems: 'center', gap: collapsed ? 0 : 8,
        width: '100%', height: 'var(--lg-row-height)',
        paddingLeft: collapsed ? 0 : 11, paddingRight: collapsed ? 0 : (trailing ? 28 : 9),
        justifyContent: collapsed ? 'center' : 'flex-start',
        background: active
          ? 'linear-gradient(90deg, rgba(var(--lg-accent-rgb), 0.12) 0%, transparent 100%)'
          : hover && !disabled ? 'rgba(255,255,255,0.03)' : 'transparent',
        border: 'none',
        borderLeft: `2.5px solid ${active ? 'var(--lg-accent)' : 'transparent'}`,
        color, cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.3 : 1,
        transition: 'color 0.12s ease, background 0.12s ease',
        flexShrink: 0,
      }}
    >
      <span style={{ color: 'currentColor', flexShrink: 0, display: 'flex' }}>
        <Icon size={15} />
      </span>
      {!collapsed && (
        <span style={{ fontFamily: 'var(--lg-font-ui)', fontSize: 12.5, fontWeight: active ? 600 : 400, flex: 1, textAlign: 'left', whiteSpace: 'nowrap', letterSpacing: '-0.01em' }}>
          {label}
        </span>
      )}
    </button>
  )

  if (collapsed) return <AppTooltip content={label} side="right" delay={300}>{btn}</AppTooltip>
  if (!trailing) return btn

  return (
    <div
      style={{ position: 'relative' }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {btn}
      <div style={{
        position: 'absolute', right: 7, top: 0, height: 'var(--lg-row-height)',
        display: 'flex', alignItems: 'center',
      }}>
        {trailing}
      </div>
    </div>
  )
}

// ── SVG icons ──────────────────────────────────────────────────────────────────

function DashboardIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <rect x="1.5" y="1.5" width="5.5" height="7"   rx="1.2" stroke="currentColor" strokeWidth="1.3" />
    <rect x="9"   y="1.5" width="5.5" height="3.5" rx="1.2" stroke="currentColor" strokeWidth="1.3" />
    <rect x="9"   y="7"   width="5.5" height="7"   rx="1.2" stroke="currentColor" strokeWidth="1.3" />
    <rect x="1.5" y="10.5" width="5.5" height="4"  rx="1.2" stroke="currentColor" strokeWidth="1.3" />
  </svg>
}

function TimelineIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <circle cx="4"  cy="4"  r="1.6" stroke="currentColor" strokeWidth="1.25" />
    <circle cx="4"  cy="8"  r="1.6" stroke="currentColor" strokeWidth="1.25" />
    <circle cx="4"  cy="12" r="1.6" stroke="currentColor" strokeWidth="1.25" />
    <line x1="4" y1="5.6" x2="4" y2="6.4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
    <line x1="4" y1="9.6" x2="4" y2="10.4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
    <path d="M7 4h5.5M7 8h3.5M7 12h4.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
  </svg>
}

function BranchNavIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <circle cx="5" cy="4"  r="1.6" stroke="currentColor" strokeWidth="1.3" />
    <circle cx="5" cy="12" r="1.6" stroke="currentColor" strokeWidth="1.3" />
    <circle cx="11" cy="5" r="1.6" stroke="currentColor" strokeWidth="1.3" />
    <path d="M5 5.6V10.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    <path d="M5 5.6C5 7.2 11 7.2 11 5.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" fill="none" />
  </svg>
}

function ToolsIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <path d="M9.5 2.5a3 3 0 0 1-4 4L3 9a1.414 1.414 0 1 0 2 2l2.5-2.5a3 3 0 0 1 4-4l-1.5 1.5 1 1L12.5 5.5a3 3 0 0 1-3-3z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" fill="none" />
  </svg>
}

function PresenceIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <circle cx="6" cy="5.5" r="2" stroke="currentColor" strokeWidth="1.3" />
    <circle cx="11" cy="5.5" r="1.5" stroke="currentColor" strokeWidth="1.2" strokeOpacity="0.7" />
    <path d="M2 12c0-2.2 1.8-4 4-4s4 1.8 4 4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    <path d="M11 9c1.5 0 3 1 3 2.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeOpacity="0.7" />
  </svg>
}

function ActivityIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <path d="M1.5 8h3l1.5-4 2.5 9 1.5-5 1 2h3.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
}

function ContentBrowserIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <rect x="1.5" y="3" width="13" height="10" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
    <path d="M1.5 6h13" stroke="currentColor" strokeWidth="0.9" strokeOpacity="0.5" />
    <rect x="3.5" y="8" width="3.5" height="3" rx="0.8" stroke="currentColor" strokeWidth="1.1" />
    <path d="M9 8.5h3.5M9 10.5h2" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
  </svg>
}

function MapIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <rect x="1.5" y="1.5" width="6" height="8" rx="1.2" stroke="currentColor" strokeWidth="1.3" />
    <rect x="9"   y="1.5" width="5.5" height="4" rx="1.2" stroke="currentColor" strokeWidth="1.3" />
    <rect x="9"   y="7"   width="5.5" height="7" rx="1.2" stroke="currentColor" strokeWidth="1.3" />
    <rect x="1.5" y="11"  width="6"   height="3.5" rx="1.2" stroke="currentColor" strokeWidth="1.3" />
  </svg>
}

function HeatmapIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <rect x="1.5" y="1.5" width="5.5" height="5.5" rx="1" stroke="currentColor" strokeWidth="1.3" fill="currentColor" fillOpacity="0.35" />
    <rect x="9"   y="1.5" width="5.5" height="5.5" rx="1" stroke="currentColor" strokeWidth="1.3" fill="currentColor" fillOpacity="0.15" />
    <rect x="1.5" y="9"   width="5.5" height="5.5" rx="1" stroke="currentColor" strokeWidth="1.3" fill="currentColor" fillOpacity="0.55" />
    <rect x="9"   y="9"   width="5.5" height="5.5" rx="1" stroke="currentColor" strokeWidth="1.3" fill="currentColor" fillOpacity="0.75" />
  </svg>
}

function ForecastIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <path d="M2 13 L5 8 L8 10 L11 5 L14 7" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    <circle cx="14" cy="7" r="1.5" fill="currentColor" />
    <path d="M2 13h12" stroke="currentColor" strokeWidth="0.9" strokeOpacity="0.4" />
  </svg>
}

function LocksIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <rect x="3" y="7" width="10" height="7" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
    <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    <circle cx="8" cy="10.5" r="1" fill="currentColor" />
  </svg>
}

function LFSIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <ellipse cx="8" cy="4.5" rx="5" ry="2" stroke="currentColor" strokeWidth="1.3" />
    <path d="M3 4.5V11.5" stroke="currentColor" strokeWidth="1.3" />
    <path d="M13 4.5V11.5" stroke="currentColor" strokeWidth="1.3" />
    <ellipse cx="8" cy="11.5" rx="5" ry="2" stroke="currentColor" strokeWidth="1.3" />
    <ellipse cx="8" cy="8"    rx="5" ry="2" stroke="currentColor" strokeWidth="1.3" />
  </svg>
}

function CleanupIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <path d="M3 4h10l-1 9H4L3 4Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    <path d="M1.5 4h13" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    <path d="M6 4V2.5h4V4" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    <path d="M6.5 7v4M9.5 7v4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
  </svg>
}

function UnrealIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <polygon points="8,1.5 14,4.5 14,11.5 8,14.5 2,11.5 2,4.5" stroke="currentColor" strokeWidth="1.3" fill="none" strokeLinejoin="round" />
    <text x="8" y="10.5" textAnchor="middle" fill="currentColor" fontSize="6" fontFamily="sans-serif" fontWeight="700">UE</text>
  </svg>
}

function HooksIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <path d="M5 3v6a3 3 0 0 0 6 0V7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    <circle cx="11" cy="5.5" r="2" stroke="currentColor" strokeWidth="1.3" />
  </svg>
}

function ChangelogIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <rect x="2.5" y="1.5" width="11" height="13" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
    <path d="M5 5h6M5 8h6M5 11h4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
  </svg>
}

function OverviewIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <rect x="1.5" y="1.5" width="5.5" height="5.5" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
    <rect x="9"   y="1.5" width="5.5" height="5.5" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
    <rect x="1.5" y="9"   width="5.5" height="5.5" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
    <rect x="9"   y="9"   width="5.5" height="5.5" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
  </svg>
}

function SettingsIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <circle cx="8" cy="8" r="2.2" stroke="currentColor" strokeWidth="1.3" />
    <path d="M8 2v1.5M8 12.5V14M2 8h1.5M12.5 8H14M3.5 3.5l1 1M11.5 11.5l1 1M3.5 12.5l1-1M11.5 4.5l1-1" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
  </svg>
}

function ExplorerIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <rect x="1.5" y="3.5" width="13" height="10" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
    <path d="M1.5 6.5h13" stroke="currentColor" strokeWidth="0.9" strokeOpacity="0.5" />
    <path d="M4 5h.5M6 5h.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    <path d="M5.5 9.5L7 11l3.5-3.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
}

function TerminalIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <rect x="1.5" y="2.5" width="13" height="11" rx="2" stroke="currentColor" strokeWidth="1.3" />
    <path d="M4 6l3 2.5L4 11" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M9 11h3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
  </svg>
}

function LogsIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <rect x="2" y="2" width="12" height="12" rx="2" stroke="currentColor" strokeWidth="1.3" />
    <path d="M5 5.5h6M5 8h6M5 10.5h3.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
  </svg>
}

function SwitchRepoIcon({ size = 16 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <path d="M1.5 4.5h4.2l1 1.5h7.8v7.5h-13V4.5z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    <path d="M9.5 7.5l2 2-2 2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M6 9.5h5.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
  </svg>
}
