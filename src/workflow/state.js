import { invalidate, observe } from '../../engine.js'
import { isBlockedPath, containsSecretContent } from '../../sensitive.js'
import { filePattern } from '../../workflow-config.js'
import { resetBatchCapacity } from '../../read-batch.js'
import { resetReadCursors } from '../../progressive-read.js'

const recent = new WeakMap()
const leadingDotSlash = /^\.\//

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
  const path = exec.arguments?.file_path?.replaceAll('\\', '/').replace(leadingDotSlash, '')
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
  const hit = observe(exec.agent, path, content)
  const now = Date.now()
  const old = recent.get(exec.agent)
  const paths = old && now - old.time < 2000 ? old.paths : []
  const merged = paths.includes(path) ? paths : [...paths, path]
  recent.set(exec.agent, { paths: merged.slice(-9), time: now })
  return hit
}

export { recent }