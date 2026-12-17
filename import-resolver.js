import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { canonical, memory } from './engine.js'
import { isBlockedPath } from './sensitive.js'
import { wrapper } from './read-batch.js'
import { filePattern, sourceExtensionPattern, maxDependencyFiles } from './workflow-config.js'

function parseConfig(text){
  const body=wrapper.exec(text)?.[1]??text
  const code=body.replace(/^\d+:\s?/gm,'').replace(/\n?\(End of file - total \d+ lines\)\s*$/,'')
    .replace(/("(?:\\.|[^"\\])*")|(\/\*[\s\S]*?\*\/|\/\/[^\r\n]*)/g,(all,string,comment)=>string??comment.replace(/[^\r\n]/g,' '))
    .replace(/,\s*([}\]])/g,'$1')
  const start=code.indexOf('{')
  if(start<0)return
  try{return JSON.parse(code.slice(start))}catch{return}
}
export async function typeAliases(tools,event){
  const state=memory(event.agent)
  if(state.tsAliasesLoaded)return state.tsAliases??[]
  state.tsAliasesLoaded=true;state.tsAliases=[]
  for(const file of ['tsconfig.json','jsconfig.json']){
    try{
      const id='flow-'+randomUUID()
      const out=await tools.execute({...event,calls:[{id,name:'read',arguments:JSON.stringify({file_path:file,limit:120})}]})
      const row=out.results?.[0],raw=row?.result?.content?.filter(x=>x.type==='text').map(x=>x.text).join('\n')
      if(row?.callId!==id||row.result.isError||!raw)continue
      const options=parseConfig(raw)?.compilerOptions
      if(!options?.paths||typeof options.paths!=='object')continue
      const base=String(options.baseUrl??'.')
      if(base.startsWith('/')||/^[a-z]:/i.test(base))continue
      for(const [pattern,targets] of Object.entries(options.paths)){
        if(typeof pattern!=='string'||!Array.isArray(targets)||pattern.split('*').length>2)continue
        const star=pattern.indexOf('*'),prefix=star<0?pattern:pattern.slice(0,star),suffix=star<0?'':pattern.slice(star+1)
        for(const target of targets){
          if(typeof target!=='string'||target.startsWith('/')||/^[a-z]:/i.test(target)||target.split('*').length>2)continue
          state.tsAliases.push({prefix,suffix,target,base})
        }
      }
      if(state.tsAliases.length)break
    }catch(error){event.signal?.throwIfAborted()}
  }
  try{
    const id='flow-'+randomUUID()
    const out=await tools.execute({...event,calls:[{id,name:'read',arguments:JSON.stringify({file_path:'go.mod',limit:80})}]})
    const row=out.results?.[0],raw=row?.result?.content?.filter(x=>x.type==='text').map(x=>x.text).join('\n')
    const module=/^\s*module\s+([A-Za-z0-9._~/-]+)\s*$/m.exec(raw??'')?.[1]
    if(row?.callId===id&&!row.result.isError&&module)state.tsAliases.push({module})
  }catch(error){event.signal?.throwIfAborted()}
  return state.tsAliases
}
function aliasPaths(specifier,aliases){
  const paths=[]
  for(const alias of aliases){
    if(alias.module){
      if(specifier.startsWith(alias.module+'/'))paths.push(specifier.slice(alias.module.length+1))
      continue
    }
    const {prefix,suffix,target,base}=alias
    if(!specifier.startsWith(prefix)||!specifier.endsWith(suffix)||specifier.length<prefix.length+suffix.length)continue
    const wildcard=suffix?specifier.slice(prefix.length,specifier.length-suffix.length):specifier.slice(prefix.length)
    const mapped=posix.normalize(posix.join(base,target.replace('*',wildcard)))
    if(mapped==='..'||mapped.startsWith('../')||mapped.startsWith('/')||/^[a-z]:/i.test(mapped))continue
    paths.push(mapped)
  }
  return paths
}
export async function resolveImport(tools,event,p,aliases=[]){
  if(filePattern.test(p))return [p]
  const candidates=[p,...aliasPaths(p,aliases)]
  for(const candidate of candidates){
    const hasGlob=/[*?[\]{}]/.test(candidate)
    if(hasGlob){
      if(candidate.length>300||candidate.startsWith('/')||/^[a-z]:/i.test(candidate)||candidate.split('/').includes('..')||isBlockedPath(candidate))continue
      const id='flow-'+randomUUID()
      const signal=AbortSignal.any([event.signal,AbortSignal.timeout(800)])
      const out=await tools.execute({...event,signal,calls:[{id,name:'glob',arguments:JSON.stringify({pattern:candidate})}]})
      const row=out.results?.[0],value=row?.result?.value
      if(row?.callId!==id||row.result.isError||value?.incomplete||!Array.isArray(value?.paths)||value.paths.length>5000)continue
      const hits=[...new Set(value.paths.map(canonical).filter(x=>filePattern.test(x)&&!isBlockedPath(x)&&!/(?:^|\/)(?:node_modules|vendor|dist|build|\.git|coverage)\//i.test(x)))].sort().slice(0,maxDependencyFiles)
      if(hits.length)return hits
      continue
    }
    if(!/^(?:[\w.-]+\/)*[\w.-]+$/.test(candidate)||isBlockedPath(candidate))continue
  const id='flow-'+randomUUID()
  const signal=AbortSignal.any([event.signal,AbortSignal.timeout(800)])
  const escaped=candidate.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
  const out=await tools.execute({...event,signal,calls:[{id,name:'glob',arguments:JSON.stringify({pattern:`{${candidate}.*,${candidate}/index.*,${candidate}/__init__.py,${candidate}/mod.rs,${candidate}/*.go}`})}]})
  const row=out.results?.[0],value=row?.result?.value
  if(row?.callId!==id||row.result.isError||value?.incomplete||!Array.isArray(value?.paths)||value.paths.length>32)continue
  const hits=[...new Set(value.paths.map(canonical).filter(x=>new RegExp(`^${escaped}(?:(?:/index)?\\.(?:${sourceExtensionPattern})|/__init__\\.py|/mod\\.rs|/[^/]+\\.go)$`).test(x)))]
  if(hits.length===1)return hits
  if(hits.length>1&&hits.every(x=>x.endsWith('.go')))return hits.slice(0,maxDependencyFiles)
  }
  return []
}