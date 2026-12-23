import { posix } from 'node:path'
import { cleanPython, cleanHashComment, relativeCandidate } from './common.js'

const pythonKeywords = new Set(['as', 'import', 'from', 'and', 'or', 'not', 'in', 'is', 'if', 'else', 'elif', 'for', 'while', 'with', 'def', 'class', 'lambda', 'return', 'yield', 'try', 'except', 'finally', 'raise', 'pass', 'break', 'continue', 'del', 'global', 'nonlocal', 'assert', 'async', 'await'])

function scanPython(path, clean, add) {
  const base = posix.dirname(path)
  const lines = clean.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim()
    if (!line) continue
    let m = /^from\s+(\.*)([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)?\s+import\s+(.*)$/.exec(line)
    if (m) {
      let rest = m[3]
      // Parenthesized or backslash-continued import lists.
      while (!rest.includes('(') && /\\\s*$/.test(rest) && i + 1 < lines.length) { rest = rest.replace(/\\\s*$/, '') + ' ' + lines[++i].trim() }
      while (rest.includes('(') && !rest.includes(')') && i + 1 < lines.length) { rest += ' ' + lines[++i].trim() }
      const dots = m[1].length
      const root = dots ? posix.normalize(posix.join(base, ...Array(Math.max(0, dots - 1)).fill('..'))) : base
      const modulePath = (m[2] ?? '').replaceAll('.', '/')
      if (modulePath) add(relativeCandidate(root, `${modulePath}.py`))
      // For `from pkg import a, b` the names are usually attributes; only bare
      // relative imports (`from . import a`) reliably name sibling modules.
      if (!modulePath) {
        const names = rest.replace(/[()\\]/g, ' ').split(',')
        for (const raw of names) {
          const entry = raw.trim().replace(/^as\s+/i, '')
          if (!entry || entry === '*') continue
          const name = /^([A-Za-z_]\w*)/.exec(entry)?.[1]
          if (!name || pythonKeywords.has(name)) continue
          add(relativeCandidate(root, `${name}.py`))
        }
      }
      continue
    }
    m = /^import\s+(.+)$/.exec(line)
    if (!m) continue
    let rest = m[1]
    while (/\\\s*$/.test(rest) && i + 1 < lines.length) { rest = rest.replace(/\\\s*$/, '') + ' ' + lines[++i].trim() }
    for (const raw of rest.split(',')) {
      const entry = raw.trim()
      const name = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)/.exec(entry)?.[1]
      if (!name) continue
      const first = name.split('.')[0]
      if (pythonKeywords.has(first)) continue
      add(relativeCandidate(base, `${name.replaceAll('.', '/')}.py`))
    }
  }
}

export function scanPythonDependencies(path, code, base, add) {
  scanPython(path, cleanPython(code), add)
  const noComments = cleanHashComment(code)
  for (const m of noComments.matchAll(/\b(?:import_module|__import__)\s*\(\s*(['"])([^'"]+)\1/g)) {
    const name = m[2]
    const dots = /^(\.+)/.exec(name)?.[1].length ?? 0
    if (dots) {
      const root = posix.normalize(posix.join(base, ...Array(Math.max(0, dots - 1)).fill('..')))
      const rest = name.slice(dots).replaceAll('.', '/')
      if (rest) add(relativeCandidate(root, `${rest}.py`))
    } else if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(name)) {
      add(relativeCandidate(base, `${name.replaceAll('.', '/')}.py`))
      add(`${name.replaceAll('.', '/')}.py`)
    }
  }
}