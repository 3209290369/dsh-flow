import { normalizeSource, addEdge } from './common.js'

const sourceKeys = ['nameForCondition', 'identifier', 'name', 'userRequest', 'resolvedModuleId', 'moduleId']
const moduleIdKeys = ['id', 'identifier', 'name', 'nameForCondition', 'moduleId', 'resolvedModuleId']
const reasonKeys = ['moduleIdentifier', 'resolvedModuleId', 'moduleId', 'moduleName']
const issuerKeys = ['issuerName', 'issuer']
const dynamicReason = /\bimport\s*\(|dynamic|async/i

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
  for (const key of sourceKeys) {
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
  const located = []
  for (const module of modules) {
    const source = webpackModuleSource(module, root)
    if (!source) continue
    located.push({ module, source })
    for (const key of moduleIdKeys) {
      if (module[key] !== undefined && module[key] !== null) pathById.set(String(module[key]), source)
    }
  }
  if (!located.length) return false
  let added = 0
  for (const { module, source: child } of located) {
    const reasons = Array.isArray(module.reasons) ? module.reasons : []
    const dynamicReasons = [], staticReasons = []
    for (const reason of reasons) {
      if (dynamicReason.test(String(reason?.type ?? ''))) dynamicReasons.push(reason)
      else staticReasons.push(reason)
    }
    for (const group of [dynamicReasons, staticReasons]) {
      for (const reason of group) {
        let parent = null
        for (const key of reasonKeys) {
          if (reason?.[key] === undefined || reason?.[key] === null) continue
          parent = pathById.get(String(reason[key])) ?? normalizeSource(reason[key], root) ?? null
          if (parent) break
        }
        if (parent && addEdge(edges, parent, child)) added++
      }
    }
    for (const key of issuerKeys) {
      const parent = normalizeSource(module?.[key], root)
      if (parent && addEdge(edges, parent, child)) added++
    }
  }
  return added > 0
}