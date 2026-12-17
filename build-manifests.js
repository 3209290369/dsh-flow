import { readFile, stat } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const sourceExtensions = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|mdx|py|pyi|go|rs|rb|php|java|kt|kts|scala|cs|swift|dart|c|h|cc|cpp|cxx|hpp|hh|lua|ex|exs|erl|hs|clj|sh|bash|sql|proto|graphql|gql)$/i
const excluded = /(?:^|\/)(?:node_modules|vendor|dist|build|\.git|coverage|\.next)\//i
const manifestLimit = 32 * 1024 * 1024

const conventionalManifests = [
  'dist/.vite/manifest.json',
  'build/.vite/manifest.json',
  '.vite/manifest.json',
  'dist/manifest.json',
  'build/manifest.json',
  'manifest.json',
  'dist/rollup-manifest.json',
  'build/rollup-manifest.json',
  'rollup-manifest.json',
  '.rollup/manifest.json',
  'dist/build-manifest.json',
  'build/build-manifest.json',
  'build-manifest.json',
  'stats.json',
  'webpack-stats.json',
  'webpack.stats.json',
  'dist/stats.json',
  'build/stats.json',
  'dist/webpack-stats.json',
  'build/webpack-stats.json',
  '.webpack/stats.json',
  'stats/webpack.json',
  '.next/server/pages-manifest.json',
  '.next/server/app-paths-manifest.json',
  '.next/routes-manifest.json',
  'src/.next/server/pages-manifest.json',
  'src/.next/server/app-paths-manifest.json',
]

const cache = new Map()

export function clearBuildManifestCache() {
  cache.clear()
}

function normalizeRoot(root) {
  return resolve(root).replaceAll('\\', '/')
}

function normalizeSource(value, root) {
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
    if (!rel || rel.startsWith('..') || rel.split('/').includes('..')) continue
    if (excluded.test(rel)) continue
    if (!sourceExtensions.test(rel)) continue
    return rel
  }
  return null
}

function addEdge(edges, parent, child) {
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

function addPatternEdge(edges, parent, pattern) {
  if (!parent || !pattern) return false
  let children = edges.get(parent)
  if (!children) {
    children = []
    edges.set(parent, children)
  }
  if (children.includes(pattern)) return false
  children.push(pattern)
  return true
}

function parseViteManifest(json, root, edges) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return false
  const entries = Object.entries(json)
  if (!entries.length) return false
  const shaped = entries.some(([, entry]) => entry && typeof entry === 'object' &&
    ('file' in entry || 'src' in entry || 'imports' in entry || 'dynamicImports' in entry))
  if (!shaped) return false
  let added = 0
  for (const [key, entry] of entries) {
    if (!entry || typeof entry !== 'object') continue
    const parent = normalizeSource(entry.src ?? key, root)
    if (!parent) continue
    const deps = [
      ...(Array.isArray(entry.dynamicImports) ? entry.dynamicImports : []),
      ...(Array.isArray(entry.imports) ? entry.imports : []),
    ]
    for (const dep of deps) {
      if (typeof dep !== 'string') continue
      const target = json[dep]
      const child = normalizeSource(target?.src ?? dep, root)
      if (child && addEdge(edges, parent, child)) added++
    }
  }
  return added > 0 || shaped
}

function chunkList(json) {
  if (Array.isArray(json)) return json
  if (Array.isArray(json?.output)) return json.output
  if (Array.isArray(json?.chunks)) return json.chunks
  if (json?.chunks && typeof json.chunks === 'object') return Object.entries(json.chunks).map(([fileName, chunk]) => ({ fileName, ...chunk }))
  return null
}

function chunkModuleIds(chunk) {
  const source = chunk?.moduleIds ?? chunk?.modules
  if (Array.isArray(source)) {
    return source.flatMap(item => {
      if (typeof item === 'string') return [item]
      if (item && typeof item === 'object' && typeof item.id === 'string') return [item.id]
      return []
    })
  }
  if (source && typeof source === 'object') return Object.keys(source)
  return []
}

