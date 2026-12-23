import { normalizeSource, addEdge } from './common.js'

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

export function parseWebpackStats(json, root, edges) {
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