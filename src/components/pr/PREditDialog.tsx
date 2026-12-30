import React, { useCallback, useEffect, useRef, useState } from 'react'
import { ipc, PullRequest, PullRequestDetails } from '@/ipc'
import { usePRStore } from '@/stores/prStore'
import { useRepoStore } from '@/stores/repoStore'
import { useStatusToastStore } from '@/stores/statusToastStore'
import { useDialogOverlayDismiss } from '@/lib/useDialogOverlayDismiss'
import { BranchChip, Btn, Label, PRIcon, SelectInput, TextArea, TextInput, normalizeBranchName, parseGitHubSlug } from './PRDialog'

export function PREditDialog() {
  const { editing, remoteUrl, closeDialog } = usePRStore()
  const slug = remoteUrl ? parseGitHubSlug(remoteUrl) : null
  if (!editing || !slug) return null
  return <PREditForm key={`${slug}#${editing.number}`} pr={editing} slug={slug} onClose={closeDialog} />
}

export function PREditForm({ pr, slug, onClose }: { pr: PullRequest; slug: string; onClose: () => void }) {
  const branches = useRepoStore(s => s.branches)
  const bumpPrTick = useRepoStore(s => s.bumpPrTick)
  const showStatusToast = useStatusToastStore(s => s.show)

  // What GitHub holds now. Only fields that differ from it are sent, so a
  // teammate's edit to another field survives.
  const [saved, setSaved] = useState<PullRequestDetails | null>(null)
  const [title, setTitle] = useState(pr.title)
  const [body, setBody] = useState('')
  const [base, setBase] = useState(pr.baseBranch)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const savingRef = useRef(false)
  const [owner, repo] = slug.split('/')

  useEffect(() => {
    let cancelled = false
    setError(null)
    ipc.githubGetPR({ owner, repo, prNumber: pr.number })
      .then(details => {
        if (cancelled) return
        if (details.state !== 'open') {
          setError(`PR #${pr.number} is no longer open.`)
          bumpPrTick()
          return
        }
        setTitle(details.title)
        setBody(details.body)
        setBase(details.baseBranch)
        setSaved(details)
      })
      .catch(e => { if (!cancelled) setError('Could not load the pull request. ' + String(e).replace(/^Error:\s*/, '')) })
    return () => { cancelled = true }
  }, [owner, repo, pr.number, loadAttempt, bumpPrTick])

  const requestClose = useCallback(() => { if (!savingRef.current) onClose() }, [onClose])
  const overlayDismiss = useDialogOverlayDismiss(requestClose)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') requestClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [requestClose])

  const baseOptions = Array.from(new Set([
    base,
    pr.baseBranch,
    ...branches.map(b => normalizeBranchName(b.displayName || b.name)),
  ])).filter(name => name && name !== pr.headBranch)

  const changes = saved ? {
    ...(title.trim() !== saved.title ? { title: title.trim() } : {}),
    ...(body !== saved.body ? { body } : {}),
    ...(base !== saved.baseBranch ? { base } : {}),
  } : {}
  const canSave = !!saved && !saving && title.trim().length > 0 && Object.keys(changes).length > 0
  const locked = !saved || saving

  const save = async () => {
    if (!canSave || savingRef.current) return
    savingRef.current = true
    setSaving(true)
    setError(null)
    try {
      await ipc.githubUpdatePR({ owner, repo, prNumber: pr.number, ...changes })
      bumpPrTick()
      showStatusToast(`PR #${pr.number} updated.`)
      onClose()
    } catch (e) {
      setError(String(e).replace(/^Error:\s*/, ''))
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  return (
    <div
      {...overlayDismiss}
      style={{
        position: 'fixed', inset: 0, zIndex: 1000,
        background: 'rgba(0,0,0,0.65)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        fontFamily: 'var(--lg-font-ui)',
      }}
    >
      <div role="dialog" aria-modal="true" aria-label={`Edit pull request #${pr.number}`} style={{
        width: 640, maxWidth: '96vw', background: '#131720',
        border: '1px solid #1e2a3d', borderRadius: 12,
        boxShadow: '0 24px 64px rgba(0,0,0,0.6)', overflow: 'hidden',
      }}>
        <div style={{
          display: 'flex', alignItems: 'center', gap: 9,
          padding: '14px 18px', borderBottom: '1px solid #18202e', background: 'rgba(0,0,0,0.15)',
        }}>
          <PRIcon />
          <span style={{ flex: 1, fontSize: 14, fontWeight: 700, color: '#c8d0e8', letterSpacing: '-0.02em' }}>
            Edit Pull Request #{pr.number}
          </span>
          <span style={{ fontFamily: 'var(--lg-font-mono)', fontSize: 10, color: '#7b8499' }}>{slug}</span>
        </div>

        <div style={{ padding: '20px 20px 18px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 18 }}>
            <BranchChip label={pr.headBranch} color="#a78bfa" />
            <span style={{ color: '#283047', fontSize: 13 }}>→</span>
            <SelectInput value={base} onChange={setBase} options={baseOptions} disabled={locked} />
          </div>

          <div style={{ marginBottom: 14 }}>
            <Label>Title</Label>
            <TextInput value={title} onChange={setTitle} placeholder="PR title" disabled={locked} />
          </div>

          <div style={{ marginBottom: 16 }}>
            <Label>Description</Label>
            <TextArea
              value={body}
              onChange={setBody}
              placeholder={saved ? 'What does this PR do? Why is it needed?' : error ? '' : 'Loading…'}
              disabled={locked}
              rows={8}
            />
          </div>

          {error && (
            <div role="alert" style={{
              marginBottom: 14, padding: '9px 12px', borderRadius: 6,
              background: 'rgba(232,69,69,0.08)', border: '1px solid rgba(232,69,69,0.25)',
              fontSize: 12, color: '#e84545', lineHeight: 1.5,
            }}>{error}</div>
          )}

          <div style={{ display: 'flex', gap: 8 }}>
            <Btn label="View on GitHub ↗" onClick={() => ipc.openExternal(pr.htmlUrl)} />
            <div style={{ flex: 1 }} />
            <Btn label="Cancel" onClick={requestClose} disabled={saving} />
            {!saved && error
              ? <Btn label="Retry" onClick={() => setLoadAttempt(n => n + 1)} primary />
              : <Btn label={saving ? 'Saving…' : 'Save changes'} onClick={save} disabled={!canSave} primary />}
          </div>
        </div>
      </div>
    </div>
  )
}
