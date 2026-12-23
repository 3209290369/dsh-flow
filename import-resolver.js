import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { canonical, memory } from './engine.js'
import { isBlockedPath } from './sensitive.js'
import { wrapper } from './read-batch.js'
import { filePattern, sourceExtensionPattern, maxDependencyFiles } from './workflow-config.js'

const configLineNumber = /^\d+:\s?/gm
const configEofFooter = /\n?\(End of file - total \d+ lines\)\s*$/
const configComments = /("(?:\\.|[^"\\])*")|(\/\*[\s\S]*?\*\/|\/\/[^\r\n]*)/g
const configCommentBody = /[^\r\n]/g
const trailingComma = /,\s*([}\]])/g
const drivePath = /^[a-z]:/i
const rootedPath = /^(?:[a-z]:|\/)/i
const leadingDotSlash = /^\.\//
const globChars = /[*?[\]{}]/
const excludedImportDir = /(?:^|\/)(?:node_modules|vendor|dist|build|\.git|coverage)\//i
const importCandidate = /^(?:[\w.-]+\/)*[\w.-]+$/
const relatedSuffix = new RegExp(`^(?:(?:/index)?\\.(?:${sourceExtensionPattern})|/__init__\\.py|/mod\\.rs|/[^/]+\\.go)$`)

