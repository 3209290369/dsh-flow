import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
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

async function fileHash(agent, file) {
  const path = workspacePath(agent, file)
  if (!path) return null
  try {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    return hash.digest('hex')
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