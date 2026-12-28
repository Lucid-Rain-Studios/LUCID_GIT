// Stress run against the real desktop app in a disposable repository.
//
//   node scripts/stress/run.cjs --files 10000 [--changed 10000] [--locks 9000]
//        [--app <checkout with dist-electron and dist-renderer>] [--phases ui,storm,git]
//        (add `mass` to release every own lock from Locked Files) [--mass-seconds 60]
//        [--soak-minutes 30] [--out result.json]
//
// It never opens an existing repository, account, server or app profile.
const { _electron: electron } = require('playwright-core')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { startLfsServer } = require('./lfs-server.cjs')
const { git, assetPath, writeAssets, createRepository, createTeammate, pool } = require('./fixture.cjs')

const args = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean).map(part => {
  const [name, ...value] = part.trim().split(' ')
  return [name, value.join(' ')]
}))
const files = Number(args.files ?? 10000), changed = Number(args.changed ?? files), lockCount = Number(args.locks ?? Math.min(files, 9000))
const appRoot = path.resolve(args.app ?? path.join(__dirname, '../..'))
const phases = new Set((args.phases ?? 'ui,storm,git').split(','))
const soakMinutes = Number(args['soak-minutes'] ?? 0)
const result = { app: appRoot, files, changed, locks: lockCount, steps: {}, checks: [], failures: [] }
const started = Date.now()
const say = text => console.log(`[${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s] ${text}`)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
function check(name, ok, detail = '') {
  result.checks.push({ name, ok, detail: String(detail) })
  if (!ok) { result.failures.push(`${name}: ${detail}`); say(`FAIL ${name}: ${detail}`) }
}

