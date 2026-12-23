import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, rmSync } from 'node:fs'
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const cursorBuckets = new WeakMap()
const cursorDirs = new WeakMap()
const cursorGenerations = new WeakMap()
const completedCursors = new Map()
const retiredCursors = new Set()
const COMPLETED_TTL_MS = 60 * 1000
let cursorSequence = 0
const cursorSweeps = new Map()
export const MAX_PROGRESSIVE_WORKERS = 8
export const CURSOR_TTL_MS = 10 * 60 * 1000
const fullFile = /\(End of file - total \d+ lines\)\s*$/

export function nextCursorId() {
  return `flow-${++cursorSequence}-${randomUUID().slice(0, 8)}`
}

export function contentHash(row) {
  if (!row?.ok || row.clipped || row.redacted || typeof row.text !== 'string' || !fullFile.test(row.text)) return
  return createHash('sha256').update(row.text).digest('hex')
}

export function cursorGeneration(agent) {
  return agent && (typeof agent === 'object' || typeof agent === 'function') ? cursorGenerations.get(agent) ?? 0 : 0
}

export function resetReadCursors(agent, dir) {
  if (agent && (typeof agent === 'object' || typeof agent === 'function')) cursorGenerations.set(agent, cursorGeneration(agent) + 1)
  const bucket = cursorBuckets.get(agent)
  if (bucket) for (const cursor of bucket.values()) {
    abortCursor(cursor, 'cleared')
    const cursorDir = cursor.dir ?? dir
    if (cursorDir) try { rmSync(cursorPath(cursorDir, cursor.id), { force: true }) } catch {}
  }
  cursorBuckets.delete(agent)
  const sid = agent?.session?.header?.id
  removeSessionCursors(dir ?? cursorDirs.get(agent), sid)
  for (const [id, entry] of completedCursors) if (!sid || entry.sessionId === sid) completedCursors.delete(id)
}

export function cursorPath(dir, id) { return join(dir, 'cursors', createHash('sha256').update(id).digest('hex') + '.json') }

export function removeCursorFile(cursor) { if (cursor.dir) rm(cursorPath(cursor.dir, cursor.id), { force: true }).catch(() => {}) }

function removeSessionCursors(dir, sessionId) {
  if (!dir || typeof sessionId !== 'string' || !sessionId) return
  const folder = join(dir, 'cursors')
  try {
    for (const name of readdirSync(folder)) {
      if (!name.endsWith('.json')) continue
      const file = join(folder, name)
      try {
        const saved = JSON.parse(readFileSync(file, 'utf8'))
        if (saved?.sessionId === sessionId) rmSync(file, { force: true })
      } catch {}
    }
  } catch {}
}

function retireCursor(id) {
  if (!id) return
  retiredCursors.add(id)
  while (retiredCursors.size > 128) retiredCursors.delete(retiredCursors.values().next().value)
}

export function isRetiredCursor(id) { return retiredCursors.has(id) }

export function abortCursor(cursor, reason) {
  if (cursor.closed) return
  cursor.closed = reason
  retireCursor(cursor.id)
  clearTimeout(cursor.expiry)
  cursor.controller.abort(new Error(reason))
  for (const wake of cursor.waiters.splice(0)) wake()
  removeCursorFile(cursor)
}

export function armCursorExpiry(cursor, bucket) {
  clearTimeout(cursor.expiry)
  const wait = Math.max(1000, cursor.createdAt + CURSOR_TTL_MS - Date.now())
  cursor.expiry = setTimeout(() => {
    abortCursor(cursor, 'expired')
    if (bucket.get(cursor.id) === cursor) bucket.delete(cursor.id)
  }, wait)
  cursor.expiry.unref?.()
}

