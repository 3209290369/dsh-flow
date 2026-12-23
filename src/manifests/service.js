import { readFile } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { candidateFiles, manifestKind } from './candidates.js'
import { parseViteManifest } from './vite.js'
import { parseRollupManifest } from './rollup.js'
import { parseWebpackStats } from './webpack.js'
import { parseNextPagesManifest, parseNextAppPathsManifest, parseNextRoutesManifest } from './next.js'

const cache = new Map()
const routeBoundaryCache = new Map()
const regexEscape = /[.*+?^${}()|[\]\\]/g

function routeBoundary(route) {
  let boundary = routeBoundaryCache.get(route)
  if (!boundary) {
    const escaped = route.replace(regexEscape, '\\$&')
    boundary = new RegExp(`(?:^|[\\s\`"'(（:：,，])${escaped}(?=$|[\\s\`"')）:：,，。！？?!])`, 'u')
    if (routeBoundaryCache.size >= 256) routeBoundaryCache.delete(routeBoundaryCache.keys().next().value)
    routeBoundaryCache.set(route, boundary)
  }
  return boundary
}

export function clearBuildManifestCache() {
  cache.clear()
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
  while (cache.size > 32) cache.delete(cache.keys().next().value)
  return value
}

export function matchBuildRoutes(routes, text) {
  if (!(routes instanceof Map) || typeof text !== 'string' || !text) return []
  const hits = []
  for (const [route, patterns] of routes) {
    if (typeof route !== 'string' || route.length < 2) continue
    if (!routeBoundary(route).test(text)) continue
    for (const pattern of patterns) {
      if (!hits.includes(pattern)) hits.push(pattern)
      if (hits.length >= 16) return hits
    }
  }
  return hits
}