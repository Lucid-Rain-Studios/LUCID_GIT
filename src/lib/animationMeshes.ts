const KEY = 'lucid-git:animation-meshes', MAX = 200
type Choices = Record<string, string>
const all = (): Choices => { try { const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}'); return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {} } catch { return {} } }

/** Meshes picked for skeletons of one repository. Kept on this computer; no asset is changed. */
export function meshChoices(repoPath: string): Choices {
  const start = repoPath + '|'
  return Object.fromEntries(Object.entries(all()).filter(([key, mesh]) => key.startsWith(start) && typeof mesh === 'string').slice(-64).map(([key, mesh]) => [key.slice(start.length), mesh]))
}

/** Without a mesh, the skeleton goes back to its own preview mesh. */
export function chooseMesh(repoPath: string, skeleton: string, mesh?: string) {
  const key = repoPath + '|' + skeleton, rest = all()
  delete rest[key]
  // The newest choice goes last, so the oldest ones make room.
  try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries([...Object.entries(rest), ...(mesh ? [[key, mesh]] : [])].slice(-MAX)))) } catch { /* A full or blocked store only means the choice is not remembered. */ }
  return { ...meshChoices(repoPath), ...(mesh ? { [skeleton]: mesh } : {}) }
}
