import { normalizeSource } from './common.js'

const globChars = /[*?[\]{}]/
const pageSuffix = /\/page$/
const compiledExtension = /\.(?:[cm]?js|jsx|tsx?|mdx)$/i
const dynamicSegment = /[[\]*?{}]/
const leadingSlashes = /^\/+/
const sourceExtensions = ['tsx', 'ts', 'jsx', 'js', 'mdx']
const sourcePrefixes = ['', 'src/']

function globEscapePath(path) {
  return globChars.test(path) ? null : path
}

function nextSourceGlobs(stems, { pagesRouter = false } = {}) {
  const patterns = []
  for (const stem of stems) {
    if (!stem) continue
    for (const prefix of sourcePrefixes) {
      const files = sourceExtensions.map(extension => globEscapePath(`${prefix}${stem}.${extension}`)).filter(Boolean)
      if (files.length) patterns.push(`{${files.join(',')}}`)
      if (!pagesRouter) {
        const layouts = sourceExtensions.map(extension => globEscapePath(`${prefix}${stem.replace(pageSuffix, '/layout')}.${extension}`)).filter(Boolean)
        if (layouts.length && stem.endsWith('/page')) patterns.push(`{${layouts.join(',')}}`)
      }
    }
  }
  return [...new Set(patterns)]
}

function addRoute(routes, route, patterns) {
  if (typeof route !== 'string' || !route.startsWith('/') || !patterns?.length) return
  let existing = routes.get(route)
  if (!existing) {
    existing = []
    routes.set(route, existing)
  }
  for (const pattern of patterns) if (!existing.includes(pattern)) existing.push(pattern)
}

function nextCompiledStem(compiled, root) {
  const normalized = normalizeSource(compiled, root)
  if (!normalized) return null
  return normalized.replace(compiledExtension, '')
}

export function parseNextPagesManifest(json, root, routes) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return false
  let count = 0
  for (const [route, compiled] of Object.entries(json)) {
    if (typeof compiled !== 'string' || route.startsWith('/_')) continue
    const stem = nextCompiledStem(compiled, root)
    if (!stem) continue
    const patterns = nextSourceGlobs([stem], { pagesRouter: true })
    addRoute(routes, route, patterns)
    if (patterns.length) count++
  }
  return count > 0
}

export function parseNextAppPathsManifest(json, root, routes) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return false
  let count = 0
  for (const [route, compiled] of Object.entries(json)) {
    if (typeof compiled !== 'string' || route.startsWith('/_')) continue
    const stem = nextCompiledStem(compiled, root)
    if (!stem) continue
    const patterns = nextSourceGlobs([stem])
    addRoute(routes, route, patterns)
    let friendly = route
    if (friendly === '/page') friendly = '/'
    else if (friendly.endsWith('/page')) friendly = friendly.slice(0, -5) || '/'
    if (friendly !== route) addRoute(routes, friendly, patterns)
    if (patterns.length) count++
  }
  return count > 0
}

export function parseNextRoutesManifest(json, root, routes) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return false
  const entries = [...(Array.isArray(json.staticRoutes) ? json.staticRoutes : []), ...(Array.isArray(json.dynamicRoutes) ? json.dynamicRoutes : [])]
  let count = 0
  for (const entry of entries) {
    const route = typeof entry === 'string' ? entry : entry?.page
    if (typeof route !== 'string' || !route.startsWith('/') || route.startsWith('/_') || dynamicSegment.test(route)) continue
    const segment = route === '/' ? 'index' : route.replace(leadingSlashes, '')
    const stems = route === '/' ? ['pages/index', 'app/page'] : [`pages/${segment}`, `app/${segment}/page`]
    const patterns = nextSourceGlobs(stems, { pagesRouter: true })
    addRoute(routes, route, patterns)
    if (patterns.length) count++
  }
  return count > 0
}