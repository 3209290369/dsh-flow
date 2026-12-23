import { encode, memory } from '../../engine.js'
import { batch } from './batch.js'
import { completeRead } from './completeRead.js'
import { MAX_PROGRESSIVE_WORKERS, abortCursor, contentHash, finishCursor, CURSOR_TTL_MS } from './cursor-state.js'

function encodeDelivered(agent, row, force = false) {
  if (!agent || !row?.ok || row.clipped || row.redacted || typeof row.text !== 'string') return row
  const delta = encode(agent, row.path, row.text, { force })
  if (!delta) return row
  const encoded = { path: row.path, ok: true, clipped: false, ...(row.nextLine !== undefined ? { nextLine: row.nextLine } : {}), ...delta }
  return JSON.stringify(encoded).length < JSON.stringify(row).length ? encoded : row
}

export function prepareDelivered(agent, row, anchors, options) {
  if (options?.offset !== undefined) return row
  const hash = contentHash(row)
  if (!hash) return row
  const first = anchors.get(hash)
  if (first) {
    const ref = { path: row.path, ok: true, sameTextAs: first }
    return JSON.stringify(ref).length < JSON.stringify(row).length ? ref : row
  }
  const encoded = encodeDelivered(agent, row, options?.limit !== undefined)
  if (encoded !== row) {
    if (encoded.reuse) anchors.set(hash, encoded.reuse)
    return encoded
  }
  anchors.set(hash, row.path)
  return row
}

export function launchCursorTasks(tools, cursor, paths, journal, binding) {
  let next = 0
  const worker = async () => {
    while (next < paths.length && !cursor.closed && !cursor.controller.signal.aborted) {
      const path = paths[next++]
      try {
        const background = { agent: cursor.agent, signal: cursor.controller.signal, pipeline: true, deferEncoding: true }
        const raw = cursor.args.limit === undefined && cursor.args.offset === undefined
          ? await completeRead(tools, { paths: [path], focus: cursor.args.focus }, background, cursor.perFile)
          : await batch(tools, { paths: [path], limit: cursor.args.limit ?? 80, offset: cursor.args.offset, focus: cursor.args.focus }, background, cursor.perFile)
        const report = JSON.parse(raw), row = report.results[0]
        if (memory(cursor.agent).epoch !== cursor.epoch || (binding?.key && journal?.binding?.(cursor.agent)?.key !== binding.key)) abortCursor(cursor, 'stale')
        else if (row) { cursor.elapsedMs += report.elapsedMs || 0; await journal?.batch?.(cursor.agent, report, binding).catch(() => {}); deliverCursor(cursor, row) }
      } catch (error) { if (!cursor.controller.signal.aborted) deliverCursor(cursor, { path, ok: false, clipped: true, text: `读取失败：${error?.message ?? '未知错误'}` }) }
      finally { cursor.pending--; for (const wake of cursor.waiters.splice(0)) wake() }
    }
  }
  for (let i = 0; i < Math.min(MAX_PROGRESSIVE_WORKERS, paths.length); i++) worker()
}

function deliverCursor(cursor, row) {
  if (cursor.closed) return
  cursor.ready.push(row)
  cursor.completed++
  for (const wake of cursor.waiters.splice(0)) wake()
}

export async function nextCursorResult(cursor, signal, wait = true) {
  if (cursor.closed) return { cursor: cursor.id, status: cursor.closed, results: [], remaining: cursor.total - cursor.delivered }
  const progress = () => {
    const remaining = cursor.total - cursor.delivered
    return remaining > 0 ? { remaining, continuation: { tool: 'flow_read_next', arguments: { cursor: cursor.id }, remaining, expiresAt: cursor.createdAt + CURSOR_TTL_MS } } : { remaining: 0 }
  }
  if (cursor.ready.length) {
    const row = prepareDelivered(cursor.agent, cursor.ready.shift(), cursor.dedupAnchors, cursor.args)
    cursor.delivered++
    cursor.deliveredPaths?.add(row.path)
    const result = { cursor: cursor.id, status: 'ready', results: [row], completed: cursor.completed, ...progress(),
      elapsedMs: cursor.elapsedMs + Math.round(performance.now() - cursor.started) }
    if (cursor.delivered >= cursor.total) finishCursor(cursor, { cursor: cursor.id, status: 'done', results: [], completed: cursor.completed, remaining: 0, elapsedMs: result.elapsedMs })
    return result
  }
  if (cursor.pending === 0) return { cursor: cursor.id, status: 'done', results: [], completed: cursor.completed, remaining: 0,
    elapsedMs: cursor.elapsedMs + Math.round(performance.now() - cursor.started) }
  if (!wait) return { cursor: cursor.id, status: 'waiting', results: [], completed: cursor.completed, ...progress() }
  await new Promise(resolve => {
    let settled = false
    let timer
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', wake)
      const index = cursor.waiters.indexOf(wake)
      if (index >= 0) cursor.waiters.splice(index, 1)
    }
    const wake = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    cursor.waiters.push(wake)
    timer = setTimeout(wake, 15000)
    signal?.addEventListener('abort', wake, { once: true })
    Promise.resolve().then(() => {
      if (cursor.ready.length || cursor.pending === 0 || cursor.closed) wake()
    })
  })
  if (signal?.aborted) abortCursor(cursor, 'cancelled')
  return nextCursorResult(cursor, signal, false)
}