// Keep path identity conservative. Do not collapse symlink/.., UNC or drive prefixes.
const collapseDot = value => {
  let current = value
  while (current.includes('/./')) current = current.replace('/./', '/')
  return current
}
export function canonical(p) {
  if (typeof p !== 'string' || !p) return ''
  const windows = process.platform === 'win32'
  const slashed = windows ? p.replaceAll('\\', '/') : p
  if (/(?:^|[/\\])\.\.(?:[/\\]|$)/i.test(p)) return windows ? slashed : p
  if (/^(?:[a-z]:|[/\\])/i.test(p)) return collapseDot(slashed)
  return collapseDot(slashed.replace(/^(?:\.\/)+/, '')) || p
}

// Keep the display spelling while using the filesystem's case rules internally.
export function pathKey(p, platform = process.platform) {
  if (typeof p !== 'string' || !p) return ''
  const value = platform === 'win32' ? canonical(p.replaceAll('\\', '/')) : canonical(p)
  return platform === 'win32' ? value.toLowerCase() : value
}