import { parseCoverage } from '../../coverage.js'
import { createHash } from 'node:crypto'
import { checkText, failedResult, markChecked, markConfiguredCheck, verification } from '../../test-verification.js'
import { archive, activate, digest, emptyState, safeFile, taskKey } from '../../checkpoint-store.js'
import { loadNote } from '../../progress-store.js'
import { contextMessage } from '../../context-message.js'
import { deriveTaskBrief, deriveTaskConstraints } from '../../task-brief.js'
import { asArray } from '../../guards.js'
import { canonical } from '../engine/paths.js'
import { captureFileHashes, sessionId } from './files.js'
import { continues, followUp, mode, targetIndex, userText } from './matching.js'
import { checklist } from './checklist.js'
import { summary } from './summary.js'

const editTools = new Set(['edit', 'write', 'apply_patch'])
const queryTools = new Set(['read', 'glob', 'grep', 'ls', 'search'])
const shellTools = new Set(['pwsh', 'bash'])
const messageIdPattern = /^[a-z0-9-]{1,80}$/i
const toolNamePattern = /^[\w.-]+$/
const errorCodePattern = /^[A-Z_0-9]{1,20}$/
const doneToolPattern = /^[\w.-]{1,64}$/
const patchHeader = /^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/gm

function resultSignature(operation, failed, content) {
  const hash = createHash('sha256')
  hash.update(operation)
  hash.update(failed ? '|1|' : '|0|')
  if (typeof content === 'string') {
    hash.update('s|')
    hash.update(content)
  } else if (Array.isArray(content)) {
    hash.update(`a|${content.length}|`)
    for (const part of content) {
      if (part && typeof part === 'object' && !Array.isArray(part) && part.type === 'text' && typeof part.text === 'string' && Object.keys(part).length === 2) {
        hash.update(`t${part.text.length}|`)
        hash.update(part.text)
      } else {
        hash.update('j|')
        hash.update(JSON.stringify(part) ?? 'undefined')
        hash.update('|')
      }
    }
  } else if (content === undefined) {
    hash.update('u|')
  } else {
    hash.update('j|')
    hash.update(JSON.stringify(content) ?? 'undefined')
  }
  return hash.digest('hex')
}

