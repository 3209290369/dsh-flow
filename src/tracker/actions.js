import { rm } from 'node:fs/promises'
import { posix } from 'node:path'
import { parseCoverage } from '../../coverage.js'
import { validTestCommand } from '../../commands.js'
import { clearAnchorCache, flushAnchorCache, memory, observeCoverage } from '../../engine.js'
import { auditPlan, autoAcceptanceProblem, namedFiles } from '../../plan-audit.js'
import { markConfiguredCheck } from '../../test-verification.js'
import { restrictedIntent } from '../../multilingual.js'
import { digest, taskKey, safeFile, safeReport, emptyState } from '../../checkpoint-store.js'
import { clearNotes, clearSharedTask } from '../../progress-store.js'
import { asArray, asNonNegativeInt, isRecord, validCoverage } from '../../guards.js'
import { captureFileHashes, sessionId } from './files.js'
import { goal, mode } from './matching.js'
import { checklist } from './checklist.js'
import { summary } from './summary.js'
import { canonical } from '../engine/paths.js'

export function createActions({ dir, sessions, withState, flushOnly }) {
  return {
    resumePaths: agent => {
      const s = sessions.get(sessionId(agent))
      if (!s || restrictedIntent.test(goal(agent, s))) return []
      const next = checklist(agent, s).find(x => x.ready && !x.test)
      return next ? [...new Set([...next.files, ...namedFiles(next.label)])].slice(0, 3) : []
    },
    manual: (agent, fn) => withState(agent, async s => {
      if (!s.lastSaved && s.task.turn) s.dirty = true
      return fn(taskKey(s), { taskBrief: s.task.brief })
    }, true),
    flush: async agent => {
      const result = await withState(agent, flushOnly, true)
      await flushAnchorCache(agent).catch(() => {})
      return result
    },
    binding: agent => {
      const s = sessions.get(sessionId(agent))
      return s ? { key: s.task.turn ? taskKey(s) : undefined, edits: s.m.edits } : undefined
    },
    context: agent => {
      const s = sessions.get(sessionId(agent))
      return s?.context ? summary(agent, s) : ''
    },
    clear: (agent, scope = 'session') => withState(agent, async (s, path) => {
      if (!['task', 'session', 'workspace'].includes(scope)) throw Error('clear 的 scope 必须是 task、session 或 workspace。')
      const history = scope === 'task' ? s.history : []
      const taskId = taskKey(s)
      // Finish shared cleanup before discarding the local checkpoint so an
      // I/O error is reported and the original task can still be retried.
      if (scope === 'task') await clearSharedTask(agent, dir, taskId)
      await clearNotes(agent, dir, { scope, taskId, taskBrief: s.task.brief })
      await clearAnchorCache(agent, dir)
      await rm(path + '.bak', { force: true })
      await rm(path, { force: true })
      Object.assign(s, emptyState(), { history, loaded: true, dirty: history.length > 0 })
      s.sharedSignature = null
    }, true),
    item: (agent, id, status, files = []) => withState(agent, s => {
      const entry = checklist(agent, s).find(x => x.id === id)
      if (!entry || !['active', 'blocked', 'accepted'].includes(status)) throw Error('请核对当前清单和状态')
      if (entry.source !== 'plan' && status === 'accepted') throw Error('缺少结构化计划，推断清单不能直接验收，请先用 flow_progress plan 建立结构化验收项')
      if (entry.blockedBy.length && status !== 'blocked') throw Error('当前子任务仍有未验收的前置项')
      const plannedFiles = new Set((s.task.plan ?? []).flatMap(item => item.files ?? []))
      const wanted = Array.isArray(files) ? files.map(f => typeof f === 'string' ? canonical(f) : f) : files
      if (!Array.isArray(wanted) || wanted.length > 8 || !wanted.every(f => safeFile(f) && (s.task.files.includes(f) || s.task.checked?.includes(f) || plannedFiles.has(f)))) throw Error('仅可关联本任务的文件')
      const links = [...new Set([...entry.files, ...wanted])]
      if (links.length > 8) throw Error('每项最多关联八个文件')
      if (status === 'blocked' && entry.blockedBy.length === 0) throw Error('没有未验收的前置项，不能标记为依赖阻塞')
      const checkedLinks = links.length > 0 && links.every(f => s.task.checked?.includes(f) && !s.task.outstanding.includes(f))
      const verified = entry.test
        ? s.task.check === 'passed' && ['suite', 'partial', 'configured'].includes(s.task.scope) && checkedLinks &&
          (s.task.scope === 'suite' || links.every(f => (s.task.evidence ?? []).some(e => e.file === f)))
        : links.length > 0 && namedFiles(entry.label).every(f => links.includes(f)) &&
          links.every(f => (s.task.files ?? []).includes(f) || s.task.checked?.includes(f) || s.task.outstanding.includes(f))
      if (status === 'accepted' && (!verified || entry.coverage.status === 'below-threshold' || entry.coverage.status === 'not-measured')) throw Error(entry.coverage.status === 'below-threshold' || entry.coverage.status === 'not-measured' ? '缺少可匹配的通过记录或覆盖率证据，保留待验收状态' : '缺少可匹配的验收证据，保留待验收状态')
      if (status === 'accepted' && !entry.test) {
        const cleared = links.filter(f => s.task.outstanding.includes(f))
        if (cleared.length) {
          s.task.outstanding = s.task.outstanding.filter(f => !links.includes(f))
          s.m.pending = Math.max(0, s.m.pending - cleared.length)
        }
      }
      const key = digest([entry.id, entry.label].join('|'))
      s.task.items = [...(s.task.items ?? []).filter(r => r.key !== key), { key, status, files: links }].slice(-32)
      s.dirty = true
      return JSON.stringify(checklist(agent, s).find(x => x.id === id))
    }, true, true),
    plan: (agent, items) => withState(agent, s => {
      if (!Array.isArray(items) || items.length < 1 || items.length > 32) throw Error('任务计划需要 1–32 个子任务。')
      const plan = items.map((item, index) => {
        if (typeof item?.title !== 'string' || !item.title.trim() || item.title.length > 140 || typeof item.acceptance !== 'string' || !item.acceptance.trim() || item.acceptance.length > 300 || !Array.isArray(item.dependsOn ?? []) || !Array.isArray(item.files ?? [])) throw Error('每个子任务必须有明确的验收条件。')
        const dependsOn = [...new Set(item.dependsOn ?? [])]
        if (dependsOn.some(id => !Number.isSafeInteger(id) || id < 1 || id > index + 1) || dependsOn.includes(index + 1)) throw Error('依赖只能指向更早的子任务。')
        const files = [...new Set((item.files ?? []).map(f => typeof f === 'string' ? canonical(f) : f))]
        if (files.length > 8 || files.some(f => !safeFile(f))) throw Error('每个子任务最多关联八个安全文件路径。')
        for (const flag of ['test', 'coverageRequired', 'autoAccept']) {
          if (item[flag] !== undefined && typeof item[flag] !== 'boolean') throw Error(`${flag} 必须是布尔值。`)
        }
        const coverageRequired = item.coverageRequired === true
        if (coverageRequired && !item.test) throw Error('覆盖率要求必须关联测试子任务。')
        const command = typeof item.command === 'string' ? item.command.trim() : item.command
        if (command !== undefined && (!item.test || !validTestCommand(command))) throw Error('验证命令必须是受支持的测试运行器且不能包含 shell 控制符。')
        if (item.testReport !== undefined && (!item.test || !safeReport(item.testReport))) throw Error('测试结果报告必须是测试子任务关联的工作区内相对路径。')
        const problem = item.autoAccept && autoAcceptanceProblem({ ...item, command, files })
        if (problem) throw Error(problem)
        if (item.coverageReport !== undefined && !safeReport(item.coverageReport)) throw Error('覆盖率报告必须是工作区内的相对路径。')
        const minimumCoverage = item.minimumCoverage
        if (minimumCoverage !== undefined && (!coverageRequired || !validCoverage(minimumCoverage))) throw Error('覆盖率要求必须是 0–100 的数字并启用 coverageRequired。')
        const coverageReport = typeof item.coverageReport === 'string' ? posix.normalize(item.coverageReport.replaceAll('\\', '/')) : undefined
        const testReport = typeof item.testReport === 'string' ? posix.normalize(item.testReport.replaceAll('\\', '/')) : undefined
        return { key: digest([index + 1, item.title.trim()].join('|')), title: item.title.trim(), acceptance: item.acceptance.trim(), dependsOn, files, test: !!item.test, command, testReport, autoAccept: !!item.autoAccept, coverageReport, coverageRequired, minimumCoverage }
      })
      s.task.plan = plan; s.task.items = []; s.dirty = true; s.context = true
      return JSON.stringify(checklist(agent, s))
    }, true),
    measure: (agent, metrics) => withState(agent, s => {
      if (!s.lastSaved && !s.dirty) return false
      if (!isRecord(metrics)) return false
      let changed = false
      for (const k of ['prefetchTurns', 'prefetchFiles', 'prefetchRereads', 'prefetchSupplements', 'prefetchTouched', 'prefetchUnobserved', 'modelSteps', 'modelTokens',
        'providerInputTokens', 'providerOutputTokens', 'providerCacheReadTokens', 'providerCacheWriteTokens',
        'meteredContextTokens', 'meteredProviderTurns', 'preStepMs', 'preStepSamples', 'preStepAnchorMs', 'preStepStepMs',
        'preStepLearnMs', 'preStepPrefetchMs', 'preStepContinuationMs', 'prefetchDiscoveryMs', 'prefetchReadMs', 'prefetchExpandMs',
        'prefetchSkipNoIntent', 'prefetchSkipNoPaths', 'prefetchSkipBudget', 'prefetchSkipAborted', 'prefetchSkipStale',
        'prefetchSkipError', 'prefetchSkipEmpty']) if (Number.isSafeInteger(metrics[k]) && metrics[k] > 0) { s.m[k] += metrics[k]; changed = true }
      if (changed) s.dirty = true
      return changed
    }, true),
    coverage: (agent, text) => withState(agent, async s => {
      const t = s.task, plain = String(text ?? '').replace(/^\d+:\s?/gm, '')
      const targets = [...new Set([...(t.files ?? []), ...(t.outstanding ?? []), ...(t.checked ?? []), ...(t.plan ?? []).flatMap(item => item.files ?? [])])]
      const rows = parseCoverage(plain, targets, { cwd: agent?.session?.header?.cwd })
      if (!rows.length) return rows
      t.coverage = [...(t.coverage ?? []).filter(row => !rows.some(next => next.file === row.file)), ...rows].slice(-128)
      if (t.check === 'passed' && t.lastTestCommand) {
        markConfiguredCheck(t, s.m, { arguments: { command: t.lastTestCommand } }, { content: [] }, (t.coverage ?? []).map(row => row.file))
        await captureFileHashes(agent, t)
      }
      observeCoverage(agent, rows.map(row => row.file))
      s.dirty = true
      return rows
    }, true, true),
    planFindings: agent => withState(agent, s => auditPlan(goal(agent, s), s.task.plan)),
    audit: (agent, audit, binding) => withState(agent, s => {
      if (binding.key !== taskKey(s) || binding.edits !== s.m.edits) return
      if (!isRecord(audit)) return
      s.task.audit = audit; s.m.reviewRuns++; s.m.autoTests += asNonNegativeInt(audit.checks) ?? 0; s.dirty = true
    }, true),
    stats: (agent, options) => withState(agent, s => {
      const runtime = memory(agent)
      return { ...s.m, mode: mode(s), checklist: checklist(agent, s), archivedTasks: s.history.length, task: structuredClone(s.task), saveError: !!s.saveError,
        policy: { concurrency: runtime.policyConcurrency ?? null, latencyMs: Math.round(runtime.latency ?? 0), costMs: Math.round(runtime.cost ?? 0) },
        analyzers: runtime.analyzerStatus ? Object.fromEntries(runtime.analyzerStatus) : {},
        charsRemoved: s.m.charsRemoved + s.m.batchCharsRemoved,
        tokensRemoved: s.m.tokensRemoved + s.m.batchTokensRemoved,
        tokenMeasurement: s.m.tokenMeasured > 0 ? 'host-token-meter' : 'unavailable',
        providerUsage: {
          inputTokens: s.m.providerInputTokens,
          outputTokens: s.m.providerOutputTokens,
          cacheReadTokens: s.m.providerCacheReadTokens,
          cacheWriteTokens: s.m.providerCacheWriteTokens,
          totalTokens: s.m.modelTokens,
        },
        meteredContextTokens: s.m.meteredContextTokens,
        meteredProviderTurns: s.m.meteredProviderTurns,
        failureRate: s.m.calls ? s.m.failures / s.m.calls : 0, repeatRate: s.m.calls ? s.m.repeats / s.m.calls : 0,
        prefetchRereadRate: s.m.prefetchFiles ? s.m.prefetchRereads / s.m.prefetchFiles : 0,
        prefetchUnobservedRate: s.m.prefetchFiles ? s.m.prefetchUnobserved / s.m.prefetchFiles : 0,
        predictionRereadRate: s.m.predictions ? s.m.predictionRereads / s.m.predictions : 0 }
    }, true, options?.refresh !== false),
    batch: (agent, report, binding) => withState(agent, s => {
      if (report.skipped || (binding?.key && taskKey(s) !== binding.key)) return
      const m = s.m
      const results = asArray(report.results)
      m.batches++
      m.prefetched += report.prefetched || 0
      m.predictions += report.predictions || 0
      m.predictionRereads += report.predictionRereads || 0
      m.merged += report.merged || 0
      m.batchRetries += report.retries || 0
      m.batchMs += report.elapsedMs || 0
      m.batchReads += results.length + (report.retries || 0) - (report.merged || 0)
      m.batchCharsRemoved += report.charsRemoved || 0
      m.batchTokensRemoved += report.tokensRemoved || 0
      if (report.tokenMeasurement === 'host-token-meter' && (report.tokensRemoved || 0) > 0) m.tokenMeasured++
      m.skippedReads += report.duplicatesSkipped || 0
      m.batchFailures += results.filter(x => !x.ok && !x.sensitive).length
      if (results.some(x => x.ok)) s.task.done = [...s.task.done.filter(x => x !== 'batch_read'), 'batch_read'].slice(-6)
      s.dirty = true
    }, false),
  }
}
