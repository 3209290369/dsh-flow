import { stat } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { manifestLimit } from './common.js'

const envSeparators = /[;,]/ 
const pathSeparators = /[\\/]/
const nextManifest = /\/\.next\/(?:server\/)?(?:pages-manifest|app-paths-manifest|routes-manifest)\.json$/
const rollupManifest = /rollup.*manifest|build-manifest\.json$/
const webpackManifest = /(?:stats?|webpack[-.]stats|stats\/webpack)\.json$/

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

export async function candidateFiles(root) {
  const rootAbs = resolve(root)
  const known = new Set(conventionalManifests.map(path => join(rootAbs, path)))
  const env = process.env.DSH_FLOW_BUILD_MANIFESTS
  if (typeof env === 'string' && env.trim()) {
    for (const raw of env.split(envSeparators)) {
      const text = raw.trim()
      if (!text) continue
      const abs = resolve(rootAbs, text.replaceAll('\\', '/'))
      const rel = relative(rootAbs, abs)
      if (!rel || rel === '..' || rel.startsWith('..' + sep) || rel.split(pathSeparators).includes('..')) continue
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

export function manifestKind(path) {
  const rel = path.replaceAll('\\', '/').toLowerCase()
  if (nextManifest.test(rel)) return 'next'
  if (rel.endsWith('/.vite/manifest.json') || rel.endsWith('/manifest.json')) return 'vite'
  if (rollupManifest.test(rel)) return 'rollup'
  if (webpackManifest.test(rel)) return 'webpack'
  return 'auto'
}