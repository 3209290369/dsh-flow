import { cleanSlashComment, cleanHashComment, relativeCandidate } from './common.js'

const goSource = /\.go$/i
const rubySource = /\.rb$/i
const phpSource = /\.php$/i
const jvmSource = /\.(?:java|kt|kts|scala|cs)$/i
const cSource = /\.(?:c|h|cc|cpp|cxx|hpp|hh)$/i
const dartSource = /\.dart$/i
const luaSource = /\.lua$/i
const elixirSource = /\.(?:ex|exs)$/i
const shellSource = /\.(?:sh|bash)$/i
const relativeSpecifier = /^\.{1,2}\//
const schemePrefix = /^[a-z]+:/i
const quotedSpecifier = /["`]([^"`]+)["`]/g
const goImportLine = /^\s*import\s+(?:[\w.]+\s+)?["`]([^"`]+)["`]/gm
const goImportBlock = /^\s*import\s*\(([\s\S]*?)\)/gm
const rubyRequireRelative = /\brequire_relative\s*\(?\s*['"]([^'"]+)['"]/g
const phpDirRequire = /\b(?:require|include)(?:_once)?\s*\(?\s*__DIR__\s*\.\s*['"]([^'"]+)['"]/gi
const phpRequire = /\b(?:require|include)(?:_once)?\s*\(?\s*['"]([^'"]+)['"]/gi
const jvmImport = /^\s*(?:import|using)\s+(?:static\s+)?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)(\s*\.\s*\*)?\s*;?/gm
const cInclude = /^\s*#\s*include\s*[<"]([^>"]+)[>"]/gm
const dartImport = /\b(?:import|export|part)\s+['"]([^'"]+)['"]/g
const luaRequire = /\brequire\s*\(?\s*['"]([^'"]+)['"]/g
const luaName = /^[A-Za-z0-9_./-]+$/
const camelBoundary = /([a-z0-9])([A-Z])/g
const leadingUpper = /^([A-Z])/
const elixirImport = /^\s*(?:alias|import|require|use)\s+([A-Z][A-Za-z0-9_.]*)/gm
const shellSourceLine = /^\s*(?:source|\.)\s+['"]?([^\s'"]+)['"]?/gm

export function scanGoDependencies(path, code, base, add) {
  if (!goSource.test(path)) return
  const clean = cleanSlashComment(code)
  for (const m of clean.matchAll(goImportLine)) {
    if (m[1].startsWith('.')) add(relativeCandidate(base, m[1]))
    else if (m[1].includes('/')) add(m[1])
  }
  for (const block of clean.matchAll(goImportBlock)) {
    for (const m of block[1].matchAll(quotedSpecifier)) {
      if (m[1].startsWith('.')) add(relativeCandidate(base, m[1]))
      else if (m[1].includes('/')) add(m[1])
    }
  }
}

export function scanRemainingDependencies(path, code, base, add) {
  if (rubySource.test(path)) {
    const clean = cleanHashComment(code)
    for (const m of clean.matchAll(rubyRequireRelative)) {
      add(relativeCandidate(base, `${m[1]}${m[1].endsWith('.rb') ? '' : '.rb'}`))
    }
  }

  if (phpSource.test(path)) {
    const clean = cleanSlashComment(cleanHashComment(code))
    for (const m of clean.matchAll(phpDirRequire)) add(relativeCandidate(base, m[1]))
    for (const m of clean.matchAll(phpRequire)) {
      if (!m[1].startsWith('/') && !m[1].startsWith('.')) add(relativeCandidate(base, m[1]))
      else if (m[1].startsWith('.')) add(relativeCandidate(base, m[1]))
    }
  }

  if (jvmSource.test(path)) {
    const clean = cleanSlashComment(code)
    for (const m of clean.matchAll(jvmImport)) {
      const parts = m[1].split('.').filter(Boolean)
      if (parts.length < 2) continue
      if (m[2]) add(`${parts.join('/')}/*`)
      else add(parts.join('/'))
    }
  }

  if (cSource.test(path)) {
    const clean = cleanSlashComment(code)
    for (const m of clean.matchAll(cInclude)) {
      const spec = m[1].trim()
      if (!spec || spec.startsWith('/') || spec.includes('..')) continue
      if (m[0].includes('"')) add(relativeCandidate(base, spec))
      else add(spec)
    }
  }

  if (dartSource.test(path)) {
    const clean = cleanSlashComment(code)
    for (const m of clean.matchAll(dartImport)) {
      const spec = m[1]
      if (spec.startsWith('dart:')) continue
      if (spec.startsWith('package:')) {
        const rest = spec.slice('package:'.length).split('/').slice(1).join('/')
        if (rest) add(`lib/${rest}`)
      } else if (relativeSpecifier.test(spec)) add(relativeCandidate(base, spec))
      else if (!schemePrefix.test(spec)) add(relativeCandidate(base, spec))
    }
  }

  if (luaSource.test(path)) {
    const clean = cleanSlashComment(cleanHashComment(code))
    for (const m of clean.matchAll(luaRequire)) {
      const name = m[1]
      if (!luaName.test(name)) continue
      const rel = name.endsWith('.lua') ? name : name.replaceAll('.', '/') + '.lua'
      add(relativeCandidate(base, rel))
      if (relativeSpecifier.test(name)) add(relativeCandidate(base, name.endsWith('.lua') ? name : `${name}.lua`))
    }
  }

  if (elixirSource.test(path)) {
    const clean = cleanHashComment(code)
    const snake = s => s.replace(camelBoundary, '$1_$2').replace(leadingUpper, m => m.toLowerCase()).toLowerCase()
    for (const m of clean.matchAll(elixirImport)) {
      const parts = m[1].split('.').map(snake).filter(Boolean)
      if (parts.length) add(`${parts.join('/')}.ex`)
    }
  }

  if (shellSource.test(path)) {
    const clean = cleanHashComment(code)
    for (const m of clean.matchAll(shellSourceLine)) {
      if (relativeSpecifier.test(m[1]) || m[1].includes('/')) add(relativeCandidate(base, m[1]))
    }
  }
}