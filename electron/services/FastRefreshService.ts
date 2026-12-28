import { watch, promises as fs, type FSWatcher } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { execSafe } from '../util/dugite-exec'
import { logService } from './LogService'

type GitResult = { stdout: string; stderr: string; exitCode: number }

/** Written inside .git: once its own event arrives, all earlier ones have too. */
const MARKER = 'lucid-git-watch-marker'
const MARKER_TIMEOUT_MS = 1_000
/** Beyond this a normal scan is as quick, and Windows limits the command line. */
const MAX_PATHS = 200
const MAX_PATH_CHARS = 20_000
const MAX_PENDING = 20_000
/** Even without any doubt, answers are compared with a normal scan this often. */
const VERIFY_EVERY_MS = 30 * 60_000

/** Everything besides the files themselves that an answer depends on. */
interface Baseline { entries: string[]; state: string; index: string }

interface Session {
  repoPath: string
  gitDir: string
  watcher: FSWatcher
  /** Settings and ignore files outside the watched files. */
  settings: string[]
  /** Paths with events since the last scan began; true for more than a content change. */
  changed: Map<string, boolean>
  /** Events were lost, or something changed that can affect any file. */
  unknown: boolean
  /** Unset while no complete answer is held. */
  baseline?: Baseline
  names?: { index: string; spellings: Map<string, string[]> }
  verifiedAt: number
  marker?: () => void
  /** False until the project was searched for links; true once there are none. */
  linkFree: boolean
  searching?: Promise<void>
}

const keyOf = (repoPath: string) => path.resolve(repoPath).toLowerCase()
const entryPath = (entry: string) => entry.slice(3)

