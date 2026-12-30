import React, { useCallback, useEffect, useRef, useState } from 'react'
import { ipc } from '@/ipc'
import { useAuthStore } from '@/stores/authStore'
import { useDialogStore } from '@/stores/dialogStore'
import { useEnginePluginStore } from '@/stores/enginePluginStore'
import { useRepoStore } from '@/stores/repoStore'
import { markEnginePluginsSeen } from '@/lib/useEnginePluginNotice'
import { AppCheckbox } from '@/components/ui/AppCheckbox'
import { cn } from '@/lib/utils'
import type { DriveZip, EnginePluginOverview, PluginPlanItem } from '../../../electron/enginePluginTypes'

const message = (error: unknown) => String(error).replace(/^(?:Error:\s*)+/, '')
const size = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB` : `${Math.max(bytes / 1024 ** 2, 0.1).toFixed(1)} MB`
const zipLabel = (zip: { name: string; folder: string }) => zip.folder ? `${zip.folder}/${zip.name}` : zip.name
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`
/** Folder below Marketplace, where every plugin lives; anything else keeps its full path. */
const shortDir = (dir: string) => dir.replace(/^.*[\\/]Engine[\\/]Plugins[\\/]Marketplace[\\/]/i, '')
const timeLeft = (startedAt: number, done: number, total: number) => {
  const elapsed = Date.now() - startedAt
  if (elapsed < 4000 || !done) return ''
  const minutes = Math.ceil(elapsed * (total - done) / done / 60_000)
  return minutes <= 1 ? ', about a minute left' : `, about ${minutes} min left`
}
const canApply = (item: PluginPlanItem) => item.status === 'new' || item.status === 'update' || item.status === 'retired'
/** A dropped plugin someone installed by hand is only removed if the user picks it. */
const isDefault = (item: PluginPlanItem) => canApply(item) && (item.status !== 'retired' || item.managed)
const STATUS: Record<PluginPlanItem['status'], { label: string; color: string }> = {
  new:     { label: 'New',             color: 'text-lg-success' },
  update:  { label: 'Update',          color: 'text-lg-warning' },
  retired: { label: 'Remove',          color: 'text-lg-error' },
  blocked: { label: 'Cannot install',  color: 'text-lg-error' },
  current: { label: 'Up to date',      color: 'text-lg-text-secondary' },
}

