import { memory, interrupt } from './state.js'
import { scheduleAnchorSave } from './anchors.js'

export function invalidate(agent, clear = false, { keepAnchors = false } = {}) {
  if (!agent) return
  const s = memory(agent)
  interrupt(agent)
  if (!keepAnchors) { s.anchors.clear(); s.anchorHashes?.clear(); scheduleAnchorSave(agent) }
  if (clear) { s.symbols?.clear(); s.edges.clear(); s.suggestions.clear(); s.analyzerCache?.clear(); s.analyzerStatus?.clear(); s.coverageFiles?.clear(); s.sanitizeStates?.clear(); s.tsAliases = undefined; s.tsAliasesLoaded = false; s.tsAliasesPromise = undefined; s.misses = 0; s.latency = 0; s.errors = 0 }
}