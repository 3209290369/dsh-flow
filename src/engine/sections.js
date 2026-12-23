import { hash } from './hash.js'

const declarationKeywords = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'match', 'return', 'throw', 'new', 'delete', 'await', 'yield'])

function declaration(raw) {
  const trimmed = raw.trim()
  const indent = raw.length - raw.trimStart().length
  const heading = /^#{1,6}\s+(.+)$/.exec(trimmed)
  if (heading) return { kind: 'paragraph', name: heading[1].slice(0, 100), indent, braced: false }
  let m = /^(?:(?:export|default|declare|abstract|sealed|partial|internal|public|private|protected|static|async)\s+)*(class|interface|struct|trait|enum)\s+([\w$]+)/.exec(trimmed)
  if (m) return { kind: 'class', name: m[2].slice(0, 100), indent, braced: null }
  m = /^module\s+([\w$]+)/.exec(trimmed)
  if (m) return { kind: 'class', name: m[1].slice(0, 100), indent, braced: null }
  m = /^(?:unsafe\s+)?impl(?:\s*<[^>]*>)?\s+(?:[\w$:<>]+\s+for\s+)?([\w$]+)/.exec(trimmed)
  if (m) return { kind: 'class', name: m[1].slice(0, 100), indent, braced: null }
  m = /^type\s+([\w$]+)\s+(?:struct|interface)\b/.exec(trimmed)
  if (m) return { kind: 'class', name: m[1].slice(0, 100), indent, braced: null }
  m = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([\w$]+)/.exec(trimmed)
  if (m) return { kind: 'function', name: m[1].slice(0, 100), indent, braced: null }
  m = /^(?:async\s+)?def\s+(?:self\.)?([\w$]+[?!]?)/.exec(trimmed)
  if (m) return { kind: 'function', name: m[1].slice(0, 100), indent, braced: false }
  m = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([\w$]+)/.exec(trimmed)
  if (m) return { kind: 'function', name: m[1].slice(0, 100), indent, braced: null }
  m = /^func\s+(?:\([^)]*\)\s*)?([\w$]+)/.exec(trimmed)
  if (m) return { kind: 'function', name: m[1].slice(0, 100), indent, braced: null }
  m = /^(?:(?:public|private|internal|fileprivate|open|static|class|override|suspend|inline|operator|tailrec|external)\s+)*(?:func|fun)\s+(?:<[^>]*>\s*)?([\w$]+)/.exec(trimmed)
  if (m) return { kind: 'function', name: m[1].slice(0, 100), indent, braced: null }
  m = /^(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>/.exec(trimmed)
  if (m) return { kind: 'function', name: m[1].slice(0, 100), indent, braced: null }
  m = /^\s*\*?\s*(?:(?:public|private|protected|internal|static|async|final|abstract|override|virtual|sealed|synchronized|extern)\s+)*(?:[\w$<>[\],.?]+\s+)?([A-Za-z_$][\w$]*)\s*\([^;{}]*\)\s*(?:throws\s+[\w,.\s]+)?\{\s*$/.exec(raw)
  if (m && !declarationKeywords.has(m[1]) && !/^[A-Z_]+$/.test(m[1])) return { kind: 'function', name: m[1].slice(0, 100), indent, braced: true }
  return null
}

const braceCounter = () => {
  let quote = '', escape = false, blockComment = false
  return line => {
    let n = 0, lineComment = false
    for (let i = 0; i < line.length; i++) {
      const c = line[i], next = line[i + 1]
      if (lineComment) break
      if (blockComment) { if (c === '*' && next === '/') { blockComment = false; i++ } continue }
      if (quote) { if (escape) { escape = false; continue } if (c === '\\') { escape = true; continue } if (c === quote) quote = ''; continue }
      if (c === '/' && next === '/') { lineComment = true; i++; continue }
      if (c === '/' && next === '*') { blockComment = true; i++; continue }
      if (c === '"' || c === "'" || c === '`') { quote = c; continue }
      if (c === '{') n++; else if (c === '}') n--
    }
    if (quote && quote !== '`' && !escape) quote = ''
    return n
  }
}

function maskCode(lines, stringContinuations) {
  let quote = '', triple = '', escape = false, blockComment = false
  return lines.map((line, index) => {
    if (triple) stringContinuations.add(index)
    let out = '', lineComment = false
    for (let i = 0; i < line.length; i++) {
      const c = line[i], next = line[i + 1]
      if (lineComment) { out += ' '; continue }
      if (blockComment) { if (c === '*' && next === '/') { blockComment = false; out += '  '; i++ } else out += ' '; continue }
      if (triple) {
        if (line.startsWith(triple, i)) { out += '   '; i += 2; triple = '' } else out += ' '
        continue
      }
      if (quote) { out += ' '; if (escape) escape = false; else if (c === '\\') escape = true; else if (c === quote) quote = ''; continue }
      if (c === '/' && next === '/') { lineComment = true; out += '  '; i++; continue }
      if (c === '/' && next === '*') { blockComment = true; out += '  '; i++; continue }
      if ((c === '"' || c === "'") && line[i + 1] === c && line[i + 2] === c) { triple = c + c + c; out += '_  '; i += 2; continue }
      if (c === '"' || c === "'" || c === '`') { quote = c; out += ' '; continue }
      out += c
    }
    if (quote && quote !== '`' && !escape) quote = ''
    return out
  })
}

export function sections(text) {
  if (typeof text !== 'string' || !text) return []
  const sourceLines = text.split('\n').map(line => line.replace(/^\d+: ?/, ''))
  const stringContinuations = new Set()
  const lines = maskCode(sourceLines, stringContinuations), blocks = [], covered = new Set()
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    if (!raw.trim() || raw.startsWith('(End of file')) continue
    const def = declaration(raw)
    if (!def) continue
    let end = i
    if (def.kind !== 'paragraph') {
      const hasBrace = /[{}]/.test(raw)
      const uncommented = raw.split('#', 1)[0].trimEnd()
      let pythonColon = -1
      // Python functions require a parameter list. Ruby also allows bare
      // keyword parameters (`def run opt:`) and namespaced classes (`A::B`).
      if (/^\s*(?:(?:async\s+)?def\s+[\w$]+(?:\[[^\]]+\])?\s*\(|class\s+[\w$]+(?:\[[^\]]+\])?\s*(?:\(|:(?!:)))/.test(uncommented)) {
        let depth = 0
        for (let k = 0; k < uncommented.length; k++) {
          const ch = uncommented[k]
          if (ch === '(' || ch === '[' || ch === '{') depth++
          else if (ch === ')' || ch === ']' || ch === '}') { if (depth > 0) depth-- }
          else if (ch === ':' && depth === 0) { pythonColon = k; break }
        }
      }
      const pythonHeader = pythonColon >= 0 && !uncommented.slice(pythonColon + 1).trim()
      const pythonInline = pythonColon >= 0 && !!uncommented.slice(pythonColon + 1).trim()
      if (pythonHeader) {
        // Python: indentation-delimited blocks.
        const indent = def.indent
        for (let j = i + 1; j < lines.length; j++) {
          const line = lines[j]
          if (stringContinuations.has(j)) { end = j; continue }
          if (!line.trim() || line.trimStart().startsWith('#')) continue
          const current = line.length - line.trimStart().length
          if (current <= indent) break
          end = j
        }
      } else if (pythonInline) {
        end = i
      } else if (/^\s*(?:def|class|module)\b/.test(raw) && !hasBrace) {
        // Ruby-style `end`-delimited blocks.
        let depth = 1
        for (let j = i + 1; j < Math.min(lines.length, i + 2000); j++) {
          const line = lines[j]
          if (/^\s*(?:def|class|module|if|unless|case|begin|while|until|for|do)\b/.test(line)) depth++
          if (/^\s*end\b/.test(line)) { depth--; if (depth <= 0) { end = j; break } }
          end = j
        }
      } else if (hasBrace) {
        let balance = 0
        const seen = true, nextBrace = braceCounter()
        for (let j = i; j < lines.length; j++) {
          const delta = nextBrace(lines[j])
          balance += delta
          end = j
          if (seen && balance <= 0) break
          if (j - i > 1000) break
        }
      } else {
        const nextBrace = braceCounter()
        for (let j = i; j < lines.length; j++) {
          end = j
          const delta = nextBrace(lines[j])
          if (j > i && delta) break
          if (/[;)]\s*(?:\{|$)/.test(lines[j])) break
          if (j - i > 40) break
        }
      }
    }
    blocks.push({ ...def, start: i, end })
    for (let j = i; j <= end; j++) covered.add(j)
  }
  for (let i = 0; i < lines.length; i++) {
    if (covered.has(i) || !sourceLines[i].trim() || sourceLines[i].startsWith('(End of file')) continue
    let end = i
    while (end + 1 < sourceLines.length && !covered.has(end + 1) && sourceLines[end + 1].trim() && !sourceLines[end + 1].startsWith('(End of file')) end++
    blocks.push({ kind: 'paragraph', name: '', indent: 0, braced: false, start: i, end })
    for (let j = i; j <= end; j++) covered.add(j)
    i = end
  }
  return blocks.sort((a, b) => a.start - b.start || b.end - a.end).map(b => ({ ...b, key: hash(sourceLines.slice(b.start, b.end + 1).join('\n')) }))
}