/** `tool` is the version in Tools: only installing, at that panel's text size. Publishing stays in the Unreal panel. */
export function EnginePluginsSection({ repoPath, tool = false }: { repoPath: string; tool?: boolean }) {
  const isAdmin = useAuthStore(s => s.isAdmin(repoPath)) && !tool
  const syncTick = useRepoStore(s => s.syncTick)
  const confirm = useDialogStore(s => s.confirm)
  const { task, plan: anyPlan, outcome: anyOutcome, check, publish, install, cancel } = useEnginePluginStore()
  const [overview, setOverview] = useState<EnginePluginOverview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [picked, setPicked] = useState('')
  const [changed, setChanged] = useState<Record<string, boolean>>({})
  const [folderUrl, setFolderUrl] = useState('')
  const [zips, setZips] = useState<DriveZip[] | null>(null)
  const [loading, setLoading] = useState(false)
  const request = useRef(0)
  useEffect(() => {
    useEnginePluginStore.setState(s => ({ viewers: s.viewers + 1 }))
    return () => useEnginePluginStore.setState(s => ({ viewers: s.viewers - 1 }))
  }, [])

  const load = useCallback(async () => {
    const id = ++request.current
    try {
      const next = await ipc.uePluginsOverview(repoPath)
      if (id !== request.current) return
      setOverview(next)
      if (next.config) markEnginePluginsSeen(repoPath, next.config.packages.map(p => p.indexSha256).join())
      setFolderUrl(typed => typed || (next.config?.folderUrl ?? ''))
      setError(null)
    } catch (e) { if (id === request.current) setError(message(e)) }
  }, [repoPath])

  const outcome = anyOutcome?.repoPath === repoPath ? anyOutcome : null
  useEffect(() => { void load(); return () => { request.current++ } }, [load, outcome, syncTick])

  const packages = overview?.config?.packages ?? []
  const selected = packages.find(p => p.fileId === picked)
    ?? packages.find(p => p.engineVersion === overview?.engine?.version) ?? packages[0] ?? null
  const plan = anyPlan && selected && anyPlan.repoPath === repoPath && anyPlan.fileId === selected.fileId && anyPlan.engine.root === overview?.engine?.root ? anyPlan : null
  useEffect(() => { setChanged({}) }, [plan?.token])

  // Look once when the panel opens; retrying after a failure is up to the user.
  const autoChecked = useRef('')
  useEffect(() => {
    const wanted = selected && overview?.engine ? `${repoPath}\0${selected.fileId}\0${selected.indexSha256}\0${overview.engine.root}` : ''
    if (!wanted || task || autoChecked.current === wanted) return
    // A plan from an earlier visit is still good; one from before a newly published zip is not.
    const reuse = plan && !autoChecked.current
    autoChecked.current = wanted
    if (reuse) return
    void check(repoPath, selected!.fileId)
  }, [repoPath, selected, overview, plan, task, check])

  const isChosen = (item: PluginPlanItem) => canApply(item) && (changed[item.name] ?? isDefault(item))
  const listed = plan?.items.filter(item => item.status !== 'current') ?? []
  const chosen = listed.filter(isChosen)
  const upToDate = (plan?.items.length ?? 0) - listed.length
  const download = chosen.reduce((sum, item) => sum + item.downloadBytes, 0)
  const removes = chosen.flatMap(item => item.removes)

  const selectable = listed.filter(canApply)
  const pick = (items: PluginPlanItem[], value: boolean) => setChanged(prev => ({ ...prev, ...Object.fromEntries(items.map(item => [item.name, value])) }))

  const update = async () => {
    if (!plan || !selected || !chosen.length) return
    const folders = (retired: boolean) => chosen.filter(item => (item.status === 'retired') === retired).flatMap(item => item.removes)
    const replaced = folders(false), removed = folders(true)
    const list = (title: string, dirs: string[]) => dirs.length ? [`${title}:\n${dirs.map(dir => `  ${shortDir(dir)}`).join('\n')}`] : []
    const losses = [replaced.length && `${plural(replaced.length, 'folder')} will be replaced`, removed.length && `${plural(removed.length, 'folder')} will be removed`].filter(Boolean).join(' and ')
    const ok = await confirm({
      title: `Update ${plural(chosen.length, 'engine plugin')}?`,
      message: [
        download ? `Downloads ${size(download)}.` : '',
        `Every Unreal Engine ${plan.engine.version} project on this computer uses these plugins.`,
        losses && `${losses}. Any changes you made inside them are permanently lost.`,
        'Close Unreal Editor first.',
      ].filter(Boolean).join(' '),
      detail: [...list('Replaced', replaced), ...list('Removed, no longer in the team set', removed)].join('\n\n') || undefined,
      confirmLabel: 'Update plugins',
      danger: removes.length > 0,
    })
    if (ok) await install(repoPath, selected.fileId, chosen.map(item => item.name))
  }

  const attempt = async (work: () => Promise<void>) => {
    setLoading(true); setError(null)
    try { await work() } catch (e) { setError(message(e)) } finally { setLoading(false) }
  }
  const chooseEngine = () => attempt(async () => { if (await ipc.uePluginsChooseEngine(repoPath)) await load() })
  const listZips = () => attempt(async () => setZips(await ipc.uePluginsListZips(repoPath)))
  const saveFolder = () => attempt(async () => {
    setFolderUrl((await ipc.uePluginsSaveFolder(repoPath, folderUrl)).folderUrl)
    await load()
    setZips(await ipc.uePluginsListZips(repoPath))
  })

  const showInTools = (show: boolean) => attempt(async () => { await ipc.uePluginsShowInTools(repoPath, show); await load() })

  const progress = task?.progress
  const percent = progress?.totalBytes ? Math.floor(progress.doneBytes / progress.totalBytes * 100) : null
  const taskLabel = !task ? '' : task.repoPath !== repoPath ? 'Working on the engine plugins of another project…' : task.cancelling ? 'Cancelling…'
    : task.kind === 'check' ? 'Comparing your installed plugins with the team set. The first time can take a while…'
    : progress?.phase === 'waiting' ? 'Downloaded. Close every Unreal Editor window and the update finishes by itself.'
    : progress?.phase === 'installing' ? 'Replacing plugin folders…'
    : progress && percent !== null ? `${task.kind === 'publish' ? 'Reading zip' : 'Downloading'}: ${size(progress.doneBytes)} of ${size(progress.totalBytes)} (${percent}%)${timeLeft(task.phaseStartedAt, progress.doneBytes, progress.totalBytes)}`
    : 'Starting…'

  return (
    <div className={cn('space-y-2', tool ? 'text-xs' : 'px-3 py-2 text-[10px]')}>
      {(error || outcome?.error) && (
        <div role="alert" className="px-3 py-2 bg-lg-error/10 border border-lg-error/40 rounded text-lg-error whitespace-pre-wrap">{error || outcome?.error}</div>
      )}
      {!overview && !error && <div className="text-lg-text-secondary animate-pulse">Checking…</div>}
      {overview && !packages.length && (
        <p className="text-lg-text-secondary">
          {isAdmin ? 'Publish a plugin zip below so your team can install it from here.' : 'No engine plugins are published for this project. A repository admin can set this up.'}
        </p>
      )}
      {overview?.engineProblem && packages.length > 0 && (
        <div className="flex items-center gap-3 flex-wrap">
          <span className="text-lg-warning">{overview.engineProblem}</span>
          <Button accent disabled={loading || !!task} onClick={() => void chooseEngine()}>Choose engine folder</Button>
        </div>
      )}

      {selected && overview?.engine && (
        <>
          <div className="flex items-center gap-2 flex-wrap">
            {packages.length > 1 ? (
              <select aria-label="Plugin zip" value={selected.fileId} disabled={!!task} onChange={e => setPicked(e.target.value)}
                className="h-6 px-1 rounded bg-lg-bg-primary border border-lg-border text-lg-text-primary">
                {packages.map(p => <option key={p.fileId} value={p.fileId}>{zipLabel(p)}{p.engineVersion ? ` (UE ${p.engineVersion})` : ''}</option>)}
              </select>
            ) : <span className="text-lg-text-primary font-semibold">{zipLabel(selected)}</span>}
            <span className="text-lg-text-secondary">for UE {overview.engine.version}</span>
            <Button disabled={!!task} onClick={() => void check(repoPath, selected.fileId)}>Check again</Button>
          </div>

          <div className="flex items-center gap-2 flex-wrap text-lg-text-secondary">
            <span className="break-all">Engine: {overview.engine.root}</span>
            <Button disabled={loading || !!task} onClick={() => void chooseEngine()}>Change folder</Button>
          </div>

          {plan && !listed.length && !task && <div className="text-lg-success">✓ {upToDate === 1 ? 'The team plugin is' : `All ${upToDate} team plugins are`} up to date.</div>}
          {plan && listed.length > 0 && !task && (
            <div className="flex items-center gap-3 flex-wrap">
              <Button accent large={tool} disabled={!chosen.length} onClick={() => void update()}>
                {chosen.length ? `Update ${plural(chosen.length, 'plugin')}${download ? ` (${size(download)})` : ''}` : 'Select plugins to update'}
              </Button>
              <span className="text-lg-text-secondary">
                {selectable.length ? `${plural(selectable.length, 'change')} available` : 'No plugin can be updated'}{upToDate > 0 && `, ${upToDate} already up to date`}
              </span>
            </div>
          )}
        </>
      )}

      {task && (
        <div role="status" className={cn('space-y-2 rounded border px-3 py-2', progress?.phase === 'waiting' ? 'border-lg-warning/50 text-lg-warning' : 'border-lg-border text-lg-text-primary')}>
          <div className="flex items-center gap-2">
            <span className="flex-1">{taskLabel}</span>
            {task.repoPath === repoPath && progress?.phase !== 'installing' && <Button disabled={task.cancelling} onClick={cancel}>Cancel</Button>}
          </div>
          {percent !== null && task.repoPath === repoPath && (
            <div role="progressbar" aria-label="Engine plugins" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} className="h-1.5 rounded bg-lg-border overflow-hidden">
              <div className="h-full bg-lg-accent" style={{ width: `${percent}%` }} />
            </div>
          )}
          {task.kind === 'install' && progress?.phase === 'downloading' && <div className="text-lg-text-secondary">You can keep using Lucid Git. Nothing in Unreal changes until the download finishes.</div>}
        </div>
      )}

      {plan && listed.length > 0 && (
        <div className="border border-lg-border rounded">
          {selectable.length > 1 && (
            <div className="flex items-center gap-2 px-2 py-1.5 border-b border-lg-border text-lg-text-secondary">
              <AppCheckbox size={14} label="Select all plugins" checked={chosen.length > 0} indeterminate={chosen.length > 0 && chosen.length < selectable.length} disabled={!!task}
                onChange={() => pick(selectable, chosen.length < selectable.length)} />
              <span>{chosen.length} of {selectable.length} selected</span>
            </div>
          )}
          <ul className={cn('divide-y divide-lg-border/50', !tool && 'max-h-72 overflow-y-auto')}>
            {listed.map(item => (
              <li key={item.name} className="flex items-start gap-2 px-2 py-1.5">
                <AppCheckbox size={14} label={`Select ${item.friendlyName}`} checked={isChosen(item)} disabled={!!task || !canApply(item)}
                  onChange={value => pick([item], value)} />
                <div className="min-w-0 flex-1">
                  <div className="flex gap-2">
                    <span className="text-lg-text-primary font-semibold truncate" title={`${item.name}.uplugin`}>{item.friendlyName}</span>
                    <span className={cn('shrink-0', STATUS[item.status].color)}>{STATUS[item.status].label}</span>
                    <span className="ml-auto shrink-0 text-lg-text-secondary">
                      {item.installedVersion && item.version && item.installedVersion !== item.version ? `${item.installedVersion} → ${item.version}` : item.version ?? item.installedVersion}
                      {item.downloadBytes > 0 && ` · ${size(item.downloadBytes)}`}
                    </span>
                  </div>
                  {item.removes.map(dir => <div key={dir} title={dir} className="text-lg-text-secondary break-all">{item.status === 'retired' ? 'Removes' : 'Replaces'} folder {shortDir(dir)}</div>)}
                  {item.note && <div className="text-lg-text-secondary break-words">{item.note}</div>}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {outcome?.cancelled && !task && <div className="text-lg-text-secondary">Cancelled. Nothing was changed.</div>}
      {outcome?.installed && (
        <div className="text-lg-success">
          ✓ {outcome.installed.installed.length} installed{outcome.installed.removed.length ? `, ${outcome.installed.removed.length} removed` : ''}. Open Unreal Editor to load them.
        </div>
      )}
      {outcome?.published && (
        <div className="space-y-1">
          <div className="text-lg-success">
            ✓ {outcome.published.package.name}: {outcome.published.package.plugins.length} plugins published. Commit and push .lucid-git/engine-plugins.json to share this with your team.
          </div>
          {outcome.published.warnings.map(warning => <div key={warning} className="text-lg-warning">{warning}</div>)}
        </div>
      )}

      {isAdmin && overview && (
        <div className="border-t border-lg-border/50 pt-2 space-y-2">
          <div className="text-lg-text-primary font-semibold">Publish plugins (admin)</div>
          <p className="text-lg-text-secondary">
            Google Drive folder shared as "Anyone with the link". Each .zip holds plugin folders. Anyone who has the link can download them.
          </p>
          <div className="flex items-center gap-2">
            <input aria-label="Google Drive folder link" value={folderUrl} onChange={e => setFolderUrl(e.target.value)} placeholder="https://drive.google.com/drive/folders/…"
              className="flex-1 min-w-0 h-6 px-2 rounded bg-lg-bg-primary border border-lg-border text-lg-text-primary" />
            <Button disabled={loading || !!task || !folderUrl.trim() || folderUrl === overview.config?.folderUrl} onClick={() => void saveFolder()}>Save folder</Button>
            {overview.config && <Button disabled={loading || !!task} onClick={() => void listZips()}>{loading ? 'Loading…' : 'Show zips'}</Button>}
          </div>
          {overview.config && (
            <div className="flex items-start gap-2">
              <AppCheckbox size={14} label="Show Engine Plugins in Tools" checked={overview.config.showInTools !== false} disabled={loading || !!task} onChange={show => void showInTools(show)} />
              <div>
                <div className="text-lg-text-primary">Show Engine Plugins in Tools</div>
                <div className="text-lg-text-secondary">Lets every member install the published plugins. Commit and push .lucid-git/engine-plugins.json to apply this for your team.</div>
              </div>
            </div>
          )}
          {zips && !zips.length && <div className="text-lg-warning">No .zip files were found in this folder.</div>}
          {zips?.map(zip => {
            const published = packages.find(p => p.fileId === zip.fileId)
            return (
              <div key={zip.fileId} className="flex items-center gap-2">
                <span className="text-lg-text-primary truncate" title={zipLabel(zip)}>{zipLabel(zip)}</span>
                <span className="flex-1 text-lg-text-secondary">
                  {zip.modified}{published && ` · published ${new Date(published.publishedAt).toLocaleDateString()}, ${published.plugins.length} plugins`}
                </span>
                <Button accent disabled={!!task} onClick={() => void publish(repoPath, zip.fileId)}>{published ? 'Publish again' : 'Publish'}</Button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function Button({ children, onClick, disabled, accent, large }: { children: React.ReactNode; onClick: () => void; disabled?: boolean; accent?: boolean; large?: boolean }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} className={cn(
      'rounded border transition-colors disabled:opacity-40 shrink-0', large ? 'px-4 h-8 font-semibold' : 'px-3 h-6',
      accent ? 'border-lg-accent text-lg-accent hover:bg-lg-accent/10' : 'border-lg-border text-lg-text-secondary hover:border-lg-accent hover:text-lg-accent',
    )}>{children}</button>
  )
}
