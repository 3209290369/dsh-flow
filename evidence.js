// Structured test-result parsers. Prefer machine-readable reports over free-form
// output when they are present; unrecognized output stays unknown instead of
// being guessed as passed.

const ansiEscape = /\x1b\[[\d;]*m/g
const ansi = value => String(value ?? '').replace(ansiEscape, '')
const whitespaceChar = /\s/
const junitCasesPattern = /<testcase\b[^>]*\/>|<testcase\b[^>]*>[\s\S]*?<\/testcase\s*>/gi
const junitSuitesTag = /<testsuite\b[^>]*>/gi
const junitSuitesCheck = /<testsuites?\b/i
const junitSuiteCheck = /<testsuite\b/i
const junitCaseFailure = /<(?:failure|error)\b/i
const junitCaseSkipped = /<skipped\b/i
const junitAttrs = {
  tests: /\btests=["']([^"']*)["']/i,
  failures: /\bfailures=["']([^"']*)["']/i,
  errors: /\berrors=["']([^"']*)["']/i,
  skipped: /\bskipped=["']([^"']*)["']/i,
}
const lineBreak = /\r?\n/
const tapBailOut = /^\s*Bail out!/i
const tapPlanLine = /^\s*(?:(?:ok|not ok)\b|1\.\.\d+(?:\s*#.*)?\s*$)/
const tapPlan = /^1\.\.(\d+)(?:\s*#.*)?$/
const tapResult = /^(ok|not ok)\b\s*(\d+)?(.*)$/i
const tapSkip = /(?:^|\s)#\s*(?:SKIP|TODO)\b/i
const firstNonSpace = /\S/
const goTerminalActions = new Set(['pass', 'fail', 'skip'])

const count = value => {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null
}

const verdict = ({tests, passed, failed, skipped, errors = 0}) => {
  const explicitTotal = count(tests)
  const explicitPassed = count(passed)
  const explicitFailed = count(failed)
  const explicitSkipped = count(skipped)
  const explicitErrors = count(errors) ?? 0
  const fail = (explicitFailed ?? 0) + explicitErrors
  const skip = explicitSkipped ?? 0
  const total = explicitTotal ?? ((explicitPassed ?? 0) + fail + skip)
  const pass = explicitPassed ?? Math.max(0, total - fail - skip)
  const totals = {tests: total, passed: pass, failed: fail, skipped: skip}
  if (explicitFailed !== null && fail > 0) return {status: 'failed', totals}
  if (explicitTotal === null || explicitPassed === null || explicitFailed === null ||
      explicitSkipped === null || explicitPassed + explicitFailed + explicitErrors + explicitSkipped !== explicitTotal) {
    return {status: 'incomplete', totals}
  }
  if (explicitTotal > 0 && explicitPassed > 0 && explicitSkipped < explicitTotal) return {status: 'passed', totals}
  return {status: 'incomplete', totals}
}

function jsonObjects(text) {
  const limit = Math.min(text.length, 2_000_000)
  const starts = []
  const ring = new Array(1024)
  let closed = 0, inString = false, escape = false
  for (let i = 0; i < limit; i++) {
    const ch = text[i]
    if (inString) {
      if (escape) escape = false
      else if (ch === '\\') escape = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') starts.push(i)
    else if (ch === '}' && starts.length) {
      const start = starts.pop()
      if (i - start + 1 <= 2_000_000) ring[closed++ % ring.length] = { start, end: i + 1 }
    }
  }
  const candidates = []
  for (let k = Math.max(0, closed - ring.length); k < closed; k++) {
    const item = ring[k % ring.length]
    if (item) candidates.push(item)
  }
  candidates.sort((a, b) => a.start - b.start)
  const found = []
  let coveredUntil = -1, attempts = 0, attemptBytes = 0
  for (const { start, end } of candidates) {
    if (found.length >= 8 || attempts >= 256) break
    if (start < coveredUntil) continue
    let next = start + 1
    while (next < end && whitespaceChar.test(text[next])) next++
    if (text[next] !== '"' && text[next] !== '}') continue
    const length = end - start
    if (length > 2_000_000 || attemptBytes + length > 8_000_000) continue
    attempts++
    attemptBytes += length
    try {
      const value = JSON.parse(text.slice(start, end))
      if (value && typeof value === 'object') {
        found.push(value)
        coveredUntil = end
      }
    } catch {}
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
      return {framework: 'mocha-json', ...verdict({tests: stats.tests, passed: stats.passes, failed: stats.failures, skipped: stats.pending ?? 0})}
    }
    // Playwright JSON reporter.
    if (stats && (count(stats.expected) !== null || count(stats.unexpected) !== null) && count(stats.unexpected) !== null) {
      return {framework: 'playwright-json', ...verdict({tests: count(stats.expected) + count(stats.unexpected) + (count(stats.skipped) ?? 0) + (count(stats.flaky) ?? 0), passed: count(stats.expected) + (count(stats.flaky) ?? 0), failed: stats.unexpected, skipped: stats.skipped ?? 0})}
    }
    // Simple structured summary emitted by a custom reporter.
    if (count(data.tests ?? data.total) !== null && count(data.passed) !== null && count(data.failed) !== null) {
      return {framework: 'structured-json', ...verdict({tests: data.tests ?? data.total, passed: data.passed, failed: data.failed, skipped: data.skipped ?? data.pending ?? 0})}
    }
  }
  return null
}

function junitCases(text) {
  return [...text.matchAll(junitCasesPattern)].map(match => match[0])
}

function fromJunit(text) {
  if (!junitSuiteCheck.test(text) || !junitSuitesCheck.test(text)) return null
  const suiteTags = [...text.matchAll(junitSuitesTag)].map(match => match[0])
  if (!suiteTags.length) return null
  let tests = 0, failed = 0, skipped = 0, errors = 0
  for (const tag of suiteTags) {
    const t = count(junitAttrs.tests.exec(tag)?.[1])
    const f = count(junitAttrs.failures.exec(tag)?.[1])
    const e = count(junitAttrs.errors.exec(tag)?.[1])
    const s = count(junitAttrs.skipped.exec(tag)?.[1])
    tests += t ?? 0
    failed += f ?? 0
    errors += e ?? 0
    skipped += s ?? 0
  }
  // Suite attributes may be partial. Reconcile each count independently.
  const cases = junitCases(text)
  let caseFailures = 0, caseSkipped = 0
  for (const item of cases) {
    if (junitCaseFailure.test(item)) caseFailures++
    else if (junitCaseSkipped.test(item)) caseSkipped++
  }
  tests = Math.max(tests, cases.length)
  failed = Math.max(failed + errors, caseFailures)
  skipped = Math.max(skipped, caseSkipped)
  if (tests === 0) {
    if (failed > 0) return {framework: 'junit-xml', status: 'failed', totals: {tests: failed + skipped, passed: 0, failed, skipped}}
    return {framework: 'junit-xml', status: 'incomplete', totals: {tests: 0, passed: 0, failed, skipped}}
  }
  return {framework: 'junit-xml', ...verdict({tests, passed: Math.max(0, tests - failed - skipped), failed, skipped})}
}

function fromTap(text) {
  const lines = text.split(lineBreak)
  // An indented subtest has its own plan; its parent's result counts once.
  let indent = Infinity
  for (const line of lines) {
    if (tapBailOut.test(line)) return {framework: 'tap', status: 'failed', totals: {tests: 0, passed: 0, failed: 1, skipped: 0}}
    if (tapPlanLine.test(line)) indent = Math.min(indent, line.search(firstNonSpace))
  }
  if (indent === Infinity) return null
  let tests = 0, failed = 0, skipped = 0, plan = null
  for (const line of lines) {
    if (line.search(firstNonSpace) !== indent) continue
    const raw = line.trim()
    const p = tapPlan.exec(raw)
    if (p) { plan = Number(p[1]); continue }
    const m = tapResult.exec(raw)
    if (!m) continue
    tests++
    const rest = m[3] ?? ''
    if (tapSkip.test(rest)) skipped++
    else if (m[1].toLowerCase() === 'not ok') failed++
  }
  if (tests === 0 && plan === null) return null
  const total = plan !== null ? Math.max(plan, tests) : tests
  const result = verdict({tests: total, passed: tests - failed - skipped, failed, skipped})
  if (plan !== null && tests !== plan && !failed) result.status = 'incomplete'
  return {framework: 'tap', ...result}
}

function fromGoJson(text) {
  let tests = 0, passed = 0, failed = 0, skipped = 0, seen = false, packageFailed = false
  const ids = new Set()
  for (const line of text.split(lineBreak)) {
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
    if (ids.has(key) && !goTerminalActions.has(event.Action)) continue
    if (ids.has(key)) continue
    if (event.Action === 'pass') { ids.add(key); tests++; passed++ }
    else if (event.Action === 'fail') { ids.add(key); tests++; failed++ }
    else if (event.Action === 'skip') { ids.add(key); tests++; skipped++ }
  }
  if (!seen) return null
  if (tests === 0) {
    if (packageFailed) return {framework: 'go-test-json', status: 'failed', totals: {tests, passed, failed: Math.max(1, failed), skipped}}
    return null
  }
  const result = verdict({tests, passed, failed, skipped})
  if (packageFailed && result.status !== 'failed') {
    return {framework: 'go-test-json', ...result, status: 'failed', totals: {...result.totals, failed: Math.max(1, result.totals.failed)}}
  }
  return {framework: 'go-test-json', ...result}
}

export function parseTestEvidence(text) {
  const source = ansi(text)
  if (!source.trim()) return null
  // XML is cheap to detect and avoids scanning long prose as JSON.
  if (junitSuiteCheck.test(source)) {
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
