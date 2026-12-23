import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isBlockedPath, containsSecretContent } from '../../sensitive.js'
import { canonical, pathKey } from './paths.js'
import { hash } from './hash.js'
import { sections } from './sections.js'
import { memory, peekMemory } from './state.js'

const eof = /\(End of file - total \d+ lines\)\s*$/
const sensitiveAnchorPath = isBlockedPath
const MAX_ANCHORS = 24
const MAX_CACHED_ANCHORS = 32
const ANCHOR_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const anchorDirs = new WeakMap()
const anchorCacheStates = new WeakMap()
const sessionId = agent => agent?.session?.header?.id

function indexAnchor(s, anchor) {
  const paths = s.anchorHashes.get(anchor.key) ?? new Set()
  paths.add(pathKey(anchor.path))
  s.anchorHashes.set(anchor.key, paths)
}

function unindexAnchor(s, anchor) {
  const paths = s.anchorHashes.get(anchor.key)
  if (!paths) return
  paths.delete(pathKey(anchor.path))
  if (!paths.size) s.anchorHashes.delete(anchor.key)
}

function deleteAnchor(s, key) {
  const anchor = s.anchors.get(key)
  if (!anchor) return
  s.anchors.delete(key)
  unindexAnchor(s, anchor)
}

function buildAnchor(path, text, { step, partial = false, log = false, changed = false, key, lines: knownLines, blocks: knownBlocks } = {}) {
  const lines = knownLines ?? text.split('\n'), blocks = knownBlocks ?? (log ? [] : sections(text)), blockStarts = new Map()
  for (const b of blocks) {
    const starts = blockStarts.get(b.key) ?? []
    starts.push(b.start); blockStarts.set(b.key, starts)
  }
  const positions = new Map()
  for (let i = 0; i < lines.length; i++) if (lines[i] && !positions.has(lines[i])) positions.set(lines[i], i)
  return { blocks: blockStarts, path, key: key ?? hash(text), text, step, partial, log, lines, positions, changed }
}

function cacheState(agent) {
  if (!agent || (typeof agent !== 'object' && typeof agent !== 'function')) return { restored: true, promise: Promise.resolve(), timer: null, dirty: false }
  if (!anchorCacheStates.has(agent)) anchorCacheStates.set(agent, { restored: false, promise: Promise.resolve(), timer: null, dirty: false })
  return anchorCacheStates.get(agent)
}

function anchorFile(agent, dir = anchorDirs.get(agent)) {
  const id = sessionId(agent)
  return typeof dir === 'string' && typeof id === 'string' && id ? join(dir, 'anchors', hash(id) + '.json') : undefined
}

export function configureAnchorCache(agent, dir) {
  if (agent && typeof dir === 'string' && dir) anchorDirs.set(agent, dir)
}

export async function restoreAnchorCache(agent) {
  const file = anchorFile(agent), cs = cacheState(agent)
  if (!file || cs.restored) return cs.promise
  cs.restored = true
  cs.promise = (async () => {
    try {
      const raw = await readFile(file, 'utf8'), data = JSON.parse(raw)
      if (!data || data.version !== 1 || !Array.isArray(data.anchors)) return
      if (!Number.isFinite(data.savedAt) || Date.now() - data.savedAt > ANCHOR_CACHE_TTL_MS) { await rm(file, { force: true }).catch(() => {}); return }
      const s = memory(agent)
      for (const row of data.anchors.slice(-MAX_CACHED_ANCHORS)) {
        if (!row || typeof row.path !== 'string' || row.path.length > 4096 || typeof row.text !== 'string' || !row.text || row.text.length > 64000) continue
        if (sensitiveAnchorPath(row.path) || containsSecretContent(row.text)) continue
        if (s.anchors.has(pathKey(row.path))) continue
        const lines = row.text.split('\n')
        if (lines.length > 2000) continue
        const anchor = buildAnchor(canonical(row.path), row.text, { step: Number.isSafeInteger(row.step) ? row.step : 0, partial: !!row.partial, log: !!row.log, changed: !!row.changed, lines })
        s.anchors.set(pathKey(anchor.path), anchor)
        indexAnchor(s, anchor)
        s.step = Math.max(s.step, anchor.step)
      }
      while (s.anchors.size > MAX_ANCHORS) deleteAnchor(s, s.anchors.keys().next().value)
    } catch { /* Missing or corrupt cache is non-fatal; dedup starts fresh. */ }
  })()
  return cs.promise
}

