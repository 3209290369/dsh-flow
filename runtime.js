export const MIN_NODE_MAJOR = 24

export function assertNodeVersion(version = process.versions?.node, hasRegExpEscape = typeof RegExp.escape === 'function') {
  const raw = version == null ? '' : String(version)
  const major = Number.parseInt(raw.split('.')[0], 10)
  const valid = Number.isFinite(major) && major >= MIN_NODE_MAJOR && hasRegExpEscape
  if (!valid) {
    const reasons = []
    if (!Number.isFinite(major) || major < MIN_NODE_MAJOR) reasons.push(`要求 Node.js ${MIN_NODE_MAJOR}+`)
    if (!hasRegExpEscape) reasons.push('缺少 RegExp.escape')
    throw new Error(`dsh-flow 不支持当前 Node.js 运行时（${raw || '未知版本'}）：${reasons.join('，')}。请使用 Node.js ${MIN_NODE_MAJOR} 或更高版本后重试。`)
  }
  return { version: raw, major }
}

assertNodeVersion()