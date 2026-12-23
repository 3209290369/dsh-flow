import { canonical, memory, pathKey } from '../../engine.js'
import { batch } from './batch.js'
import { completeRead } from './completeRead.js'
import { prepareDelivered } from './cursor-jobs.js'
import { safeReadPath, textBudget } from './request.js'
import { MAX_PROGRESSIVE_WORKERS } from './cursor-state.js'

export async function* streamRead(tools, args, exec, journal, binding) {
  const { agent } = exec
  const files = [], seenPaths = new Set()
  for (const raw of args?.paths ?? []) {
    const display = canonical(raw), key = pathKey(display)
    if (!seenPaths.has(key)) { seenPaths.add(key); files.push(display) }
  }
  if (files.length < 1 || files.length > 8 || files.some(path => !safeReadPath(path))) throw Error('渐进读取需要 1–8 个工作区内的有效路径。')
  const parentSignal = exec.signal
  const controller = new AbortController()
  const abortFromParent = () => controller.abort(parentSignal?.reason)
  if (parentSignal?.aborted) abortFromParent()
  else parentSignal?.addEventListener('abort', abortFromParent, { once: true })
  const signal = controller.signal
  const epoch = memory(agent).epoch
  const budget = textBudget(agent)
  const perFile = budget <= 0 ? 0 : Math.min(5000, Math.max(600, Math.floor(budget / files.length)))
  const ready = [], waiters = [], dedupAnchors = new Map()
  let pending = files.length, completed = 0, exhausted = false
  const wake = () => { for (const resolve of waiters.splice(0)) resolve() }
  const enqueue = row => { ready.push(row); completed++; wake() }
  let next = 0
  const worker = async () => {
    while (next < files.length && !signal.aborted) {
      const path = files[next++]
      try {
        if (memory(agent).epoch !== epoch || (binding?.key && journal?.binding?.(agent)?.key !== binding.key)) {
          controller.abort(new Error('stale'))
          break
        }
        const background = { agent, signal, pipeline: true, deferEncoding: true }
        const raw = args.limit === undefined && args.offset === undefined
          ? await completeRead(tools, { paths: [path], focus: args.focus }, background, perFile)
          : await batch(tools, { paths: [path], limit: args.limit ?? 80, offset: args.offset, focus: args.focus }, background, perFile)
        const report = JSON.parse(raw), row = report.results[0]
        if (signal.aborted) break
        if (memory(agent).epoch !== epoch || (binding?.key && journal?.binding?.(agent)?.key !== binding.key)) {
          controller.abort(new Error('stale'))
          break
        }
        if (row) { await journal?.batch?.(agent, report, binding).catch(() => {}); if (!signal.aborted) enqueue(row) }
        else enqueue({ path, ok: false, clipped: true, text: '读取失败：没有返回结果。' })
      } catch (error) {
        if (!signal.aborted) enqueue({ path, ok: false, clipped: true, text: `读取失败：${error?.message ?? '未知错误'}` })
      } finally { pending--; wake() }
    }
  }
  for (let i = 0; i < Math.min(MAX_PROGRESSIVE_WORKERS, files.length); i++) worker()
  try {
    yield { type: 'start', total: files.length }
    let delivered = 0
    while (delivered < files.length) {
      if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : Object.assign(new Error('Aborted'), { name: 'AbortError' })
      if (ready.length) {
        const result = prepareDelivered(agent, ready.shift(), dedupAnchors, args)
        delivered++
        yield { type: 'item', result, total: files.length, completed, remaining: files.length - delivered }
        continue
      }
      if (pending === 0) break
      await new Promise(resolve => {
        let settled = false
        const finish = () => { if (settled) return; settled = true; signal.removeEventListener('abort', finish); resolve() }
        waiters.push(finish)
        signal.addEventListener('abort', finish, { once: true })
      })
    }
    exhausted = true
  } finally {
    parentSignal?.removeEventListener('abort', abortFromParent)
    if (!exhausted && !controller.signal.aborted) controller.abort(new Error('stream-cancelled'))
  }
}

export async function* flowReadStream(tools, args, exec, journal, binding) {
  for await (const event of streamRead(tools, args, exec, journal, binding)) {
    if (event.type === 'start') { yield { type: 'start', cursor: 'host-stream', total: event.total }; continue }
    yield { type: 'item', cursor: 'host-stream', result: event.result, remaining: event.remaining }
  }
}