function parseConfig(text){
  const body=wrapper.exec(text)?.[1]??text
  const code=body.replace(configLineNumber,'').replace(configEofFooter,'')
    .replace(configComments,(all,string,comment)=>string??comment.replace(configCommentBody,' '))
    .replace(trailingComma,'$1')
  const start=code.indexOf('{')
  if(start<0)return
  try{return JSON.parse(code.slice(start))}catch{return}
}
export async function typeAliases(tools,event){
  const state=memory(event.agent)
  if(state.tsAliasesLoaded)return state.tsAliases??[]
  if(state.tsAliasesPromise)return state.tsAliasesPromise
  const epoch=state.epoch
  const task=(async()=>{
    const aliases=[];let transientFailure=false
    for(const file of ['tsconfig.json','jsconfig.json']){
      try{
        const id='flow-'+randomUUID()
        const out=await tools.execute({...event,calls:[{id,name:'read',arguments:JSON.stringify({file_path:file,limit:120})}]})
        const row=out.results?.[0],raw=row?.result?.content?.filter(x=>x.type==='text').map(x=>x.text).join('\n')
        if(row?.callId!==id||row?.result?.isError||!raw)continue
        const options=parseConfig(raw)?.compilerOptions
        if(!options?.paths||typeof options.paths!=='object')continue
        const base=String(options.baseUrl??'.')
        if(base.startsWith('/')||drivePath.test(base))continue
        for(const [pattern,targets] of Object.entries(options.paths)){
          if(typeof pattern!=='string'||!Array.isArray(targets)||pattern.split('*').length>2)continue
          const star=pattern.indexOf('*'),prefix=star<0?pattern:pattern.slice(0,star),suffix=star<0?'':pattern.slice(star+1)
          for(const target of targets){
            if(typeof target!=='string'||target.startsWith('/')||drivePath.test(target)||target.split('*').length>2)continue
            aliases.push({prefix,suffix,target,base,star:star>=0})
          }
        }
        if(aliases.length)break
      }catch(error){transientFailure=true;event.signal?.throwIfAborted()}
    }
    try{
      const id='flow-'+randomUUID()
      const out=await tools.execute({...event,calls:[{id,name:'read',arguments:JSON.stringify({file_path:'go.mod',limit:80})}]})
      const row=out.results?.[0],raw=row?.result?.content?.filter(x=>x.type==='text').map(x=>x.text).join('\n')
      const module=/^\s*module\s+([A-Za-z0-9._~/-]+)\s*$/m.exec(raw??'')?.[1]
      if(row?.callId===id&&!row?.result?.isError&&module)aliases.push({module})
    }catch(error){transientFailure=true;event.signal?.throwIfAborted()}
    if(state.epoch===epoch){
      state.tsAliases=aliases
      if(!transientFailure)state.tsAliasesLoaded=true
    }
    return aliases
  })()
  state.tsAliasesPromise=task
  const clear=()=>{if(state.tsAliasesPromise===task)state.tsAliasesPromise=undefined}
  task.then(clear,clear)
  return task
}
function unsafePath(value){
  return typeof value!=='string'||!value||value.length>300||value.includes('\\')||
    rootedPath.test(value)||value.replace(leadingDotSlash,'').split('/').includes('..')||isBlockedPath(value)
}
function aliasPaths(specifier,aliases){
  const paths=[]
  for(const alias of aliases){
    if(alias.module){
      if(specifier.startsWith(alias.module+'/'))paths.push(specifier.slice(alias.module.length+1))
      continue
    }
    const {prefix,suffix,target,base,star}=alias
    if(star===false&&specifier!==prefix)continue
    if(!specifier.startsWith(prefix)||!specifier.endsWith(suffix)||specifier.length<prefix.length+suffix.length)continue
    const wildcard=suffix?specifier.slice(prefix.length,specifier.length-suffix.length):specifier.slice(prefix.length)
    if(wildcard.includes('\\')||wildcard.startsWith('/')||wildcard.split('/').includes('..'))continue
    const mapped=posix.normalize(posix.join(base,target.replace('*',wildcard)))
    if(unsafePath(mapped))continue
    paths.push(mapped)
  }
  return paths
}
export async function resolveImport(tools,event,p,aliases=[]){
  if(typeof p!=='string'||!p||unsafePath(p))return []
  if(filePattern.test(p))return [p]
  const candidates=[p,...aliasPaths(p,aliases)]
  for(const candidate of candidates){
    const hasGlob=globChars.test(candidate)
    if(hasGlob){
      if(unsafePath(candidate))continue
      const id='flow-'+randomUUID()
      const signal=AbortSignal.any([event.signal,AbortSignal.timeout(800)].filter(Boolean))
      let out
      try{out=await tools.execute({...event,signal,calls:[{id,name:'glob',arguments:JSON.stringify({pattern:candidate})}]})}
      catch(error){if(event.signal?.aborted)throw error;continue}
      const row=out?.results?.[0],value=row?.result?.value
      if(row?.callId!==id||row?.result?.isError||value?.incomplete||!Array.isArray(value?.paths)||value.paths.length>5000)continue
      const hits=[...new Set(value.paths.map(canonical).filter(x=>filePattern.test(x)&&!isBlockedPath(x)&&!excludedImportDir.test(x)))].sort().slice(0,maxDependencyFiles)
      if(hits.length)return hits
      continue
    }
    if(unsafePath(candidate)||!importCandidate.test(candidate))continue
  const id='flow-'+randomUUID()
  const signal=AbortSignal.any([event.signal,AbortSignal.timeout(800)].filter(Boolean))
  let out
  try{out=await tools.execute({...event,signal,calls:[{id,name:'glob',arguments:JSON.stringify({pattern:`{${candidate}.*,${candidate}/index.*,${candidate}/__init__.py,${candidate}/mod.rs,${candidate}/*.go}`})}]})}
  catch(error){if(event.signal?.aborted)throw error;continue}
  const row=out?.results?.[0],value=row?.result?.value
  if(row?.callId!==id||row?.result?.isError||value?.incomplete||!Array.isArray(value?.paths)||value.paths.length>32)continue
  const hits=[...new Set(value.paths.map(canonical).filter(x=>!isBlockedPath(x)&&x.startsWith(candidate)&&relatedSuffix.test(x.slice(candidate.length))))]
  if(hits.length===1)return hits
  if(hits.length>1&&hits.every(x=>x.endsWith('.go')))return hits.slice(0,maxDependencyFiles)
  }
  return []
}