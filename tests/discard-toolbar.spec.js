const { test, expect } = require('@playwright/test')
const fs = require('node:fs')
const path = require('node:path')
const { component, find, store } = require('./renderer-harness')
const { DIST, git, tmpDir, cleanup } = require('./helpers')
const { gitService } = require(path.join(DIST, 'services/GitService'))
const flush = () => new Promise(resolve => setImmediate(resolve))

function harness(files, ipc, options = {}) {
  const confirmations = [], unlocked = [], errors = [], batches = [], prompts = []
  const c = component('src/components/changes/FileTree.tsx', {
    '@/ipc': { ipc: { mergeInProgress: async () => null, pausedOperation: async () => null, ...ipc } },
    '@/stores/operationStore': { useOperationStore: store({ run: (_, fn) => fn() }) },
    '@/stores/dialogStore': { useDialogStore: store({
      confirm: async args => { confirmations.push(args); return options.confirm !== false },
      prompt: async args => { prompts.push(args); return options.stashMessage ?? null },
    }) },
    '@/stores/authStore': { useAuthStore: store({ accounts: [{ userId: 'me', login: 'me' }], currentAccountId: 'me' }) },
    '@/stores/lockStore': { useLockStore: store({ unlockFiles: async (_, targets) => {
      batches.push(targets); unlocked.push(...targets.map(target => target.filePath))
      return options.unlockResult || { unlocked: targets.map(target => target.filePath), failed: [] }
    } }) },
    '@/stores/repoStore': { useRepoStore: store({ error: null }) },
  }, { alert: error => errors.push(error) })
  const props = { files, repoPath: options.repo || 'repo', locks: options.locks || files.map(file => ({ path: file.path, owner: { login: 'me' } })), currentUserName: null, onSelect() {}, onRefresh() {} }
  if (options.timeline) Object.assign(props, {
    deferredStagePaths: new Set(), onToggleDeferredStagePath() {}, onSetDeferredStagePaths() {},
  })
  const render = () => c.render('FileTree', props)
  return { c, render, confirmations, unlocked, errors, batches, prompts }
}
const changed = { path: 'changed.txt', indexStatus: 'M', workingStatus: 'M', staged: true }
const staged = { path: 'staged.txt', indexStatus: 'A', workingStatus: ' ', staged: true }
const added = { path: 'added.txt', indexStatus: '?', workingStatus: '?', staged: false }
const files = [changed, staged, added]
const level = { path: 'Content/Maps/Harbour.umap', indexStatus: ' ', workingStatus: 'M', staged: false }
const discardButton = tree => find(tree, node => node.props?.label === 'Discard')
const select = tree => {
  const dropdown = find(tree, node => node.type?.name === 'DiscardDropdown')
  return dropdown && { props: { ...dropdown.props, onChange: event => dropdown.props.onDiscard(event.target.value) } }
}
const clickRow = (h, filePath, modifiers = {}) => find(h.render(), node => node.props?.file?.path === filePath && node.props?.onSelect)
  .props.onSelect({ preventDefault() {}, ...modifiers })
const discardSelected = h => find(h.render(), node => node.props?.label === 'Discard selected')

test('Timeline range discard includes staged files and additions, preserves selection and locks on failure', async () => {
  const calls = []
  let fail = true
  const h = harness(files, {
    unstage: async (...args) => calls.push(['unstage', ...args]),
    discard: async (...args) => { calls.push(['discard', ...args]); if (fail) throw Error('open file') },
  }, { timeline: true })
  clickRow(h, changed.path)
  clickRow(h, added.path, { shiftKey: true })
  await discardSelected(h).props.onClick()
  expect(h.confirmations[0].message).toContain('3 selected files')
  expect(h.confirmations[0].message).toContain('all staged and unstaged edits')
  expect(h.confirmations[0].detail).toContain('deleted from disk')
  expect(h.unlocked).toEqual([])
  expect(discardSelected(h)).toBeTruthy()
  fail = false
  await discardSelected(h).props.onClick()
  expect(calls.slice(-3)).toEqual([
    ['unstage', 'repo', ['staged.txt']],
    ['discard', 'repo', ['changed.txt'], false],
    ['discard', 'repo', ['staged.txt', 'added.txt'], true],
  ])
  expect(h.unlocked).toEqual(files.map(file => file.path))
  expect(discardSelected(h)).toBeNull()
})