async function writeAnchorCache(agent) {
  const file = anchorFile(agent)
  if (!file) return
  const s = peekMemory(agent)
  const rows = []
  for (const a of s?.anchors.values() ?? []) {
    if (sensitiveAnchorPath(a.path) || containsSecretContent(a.text) || a.text.length > 64000) continue
    rows.push({ path: a.path, text: a.text, step: a.step, partial: !!a.partial, log: !!a.log, changed: !!a.changed })
  }
  if (!rows.length) { await rm(file, { force: true }).catch(() => {}); return }
  const dir = dirname(file)
  await mkdir(dir, { recursive: true })
  const temp = join(dir, `.${randomUUID()}.tmp`)
  const payload = JSON.stringify({ version: 1, savedAt: Date.now(), anchors: rows.slice(-MAX_CACHED_ANCHORS) })
  try {
    await writeFile(temp, payload, { flag: 'wx', mode: 0o600 })
    await rename(temp, file)
  } catch (err) { await rm(temp, { force: true }).catch(() => {}); throw err }
}

function persistAnchorCache(agent, cs) {
  cs.promise = cs.promise.then(async () => {
    if (!cs.dirty) return
    cs.dirty = false
    try { await writeAnchorCache(agent) } catch { cs.dirty = true }
  })
  return cs.promise
}

export function scheduleAnchorSave(agent) {
  if (!anchorFile(agent)) return
  const cs = cacheState(agent)
  cs.dirty = true
  if (cs.timer) return
  cs.timer = setTimeout(() => {
    cs.timer = null
    persistAnchorCache(agent, cs)
  }, 120)
  cs.timer.unref?.()
}

export async function flushAnchorCache(agent) {
  if (!anchorFile(agent)) return
  const cs = cacheState(agent)
  if (cs.timer) { clearTimeout(cs.timer); cs.timer = null }
  if (!cs.dirty) return cs.promise
  await persistAnchorCache(agent, cs)
}

export async function clearAnchorCache(agent, dir = anchorDirs.get(agent)) {
  const previous = cacheState(agent)
  if (previous.timer) { clearTimeout(previous.timer); previous.timer = null }
  await previous.promise.catch(() => {})
  const s = peekMemory(agent)
  if (s) { s.anchors.clear(); s.anchorHashes.clear(); anchorCacheStates.set(agent, { restored: true, promise: Promise.resolve(), timer: null, dirty: false }) }
  const file = anchorFile(agent, dir)
  if (!file) return
  await rm(file, { force: true }).catch(() => {})
  await rmdir(dirname(file)).catch(() => {})
}

