// Public facade preserved for existing imports and tests.
export { canonical, pathKey } from './src/engine/paths.js'
export { allocate } from './src/engine/budget.js'
export { sections } from './src/engine/sections.js'
export { projectCounts, memory, interrupt, begin, observe, observeCoverage, predict } from './src/engine/state.js'
export { configureAnchorCache, restoreAnchorCache, scheduleAnchorSave, flushAnchorCache, clearAnchorCache, encode } from './src/engine/anchors.js'
export { invalidate } from './src/engine/lifecycle.js'