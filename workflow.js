// Public facade preserved for existing imports and tests.
export { requestedFiles } from './read-request.js'
export { batch, compact, completeRead, textBudget } from './read-batch.js'
export { resetReadCursors, startProgressive, nextProgressive, streamRead, flowReadStream } from './progressive-read.js'
export { resetReads, resetFocusState, rememberReads } from './src/workflow/state.js'
export { nativeRead } from './src/workflow/native-read.js'
export { prefetch } from './src/workflow/prefetch.js'
export { progress } from './src/workflow/progress.js'
export { registerWorkflow } from './src/workflow/register.js'