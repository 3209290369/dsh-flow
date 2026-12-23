import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { ANALYZER_VERSION, maxScanChars, maxDependencies } from './sources.js'
import { pythonDependencies, typescriptDependencies, goDependencies, rustDependencies } from './runners.js'

const PREFIX_CHUNK_BYTES = 64 * 1024
const pythonExtension = /\.py$/i
const typescriptExtension = /\.(?:[cm]?[jt]sx?|vue)$/i
const goExtension = /\.go$/i
const rustExtension = /\.rs$/i
const leadingDotSlash = /^\.\//

async function readTextPrefix(file, maxChars) {
  const handle = await open(file, 'r')
  try {
    const limit = Math.max(1, maxChars * 4)
    const chunks = []
    let total = 0
    while (total < limit) {
      const size = Math.min(PREFIX_CHUNK_BYTES, limit - total)
      const buffer = Buffer.allocUnsafe(size)
      const { bytesRead } = await handle.read(buffer, 0, size, total)
      if (!bytesRead) break
      chunks.push(buffer.subarray(0, bytesRead))
      total += bytesRead
    }
    return Buffer.concat(chunks, total).toString('utf8').slice(0, maxChars)
  } finally {
    await handle.close()
  }
}

function workspacePath(agent, path) {
  const cwd = agent?.session?.header?.cwd
  if (typeof cwd !== 'string' || !cwd.trim() || typeof path !== 'string' || !path) return undefined
  const root = resolve(cwd), target = resolve(root, path), rel = relative(root, target)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
  return target
}

export async function analyzeDependencies(tools, exec, path, state, text = '') {
  if (!tools?.execute || !state) return []
  let input = String(text ?? '')
  if (!input && exec.agent?.session?.header?.cwd) {
    const file = workspacePath(exec.agent, path)
    if (file) {
      try { input = await readTextPrefix(file, maxScanChars) } catch {}
    }
  }
  const fingerprint = createHash('sha256').update(`${ANALYZER_VERSION}\0${input}`).digest('hex')
  const cached = state.analyzerCache?.get(path)
  if (cached?.epoch === state.epoch && cached.fingerprint === fingerprint) return cached.paths
  const signal = exec.signal
  let paths = [], unavailable = false
  state.analyzerStatus ??= new Map()
  try {
    if (pythonExtension.test(path)) paths = await pythonDependencies(tools, exec, path, signal)
    else if (typescriptExtension.test(path)) paths = await typescriptDependencies(tools, exec, path, signal)
    else if (goExtension.test(path)) paths = await goDependencies(tools, exec, path, signal)
    else if (rustExtension.test(path)) paths = await rustDependencies(tools, exec, path, signal)
  } catch (error) {
    if (signal?.aborted) throw error
    unavailable = true
    paths = []
    state.analyzerStatus.set(path, { status: 'unavailable', message: error?.message ?? 'analyzer failed' })
  }
  const current = String(path).replaceAll('\\', '/').replace(leadingDotSlash, '')
  paths = [...new Set(paths)].filter(item => item && item !== current).slice(0, maxDependencies)
  if (!unavailable) state.analyzerStatus.set(path, { status: paths.length ? 'ok' : 'empty', count: paths.length })
  if (state.analyzerStatus.size > 64) state.analyzerStatus.delete(state.analyzerStatus.keys().next().value)
  if (!unavailable) {
    state.analyzerCache ??= new Map()
    state.analyzerCache.set(path, { epoch: state.epoch, fingerprint, paths })
    if (state.analyzerCache.size > 64) state.analyzerCache.delete(state.analyzerCache.keys().next().value)
  }
  return paths
}