test('staged selection context menu scopes stash and keeps the selection on failure', async () => {
  const calls = []
  let fail = true
  const renamed = { ...staged, path: 'renamed.txt', indexStatus: 'R', originalPath: 'original.txt' }
  const h = harness([changed, renamed, added], {
    stashSave: async (...args) => {
      calls.push(args)
      if (fail) throw Error('edits overlap')
    },
  }, { timeline: true, stashMessage: 'Checkpoint' })
  clickRow(h, changed.path)
  clickRow(h, renamed.path, { ctrlKey: true })
  const openMenu = () => find(h.render(), node => node.props?.file?.path === renamed.path && node.props?.onMultiContextMenu)
    .props.onMultiContextMenu({ clientX: 10, clientY: 10 })
  const stash = () => find(h.render(), node => node.props?.label === 'Stash selected changes…')
  openMenu()
  expect(find(h.render(), node => node.props?.label === 'Discard all edits in 2 files…')).toBeTruthy()
  await stash().props.onClick()
  expect(h.prompts[0].message).toContain('Unstaged edits will stay in the working tree.')
  expect(calls[0]).toEqual(['repo', 'Checkpoint', [changed.path, renamed.path, renamed.originalPath], true])
  expect(h.errors[0]).toContain('edits overlap')
  expect(discardSelected(h)).toBeTruthy()
  fail = false
  openMenu()
  await stash().props.onClick()
  expect(discardSelected(h)).toBeNull()
})

test('selected discard cancellation preserves selection and never calls Git', async () => {
  const h = harness(files, { discard: async () => { throw Error('must not run') } }, { timeline: true, confirm: false })
  clickRow(h, changed.path)
  clickRow(h, staged.path, { shiftKey: true })
  await discardSelected(h).props.onClick()
  expect(h.errors).toEqual([])
  expect(h.unlocked).toEqual([])
  expect(discardSelected(h)).toBeTruthy()
})

test('selected Timeline discard restores renamed files and preserves unselected staging with real Git', async () => {
  const repo = tmpDir('discard-selected-')
  git(repo, 'init', '-q'); git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.com')
  fs.writeFileSync(path.join(repo, 'original.txt'), 'original')
  fs.writeFileSync(path.join(repo, 'changed.txt'), 'committed')
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base')
  git(repo, 'mv', 'original.txt', 'renamed.txt')
  fs.writeFileSync(path.join(repo, 'changed.txt'), 'staged edit'); git(repo, 'add', 'changed.txt')
  fs.writeFileSync(path.join(repo, 'added.txt'), 'selected addition'); git(repo, 'add', 'added.txt')
  fs.writeFileSync(path.join(repo, 'keep.txt'), 'keep staged'); git(repo, 'add', 'keep.txt')
  const statuses = await gitService.status(repo)
  const h = harness(statuses, {
    discard: (...args) => gitService.discard(...args), unstage: (...args) => gitService.unstage(...args),
  }, { repo, timeline: true })
  for (const filePath of ['renamed.txt', 'changed.txt', 'added.txt']) clickRow(h, filePath, { ctrlKey: true })
  await discardSelected(h).props.onClick()
  expect(h.errors).toEqual([])
  expect(fs.readFileSync(path.join(repo, 'original.txt'), 'utf8')).toBe('original')
  expect(fs.readFileSync(path.join(repo, 'changed.txt'), 'utf8')).toBe('committed')
  expect(fs.existsSync(path.join(repo, 'renamed.txt'))).toBe(false)
  expect(fs.existsSync(path.join(repo, 'added.txt'))).toBe(false)
  expect(git(repo, 'show', ':keep.txt')).toBe('keep staged')
  expect(git(repo, 'status', '--porcelain').trim()).toBe('A  keep.txt')
})

test.afterAll(cleanup)

test('default Discard restores tracked changes and deletes never-staged additions; locks release only after success', async () => {
  const calls = []
  const h = harness(files, { discardAll: async repo => calls.push(['all', repo]), discard: async (...args) => calls.push(['discard', ...args]) })
  discardButton(h.render()).props.onClick(); await flush()
  expect(calls).toEqual([['all', 'repo'], ['discard', 'repo', ['added.txt'], true]])
  expect(h.confirmations[0].detail).toContain('deleted from disk')
  expect(h.unlocked).toEqual(files.map(file => file.path))
  expect(h.batches).toHaveLength(1)
})

test('discard reports partial bulk-unlock failures without retrying the successful discard', async () => {
  let discards = 0
  const h = harness(files, { discardAll: async () => { discards++ }, discard: async () => {} }, {
    unlockResult: { unlocked: ['changed.txt'], failed: [{ filePath: 'staged.txt', error: 'offline' }] },
  })
  discardButton(h.render()).props.onClick(); await flush()
  expect(discards).toBe(1); expect(h.batches).toHaveLength(1)
  expect(h.errors[0]).toContain('Changes were discarded, but unlocking needs attention')
  expect(h.errors[0]).toContain('staged.txt: offline')
})

