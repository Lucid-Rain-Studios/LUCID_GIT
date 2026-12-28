const { test, expect, _electron: electron } = require('@playwright/test')
const fs = require('fs')
const path = require('path')
const { pathToFileURL } = require('url')
const { git, tmpDir, cleanup } = require('./helpers')

test.afterAll(cleanup)

/** Two files conflict, so finishing the merge resolves more than one. */
function repository(conflict) {
  const dir = tmpDir('lg-merge-bar-')
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.name', 'Merge Test')
  git(dir, 'config', 'user.email', 'merge@example.com')
  git(dir, 'config', 'core.autocrlf', 'false')
  const write = (branch, files) => { for (const file of files) fs.writeFileSync(path.join(dir, file), branch + '\n') }
  write('base', ['a.txt', 'b.txt'])
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'Base')
  git(dir, 'checkout', '-qb', 'conflict-fix')
  write('feature', conflict ? ['a.txt', 'b.txt'] : ['incoming.txt'])
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'Incoming work')
  git(dir, 'checkout', '-q', 'main')
  write('main', conflict ? ['a.txt', 'b.txt'] : ['ours.txt'])
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'Main work')
  return dir
}

async function launch(dir) {
  const env = { ...process.env, LUCID_MERGE_TEST_USER_DATA: tmpDir('lg-merge-bar-data-') }
  delete env.ELECTRON_RUN_AS_NODE
  const app = await electron.launch({
    executablePath: path.join(__dirname, '../node_modules/electron/dist', fs.readFileSync(path.join(__dirname, '../node_modules/electron/path.txt'), 'utf8').trim()),
    args: ['-r', path.join(__dirname, '../node_modules/playwright-core/lib/server/electron/loader.js'), path.join(__dirname, 'fixtures/merge-window-app.cjs')],
    env,
  })
  const parent = await app.firstWindow()
  // The fixture is still loading its own page when the window appears.
  await expect(parent.getByRole('heading', { name: 'Repository' })).toBeVisible()
  await parent.goto(pathToFileURL(path.join(__dirname, '../dist-renderer/index.html')).href)
  await parent.evaluate(repo => localStorage.setItem('lucid-git:recent-repos', JSON.stringify([repo])), dir)
  await parent.reload()
  await parent.getByRole('button', { name: 'Branches', exact: true }).click()
  await parent.getByTitle('Preview "conflict-fix"', { exact: true }).hover()
  return { app, parent, bar: parent.locator('footer') }
}

async function openMerge(app, parent) {
  const next = app.waitForEvent('window')
  await parent.getByTitle('Merge "conflict-fix" into main', { exact: true }).click()
  return next
}

test('the main window bar shows every step of a merge that runs in its own window', async () => {
  const dir = repository(false)
  const { app, parent, bar } = await launch(dir)
  try {
    await app.evaluate(() => {
      const service = global.mergeTestGitService
      const preview = service.mergePreview.bind(service), merge = service.merge.bind(service)
      service.mergePreview = async (...args) => { await new Promise(resolve => { global.finishPreview = resolve }); return preview(...args) }
      service.merge = async (repo, branch, onProgress) => {
        global.mergeStep = onProgress
        await new Promise(resolve => { global.finishMerge = resolve })
        return merge(repo, branch, onProgress)
      }
    })
    const merge = await openMerge(app, parent)
    // Analysis runs while the Merge window is open in front of the main one.
    await expect(bar).toContainText('Analyzing merge with conflict-fix')
    await expect(merge.getByRole('status')).toContainText('Analyzing merge with conflict-fix')
    await expect(merge.locator('footer')).toHaveCount(0)
    await expect.poll(() => app.evaluate(() => typeof global.finishPreview)).toBe('function')
    await app.evaluate(() => global.finishPreview())
    await expect(merge.getByText('This merge can be applied cleanly.')).toBeVisible()

    await merge.getByRole('button', { name: 'Merge', exact: true }).click()
    await expect(bar).toContainText('Merging conflict-fix')
    await expect.poll(() => app.evaluate(() => typeof global.mergeStep)).toBe('function')
    await app.evaluate(() => global.mergeStep({ id: 'update-files', label: 'Updating files', status: 'running', progress: 40, current: 4, total: 10 }))
    await expect(bar).toContainText('Updating files  ·  40%  ·  4/10')
    await parent.screenshot({ path: path.join(__dirname, '../audit/evidence/merge-progress/main-bar.png') })
    // The bar is the drawn strip too, not only the text.
    await expect.poll(() => bar.locator('> div').first().locator('> div').evaluate(el => el.style.width)).toBe('40%')
    // Reopening the window mid-merge moves nothing off the main bar.
    await parent.evaluate(() => window.lucidGit.showMergeWindow())
    await expect(merge.getByRole('status')).toContainText('Updating files · 4 of 10')
    await expect(bar).toContainText('Updating files')
    await app.evaluate(() => global.finishMerge())
    await expect.poll(() => merge.isClosed()).toBe(true)
    await expect(bar).not.toContainText('Updating files')
    await expect(bar).toContainText('Ready', { timeout: 10_000 })
    expect(git(dir, 'show', 'HEAD:incoming.txt')).toBe('feature\n')
  } finally { await app.close() }
})

