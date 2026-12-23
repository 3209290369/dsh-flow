// Keep path identity conservative. Do not collapse symlink/.., UNC or drive prefixes.
const parentRef = /(?:^|[/\\])\.\.(?:[/\\]|$)/i
const absolutePath = /^(?:[a-z]:|[/\\])/i
const leadingDotSlash = /^(?:\.\/)+/
const collapseDot = value => {
  let current = value
  while (current.includes('/./')) current = current.replace('/./', '/')
  return current
}
export function canonical(p) {
  if (typeof p !== 'string' || !p) return ''
  const windows = process.platform === 'win32'
  const slashed = windows ? p.replaceAll('\\', '/') : p
  if (parentRef.test(p)) return windows ? slashed : p
  if (absolutePath.test(p)) return collapseDot(slashed)
  return collapseDot(slashed.replace(leadingDotSlash, '')) || p
}

// Keep the display spelling while using the filesystem's case rules internally.
export function pathKey(p, platform = process.platform) {
  if (typeof p !== 'string' || !p) return ''
  const value = canonical(platform === 'win32' ? p.replaceAll('\\', '/') : p)
  return platform === 'win32' ? value.toLowerCase() : value
}