import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { traceRootDir } from './runtime-trace-core.mjs'

const defaultTraceBase = join(homedir(), '.dsh', 'plugin-data', 'dsh-flow', 'runtime-traces')
let traceBase = defaultTraceBase
let active = 0
let savedEnvironment
const activeReleases = new Set()
const activeRoots = new Map()
const trackedKeys = ['NODE_OPTIONS', 'DSH_FLOW_TRACE_BASE', 'DSH_FLOW_TRACE_ROOTS', 'DSH_FLOW_TRACE_ROOT', 'PYTHONPATH', 'RUBYLIB', 'RUBYOPT', 'PHP_INI_SCAN_DIR']
const hookDir = fileURLToPath(new URL('./runtime-trace/', import.meta.url))
const hookUrl = pathToFileURL(fileURLToPath(new URL('./runtime-trace-hook.mjs', import.meta.url))).href
const pythonHookDir = join(hookDir, 'python')
const rubyHookDir = join(hookDir, 'ruby')
const phpHookFile = join(hookDir, 'php', 'runtime-trace-php.php')
const shellTools = new Set(['bash', 'pwsh', 'powershell', 'sh', 'zsh', 'cmd', 'shell'])
const optionSplit = /\s+/
const lineBreak = /\r?\n/

export function configureRuntimeTrace(pluginDataDir) {
  traceBase = typeof pluginDataDir === 'string' && pluginDataDir ? join(pluginDataDir, 'runtime-traces') : defaultTraceBase
}

export function isTracedShellTool(name) {
  return typeof name === 'string' && shellTools.has(name)
}

function restoreEnvironment() {
  if (!savedEnvironment) return
  for (const key of trackedKeys) {
    const value = savedEnvironment[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnvironment = undefined
}

function prependPathValue(key, entry) {
  if (!entry) return
  const current = process.env[key] ?? ''
  const values = current.split(delimiter).filter(Boolean)
  if (values.includes(entry)) return
  process.env[key] = current ? `${entry}${delimiter}${current}` : entry
}

function appendOption(key, option) {
  const current = process.env[key] ?? ''
  if (current.split(optionSplit).includes(option)) return
  process.env[key] = current ? `${current} ${option}` : option
}

function ensurePhpHookConfig() {
  try {
    const dir = join(traceBase, 'hook-config')
    const file = join(dir, 'php.ini')
    const prepend = phpHookFile.replaceAll('\\', '/')
    const content = `auto_prepend_file="${prepend}"\n`
    mkdirSync(dir, { recursive: true })
    if (!existsSync(file) || readFileSync(file, 'utf8') !== content) writeFileSync(file, content, 'utf8')
    return dir
  } catch {
    return null
  }
}

function applyActiveRoot() {
  const values = [...activeRoots.values()]
  const latest = values.at(-1)
  if (latest) {
    process.env.DSH_FLOW_TRACE_ROOT = latest
    const roots = [...new Set(values.filter(root => typeof root === 'string' && root))]
    if (roots.length > 1) process.env.DSH_FLOW_TRACE_ROOTS = JSON.stringify(roots)
    else delete process.env.DSH_FLOW_TRACE_ROOTS
  } else {
    delete process.env.DSH_FLOW_TRACE_ROOT
    delete process.env.DSH_FLOW_TRACE_ROOTS
  }
}

export function enterRuntimeTraceEnvironment(root) {
  if (active === 0) {
    savedEnvironment = {}
    for (const key of trackedKeys) savedEnvironment[key] = process.env[key]
    const flag = `--import=${hookUrl}`
    const current = process.env.NODE_OPTIONS ?? ''
    if (!current.includes(flag)) process.env.NODE_OPTIONS = current ? `${current} ${flag}` : flag
    process.env.DSH_FLOW_TRACE_BASE = traceBase
    prependPathValue('PYTHONPATH', pythonHookDir)
    prependPathValue('RUBYLIB', rubyHookDir)
    appendOption('RUBYOPT', '-rdsh_flow_runtime_trace')
    const phpConfigDir = ensurePhpHookConfig()
    if (phpConfigDir) prependPathValue('PHP_INI_SCAN_DIR', phpConfigDir)
  }
  active++
  let released = false
  let timer
  const release = () => {
    if (released) return
    released = true
    activeReleases.delete(release)
    activeRoots.delete(release)
    if (timer) clearTimeout(timer)
    active--
    if (active <= 0) {
      active = 0
      restoreEnvironment()
    } else {
      applyActiveRoot()
    }
  }
  activeReleases.add(release)
  activeRoots.set(release, typeof root === 'string' && root ? root : undefined)
  applyActiveRoot()
  timer = setTimeout(release, 10 * 60 * 1000)
  timer.unref?.()
  return release
}

/** Restore injected interpreter environment immediately, e.g. on plugin dispose. */
export function releaseAllRuntimeTraceEnvironments() {
  for (const release of [...activeReleases]) release()
  activeReleases.clear()
  activeRoots.clear()
  active = 0
  restoreEnvironment()
}

export async function withRuntimeTraceEnvironment(run, root) {
  const release = enterRuntimeTraceEnvironment(root)
  try {
    return await run()
  } finally {
    release()
  }
}

export async function loadRuntimeTrace(baseDir, cwd) {
  if (!baseDir || !cwd) return new Map()
  const dir = traceRootDir(baseDir, cwd)
  let files
  try { files = await readdir(dir) } catch { return new Map() }
  const entries = (await Promise.all(files.filter(name => name.endsWith('.jsonl')).map(async name => {
    try {
      const info = await stat(join(dir, name))
      return info.isFile() ? { name, mtimeMs: info.mtimeMs } : null
    } catch { return null }
  }))).filter(Boolean)
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000
  await Promise.all(entries.filter(entry => entry.mtimeMs < cutoff).map(entry => rm(join(dir, entry.name), { force: true }).catch(() => {})))
  const pairs = new Map()
  for (const { name: file } of entries.filter(entry => entry.mtimeMs >= cutoff).sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name)).slice(0, 64)) {
    let raw
    try { raw = await readFile(join(dir, file), 'utf8') } catch { continue }
    for (const line of raw.split(lineBreak).slice(0, 20000)) {
      if (!line) continue
      try {
        const record = JSON.parse(line)
        if (typeof record?.p !== 'string' || typeof record?.c !== 'string' || record.p === record.c) continue
        let children = pairs.get(record.p)
        if (!children) {
          if (pairs.size >= 4096) continue
          children = new Set()
          pairs.set(record.p, children)
        }
        if (children.size < 64) children.add(record.c)
      } catch { /* Ignore malformed or partially written trace lines. */ }
    }
  }
  return pairs
}