test('a failed merge names its cause on the main bar, and a branch called conflict is not a conflict', async () => {
  const dir = repository(false), original = git(dir, 'rev-parse', 'HEAD')
  fs.writeFileSync(path.join(dir, 'incoming.txt'), 'mine\n')
  const { app, parent, bar } = await launch(dir)
  try {
    const merge = await openMerge(app, parent)
    await merge.getByRole('button', { name: 'Merge', exact: true }).click()
    await expect(bar).toContainText('Merging conflict-fix failed')
    await bar.getByRole('button', { name: /failed/ }).click()
    await expect(bar).toContainText('untracked working tree files would be overwritten')
    await expect(bar).toContainText('incoming.txt')
    await expect(bar).not.toContainText('Error invoking remote method')
    // Keep the copied text here; a test must not replace the person's clipboard.
    await parent.evaluate(() => { navigator.clipboard.writeText = async text => { window.copied = text } })
    await bar.getByRole('button', { name: 'Copy error' }).click()
    await expect(bar.getByRole('button', { name: 'Copied' })).toBeVisible()
    fs.mkdirSync(path.join(__dirname, '../audit/evidence/merge-progress'), { recursive: true })
    await parent.screenshot({ path: path.join(__dirname, '../audit/evidence/merge-progress/error-details.png') })
    expect(await parent.evaluate(() => window.copied)).toMatch(/^Lucid Git [\d.]+\nMerging conflict-fix failed\n.*untracked/s)
    // Someone reading the error keeps it after the bar would have cleared, until they close it.
    await parent.waitForTimeout(10_500)
    await expect(bar).toContainText('untracked working tree files would be overwritten')
    await bar.getByRole('button', { name: /failed/ }).click()
    await expect(bar).toContainText('Ready')
    const card = parent.getByRole('region', { name: 'Local merge progress' })
    await expect(card).toContainText('Merge needs attention')
    // A dismissed card leaves its corner and reopens from the status bar.
    await card.getByRole('button', { name: 'Dismiss' }).click()
    await expect(card).toHaveCount(0)
    await parent.screenshot({ path: 'test-results/progress-card-status-bar.png' })
    await bar.getByRole('button', { name: /Merge needs attention/ }).click()
    await expect(card).toContainText('Merge needs attention')
    await card.getByRole('button', { name: 'Review issue' }).click()
    await expect(merge.getByText(/untracked working tree files would be overwritten/).first()).toBeVisible()
    await expect(merge.getByText('Merge ready to finalize')).toHaveCount(0)
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(original)
    expect(fs.readFileSync(path.join(dir, 'incoming.txt'), 'utf8')).toBe('mine\n')
  } finally { await app.close() }
})

test('real conflicts say how many remain, and resolving counts files on the main bar', async () => {
  const dir = repository(true)
  const { app, parent, bar } = await launch(dir)
  try {
    const merge = await openMerge(app, parent)
    await merge.getByRole('button', { name: 'Merge', exact: true }).click()
    await expect(bar).toContainText('Merge stopped: 2 conflicts to resolve')
    const card = parent.getByRole('region', { name: 'Local merge progress' })
    await expect(card).toContainText('Choose which version to keep for each file')
    await card.getByRole('button', { name: 'Review issue' }).click()
    await app.evaluate(() => {
      const service = global.mergeTestGitService
      const resolve = service.resolveMergeConflictText.bind(service)
      service.resolveMergeConflictText = async (repo, file, choice) => {
        if (file === 'b.txt') await new Promise(done => { global.finishResolve = done })
        if (global.failResolve) throw Error('disk is read-only')
        return resolve(repo, file, choice)
      }
    })
    for (const button of await merge.getByRole('button', { name: 'Keep conflict-fix', exact: true }).all()) await button.click()
    await merge.getByRole('button', { name: 'Complete merge', exact: true }).click()
    await expect(bar).toContainText('Resolving conflicts  ·  50%  ·  2/2')
    await expect(bar.locator('[title*="b.txt"]')).toBeVisible()
    await app.evaluate(() => { global.failResolve = true; global.finishResolve() })
    await expect(card).toContainText('Could not resolve b.txt (file 2 of 2)')
    await expect(card).toContainText('disk is read-only')
    await card.getByRole('button', { name: 'Review issue' }).click()
    await app.evaluate(() => { global.failResolve = false; global.finishResolve = null })
    await merge.getByRole('button', { name: 'Complete merge', exact: true }).click()
    await expect.poll(() => app.evaluate(() => !!global.finishResolve)).toBe(true)
    await app.evaluate(() => global.finishResolve())
    await expect.poll(() => merge.isClosed()).toBe(true)
    expect(git(dir, 'show', 'HEAD:a.txt')).toBe('feature\n')
    expect(git(dir, 'show', 'HEAD:b.txt')).toBe('feature\n')
  } finally { await app.close() }
})

test('a Merge window that crashes says so instead of leaving the bar running', async () => {
  const dir = repository(false)
  const { app, parent, bar } = await launch(dir)
  try {
    await app.evaluate(() => {
      const service = global.mergeTestGitService, merge = service.merge.bind(service)
      service.merge = async (...args) => { await new Promise(resolve => { global.finishMerge = resolve }); return merge(...args) }
    })
    const merge = await openMerge(app, parent)
    await merge.getByRole('button', { name: 'Merge', exact: true }).click()
    await expect(bar).toContainText('Merging conflict-fix')
    await expect.poll(() => app.evaluate(() => !!global.finishMerge)).toBe(true)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.getParentWindow()).webContents.forcefullyCrashRenderer())
    const card = parent.getByRole('region', { name: 'Local merge progress' })
    await expect(card).toContainText('Merge window stopped unexpectedly')
    await expect(card).toContainText('during "Merging conflict-fix…"')
    await expect(bar).not.toContainText('Merging conflict-fix')
    await app.evaluate(() => global.finishMerge())
    await card.getByRole('button', { name: 'Dismiss' }).click()
    await expect(card).toHaveCount(0)
  } finally { await app.close() }
})
