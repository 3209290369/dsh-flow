import { readFile, rm } from 'node:fs/promises'
import { canonical, memory, pathKey } from '../../engine.js'
import { safeReadPath, textBudget } from './request.js'
import { CURSOR_TTL_MS, abortCursor, armCursorExpiry, bucketFor, completedCursor, cursorBuckets, cursorGeneration, cursorPath, isRetiredCursor, nextCursorId, saveCursor } from './cursor-state.js'
import { launchCursorTasks, nextCursorResult } from './cursor-jobs.js'

export async function startProgressive(tools, args, exec, journal, binding) {
  const { agent } = exec
  if (!agent) throw Error('渐进读取需要 DSH Agent 上下文。')
  const files = [], seenPaths = new Set()
  for (const raw of args.paths ?? []) {
    const display = canonical(raw), key = pathKey(display)
    if (!seenPaths.has(key)) { seenPaths.add(key); files.push(display) }
  }
  if (files.length < 1 || files.length > 8 || files.some(path => !safeReadPath(path))) throw Error('渐进读取需要 1–8 个工作区内的有效路径。')
  const bucket = bucketFor(agent), id = nextCursorId()
  const budget = textBudget(agent)
  const cursor = { id, agent, sessionId: agent.session?.header?.id, dir: journal?.dir, epoch: memory(agent).epoch, bindingKey: binding?.key, total: files.length, completed: 0, delivered: 0, pending: files.length,
    paths: files, deliveredPaths: new Set(), dedupAnchors: new Map(), args: { limit: args.limit, offset: args.offset, focus: args.focus }, perFile: budget <= 0 ? 0 : Math.min(5000, Math.max(600, Math.floor(budget / files.length))),
    ready: [], waiters: [], createdAt: Date.now(), started: performance.now(), elapsedMs: 0, closed: '', controller: new AbortController() }
  bucket.set(id, cursor)
  armCursorExpiry(cursor, bucket)
  launchCursorTasks(tools, cursor, files, journal, binding)
  const cancel = () => abortCursor(cursor, 'cancelled')
  exec.signal?.addEventListener('abort', cancel, { once: true })
  if (exec.signal?.aborted) cancel()
  const first = await nextCursorResult(cursor, exec.signal, true)
  exec.signal?.removeEventListener('abort', cancel)
  if (exec.signal?.aborted) abortCursor(cursor, 'cancelled')
  if (memory(agent).epoch !== cursor.epoch || (binding?.key && journal?.binding?.(agent)?.key !== binding.key)) abortCursor(cursor, 'stale')
  await saveCursor(cursor, journal?.dir)
  if (cursor.closed && bucket.get(id) === cursor) bucket.delete(id)
  return JSON.stringify(first)
}

export async function nextProgressive(agent, cursorId, exec = {}) {
  if (!agent) throw Error('读取游标需要 DSH Agent 上下文。')
  const generation = cursorGeneration(agent)
  const bucket = cursorBuckets.get(agent) ?? bucketFor(agent)
  let cursor = bucket.get(cursorId), restoreError
  if (!cursor && exec.dir) {
    try {
      const file = cursorPath(exec.dir, cursorId), saved = JSON.parse(await readFile(file, 'utf8'))
      if (cursorGeneration(agent) !== generation) throw Error('读取游标不存在、已过期或已完成。')
      const currentEpoch = memory(agent).epoch
      const validShape = saved && saved.id === cursorId && typeof saved.sessionId === 'string' && saved.sessionId &&
        saved.sessionId === agent?.session?.header?.id &&
        Number.isFinite(saved.createdAt) && saved.createdAt <= Date.now() + 60000 &&
        Array.isArray(saved.paths) && saved.paths.length >= 1 && saved.paths.length <= 8 && saved.paths.every(safeReadPath) &&
        Array.isArray(saved.delivered) && saved.delivered.every(path => typeof path === 'string' && saved.paths.includes(path)) &&
        saved.args && typeof saved.args === 'object' && !Array.isArray(saved.args) &&
        (saved.bindingKey === undefined || typeof saved.bindingKey === 'string') &&
        Number.isSafeInteger(saved.epoch)
      if (validShape && saved.bindingKey && saved.bindingKey !== exec.binding?.key) {
        await rm(file, { force: true })
        throw Error('读取游标属于其他任务。')
      }
      if (!validShape || Date.now() - saved.createdAt >= CURSOR_TTL_MS || saved.epoch !== currentEpoch || isRetiredCursor(cursorId)) {
        await rm(file, { force: true }).catch(() => {})
        throw Error('读取游标不存在、已过期或已完成。')
      }
      const delivered = new Set(saved.delivered), missing = saved.paths.filter(path => !delivered.has(path))
      if (missing.length && exec.tools) {
        const budget = textBudget(agent)
        cursor = { id: cursorId, agent, sessionId: saved.sessionId, dir: exec.dir, epoch: saved.epoch, bindingKey: saved.bindingKey, total: saved.paths.length,
          completed: delivered.size, delivered: delivered.size, pending: missing.length, paths: saved.paths, deliveredPaths: delivered,
          dedupAnchors: new Map((saved.dedup ?? []).filter(entry => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && typeof entry[1] === 'string' && delivered.has(entry[1]))),
          args: saved.args, perFile: budget <= 0 ? 0 : Math.min(5000, Math.max(600, Math.floor(budget / Math.max(1, missing.length)))), ready: [], waiters: [],
          createdAt: saved.createdAt, started: performance.now(), elapsedMs: 0, closed: '', controller: new AbortController() }
        bucket.set(cursorId, cursor)
        armCursorExpiry(cursor, bucket)
        launchCursorTasks(exec.tools, cursor, missing, exec.journal, exec.binding)
      } else { await rm(file, { force: true }); throw Error('读取游标不存在、已过期或已完成。') }
    } catch (error) {
      if (error?.message === '读取游标属于其他任务。') restoreError = error
    }
  }
  if (!cursor) {
    const done = completedCursor(agent, cursorId)
    if (done) {
      if (done.sessionId && done.sessionId !== agent?.session?.header?.id) throw Error('读取游标不存在、已过期或已完成。')
      if (done.bindingKey && exec.binding?.key !== done.bindingKey) throw Error('读取游标属于其他任务。')
      if (memory(agent).epoch !== done.epoch) throw Error('读取游标不存在、已过期或已完成。')
      return JSON.stringify(done.result)
    }
    throw restoreError ?? Error('读取游标不存在、已过期或已完成。')
  }
  if (cursor.bindingKey && exec.binding?.key !== cursor.bindingKey) {
    abortCursor(cursor, 'stale')
    bucket.delete(cursor.id)
    const dir = exec.dir ?? cursor.dir
    if (dir) await rm(cursorPath(dir, cursorId), { force: true }).catch(() => {})
    throw Error('读取游标属于其他任务。')
  }
  if (memory(agent).epoch !== cursor.epoch) abortCursor(cursor, 'stale')
  if (exec.signal?.aborted) abortCursor(cursor, 'cancelled')
  if (exec.cancel === true) abortCursor(cursor, 'cancelled')
  const result = await nextCursorResult(cursor, exec.signal, true)
  const dir = exec.dir ?? cursor.dir
  if (cursor.closed || result.status === 'done') {
    clearTimeout(cursor.expiry)
    bucket.delete(cursor.id)
    if (dir) await rm(cursorPath(dir, cursorId), { force: true }).catch(() => {})
  }
  else await saveCursor(cursor, dir)
  return JSON.stringify(result)
}