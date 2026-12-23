import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { allocate, canonical, encode, memory, observe, pathKey } from '../../engine.js'
import { tokenDelta } from '../../token-meter.js'
import { hostConcurrencyLimit } from '../../host-limiter.js'
import { isBlockedPath, sanitizeContent } from '../../sensitive.js'
import { filePattern } from '../../workflow-config.js'
import { capacity, pageSanitizeState, rememberPageSanitizeState } from './state.js'
import { wrapper, safeReadPath, textBudget } from './request.js'
import { lastDisplayedLine, collectCompletePageAnchors } from './pages.js'
import { dispatch } from './dispatch.js'
import { compact } from './compact.js'

const retryableCodes = new Set(['EAGAIN', 'EBUSY', 'ETIMEDOUT'])
const useOffset = /Use offset=(\d+) to continue\.\)\s*$/i
const numberedPrefix = /(?:^|\n)\s*(\d+):/g
const clippedHint = /(?:showing lines|use offset|more lines|truncated)/i
const eofFooter = /\(End of file - total \d+ lines\)\s*$/i

export async function batch(tools, options, exec, budget = textBudget(exec.agent)) {
  const { paths, limit = 80, offset, focus, auto = false, sanitizeState } = options
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > 8 ||
      paths.some(p => !safeReadPath(p)) ||
      (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 1)) || !Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw Error('提供 1–8 个工作区内文件路径，行数限制为 1–200。')
  }
  const files = [], seenPaths = new Set()
  for (const raw of paths) {
    const display = canonical(raw), key = pathKey(display)
    if (!seenPaths.has(key)) { seenPaths.add(key); files.push(display) }
  }
  const safeBudget = Number.isFinite(budget) ? Math.max(0, Math.floor(budget)) : 0
  const state = memory(exec.agent), epoch = state.epoch
  let merged = 0, backoff = 0
  const started = performance.now()
  const maxParallel = hostConcurrencyLimit()
  const parallel = Math.min(maxParallel, capacity.get(exec.agent) ?? state.policyConcurrency ?? maxParallel)
  const perFile = Math.min(5000, Math.floor(safeBudget / files.length))
  if (!perFile) return JSON.stringify({ elapsedMs: 0, duplicatesSkipped: 0, retries: 0, merged: 0, parallel, charsRemoved: 0, tokensRemoved: 0, tokenMeasurement: 'unavailable', limit, skipped: 'context',
    results: files.map(path => ({ path, ok: false, clipped: true, text: '上下文不足，未读取。' })) })
  const results = new Array(files.length)
  let pending = []
  files.forEach((path, i) => {
    if (isBlockedPath(path)) results[i] = { path, ok: false, clipped: true, sensitive: true, text: '敏感凭据文件已跳过，未读取。' }
    else pending.push(i)
  })
  let retries = 0
  const durations = []
  for (let round = 0; pending.length && round < 2; round++) {
    exec.signal?.throwIfAborted()
    const calls = pending.map(i => ({
      id: `flow-${randomUUID()}`, name: 'read',
      arguments: JSON.stringify({ file_path: files[i], limit, offset })
    }))
    const response = await dispatch(tools, { ...exec, pipeline: options.pipeline || !!exec.toolStep, priority: options.priority }, calls, round ? Math.min(2, parallel) : parallel, epoch)
    merged += response.merged
    for (const duration of response.timings ?? []) if (Number.isFinite(duration) && duration >= 0) durations.push(duration)
    exec.signal?.throwIfAborted()
    const retry = []
    for (const [j, index] of pending.entries()) {
      const item = response.results[j]
      if (item?.callId !== calls[j].id) throw Error('读取结果与请求不匹配')
      const r = item.result
      const code = r.error?.info?.code
      if (!round && r.isError && retryableCodes.has(code)) {
        backoff = Math.max(backoff, code === 'ETIMEDOUT' ? 300 : code === 'EBUSY' ? 120 : 50)
        retry.push(index)
        continue
      }
      const body = (Array.isArray(r.content) ? r.content : []).filter(x => x?.type === 'text').map(x => x.text).join('\n') || ''
      const raw = r.isError ? body : body.replace(wrapper, '$1')
      const more = useOffset.exec(raw)
      if (focus && raw.includes(focus) && state.epoch === epoch && exec.agent) {
        const hit = raw.split('\n').findIndex(x => x.includes(focus))
        state.symbols ??= new Map()
        state.symbols.set(files[index], new Map([[focus, (offset ?? 1) + hit]]))
        if (state.symbols.size > 32) state.symbols.delete(state.symbols.keys().next().value)
      }
      const pageState = sanitizeState ?? pageSanitizeState(exec.agent, files[index], offset)
      const clean = r.isError ? raw : sanitizeContent(raw, pageState)
      if (!r.isError && pageState) {
        let lastNumber
        for (const match of raw.matchAll(numberedPrefix)) lastNumber = match[1]
        const nextLine = more ? Number(more[1]) : lastNumber ? Number(lastNumber) + 1 : (offset ?? 1) + raw.split('\n').length
        rememberPageSanitizeState(exec.agent, files[index], pageState, nextLine)
      }
      const redacted = !r.isError && clean !== raw
      results[index] = {
        ...(more ? { nextLine: Number(more[1]) } : {}),
        ...(redacted ? { redacted: true } : {}),
        path: files[index], ok: !r.isError && !!raw,
        text: clean || '没有文本结果，请用原生工具核对。',
        clipped: clippedHint.test(raw.slice(-180)) && !eofFooter.test(raw)
      }
    }
    pending = retry
    retries += retry.length
    if (retry.length) await delay(Math.min(600, backoff * (1 + (state.errors || 0))), undefined, { signal: exec.signal })
  }
  const elapsed = performance.now() - started
  if (exec.agent && state.epoch === epoch && auto) {
    state.cost = state.cost ? state.cost * .8 + elapsed * .2 : elapsed
    state.samples = (state.samples || 0) + 1
  }
  if (exec.agent && state.epoch === epoch && files.length > 1) {
    const failures = results.filter(r => !r.ok && !r.sensitive).length
    state.errors = retries ? Math.min(3, (state.errors || 0) + 1) : 0
    const sorted = durations.sort((a, b) => a - b)
    const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : elapsed
    const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * .95) - 1)] : elapsed
    // A single slow file should not make an otherwise healthy batch reduce
    // concurrency. Use the per-file median for the control signal and retain
    // p95 as a diagnostic for future policy tuning.
    const slow = state.latency && median > Math.max(500, state.latency * 2.5)
    const nextCapacity = retries || failures || slow ? Math.max(1, Math.floor(parallel / 2)) : Math.min(maxParallel, parallel + 1)
    capacity.set(exec.agent, nextCapacity)
    state.policyConcurrency = nextCapacity
    state.latency = state.latency ? state.latency * .75 + median * .25 : median
    state.latencyP95 = state.latencyP95 ? state.latencyP95 * .75 + p95 * .25 : p95
  }
  // Collapse complete duplicates before the context budget can clip their
  // bodies. A reference has no text and therefore receives no budget.
  const prepared = offset !== undefined ? results : compact(results)
  allocate(prepared, safeBudget, focus)
  for (const row of prepared) {
    if (!row.ok || !row.clipped || typeof row.text !== 'string') continue
    if (row.partialLine) {
      delete row.nextLine
      delete row.resumeLine
      continue
    }
    const last = lastDisplayedLine(row.text)
    const next = row.resumeLine ?? (last === undefined ? undefined : last + 1)
    if (next !== undefined) {
      row.nextLine = next
      row.resumeLine = next
    }
  }
  if (offset !== undefined && !exec.completePage && !exec.deferEncoding && state.epoch === epoch) collectCompletePageAnchors(exec.agent, prepared, epoch)
  const local = new Map()
  let predictionRereads = 0
  const packed = prepared.map(row => {
    if (!row.ok || !row.text || row.redacted || !exec.agent || state.epoch !== epoch) return row
    if (!exec.matchOnly && filePattern.test(row.path) && !isBlockedPath(row.path) && observe(exec.agent, row.path, row.text, !auto)) predictionRereads++
    if (offset !== undefined || exec.deferEncoding) return row
    if (row.clipped && (row.omittedPrefix || row.resumeLine || row.partialLine || !/^1: /u.test(row.text))) return row
    const delta = encode(exec.agent, row.path, row.text, { local, partial: row.clipped, force: !auto && options.limit !== undefined })
    if (!delta || JSON.stringify(delta).length >= row.text.length) return row
    return { path: row.path, ok: true, clipped: row.clipped, nextLine: row.nextLine, ...delta }
  })
  const before = JSON.stringify(results), after = JSON.stringify(packed)
  const charsRemoved = Math.max(0, before.length - after.length)
  const priced = charsRemoved > 0 ? tokenDelta(before, after) : { tokens: 0, source: 'unavailable' }
  return JSON.stringify({ predictionRereads, merged, parallel, hostLimit: maxParallel, charsRemoved, tokensRemoved: priced.tokens, tokenMeasurement: priced.source, elapsedMs: Math.round(performance.now() - started),
    duplicatesSkipped: paths.length - files.length, retries, limit, results: packed })
}