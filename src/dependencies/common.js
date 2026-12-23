import { posix } from 'node:path'

export const sourceExtensions = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|mdx|py|pyi|go|rs|rb|php|java|kt|kts|scala|cs|swift|dart|c|h|cc|cpp|cxx|hpp|hh|lua|ex|exs|erl|hs|clj|sh|bash|sql|proto|graphql|gql)$/i
export const maxScanChars = Math.max(16000, Math.min(10000000, Number(process.env.DSH_FLOW_MAX_SCAN_CHARS) || 2000000))
export const maxDependencies = Math.max(24, Math.min(512, Number(process.env.DSH_FLOW_MAX_DEPENDENCIES) || 128))

const jsToken = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\*[\s\S]*?\*\/|\/\/[^\r\n]*)/g
const pythonToken = /("""|''')[\s\S]*?\1|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|#[^\r\n]*/g
const slashToken = /([`"'])(?:\\.|(?!\1)[\s\S])*\1|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g
const hashToken = /(["'`])(?:\\.|(?!\1)[^\\])*\1|#[^\r\n]*/g
const blankNonNewline = /[^\r\n]/g
const drivePath = /^[a-z]:/i

export function cleanJavaScript(code) {
  return code.replace(
    jsToken,
    (all, string, comment) => string ? (string.startsWith('`') ? string.replace(blankNonNewline, ' ') : string)
      : comment.replace(blankNonNewline, ' ')
  )
}

// Remove comments while keeping strings/templates, used only for static template-literal
// dynamic imports such as import(`./lazy.js`) / require(`./req.js`).
export function stripJsComments(code) {
  return code.replace(
    jsToken,
    (all, string, comment) => string ?? comment.replace(blankNonNewline, ' ')
  )
}

// Python strings (including triple-quoted docstrings) and comments are blanked out.
// Newlines are preserved so line-based scanning still sees statement boundaries.
export function cleanPython(code) {
  return code.replace(
    pythonToken,
    all => all.replace(blankNonNewline, ' ')
  )
}

export function cleanSlashComment(code) {
  return code.replace(
    slashToken,
    (all, quote) => quote ? all : all.replace(blankNonNewline, ' ')
  )
}

export function cleanHashComment(code) {
  return code.replace(
    hashToken,
    (all, quote) => quote ? all : ''
  )
}

export function relativeCandidate(base, specifier) {
  if (typeof specifier !== 'string' || !specifier) return
  const normalized = specifier.replaceAll('\\', '/')
  const candidate = posix.normalize(posix.join(base, normalized))
  if (candidate && candidate !== '.' && candidate !== '..' && !candidate.startsWith('../') && !candidate.startsWith('/') && !drivePath.test(candidate)) return candidate
}

export function globCandidate(base, specifier) {
  if (typeof specifier !== 'string' || !specifier) return
  const normalized = specifier.replaceAll('\\', '/')
  const candidate = posix.normalize(posix.join(base, normalized))
  if (candidate && candidate !== '.' && candidate !== '..' && !candidate.startsWith('../') && !drivePath.test(candidate)) return candidate
}