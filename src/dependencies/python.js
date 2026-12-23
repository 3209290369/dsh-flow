import { posix } from 'node:path'
import { cleanPython, cleanHashComment, relativeCandidate } from './common.js'

const pythonKeywords = new Set(['as', 'import', 'from', 'and', 'or', 'not', 'in', 'is', 'if', 'else', 'elif', 'for', 'while', 'with', 'def', 'class', 'lambda', 'return', 'yield', 'try', 'except', 'finally', 'raise', 'pass', 'break', 'continue', 'del', 'global', 'nonlocal', 'assert', 'async', 'await'])
const lineBreak = /\r?\n/
const fromImport = /^from\s+(\.*)([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)?\s+import\s+(.*)$/
const trailingBackslash = /\\\s*$/
const importListMarks = /[()\\]/g
const leadingAs = /^as\s+/i
const leadingName = /^([A-Za-z_]\w*)/
const importStatement = /^import\s+(.+)$/
const dottedName = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)/
const dynamicImport = /\b(?:import_module|__import__)\s*\(\s*(['"])([^'"]+)\1/g
const leadingDots = /^(\.+)/
const dottedNameOnly = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/

function scanPython(path, clean, add) {
  const base = posix.dirname(path)
  const lines = clean.split(lineBreak)
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim()
    if (!line) continue
    let m = fromImport.exec(line)
    if (m) {
      let rest = m[3]
      // Parenthesized or backslash-continued import lists.
      while (!rest.includes('(') && trailingBackslash.test(rest) && i + 1 < lines.length) { rest = rest.replace(trailingBackslash, '') + ' ' + lines[++i].trim() }
      while (rest.includes('(') && !rest.includes(')') && i + 1 < lines.length) { rest += ' ' + lines[++i].trim() }
      const dots = m[1].length
      const root = dots ? posix.normalize(posix.join(base, ...Array(Math.max(0, dots - 1)).fill('..'))) : base
      const modulePath = (m[2] ?? '').replaceAll('.', '/')
      if (modulePath) add(relativeCandidate(root, `${modulePath}.py`))
      // For `from pkg import a, b` the names are usually attributes; only bare
      // relative imports (`from . import a`) reliably name sibling modules.
      if (!modulePath) {
        const names = rest.replace(importListMarks, ' ').split(',')
        for (const raw of names) {
          const entry = raw.trim().replace(leadingAs, '')
          if (!entry || entry === '*') continue
          const name = leadingName.exec(entry)?.[1]
          if (!name || pythonKeywords.has(name)) continue
          add(relativeCandidate(root, `${name}.py`))
        }
      }
      continue
    }
    m = importStatement.exec(line)
    if (!m) continue
    let rest = m[1]
    while (trailingBackslash.test(rest) && i + 1 < lines.length) { rest = rest.replace(trailingBackslash, '') + ' ' + lines[++i].trim() }
    for (const raw of rest.split(',')) {
      const entry = raw.trim()
      const name = dottedName.exec(entry)?.[1]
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
  for (const m of noComments.matchAll(dynamicImport)) {
    const name = m[2]
    const dots = leadingDots.exec(name)?.[1].length ?? 0
    if (dots) {
      const root = posix.normalize(posix.join(base, ...Array(Math.max(0, dots - 1)).fill('..')))
      const rest = name.slice(dots).replaceAll('.', '/')
      if (rest) add(relativeCandidate(root, `${rest}.py`))
    } else if (dottedNameOnly.test(name)) {
      add(relativeCandidate(base, `${name.replaceAll('.', '/')}.py`))
      add(`${name.replaceAll('.', '/')}.py`)
    }
  }
}