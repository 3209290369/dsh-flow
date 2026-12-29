import { scanDependencies } from '../../dependencies.js'
import { dependencyIntent, dependencyRestriction } from '../../multilingual.js'
import { canonical } from './paths.js'
import { hash } from './hash.js'

// Across tasks only retain hashed transition counts to rank already declared imports.
const projects = new Map()
const projectKeys = new WeakMap()
export function projectCounts(agent) {
  const cwd = agent?.session?.header?.cwd
  if (typeof cwd !== 'string' || !cwd) return
  const cacheable = agent && (typeof agent === 'object' || typeof agent === 'function')
  let key
  if (cacheable) {
    let cached = projectKeys.get(agent)
    if (!cached || cached.cwd !== cwd) {
      cached = { cwd, key: hash(cwd) }
      projectKeys.set(agent, cached)
    }
    key = cached.key
  } else {
    key = hash(cwd)
  }
  if (!projects.has(key)) projects.set(key, new Map())
  if (projects.size > 24) projects.delete(projects.keys().next().value)
  return projects.get(key)
}

const states = new WeakMap()
export function memory(agent) {
  if (!agent) return {}
  if (!states.has(agent)) states.set(agent, { anchors: new Map(), anchorHashes: new Map(), edges: new Map(), suggestions: new Map(), predicted: new Set(), step: 0, epoch: 0 })
  return states.get(agent)
}
export function peekMemory(agent) {
  return states.get(agent)
}

// Abort in-flight work and start a new epoch without discarding literal anchors.
// User turns and ordinary tool calls do not remove earlier tool output from the model context.
export function interrupt(agent) {
  if (!agent) return
  const s = memory(agent)
  s.controller?.abort(); s.controller = undefined; s.epoch++; s.predicted.clear(); s.previous = undefined
}

export function begin(agent, step, user) {
  if (!agent) return
  const s = memory(agent)
  if (user) {
    s.misses = s.predicted.size ? (s.misses || 0) + 1 : s.misses || 0
    interrupt(agent)
    s.offered = undefined; s.rereads = undefined; s.supplements = undefined; s.touched = undefined; s.offeredInfo = undefined
  }
  // Host step counters can restart at 1 on a new user turn. Keep a monotonic
  // session sequence so anchors from earlier turns remain addressable.
  s.step = Math.max(Number.isSafeInteger(step) ? step : 0, s.step + 1)
}

export function observe(agent, path, text, explicit = true, offset = undefined) {
  if (!agent || typeof path !== 'string' || !path) return false
  if (typeof text !== 'string') text = ''
  const s = memory(agent), p = canonical(path)
  const hit = explicit && s.predicted.delete(p)
  if (explicit && s.offered?.has(p)) {
    s.rereads ??= new Set()
    const info = s.offeredInfo?.get(p)
    const fromLine = Number(offset)
    if (info?.nextLine && Number.isFinite(fromLine) && fromLine >= info.nextLine) {
      if (!s.rereads.has(p)) (s.supplements ??= new Set()).add(p)
    } else {
      s.rereads.add(p)
      s.supplements?.delete(p)
    }
  }
  if (hit) s.misses = 0
  if (explicit && s.previous && s.previous !== p) {
    const learned = projectCounts(agent)
    if (learned) {
      const pair = hash(JSON.stringify([s.previous, p]))
      s.pendingPairs ??= new Map()
      s.pendingPairs.set(pair, Math.min(100, (s.pendingPairs.get(pair) || 0) + 1))
      if (s.pendingPairs.size > 256) s.pendingPairs.delete(s.pendingPairs.keys().next().value)
      learned.set(pair, Math.min(100, (learned.get(pair) || 0) + 1))
      if (learned.size > 256) learned.delete(learned.keys().next().value)
    }
    const counts = s.edges.get(s.previous) ?? new Map()
    counts.set(p, (counts.get(p) || 0) + 1)
    if (counts.size > 8) counts.delete(counts.keys().next().value)
    s.edges.set(s.previous, counts)
    if (s.edges.size > 64) s.edges.delete(s.edges.keys().next().value)
  }
  if (explicit) s.previous = p
  const deps = new Set(scanDependencies(p, text))
  s.suggestions.set(p, deps)
  if (s.suggestions.size > 64) s.suggestions.delete(s.suggestions.keys().next().value)
  return hit
}

export function observeCoverage(agent, paths) {
  if (!agent || !Array.isArray(paths)) return
  const s = memory(agent)
  s.coverageFiles = new Set(paths.map(canonical).filter(Boolean).slice(0, 32))
}

export function predict(agent, paths, input) {
  if (!agent || paths.length !== 1 || !dependencyIntent.test(input) || dependencyRestriction.test(input)) return []
  const s = memory(agent), p = paths[0], counts = s.edges.get(p) ?? new Map()
  const candidates = new Set(s.suggestions.get(p))
  for (const file of counts.keys()) candidates.add(file)
  const learned = projectCounts(agent)
  const scores = new Map()
  const score = x => {
    let value = scores.get(x)
    if (value === undefined) {
      value = (counts.get(x) || 0) * 3 + (learned?.get(hash(JSON.stringify([p, x]))) || 0)
      scores.set(x, value)
    }
    return value
  }
  return [...candidates].filter(x => x !== p).sort((a, b) => score(b) - score(a)).slice(0, s.misses >= 2 || s.cost > 600 ? 1 : 3)
}