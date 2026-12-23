import { normalizeSource, addEdge } from './common.js'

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

export function parseRollupManifest(json, root, edges) {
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
    const moduleList = Array.isArray(moduleGraph) ? moduleGraph : Array.isArray(moduleGraph.modules) ? moduleGraph.modules : null
    const moduleById = new Map()
    if (moduleList) {
      for (const module of moduleList) {
        if (module && typeof module === 'object' && module.id !== undefined) moduleById.set(module.id, module)
      }
    }
    const entries = moduleList
      ? moduleList.filter(m => m && typeof m === 'object').map(m => [m.id, m])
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
        const target = moduleList
          ? moduleById.get(dep)
          : (moduleGraph[dep] ?? moduleById.get(dep))
        const child = normalizeSource(target?.id ?? target?.src ?? dep, root)
        if (child && addEdge(edges, parent, child)) added++
      }
    }
  }
  return { recognized, added }
}