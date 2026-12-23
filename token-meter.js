// Token accounting bridge to the DSH token meter service.
// When DSH exposes ctx.tokenMeter, savings are priced by the host's own
// message meter instead of a local characters/4 guess. If the service is not
// available, the plugin reports the token delta as unavailable rather than
// inventing a number.

let hostMeter

export function tokenMeterOf(ctx) {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') return ctx.get('tokenMeter')
    return ctx.tokenMeter
  } catch {
    return undefined
  }
}

export function configureTokenMeter(meter) {
  hostMeter = meter && typeof meter.estimateMessage === 'function' ? meter : undefined
}

export function hasTokenMeter() {
  return !!hostMeter
}

export function countTokens(text) {
  if (!hostMeter || typeof text !== 'string') return null
  try {
    const value = hostMeter.estimateMessage({role: 'user', content: [{type: 'text', text}]})
    return Number.isSafeInteger(value) && value >= 0 ? value : null
  } catch {
    return null
  }
}

export function tokenDelta(before, after) {
  const left = countTokens(before), right = countTokens(after)
  if (left === null || right === null) return {tokens: 0, available: false, source: 'unavailable'}
  return {tokens: Math.max(0, left - right), available: true, source: 'host-token-meter'}
}

export function meterContext(meter, session) {
  if (!meter || typeof meter.measure !== 'function' || !session) return undefined
  try {
    const measured = meter.measure(session)
    if (!measured || !Number.isSafeInteger(measured.totalTokens) || measured.totalTokens < 0) return undefined
    return {
      totalTokens: measured.totalTokens,
      surfaceTokens: Number.isSafeInteger(measured.surfaceTokens) && measured.surfaceTokens >= 0 ? measured.surfaceTokens : undefined,
      baseline: measured.baseline?.kind,
    }
  } catch {
    return undefined
  }
}