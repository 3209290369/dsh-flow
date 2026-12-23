export const wrapper = /^<path>[^\r\n]+<\/path>\r?\n<type>file<\/type>\r?\n<content>\r?\n([\s\S]*)\r?\n<\/content>$/

const pathControlChar = /[\x00-\x1f\x7f:]/
const rootedPath = /^(?:[a-z]:|[/\\])/i
export const safeReadPath = path => typeof path === 'string' && !!path.trim() && path.length <= 4096 &&
  !pathControlChar.test(path) && !rootedPath.test(path) && !path.replaceAll('\\', '/').split('/').includes('..')

// Use the last completed request as an estimate, never as an exact token balance.
export function textBudget(agent, extra = 0) {
  try {
    const session = agent?.session
    const window = session?.requestContext?.()?.contextWindow
    if (!Number.isFinite(window) || window <= 0) return 16000
    const events = session.snapshotEvents()
    const last = events.findLast(e => e.type === 'assistant/message' && e.data?.usage)
    const used = last?.data?.usage?.totalTokens ?? 0
    if (!Number.isFinite(used)) return 16000
    const free = window - used - extra
    if (free < 2000) return 0
    return Math.min(16000, Math.max(1600, Math.floor((free - 2048) / 2)))
  } catch { return 16000 }
}