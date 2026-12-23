import { isBlockedPath } from '../../sensitive.js'
import { scanDependencies } from '../../dependencies.js'
import { memory, pathKey } from '../../engine.js'
import { configureTokenMeter, tokenMeterOf } from '../../token-meter.js'
import { hostStreamingAvailable, publishHostStreamItem } from '../../host-stream.js'
import { filePattern, maxDependencyDepth, maxDependencyFiles } from '../../workflow-config.js'
import { batch, completeRead, textBudget } from '../../read-batch.js'
import { resolveImport } from '../../import-resolver.js'
import { startProgressive, nextProgressive, streamRead } from '../../progressive-read.js'
import { resetReads } from './state.js'
import { progress } from './progress.js'

const sensitive = { test: isBlockedPath }
const output = {
  schema: { type: 'string' },
  render: (_, text) => [{ type: 'text', text }]
}

export function registerWorkflow(ctx, journal) {
  configureTokenMeter(tokenMeterOf(ctx))
  const readWithDependencies = async (options, exec, complete = false) => {
    const raw = complete
      ? await completeRead(ctx.tools, options, exec)
      : await batch(ctx.tools, options, exec)
    const report = JSON.parse(raw)
    if (options.offset !== undefined) return raw
    const seen = new Map(report.results.filter(row => row.ok).map(row => [pathKey(row.path), row.path]))
    const anchorText = (path, step) => {
      const anchor = memory(exec.agent)?.anchors?.get(pathKey(path))
      if (!anchor || typeof anchor.text !== 'string') return
      if (step !== undefined && anchor.step !== step) return
      return anchor.text
    }
    const resolveText = (row, seenPaths = new Set()) => {
      if (!row?.ok || row.redacted) return
      if (typeof row.text === 'string') return row.text
      if (row.reuse) return anchorText(row.reuse, row.step)
      if (row.base && Array.isArray(row.parts)) {
        const base = anchorText(row.base, row.step)
        if (typeof base !== 'string') return
        const lines = base.split('\n'), out = []
        for (const part of row.parts) {
          if (typeof part === 'string') { out.push(part); continue }
          const range = part?.lines
          if (!Array.isArray(range) || range.length !== 2) return
          const [start, end] = range
          if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > lines.length) return
          out.push(...lines.slice(start - 1, end))
        }
        return out.join('\n')
      }
      if (row.sameTextAs) {
        const key = pathKey(row.path)
        if (seenPaths.has(key) || seenPaths.size > 8) return
        seenPaths.add(key)
        const target = report.results.find(item => item?.ok && !item.redacted && item.path && pathKey(item.path) === pathKey(row.sameTextAs))
        if (target && target !== row) return resolveText(target, seenPaths)
        return anchorText(row.sameTextAs)
      }
    }
    const rowText = row => { try { return resolveText(row) } catch {} }
    let front = report.results.filter(row => row.ok && !row.redacted && typeof rowText(row) === 'string')
    let lookups = 0
    let resultsChars = JSON.stringify(report.results).length
    for (let depth = 1; depth <= maxDependencyDepth && front.length && seen.size < maxDependencyFiles; depth++) {
      const next = []
      for (const row of front) {
        const text = rowText(row)
        if (typeof text !== 'string') continue
        for (const candidate of scanDependencies(row.path, text)) {
          if (seen.size >= maxDependencyFiles || seen.has(pathKey(candidate)) || sensitive.test(candidate)) continue
          if (!filePattern.test(candidate) && ++lookups > 3) continue
          const resolved = await resolveImport(ctx.tools, exec, candidate, [])
          for (const path of resolved) {
            const key = pathKey(path)
            if (seen.size >= maxDependencyFiles || !path || seen.has(key) || !filePattern.test(path) || sensitive.test(path)) continue
            seen.set(key, path)
            next.push(path)
          }
        }
      }
      if (!next.length) break
      const discovered = []
      for (let index = 0; index < next.length; index += 8) {
        const remaining = textBudget(exec.agent) - resultsChars
        if (remaining < 600) break
        const extra = JSON.parse(await batch(ctx.tools, { paths: next.slice(index, index + 8), limit: 60, auto: true, pipeline: true, priority: depth }, exec, Math.min(remaining, depth ? 3500 : 5000)))
        report.results.push(...extra.results)
        if (extra.results.length) resultsChars += JSON.stringify(extra.results).length - 1
        discovered.push(...extra.results)
        for (const key of ['elapsedMs', 'retries', 'charsRemoved', 'tokensRemoved', 'merged']) report[key] = (report[key] || 0) + (extra[key] || 0)
        if (extra.tokenMeasurement === 'host-token-meter') report.tokenMeasurement = 'host-token-meter'
      }
      front = discovered.filter(row => row.ok && !row.redacted && typeof rowText(row) === 'string')
    }
    return JSON.stringify(report)
  }
  ctx.tools.register({
    name: 'flow_read', description: '批量读文本，每项最多5000字符，整批正文最多16000字符。检查 ok 和 clipped。sameTextAs/reuse 引用相同正文。parts 按基准行重建。指定 offset 从该行重新读取。单个文件未指定 limit/offset 时默认在上下文预算内自动续读；complete=false 可只看首段。',
    parameters: { type: 'object', additionalProperties: false, required: ['paths'], properties: {
      paths: { type: 'array', items: { type: 'string' }, description: '1–8 个文件路径' },
      offset: { type: 'integer', description: '从第几行开始，首行为 1' },
      limit: { type: 'integer', description: '每文件行数，默认 80，最多 200' },
      complete: { type: 'boolean', description: '单文件默认自动续读；设为 false 只返回首段' },
      progressive: { type: 'boolean', description: '多文件渐进读取；宿主补丁存在时单次调用流式收齐全部结果，否则返回首个完成项与游标' }
    } },
    output, execute: async (args, exec) => {
      const binding = journal?.binding?.(exec.agent)
      const { complete, ...options } = args
      if (options.progressive && hostStreamingAvailable()) {
        const started = performance.now()
        const items = []; let total = 0, index = 0
        for await (const event of streamRead(ctx.tools, options, exec, journal, binding)) {
          if (event.type === 'start') { total = event.total; continue }
          if (event.type === 'item') {
            index++; items.push(event.result)
            publishHostStreamItem(exec.agent, exec.callId, { item: event.result, index, total, remaining: event.remaining })
          }
        }
        return JSON.stringify({ streamed: true, status: 'done', total, remaining: 0, results: items, elapsedMs: Math.round(performance.now() - started) })
      }
      const text = options.progressive
        ? await startProgressive(ctx.tools, options, exec, journal, binding)
        : complete !== false && options.paths?.length === 1 && options.offset === undefined && options.limit === undefined
        ? await readWithDependencies(options, exec, true) : await readWithDependencies(options, exec)
      if (!options.progressive) await journal?.batch(exec.agent, JSON.parse(text), binding).catch(() => {})
      return text
    }
  })
  ctx.tools.register({
    name: 'flow_read_next', description: '获取 progressive flow_read 的下一份已完成文件；没有就绪文件时等待一小段时间。返回 done 或过期状态时停止调用。',
    parameters: { type: 'object', additionalProperties: false, required: ['cursor'], properties: {
      cursor: { type: 'string', description: 'flow_read 返回的游标' },
      cancel: { type: 'boolean', description: '取消该游标及尚未完成的读取' }
    } },
    output, execute: async (args, exec) => nextProgressive(exec.agent, args.cursor, { signal: exec.signal, cancel: args.cancel,
      dir: journal?.dir, tools: ctx.tools, journal, binding: journal?.binding?.(exec.agent) })
  })
  ctx.tools.register({
    name: 'flow_progress', description: '在本机保存、恢复或清除任务进度（同一工作区的不同会话共享任务进度和备注）。clear 默认只清当前会话；需要清当前任务或整个工作区时显式设置 scope。复杂多项任务先用 plan 保存子任务、显式依赖和目标文件，再用 update 记录验收状态。',
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: ['save', 'load', 'clear', 'update', 'plan'] },
      scope: { type: 'string', enum: ['task', 'session', 'workspace'], description: 'clear 的作用范围，默认 session：task 清当前任务，session 清当前会话，workspace 清整个工作区' },
      item: { type: 'integer', description: 'update 使用当前清单项编号' },
      status: { type: 'string', enum: ['active', 'blocked', 'accepted'] },
      files: { type: 'array', items: { type: 'string' }, description: '关联已修改文件，核对需求且有通过证据才可 accepted' },
      items: { type: 'array', description: 'plan 使用，1–32 个子任务；每项必须有可核对的 acceptance；dependsOn 只能引用前序编号，files 为该项目标文件', items: { type: 'object', additionalProperties: false, required: ['title', 'acceptance'], properties: {
        title: { type: 'string', maxLength: 140 }, acceptance: { type: 'string', maxLength: 300 }, dependsOn: { type: 'array', items: { type: 'integer' }, maxItems: 32 }, files: { type: 'array', items: { type: 'string' }, maxItems: 8 }, test: { type: 'boolean' }, command: { type: 'string', maxLength: 300, description: '可选，受支持的测试命令；依赖满足时可自动执行' }, testReport: { type: 'string', maxLength: 180, description: '可选，工作区相对路径；测试输出被自定义框架包装或无法打印机器可读结果时，读取 JUnit XML、Jest/Vitest/Mocha JSON、TAP 或 Go test JSON 报告作为结构化判定依据' }, autoAccept: { type: 'boolean', description: '仅当验收完全由 command、coverageRequired 和 minimumCoverage 决定时设为 true；语义验收禁止设置' }, coverageReport: { type: 'string', maxLength: 180, description: '可选，工作区相对路径；测试输出无逐文件覆盖率时读取该 LCOV、Istanbul 文本或 Cobertura 报告' }, coverageRequired: { type: 'boolean' }, minimumCoverage: { type: 'number', minimum: 0, maximum: 100 }
      } }, maxItems: 32 },
      note: { type: 'string', description: '仅 save 使用，目标、已验证结果和下一步，最多 1500 字符' }
    } },
    output, execute: async (args, exec) => {
      if (!exec.agent?.session?.header?.id) throw Error('当前会话缺少标识，无法访问进度。')
      if (args.action === 'update') return journal.item(exec.agent, args.item, args.status, args.files)
      if (args.action === 'plan') return journal.plan(exec.agent, args.items)
      if (args.action === 'clear') {
        if (journal) await journal.clear(exec.agent, args.scope)
        else await progress(args, exec)
        resetReads(exec.agent, journal?.dir)
        return args.scope === 'workspace' ? '当前工作区的任务进度和备注已清除。' :
          args.scope === 'task' ? '当前任务的进度和备注已清除。' : '当前会话进度已清除，工作区共享任务仍保留。'
      }
      const note = journal ? await journal.manual(exec.agent, (taskId, meta) => progress({ ...args, taskId }, exec, journal.dir, meta)) : await progress(args, exec)
      if (args.action === 'load' && journal) return JSON.stringify({ note, automatic: await journal.stats(exec.agent, { refresh: false }) })
      return note
    }
  })
}
