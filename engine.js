import {createHash, randomUUID} from 'node:crypto'
import {mkdir, readFile, rename, rm, rmdir, writeFile} from 'node:fs/promises'
import {dirname, join} from 'node:path'
import {scanDependencies} from './dependencies.js'
import {dependencyIntent, dependencyRestriction} from './multilingual.js'
import {isBlockedPath,containsSecretContent} from './sensitive.js'

// Keep path identity conservative. Do not collapse symlink/.., UNC or drive prefixes.
export function canonical(p) {
  if (/^(?:[a-z]:|[/\\])|(?:^|[/\\])\.\.(?:[/\\]|$)/i.test(p)) return p
  return (process.platform==='win32'?p.replaceAll('\\','/'):p).replace(/^(?:\.\/)+/,'').replaceAll('/./','/') || p
}
// Keep the display spelling while using the filesystem's case rules internally.
export function pathKey(p, platform=process.platform) {
  const value=canonical(p)
  return platform==='win32'?value.toLowerCase():value
}
export function allocate(rows,budget,focus) {
  let active=rows.filter(r=>typeof r.text==='string'),left=budget
  while(active.length){
    const share=Math.min(5000,Math.floor(left/active.length))
    const short=active.filter(r=>r.text.length<=share)
    if(!short.length){
      for(const row of active){
        const cap=share+Number(share<5000 && left>share*active.length)
        left-=cap-share
        const lines=row.text.split('\n')
        let start=0
        if(focus && cap>128){
          const hit=sections(row.text).find(b=>b.name===focus)?.start??lines.findIndex(line=>line.includes(focus))
          if(hit>0) start=Math.max(0,lines.slice(0,hit).join('\n').length+1-Math.floor(cap/4))
        }
        if(start){row.startChar=start;row.omittedPrefix=true}
        const original=row.text
        if(start+cap<original.length){
          let end=start+cap,visible=original.slice(start,end),lastCompleteLine=visible.lastIndexOf('\n')
          // Never cut inside the first numbered line: extend to its newline so
          // continuation resumes from the next line without losing text. Keep
          // the extension bounded so one huge minified line cannot blow the
          // context budget; in that case mark the line as truncated instead.
          if(lastCompleteLine<0){
            const nextBreak=original.indexOf('\n',end)
            const extendLimit=Math.min(5000,Math.max(1200,cap))
            if(nextBreak>=0&&nextBreak-start<=extendLimit){visible=original.slice(start,nextBreak);lastCompleteLine=visible.length}
            else if(/^\d+: /.test(original.slice(start,end)))row.partialLine=true
          }
          if(lastCompleteLine>=0){
            const complete=visible.slice(0,lastCompleteLine)
            const numberedLines=[...complete.matchAll(/(?:^|\n)(\d+): /g)]
            const lastLine=numberedLines.length?Number(numberedLines.at(-1)[1]):NaN
            if(Number.isSafeInteger(lastLine)){
              row.resumeLine=lastLine+1
              row.text=complete
            }else row.text=complete||visible
          }else row.text=visible
          row.clipped=row.text.length<original.length||start>0
        }else{
          row.text=original.slice(start)
          row.clipped=start>0
        }
      }
      break
    }
    for(const r of short) left-=r.text.length
    active=active.filter(r=>r.text.length>share)
  }
}
// Across tasks only retain hashed transition counts to rank already declared imports.
const projects=new Map()
export function projectCounts(agent){
  const cwd=agent?.session?.header?.cwd
  if(typeof cwd!=='string'||!cwd)return
  const key=hash(cwd)
  if(!projects.has(key))projects.set(key,new Map())
  if(projects.size>24)projects.delete(projects.keys().next().value)
  return projects.get(key)
}
const states=new WeakMap()
export function memory(agent){
  if(!agent) return {}
  if(!states.has(agent)) states.set(agent,{anchors:new Map(),anchorHashes:new Map(),edges:new Map(),suggestions:new Map(),predicted:new Set(),step:0,epoch:0})
  return states.get(agent)
}
// Abort in-flight work and start a new epoch without discarding literal anchors.
// User turns and ordinary tool calls do not remove earlier tool output from the model context.
export function interrupt(agent){
  if(!agent) return
  const s=memory(agent)
  s.controller?.abort();s.controller=undefined;s.epoch++;s.predicted.clear();s.previous=undefined
}
export function invalidate(agent,clear=false,{keepAnchors=false}={}){
  if(!agent) return
  const s=memory(agent)
  interrupt(agent)
  if(!keepAnchors){s.anchors.clear();s.anchorHashes?.clear();scheduleAnchorSave(agent)}
  if(clear){s.symbols?.clear();s.edges.clear();s.suggestions.clear();s.analyzerCache?.clear();s.coverageFiles?.clear();s.tsAliases=undefined;s.tsAliasesLoaded=false;s.misses=0;s.latency=0;s.errors=0}
}
export function begin(agent,step,user){
  if(!agent)return
  const s=memory(agent)
  if(user){
    s.misses=s.predicted.size?(s.misses||0)+1:s.misses||0
    interrupt(agent)
    s.offered=undefined;s.rereads=undefined
  }
  // Host step counters can restart at 1 on a new user turn. Keep a monotonic
  // session sequence so anchors from earlier turns remain addressable.
  s.step=Math.max(Number.isSafeInteger(step)?step:0,s.step+1)
}
export function observe(agent,path,text,explicit=true){
  if(!agent)return false
  const s=memory(agent),p=canonical(path)
  const hit=explicit && s.predicted.delete(p)
  if(explicit&&s.offered?.has(p))s.rereads.add(p)
  if(hit)s.misses=0
  if(explicit && s.previous && s.previous!==p){
    const learned=projectCounts(agent)
    if(learned){
      const pair=hash(JSON.stringify([s.previous,p]))
      s.pendingPairs??=new Map()
      s.pendingPairs.set(pair,Math.min(100,(s.pendingPairs.get(pair)||0)+1))
      if(s.pendingPairs.size>256)s.pendingPairs.delete(s.pendingPairs.keys().next().value)
      learned.set(pair,Math.min(100,(learned.get(pair)||0)+1))
      if(learned.size>256)learned.delete(learned.keys().next().value)
    }
    const counts=s.edges.get(s.previous)??new Map()
    counts.set(p,(counts.get(p)||0)+1)
    if(counts.size>8)counts.delete(counts.keys().next().value)
    s.edges.set(s.previous,counts)
    if(s.edges.size>64)s.edges.delete(s.edges.keys().next().value)
  }
  if(explicit)s.previous=p
  const deps=new Set(scanDependencies(p,text))
  s.suggestions.set(p,deps)
  if(s.suggestions.size>64)s.suggestions.delete(s.suggestions.keys().next().value)
  return hit
}
export function observeCoverage(agent,paths){
  if(!agent||!Array.isArray(paths))return
  const s=memory(agent)
  s.coverageFiles=new Set(paths.map(canonical).filter(Boolean).slice(0,32))
}
export function predict(agent,paths,input){
  if(!agent || paths.length!==1 || !dependencyIntent.test(input) || dependencyRestriction.test(input))return []
  const s=memory(agent),p=paths[0],counts=s.edges.get(p)??new Map()
  const candidates=new Set(s.suggestions.get(p))
  for(const file of counts.keys())candidates.add(file)
  const learned=projectCounts(agent)
  const score=x=>(counts.get(x)||0)*3+(learned?.get(hash(JSON.stringify([p,x])))||0)
  return [...candidates].filter(x=>x!==p).sort((a,b)=>score(b)-score(a)).slice(0,s.misses>=2||s.cost>600?1:3)
}
const hash=text=>createHash('sha256').update(text).digest('hex')
const eof=/\(End of file - total \d+ lines\)\s*$/
const sensitiveAnchorPath = isBlockedPath
const MAX_ANCHORS=24
const MAX_CACHED_ANCHORS=32
const ANCHOR_CACHE_TTL_MS=7*24*60*60*1000
const anchorDirs=new WeakMap()
const anchorCacheStates=new WeakMap()
const sessionId=agent=>agent?.session?.header?.id
function indexAnchor(s,anchor){
  const paths=s.anchorHashes.get(anchor.key)??new Set()
  paths.add(pathKey(anchor.path))
  s.anchorHashes.set(anchor.key,paths)
}
function unindexAnchor(s,anchor){
  const paths=s.anchorHashes.get(anchor.key)
  if(!paths)return
  paths.delete(pathKey(anchor.path))
  if(!paths.size)s.anchorHashes.delete(anchor.key)
}
function deleteAnchor(s,key){
  const anchor=s.anchors.get(key)
  if(!anchor)return
  s.anchors.delete(key)
  unindexAnchor(s,anchor)
}

