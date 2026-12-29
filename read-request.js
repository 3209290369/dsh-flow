import { skipReadingIntent, noReadExtraIntent } from './multilingual.js'
import { isBlockedPath } from './sensitive.js'
import { pathKey } from './engine.js'
import { filePattern, maxPromptChars, maxPrefetchFiles } from './workflow-config.js'

const actionVerbs='(?:读取|读一下|读一读|读|查看|看看|看一下|看下|检查|分析|对比|比较|总结|汇总|统计|计算|审查|解释|优化|修改|修复|定位|调试|重构|补全|实现|read\\b|compare\\b|review\\b|summarize\\b|analy[sz]e\\b|analyse\\b|inspect\\b|open\\b|fix\\b|update\\b|debug\\b|trace\\b|explain\\b|leer\\b|lee\\b|revisa\\b|analiza\\b|compara\\b|corrige\\b|lire\\b|lis\\b|comparer\\b|lesen\\b|lese\\b|prüfe\\b|analysiere\\b|vergleiche\\b|korrigiere\\b|ler\\b|leia\\b|analise\\b|corrija\\b|прочитай|проанализируй|сравни|исправь|読んで|確認して|分析して|比較して|修正して|읽어줘|확인해줘|분석해줘|비교해줘|수정해줘)'
const startAction=new RegExp(`^(?:(?:请|麻烦|帮我|给我|帮忙|先|直接|please\\s+)\\s*)*${actionVerbs}\\s*(?:一下|下)?\\s*(?:文件|这几个文件|这些文件)?[：:\\s]*`,'iu')
const anyAction=new RegExp(actionVerbs,'iu')
const explicitPathToken=/(?:[`"“「]([^`"”」\r\n]{1,300}?)[`"”」])|((?<![\p{L}\p{N}_.-])(?:\.{0,2}[\\/])?[\p{L}\p{N}_-]+(?:\.[A-Za-z0-9_-]+)*(?:[\\/][\p{L}\p{N}_.-]+)*\.[A-Za-z0-9]{1,12})(?=$|[\s,，、。！？:：;；?!、)）\]】」』]|和|与|及|这|那|里|中|时|有)/giu
const leadingDotSlash=/^\.\//
const drivePrefix=/^[a-z]:/i
const negatedEdit=/(?:不要|无需|不用|禁止|不许|请勿|别|no|not|don't|ne pas|nicht|não|не)\s*(?:修改|改动|编辑|写入|删除|modify|edit|write|delete|modificar|editar|eliminar|modifier|supprimer|ändern|löschen|bearbeiten|apagar|измен\w*|удал\w*|редакт\w*|変更|削除|編集|수정|삭제|편집)(?:[^\s，。！？,;:：]{0,12}?(?:文件内容|任何文件|文件|代码|源码|内容))?(?=$|[，。！,\s])/giu
export function stripNegatedEdits(text){return typeof text==='string'?text.replace(negatedEdit,''):''}
const howWorksSuffix=/(\.[a-z0-9]+\s*)如何(?=工作|运行|实现)/giu
const readBlockedIntent=/只(?:列|看|讨论|解释)文件名|不准|莫读|禁止访问|别看|不允许|不要读取/
const legacyPrefix=/^速读[ \t]+([^\r\n]+)\r?\n(?=\s*\S)/u
const legacySeparator=/[ \t,，、]+/u
const legacyOnly=/^速读(?:\s|$)/u
const urlLiteral=/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>，。；、）)\]]+/giu
const readReject=/怎么读取|```|\.\.[/\\]|(?<![./\w-])example(?![./\w-])/iu
const listItem=/^(?:[`"“「]([^`"”」\r\n]+)[`"”」]|((?:\.?[/\\])?[\p{L}\p{N}_.\\/-]+?\.[a-z0-9]+))(?=$|[\s,，、。！？:：;；?!]|和|与|及|的|中|里|并|然后|这|有|是否|内容|全部)/iu
const listSeparator=/^(?:\s*(?:[,，、]|和|与|以及|及|并且|(?<![\p{L}\p{N}_])(?:and|y|e|et|und|и|と|과|및)(?![\p{L}\p{N}_]))\s*|\s+)/iu

function normalizeExplicitPath(raw){
  return String(raw??'').trim().replaceAll('\\','/').replace(leadingDotSlash,'')
}
function uniquePaths(paths){
  const seen=new Set(),result=[]
  for(const path of paths){
    const key=pathKey(path)
    if(!seen.has(key)){seen.add(key);result.push(path)}
  }
  return result
}

function collectExplicitPaths(text,fromIndex){
  const paths=[],seen=new Set()
  for(const m of text.slice(fromIndex).matchAll(explicitPathToken)){
    const raw=m[1]??m[2]
    if(!raw)continue
    const path=normalizeExplicitPath(raw)
    if(!path||path.includes('://')||path.startsWith('/')||drivePrefix.test(path)||path.split('/').includes('..'))continue
    if(!filePattern.test(path))continue
    if(isBlockedPath(path))return {paths:[],rejected:true}
    const key=pathKey(path)
    if(!seen.has(key)){seen.add(key);paths.push(path)}
  }
  return {paths,rejected:false}
}

export function requestedFiles(input) {
  if (typeof input !== 'string') return []
  const text = input.trim()
  const intent=stripNegatedEdits(text).replace(howWorksSuffix,'$1')
  if (skipReadingIntent.test(intent) || noReadExtraIntent.test(intent) || readBlockedIntent.test(text)) return []
  const legacy = legacyPrefix.exec(text)
  if (legacy) {
    if(legacy[1].trim().length>maxPromptChars)return []
    const paths = legacy[1].trim().split(legacySeparator)
    return paths.length <= maxPrefetchFiles && paths.every(p=>filePattern.test(p) && !isBlockedPath(p)) ? uniquePaths(paths) : []
  }
  if(legacyOnly.test(text))return []
  // Strip URL literals before parsing so a link cannot turn its path suffix
  // into a local file request, while an accompanying local path still works.
  const local=text.replace(urlLiteral,' ')
  if (text.length > maxPromptChars || readReject.test(local)) return []
  // Parse a list directly following the action, plus explicit paths elsewhere after the action verb.
  // This keeps explicit requests working when the user wraps them in prose.
  const action = startAction.exec(local)
  let actionEnd=-1
  if(action)actionEnd=action[0].length
  else {
    const verb=anyAction.exec(local)
    if(verb)actionEnd=verb.index+verb[0].length
  }
  if(actionEnd<0) return []
  const paths = []
  if(action){
    let rest = local.slice(actionEnd)
    while (rest) {
      const item = listItem.exec(rest)
      if (!item) break
      const path = normalizeExplicitPath(item[1] ?? item[2])
      if (!filePattern.test(path) || isBlockedPath(path)) return []
      paths.push(path)
      rest = rest.slice(item[0].length)
      const sep = listSeparator.exec(rest)
      if (!sep) break
      rest = rest.slice(sep[0].length)
    }
  }
  const additional=collectExplicitPaths(local,actionEnd)
  if(additional.rejected)return []
  for(const path of additional.paths)paths.push(path)
  return uniquePaths(paths).slice(0,maxPrefetchFiles)
}
