import { posix } from 'node:path'
import { cleanSlashComment, relativeCandidate } from './common.js'

// Expand Rust `use` trees such as `crate::a::{b, c::{d, e}}` into full paths.
function expandRustUse(expr) {
  const out = []
  const walk = (text, prefix) => {
    const leaf = text.trim().replace(/\s+as\s+[A-Za-z_$][\w$]*$/, '').replace(/\s+/g, '')
    if (!leaf) return
    const brace = leaf.indexOf('{')
    if (brace < 0) {
      if (leaf !== '*') out.push(prefix + leaf)
      return
    }
    const head = leaf.slice(0, brace).replace(/::$/, '')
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
  const marker = /(?:^|\/)(?:src|tests)\//.exec(path)
  let root = marker ? path.slice(0, marker.index + marker[0].length - 1).replace(/\/tests$/, '/src') : base
  if (root === 'tests' || root.endsWith('/tests')) root = root.replace(/tests$/, 'src')
  for (const m of clean.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([a-zA-Z_]\w*)\s*;/gm)) {
    add(relativeCandidate(base, m[1])); add(relativeCandidate(base, `${m[1]}/mod`))
  }
  const up = dir => { const parent = posix.dirname(dir); return parent === '.' || parent === '..' || parent.startsWith('../') ? root : parent }
  for (const stmt of clean.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([^;]+);/gm)) {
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
      if (parts.length > 1 && /^[A-Z]/.test(parts.at(-1))) parts.pop()
      add(relativeCandidate(prefix, parts.join('/')))
    }
  }
}