async function identity(file: string): Promise<string> {
  const stat = await fs.stat(file, { bigint: true }).catch(() => null)
  return stat ? [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join('/') : '-'
}

/**
 * True when the folder contains a link. Git follows Windows junctions, and what
 * changes behind one is not reported to a watch on this side of it.
 */
async function containsLink(folder: string, stopped: () => boolean): Promise<boolean> {
  const folders = [folder]
  let found = false
  const search = async () => {
    for (let next = folders.pop(); next !== undefined && !found && !stopped(); next = folders.pop()) {
      for (const entry of await fs.readdir(next, { withFileTypes: true }).catch(() => [])) {
        if (entry.isSymbolicLink()) found = true
        else if (entry.isDirectory() && entry.name !== '.git') folders.push(path.join(next, entry.name))
      }
    }
  }
  // Restart the workers while folders remain: one may run dry before another adds more.
  while (folders.length && !found && !stopped()) await Promise.all(Array.from({ length: 4 }, search))
  return found
}

/** One string per `git status -z` record, or null if a record names two paths (a rename). */
function parseEntries(stdout: string): string[] | null {
  const entries = stdout.split('\0').filter(Boolean)
  return entries.some(entry => entry[2] !== ' ' || /[RC]/.test(entry.slice(0, 2))) ? null : entries
}

/** Git's own order: tracked files, then untracked ones, each by the bytes of the path. */
function gitOrder(a: string, b: string): number {
  const untracked = Number(a.startsWith('??')) - Number(b.startsWith('??'))
  return untracked || Buffer.compare(Buffer.from(entryPath(a)), Buffer.from(entryPath(b)))
}

/**
 * Opt-in: after one normal scan, ask Git only about the paths Windows reported
 * as changed, and merge that into the previous answer. A refresh of a large
 * project on a slow disk then does not look at every file again.
 *
 * Git still decides the state of each path. A folder that was created, moved or
 * replaced is reported by name and scanned completely. Lost events, a changed
 * index, commit, setting or ignore file, and anything unusual cause a normal scan.
 * Projects with submodules or links always use normal scans.
 *
 * Git's own file monitor was tried first. Git 2.43 misses files when a folder
 * takes over another one's name, and other Git tools would have shared that.
 */
class FastRefreshService {
  private enabled = false
  private sessions = new Map<string, Promise<Session | null>>()
  private refused = new Set<string>()

  apply(settings: { fastRefresh?: boolean }): void {
    const enabled = settings.fastRefresh === true && process.platform === 'win32'
    if (enabled === this.enabled) return
    this.enabled = enabled
    if (enabled) this.refused.clear()
    else this.closeAll()
  }

  /** `normal` runs an ordinary scan. Scans of one repository must not overlap. */
  async status(repoPath: string, normal: () => Promise<GitResult>): Promise<GitResult> {
    const key = keyOf(repoPath)
    if (!this.enabled || this.refused.has(key)) return normal()
    const session = await this.open(repoPath, key)
    if (!session) return normal()

    const quick = await this.quickScan(session)
    if (quick !== null && Date.now() - session.verifiedAt < VERIFY_EVERY_MS) return { stdout: quick, stderr: '', exitCode: 0 }
    const result = await this.fullScan(session, normal)
    // Afterwards, when Windows has every folder at hand.
    if (!session.linkFree) this.searchLinks(session, key)
    if (quick !== null && result.exitCode === 0) {
      session.verifiedAt = Date.now()
      if (quick !== result.stdout) {
        // Files may change between two scans, so only a lasting difference counts.
        const again = await this.quickScan(session, parseEntries(quick) ?? undefined)
        const check = await normal()
        if (again !== null && check.exitCode === 0 && again !== check.stdout) {
          logService.warn('git.refresh', `A fast refresh disagreed with a normal scan in ${repoPath}. Fast refresh stays off there until Lucid Git restarts.`)
          this.refused.add(key)
          this.close(key)
          return check
        }
      }
    }
    return result
  }

  /** Stop watching repositories other than this one. */
  keepOnly(repoPath: string): void {
    for (const key of [...this.sessions.keys()]) if (key !== keyOf(repoPath)) this.close(key)
  }

  closeAll(): void {
    for (const key of [...this.sessions.keys()]) this.close(key)
  }

  private close(key: string): void {
    const opening = this.sessions.get(key)
    this.sessions.delete(key)
    void opening?.then(session => { session?.watcher.close(); session?.marker?.() })
  }

  private open(repoPath: string, key: string): Promise<Session | null> {
    let session = this.sessions.get(key)
    if (!session) {
      session = this.create(repoPath, key).catch(error => {
        this.refuse(key, repoPath, String(error))
        return null
      })
      this.sessions.set(key, session)
    }
    return session
  }

  private async create(repoPath: string, key: string): Promise<Session> {
    const root = await fs.realpath(repoPath)
    if (root.startsWith('\\\\')) throw new Error('network drives do not report every change')
    const gitDir = path.join(repoPath, '.git')
    if (!(await fs.lstat(gitDir)).isDirectory()) throw new Error('its Git folder is elsewhere')
    if (await fs.stat(path.join(repoPath, '.gitmodules')).then(() => true, () => false)) throw new Error('it has submodules')
    const { stdout, exitCode } = await execSafe(['config', '--list', '--show-origin', '--type=path', '-z'], repoPath)
    if (exitCode !== 0) throw new Error('its Git settings could not be read')
    const fields = stdout.split('\0')
    const home = homedir(), xdg = path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'git')
    const settings = new Set([
      ...['config', 'config.worktree', 'info/exclude', 'info/attributes'].map(file => path.join(gitDir, file)),
      ...['config', 'ignore', 'attributes'].map(file => path.join(xdg, file)), path.join(home, '.gitconfig'),
    ])
    for (let i = 0; i + 1 < fields.length; i += 2) {
      if (fields[i].startsWith('file:')) settings.add(path.resolve(repoPath, fields[i].slice(5)))
      const named = /^core\.(?:excludesfile|attributesfile)\n(.+)$/i.exec(fields[i + 1])?.[1]
      if (named) settings.add(path.resolve(repoPath, named.replace(/^~(?=[\\/])/, home)))
    }
    const session: Session = {
      repoPath, gitDir, settings: [...settings], changed: new Map(), unknown: true, verifiedAt: Date.now(), linkFree: false,
      watcher: watch(repoPath, { recursive: true }, (event, filename) => this.note(session, event, filename)),
    }
    session.watcher.on('error', () => { this.close(key) })
    return session
  }

  private note(session: Session, event: string, filename: string | null): void {
    // Windows ran out of room for events and dropped some.
    if (filename === null) { session.unknown = true; return }
    const file = filename.replace(/\\/g, '/')
    if (file === `.git/${MARKER}`) { session.marker?.(); return }
    // The index and settings are compared by identity instead.
    if (file.startsWith('.git/') || (file === '.git' && event === 'change')) return
    // These decide about other files; a nested repository decides about its own.
    if (/(?:^|\/)\.git(?:ignore|attributes|modules)?(?:\/|$)/i.test(file) || session.changed.size >= MAX_PENDING) { session.unknown = true; return }
    session.changed.set(file, session.changed.get(file) || event === 'rename')
  }

  /** Wait until every change made before this call has been reported. */
  private async caughtUp(session: Session): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const arrived = new Promise<boolean>(resolve => {
      session.marker = () => resolve(true)
      timer = setTimeout(() => resolve(false), MARKER_TIMEOUT_MS)
    })
    try {
      await fs.writeFile(path.join(session.gitDir, MARKER), String(Date.now()))
      return await arrived
    } catch { return false } finally {
      clearTimeout(timer)
      session.marker = undefined
    }
  }

  private searchLinks(session: Session, key: string): void {
    session.searching ??= containsLink(session.repoPath, () => !this.sessions.has(key)).then(found => {
      if (found) this.refuse(key, session.repoPath, 'it contains links to other folders')
      else session.linkFree = true
    })
  }

  /** For tests: the background search for links has finished. */
  async settled(repoPath: string): Promise<void> {
    await (await this.sessions.get(keyOf(repoPath)))?.searching
  }

  private refuse(key: string, repoPath: string, reason: string): void {
    this.refused.add(key)
    this.close(key)
    logService.info('git.refresh', `Fast refresh is not used for ${repoPath}: ${reason.slice(0, 300)}`)
  }

  private async state(session: Session): Promise<{ state: string; index: string }> {
    const [index, head, ...settings] = await Promise.all([
      identity(path.join(session.gitDir, 'index')),
      execSafe(['rev-parse', '--verify', '--quiet', 'HEAD'], session.repoPath).then(result => `${result.exitCode} ${result.stdout.trim()}`),
      ...session.settings.map(identity),
    ])
    return { index, state: [index, head, ...settings].join('|') }
  }

  private async fullScan(session: Session, normal: () => Promise<GitResult>): Promise<GitResult> {
    session.baseline = undefined
    // Settings may name other files now, so read them afresh.
    const before = await this.state(session)
    const ready = await this.caughtUp(session)
    session.changed = new Map()
    session.unknown = !ready
    const result = await normal()
    if (result.exitCode !== 0) return result
    const after = await this.state(session)
    const entries = parseEntries(result.stdout)
    // A scan that refreshed the index cannot be told apart from another program
    // writing it. The next scan has nothing left to refresh and will do.
    if (entries && before.state === after.state) session.baseline = { entries, ...after }
    return result
  }

  /** The complete status, or null when only a normal scan can tell. */
  private async quickScan(session: Session, entries = session.baseline?.entries): Promise<string | null> {
    const baseline = session.baseline
    // Unset until this succeeds: a cancelled scan must not lose the changes it took.
    session.baseline = undefined
    if (!baseline || !entries || !session.linkFree || !await this.caughtUp(session)) return null
    const changed = session.changed
    session.changed = new Map()
    if (session.unknown) return null
    if ((await this.state(session)).state !== baseline.state) return null
    const paths = await this.pathsToScan(session, changed, baseline.index)
    if (!paths) return null
    if (paths.length) {
      // Folder entries stand for nested repositories, which only a full listing judges.
      if (entries.some(entry => entry.endsWith('/'))) return null
      const result = await execSafe([
        '--no-optional-locks', '--literal-pathspecs', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...paths,
      ], session.repoPath)
      const found = result.exitCode === 0 ? parseEntries(result.stdout) : null
      if (!found || found.some(entry => entry.endsWith('/')) || (await this.state(session)).state !== baseline.state) return null
      const scanned = new Set(paths.map(file => file.toLowerCase()))
      const kept = entries.filter(entry => {
        const file = entryPath(entry).toLowerCase()
        for (let end = file.length; end > 0; end = file.lastIndexOf('/', end - 1)) if (scanned.has(file.slice(0, end))) return false
        return true
      })
      entries = [...new Set([...kept, ...found])].sort(gitOrder)
    }
    session.baseline = { ...baseline, entries }
    return entries.map(entry => entry + '\0').join('')
  }

  private async pathsToScan(session: Session, changed: Map<string, boolean>, index: string): Promise<string[] | null> {
    // Inside a folder that is scanned anyway, single files do not matter.
    const moved = new Set([...changed].filter(([, renamed]) => renamed).map(([file]) => file))
    const candidates = [...changed].filter(([file]) => {
      for (let end = file.lastIndexOf('/'); end > 0; end = file.lastIndexOf('/', end - 1)) if (moved.has(file.slice(0, end))) return false
      return true
    })
    if (candidates.length > MAX_PATHS * 4) return null
    const wanted: string[] = []
    for (const [file, renamed] of candidates) {
      const stat = await fs.lstat(path.join(session.repoPath, file)).catch(() => null)
      // Content of a folder changed: its files have events of their own.
      if (stat?.isDirectory() && !renamed) continue
      if (stat?.isSymbolicLink() || (stat?.isDirectory() && await containsLink(path.join(session.repoPath, file), () => false))) {
        this.refuse(keyOf(session.repoPath), session.repoPath, 'it contains links to other folders')
        return null
      }
      // Windows may report a short name for something that is already gone.
      if (!stat && file.includes('~')) return null
      wanted.push(file)
    }
    if (!wanted.length) return wanted
    const spellings = await this.spellings(session, index)
    if (!spellings) return null
    // Git knows a file by the name it was added with, which may differ in case.
    const paths = [...new Set(wanted.flatMap(file => [file, ...spellings.get(file.toLowerCase()) ?? []]))]
    return paths.length <= MAX_PATHS && paths.join(' ').length <= MAX_PATH_CHARS ? paths : null
  }

  /** Tracked files and folders by lower-case name. */
  private async spellings(session: Session, index: string): Promise<Map<string, string[]> | null> {
    if (session.names?.index === index) return session.names.spellings
    const { stdout, exitCode } = await execSafe(['ls-files', '-z'], session.repoPath)
    if (exitCode !== 0) return null
    const spellings = new Map<string, string[]>()
    const seen = new Set<string>()
    for (const file of stdout.split('\0')) {
      for (let end = file.length; end > 0; end = file.lastIndexOf('/', end - 1)) {
        const name = file.slice(0, end)
        if (seen.has(name)) break
        seen.add(name)
        const known = spellings.get(name.toLowerCase())
        if (known) known.push(name)
        else spellings.set(name.toLowerCase(), [name])
      }
    }
    session.names = { index, spellings }
    return spellings
  }
}

export const fastRefreshService = new FastRefreshService()
