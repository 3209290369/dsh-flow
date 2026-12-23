import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const sourceExtensions = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|mdx|py|pyi|go|rs|rb|php|java|kt|kts|scala|cs|swift|dart|c|h|cc|cpp|cxx|hpp|hh|lua|ex|exs|erl|hs|clj|sh|bash|sql|proto|graphql|gql)$/i
const excluded = /(?:^|\/)(?:node_modules|vendor|dist|build|\.git|coverage|\.next)\//i
export const manifestLimit = 32 * 1024 * 1024

function normalizeRoot(root) {
  return resolve(root).replaceAll('\\', '/')
}

export function normalizeSource(value, root) {
  const variants = [value]
  const raw = String(value ?? '').trim().replaceAll('\\', '/')
  if (raw.includes('!')) variants.push(...raw.split('!').reverse())
  if (raw.includes('|')) variants.push(raw.split('|').pop())
  const rootNorm = normalizeRoot(root)
  for (let candidate of variants) {
    let text = String(candidate ?? '').trim().replaceAll('\\', '/')
    if (!text || text.startsWith('\0')) continue
    if (text.startsWith('file://')) {
      try { text = fileURLToPath(text).replaceAll('\\', '/') } catch { continue }
    }
    if (text.startsWith('webpack://')) {
      text = text.replace(/^webpack:\/\/[^/]*\//, '')
    }
    const query = text.search(/[?#]/)
    if (query >= 0) text = text.slice(0, query)
    text = text.replace(/^\.\//, '')
    if (/^\/[A-Za-z]:\//.test(text)) text = text.slice(1)
    let rel
    if (/^[A-Za-z]:\//.test(text) || text.startsWith('/')) {
      if (!text.toLowerCase().startsWith(`${rootNorm.toLowerCase()}/`)) continue
      rel = text.slice(rootNorm.length + 1)
    } else {
      rel = text
    }
    rel = rel.replace(/^\.\//, '')
    if (!rel || rel === '..' || rel.startsWith('../') || rel.split('/').includes('..')) continue
    if (excluded.test(rel)) continue
    if (!sourceExtensions.test(rel)) continue
    return rel
  }
  return null
}

export function addEdge(edges, parent, child) {
  if (!parent || !child || parent === child) return false
  let children = edges.get(parent)
  if (!children) {
    children = []
    edges.set(parent, children)
  }
  if (children.includes(child)) return false
  children.push(child)
  return true
}