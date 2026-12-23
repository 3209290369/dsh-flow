// Small runtime guards shared by boundary modules. Keep this module dependency-free.
export const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const asRecord = value => isRecord(value) ? value : {}
export const asArray = value => Array.isArray(value) ? value : []
export const asString = value => typeof value === 'string' ? value : ''
export const asNonNegativeInt = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined
export const validCoverage = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100