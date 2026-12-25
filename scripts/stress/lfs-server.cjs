// A Git LFS server on 127.0.0.1 for stress runs: object storage plus file locks.
// It stands in for the team's server, which generated load must never touch.
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')

async function startLfsServer({ storage, me = 'stress', pageDelayMs = 0 }) {
  fs.mkdirSync(storage, { recursive: true })
  const locks = new Map()
  const stats = { listings: 0, pages: 0, uploads: 0, downloads: 0, unlocks: 0 }
  let nextId = 1
  const addLock = (file, owner = me) => {
    const lock = { id: String(nextId++), path: file, owner: { name: owner }, locked_at: new Date().toISOString() }
    locks.set(lock.id, lock)
    return lock
  }
  const objectDirs = [storage]
  const at = (dir, oid) => path.join(dir, oid.slice(0, 2), oid.slice(2, 4), oid)
  const objectFile = oid => at(objectDirs.find(dir => fs.existsSync(at(dir, oid))) ?? storage, oid)

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const route = url.pathname.replace(/^\/repo\.git\/info\/lfs/, '')
    const json = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/vnd.git-lfs+json' })
      res.end(JSON.stringify(body))
    }
    const object = route.match(/^\/objects\/([0-9a-f]{64})$/)
    if (object && req.method === 'PUT') {
      const file = objectFile(object[1])
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const out = fs.createWriteStream(file)
      req.pipe(out)
      out.on('finish', () => { stats.uploads++; res.writeHead(200).end() })
      out.on('error', error => json(500, { message: String(error) }))
      return
    }
    if (object && req.method === 'GET') {
      stats.downloads++
      const input = fs.createReadStream(objectFile(object[1]))
      input.on('error', () => json(404, { message: 'missing object' }))
      input.on('open', () => { res.writeHead(200); input.pipe(res) })
      return
    }
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      let body = {}
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {} } catch { return json(400, { message: 'bad json' }) }
      const page = (cursor, limit) => {
        const all = [...locks.values()], start = Number(cursor || 0), size = Number(limit || 100)
        stats.pages++
        if (!start) stats.listings++
        const next = start + size < all.length ? String(start + size) : undefined
        return { items: all.slice(start, start + size), next }
      }
      const reply = send => pageDelayMs ? setTimeout(send, pageDelayMs) : send()
      if (route === '/locks/verify' && req.method === 'POST') {
        const { items, next } = page(body.cursor, body.limit)
        return reply(() => json(200, { ours: items.filter(l => l.owner.name === me), theirs: items.filter(l => l.owner.name !== me), next_cursor: next }))
      }
      if (route === '/locks' && req.method === 'GET') {
        const wanted = url.searchParams.get('path')
        if (wanted) return json(200, { locks: [...locks.values()].filter(l => l.path === wanted) })
        const { items, next } = page(url.searchParams.get('cursor'), url.searchParams.get('limit'))
        return reply(() => json(200, { locks: items, next_cursor: next }))
      }
      if (route === '/locks' && req.method === 'POST') {
        const existing = [...locks.values()].find(l => l.path === body.path)
        if (existing) return json(409, { lock: existing, message: 'already locked' })
        return json(201, { lock: addLock(body.path) })
      }
      const unlock = route.match(/^\/locks\/([^/]+)\/unlock$/)
      if (unlock && req.method === 'POST') {
        const lock = locks.get(unlock[1])
        if (!lock) return json(404, { message: 'Lock not found' })
        if (lock.owner.name !== me && !body.force) return json(403, { message: 'not your lock' })
        locks.delete(lock.id)
        stats.unlocks++
        return json(200, { lock })
      }
      if (route === '/objects/batch' && req.method === 'POST') {
        const base = `http://127.0.0.1:${server.address().port}/repo.git/info/lfs/objects/`
        return json(200, { transfer: 'basic', objects: body.objects.map(({ oid, size }) => {
          const exists = fs.existsSync(objectFile(oid))
          if (body.operation === 'upload') return exists ? { oid, size } : { oid, size, actions: { upload: { href: base + oid } } }
          return exists ? { oid, size, actions: { download: { href: base + oid } } } : { oid, size, error: { code: 404, message: 'missing object' } }
        }) })
      }
      json(404, { message: `no route ${req.method} ${route}` })
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}/repo.git/info/lfs`,
    locks, stats, addLock, objectDirs,
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve) }),
  }
}

module.exports = { startLfsServer }
