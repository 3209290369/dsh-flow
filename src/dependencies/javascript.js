import { posix } from 'node:path'
import { cleanJavaScript, stripJsComments, relativeCandidate, globCandidate } from './common.js'

const relativeSpecifier = /^\.{1,2}\//
const globSpecifier = /[*?[\]{}]/
const aliasOrRootSpecifier = /^(?:@|~\/|src\/)/
const staticOrAliasSpecifier = /^(?:\.{1,2}\/|@\/|~\/|src\/)/
const wordLike = /[\w.-]/
const stringSpan = /(["'`])(?:\\.|(?!\1)[^\\])*\1/g
const stringBinding = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\r\n]+)/g
const outerParens = /^\((.*)\)$/s
const quotedLiteral = /^(['"`])([^'"`$]+)\1$/
const identifierOnly = /^[A-Za-z_$][\w$]*$/
const templateWithExpr = /^(['"`])([^'"`]*\$[^'"`]*)\1$/
const plusSplit = /\s*\+\s*/
const camelBoundary = /([a-z0-9])([A-Z])/g
const nonWordSplit = /[^A-Za-z0-9]+/
const templatePrefixImport = /(?:\bimport|\brequire)\s*\(\s*`([^`$]*?)\$\{[^}]*\}([^`]*)`\s*\)/g
const extensionTail = /^\.[A-Za-z0-9_.-]+$/
const templateLeadingImport = /(?:\bimport|\brequire)\s*\(\s*`(\$\{[^`]*)`\s*\)/g
const concatDynamicImport = /(?:\bimport|\brequire)\s*\(\s*(['"])([^'"]+)\1\s*\+/g
const importMetaGlob = /\bimport\.meta\.glob\s*\(\s*(\[[\s\S]*?\]|(['"`])([^'"`]+)\2)/g
const quotedAny = /(['"`])([^'"`]+)\1/g
const requireContext = /\brequire\.context\s*\(\s*(['"])([^'"]+)\1/g
const trailingSlashes = /\/+$/
const dynamicCallExpr = /(?:\bimport|\brequire)\s*\(\s*(?!\s*['"`])([^)]{1,160})\)/g
const moduleLiteralQuoted = /(['"`])([^'"`\r\n$]{1,220})\1/g
const staticImportFast = /\b(?:import|require|from)\b/
const staticImportForms = /^[ \t]*(?:import|export)\b[\s\S]{0,2000}?\bfrom\s*(['"`])([^'"`]+)\1|^[ \t]*import\s*(['"`])([^'"`]+)\3|(?:\brequire|\bimport)\s*\(\s*(['"`])([^'"`]+)\5\s*\)/gm
const templateStaticRequire = /(?:\brequire|\bimport)\s*\(\s*`([^`$\r\n]+)`\s*\)/g

function dynamicJsSpecifier(base, spec, add) {
  if (!spec) return
  if (relativeSpecifier.test(spec)) {
    if (globSpecifier.test(spec)) add(globCandidate(base, spec))
    else add(relativeCandidate(base, spec))
  } else if (aliasOrRootSpecifier.test(spec)) add(spec)
}

const dynamicGlobExtensions = '{js,jsx,ts,tsx,mjs,cjs,vue,svelte,astro,mdx,py,pyi,go,rs,rb,php,java,kt,kts,scala,cs,swift,dart,c,h,cc,cpp,cxx,hpp,hh,lua,ex,exs,sh,bash}'
const dynamicHintDirs = {
  page: ['pages', 'page'], route: ['routes', 'route', 'router'], router: ['routes', 'router'],
  view: ['views', 'view'], component: ['components', 'component'], module: ['modules', 'module'],
  locale: ['locales', 'locale', 'i18n', 'lang', 'languages'], lang: ['locales', 'locale', 'lang', 'languages'], i18n: ['locales', 'i18n'],
  layout: ['layouts', 'layout'], template: ['templates', 'template'], theme: ['themes', 'theme'],
  plugin: ['plugins', 'plugin'], worker: ['workers', 'worker'], store: ['stores', 'store'],
  reducer: ['reducers', 'reducer'], slice: ['slices', 'slice'], service: ['services', 'service'],
  screen: ['screens', 'screen'], dialog: ['dialogs', 'dialog', 'modals'], api: ['api', 'apis'],
  handler: ['handlers', 'handler'], middleware: ['middlewares', 'middleware'],
}

function stringIndexChecker(code) {
  const spans = []
  for (const m of code.matchAll(stringSpan)) spans.push([m.index, m.index + m[0].length])
  return index => {
    let lo = 0, hi = spans.length - 1, found = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (spans[mid][0] < index) { found = mid; lo = mid + 1 } else hi = mid - 1
    }
    return found >= 0 && index < spans[found][1]
  }
}

function collectStringBindings(code, inString) {
  const bindings = new Map()
  for (const m of code.matchAll(stringBinding)) {
    if (inString(m.index)) continue
    const value = m[2].trim()
    if (!value || value.length > 400) continue
    bindings.set(m[1], value)
  }
  return bindings
}

function resolveDynamicPart(part, bindings, depth, seen) {
  const text = part.trim().replace(outerParens, '$1').trim()
  if (!text) return null
  const literal = quotedLiteral.exec(text)
  if (literal) return literal[2]
  if (identifierOnly.test(text) && bindings.has(text)) {
    if (seen.has(text) || depth > 6) return null
    const next = new Set(seen); next.add(text)
    return resolveDynamicExpression(bindings.get(text), bindings, depth + 1, next)
  }
  if (templateWithExpr.test(text)) return null
  return null
}

function resolveDynamicExpression(expr, bindings, depth = 0, seen = new Set()) {
  const text = String(expr ?? '').trim()
  if (!text || depth > 6) return null
  const parts = text.split(plusSplit)
  let out = ''
  let partial = false
  for (const part of parts) {
    const value = resolveDynamicPart(part, bindings, depth, seen)
    if (value === null) {
      partial = true
      break
    }
    if (value.endsWith('*')) {
      out += value.slice(0, -1)
      return out ? `${out}*` : null
    }
    out += value
  }
  if (!out) return null
  return partial ? `${out}*` : out
}

function dynamicHints(expr) {
  const words = String(expr ?? '').replace(camelBoundary, '$1_$2').split(nonWordSplit).map(w => w.toLowerCase()).filter(Boolean)
  const dirs = []
  for (const word of words) {
    const singular = word.endsWith('s') ? word.slice(0, -1) : word
    for (const dir of dynamicHintDirs[word] ?? dynamicHintDirs[singular] ?? []) {
      if (!dirs.includes(dir)) dirs.push(dir)
    }
  }
  return dirs
}

function addDynamicFallbackCandidates(base, expr, bindings, moduleLiterals, add) {
  const resolved = resolveDynamicExpression(expr, bindings)
  if (resolved) {
    dynamicJsSpecifier(base, resolved, add)
    return
  }
  for (const literal of moduleLiterals) dynamicJsSpecifier(base, literal.endsWith('/') ? `${literal}*` : literal, add)
  const dirs = dynamicHints(expr)
  for (const dir of dirs) {
    let root = base
    for (let depth = 0; depth < 4; depth++) {
      const candidate = globCandidate(root, `./${dir}/**/*`)
      if (candidate) add(candidate)
      if (!root || root === '.') break
      const parent = posix.dirname(root)
      if (parent === root) break
      root = parent
    }
  }
  // Only use the broad source-file glob when nothing narrower was found.
  if (moduleLiterals.length || dirs.length) return
  const broad = `**/*.${dynamicGlobExtensions}`
  const localBroad = globCandidate(base, broad)
  if (localBroad) add(localBroad)
  if (base && base !== '.') {
    const rootBroad = globCandidate('.', broad)
    if (rootBroad) add(rootBroad)
  }
}

function scanDynamicJs(base, code, add) {
  const inString = stringIndexChecker(code)
  const bindings = collectStringBindings(code, inString)
  // Dynamic imports with a stable prefix: import(`./locales/${lang}.json`), require('./pages/' + name)
  for (const m of code.matchAll(templatePrefixImport)) {
    if (inString(m.index)) continue
    const prefix = m[1], suffix = m[2]
    if (!prefix) continue
    const tail = suffix && extensionTail.test(suffix) ? suffix : ''
    dynamicJsSpecifier(base, `${prefix}*${tail}`, add)
  }
  // Template with an expression at the start: import(`${pagePath}`) or import(`${base}/index.js`).
  for (const m of code.matchAll(templateLeadingImport)) {
    if (inString(m.index)) continue
    const template = m[1]
    let cursor = 0, out = '', unresolved = false
    while (cursor < template.length) {
      const start = template.indexOf('${', cursor)
      if (start < 0) { out += template.slice(cursor); break }
      out += template.slice(cursor, start)
      let depth = 1, i = start + 2
      for (; i < template.length && depth; i++) {
        if (template[i] === '{') depth++
        else if (template[i] === '}') depth--
      }
      const expression = template.slice(start + 2, i - 1).trim()
      const resolved = resolveDynamicExpression(expression, bindings)
      if (resolved && resolved.endsWith('*')) { out += resolved.slice(0, -1); unresolved = true; cursor = i; break }
      if (resolved) { out += resolved; cursor = i; continue }
      unresolved = true
      // Keep the static prefix gathered so far; unknown expression expands to a bounded wildcard.
      cursor = i
      break
    }
    if (unresolved || out) {
      if (unresolved) {
        if (out) dynamicJsSpecifier(base, `${out}*`, add)
        else addDynamicFallbackCandidates(base, template, bindings, [], add)
      } else dynamicJsSpecifier(base, out, add)
    }
  }
  for (const m of code.matchAll(concatDynamicImport)) {
    if (inString(m.index)) continue
    const prefix = m[2]
    if (!prefix) continue
    dynamicJsSpecifier(base, `${prefix}*`, add)
  }
  for (const m of code.matchAll(importMetaGlob)) {
    if (inString(m.index)) continue
    for (const item of m[1].matchAll(quotedAny)) dynamicJsSpecifier(base, item[2], add)
  }
  for (const m of code.matchAll(requireContext)) {
    if (inString(m.index)) continue
    const dir = m[2]
    if (relativeSpecifier.test(dir)) add(globCandidate(base, `${dir.replace(trailingSlashes, '')}/*`))
  }
  let moduleLiterals
  for (const m of code.matchAll(dynamicCallExpr)) {
    if (inString(m.index)) continue
    const expr = m[1].trim()
    if (!expr) continue
    if (moduleLiterals === undefined) {
      moduleLiterals = []
      for (const literal of code.matchAll(moduleLiteralQuoted)) {
        const spec = literal[2]
        if (staticOrAliasSpecifier.test(spec) && wordLike.test(spec)) moduleLiterals.push(spec)
      }
    }
    addDynamicFallbackCandidates(base, expr, bindings, moduleLiterals, add)
  }
}

export function scanJavaScript(code, base, add) {
  // Every JavaScript dependency form (static, require, dynamic, glob) needs
  // import, require or a `from` clause; skip the multi-pass scans otherwise.
  if (!staticImportFast.test(code)) return
  const clean = cleanJavaScript(code)
  const inStaticString = stringIndexChecker(clean)
  for (const m of clean.matchAll(staticImportForms)) {
    if (inStaticString(m.index)) continue
    const specifier = m[2] ?? m[4] ?? m[6]
    if (relativeSpecifier.test(specifier)) add(relativeCandidate(base, specifier))
    else if (aliasOrRootSpecifier.test(specifier)) add(specifier)
  }
  const commentsStripped = stripJsComments(code)
  const inJsString = stringIndexChecker(commentsStripped)
  for (const m of commentsStripped.matchAll(templateStaticRequire)) {
    if (inJsString(m.index)) continue
    const specifier = m[1]
    if (relativeSpecifier.test(specifier)) add(relativeCandidate(base, specifier))
    else if (aliasOrRootSpecifier.test(specifier)) add(specifier)
  }
  scanDynamicJs(base, commentsStripped, add)
}