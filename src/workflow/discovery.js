import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { canonical } from '../../engine.js'
import { isBlockedPath } from '../../sensitive.js'
import { filePattern, sourceExtensionPattern, maxPromptChars, maxPrefetchFiles } from '../../workflow-config.js'
import { skipReadingIntent, noReadExtraIntent, compareIntent, fileNounIntent, summarizeIntent, shortReadIntent, directoryOrAllIntent } from '../../multilingual.js'
import { recent } from './state.js'
import { stripNegatedEdits } from '../../read-request.js'

const sensitive = { test: isBlockedPath }
const sourceExtRe = new RegExp(`\\.(?:${sourceExtensionPattern})$`, 'i')
const discoverIntent = /页|模块|组件|功能|按钮|接口|文件|脚本|逻辑/
const discoverBlockIntent = /别(?:读|打开|看|访问|检查)|只(?!输出|返回|回答)|仅(?!输出|返回|回答)|不(?!工作|生效|响应|显示|正常|打开|对|能|会|好用|加载|更新)|禁止|假如|敏感|密码文件/
const pairCountIntent = /这两|两个|两份|这俩|estos dos|ces deux|diese beiden|estes dois|эти два|これら|이 두/
const pluralFilesIntent = /这些|这几|这两|这俩|estos|ces|diese|estes|эти|これら|이 /
const quotedCode = /`([^`\n]{2,64})`|"([^"\n]{2,64})"|“([^”\n]{2,64})”/g
const bareIdentifier = /(?<![\/\\])\b[A-Za-z_$][\w$]{2,63}\b/g
const simpleIdentifier = /^[A-Za-z_$][\w$]*$/
const upperLetter = /[A-Z]/
const lowerCamelIdentifier = /^[a-z][a-z0-9]+$/
const regexEscapeAll = /[.*+?^${}()|[\]\\]/g
const escapedImportDir = /(?:^|\/)(?:node_modules|vendor|dist|build|coverage)\//
const workspaceSkipDir = /^(?:node_modules|vendor|dist|build|coverage|out|target|__pycache__)$/i
const workspaceScanConcurrency = 20
const rejectedDiscoveryDir = /(?:^|\/)(?:vendor|node_modules|dist|build|test|tests)\//i
const leadingDotSeparator = /^\.[\\/]/
const pathSeparator = /[\\/]/
const leadingOptionalSlash = /^\.?\//
const workspaceNameHints = [
  ['登录|登陆', ['login', 'signin', 'auth']],
  ['注册', ['register', 'signup']],
  ['首页', ['home', 'index']],
  ['支付', ['payment', 'pay', 'checkout']],
  ['搜索', ['search']],
  ['购物车', ['cart']],
  ['导航', ['navbar', 'navigation', 'nav']],
  ['用户|个人中心', ['user', 'profile']],
  ['设置', ['setting', 'config', 'preference']],
  ['订单', ['order']],
  ['列表', ['list']],
  ['详情', ['detail']],
  ['仪表盘|看板', ['dashboard']],
  ['表单', ['form']],
  ['弹窗|对话框', ['modal', 'dialog']],
  ['菜单', ['menu', 'sidebar']],
  ['商品', ['product', 'goods']],
  ['文章', ['article', 'post', 'blog']],
  ['评论', ['comment']],
  ['上传', ['upload']],
  ['下载', ['download']],
  ['通知', ['notification', 'notice']],
  ['权限', ['permission', 'role']],
].map(([cn, en]) => {
  const terms = cn.split('|')
  const aliases = [...new Set([...terms, ...en])]
  return {
    terms,
    variants: aliases.flatMap(alias => [alias, alias?.[0]?.toUpperCase() + alias.slice(1)]),
    aliasRe: new RegExp(`(?:${aliases.map(alias => alias.replace(regexEscapeAll, '\\$&')).join('|')})`, 'i'),
  }
})

async function inferPaths(tools, event, input) {
  const text = stripNegatedEdits(input.trim())
  if (skipReadingIntent.test(text) || noReadExtraIntent.test(text) || text.length > maxPromptChars) return []
  const compare = compareIntent.test(text)
  const files = fileNounIntent.test(text)
  const summarize = summarizeIntent.test(text)
  if (!compare && !summarize) return []
  const focus = recent.get(event.agent)
  const short = shortReadIntent.test(text)
  if (!files && !short) return []
  if (focus && Date.now() - focus.time < 1800000 && !directoryOrAllIntent.test(text)) {
    return focus.paths.length <= maxPrefetchFiles && (!compare || focus.paths.length === 2) ? focus.paths : []
  }
  if (!files && !compare) return []
  const id = `flow-${randomUUID()}`
  const found = await tools.execute({ agent: event.agent, signal: event.signal, toolStep: event.toolStep,
    calls: [{ id, name: 'glob', arguments: JSON.stringify({ pattern: '/*' }) }] })
  const item = found?.results?.[0]
  if (item?.callId !== id || item.result?.isError || item.result?.value?.incomplete) return []
  const names = item.result?.value?.paths
  if (!Array.isArray(names)) return []
  const paths = names.map(p => p.replace(leadingDotSeparator, '')).filter(p => !p.startsWith('.') && !pathSeparator.test(p))
  if (!paths.length || paths.length > maxPrefetchFiles || paths.some(p => !filePattern.test(p) || sensitive.test(p))) return []
  if ((compare || pairCountIntent.test(text)) && paths.length !== 2) return []
  if (!compare && !directoryOrAllIntent.test(text) && !pluralFilesIntent.test(text) && paths.length !== 1) return []
  return paths
}

// Only select a unique relevant source from a bounded DSH listing.
export const strongCodeIntent = /(?:修复|排查|优化|重构|解决|处理|检查|分析|定位|调试|修改|实现|测试|验证|报错|错误|异常|失败|不工作|不生效|没反应|无法|问题|逻辑|代码|函数|方法|组件|页面|模块|接口|文件|项目|依赖|结构)|\b(?:bug|issue|error|fail(?:s|ed|ing)?|broken|fix(?:ed|ing)?|debug|refactor|optimi[sz]e|implement|verify|function|method|class|component|page|module|api|code|file|project|depend|struct|wrong|incorrect|not working)\b/iu
export const noImplicitRead = /不准|不允许|不想|别看|不打开|不访问|不检查|别检查|别访问|别打开|不可读取|不要|别读|不用|无需|禁止|不许|不读|不看|不需要|先别|暂不|勿|示例|举例|假设|仅讨论|只看文件名|隐私|密码|密钥|敏感|read-only|don't|do not|never|avoid|without|skip/iu
export const followContextCue = /(?:继续|接着|刚才|刚刚|上面|之前|这个|它|这里|这块|该文件|此文件|为什么|为何|怎么|哪里|哪个|报错|失败|有问题)|\b(?:continue|resume|previous|above|this|it|here|why|how|where|which)\b/iu
const identifierStop = new Set(['function', 'class', 'const', 'let', 'var', 'return', 'import', 'export', 'default', 'async', 'await', 'true', 'false', 'null', 'undefined', 'this', 'that', 'with', 'from', 'into', 'have', 'what', 'when', 'where', 'which', 'why', 'how', 'does', 'error', 'fail', 'failed', 'bug', 'issue', 'file', 'files', 'project', 'code', 'test', 'tests', 'page', 'module', 'component', 'method', 'value', 'values', 'string', 'number', 'object', 'array', 'http', 'https', 'json', 'html', 'css', 'read', 'write', 'open', 'close', 'check', 'fix', 'fixed', 'update', 'create', 'delete', 'user', 'users', 'data', 'info', 'type', 'name', 'list', 'item', 'items', 'work', 'task', 'home', 'index', 'main', 'app', 'src', 'config', 'settings', 'env', 'add', 'get', 'set', 'use', 'new', 'old', 'node', 'pnpm', 'yarn', 'deno', 'python', 'python3', 'pip', 'cargo', 'rustc', 'pwsh', 'powershell', 'bash', 'shell', 'docker', 'git', 'java', 'gradle', 'maven', 'vite', 'webpack', 'jest', 'vitest', 'mocha'])

export function codeIdentifiers(text) {
  const out = []
  const add = value => {
    if (typeof value !== 'string' || value.length < 3 || value.length > 64 || out.length >= 3 || out.includes(value)) return
    if (identifierStop.has(value.toLowerCase())) return
    out.push(value)
  }
  for (const match of text.matchAll(quotedCode)) {
    const token = (match[1] ?? match[2] ?? match[3] ?? '').trim()
    if (simpleIdentifier.test(token)) add(token)
  }
  for (const match of text.matchAll(bareIdentifier)) {
    const token = match[0]
    if (upperLetter.test(token.slice(1)) || token.includes('_') || token.startsWith('$') || (token.length >= 4 && lowerCamelIdentifier.test(token))) add(token)
  }
  return out
}

async function discoverIdentifiers(tools, event, text) {
  text=stripNegatedEdits(text)
  if (noImplicitRead.test(text) || text.length > maxPromptChars) return []
  const identifiers = codeIdentifiers(text)
  if (!identifiers.length) return []
  const calls = identifiers.map(identifier => ({
    id: `flow-${randomUUID()}`,
    name: 'grep',
    arguments: JSON.stringify({ pattern: `\\b${identifier.replace(regexEscapeAll, '\\$&')}\\b` }),
  }))
  let response
  try {
    response = await tools.execute({ agent: event.agent, toolStep: event.toolStep, signal: event.signal, calls })
  } catch { return [] }
  const byId = new Map((Array.isArray(response?.results) ? response.results : []).map(item => [item?.callId, item]))
  const scores = new Map()
  for (const call of calls) {
    const item = byId.get(call.id)
    if (!item || item.result?.isError) continue
    const matches = item.result?.value?.matches
    if (!Array.isArray(matches)) continue
    for (const match of matches.slice(0, 200)) {
      const p = canonical(match?.path)
      if (!p || !filePattern.test(p) || sensitive.test(p) || !sourceExtRe.test(p) || escapedImportDir.test(p)) continue
      scores.set(p, (scores.get(p) ?? 0) + 1)
    }
  }
  return [...scores.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([path]) => path)
}

async function listWorkspaceSources(cwd) {
  const limit=Math.min(6,maxPrefetchFiles)
  const entries=await readdir(cwd,{withFileTypes:true})
  const isSource=name=>!name.startsWith('.')&&filePattern.test(name)&&sourceExtRe.test(name)&&!sensitive.test(name)
  const sources=entries.filter(entry=>entry.isFile()&&isSource(entry.name)).map(entry=>entry.name).sort((a,b)=>a.localeCompare(b))
  if(sources.length>limit)return []
  const dirs=entries.filter(entry=>entry.isDirectory()&&!entry.name.startsWith('.')&&!workspaceSkipDir.test(entry.name)).map(entry=>entry.name).sort((a,b)=>a.localeCompare(b))
  for(let i=0;i<dirs.length;i+=workspaceScanConcurrency){
    const batch=await Promise.all(dirs.slice(i,i+workspaceScanConcurrency).map(async dir=>{
      try{
        const children=await readdir(join(cwd,dir),{withFileTypes:true})
        return {dir,files:children.filter(entry=>entry.isFile()&&isSource(entry.name)).map(entry=>entry.name).sort((a,b)=>a.localeCompare(b))}
      }catch{return null}
    }))
    for(const item of batch){
      if(!item)continue
      for(const child of item.files){
        sources.push(`${item.dir}/${child}`)
        if(sources.length>limit)return []
      }
    }
  }
  return sources.length>=1?sources:[]
}

async function discoverWorkspace(tools, event, text) {
  text=stripNegatedEdits(text)
  if (noImplicitRead.test(text) || text.length > maxPromptChars || !strongCodeIntent.test(text) || compareIntent.test(text) || shortReadIntent.test(text)) return []
  const cwd=event.agent?.session?.header?.cwd
  if (typeof cwd==='string' && cwd) {
    try { return await listWorkspaceSources(cwd) } catch {}
  }
  const id = `flow-${randomUUID()}`
  const listing = await tools.execute({ agent: event.agent, toolStep: event.toolStep, signal: event.signal,
    calls: [{ id, name: 'glob', arguments: JSON.stringify({ pattern: '/*' }) }] })
  const item = listing?.results?.[0]
  if (item?.callId !== id || item.result?.isError || item.result?.value?.incomplete) return []
  const names = item.result?.value?.paths
  if (!Array.isArray(names)) return []
  const paths = names.map(p => p.replaceAll('\\', '/').replace(leadingOptionalSlash, ''))
    .filter(p => !p.startsWith('.') && !p.includes('/') && filePattern.test(p) && sourceExtRe.test(p) && !sensitive.test(p))
  const limit=Math.min(6,maxPrefetchFiles)
  return paths.length >= 1 && paths.length <= limit ? paths.slice(0, limit) : []
}

async function discover(tools, event, text) {
  text=stripNegatedEdits(text)
  if (noImplicitRead.test(text) || text.length > maxPromptChars || discoverBlockIntent.test(text) ||
    !(strongCodeIntent.test(text) || discoverIntent.test(text))) return []
  const matches = workspaceNameHints.filter(entry => entry.terms.some(term => text.includes(term)))
  if (matches.length !== 1 || !discoverIntent.test(text)) return []
  const { variants, aliasRe } = matches[0]
  const id = `flow-${randomUUID()}`
  const listing = await tools.execute({ agent: event.agent, toolStep: event.toolStep, signal: event.signal, calls: [{ id, name: 'glob', arguments: JSON.stringify({ pattern: `**/*{${variants.join(',')}}*.*` }) }] })
  const r = listing?.results?.[0]
  if (r?.callId !== id || r.result?.isError || r.result?.value?.incomplete || !Array.isArray(r.result?.value?.paths) || r.result.value.paths.length > 64) return []
  const hits = r.result.value.paths.map(canonical).filter(p => filePattern.test(p) && !sensitive.test(p) && !rejectedDiscoveryDir.test(p) &&
    sourceExtRe.test(p) && aliasRe.test(p.split('/').at(-1) ?? ''))
  return hits.length === 1 ? hits : []
}

export { inferPaths, discoverIdentifiers, discoverWorkspace, discover }