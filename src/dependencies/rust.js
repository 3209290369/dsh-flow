import { posix } from 'node:path'
import { cleanSlashComment, relativeCandidate } from './common.js'

const aliasSuffix = /\s+as\s+[A-Za-z_$][\w$]*$/
const whitespace = /\s+/g
const pathMarker = /(?:^|\/)(?:src|tests)\//
const trailingTestsSlash = /\/tests$/
const testsTail = /tests$/
const modDeclaration = /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([a-zA-Z_]\w*)\s*;/gm
const useDeclaration = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([^;]+);/gm
const upperStart = /^[A-Z]/
const trailingColons = /::$/

// Expand Rust `use` trees such as `crate::a::{b, c::{d, e}}` into full paths.
function expandRustUse(expr) {
  const out = []
  const walk = (text, prefix) => {
    const leaf = text.trim().replace(aliasSuffix, '').replace(whitespace, '')
    if (!leaf) return
    const brace = leaf.indexOf('{')
    if (brace < 0) {
      if (leaf !== '*') out.push(prefix + leaf)
      return
    }
    const head = leaf.slice(0, brace).replace(trailingColons, '')
    const close = leaf.lastIndexOf('}')
    const inner = leaf.slice(brace + 1, close > brace ? close : undefined)
    const nextPrefix = prefix + (head ? head + '::' : '')
    let depth = 0, cur = ''
    for (const ch of inner + ',') {
      if (ch === '{') depth++
      else if (ch === '}') depth--
      if (ch === ',' && depth === 0) { if (cur.trim()) walk(cur, nextPrefix); cur = '' }
      else cur += ch
    }
  }
  walk(expr, '')
  return out
}

export function scanRustDependencies(path, code, base, add) {
  const clean = cleanSlashComment(code)
  const marker = pathMarker.exec(path)
  let root = marker ? path.slice(0, marker.index + marker[0].length - 1).replace(trailingTestsSlash, '/src') : base
  if (root === 'tests' || root.endsWith('/tests')) root = root.replace(testsTail, 'src')
  for (const m of clean.matchAll(modDeclaration)) {
    add(relativeCandidate(base, m[1])); add(relativeCandidate(base, `${m[1]}/mod`))
  }
  const up = dir => { const parent = posix.dirname(dir); return parent === '.' || parent === '..' || parent.startsWith('../') ? root : parent }
  for (const stmt of clean.matchAll(useDeclaration)) {
    for (const full of expandRustUse(stmt[1])) {
      const parts = full.split('::').filter(Boolean)
      if (parts.length < 2) continue
      const kind = parts.shift()
      let prefix
      if (kind === 'crate') prefix = root
      else if (kind === 'self') prefix = base
      else if (kind === 'super') {
        prefix = up(base)
        while (parts[0] === 'super') { prefix = up(prefix); parts.shift() }
      } else continue
      if (!parts.length) continue
      if (parts.length > 1 && upperStart.test(parts.at(-1))) parts.pop()
      add(relativeCandidate(prefix, parts.join('/')))
    }
  }
}