test('toolbar discard matches the level owner without regard to login casing and leaves other locks alone', async () => {
  const otherLevel = { ...level, path: 'Content/Maps/Other.umap' }
  const h = harness([level, otherLevel], { discardAll: async () => {} }, { timeline: true, locks: [
    { id: 'level-lock', path: level.path, owner: { login: 'Me' } },
    { id: 'other-lock', path: otherLevel.path, owner: { login: 'teammate' } },
  ] })
  discardButton(h.render()).props.onClick(); await flush()
  expect(h.errors).toEqual([])
  expect(h.batches).toEqual([[{ filePath: level.path, lockId: 'level-lock' }]])
})

test('right-click discard awaits the owned level unlock with its lock ID and reports a failed release', async () => {
  const calls = [], alerts = []
  let rejectUnlock
  const pendingUnlock = new Promise((_, reject) => { rejectUnlock = reject })
  const panel = component('src/components/changes/FileRow.tsx', {
    '@/ipc': { ipc: { discard: async (...args) => calls.push(['discard', ...args]) } },
    '@/stores/forecastStore': { useForecastStore: store({ conflicts: [] }) },
    '@/stores/assetViewerStore': { useAssetViewerStore: store({}) },
    '@/stores/lockStore': { useLockStore: store({ unlockFile: (...args) => {
      calls.push(['unlock', ...args])
      return pendingUnlock
    } }) },
    '@/stores/authStore': { useAuthStore: store({ isAdmin: () => false }) },
    '@/stores/dialogStore': { useDialogStore: store({ confirm: async () => true, alert: async args => alerts.push(args) }) },
  })
  const props = {
    repoPath: 'repo', currentUserName: 'me', file: level,
    lock: { id: 'level-lock', owner: { login: 'Me' } },
    onRefresh: () => calls.push(['refresh']),
  }
  const tree = panel.render('FileRow', props)
  find(tree, node => node.props?.onContextMenu).props.onContextMenu({ preventDefault() {}, clientX: 0, clientY: 0 })
  const menu = panel.render('FileRow', props)
  const discard = find(menu, node => node.props?.onClick?.name === 'doDiscard').props.onClick()
  await flush()
  expect(calls).toEqual([['discard', 'repo', [level.path], false], ['unlock', 'repo', level.path, false, 'level-lock']])
  rejectUnlock(Error('offline'))
  await discard
  expect(calls.at(-1)).toEqual(['refresh'])
  expect(alerts[0].message).toContain('offline')
  expect(alerts[0].message).toContain(level.path)
})

test('dropdown Changed and Added keep the opposite group intact, and cancellation performs no mutation', async () => {
  for (const scope of ['changed', 'added']) {
    const calls = []
    const h = harness(files, { discard: async (...args) => calls.push(['discard', ...args]), unstage: async (...args) => calls.push(['unstage', ...args]) })
    select(h.render()).props.onChange({ target: { value: scope } }); await flush()
    expect(calls).toEqual(scope === 'changed'
      ? [['discard', 'repo', ['changed.txt'], false]]
      : [['unstage', 'repo', ['staged.txt']], ['discard', 'repo', ['staged.txt', 'added.txt'], true]])
    expect(h.unlocked).toEqual(scope === 'changed' ? ['changed.txt'] : ['staged.txt', 'added.txt'])
    const cancelled = harness(files, { discardAll: async () => { throw Error('must not run') } }, { confirm: false })
    discardButton(cancelled.render()).props.onClick(); await flush()
    expect(cancelled.errors).toEqual([]); expect(cancelled.unlocked).toEqual([])
  }
})

test('added-only changes enable Discard; empty groups disable their dropdown item; a failure keeps locks', async () => {
  const h = harness([added], { discardAll: async () => {}, discard: async () => { throw Error('file is open') } })
  expect(discardButton(h.render()).props.disabled).toBe(false)
  expect(select(h.render()).props.changedDisabled).toBe(true)
  discardButton(h.render()).props.onClick(); await flush()
  expect(h.errors).toContain('Error: file is open'); expect(h.unlocked).toEqual([])
  const failedReset = harness(files, { discardAll: async () => { throw Error('restore rejected') }, discard: async () => { throw Error('must not delete') } })
  discardButton(failedReset.render()).props.onClick(); await flush()
  expect(failedReset.errors).toEqual(['Error: restore rejected']); expect(failedReset.unlocked).toEqual([])
})

test('a merge retains Abort Merge and does not offer destructive Added/Changed options', async () => {
  const calls = []
  const h = harness(files, { mergeInProgress: async () => ({ mergedBranch: 'feature' }), discardAll: async () => calls.push('abort') })
  h.render(); h.c.effects.forEach(effect => effect()); await flush()
  const tree = h.render()
  expect(select(tree)).toBeNull()
  find(tree, node => node.props?.label === 'Abort Merge').props.onClick(); await flush()
  expect(calls).toEqual(['abort']); expect(h.unlocked).not.toContain('added.txt')
})