function buildAnchor(path,text,{step,partial=false,log=false,changed=false}={}){
  const lines=text.split('\n'),blocks=log?[]:sections(text),blockStarts=new Map()
  for(const b of blocks){
    const starts=blockStarts.get(b.key)??[]
    starts.push(b.start);blockStarts.set(b.key,starts)
  }
  const positions=new Map()
  for(let i=0;i<lines.length;i++)if(lines[i]&&!positions.has(lines[i]))positions.set(lines[i],i)
  return {blocks:blockStarts,path,key:hash(text),text,step,partial,log,lines,positions,changed}
}
function cacheState(agent){
  if(!anchorCacheStates.has(agent))anchorCacheStates.set(agent,{restored:false,promise:Promise.resolve(),timer:null,dirty:false})
  return anchorCacheStates.get(agent)
}
function anchorFile(agent,dir=anchorDirs.get(agent)){
  const id=sessionId(agent)
  return typeof dir==='string'&&typeof id==='string'&&id ? join(dir,'anchors',hash(id)+'.json') : undefined
}
export function configureAnchorCache(agent,dir){
  if(agent&&typeof dir==='string'&&dir)anchorDirs.set(agent,dir)
}
export async function restoreAnchorCache(agent){
  const file=anchorFile(agent),cs=cacheState(agent)
  if(!file||cs.restored)return cs.promise
  cs.restored=true
  cs.promise=(async()=>{
    try{
      const raw=await readFile(file,'utf8'),data=JSON.parse(raw)
      if(!data||data.version!==1||!Array.isArray(data.anchors))return
      if(!Number.isFinite(data.savedAt)||Date.now()-data.savedAt>ANCHOR_CACHE_TTL_MS){await rm(file,{force:true}).catch(()=>{});return}
      const s=memory(agent)
      for(const row of data.anchors.slice(-MAX_CACHED_ANCHORS)){
        if(!row||typeof row.path!=='string'||row.path.length>4096||typeof row.text!=='string'||!row.text||row.text.length>64000)continue
        if(sensitiveAnchorPath(row.path)||containsSecretContent(row.text))continue
        if(s.anchors.has(pathKey(row.path)))continue
        const lines=row.text.split('\n')
        if(lines.length>2000)continue
        const anchor=buildAnchor(canonical(row.path),row.text,{step:Number.isSafeInteger(row.step)?row.step:0,partial:!!row.partial,log:!!row.log,changed:!!row.changed})
        s.anchors.set(pathKey(anchor.path),anchor)
        indexAnchor(s,anchor)
        s.step=Math.max(s.step,anchor.step)
      }
      while(s.anchors.size>MAX_ANCHORS)deleteAnchor(s,s.anchors.keys().next().value)
    }catch{ /* Missing or corrupt cache is non-fatal; dedup starts fresh. */ }
  })()
  return cs.promise
}
async function writeAnchorCache(agent){
  const file=anchorFile(agent)
  if(!file)return
  const s=states.get(agent)
  const rows=[]
  for(const a of s?.anchors.values()??[]){
    if(sensitiveAnchorPath(a.path)||containsSecretContent(a.text)||a.text.length>64000)continue
    rows.push({path:a.path,text:a.text,step:a.step,partial:!!a.partial,log:!!a.log,changed:!!a.changed})
  }
  if(!rows.length){await rm(file,{force:true}).catch(()=>{});return}
  const dir=dirname(file)
  await mkdir(dir,{recursive:true})
  const temp=join(dir,`.${randomUUID()}.tmp`)
  const payload=JSON.stringify({version:1,savedAt:Date.now(),anchors:rows.slice(-MAX_CACHED_ANCHORS)})
  try{
    await writeFile(temp,payload,{flag:'wx',mode:0o600})
    await rename(temp,file)
  }catch(err){await rm(temp,{force:true}).catch(()=>{});throw err}
}
export function scheduleAnchorSave(agent){
  if(!anchorFile(agent))return
  const cs=cacheState(agent)
  cs.dirty=true
  if(cs.timer)return
  cs.timer=setTimeout(()=>{
    cs.timer=null
    cs.promise=cs.promise.then(()=>{if(!cs.dirty)return;cs.dirty=false;return writeAnchorCache(agent)}).catch(()=>{})
  },120)
  cs.timer.unref?.()
}
export async function flushAnchorCache(agent){
  if(!anchorFile(agent))return
  const cs=cacheState(agent)
  if(cs.timer){clearTimeout(cs.timer);cs.timer=null}
  if(!cs.dirty)return cs.promise
  cs.promise=cs.promise.then(()=>{if(!cs.dirty)return;cs.dirty=false;return writeAnchorCache(agent)}).catch(()=>{})
  await cs.promise
}
export async function clearAnchorCache(agent,dir=anchorDirs.get(agent)){
  const s=states.get(agent)
  if(s){s.anchors.clear();s.anchorHashes.clear();anchorCacheStates.set(agent,{restored:true,promise:Promise.resolve(),timer:null,dirty:false})}
  const file=anchorFile(agent,dir)
  if(!file)return
  await rm(file,{force:true}).catch(()=>{})
  await rmdir(dirname(file)).catch(()=>{})
}
// A reference always points directly to a literal, never another reference.
export function encode(agent,path,text,{local,partial=false,log=false,force=false,reuseOnly=false}={}){
  if(!agent||!text||path.length>4096||text.length>64000||isBlockedPath(path)||containsSecretContent(text)||
     (!log&&!partial&&!eof.test(text)))return
  const s=memory(agent),p=canonical(path),pk=pathKey(p),key=hash(text)
  const old=s.anchors.get(pk)
  const exact=[...(local?.values()??[])].filter(a=>a.key===key)
  for(const keyPath of s.anchorHashes.get(key)??[]){
    const anchor=s.anchors.get(keyPath)
    if(anchor&&anchor.step<s.step)exact.push(anchor)
  }
  // A second version of the same path cannot reuse the earlier literal as the latest version.
  if(old?.changed && old.key===key)force=true
  if(old && old.key!==key)old.changed=true
  if(!force && text.length>300){
    for(const a of exact){
      if(log===a.log && !a.changed && a.key===key && a.text===text && !partial && !a.partial && (!log||pathKey(a.path)===pk)){
        return {reuse:a.path,step:a.step,detail:'复用相同的完整输出，显式指定 offset 可重取'}
      }
    }
  }
  if(reuseOnly)return
  const close=a=>{
    const delta=Math.abs(a.text.length-text.length)
    return delta<=4096||delta<=Math.max(a.text.length,text.length)*.35
  }
  const candidates=[...[...(local?.values()??[])].filter(close),...[...s.anchors.values()].filter(a=>a.step<s.step&&close(a))]
  const lines=text.split('\n')
  if(lines.length>2000)return
  const blocks=log?[]:sections(text)
  const shared=a=>{
    if(!blocks.length)return 0
    const seen=new Set()
    for(const b of blocks)if(a.blocks.has(b.key))for(let i=b.start;i<=b.end;i++)seen.add(i)
    return seen.size
  }
  if(!force && text.length>300){
    // Match exact line ranges. Preserve every changed line and the end marker.
    for(const a of candidates.reverse().sort((a,b)=>shared(b)-shared(a)).slice(0,12)){
      if(log||a.log||lines.length<3||a.lines.length<3||((partial||a.partial)&&pathKey(a.path)!==pk))continue
      if(lines.length>1500||a.lines.length>1500)continue
      const matches=new Map(),usedBase=new Map()
      for(const b of blocks){
        const starts=a.blocks.get(b.key)??[],length=b.end-b.start+1
        const j=starts.find(start=>{
          const used=usedBase.get(start)
          if(used&&Array.from({length}).some((_,k)=>used.has(start+k)))return false
          return lines.slice(b.start,b.end+1).every((line,k)=>line===a.lines[start+k])
        })
        if(j!==undefined){
          matches.set(b.start,j)
          let used=usedBase.get(j)
          if(!used)usedBase.set(j,used=new Set())
          for(let k=0;k<length;k++)used.add(j+k)
        }
      }
      const parts=[]
      for(let i=0;i<lines.length;){
        const j=matches.get(i)??a.positions.get(lines[i]);let n=0
        if(j!==undefined)while(i+n<lines.length && lines[i+n]===a.lines[j+n])n++
        if(n && (n>=3||lines[i].length>160)){
          parts.push({lines:[j+1,j+n]});i+=n
        }else{
          if(typeof parts.at(-1)==='string')parts[parts.length-1]+='\n'+lines[i]
          else parts.push(lines[i]);i++
        }
      }
      const delta={base:a.path,step:a.step,parts,format:'按换行拼接，lines 为基准输出正文行号，首行为1，含两端'}
      if(!partial&&!a.partial&&lines.length===a.lines.length){
        const changes=[]
        for(let i=0;i<lines.length && changes.length<=4;i++){
          if(lines[i]!==a.lines[i])changes.push({line:i+1,before:a.lines[i],after:lines[i]})
        }
        if(changes.length>0 && changes.length<=4 && JSON.stringify(changes).length<400){
          delta.changes=changes
          delta.format='完整比对，仅 changes 列出的正文行不同，其余逐行相同，无需补读。parts 按换行拼接，lines 引用基准正文行号（从1起，含两端）。'
        }
      }
      if(JSON.stringify(delta).length+80<text.length)return delta
    }
  }
  if(old && old.step===s.step && old.key!==key){deleteAnchor(s,pk);scheduleAnchorSave(agent);return}
  if(old)unindexAnchor(s,old)
  const anchor=buildAnchor(p,text,{step:s.step,partial,log})
  s.anchors.set(pk,anchor);indexAnchor(s,anchor);local?.set(pk,anchor);scheduleAnchorSave(agent)
  while(s.anchors.size>MAX_ANCHORS)deleteAnchor(s,s.anchors.keys().next().value)
}

