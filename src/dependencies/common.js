import { posix } from 'node:path'

export const sourceExtensions = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|mdx|py|pyi|go|rs|rb|php|java|kt|kts|scala|cs|swift|dart|c|h|cc|cpp|cxx|hpp|hh|lua|ex|exs|erl|hs|clj|sh|bash|sql|proto|graphql|gql)$/i
export const maxScanChars = Math.max(16000, Math.min(10000000, Number(process.env.DSH_FLOW_MAX_SCAN_CHARS) || 2000000))
export const maxDependencies = Math.max(24, Math.min(512, Number(process.env.DSH_FLOW_MAX_DEPENDENCIES) || 128))

export function cleanJavaScript(code) {
  return code.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\*[\s\S]*?\*\/|\/\/[^\r\n]*)/g,
    (all, string, comment) => string ? (string.startsWith('`') ? string.replace(/[^\r\n]/g, ' ') : string)
      : comment.replace(/[^\r\n]/g, ' ')
  )
}

// Remove comments while keeping strings/templates, used only for static template-literal
// dynamic imports such as import(`./lazy.js`) / require(`./req.js`).
export function stripJsComments(code) {
  return code.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\*[\s\S]*?\*\/|\/\/[^\r\n]*)/g,
    (all, string, comment) => string ?? comment.replace(/[^\r\n]/g, ' ')
  )
}

// Python strings (including triple-quoted docstrings) and comments are blanked out.
// Newlines are preserved so line-based scanning still sees statement boundaries.
export function cleanPython(code) {
  return code.replace(
    /("""|''')[\s\S]*?\1|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|#[^\r\n]*/g,
    all => all.replace(/[^\r\n]/g, ' ')
  )
}

export function cleanSlashComment(code) {
  return code.replace(
    /([`"'])(?:\\.|(?!\1)[\s\S])*\1|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    (all, quote) => quote ? all : all.replace(/[^\r\n]/g, ' ')
  )
}

export function cleanHashComment(code) {
  return code.replace(
    /(["'`])(?:\\.|(?!\1)[^\\])*\1|#[^\r\n]*/g,
    (all, quote) => quote ? all : ''
  )
}

export function relativeCandidate(base, specifier) {
  if (typeof specifier !== 'string' || !specifier) return
  const normalized = specifier.replaceAll('\\', '/')
  const candidate = posix.normalize(posix.join(base, normalized))
  if (candidate && candidate !== '.' && candidate !== '..' && !candidate.startsWith('../') && !candidate.startsWith('/') && !/^[a-z]:/i.test(candidate)) return candidate
}

export function globCandidate(base, specifier) {
  if (typeof specifier !== 'string' || !specifier) return
  const normalized = specifier.replaceAll('\\', '/')
  const candidate = posix.normalize(posix.join(base, normalized))
  if (candidate && candidate !== '.' && candidate !== '..' && !candidate.startsWith('../') && !/^[a-z]:/i.test(candidate)) return candidate
}