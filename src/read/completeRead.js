import { canonical, encode, memory, pathKey } from '../../engine.js'
import { tokenDelta } from '../../token-meter.js'
import { containsSecretContent } from '../../sensitive.js'
import { batch } from './batch.js'
import { textBudget } from './request.js'
import { collectCompletePageAnchors, numberedPage, sameLines } from './pages.js'
import { pageSanitizeState } from './state.js'

const pageFooter = /(?:\r?\n)+\(Showing lines \d+-\d+ of \d+\. Use offset=\d+ to continue\.\)\s*$/i
const metaKeys = ['elapsedMs', 'duplicatesSkipped', 'retries', 'merged', 'charsRemoved', 'tokensRemoved']

async function matchRemainingPages(tools, exec, path, prefix, offset, pagesLeft, epoch, record) {
  const state = memory(exec.agent)
  const first = numberedPage(prefix, 1)
  if (state.epoch !== epoch || !first || first.total !== undefined || first.lines.length + 1 !== offset) return
  let candidates = []
  for (const anchor of state.anchors?.values() ?? []) {
    if (anchor.changed || anchor.partial || anchor.log || anchor.step >= state.step || anchor.text.length <= prefix.length) continue
    const base = numberedPage(anchor.text, 1)
    if (base && base.total === base.lines.length && sameLines(base.lines, first.lines, 1)) candidates.push({ anchor, lines: base.lines })
  }
  for (let page = 0; page < pagesLeft && candidates.length; page++) {
    const report = JSON.parse(await batch(tools, { paths: [path], offset, limit: 200 }, { ...exec, matchOnly: true }, 5000))
    record(report)
    const row = report.results[0]
    if (state.epoch !== epoch || !row?.ok || row.redacted || containsSecretContent(row.text)) return
    const part = numberedPage(row.text, offset)
    if (!part) return
    candidates = candidates.filter(c => sameLines(c.lines, part.lines, offset))
    const next = offset + part.lines.length
    if (!row.clipped) {
      for (const { anchor, lines } of candidates) {
        if (part.total !== lines.length || next !== lines.length + 1 || state.anchors.get(pathKey(anchor.path)) !== anchor) continue
        const delta = encode(exec.agent, path, anchor.text, { reuseOnly: true })
        if (delta) return { delta, text: anchor.text }
      }
      return
    }
    if ((row.resumeLine ?? row.nextLine) !== next) return
    offset = next
    candidates = candidates.filter(c => offset <= c.lines.length)
  }
}

export async function completeRead(tools, args, exec, budget = textBudget(exec.agent)) {
  const path = canonical(args.paths[0]), parts = [], visiblePages = []
  const request = { ...exec, completePage: true }, state = memory(exec.agent), epoch = state.epoch
  const keyState = pageSanitizeState(exec.agent, path, 1) ?? { inKey: false }
  let offset = 1, last, redacted = false, page = 0, used = 0
  const meta = { elapsedMs: 0, duplicatesSkipped: 0, retries: 0, merged: 0, charsRemoved: 0, tokensRemoved: 0, tokenMeasurement: 'unavailable' }
  const record = report => {
    for (const key of metaKeys) meta[key] += report[key] || 0
    if (report.tokenMeasurement === 'host-token-meter') meta.tokenMeasurement = 'host-token-meter'
  }
  for (; page < 32; page++) {
    const remaining = budget - used
    if (remaining < 600) break
    const raw = await batch(tools, { paths: [path], offset, limit: 200, sanitizeState: keyState }, request, remaining)
    const report = JSON.parse(raw), row = report.results[0]
    if (!row) return raw
    if (page === 0 && !row.ok) return raw
    record(report)
    if (!row.ok) { last = row; break }
    const body = row.text.replace(pageFooter, '')
    parts.push(body); visiblePages.push(row); used += body.length + Number(page > 0); last = row
    redacted ||= !!row.redacted
    if (!row.clipped) break
    const next = row.resumeLine ?? row.nextLine
    if (!next || next <= offset) break
    offset = next
  }
  if (!last) return JSON.stringify({ ...meta, tokensRemoved: 0, limit: 200, results: [{ path, ok: false, clipped: true, text: '上下文不足，未读取。' }] })
  const failed = !last.ok
  const text = failed ? String(last.text || '读取失败。') : parts.join('\n')
  const full = { ...last, path, text, clipped: !last.ok || !!last.clipped, ...(redacted ? { redacted: true } : {}) }
  let result = full
  if (!exec.deferEncoding && exec.agent && state.epoch === epoch && full.ok && !redacted) {
    const match = full.clipped && budget - used < 600
      ? await matchRemainingPages(tools, request, path, text, offset, 32 - page, epoch, record)
      : undefined
    const delta = match?.delta ?? (!full.clipped ? encode(exec.agent, path, text) : undefined)
    if (delta) {
      const encoded = { path, ok: true, clipped: false, ...delta }
      const before = JSON.stringify(match ? { path, ok: true, clipped: false, text: match.text } : full), after = JSON.stringify(encoded)
      if (after.length < before.length) {
        result = encoded
        meta.charsRemoved += before.length - after.length
        const priced = tokenDelta(before, after)
        meta.tokensRemoved += priced.tokens
        if (priced.source === 'host-token-meter') meta.tokenMeasurement = 'host-token-meter'
      }
    }
  }
  if (result === full && full.clipped && !redacted && !exec.deferEncoding && state.epoch === epoch)
    collectCompletePageAnchors(exec.agent, visiblePages, epoch)
  return JSON.stringify({ ...meta, limit: 200, results: [result] })
}