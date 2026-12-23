import { posix } from 'node:path'
import { maxScanChars, maxDependencies, sourceExtensions } from './common.js'
import { scanJavaScript } from './javascript.js'
import { scanPythonDependencies } from './python.js'
import { scanGoDependencies, scanRemainingDependencies } from './other.js'
import { scanRustDependencies } from './rust.js'

const javascriptSource = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|mdx)$/i
const pythonSource = /\.(?:py|pyi)$/i
const goSource = /\.go$/i
const rustSource = /\.rs$/i
const numberedLinePrefix = /^\d+: /gm

export function scanDependencies(path, text) {
  if (typeof path !== 'string' || !path) return []
  const p = path.replaceAll('\\', '/')
  let code = String(text ?? '').slice(0, maxScanChars)
  if (code.includes(': ')) code = code.replace(numberedLinePrefix, '')
  const deps = new Set()
  const add = value => { if (value && deps.size < maxDependencies) deps.add(value) }
  const base = posix.dirname(p)

  if (javascriptSource.test(p)) scanJavaScript(code, base, add)
  if (pythonSource.test(p)) scanPythonDependencies(p, code, base, add)
  if (goSource.test(p)) scanGoDependencies(p, code, base, add)
  if (rustSource.test(p)) scanRustDependencies(p, code, base, add)
  scanRemainingDependencies(p, code, base, add)

  return [...deps]
}

export function isSupportedSource(path) {
  return sourceExtensions.test(path)
}