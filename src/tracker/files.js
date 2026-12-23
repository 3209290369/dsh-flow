import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { safeFile } from '../../checkpoint-store.js'

export const sessionId = agent => agent?.session?.header?.id

const insideWorkspace = rel => !!rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)

function workspacePath(agent, file) {
  const cwd = agent?.session?.header?.cwd
  if (typeof cwd !== 'string' || !cwd.trim() || !safeFile(file)) return null
  const root = resolve(cwd), target = resolve(root, file), rel = relative(root, target)
  return insideWorkspace(rel) ? target : null
}

// Reuse a recent sha256 when the file's stat fingerprint is unchanged. Files
// whose mtime is still fresh bypass the cache so coarse-grained timestamps
// (e.g. FAT) cannot hide a same-tick rewrite of identical size.
const hashCache = new WeakMap()
const HASH_CACHE_LIMIT = 256
const FRESH_MTIME_MS = 2000
function cachedHash(agent, path, info) {
  if (!agent || typeof agent !== 'object') return null
  const cache = hashCache.get(agent)
  const hit = cache?.get(path)
  if (!hit || hit.mtimeMs !== info.mtimeMs || hit.ctimeMs !== info.ctimeMs || hit.size !== info.size) return null
  if (Date.now() - info.mtimeMs <= FRESH_MTIME_MS) return null
  cache.delete(path)
  cache.set(path, hit)
  return hit.sha256
}
function rememberHash(agent, path, info, sha256) {
  if (!agent || typeof agent !== 'object') return
  let cache = hashCache.get(agent)
  if (!cache) hashCache.set(agent, cache = new Map())
  cache.delete(path)
  cache.set(path, { mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size, sha256 })
  while (cache.size > HASH_CACHE_LIMIT) cache.delete(cache.keys().next().value)
}

async function fileHash(agent, file) {
  const path = workspacePath(agent, file)
  if (!path) return null
  let info
  try { info = await stat(path) } catch { return null }
  const cached = cachedHash(agent, path, info)
  if (cached) return cached
  try {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    const sha256 = hash.digest('hex')
    rememberHash(agent, path, info, sha256)
    return sha256
  } catch { return null }
}

const hashConcurrency = 4
async function fileHashes(agent, files) {
  const hashes = new Array(files.length)
  let next = 0
  const worker = async () => {
    while (next < files.length) {
      const index = next++
      hashes[index] = await fileHash(agent, files[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(hashConcurrency, files.length) }, () => worker()))
  return hashes
}

export async function captureFileHashes(agent, t, files = t.checked ?? []) {
  const targets = [...new Set(files.filter(safeFile))]
  if (!targets.length) return
  const hashes = await fileHashes(agent, targets)
  const rows = targets.map((file, index) => hashes[index] ? { file, sha256: hashes[index] } : null).filter(Boolean)
  if (!rows.length) return
  const byFile = new Map(rows.map(row => [row.file, row]))
  t.hashes = [...(t.hashes ?? []).filter(row => !byFile.has(row.file)), ...rows].slice(-128)
  if (t.evidence) t.evidence = t.evidence.map(row => byFile.has(row.file) && !row.sha256 ? { ...row, sha256: byFile.get(row.file).sha256 } : row)
}

export async function refreshFileHashes(agent, s) {
  const hashes = s.task.hashes ?? []
  if (!hashes.length) return
  const current = await fileHashes(agent, hashes.map(row => row.file))
  const stale = hashes.filter((row, index) => !current[index] || current[index] !== row.sha256).map(row => row.file)
  if (!stale.length) return
  const changed = new Set(stale)
  const added = stale.filter(file => !s.task.outstanding.includes(file))
  const before = s.task.outstanding.length
  s.task.outstanding = [...s.task.outstanding, ...added].slice(-128)
  s.task.checked = (s.task.checked ?? []).filter(file => !changed.has(file))
  s.task.evidence = (s.task.evidence ?? []).filter(row => !changed.has(row.file))
  s.task.hashes = hashes.filter(row => !changed.has(row.file))
  s.task.coverage = (s.task.coverage ?? []).filter(row => !changed.has(row.file))
  if (s.task.items) s.task.items = s.task.items.filter(row => !row.files.some(file => changed.has(file)))
  s.task.check = ''
  s.task.scope = ''
  s.m.pending = Math.max(0, s.m.pending + s.task.outstanding.length - before)
  s.dirty = true
}