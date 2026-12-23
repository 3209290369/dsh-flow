import { schedule } from '../../adaptive.js'
import { inflight } from './state.js'

export async function dispatch(tools, exec, calls, parallel, epoch) {
  const { agent, signal, toolStep } = exec
  const launch = calls => tools.execute({ calls, agent, signal, toolStep, maxParallelToolCalls: Math.min(parallel, calls.length) })
  if (!agent || (!toolStep && !exec.pipeline)) return { ...await launch(calls), merged: 0 }
  const pipeline = async entries => {
    const settled = await Promise.all(entries.map(c => schedule(agent, parallel, exec.priority ?? 0, signal, async () => {
      const started = performance.now()
      let item
      try { item = (await launch([c])).results[0] }
      catch (error) {
        signal?.throwIfAborted()
        if (error?.name === 'AbortError') throw error
        item = { callId: c.id, result: { isError: true, content: [{ type: 'text', text: '读取异常，请单独核对该文件。' }] } }
      }
      if (item?.callId !== c.id) throw Error('读取结果与请求不匹配')
      const elapsedMs = Math.max(0, performance.now() - started)
      exec.onRead?.(c, item.result, elapsedMs)
      return { item, elapsedMs }
    })))
    return { results: settled.map(({ item }) => item), timings: settled.map(({ elapsedMs }) => elapsedMs) }
  }
  if (!toolStep) return { ...await pipeline(calls), merged: 0 }
  const pool = inflight.get(agent) ?? new Map()
  inflight.set(agent, pool)
  const fresh = [], jobs = []
  for (const c of calls) {
    const prior = pool.get(c.arguments)
    if (prior && prior.tools === tools && prior.signal === signal && prior.toolStep === toolStep && prior.epoch === epoch) jobs.push(prior.promise)
    else {
      const slot = { tools, signal, toolStep, epoch, ...Promise.withResolvers() }
      pool.set(c.arguments, slot); fresh.push({ c, slot }); jobs.push(slot.promise)
    }
  }
  for (const { c, slot } of fresh) pipeline([c]).then(({ results, timings }) => slot.resolve({ result: results[0].result, elapsedMs: timings[0] }), slot.reject)
    .finally(() => { if (pool.get(c.arguments) === slot) pool.delete(c.arguments) })
  const values = await Promise.all(jobs)
  return { merged: calls.length - fresh.length, results: values.map((value, i) => ({ callId: calls[i].id, result: value.result })),
    timings: values.map(value => value.elapsedMs) }
}