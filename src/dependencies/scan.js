import { posix } from 'node:path'
import { maxScanChars, maxDependencies, sourceExtensions } from './common.js'
import { scanJavaScript } from './javascript.js'
import { scanPythonDependencies } from './python.js'
import { scanGoDependencies, scanRemainingDependencies } from './other.js'
import { scanRustDependencies } from './rust.js'

export function scanDependencies(path, text) {
  if (typeof path !== 'string' || !path) return []
  const p = path.replaceAll('\\', '/')
  const code = String(text ?? '').slice(0, maxScanChars).replace(/^\d+: /gm, '')
  const deps = new Set()
  const add = value => { if (value && deps.size < maxDependencies) deps.add(value) }
  const base = posix.dirname(p)

  if (/\.(?:[cm]?[jt]sx?|vue|svelte|astro|mdx)$/i.test(p)) scanJavaScript(code, base, add)
  if (/\.(?:py|pyi)$/i.test(p)) scanPythonDependencies(p, code, base, add)
  if (/\.go$/i.test(p)) scanGoDependencies(p, code, base, add)
  if (/\.rs$/i.test(p)) scanRustDependencies(p, code, base, add)
  scanRemainingDependencies(p, code, base, add)

  return [...deps]
}

export function isSupportedSource(path) {
  return sourceExtensions.test(path)
}