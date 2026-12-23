import * as NodeModule from 'node:module'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeTracePath, selectTraceRoot, traceRootDir } from './runtime-trace-core.mjs'

const base = process.env.DSH_FLOW_TRACE_BASE
if (base) {
  const root = selectTraceRoot(process.env.DSH_FLOW_TRACE_ROOTS, process.env.DSH_FLOW_TRACE_ROOT, process.cwd())
  const traceDir = traceRootDir(base, root)
  const traceFile = join(traceDir, `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`)
  const pending = new Set()
  let closed = false
  let written = 0
  const flush = () => {
    if (!pending.size) return
    const lines = []
    for (const line of pending) {
      pending.delete(line)
      lines.push(line)
    }
    try {
      mkdirSync(traceDir, { recursive: true })
      appendFileSync(traceFile, `${lines.join('\n')}\n`)
      written += lines.length
    } catch { /* Tracing is best-effort and never affects the traced process. */ }
  }
  const record = (parent, resolved) => {
    if (closed) return
    try {
      const p = normalizeTracePath(root, parent)
      const c = normalizeTracePath(root, resolved)
      if (!p || !c || p === c) return
      pending.add(JSON.stringify({ p, c }))
      if (written + pending.size >= 10000) closed = true
      if (pending.size >= 50) flush()
    } catch { /* Ignore unreadable or unusual module URLs. */ }
  }

  process.once('exit', flush)
  process.once('beforeExit', flush)

  const filePath = url => {
    if (!url || typeof url !== 'string') return
    if (!url.startsWith('file:')) return
    try { return fileURLToPath(url) } catch { return }
  }

  try {
    const Module = NodeModule.default ?? NodeModule
    const original = Module?._resolveFilename
    if (typeof original === 'function') {
      Module._resolveFilename = function (request, parent, ...rest) {
        const resolved = original.call(this, request, parent, ...rest)
        try { record(parent?.filename, resolved) } catch { /* ignore */ }
        return resolved
      }
    }
  } catch { /* CommonJS hook is optional. */ }

  try {
    if (typeof NodeModule.registerHooks === 'function') {
      NodeModule.registerHooks({
        resolve(specifier, context, nextResolve) {
          const result = nextResolve(specifier, context)
          try {
            record(filePath(context?.parentURL), filePath(result?.url))
          } catch { /* ignore */ }
          return result
        }
      })
    }
  } catch { /* ESM hook is optional. */ }
}