const declarationKeywords=new Set(['if','for','while','switch','catch','with','match','return','throw','new','delete','await','yield'])
function declaration(raw) {
  const trimmed=raw.trim()
  const indent=raw.length-trimmed.length
  const heading=/^#{1,6}\s+(.+)$/.exec(trimmed)
  if(heading)return {kind:'paragraph',name:heading[1].slice(0,100),indent,braced:false}
  let m=/^(?:(?:export|default|declare|abstract|sealed|partial|internal|public|private|protected|static|async)\s+)*(class|interface|struct|trait|enum)\s+([\w$]+)/.exec(trimmed)
  if(m)return {kind:'class',name:m[2].slice(0,100),indent,braced:null}
  m=/^module\s+([\w$]+)/.exec(trimmed)
  if(m)return {kind:'class',name:m[1].slice(0,100),indent,braced:null}
  m=/^(?:unsafe\s+)?impl(?:\s*<[^>]*>)?\s+(?:[\w$:<>]+\s+for\s+)?([\w$]+)/.exec(trimmed)
  if(m)return {kind:'class',name:m[1].slice(0,100),indent,braced:null}
  m=/^type\s+([\w$]+)\s+(?:struct|interface)\b/.exec(trimmed)
  if(m)return {kind:'class',name:m[1].slice(0,100),indent,braced:null}
  m=/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([\w$]+)/.exec(trimmed)
  if(m)return {kind:'function',name:m[1].slice(0,100),indent,braced:null}
  m=/^(?:async\s+)?def\s+(?:self\.)?([\w$]+[?!]?)/.exec(trimmed)
  if(m)return {kind:'function',name:m[1].slice(0,100),indent,braced:false}
  m=/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([\w$]+)/.exec(trimmed)
  if(m)return {kind:'function',name:m[1].slice(0,100),indent,braced:null}
  m=/^func\s+(?:\([^)]*\)\s*)?([\w$]+)/.exec(trimmed)
  if(m)return {kind:'function',name:m[1].slice(0,100),indent,braced:null}
  m=/^(?:(?:public|private|internal|fileprivate|open|static|class|override|suspend|inline|operator|tailrec|external)\s+)*(?:func|fun)\s+(?:<[^>]*>\s*)?([\w$]+)/.exec(trimmed)
  if(m)return {kind:'function',name:m[1].slice(0,100),indent,braced:null}
  m=/^(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>/.exec(trimmed)
  if(m)return {kind:'function',name:m[1].slice(0,100),indent,braced:null}
  m=/^\s*\*?\s*(?:(?:public|private|protected|internal|static|async|final|abstract|override|virtual|sealed|synchronized|extern)\s+)*(?:[\w$<>[\],.?]+\s+)?([A-Za-z_$][\w$]*)\s*\([^;{}]*\)\s*(?:throws\s+[\w,.\s]+)?\{\s*$/.exec(raw)
  if(m&&!declarationKeywords.has(m[1])&&!/^[A-Z_]+$/.test(m[1]))return {kind:'function',name:m[1].slice(0,100),indent,braced:true}
  return null
}
const braceCounter=()=>{
  let quote='',escape=false,blockComment=false
  return line=>{
    let n=0,lineComment=false
    for(let i=0;i<line.length;i++){
      const c=line[i],next=line[i+1]
      if(lineComment)break
      if(blockComment){if(c==='*'&&next==='/'){blockComment=false;i++}continue}
      if(quote){if(escape){escape=false;continue}if(c==='\\'){escape=true;continue}if(c===quote)quote='';continue}
      if(c==='/'&&next==='/'){lineComment=true;i++;continue}
      if(c==='/'&&next==='*'){blockComment=true;i++;continue}
      if(c==='"'||c==="'"||c==='`'){quote=c;continue}
      if(c==='{')n++;else if(c==='}')n--
    }
    if(quote&&quote!=='`'&&!escape)quote=''
    return n
  }
}
function maskCode(lines) {
  let quote='',escape=false,blockComment=false
  return lines.map(line=>{
    let out='',lineComment=false
    for(let i=0;i<line.length;i++){
      const c=line[i],next=line[i+1]
      if(lineComment){out+=' ';continue}
      if(blockComment){if(c==='*'&&next==='/'){blockComment=false;out+='  ';i++}else out+=' ';continue}
      if(quote){out+=' ';if(escape)escape=false;else if(c==='\\')escape=true;else if(c===quote)quote='';continue}
      if(c==='/'&&next==='/'){lineComment=true;out+='  ';i++;continue}
      if(c==='/'&&next==='*'){blockComment=true;out+='  ';i++;continue}
      if(c==='"'||c==="'"||c==='`'){quote=c;out+=' ';continue}
      out+=c
    }
    if(quote&&quote!=='`'&&!escape)quote=''
    return out
  })
}
export function sections(text){
  const sourceLines=text.split('\n').map(line=>line.replace(/^\d+: ?/,''))
  const lines=maskCode(sourceLines),blocks=[],covered=new Set()
  for(let i=0;i<lines.length;i++){
    const raw=lines[i]
    if(!raw.trim()||raw.startsWith('(End of file'))continue
    const def=declaration(raw)
    if(!def)continue
    let end=i
    if(def.kind!=='paragraph'){
      const hasBrace=/[{}]/.test(raw)
      if(/^\s*(?:async\s+)?def\s+.*:\s*$|^\s*class\s+.*:\s*$/.test(raw)){
        // Python: indentation-delimited blocks.
        const indent=def.indent
        for(let j=i+1;j<lines.length;j++){
          const line=lines[j]
          if(!line.trim()||line.trimStart().startsWith('#'))continue
          const current=line.length-line.trimStart().length
          if(current<=indent)break
          end=j
        }
      }else if(/^\s*(?:def|class|module)\b/.test(raw)&&!hasBrace){
        // Ruby-style `end`-delimited blocks.
        let depth=1
        for(let j=i+1;j<Math.min(lines.length,i+2000);j++){
          const line=lines[j]
          if(/^\s*(?:def|class|module|if|unless|case|begin|while|until|for|do)\b/.test(line))depth++
          if(/^\s*end\b/.test(line)){depth--;if(depth<=0){end=j;break}}
          end=j
        }
      }else if(hasBrace){
        let balance=0,seen=true;const nextBrace=braceCounter()
        for(let j=i;j<lines.length;j++){
          const delta=nextBrace(lines[j])
          balance+=delta
          end=j
          if(seen&&balance<=0)break
          if(j-i>1000)break
        }
      }else{
        const nextBrace=braceCounter()
        for(let j=i;j<lines.length;j++){
          end=j
          const delta=nextBrace(lines[j])
          if(j>i&&delta)break
          if(/[;)]\s*(?:\{|$)/.test(lines[j]))break
          if(j-i>40)break
        }
      }
    }
    blocks.push({...def,start:i,end})
    for(let j=i;j<=end;j++)covered.add(j)
  }
  for(let i=0;i<lines.length;i++){
    if(covered.has(i)||!sourceLines[i].trim()||sourceLines[i].startsWith('(End of file'))continue
    let end=i
    while(end+1<sourceLines.length&&!covered.has(end+1)&&sourceLines[end+1].trim()&&!sourceLines[end+1].startsWith('(End of file'))end++
    blocks.push({kind:'paragraph',name:'',indent:0,braced:false,start:i,end})
    for(let j=i;j<=end;j++)covered.add(j)
    i=end
  }
  return blocks.sort((a,b)=>a.start-b.start||b.end-a.end).map(b=>({...b,key:hash(sourceLines.slice(b.start,b.end+1).join('\n'))}))
}