// A reference always points directly to a literal, never another reference.
export function encode(agent, path, text, { local, partial = false, log = false, force = false, reuseOnly = false } = {}) {
  if (!agent || typeof path !== 'string' || typeof text !== 'string' || !text || path.length > 4096 || text.length > 64000 || isBlockedPath(path) || containsSecretContent(text) ||
      (!log && !partial && !eof.test(text))) return
  const s = memory(agent), p = canonical(path), pk = pathKey(p), key = hash(text)
  const old = s.anchors.get(pk)
  const localAnchors = [...(local?.values() ?? [])]
  const exact = localAnchors.filter(a => a.key === key)
  for (const keyPath of s.anchorHashes.get(key) ?? []) {
    const anchor = s.anchors.get(keyPath)
    if (anchor && anchor.step < s.step) exact.push(anchor)
  }
  // A second version of the same path cannot reuse the earlier literal as the latest version.
  if (old?.changed && old.key === key) force = true
  if (old && old.key !== key) old.changed = true
  if (!force && text.length > 300) {
    for (const a of exact) {
      if (log === a.log && !a.changed && a.key === key && a.text === text && !partial && !a.partial && (!log || pathKey(a.path) === pk)) {
        return { reuse: a.path, step: a.step, detail: '复用相同的完整输出，显式指定 offset 可重取' }
      }
    }
  }
  if (reuseOnly) return
  const close = a => {
    const delta = Math.abs(a.text.length - text.length)
    return delta <= 4096 || delta <= Math.max(a.text.length, text.length) * .35
  }
  const candidates = [...localAnchors.filter(close), ...[...s.anchors.values()].filter(a => a.step < s.step && close(a))]
  const lines = text.split('\n')
  if (lines.length > 2000) return
  let blocks
  const getBlocks = () => blocks ?? (blocks = log ? [] : sections(text))
  const shared = a => {
    const current = getBlocks()
    if (!current.length) return 0
    const seen = new Set()
    for (const b of current) if (a.blocks.has(b.key)) for (let i = b.start; i <= b.end; i++) seen.add(i)
    return seen.size
  }
  if (!force && text.length > 300) {
    // Match exact line ranges. Preserve every changed line and the end marker.
    const ranked = candidates.reverse().map(a => ({ a, shared: shared(a) })).sort((x, y) => y.shared - x.shared).slice(0, 12)
    for (const { a } of ranked) {
      if (log || a.log || lines.length < 3 || a.lines.length < 3 || ((partial || a.partial) && pathKey(a.path) !== pk)) continue
      if (lines.length > 1500 || a.lines.length > 1500) continue
      const matches = new Map(), usedBase = new Map()
      for (const b of getBlocks()) {
        const starts = a.blocks.get(b.key) ?? [], length = b.end - b.start + 1
        const j = starts.find(start => {
          const used = usedBase.get(start)
          if (used && Array.from({ length }).some((_, k) => used.has(start + k))) return false
          return lines.slice(b.start, b.end + 1).every((line, k) => line === a.lines[start + k])
        })
        if (j !== undefined) {
          matches.set(b.start, j)
          let used = usedBase.get(j)
          if (!used) usedBase.set(j, used = new Set())
          for (let k = 0; k < length; k++) used.add(j + k)
        }
      }
      const parts = []
      for (let i = 0; i < lines.length;) {
        const j = matches.get(i) ?? a.positions.get(lines[i]); let n = 0
        if (j !== undefined) while (i + n < lines.length && lines[i + n] === a.lines[j + n]) n++
        if (n && (n >= 3 || lines[i].length > 160)) {
          parts.push({ lines: [j + 1, j + n] }); i += n
        } else {
          if (typeof parts.at(-1) === 'string') parts[parts.length - 1] += '\n' + lines[i]
          else parts.push(lines[i]); i++
        }
      }
      const delta = { base: a.path, step: a.step, parts, format: '按换行拼接，lines 为基准输出正文行号，首行为1，含两端' }
      if (!partial && !a.partial && lines.length === a.lines.length) {
        const changes = []
        for (let i = 0; i < lines.length && changes.length <= 4; i++) {
          if (lines[i] !== a.lines[i]) changes.push({ line: i + 1, before: a.lines[i], after: lines[i] })
        }
        if (changes.length > 0 && changes.length <= 4 && JSON.stringify(changes).length < 400) {
          delta.changes = changes
          delta.format = '完整比对，仅 changes 列出的正文行不同，其余逐行相同，无需补读。parts 按换行拼接，lines 引用基准正文行号（从1起，含两端）。'
        }
      }
      if (JSON.stringify(delta).length + 80 < text.length) return delta
    }
  }
  if (old && old.step === s.step && old.key !== key) { deleteAnchor(s, pk); scheduleAnchorSave(agent); return }
  if (old) unindexAnchor(s, old)
  const anchor = buildAnchor(p, text, { step: s.step, partial, log, key, lines, blocks: getBlocks() })
  s.anchors.set(pk, anchor); indexAnchor(s, anchor); local?.set(pk, anchor); scheduleAnchorSave(agent)
  while (s.anchors.size > MAX_ANCHORS) deleteAnchor(s, s.anchors.keys().next().value)
}