import { isBlockedPath, sanitizeContent } from '../../sensitive.js'
import { wrapper } from '../../read-batch.js'
import { pageSanitizeState, rememberPageSanitizeState } from '../read/state.js'

const VALUE_DEPTH_LIMIT = 16
const VALUE_NESTED_REDACTED = '[嵌套内容已脱敏]'

function nextPageLine(text, offset) {
  const more = /Use offset=(\d+) to continue\.\)\s*$/i.exec(text)
  if (more) return Number(more[1])
  const numbers = [...text.matchAll(/(?:^|\n)\s*(\d+):/g)]
  const last = numbers.at(-1)?.[1]
  return last ? Number(last) + 1 : (Number.isSafeInteger(offset) && offset > 0 ? offset : 1) + text.split('\n').length
}

function copySanitizeState(state) {
  if (!state || typeof state !== 'object') return undefined
  return { ...state, tracked: false }
}

function sanitizeValue(value, state, memo = new WeakMap(), depth = 0) {
  if (typeof value === 'string') return sanitizeContent(value, state)
  if (!value || typeof value !== 'object') return value
  if (depth >= VALUE_DEPTH_LIMIT) return VALUE_NESTED_REDACTED
  if (memo.has(value)) return memo.get(value)
  if (Array.isArray(value)) {
    const next = []
    memo.set(value, next)
    let changed = false
    for (const item of value) {
      const clean = sanitizeValue(item, state, memo, depth + 1)
      if (clean !== item) changed = true
      next.push(clean)
    }
    if (!changed) { memo.set(value, value); return value }
    return next
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return VALUE_NESTED_REDACTED
  const next = {}
  memo.set(value, next)
  let changed = false
  for (const [key, item] of Object.entries(value)) {
    const clean = sanitizeValue(item, state, memo, depth + 1)
    if (clean !== item) changed = true
    next[key] = clean
  }
  if (!changed) { memo.set(value, value); return value }
  return next
}

export function nativeReadDetailed(exec, result, decision) {
  if (exec.name !== 'read' || exec.callId?.startsWith('flow-') || exec.parent !== undefined ||
      decision.kind !== 'accept' || result.isError || !exec.arguments?.file_path) {
    return { decision, contentChanged: false }
  }
  const filePath = exec.arguments.file_path
  const pathText = JSON.stringify(filePath)
  if (isBlockedPath(filePath)) {
    const blocked = { ...decision, content: [{ type: 'text', text: `${pathText}\n[敏感凭据文件已跳过，未读取。]` }] }
    delete blocked.value
    return { decision: blocked, contentChanged: true }
  }
  const fromDecision = decision.content !== undefined
  const content = fromDecision ? decision.content : result.content
  const state = pageSanitizeState(exec.agent, filePath, exec.arguments.offset) ?? {}
  const valueState = copySanitizeState(state)
  let sanitized = content
  let changed = false
  if (Array.isArray(content)) {
    sanitized = content.map(item => {
      if (item?.type !== 'text' || typeof item.text !== 'string') return item
      const text = sanitizeContent(item.text, state)
      if (text === item.text) return item
      changed = true
      return { ...item, text }
    })
    const rawText = content
      .filter(item => item?.type === 'text' && typeof item.text === 'string')
      .map(item => item.text)
      .join('\n')
    if (rawText && state) rememberPageSanitizeState(exec.agent, filePath, state, nextPageLine(rawText, exec.arguments.offset))
  }
  let value = decision.value
  let valueChanged = false
  if (Object.hasOwn(decision, 'value') && decision.value !== undefined) {
    value = sanitizeValue(decision.value, valueState)
    valueChanged = value !== decision.value
  }
  const withValue = next => valueChanged ? { ...next, value } : next
  if (!Array.isArray(content)) {
    return { decision: valueChanged ? withValue(decision) : decision, contentChanged: false }
  }
  if (fromDecision) {
    if (!changed && !valueChanged) return { decision, contentChanged: false }
    return { decision: withValue({ ...decision, ...(changed ? { content: sanitized } : {}) }), contentChanged: changed }
  }
  if (changed || valueChanged) {
    const single = sanitized.length === 1 && sanitized[0]?.type === 'text' && typeof sanitized[0].text === 'string'
    if (single) {
      const text = sanitized[0].text
      const body = wrapper.exec(text)?.[1]
      if (body && /\(End of file - total \d+ lines\)\s*$/.test(body)) {
        return { decision: withValue({ ...decision, content: [{ ...sanitized[0], text: `${pathText}\n${body}` }] }), contentChanged: changed }
      }
    }
    return { decision: withValue({ ...decision, ...(changed ? { content: sanitized } : {}) }), contentChanged: changed }
  }
  const single = sanitized.length === 1 && sanitized[0]?.type === 'text' && typeof sanitized[0].text === 'string'
  if (!single) return { decision, contentChanged: false }
  const text = sanitized[0].text
  const body = wrapper.exec(text)?.[1]
  if (body && /\(End of file - total \d+ lines\)\s*$/.test(body)) {
    return { decision: { ...decision, content: [{ ...sanitized[0], text: `${pathText}\n${body}` }] }, contentChanged: false }
  }
  return { decision, contentChanged: false }
}

export function nativeRead(exec, result, decision) {
  return nativeReadDetailed(exec, result, decision).decision
}
