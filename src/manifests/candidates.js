import { readdir, stat } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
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
  const inspect = async path => {
    try {
      const info = await stat(path)
      if (!info.isFile() || info.size <= 0 || info.size > manifestLimit) return
      files.push({ path, size: info.size, mtimeMs: info.mtimeMs })
    } catch { /* Missing manifest is normal. */ }
  }
  const foldCase = process.platform === 'win32' || process.platform === 'darwin'
  const normalizeName = name => foldCase ? name.toLowerCase() : name
  const readNames = async dir => new Set((await readdir(dir)).map(normalizeName))
  let rootNames
  try {
    rootNames = await readNames(rootAbs)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return []
    await Promise.all([...known].map(inspect))
    files.sort((a, b) => a.path.localeCompare(b.path))
    return files
  }
  const listings = new Map([[rootAbs, rootNames]])
  const byDir = new Map()
  for (const path of known) {
    const top = relative(rootAbs, path).split(pathSeparators)[0]
    if (!rootNames.has(normalizeName(top))) continue
    const dir = dirname(path)
    let group = byDir.get(dir)
    if (!group) byDir.set(dir, group = [])
    group.push(path)
  }
  await Promise.all([...byDir].map(async ([dir, paths]) => {
    if (paths.length < 2) {
      await Promise.all(paths.map(inspect))
      return
    }
    let names = listings.get(dir)
    if (!names) {
      try {
        names = await readNames(dir)
        listings.set(dir, names)
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') await Promise.all(paths.map(inspect))
        return
      }
    }
    await Promise.all(paths.map(path => {
      if (names.has(normalizeName(basename(path)))) return inspect(path)
    }))
  }))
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