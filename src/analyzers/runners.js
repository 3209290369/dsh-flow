import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { asArray } from '../../guards.js'
import { encode, maxDependencies, pythonSource, typescriptSource } from './sources.js'
import { parseAnalyzerOutput, safeRelative, parseOutput } from './parse.js'

const shellName = process.platform === 'win32' ? 'pwsh' : 'bash'
const pythonName = process.platform === 'win32' ? 'python' : 'python3'
const pythonFallbacks = process.platform === 'win32' ? ['py', 'python3', 'python'] : ['python']
const unsafeGoPath = /['"\r\n\0]/
const trailingSlash = /\/$/
const lineBreak = /\r?\n/
const leadingDotSlash = /^\.\//

async function shell(tools, agent, signal, command) {
  const name = shellName
  const id = `flow-${randomUUID()}`
  const response = await tools.execute({ agent, signal, pipeline: true, calls: [{ id, name, arguments: JSON.stringify({ command, timeoutMs: 8000 }) }] })
  const row = response?.results?.[0]
  if (!row || row.callId !== id || row.result?.isError || typeof row.result?.value?.exitCode === 'number' && row.result.value.exitCode !== 0) {
    const code = row?.result?.error?.info?.code ?? row?.result?.value?.exitCode ?? 'UNAVAILABLE'
    throw Error(`analyzer unavailable: ${code}`)
  }
  return asArray(row.result.content).filter(x => x.type === 'text').map(x => x.text).join('\n')
}

export async function pythonDependencies(tools, exec, path, baseSignal) {
  const script = encode(pythonSource), target = encode(path)
  const overall = AbortSignal.any([baseSignal, AbortSignal.timeout(9000)].filter(Boolean))
  let lastError
  for (const interpreter of [...new Set([pythonName, ...pythonFallbacks])]) {
    const signal = AbortSignal.any([overall, AbortSignal.timeout(4000)].filter(Boolean))
    try {
      const out = await shell(tools, exec.agent, signal, `${interpreter} -c "import base64;exec(base64.b64decode('${script}').decode())" '${target}'`)
      if (out) return parseOutput(out)
    } catch (error) { lastError = error }
  }
  throw lastError ?? Error('analyzer unavailable: python')
}

export async function typescriptDependencies(tools, exec, path, baseSignal) {
  const signal = AbortSignal.any([baseSignal, AbortSignal.timeout(6000)].filter(Boolean))
  const code = encode(typescriptSource), target = encode(path)
  const out = await shell(tools, exec.agent, signal, `node --input-type=module -e "eval(Buffer.from('${code}','base64').toString())" '${target}'`)
  return parseOutput(out)
}

export async function goDependencies(tools, exec, path, baseSignal) {
  const slash = path.replaceAll('\\', '/'), dir = posix.dirname(slash)
  if (unsafeGoPath.test(dir)) throw Error('analyzer unavailable: unsafe path')
  const signal = AbortSignal.any([baseSignal, AbortSignal.timeout(8000)].filter(Boolean))
  const out = await shell(tools, exec.agent, signal, `go list -deps -f '{{.Dir}}|{{range .GoFiles}}{{.}};{{end}}{{range .CgoFiles}}{{.}};{{end}}{{range .TestGoFiles}}{{.}};{{end}}{{range .XTestGoFiles}}{{.}};{{end}}' './${dir}'`)
  if (!out) return []
  const cwd = exec.agent?.session?.header?.cwd?.replaceAll('\\', '/').replace(trailingSlash, '')
  if (!cwd) return []
  const found = []
  for (const line of out.split(lineBreak)) {
    const [directory, files = ''] = line.split('|')
    if (!directory || !files) continue
    for (const file of files.split(';').filter(Boolean)) {
      const absolute = `${directory.replaceAll('\\', '/').replace(trailingSlash, '')}/${file}`
      if (absolute.toLowerCase().startsWith(cwd.toLowerCase() + '/')) found.push(safeRelative(absolute.slice(cwd.length + 1)))
    }
  }
  return found.filter(Boolean).slice(0, maxDependencies)
}

export async function rustDependencies(tools, exec, path, baseSignal) {
  const signal = AbortSignal.any([baseSignal, AbortSignal.timeout(8000)].filter(Boolean))
  const out = await shell(tools, exec.agent, signal, 'cargo metadata --format-version 1 --no-deps')
  if (!out) return []
  const cwd = exec.agent?.session?.header?.cwd?.replaceAll('\\', '/').replace(trailingSlash, '')
  if (!cwd) return []
  try {
    const metadata = parseAnalyzerOutput(out), found = []
    if (!metadata) return []
    const relativePath = String(path).replaceAll('\\', '/').replace(leadingDotSlash, '')
    const current = `${cwd}/${relativePath}`.toLowerCase()
    const packages = (metadata.packages ?? []).filter(pkg => {
      const manifest = String(pkg.manifest_path ?? '').replaceAll('\\', '/')
      const packageRoot = posix.dirname(manifest).toLowerCase()
      return packageRoot && current.startsWith(packageRoot + '/')
    }).sort((a, b) => String(b.manifest_path ?? '').length - String(a.manifest_path ?? '').length)
    for (const pkg of packages.slice(0, 1)) for (const target of pkg.targets ?? []) {
      const absolute = String(target.src_path ?? '').replaceAll('\\', '/')
      if (absolute.toLowerCase().startsWith(cwd.toLowerCase() + '/')) found.push(safeRelative(absolute.slice(cwd.length + 1)))
    }
    return [...new Set(found.filter(item => item && item !== path))].slice(0, maxDependencies)
  } catch { return [] }
}