function parseRollupManifest(json, root, edges) {
  if (!json || typeof json !== 'object') return false
  let recognized = false
  let added = 0
  const chunks = chunkList(json)
  if (chunks?.length) {
    recognized = true
    const byName = new Map()
    const sourcesByChunk = new Map()
    for (const chunk of chunks) {
      if (!chunk || typeof chunk !== 'object') continue
      const names = [chunk.fileName, chunk.name].filter(x => typeof x === 'string' && x)
      for (const name of names) byName.set(name, chunk)
      const files = [...new Set(chunkModuleIds(chunk).map(id => normalizeSource(id, root)).filter(Boolean))]
      sourcesByChunk.set(chunk, files)
    }
    for (const chunk of chunks) {
      if (!chunk || typeof chunk !== 'object') continue
      const parentFiles = sourcesByChunk.get(chunk) ?? []
      if (!parentFiles.length) continue
      const deps = [
        ...(Array.isArray(chunk.dynamicImports) ? chunk.dynamicImports : []),
        ...(Array.isArray(chunk.imports) ? chunk.imports : []),
        ...(Array.isArray(chunk.implicitlyLoadedBefore) ? chunk.implicitlyLoadedBefore : []),
      ]
      for (const dep of deps) {
        if (typeof dep !== 'string') continue
        const target = byName.get(dep)
        if (!target) continue
        const childFiles = sourcesByChunk.get(target) ?? []
        for (const parent of parentFiles) {
          for (const child of childFiles) {
            if (addEdge(edges, parent, child)) added++
          }
        }
      }
    }
  }
  const moduleGraph = json.modules
  if (Array.isArray(moduleGraph) || (moduleGraph && typeof moduleGraph === 'object')) {
    recognized = true
    const entries = Array.isArray(moduleGraph)
      ? moduleGraph.filter(m => m && typeof m === 'object').map(m => [m.id, m])
      : Object.entries(moduleGraph)
    for (const [key, info] of entries) {
      if (!info || typeof info !== 'object') continue
      const parent = normalizeSource(info.id ?? key, root)
      if (!parent) continue
      const deps = [
        ...(Array.isArray(info.dynamicallyImportedIds) ? info.dynamicallyImportedIds : []),
        ...(Array.isArray(info.dynamicImports) ? info.dynamicImports : []),
        ...(Array.isArray(info.importedIds) ? info.importedIds : []),
        ...(Array.isArray(info.imports) ? info.imports : []),
      ]
      for (const dep of deps) {
        const target = moduleGraph[dep] ?? (Array.isArray(moduleGraph) ? moduleGraph.find(m => m?.id === dep) : undefined)
        const child = normalizeSource(target?.id ?? target?.src ?? dep, root)
        if (child && addEdge(edges, parent, child)) added++
      }
    }
  }
  return { recognized, added }
}

function collectWebpackModules(stats, out = []) {
  const modules = stats?.modules
  if (Array.isArray(modules)) {
    for (const module of modules) {
      if (!module || typeof module !== 'object') continue
      out.push(module)
      if (Array.isArray(module.modules)) collectWebpackModules({ modules: module.modules }, out)
    }
  } else if (modules && typeof modules === 'object') {
    for (const module of Object.values(modules)) {
      if (module && typeof module === 'object') out.push(module)
    }
  }
  if (Array.isArray(stats?.children)) {
    for (const child of stats.children) collectWebpackModules(child, out)
  }
  return out
}

function webpackModuleSource(module, root) {
  for (const key of ['nameForCondition', 'identifier', 'name', 'userRequest', 'resolvedModuleId', 'moduleId']) {
    const path = normalizeSource(module?.[key], root)
    if (path) return path
  }
  return null
}

