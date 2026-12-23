import { cleanSlashComment, cleanHashComment, relativeCandidate } from './common.js'

export function scanGoDependencies(path, code, base, add) {
  if (!/\.go$/i.test(path)) return
  const clean = cleanSlashComment(code)
  for (const m of clean.matchAll(/^\s*import\s+(?:[\w.]+\s+)?["`]([^"`]+)["`]/gm)) {
    if (m[1].startsWith('.')) add(relativeCandidate(base, m[1]))
    else if (m[1].includes('/')) add(m[1])
  }
  for (const block of clean.matchAll(/^\s*import\s*\(([\s\S]*?)\)/gm)) {
    for (const m of block[1].matchAll(/["`]([^"`]+)["`]/g)) {
      if (m[1].startsWith('.')) add(relativeCandidate(base, m[1]))
      else if (m[1].includes('/')) add(m[1])
    }
  }
}

export function scanRemainingDependencies(path, code, base, add) {
  if (/\.rb$/i.test(path)) {
    const clean = cleanHashComment(code)
    for (const m of clean.matchAll(/\brequire_relative\s*\(?\s*['"]([^'"]+)['"]/g)) {
      add(relativeCandidate(base, `${m[1]}${m[1].endsWith('.rb') ? '' : '.rb'}`))
    }
  }

  if (/\.php$/i.test(path)) {
    const clean = cleanSlashComment(cleanHashComment(code))
    for (const m of clean.matchAll(/\b(?:require|include)(?:_once)?\s*\(?\s*__DIR__\s*\.\s*['"]([^'"]+)['"]/gi)) add(relativeCandidate(base, m[1]))
    for (const m of clean.matchAll(/\b(?:require|include)(?:_once)?\s*\(?\s*['"]([^'"]+)['"]/gi)) {
      if (!m[1].startsWith('/') && !m[1].startsWith('.')) add(relativeCandidate(base, m[1]))
      else if (m[1].startsWith('.')) add(relativeCandidate(base, m[1]))
    }
  }

  if (/\.(?:java|kt|kts|scala|cs)$/i.test(path)) {
    const clean = cleanSlashComment(code)
    for (const m of clean.matchAll(/^\s*(?:import|using)\s+(?:static\s+)?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)(\s*\.\s*\*)?\s*;?/gm)) {
      const parts = m[1].split('.').filter(Boolean)
      if (parts.length < 2) continue
      if (m[2]) add(`${parts.join('/')}/*`)
      else add(parts.join('/'))
    }
  }

  if (/\.(?:c|h|cc|cpp|cxx|hpp|hh)$/i.test(path)) {
    const clean = cleanSlashComment(code)
    for (const m of clean.matchAll(/^\s*#\s*include\s*[<"]([^>"]+)[>"]/gm)) {
      const spec = m[1].trim()
      if (!spec || spec.startsWith('/') || spec.includes('..')) continue
      if (m[0].includes('"')) add(relativeCandidate(base, spec))
      else add(spec)
    }
  }

  if (/\.dart$/i.test(path)) {
    const clean = cleanSlashComment(code)
    for (const m of clean.matchAll(/\b(?:import|export|part)\s+['"]([^'"]+)['"]/g)) {
      const spec = m[1]
      if (spec.startsWith('dart:')) continue
      if (spec.startsWith('package:')) {
        const rest = spec.slice('package:'.length).split('/').slice(1).join('/')
        if (rest) add(`lib/${rest}`)
      } else if (/^\.{1,2}\//.test(spec)) add(relativeCandidate(base, spec))
      else if (!/^[a-z]+:/i.test(spec)) add(relativeCandidate(base, spec))
    }
  }

  if (/\.lua$/i.test(path)) {
    const clean = cleanSlashComment(cleanHashComment(code))
    for (const m of clean.matchAll(/\brequire\s*\(?\s*['"]([^'"]+)['"]/g)) {
      const name = m[1]
      if (!/^[A-Za-z0-9_./-]+$/.test(name)) continue
      const rel = name.endsWith('.lua') ? name : name.replaceAll('.', '/') + '.lua'
      add(relativeCandidate(base, rel))
      if (/^\.{1,2}\//.test(name)) add(relativeCandidate(base, name.endsWith('.lua') ? name : `${name}.lua`))
    }
  }

  if (/\.(?:ex|exs)$/i.test(path)) {
    const clean = cleanHashComment(code)
    const snake = s => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/^([A-Z])/, m => m.toLowerCase()).toLowerCase()
    for (const m of clean.matchAll(/^\s*(?:alias|import|require|use)\s+([A-Z][A-Za-z0-9_.]*)/gm)) {
      const parts = m[1].split('.').map(snake).filter(Boolean)
      if (parts.length) add(`${parts.join('/')}.ex`)
    }
  }

  if (/\.(?:sh|bash)$/i.test(path)) {
    const clean = cleanHashComment(code)
    for (const m of clean.matchAll(/^\s*(?:source|\.)\s+['"]?([^\s'"]+)['"]?/gm)) {
      if (/^\.{1,2}\//.test(m[1]) || m[1].includes('/')) add(relativeCandidate(base, m[1]))
    }
  }
}