import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { traceRootDir } from './runtime-trace-core.mjs'

let traceBase = join(homedir(), '.dsh', 'plugin-data', 'dsh-flow', 'runtime-traces')
let active = 0
let savedEnvironment
const activeReleases = new Set()
const trackedKeys = ['NODE_OPTIONS', 'DSH_FLOW_TRACE_BASE', 'DSH_FLOW_TRACE_ROOT', 'PYTHONPATH', 'RUBYLIB', 'RUBYOPT', 'PHP_INI_SCAN_DIR']
const hookDir = fileURLToPath(new URL('./runtime-trace/', import.meta.url))
const hookUrl = pathToFileURL(fileURLToPath(new URL('./runtime-trace-hook.mjs', import.meta.url))).href
const pythonHookDir = join(hookDir, 'python')
const rubyHookDir = join(hookDir, 'ruby')
const phpHookFile = join(hookDir, 'php', 'runtime-trace-php.php')
const shellTools = new Set(['bash', 'pwsh', 'powershell', 'sh', 'zsh', 'cmd', 'shell'])

export function configureRuntimeTrace(pluginDataDir) {
  if (typeof pluginDataDir === 'string' && pluginDataDir) traceBase = join(pluginDataDir, 'runtime-traces')
}

export function isTracedShellTool(name) {
  return typeof name === 'string' && shellTools.has(name)
}

function restoreEnvironment() {
  for (const key of trackedKeys) {
    const value = savedEnvironment?.[key]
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
  if (current.split(/\s+/).includes(option)) return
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

export function enterRuntimeTraceEnvironment(root) {
  if (active === 0) {
    savedEnvironment = {}
    for (const key of trackedKeys) savedEnvironment[key] = process.env[key]
    const flag = `--import=${hookUrl}`
    const current = process.env.NODE_OPTIONS ?? ''
    if (!current.includes(flag)) process.env.NODE_OPTIONS = current ? `${current} ${flag}` : flag
    process.env.DSH_FLOW_TRACE_BASE = traceBase
    if (root) process.env.DSH_FLOW_TRACE_ROOT = root
    else delete process.env.DSH_FLOW_TRACE_ROOT
    prependPathValue('PYTHONPATH', pythonHookDir)
    prependPathValue('RUBYLIB', rubyHookDir)
    appendOption('RUBYOPT', '-rdsh_flow_runtime_trace')
    const phpConfigDir = ensurePhpHookConfig()
    if (phpConfigDir) prependPathValue('PHP_INI_SCAN_DIR', phpConfigDir)
  } else if (root && !process.env.DSH_FLOW_TRACE_ROOT) {
    process.env.DSH_FLOW_TRACE_ROOT = root
  }
  active++
  let released = false
  let timer
  const release = () => {
    if (released) return
    released = true
    activeReleases.delete(release)
    if (timer) clearTimeout(timer)
    active--
    if (active <= 0) {
      active = 0
      restoreEnvironment()
    }
  }
  activeReleases.add(release)
  timer = setTimeout(release, 10 * 60 * 1000)
  timer.unref?.()
  return release
}

/** Restore injected interpreter environment immediately, e.g. on plugin dispose. */
export function releaseAllRuntimeTraceEnvironments() {
  for (const release of [...activeReleases]) release()
  activeReleases.clear()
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
  const pairs = new Map()
  for (const file of files.filter(name => name.endsWith('.jsonl')).sort().reverse().slice(0, 64)) {
    let raw
    try { raw = await readFile(join(dir, file), 'utf8') } catch { continue }
    for (const line of raw.split(/\r?\n/)) {
      if (!line) continue
      try {
        const record = JSON.parse(line)
        if (typeof record?.p !== 'string' || typeof record?.c !== 'string' || record.p === record.c) continue
        let children = pairs.get(record.p)
        if (!children) {
          children = new Set()
          pairs.set(record.p, children)
        }
        if (children.size < 64) children.add(record.c)
      } catch { /* Ignore malformed or partially written trace lines. */ }
    }
  }
  return pairs
}