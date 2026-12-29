import { isAbsolute, relative, resolve, sep } from 'node:path'
import { canonical, invalidate, memory, observe } from '../../engine.js'
import { isBlockedPath, containsSecretContent } from '../../sensitive.js'
import { filePattern } from '../../workflow-config.js'
import { resetBatchCapacity } from '../../read-batch.js'
import { resetReadCursors } from '../../progressive-read.js'

const recent = new WeakMap()
const leadingDotSlash = /^\.\//
const absoluteish = /^(?:[a-z]:|[/\\])/i

function readPath(agent, value) {
  const slashed = value.replaceAll('\\', '/').replace(leadingDotSlash, '')
  const cwd = agent?.session?.header?.cwd
  if (!cwd || !absoluteish.test(slashed)) return slashed
  try {
    const rel = relative(resolve(cwd), resolve(cwd, slashed))
    if (rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)) return rel.replaceAll('\\', '/')
  } catch {}
  return slashed
}

export function resetReads(agent, dir) {
  invalidate(agent, true)
  recent.delete(agent)
  resetBatchCapacity(agent)
  resetReadCursors(agent, dir)
}

// Task switches and focus changes only abort active cursors and adaptive
// hints; literal anchors remain valid while the conversation keeps old output.
export function resetFocusState(agent, dir) {
  invalidate(agent, true, { keepAnchors: true })
  recent.delete(agent)
  resetBatchCapacity(agent)
  resetReadCursors(agent, dir)
}

export function rememberReads(exec, result) {
  if (!exec.agent || exec.name !== 'read' || result.isError) return
  const path = typeof exec.arguments?.file_path === 'string' ? readPath(exec.agent, exec.arguments.file_path) : ''
  if (!path || !filePattern.test(path) || isBlockedPath(path)) return
  let content = '', first = true
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (item?.type !== 'text' || typeof item.text !== 'string') continue
      if (containsSecretContent(item.text)) return
      content += first ? item.text : '\n' + item.text
      first = false
    }
  }
  const rawOffset = exec.arguments?.offset
  const offset = rawOffset === undefined || rawOffset === null ? undefined : Number(rawOffset)
  const hit = observe(exec.agent, path, content, true, Number.isFinite(offset) ? offset : undefined)
  const now = Date.now()
  const old = recent.get(exec.agent)
  const paths = old && now - old.time < 2000 ? old.paths : []
  const merged = paths.includes(path) ? paths : [...paths, path]
  recent.set(exec.agent, { paths: merged.slice(-9), time: now })
  return hit
}

export function rememberTouch(exec, result) {
  if (!exec?.agent || result?.isError) return
  const raw = typeof exec.arguments?.file_path === 'string' ? exec.arguments.file_path
    : typeof exec.arguments?.path === 'string' ? exec.arguments.path : ''
  if (!raw) return
  const path = readPath(exec.agent, raw)
  if (!path || !filePattern.test(path) || isBlockedPath(path)) return
  const s = memory(exec.agent), p = canonical(path)
  if (!s.offered?.has(p)) return
  s.touched ??= new Set()
  s.touched.add(p)
}

export { recent }