function parseWebpackStats(json, root, edges) {
  if (!json || typeof json !== 'object') return false
  const modules = collectWebpackModules(json)
  if (!modules.length) return false
  const pathById = new Map()
  const sources = []
  for (const module of modules) {
    const source = webpackModuleSource(module, root)
    if (!source) continue
    sources.push(source)
    for (const key of ['id', 'identifier', 'name', 'nameForCondition', 'moduleId', 'resolvedModuleId']) {
      if (module[key] !== undefined && module[key] !== null) pathById.set(String(module[key]), source)
    }
  }
  if (!sources.length) return false
  let added = 0
  for (const module of modules) {
    const child = webpackModuleSource(module, root)
    if (!child) continue
    const reasons = Array.isArray(module.reasons) ? module.reasons : []
    const dynamic = reasons.filter(reason => /\bimport\s*\(|dynamic|async/i.test(String(reason?.type ?? '')))
    const staticReasons = reasons.filter(reason => !dynamic.includes(reason))
    for (const reason of [...dynamic, ...staticReasons]) {
      const keys = ['moduleIdentifier', 'resolvedModuleId', 'moduleId', 'moduleName']
      let parent = null
      for (const key of keys) {
        if (reason?.[key] === undefined || reason?.[key] === null) continue
        parent = pathById.get(String(reason[key])) ?? normalizeSource(reason[key], root) ?? null
        if (parent) break
      }
      if (parent && addEdge(edges, parent, child)) added++
    }
    for (const key of ['issuerName', 'issuer']) {
      const parent = normalizeSource(module?.[key], root)
      if (parent && addEdge(edges, parent, child)) added++
    }
  }
  return added > 0
}

function globEscapePath(path) {
  return /[*?[\]{}]/.test(path) ? null : path
}

function nextSourceGlobs(stems, { pagesRouter = false } = {}) {
  const extensions = pagesRouter ? ['tsx', 'ts', 'jsx', 'js', 'mdx'] : ['tsx', 'ts', 'jsx', 'js', 'mdx']
  const patterns = []
  for (const stem of stems) {
    if (!stem) continue
    for (const prefix of ['', 'src/']) {
      const files = extensions.map(extension => globEscapePath(`${prefix}${stem}.${extension}`)).filter(Boolean)
      if (files.length) patterns.push(`{${files.join(',')}}`)
      if (!pagesRouter) {
        const layouts = extensions.map(extension => globEscapePath(`${prefix}${stem.replace(/\/page$/, '/layout')}.${extension}`)).filter(Boolean)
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
  return normalized.replace(/\.(?:[cm]?js|jsx|tsx?|mdx)$/i, '')
}

function parseNextPagesManifest(json, root, routes) {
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

function parseNextAppPathsManifest(json, root, routes) {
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

function parseNextRoutesManifest(json, root, routes) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return false
  const entries = [...(Array.isArray(json.staticRoutes) ? json.staticRoutes : []), ...(Array.isArray(json.dynamicRoutes) ? json.dynamicRoutes : [])]
  let count = 0
  for (const entry of entries) {
    const route = typeof entry === 'string' ? entry : entry?.page
    if (typeof route !== 'string' || !route.startsWith('/') || route.startsWith('/_') || /[[\]*?{}]/.test(route)) continue
    const segment = route === '/' ? 'index' : route.replace(/^\/+/, '')
    const stems = [`pages/${segment}`, `app/${segment}/page`]
    const patterns = nextSourceGlobs(stems, { pagesRouter: true })
    addRoute(routes, route, patterns)
    if (patterns.length) count++
  }
  return count > 0
}

function parseAutoManifest(json, root, edges, routes) {
  if (!json || typeof json !== 'object') return false
  if (Array.isArray(json) || Array.isArray(json.output) || Array.isArray(json.chunks) || json.chunks) {
    const rollup = parseRollupManifest(json, root, edges)
    if (rollup.added > 0) return true
  }
  if (parseWebpackStats(json, root, edges)) return true
  if (parseViteManifest(json, root, edges)) return true
  if (parseNextPagesManifest(json, root, routes)) return true
  if (parseNextAppPathsManifest(json, root, routes)) return true
  return false
}

async function candidateFiles(root) {
  const rootAbs = resolve(root)
  const known = new Set(conventionalManifests.map(path => join(rootAbs, path)))
  const env = process.env.DSH_FLOW_BUILD_MANIFESTS
  if (typeof env === 'string' && env.trim()) {
    for (const raw of env.split(/[;,]/)) {
      const text = raw.trim()
      if (!text) continue
      const abs = resolve(rootAbs, text.replaceAll('\\', '/'))
      const rel = relative(rootAbs, abs)
      if (!rel || rel.startsWith('..') || rel.split(/[\\/]/).includes('..')) continue
      known.add(abs)
    }
  }
  const files = []
  for (const path of known) {
    try {
      const info = await stat(path)
      if (!info.isFile() || info.size <= 0 || info.size > manifestLimit) continue
      files.push({ path, size: info.size, mtimeMs: info.mtimeMs })
    } catch { /* Missing manifest is normal. */ }
  }
  files.sort((a, b) => a.path.localeCompare(b.path))
  return files
}

function manifestKind(path) {
  const rel = path.replaceAll('\\', '/').toLowerCase()
  if (/\/\.next\/(?:server\/)?(?:pages-manifest|app-paths-manifest|routes-manifest)\.json$/.test(rel)) return 'next'
  if (rel.endsWith('/.vite/manifest.json') || rel.endsWith('/manifest.json')) return 'vite'
  if (/rollup.*manifest|build-manifest\.json$/.test(rel)) return 'rollup'
  if (/(?:stats?|webpack[-.]stats|stats\/webpack)\.json$/.test(rel)) return 'webpack'
  return 'auto'
}

export async function loadBuildManifests(root) {
  if (!root || typeof root !== 'string') return { edges: new Map(), routes: new Map(), files: [], issues: [] }
  const rootAbs = resolve(root)
  const files = await candidateFiles(rootAbs)
  const env = process.env.DSH_FLOW_BUILD_MANIFESTS ?? ''
  const signature = `${env}|${files.map(file => `${file.path}:${file.mtimeMs}:${file.size}`).join('|')}`
  const cached = cache.get(rootAbs)
  if (cached?.signature === signature) return cached.value

  const edges = new Map()
  const routes = new Map()
  const issues = []
  for (const file of files) {
    try {
      const json = JSON.parse(await readFile(file.path, 'utf8'))
      const rel = relative(rootAbs, file.path).replaceAll('\\', '/').toLowerCase()
      if (rel.includes('.next/') && rel.endsWith('pages-manifest.json')) {
        parseNextPagesManifest(json, rootAbs, routes)
      } else if (rel.includes('.next/') && rel.endsWith('app-paths-manifest.json')) {
        parseNextAppPathsManifest(json, rootAbs, routes)
      } else if (rel.includes('.next/') && rel.endsWith('routes-manifest.json')) {
        parseNextRoutesManifest(json, rootAbs, routes)
      } else {
        const kind = manifestKind(file.path)
        if (kind === 'vite') {
          if (!parseViteManifest(json, rootAbs, edges)) {
            const rollup = parseRollupManifest(json, rootAbs, edges)
            if (!rollup.added) parseAutoManifest(json, rootAbs, edges, routes)
          }
        } else if (kind === 'rollup') {
          const rollup = parseRollupManifest(json, rootAbs, edges)
          if (!rollup.added) parseViteManifest(json, rootAbs, edges)
        } else if (kind === 'webpack') {
          parseWebpackStats(json, rootAbs, edges)
        } else {
          parseAutoManifest(json, rootAbs, edges, routes)
        }
      }
    } catch (error) {
      issues.push({ path: relative(rootAbs, file.path).replaceAll('\\', '/'), error: error?.message ?? String(error) })
    }
  }
  const value = {
    edges: new Map([...edges.entries()].map(([key, children]) => [key, [...new Set(children)]])),
    routes: new Map([...routes.entries()].map(([key, patterns]) => [key, [...new Set(patterns)]])),
    files: files.map(file => relative(rootAbs, file.path).replaceAll('\\', '/')),
    issues,
  }
  cache.set(rootAbs, { signature, value })
  return value
}

export function matchBuildRoutes(routes, text) {
  if (!(routes instanceof Map) || typeof text !== 'string' || !text) return []
  const hits = []
  for (const [route, patterns] of routes) {
    if (typeof route !== 'string' || route.length < 2) continue
    const escaped = route.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const boundary = new RegExp(`(?:^|[\\s\`"'(（:：,，])${escaped}(?=$|[\\s\`"')）:：,，。！？?!])`, 'u')
    if (!boundary.test(text)) continue
    for (const pattern of patterns) {
      if (!hits.includes(pattern)) hits.push(pattern)
      if (hits.length >= 16) return hits
    }
  }
  return hits
}