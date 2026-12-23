import { invalidate, observe } from '../../engine.js'
import { isBlockedPath, containsSecretContent } from '../../sensitive.js'
import { filePattern } from '../../workflow-config.js'
import { resetBatchCapacity } from '../../read-batch.js'
import { resetReadCursors } from '../../progressive-read.js'

const recent = new WeakMap()

export function resetReads(agent) {
  invalidate(agent, true)
  recent.delete(agent)
  resetBatchCapacity(agent)
  resetReadCursors(agent)
}

// Task switches and focus changes only abort active cursors and adaptive
// hints; literal anchors remain valid while the conversation keeps old output.
export function resetFocusState(agent) {
  invalidate(agent, true, { keepAnchors: true })
  recent.delete(agent)
  resetBatchCapacity(agent)
  resetReadCursors(agent)
}

export function rememberReads(exec, result) {
  if (!exec.agent || exec.name !== 'read' || result.isError) return
  const path = exec.arguments?.file_path?.replaceAll('\\', '/').replace(/^\.\//, '')
  if (!path || !filePattern.test(path) || isBlockedPath(path)) return
  const blocks = Array.isArray(result.content) ? result.content.filter(item => item?.type === 'text' && typeof item.text === 'string') : []
  if (blocks.some(item => containsSecretContent(item.text))) return
  const content = blocks.map(item => item.text).join('\n')
  const hit = observe(exec.agent, path, content)
  const old = recent.get(exec.agent)
  const paths = old && Date.now() - old.time < 2000 ? old.paths : []
  recent.set(exec.agent, { paths: [...new Set([...paths, path])].slice(-9), time: Date.now() })
  return hit
}

export { recent }