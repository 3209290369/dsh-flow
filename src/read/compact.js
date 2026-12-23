import { createHash } from 'node:crypto'

const eofFooter = /\(End of file - total \d+ lines\)\s*$/

export function compact(results) {
  const seen = new Map(), redirects = new Map()
  // Keep literals used by range deltas, whose base path and step must agree.
  const bases = new Set(results.map(row => row.base).filter(Boolean))
  return results.map(row => {
    const redirected = redirects.get(row.sameTextAs)
    if (redirected !== undefined) return { ...row, sameTextAs: redirected }
    if (!row.ok || typeof row.text !== 'string' || row.clipped || row.redacted || row.fromLine > 1 ||
        !eofFooter.test(row.text)) return row
    const hash = createHash('sha256').update(row.text).digest('hex')
    const first = seen.get(hash)
    if (first === undefined) {
      seen.set(hash, row.path)
      return row
    }
    if (first === row.path || bases.has(row.path)) return row
    const ref = { path: row.path, ok: true, sameTextAs: first }
    if (JSON.stringify(ref).length >= JSON.stringify(row).length) return row
    redirects.set(row.path, first)
    return ref
  })
}