export function createRecording({ dir, withState, sessions }) {
  return {
    step(event, decision, resetFocus) {
      const messages = Array.isArray(decision.messages) ? decision.messages : []
      const hasUserMessage = messages.some(x => userText(x))
      if (!hasUserMessage) {
        // Tool-only steps have no task transition to record; avoid queuing behind
        // pending checkpoint I/O when the loaded state has no file hashes to refresh.
        const s = sessions?.get?.(sessionId(event.agent))
        if (s?.loaded && !(s.task.hashes?.length)) {
          s.stepReads = 0
          return Promise.resolve(decision)
        }
      }
      return withState(event.agent, async s => {
        s.stepReads = 0
        const msg = messages.findLast(x => userText(x))
        const input = userText(msg)
        const index = input ? targetIndex(input, s) : -1
        if (index >= 0) {
          const [target] = s.history.splice(index, 1)
          archive(s)
          activate(s, target)
          resetFocus?.()
        } else if (input && !followUp(input, s)) {
          archive(s)
          activate(s)
          resetFocus?.()
          s.task.turn = event.turn || 0
          if (messageIdPattern.test(msg.id || '')) s.task.messageId = msg.id
          s.goal = input.slice(0, 4096)
          s.task.brief = deriveTaskBrief(input)
          s.task.constraints = deriveTaskConstraints(input)
          // For a fresh question with no tool activity, DSH history is already sufficient.
          if (!s.lastSaved && !s.history.length && !s.m.calls && !s.m.batches) s.dirty = false
        }
        const hasChecklist = msg ? checklist(event.agent, s).length > 0 : false
        if (hasChecklist) s.context = true
        if (!msg || (!s.resume && !(continues.test(input) && (s.task.turn || s.m.calls)))) return decision
        s.resume = false
        s.context = hasChecklist
        if (mode(s) === 'light' && index < 0 && !continues.test(input) && !s.task.done.length && !s.m.calls) return decision
        let text = summary(event.agent, s)
        let hasNote = false
        try {
          const note = await loadNote(event.agent, dir, taskKey(s), { taskBrief: s.task.brief })
          if (note && typeof note.note === 'string') { text += '\n已保存备注 ' + JSON.stringify(note.note.slice(0, 1500)); hasNote = true }
        } catch { /* Manual notes are optional. */ }
        const summaryLine = index >= 0
          ? `已恢复历史任务进度${hasNote ? '与备注' : ''}`
          : '已注入任务进度摘要'
        return { ...decision, messages: [...decision.messages, contextMessage(text, summaryLine)] }
      }, hasUserMessage, true)
    },
    record(exec, result, canHint, removed, elapsed, reused = false, binding, hit = false, tokensRemoved = 0, tokenMeasurement = '') {
      const name = exec.name
      let failed = failedResult(result)
      if (name === 'flow_read' && !failed) {
        try {
          const report = JSON.parse(typeof result?.value === 'string' ? result.value : asArray(result?.content)[0]?.text)
          if (!Array.isArray(report?.results)) throw Error('invalid flow_read report')
          const readable = report.results.filter(item => !item?.sensitive)
          failed = readable.length > 0 && readable.every(item => !item?.ok)
        } catch { /* Preserve the host result for other formats. */ }
      }
      const edit = editTools.has(name)
      const check = verification(exec, result)
      return withState(exec.agent, async state => {
        const archived = binding?.key && binding.key !== taskKey(state)
        const slot = archived ? state.history.find(x => taskKey(x) === binding.key) : undefined
        if (archived && !slot) return
        const s = slot ? { ...emptyState(), task: slot.task, m: { ...state.m, pending: slot.pending } } : state
        const m = s.m, t = s.task
        try {
          return recordResult()
        } finally {
          if (slot) {
            slot.pending = m.pending
            Object.assign(state.m, m, { pending: state.m.pending })
            state.dirty = true
          }
        }
        async function recordResult() {
          s.dirty = true
          m.calls++
          if (Number.isFinite(elapsed)) { m.timedCalls++; m.toolMs += Math.round(elapsed) }
          if (failed) m.failures++
          m.charsRemoved += removed || 0
          if (Number.isSafeInteger(tokensRemoved) && tokensRemoved > 0) {
            m.tokensRemoved += tokensRemoved
            if (tokenMeasurement === 'host-token-meter') m.tokenMeasured++
          }
          if (reused) m.reused++
          if (hit) m.predictionRereads++
          const operation = digest(JSON.stringify([name, exec.arguments?.command ?? exec.arguments]))
          if (name !== 'flow_read_next') {
            if (s.seen.has(operation)) m.repeats++
            if (s.seen.get(operation)) m.retries++
            s.seen.set(operation, failed || check === 'failed')
          }
          if (s.seen.size > 256) s.seen.delete(s.seen.keys().next().value)
          if (name === 'read') {
            m.reads++
            if (s.stepReads !== undefined && ++s.stepReads === 2) { m.readGroups++; m.groupedReads += 2 }
            else if (s.stepReads > 2) m.groupedReads++
          }
          const query = queryTools.has(name)
          s.queries = query && !failed ? (s.queries || 0) + 1 : 0
          const key = resultSignature(operation, failed, result?.content)
          s.streak = s.key === key ? s.streak + 1 : 1
          s.key = key
          if (failed || check === 'failed') {
            const code = result?.error?.info?.code
            t.lastError = (toolNamePattern.test(name) ? name : 'tool') + (errorCodePattern.test(code || '') ? '.' + code : '')
            t.failedOp = operation
          } else if (operation === t.failedOp && (!check || check === 'passed')) {
            t.lastError = ''
            delete t.failedOp
          }
          if (!failed && !check && !query && name !== 'compress' && doneToolPattern.test(name)) {
            t.done = [...t.done.filter(x => x !== name), name].slice(-6)
          }
          if (check) {
            t.scope = ''
            t.check = check
            if (check === 'failed') {
              m.failedChecks++
              if (t.items) t.items = t.items.filter(r => r.status !== 'accepted')
              const stale = (t.checked ?? []).filter(f => !t.outstanding.includes(f))
              const before = t.outstanding.length
              t.outstanding = [...new Set([...t.outstanding, ...stale])].slice(-128)
              m.pending = Math.max(0, m.pending + t.outstanding.length - before)
              t.checked = []; t.evidence = []; t.hashes = []; t.coverage = []; t.lastTestCommand = ''
            }
            else if (check === 'unknown') { m.unknownChecks++; t.lastTestCommand = '' }
            else {
              m.checks++
              t.lastTestCommand = exec.arguments?.command?.trim?.() ?? ''
              const coverageTargets = [...new Set([...(t.outstanding ?? []), ...(t.files ?? []), ...(t.plan ?? []).flatMap(item => item.files ?? [])])]
              if (binding && binding.edits !== m.edits) t.scope = 'partial'
              else {
                // A new run of a configured check must supply fresh coverage.
                // Keep evidence belonging to other checks in the same plan.
                const rerun = new Set(t.plan.filter(item => item.coverageRequired && item.command === t.lastTestCommand).flatMap(item => item.files))
                if (rerun.size) {
                  t.coverage = t.coverage.filter(row => !rerun.has(row.file))
                  const stale = (t.checked ?? []).filter(f => rerun.has(f) && t.files.includes(f) && !t.outstanding.includes(f))
                  const before = t.outstanding.length
                  t.outstanding = [...new Set([...t.outstanding, ...stale])].slice(-128)
                  m.pending = Math.max(0, m.pending + t.outstanding.length - before)
                  t.checked = (t.checked ?? []).filter(f => !rerun.has(f))
                  t.evidence = (t.evidence ?? []).filter(row => !rerun.has(row.file))
                  t.hashes = t.hashes.filter(row => !rerun.has(row.file))
                }
                markChecked(t, m, exec, result)
                const coverage = parseCoverage(checkText(result), coverageTargets, { cwd: exec.agent?.session?.header?.cwd })
                if (coverage.length) t.coverage = [...(t.coverage ?? []).filter(row => !coverage.some(next => next.file === row.file)), ...coverage].slice(-128)
                markConfiguredCheck(t, m, exec, result, coverage.map(row => row.file))
              }
              await captureFileHashes(exec.agent, t)
            }
          }
          if (!failed && edit) {
            t.check = ''
            t.scope = ''
            t.lastTestCommand = ''
            const raw = exec.arguments?.file_path ?? exec.arguments?.path
            const patch = exec.arguments?.patch ?? exec.arguments?.input ?? exec.arguments?.patchText
            const files = new Set([typeof raw === 'string' ? canonical(raw) : raw].filter(safeFile))
            if (name === 'apply_patch' && typeof patch === 'string') {
              for (const match of patch.matchAll(patchHeader)) {
                const target = canonical(match[1].trim())
                if (safeFile(target)) files.add(target)
              }
            }
            delete t.audit
            if (t.items) t.items = t.items.filter(r => !r.files.some(f => files.has(f)))
            if (t.coverage) t.coverage = t.coverage.filter(row => !files.has(row.file))
            const outstanding = new Set(t.outstanding)
            const before = t.outstanding.length
            for (const path of files) {
              if (t.evidence) t.evidence = t.evidence.filter(e => e.file !== path)
              if (t.hashes) t.hashes = t.hashes.filter(row => row.file !== path)
              if (t.checked) t.checked = t.checked.filter(x => x !== path)
              if (!outstanding.has(path)) outstanding.add(path)
              t.files = [...new Set([...t.files, path])].slice(-8)
            }
            t.outstanding = [...outstanding].slice(-128)
            m.edits++
            m.pending = Math.max(0, m.pending + t.outstanding.length - before + (files.size === 0 ? 1 : 0))
            if (canHint && !t.reminded) {
              t.reminded = true
              m.reminders++
              return '完成本批修改后，针对原始需求验证实际效果，记录无法验证的部分。'
            }
          }
          if (!failed && name === 'compress') { m.compressions++; s.context = true }
          if ((failed || check === 'failed') && s.streak === 2) {
            const reason = result.error?.info?.code
            const guidance = reason === 'ENOENT' ? '核对工作目录和文件路径。' :
              ['EACCES', 'EPERM'].includes(reason) ? '检查当前授权范围，权限不足时说明阻塞。' :
              result.value?.timedOut || reason === 'ETIMEDOUT' ? '缩小范围并检查超时原因。' :
              check === 'failed' ? '先定位失败的测试和断言，修复后复测。' : '检查前置条件或换一种验证方法。'
            return '同一操作重复返回相同错误。停止原样重试，' + guidance
          }
          if (!failed && s.streak === 3 && (query || shellTools.has(name))) return '连续三次操作结果相同。复用已有证据，按需缩小查询范围。'
          if (query || failed || edit) {
            s.window = [...(s.window ?? []), key].slice(-6)
            if (s.window.length === 6 && new Set(s.window).size <= 3) {
              s.window = []; m.stalls++
              return '最近六次操作重复且结果没变化。停止循环，核对遗漏的验收项并改用不同证据。'
            }
          } else s.window = []
          if (s.queries === 8) return '已连续查询八次。对照验收条件，只补齐仍缺的证据。'
        }
      }, edit || !!check || failed || name === 'compress')
    }
  }
}