test('real Git toolbar scopes preserve exact staged/unstaged state for the group kept, including an unborn repository', async () => {
  for (const scope of ['all', 'changed', 'added', 'unborn-added']) {
    const repo = tmpDir('discard-toolbar-')
    git(repo, 'init', '-q'); git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.com')
    git(repo, 'config', 'core.autocrlf', 'false')
    const unborn = scope === 'unborn-added'
    if (!unborn) {
      fs.writeFileSync(path.join(repo, 'changed.txt'), 'committed\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base')
      fs.writeFileSync(path.join(repo, 'changed.txt'), 'staged\n'); git(repo, 'add', 'changed.txt')
      fs.writeFileSync(path.join(repo, 'changed.txt'), 'unstaged\n')
    }
    fs.writeFileSync(path.join(repo, 'staged.txt'), 'staged addition\n'); git(repo, 'add', 'staged.txt')
    fs.writeFileSync(path.join(repo, 'staged.txt'), 'unstaged addition\n')
    fs.writeFileSync(path.join(repo, 'added.txt'), 'never staged\n')
    const h = harness(unborn ? [staged, added] : files, {
      discardAll: repo => gitService.discardAll(repo),
      discard: (...args) => gitService.discard(...args), unstage: (...args) => gitService.unstage(...args),
    }, { repo })
    if (scope === 'all') discardButton(h.render()).props.onClick()
    else select(h.render()).props.onChange({ target: { value: scope === 'unborn-added' ? 'added' : scope } })
    for (let i = 0; i < 500 && h.unlocked.length === 0 && h.errors.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
    expect(h.errors).toEqual([]); expect(h.unlocked.length).toBeGreaterThan(0)
    if (scope === 'changed') {
      expect(fs.readFileSync(path.join(repo, 'changed.txt'), 'utf8')).toBe('committed\n')
      expect(git(repo, 'show', ':staged.txt')).toBe('staged addition\n')
      expect(fs.readFileSync(path.join(repo, 'staged.txt'), 'utf8')).toBe('unstaged addition\n')
      expect(fs.existsSync(path.join(repo, 'added.txt'))).toBe(true)
    } else {
      expect(fs.existsSync(path.join(repo, 'staged.txt'))).toBe(false)
      expect(fs.existsSync(path.join(repo, 'added.txt'))).toBe(false)
      if (scope === 'all' || unborn) expect(git(repo, 'status', '--porcelain')).toBe('')
      else {
        expect(git(repo, 'show', ':changed.txt')).toBe('staged\n')
        expect(fs.readFileSync(path.join(repo, 'changed.txt'), 'utf8')).toBe('unstaged\n')
      }
    }
  }
})

test('Discard Changed restores a staged rename without discarding an unrelated staged addition', async () => {
  const repo = tmpDir('discard-rename-')
  git(repo, 'init', '-q'); git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.com')
  fs.writeFileSync(path.join(repo, 'original.txt'), 'original')
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base')
  git(repo, 'mv', 'original.txt', 'renamed.txt')
  fs.writeFileSync(path.join(repo, 'new.txt'), 'keep'); git(repo, 'add', 'new.txt')
  const statuses = await gitService.status(repo)
  expect(statuses.find(file => file.indexStatus === 'R').originalPath).toBe('original.txt')
  const h = harness(statuses, { discard: (...args) => gitService.discard(...args), unstage: (...args) => gitService.unstage(...args) }, { repo })
  select(h.render()).props.onChange({ target: { value: 'changed' } })
  for (let i = 0; i < 500 && h.unlocked.length === 0 && h.errors.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
  expect(h.errors).toEqual([]); expect(h.unlocked).toEqual(['renamed.txt'])
  expect(fs.readFileSync(path.join(repo, 'original.txt'), 'utf8')).toBe('original')
  expect(fs.existsSync(path.join(repo, 'renamed.txt'))).toBe(false)
  expect(git(repo, 'show', ':new.txt')).toBe('keep')
})

test('a paused revert offers its own resolver and abort, without the merge or discard actions', async () => {
  const calls = []
  const h = harness(files, {
    pausedOperation: async () => ({ kind: 'revert', head: 'abc', subject: 'Old', branch: 'main', remaining: 0, unresolvedFiles: [] }),
    mergeInProgress: async () => { calls.push('merge'); return null },
    pausedOperationAbort: async repo => calls.push(['abort', repo]), discardAll: async () => calls.push('discard'),
  })
  h.render(); h.c.effects.forEach(effect => effect()); await flush()
  const tree = h.render()
  expect(select(tree)).toBeNull()
  expect(find(tree, node => node.props?.label === 'Resolve Revert…')).toBeTruthy()
  find(tree, node => node.props?.label === 'Abort Revert').props.onClick(); await flush()
  expect(h.confirmations[0].message).toContain('in-progress revert')
  expect(calls).toEqual([['abort', 'repo']])
})
