import fs from 'node:fs'
import './runtime.js'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
const name = 'dsh-flow'

// DSH_PROFILE_DIR allows users with non-default or non-Desktop profiles to
// use this helper without baking a machine-specific path into the plugin.
const root = resolve(process.env.DSH_PROFILE_DIR || join(homedir(), '.dsh', 'profiles', 'desktop'))
const manifest = join(root, 'package.json')
const before = fs.readFileSync(manifest, 'utf8')
const config = JSON.parse(before)
if (!config || typeof config !== 'object' || !config.dsh?.profile ||
    !Array.isArray(config.dsh.profile.bundles) ||
    (config.dependencies !== undefined &&
      (!config.dependencies || typeof config.dependencies !== 'object' || Array.isArray(config.dependencies)))) {
  throw Error(`DSH profile manifest has an unsupported shape: ${manifest}`)
}
config.dependencies ??= {}
const bundles = config.dsh.profile.bundles
const legacy = bundles.filter(x=>typeof x==='string' && x.toLowerCase()==='dsh-astra-flow')
if (legacy.length && process.argv[2]!=='disable') {
  for (const old of legacy) bundles.splice(bundles.indexOf(old),1)
  console.log('Disabled duplicate legacy workflow bundle')
}
const vendor = join(root, 'vendor', name)
const link = join(root, 'node_modules', name)
const source = `file:./vendor/${name}`
if (config.dependencies[name] && config.dependencies[name] !== source) throw Error('已有其他来源的同名插件')
if (process.argv[2] === 'disable') {
  config.dsh.profile.bundles = bundles.filter(x => x !== name)
} else {
  fs.mkdirSync(vendor, { recursive: true })
  // Remove host-patching artifacts left by older dsh-flow installs.
  fs.rmSync(join(vendor, 'host-patch'), { recursive: true, force: true })
  for (const file of ['client.js', 'host-patch-control.js']) {
    fs.rmSync(join(vendor, file), { force: true })
  }
  const pkg = JSON.parse(fs.readFileSync(new URL('package.json', import.meta.url), 'utf8'))
  if (!Array.isArray(pkg.files) || !pkg.files.length) throw Error('package.json 缺少 files 清单')
  const separatelyHandled = /^(?:setup\.js|bench\.[^/]+|verification-.*\.md|flow(?:\.test|-test-helpers|-[a-z0-9-]+\.tests)\.js)$/
  const runtimeFiles = [...new Set([...pkg.files.map(String), 'package.json'])]
  for (const file of runtimeFiles.filter(file => !separatelyHandled.test(file))) {
    const target = join(vendor, file)
    fs.mkdirSync(dirname(target), { recursive: true })
    fs.copyFileSync(new URL(file, import.meta.url), target)
  }
  const verificationDocs = fs.readdirSync(new URL('.', import.meta.url)).filter(file => /^verification-.*\.md$/.test(file)).sort()
  for (const file of verificationDocs) fs.copyFileSync(new URL(file, import.meta.url), join(vendor, file))
  const existing = (() => { try { return fs.lstatSync(link) } catch { return null } })()
  let linkTarget = null
  if (existing?.isSymbolicLink()) {
    try { linkTarget = fs.realpathSync(link) } catch { /* dangling link */ }
  }
  if (!existing || (existing.isSymbolicLink() && linkTarget !== fs.realpathSync(vendor))) {
    if (existing?.isSymbolicLink()) fs.unlinkSync(link)
    fs.mkdirSync(dirname(link), { recursive: true })
    fs.symlinkSync(vendor, link, 'junction')
  }
  if (fs.realpathSync(createRequire(manifest).resolve(name)) !== fs.realpathSync(join(vendor, 'index.js'))) {
    throw Error('插件解析路径不一致')
  }
  config.dependencies[name] = source
  if (!bundles.includes(name)) bundles.push(name)
}
const after = JSON.stringify(config, null, 2) + '\n'
if (after !== before) {
  const temp = `${manifest}.${name}-${Date.now()}`
  try {
    fs.writeFileSync(temp + '.bak', before, { flag: 'wx' })
    fs.writeFileSync(temp, after, { flag: 'wx' })
    if (fs.readFileSync(manifest, 'utf8') !== before) throw Error('配置正在变更，请重试')
    fs.renameSync(temp, manifest)
  } finally {
    try { fs.rmSync(temp, { force: true }) } catch {}
    try { fs.rmSync(temp + '.bak', { force: true }) } catch {}
  }
}
console.log(name, config.dsh.profile.bundles.includes(name) ? 'enabled' : 'disabled')
