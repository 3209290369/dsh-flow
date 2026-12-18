// Structured test-result parsers. Prefer machine-readable reports over free-form
// output when they are present; unrecognized output stays unknown instead of
// being guessed as passed.

const ansi = value => String(value ?? '').replace(/\x1b\[[\d;]*m/g, '')

const count = value => {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null
}

const verdict = ({tests, passed, failed, skipped, errors = 0}) => {
  const total = count(tests) ?? ((count(passed) ?? 0) + (count(failed) ?? 0) + (count(skipped) ?? 0))
  const fail = (count(failed) ?? 0) + (count(errors) ?? 0)
  const pass = count(passed) ?? Math.max(0, total - fail - (count(skipped) ?? 0))
  const skip = count(skipped) ?? 0
  if (fail > 0) return {status: 'failed', totals: {tests: total, passed: pass, failed: fail, skipped: skip}}
  if (total > 0 && pass > 0) return {status: skip >= total ? 'incomplete' : 'passed', totals: {tests: total, passed: pass, failed: 0, skipped: skip}}
  return {status: 'incomplete', totals: {tests: total, passed: pass, failed: 0, skipped: skip}}
}

function jsonObjects(text) {
  const found = []
  let index = 0
  while (found.length < 8 && index < text.length && index < 2_000_000) {
    const start = text.indexOf('{', index)
    if (start < 0) break
    let depth = 0, inString = false, escape = false, end = -1
    const limit = Math.min(text.length, start + 2_000_000)
    for (let i = start; i < limit; i++) {
      const ch = text[i]
      if (inString) {
        if (escape) escape = false
        else if (ch === '\\') escape = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') inString = true
      else if (ch === '{') depth++
      else if (ch === '}' && --depth === 0) { end = i; break }
    }
    if (end < 0) { index = start + 1; continue }
    const slice = text.slice(start, end + 1)
    try { found.push(JSON.parse(slice)) } catch {}
    index = end + 1
  }
  return found
}

function fromJson(text) {
  for (const data of jsonObjects(text)) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue
    // Jest / Vitest JSON reporter.
    if (count(data.numTotalTests) !== null && (count(data.numPassedTests) !== null || count(data.numFailedTests) !== null)) {
      const failed = (count(data.numFailedTests) ?? 0) + (count(data.numRuntimeErrorTestSuites) ?? 0)
      const skipped = (count(data.numPendingTests) ?? 0) + (count(data.numTodoTests) ?? 0)
      const result = verdict({tests: data.numTotalTests, passed: data.numPassedTests, failed, skipped})
      const failedFlag = data.success === false && result.totals.tests > 0
      return {framework: 'jest-json', ...result, ...(failedFlag && result.status !== 'failed' ? {status: 'failed', totals: {...result.totals, failed: 1}} : {})}
    }
    // Mocha JSON reporter.
    const stats = data.stats && typeof data.stats === 'object' ? data.stats : null
    if (stats && (count(stats.tests) !== null || count(stats.passes) !== null) && (count(stats.failures) !== null || count(stats.passes) !== null)) {
      return {framework: 'mocha-json', ...verdict({tests: stats.tests, passed: stats.passes, failed: stats.failures, skipped: stats.pending ?? stats.tests - (count(stats.passes) ?? 0) - (count(stats.failures) ?? 0)})}
    }
    // Playwright JSON reporter.
    if (stats && (count(stats.expected) !== null || count(stats.unexpected) !== null) && count(stats.unexpected) !== null) {
      return {framework: 'playwright-json', ...verdict({tests: count(stats.expected) + count(stats.unexpected) + (count(stats.skipped) ?? 0) + (count(stats.flaky) ?? 0), passed: stats.expected, failed: stats.unexpected, skipped: stats.skipped})}
    }
    // Simple structured summary emitted by a custom reporter.
    if (count(data.tests ?? data.total) !== null && count(data.passed) !== null && count(data.failed) !== null) {
      return {framework: 'structured-json', ...verdict({tests: data.tests ?? data.total, passed: data.passed, failed: data.failed, skipped: data.skipped ?? data.pending})}
    }
  }
  return null
}

function fromJunit(text) {
  if (!/<testsuites?\b/i.test(text) || !/<testsuite\b/i.test(text)) return null
  const suiteTags = [...text.matchAll(/<testsuite\b[^>]*>/gi)].map(match => match[0])
  if (!suiteTags.length) return null
  const attr = (tag, name) => {
    const match = new RegExp(`\\b${name}=["']([^"']*)["']`, 'i').exec(tag)
    return match ? match[1] : null
  }
  let tests = 0, failed = 0, skipped = 0, errors = 0
  let hadAttrs = false
  for (const tag of suiteTags) {
    const t = count(attr(tag, 'tests'))
    const f = count(attr(tag, 'failures'))
    const e = count(attr(tag, 'errors'))
    const s = count(attr(tag, 'skipped'))
    if (t !== null || f !== null || e !== null || s !== null) hadAttrs = true
    tests += t ?? 0
    failed += f ?? 0
    errors += e ?? 0
    skipped += s ?? 0
  }
  if (!hadAttrs) {
    const cases = [...text.matchAll(/<testcase\b[^>]*>[\s\S]*?<\/testcase\s*>|<testcase\b[^>]*\/>/gi)]
    tests = cases.length
    for (const item of cases) {
      if (/<(?:failure|error)\b/i.test(item[0])) failed++
      else if (/<skipped\b/i.test(item[0])) skipped++
    }
  } else {
    const caseCount = [...text.matchAll(/<testcase\b/gi)].length
    if (tests === 0 && caseCount > 0) tests = caseCount
  }
  if (tests === 0) return {framework: 'junit-xml', status: 'incomplete', totals: {tests: 0, passed: 0, failed, skipped}}
  return {framework: 'junit-xml', ...verdict({tests, passed: Math.max(0, tests - failed - errors - skipped), failed, errors, skipped})}
}

function fromTap(text) {
  const lines = text.split(/\r?\n/)
  if (!lines.some(line => /^(?:ok|not ok)\b/.test(line.trim()))) return null
  let tests = 0, failed = 0, skipped = 0, plan = null
  for (const line of lines) {
    const raw = line.trim()
    const p = /^1\.\.(\d+)$/.exec(raw)
    if (p) { plan = Number(p[1]); continue }
    const m = /^(ok|not ok)\b\s*(\d+)?(.*)$/i.exec(raw)
    if (!m) continue
    tests++
    const rest = m[3] ?? ''
    if (/^#\s*(?:SKIP|TODO)\b/i.test(rest.trim()) || /\b#\s*(?:SKIP|TODO)\b/i.test(rest)) skipped++
    else if (m[1].toLowerCase() === 'not ok') failed++
  }
  if (tests === 0 && plan === null) return null
  const total = plan !== null ? Math.max(plan, tests) : tests
  return {framework: 'tap', ...verdict({tests: total, passed: total - failed - skipped, failed, skipped})}
}

function fromGoJson(text) {
  let tests = 0, passed = 0, failed = 0, skipped = 0, seen = false, packageFailed = false
  const ids = new Set()
  for (const line of text.split(/\r?\n/)) {
    const raw = line.trim()
    if (!raw.startsWith('{')) continue
    let event
    try { event = JSON.parse(raw) } catch { continue }
    if (!event || typeof event !== 'object' || !event.Action) continue
    seen = true
    if (!event.Test) {
      if (event.Action === 'fail') packageFailed = true
      continue
    }
    const key = `${event.Package ?? ''}\u0000${event.Test}`
    if (ids.has(key) && !['pass', 'fail', 'skip'].includes(event.Action)) continue
    if (event.Action === 'pass') { ids.add(key); tests++; passed++ }
    else if (event.Action === 'fail') { if (!ids.has(key)) tests++; ids.add(key); failed++ }
    else if (event.Action === 'skip') { if (!ids.has(key)) tests++; ids.add(key); skipped++ }
  }
  if (!seen) return null
  if (tests === 0) {
    if (packageFailed) return {framework: 'go-test-json', status: 'failed', totals: {tests, passed, failed: Math.max(1, failed), skipped}}
    return null
  }
  const result = verdict({tests, passed, failed, skipped})
  if (packageFailed && result.status !== 'failed') {
    return {...result, status: 'failed', totals: {...result.totals, failed: Math.max(1, result.totals.failed)}}
  }
  return {framework: 'go-test-json', ...result}
}

export function parseTestEvidence(text) {
  const source = ansi(text)
  if (!source.trim()) return null
  // XML is cheap to detect and avoids scanning long prose as JSON.
  if (/<testsuite\b/i.test(source)) {
    const xml = fromJunit(source)
    if (xml) return xml
  }
  const go = fromGoJson(source)
  if (go) return go
  const json = fromJson(source)
  if (json) return json
  const tap = fromTap(source)
  if (tap) return tap
  return null
}