async function main() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-stress-')))
  const userData = path.join(root, 'profile')
  const server = await startLfsServer({ storage: path.join(root, 'lfs-storage') })
  let app
  try {
    const { repo, remote } = await createRepository(root, { files, server })
    say(`repository ready: ${files} tracked assets`)
    const repoKey = repo.replace(/\\/g, '/')
    // Teammates' locks sit on assets this branch does not have: the app rightly
    // refuses to stage a file somebody else has locked.
    for (let i = 0; i < lockCount; i++) server.addLock(...(i % 3 === 0 ? [assetPath(files + i), 'teammate'] : [assetPath(i), 'stress']))

    fs.mkdirSync(userData, { recursive: true })
    fs.writeFileSync(path.join(userData, 'auth.json'), JSON.stringify({
      accounts: [{ userId: 'lucid-stress-user', login: 'stress', name: 'Stress', avatarUrl: '' }],
      currentAccountId: 'lucid-stress-user', tokenMetaByUserId: {},
    }))
    const env = { ...process.env, LUCID_STRESS_ROOT: appRoot, LUCID_STRESS_USER_DATA: userData, GIT_TERMINAL_PROMPT: '0' }
    delete env.ELECTRON_RUN_AS_NODE
    const modules = path.join(__dirname, '../../node_modules')
    app = await electron.launch({
      executablePath: path.join(modules, 'electron/dist', fs.readFileSync(path.join(modules, 'electron/path.txt'), 'utf8').trim()),
      args: ['-r', path.join(modules, 'playwright-core/lib/server/electron/loader.js'), path.join(__dirname, 'app-entry.cjs')], env,
    })
    const page = await app.firstWindow()
    page.setDefaultTimeout(Number(args.timeout ?? 120_000))
    page.on('pageerror', error => result.failures.push(`renderer error: ${error.message}`))
    page.on('dialog', dialog => { result.failures.push(`alert: ${dialog.message()}`); void dialog.dismiss() })
    await page.waitForLoadState('domcontentloaded')

    const instrument = () => page.evaluate(() => {
      window.__long = []
      new PerformanceObserver(list => { for (const e of list.getEntries()) window.__long.push(Math.round(e.duration)) }).observe({ entryTypes: ['longtask'] })
    })
    /** Time one step and record what it did to the renderer and to the main process. */
    async function step(name, work, timeout = 600_000) {
      await page.evaluate(() => { window.__long = [] })
      await app.evaluate(() => { global.stress.maxLagMs = 0; global.stress.scanMark = global.stress.scans.length })
      const at = performance.now()
      let error
      let timer
      try { await Promise.race([work(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('step timed out')), timeout) })]) }
      catch (e) { error = String(e.message ?? e).split('\n')[0].slice(0, 300) }
      clearTimeout(timer)
      const ms = Math.round(performance.now() - at)
      await sleep(150)
      const renderer = await page.evaluate(() => ({ n: window.__long.length, max: Math.max(0, ...window.__long), total: window.__long.reduce((a, b) => a + b, 0), dom: document.getElementsByTagName('*').length }))
      const mainState = await app.evaluate(() => ({ lag: Math.round(global.stress.maxLagMs), scans: global.stress.scans.length - global.stress.scanMark }))
      result.steps[name] = { ms, rendererMaxBlock: renderer.max, rendererBlocked: renderer.total, dom: renderer.dom, mainMaxBlock: mainState.lag, scans: mainState.scans, ...(error ? { error } : {}) }
      say(`${name.padEnd(30)} ${String(ms).padStart(7)} ms | UI block max ${String(renderer.max).padStart(6)} total ${String(renderer.total).padStart(6)} | main block ${String(mainState.lag).padStart(5)} | DOM ${String(renderer.dom).padStart(7)} | scans ${mainState.scans}${error ? ` | ERROR ${error}` : ''}`)
      if (error) result.failures.push(`${name}: ${error}`)
      if (args.shots) await page.screenshot({ path: path.join(args.shots, `${name.replace(/\W+/g, '-')}.png`) }).catch(() => {})
    }
    const nav = label => page.locator('nav button', { hasText: label }).first().click()
    const status = () => page.evaluate(repoPath => window.lucidGit.status(repoPath, true).then(list => list.length), repoKey)
    const call = (method, ...rest) => page.evaluate(([m, a]) => window.lucidGit[m](...a).then(value => Array.isArray(value) ? value.length : value === undefined ? null : typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value), [method, [repoKey, ...rest]])
    // Two painted frames: the interface has shown the result, not merely received it.
    const painted = () => page.evaluate(() => new Promise(resolve => setTimeout(() => requestAnimationFrame(() => setTimeout(resolve, 0)), 0)))
    const badge = count => page.waitForFunction(n => {
      const button = [...document.querySelectorAll('nav button')].find(b => b.textContent.includes('Timeline'))
      const digits = button?.textContent.replace(/[^0-9]/g, '') ?? ''
      return n === 0 ? digits === '' : digits.startsWith(n > 99 ? '99' : String(n)) || digits.startsWith(String(n))
    }, count, { polling: 100 })

    // ── Open ────────────────────────────────────────────────────────────────
    await writeAssets(repo, changed, 1)
    say(`${changed} assets edited`)
    await page.evaluate(r => localStorage.setItem('lucid-git:recent-repos', JSON.stringify([r])), repoKey)
    await page.reload(); await instrument()
    await step('open repository', () => badge(changed))
    const found = await status()
    check('status finds every edit', found === changed, `found ${found}, expected ${changed}`)

    if (phases.has('ui')) {
      const scroller = kind => page.evaluate(k => {
        const all = [...document.querySelectorAll('div')].filter(d => /(auto|scroll)/.test(getComputedStyle(d).overflowY) && d.scrollHeight > d.clientHeight + 200)
        const pick = all.sort((a, b) => b.scrollHeight - a.scrollHeight)[0]
        window.__scroller = pick
        return pick ? pick.scrollHeight : 0
      }, kind)
      const scroll = async () => {
        if (!await scroller()) throw new Error('no scrollable list')
        await page.evaluate(async () => {
          const s = window.__scroller
          for (let i = 1; i <= 30; i++) { s.scrollTop = (s.scrollHeight - s.clientHeight) * i / 30; await new Promise(r => setTimeout(r, 16)) }
        })
      }
      await step('show Timeline changes', async () => { await nav('Timeline'); await page.getByText('Stage All').waitFor(); await painted() })
      await step('scroll changes to the end', scroll)
      // Rows exist only near the viewport, so walk the whole list and count each file.
      const reached = await page.evaluate(async () => {
        const list = window.__scroller, seen = new Set()
        const frame = () => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)))
        for (let top = 0; ; top += list.clientHeight * 0.8) {
          list.scrollTop = top; await frame(); await frame()
          for (const name of list.textContent.match(/Actor_\d+\.uasset/g) ?? []) seen.add(name)
          if (top >= list.scrollHeight - list.clientHeight) return seen.size
        }
      })
      check('every changed file is reachable by scrolling', reached === changed, `reached ${reached} of ${changed}`)
      await step('tick one file', async () => { await page.evaluate(() => { window.__scroller.scrollTop = 0 }); await painted(); await page.locator('[role=checkbox], input[type=checkbox]').nth(1).click(); await painted() })
      await step('content browser view', async () => { await page.getByTitle('Content Browser').click(); await painted() })
      await step('flat view', async () => { await page.getByTitle('Flat list').click(); await painted() })
      await step('show Locked Files', async () => { await nav('Locked Files'); await page.getByPlaceholder('Filter by file or user…').waitFor(); await page.getByText(path.basename(assetPath(1))).first().waitFor(); await painted() })
      await step('scroll locks to the end', scroll)
      await step('type a lock filter', async () => { await page.getByPlaceholder('Filter by file or user…').pressSequentially('actor_0000', { delay: 30 }); await painted() })
      await step('clear the lock filter', async () => { await page.getByPlaceholder('Filter by file or user…').fill(''); await painted() })
      await step('show Dashboard', async () => { await nav('Dashboard'); await page.getByText('Local Changes').first().waitFor(); await painted() })
      await nav('Timeline')
      await step('silent refresh, nothing new', async () => { await page.evaluate(() => window.dispatchEvent(new Event('focus'))); await sleep(200); await status(); await painted() })
    }

    if (phases.has('storm')) {
      // Editor saves: twenty files every 250 ms, far faster than one scan can finish.
      await nav('Timeline')
      const seconds = 15
      await step(`${seconds}s of continuous saves`, async () => {
        const end = Date.now() + seconds * 1000
        let round = 2
        while (Date.now() < end) { await pool(20, i => fs.promises.writeFile(path.join(repo, assetPath(i)), `storm ${round} ${i}`)); round++; await sleep(250) }
      })
      const scans = await app.evaluate(() => global.stress.scans.slice(global.stress.scanMark))
      const busy = scans.reduce((sum, s) => sum + s.ms, 0)
      result.storm = { seconds, scans: scans.length, busyPercent: Math.round(busy / (seconds * 10)) }
      say(`  storm: ${scans.length} scans, status running ${result.storm.busyPercent}% of the time`)
      const added = path.join(repo, 'Source', 'AfterStorm.cpp')
      await step('last edit after the storm shows', async () => { fs.writeFileSync(added, '// final\n'); await page.waitForFunction(() => document.body.textContent.includes('AfterStorm.cpp') || [...document.querySelectorAll('div')].some(d => { if (d.scrollHeight > d.clientHeight + 200 && /(auto|scroll)/.test(getComputedStyle(d).overflowY)) d.scrollTop = d.scrollHeight; return false }), null, { timeout: 120_000, polling: 250 }) })
      fs.rmSync(added)
    }

    if (phases.has('git')) {
      const all = Array.from({ length: changed }, (_, i) => assetPath(i))
      const clean = async () => await git(repo, 'status', '--porcelain', '-uall') === ''
      const head = async () => (await git(repo, 'rev-parse', 'HEAD')).trim()
      await writeAssets(repo, changed, 3)
      await step('stage all', () => call('stage', all))
      check('every file staged', (await git(repo, 'diff', '--cached', '--name-only')).split('\n').filter(Boolean).length === changed)
      await step('unstage all', () => call('unstage', all))
      check('nothing staged', await git(repo, 'diff', '--cached', '--name-only') === '')
      await step('stash everything', () => call('stashSave', 'stress stash'))
      check('clean after stash', await clean(), (await git(repo, 'status', '--porcelain', '-uall')).slice(0, 200))
      await step('pop the stash', () => call('stashPop', 'stash@{0}'))
      check('stash restored every edit', await status() === changed)
      await step('stage again', () => call('stage', all))
      const before = await head()
      await step('commit', () => call('commit', 'Stress commit'))
      check('commit created', await head() !== before && await clean())
      await step('push with LFS uploads', () => call('push'))
      check('remote received the commit', (await git(remote, 'rev-parse', 'main')).trim() === await head())

      await step('create a branch', () => call('createBranch', 'feature/stress'))
      if ((await git(repo, 'branch', '--show-current')).trim() !== 'feature/stress') await call('checkout', 'feature/stress')
      await writeAssets(repo, Math.min(changed, 1000), 4)
      await call('stage', all.slice(0, 1000)); await call('commit', 'Feature work')
      await step('switch branch', () => call('checkout', 'main'))
      check('on main and clean', (await git(repo, 'branch', '--show-current')).trim() === 'main' && await clean())
      await step('merge the branch', () => call('merge', 'feature/stress'))
      check('merge applied', await git(repo, 'merge-base', '--is-ancestor', 'feature/stress', 'main') === '' && await clean())
      await call('push')

      const mate = await createTeammate(root, remote, server.url)
      const incoming = Math.min(files, 2000)
      await writeAssets(mate, incoming, 5, files - incoming)
      await git(mate, 'add', '-A'); await git(mate, 'commit', '-qm', 'Teammate work'); await git(mate, 'push', '-q', 'origin', 'main')
      await step('fetch', () => call('fetch'))
      await step('pull with LFS downloads', () => call('pull'))
      check('pull reached the teammate commit', await head() === (await git(mate, 'rev-parse', 'HEAD')).trim() && await clean())
      check('assets are real files, not pointers', fs.readFileSync(path.join(repo, assetPath(files - 1)), 'utf8').startsWith(`actor ${files - 1} revision 5`))

      await writeAssets(repo, changed, 6)
      const part = all.slice(0, Math.min(1000, Math.floor(changed / 2)))
      await step(`stash ${part.length} selected files`, () => call('stashSave', 'stress partial', part))
      check('only the selection was stashed', (await git(repo, 'status', '--porcelain', '-uall')).split('\n').filter(Boolean).length === changed - part.length)
      await step('pop the partial stash', () => call('stashPop', 'stash@{0}'))
      await step(`discard ${part.length} selected files`, () => call('discard', part, false))
      check('only the selection was discarded', (await git(repo, 'status', '--porcelain', '-uall')).split('\n').filter(Boolean).length === changed - part.length)
      await step('discard everything', () => call('discardAll'))
      check('clean after discard', await clean())

      // Pushing released our earlier locks, so take fresh ones for this step.
      const held = server.locks.size
      const pushed = new Set(all)
      check('push released our locks on pushed files only', [...server.locks.values()].every(l => l.owner.name === 'teammate' || !pushed.has(l.path)), `${held} left`)
      const mine = Array.from({ length: Math.min(200, files) }, (_, i) => server.addLock(assetPath(i)))
      await step('unlock 200 files', async () => {
        const answer = await page.evaluate(([r, t]) => window.lucidGit.unlockFiles(r, t), [repoKey, mine.map(l => ({ filePath: l.path, lockId: l.id }))])
        if (answer.failed.length || answer.unlocked.length !== mine.length) throw new Error(`unlocked ${answer.unlocked.length}, failed ${answer.failed.length}`)
      })
      check('server released exactly those locks', mine.every(l => !server.locks.has(l.id)) && server.locks.size === held)
      await step('list locks', () => call('listLocks'))
      await step('lock one file', () => call('lockFile', mine[0].path))
      check('server holds the new lock', [...server.locks.values()].some(l => l.path === mine[0].path))
      await step('history of 500 commits', () => call('log', { limit: 500, all: true }))
      check('repository is intact', await git(repo, 'fsck', '--connectivity-only', '--no-dangling') !== null)
    }

    if (phases.has('mass')) {
      // Release every own lock from the Locked Files button and keep using the app meanwhile.
      await nav('Locked Files'); await page.getByText('My Locks').first().waitFor(); await painted()
      const own = () => [...server.locks.values()].filter(l => l.owner.name === 'stress').length
      const before = own(), limit = Number(args['mass-seconds'] ?? 600) * 1000
      await step('unlock all my locks', async () => {
        await page.getByRole('button', { name: 'Unlock All', exact: true }).click()
        await page.getByRole('button', { name: 'Unlock All', exact: true }).last().click()
        const at = Date.now(), waits = []
        while (own() > 0 && Date.now() - at < limit) { const asked = Date.now(); await painted(); waits.push(Date.now() - asked); await sleep(250) }
        const seconds = (Date.now() - at) / 1000, released = before - own()
        if (own() === 0) await page.getByText(/Unlocked|unlocked|No locked files|haven.t locked/).first().waitFor()
        result.mass = { before, released, seconds, perSecond: +(released / seconds).toFixed(1), worstPaintMs: Math.max(...waits), medianPaintMs: waits.sort((a, b) => a - b)[waits.length >> 1] }
        say(JSON.stringify(result.mass))
      }, limit + 60_000)
    }

    if (soakMinutes) {
      // Long mixed use: saves, panel changes and small commits. Memory and stalls must stay flat.
      const end = Date.now() + soakMinutes * 60_000
      const tabs = ['Timeline', 'Locked Files', 'Dashboard']
      result.soak = []
      await page.evaluate(() => { window.__long = [] })
      await app.evaluate(() => { global.stress.maxLagMs = 0 })
      let round = 0
      while (Date.now() < end) {
        await nav(tabs[round % tabs.length])
        await writeAssets(repo, 300, 100 + round, (round * 300) % Math.max(300, files - 300))
        await sleep(4000)
        if (round % 10 === 9) {
          const edited = (await git(repo, 'diff', '--name-only')).split('\n').filter(Boolean)
          await call('stage', edited); await call('commit', `Soak ${round}`)
          const sample = await page.evaluate(() => { window.gc?.(); const max = Math.max(0, ...window.__long); window.__long = []; return { heapMb: Math.round(performance.memory.usedJSHeapSize / 1048576), dom: document.getElementsByTagName('*').length, maxBlock: max } })
          const mainSample = await app.evaluate(() => { global.gc?.(); const lag = Math.round(global.stress.maxLagMs); global.stress.maxLagMs = 0; return { mainHeapMb: Math.round(process.memoryUsage().heapUsed / 1048576), mainMaxBlock: lag, scans: global.stress.scans.length } })
          result.soak.push({ minute: +((Date.now() - started) / 60_000).toFixed(1), ...sample, ...mainSample })
          say(`soak ${JSON.stringify(result.soak.at(-1))}`)
        }
        round++
      }
      check('soak left the repository readable', Number.isInteger(await status()))
    }

    const scans = await app.evaluate(() => global.stress.scans)
    check('no status scan failed', scans.every(s => s.ok || !s.ms), `${scans.filter(s => !s.ok && s.ms).length} failed`)
    const mainErrors = await app.evaluate(() => global.stress.errors)
    check('no unhandled main-process error', mainErrors.length === 0, mainErrors.slice(0, 3).join(' | '))
    const log = fs.readFileSync(path.join(userData, 'lucid-git-logs.json'), 'utf8')
    const entries = JSON.parse(log).sessions.at(-1).entries
    result.logErrors = entries.filter(e => e.level === 'ERROR').map(e => `${e.source}: ${e.message.split('\n')[0].slice(0, 200)}`)
    result.logBytes = log.length
    result.server = server.stats
  } catch (error) {
    result.failures.push(`run stopped: ${error.stack ?? error}`)
    say(`STOPPED ${String(error.message ?? error).split('\n')[0]}`)
  } finally {
    await app?.close().catch(() => {})
    await server.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  }
  result.seconds = Math.round((Date.now() - started) / 1000)
  if (args.out) fs.writeFileSync(args.out, JSON.stringify(result, null, 2))
  say(`${result.checks.filter(c => c.ok).length}/${result.checks.length} checks passed, ${result.failures.length} failures; app log errors: ${result.logErrors?.length ?? 'unknown'}`)
  for (const line of [...new Set([...result.failures, ...(result.logErrors ?? [])])].slice(0, 12)) console.log('   ' + line.slice(0, 300))
  process.exitCode = result.failures.length ? 1 : 0
}
void main()
