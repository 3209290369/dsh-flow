import { normalizeSource, addEdge } from './common.js'

export function parseViteManifest(json, root, edges) {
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