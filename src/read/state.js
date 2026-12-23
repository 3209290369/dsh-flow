import { memory } from '../engine/state.js'
import { pathKey } from '../engine/paths.js'

const capacity = new WeakMap()
const pagedReads = new WeakMap()
const inflight = new WeakMap()

export function resetBatchCapacity(agent) {
  capacity.delete(agent); pagedReads.delete(agent)
}

// Keep private-key block state across separate paginated reads. A sequential
// page reuses the saved state; a file that has already shown a key block is
// redacted conservatively on non-contiguous follow-up pages.
export function pageSanitizeState(agent, path, offset) {
  if (!agent || typeof path !== 'string' || !path) return undefined
  const s = memory(agent)
  const map = s.sanitizeStates ??= new Map()
  const key = pathKey(path)
  const start = Number.isSafeInteger(offset) && offset > 0 ? offset : 1
  const saved = map.get(key)
  if (saved && saved.epoch === s.epoch) {
    if (saved.nextLine === start) return saved
    if (start > saved.nextLine && (saved.inKey || saved.hasKeyBlock)) {
      saved.inKey = true
      saved.nextLine = start
      return saved
    }
  }
  const hadKeyBlock = !!saved?.hasKeyBlock && saved.epoch === s.epoch
  const state = { tracked: true, epoch: s.epoch, nextLine: start, inKey: hadKeyBlock, hasKeyBlock: hadKeyBlock }
  map.set(key, state)
  while (map.size > 32) map.delete(map.keys().next().value)
  return state
}

export function rememberPageSanitizeState(agent, path, state, nextLine) {
  if (!agent || !state?.tracked || typeof path !== 'string' || !path) return
  const s = memory(agent)
  const map = s.sanitizeStates ??= new Map()
  state.epoch = s.epoch
  if (Number.isSafeInteger(nextLine) && nextLine > 0) state.nextLine = nextLine
  map.set(pathKey(path), state)
  while (map.size > 32) map.delete(map.keys().next().value)
}

export { capacity, pagedReads, inflight }