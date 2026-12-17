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
  try {
    const { restoreHostPatch } = await import('./host-patch/reapply-host-patch.mjs')
    const restored = await restoreHostPatch()
    if (restored?.skipped) {
      console.log('Host patch not present:', restored.reason)
    } else {
      console.log('Host patch restored:', restored.backup)
    }
  } catch (error) {
    console.warn('警告：未能自动恢复宿主补丁，请退出 DSH 后运行 node host-patch/reapply-host-patch.mjs --restore。原因:', error?.message ?? String(error))
  }
  config.dsh.profile.bundles = bundles.filter(x => x !== name)
} else {
  fs.mkdirSync(vendor, { recursive: true })
  for (const file of ['adaptive.js','analyzers.js','runners.js','coverage.js','evidence.js','commands.js','dependencies.js','build-manifests.js','review.js','engine.js','token-meter.js','host-limiter.js','host-stream.js','host-runtime.js','host-patch-control.js','client.js','tracker.js','context-message.js','checkpoint-store.js','progress-store.js','task-brief.js','plan-audit.js','test-verification.js','workflow.js','workflow-config.js','read-request.js','read-batch.js','progressive-read.js','import-resolver.js','multilingual.js','sensitive.js','stream-adapter.js','runtime-trace.js','runtime-trace-hook.mjs','runtime-trace-core.mjs','index.js','runtime.js','cordis.patch.yml','package.json','README.md','verification-3.4.1.md','verification-3.4.0.md']) {
    fs.copyFileSync(new URL(file, import.meta.url), join(vendor, file))
  }
  fs.mkdirSync(join(vendor, 'host-patch'), { recursive: true })
  for (const file of ['compat.json','dsh-flow-continuation.snippet.js','dsh-flow-continuation.v1.snippet.js','patch-lib.mjs','reapply-host-patch.mjs']) {
    fs.copyFileSync(new URL('host-patch/' + file, import.meta.url), join(vendor, 'host-patch', file))
  }
  fs.cpSync(new URL('host-patch/vendor', import.meta.url), join(vendor, 'host-patch', 'vendor'), { recursive: true })
  fs.cpSync(new URL('runtime-trace', import.meta.url), join(vendor, 'runtime-trace'), { recursive: true })
  if (!fs.existsSync(link)) {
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
  fs.writeFileSync(temp + '.bak', before, { flag: 'wx' })
  fs.writeFileSync(temp, after, { flag: 'wx' })
  if (fs.readFileSync(manifest, 'utf8') !== before) throw Error('配置正在变更，请重试')
  fs.renameSync(temp, manifest)
}
console.log(name, config.dsh.profile.bundles.includes(name) ? 'enabled' : 'disabled')