// Deliver the last row and release the cursor immediately instead of waiting
// for the ten-minute TTL. A short in-memory tombstone keeps a repeated
// flow_read_next idempotent without keeping cursor files or timers alive.
export function finishCursor(cursor, doneResult) {
  if (!cursor.closed) {
    cursor.closed = 'done'
    retireCursor(cursor.id)
    clearTimeout(cursor.expiry)
    cursor.expiry = null
    for (const wake of cursor.waiters.splice(0)) wake()
    removeCursorFile(cursor)
    const bucket = cursorBuckets.get(cursor.agent)
    if (bucket?.get(cursor.id) === cursor) bucket.delete(cursor.id)
  }
  if (!cursor.id) return
  const now = Date.now()
  for (const [id, entry] of completedCursors) if (now - entry.at > COMPLETED_TTL_MS) completedCursors.delete(id)
  completedCursors.set(cursor.id, { sessionId: cursor.sessionId, bindingKey: cursor.bindingKey, epoch: cursor.epoch, result: doneResult, at: now })
  while (completedCursors.size > 32) completedCursors.delete(completedCursors.keys().next().value)
}

export function completedCursor(agent, id) {
  const entry = completedCursors.get(id)
  if (!entry) return null
  if (Date.now() - entry.at > COMPLETED_TTL_MS) { completedCursors.delete(id); return null }
  return entry
}

export async function sweepExpiredCursors(dir) {
  if (!dir) return
  const now = Date.now()
  if ((cursorSweeps.get(dir) ?? 0) > now - 60000) return
  cursorSweeps.set(dir, now)
  if (cursorSweeps.size > 32) cursorSweeps.delete(cursorSweeps.keys().next().value)
  let entries
  try { entries = await readdir(join(dir, 'cursors'), { withFileTypes: true }) } catch { return }
  const cutoff = now - CURSOR_TTL_MS
  await Promise.all(entries.filter(entry => entry.isFile()).map(async entry => {
    const file = join(dir, 'cursors', entry.name)
    try { const info = await stat(file); if (info.mtimeMs < cutoff) await rm(file, { force: true }) } catch {}
  }))
}

export function bucketFor(agent) {
  let bucket = cursorBuckets.get(agent)
  if (!bucket) { bucket = new Map(); cursorBuckets.set(agent, bucket) }
  const cutoff = Date.now() - CURSOR_TTL_MS
  for (const [id, cursor] of bucket) if (cursor.createdAt < cutoff) { abortCursor(cursor, 'expired'); bucket.delete(id) }
  while (bucket.size >= 16) {
    const oldest = bucket.values().next().value
    abortCursor(oldest, 'capacity')
    bucket.delete(oldest.id)
  }
  return bucket
}

export async function saveCursor(cursor, dir) {
  if (!dir) return
  if (cursor.agent && (typeof cursor.agent === 'object' || typeof cursor.agent === 'function')) cursorDirs.set(cursor.agent, dir)
  if (cursor.closed) {
    if (cursor.closed === 'done') await mkdir(join(dir, 'cursors'), { recursive: true }).catch(() => {})
    return
  }
  sweepExpiredCursors(dir).catch(() => {})
  let temp, target
  try {
    await mkdir(join(dir, 'cursors'), { recursive: true })
    if (cursor.closed) return
    target = cursorPath(dir, cursor.id)
    temp = `${target}.${randomUUID()}`
    await writeFile(temp, JSON.stringify({ id: cursor.id, sessionId: cursor.sessionId, createdAt: cursor.createdAt,
      paths: cursor.paths, delivered: [...cursor.deliveredPaths], dedup: [...cursor.dedupAnchors],
      args: cursor.args, bindingKey: cursor.bindingKey, total: cursor.total, epoch: cursor.epoch }))
    if (cursor.closed) { await rm(temp, { force: true }).catch(() => {}); return }
    await rename(temp, target)
    if (cursor.closed) await rm(target, { force: true }).catch(() => {})
  } catch {}
  finally { if (temp) await rm(temp, { force: true }).catch(() => {}) }
}

export { cursorBuckets }