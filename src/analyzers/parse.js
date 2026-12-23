import { posix } from 'node:path'

const rootedPath = /^(?:[a-z]:|[/\\])/i

export function safeRelative(path) {
  if (typeof path !== 'string' || !path || path.length > 4096 || rootedPath.test(path)) return
  const normalized = posix.normalize(path.replaceAll('\\', '/'))
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) return
  return normalized
}

export function parseAnalyzerOutput(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return undefined
  const attempts = [raw]
  for (const [open, close] of [['[', ']'], ['{', '}']]) {
    const first = raw.indexOf(open), last = raw.lastIndexOf(close)
    if (first >= 0 && last > first) attempts.push(raw.slice(first, last + 1))
  }
  for (const candidate of attempts) {
    try { return JSON.parse(candidate) } catch {}
  }
  return undefined
}

export function parseOutput(text) {
  const value = parseAnalyzerOutput(text)
  return Array.isArray(value) ? value.map(safeRelative).filter(Boolean) : []
}