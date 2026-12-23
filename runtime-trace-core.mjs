import { createHash } from 'node:crypto'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isBlockedPath } from './sensitive.js'

const traceExtensions = /\.(?:txt|md|mdx|csv|tsv|json|jsonc|js|ts|py|pyi|jsx|tsx|mjs|cjs|vue|svelte|astro|css|scss|sass|less|html|xml|yaml|yml|toml|ini|log|go|rs|rb|php|java|kt|kts|scala|cs|swift|dart|c|h|cc|cpp|cxx|hpp|hh|lua|ex|exs|erl|hs|clj|sh|bash|sql|proto|graphql|gql)$/i

export function normalizeTraceRoot(root) {
  return resolve(root).replaceAll('\\', '/')
}

export function traceRootDir(baseDir, root) {
  const digest = createHash('sha256').update(normalizeTraceRoot(root)).digest('hex')
  return join(resolve(baseDir), digest)
}

export function selectTraceRoot(rootsValue, fallback, cwd = process.cwd()) {
  const roots = []
  if (typeof rootsValue === 'string' && rootsValue) {
    try {
      const parsed = JSON.parse(rootsValue)
      if (Array.isArray(parsed)) for (const item of parsed) if (typeof item === 'string' && item) roots.push(item)
    } catch { /* Ignore malformed candidate lists. */ }
  }
  if (typeof fallback === 'string' && fallback) roots.push(fallback)
  const unique = [...new Set(roots)]
  if (!unique.length) return typeof fallback === 'string' && fallback ? fallback : cwd
  const cwdAbs = resolve(cwd || '.')
  let best
  for (const root of unique) {
    const rootAbs = resolve(root)
    const rel = relative(rootAbs, cwdAbs)
    if (rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))) {
      if (!best || rootAbs.length > best.length) best = rootAbs
    }
  }
  return best ?? unique.at(-1)
}

export function normalizeTracePath(root, file) {
  if (!root || !file) return
  const rootAbs = resolve(root)
  const fileAbs = resolve(String(file))
  const rel = relative(rootAbs, fileAbs)
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('..' + sep) || rel.split(sep).includes('..')) return
  const normalized = rel.split(sep).join('/')
  if (/(?:^|\/)(?:node_modules|vendor|dist|build|\.git|coverage)\//i.test(normalized)) return
  if (isBlockedPath(normalized)) return
  if (!traceExtensions.test(normalized)) return
  return normalized
}