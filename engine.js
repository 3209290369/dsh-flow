import {createHash} from 'node:crypto'
import {scanDependencies} from './dependencies.js'

// Keep path identity conservative. Do not collapse symlink/.., UNC or drive prefixes.
export function canonical(p) {
  if (/^(?:[a-z]:|[/\\])|(?:^|[/\\])\.\.(?:[/\\]|$)/i.test(p)) return p
  return (process.platform==='win32'?p.replaceAll('\\','/'):p).replace(/^(?:\.\/)+/,'').replaceAll('/./','/') || p
}
export function allocate(rows,budget,focus) {
  let active=rows.slice(),left=budget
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
        if(start+cap<row.text.length)row.resumeLine=row.text.slice(0,start+cap).split('\n').length
        row.text=row.text.slice(start,start+cap)
        row.clipped=true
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
  if(!states.has(agent)) states.set(agent,{anchors:new Map(),edges:new Map(),suggestions:new Map(),predicted:new Set(),step:0,epoch:0})
  return states.get(agent)
}
export function invalidate(agent,clear=false){
  if(!agent) return
  const s=memory(agent)
  s.controller?.abort();s.controller=undefined;s.epoch++;s.anchors.clear();s.predicted.clear();s.previous=undefined
  if(clear){s.symbols?.clear();s.edges.clear();s.suggestions.clear();s.analyzerCache?.clear();s.coverageFiles?.clear();s.tsAliases=undefined;s.tsAliasesLoaded=false;s.misses=0;s.latency=0;s.errors=0}
}
export function begin(agent,step,user){
  if(!agent)return
  const s=memory(agent)
  if(user){
    s.misses=s.predicted.size?(s.misses||0)+1:s.misses||0
    invalidate(agent)
    s.offered=undefined;s.rereads=undefined
  }
  s.step=step??s.step+1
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
  s.coverageFiles=new Set(paths.map(canonical).filter(Boolean).slice(0,8))
}
export function predict(agent,paths,input){
  if(!agent || paths.length!==1 || !/依赖|关联文件|调用链|相关模块|dependencies/i.test(input) || /仅(?!输出|返回|回答)|只(?!输出|返回|回答)|不要|禁止|不许|无需|排除|不含|除了|不读|不看|without|only/i.test(input))return []
  const s=memory(agent),p=paths[0],counts=s.edges.get(p)??new Map()
  const candidates=new Set(s.suggestions.get(p))
  for(const file of counts.keys())candidates.add(file)
  const learned=projectCounts(agent)
  const score=x=>(counts.get(x)||0)*3+(learned?.get(hash(JSON.stringify([p,x])))||0)
  return [...candidates].filter(x=>x!==p).sort((a,b)=>score(b)-score(a)).slice(0,s.misses>=2||s.cost>600?1:3)
}
const hash=text=>createHash('sha256').update(text).digest('hex')
const eof=/\(End of file - total \d+ lines\)\s*$/
// A reference always points directly to a literal, never another reference.
export function encode(agent,path,text,{local,partial=false,log=false,force=false}={}){
  if(!agent||!text||path.length>4096||text.length>64000||(!log&&!partial&&!eof.test(text)))return
  const s=memory(agent),p=canonical(path),key=hash(text)
  const old=s.anchors.get(p)
  const candidates=[...(local?.values()??[]),...[...s.anchors.values()].filter(a=>a.step<s.step)]
  const lines=text.split('\n')
  if(lines.length>2000)return
  const blocks=log?[]:sections(text)
  const shared=a=>{
    if(!blocks.length)return 0
    const seen=new Set()
    for(const b of blocks)if(a.blocks.has(b.key))for(let i=b.start;i<=b.end;i++)seen.add(i)
    return seen.size
  }
  // A second version of the same path cannot reuse the earlier literal as the latest version.
  if(old?.changed && old.key===key)force=true
  if(old && old.key!==key)old.changed=true
  if(!force && text.length>300){
    for(const a of candidates){
      if(log===a.log && !a.changed && a.key===key && a.text===text && !partial && !a.partial && (!log||a.path===p)){
        return {reuse:a.path,step:a.step,detail:'复用相同的完整输出，显式指定 offset 可重取'}
      }
    }
    // Match exact line ranges. Preserve every changed line and the end marker.
    for(const a of candidates.reverse().sort((a,b)=>shared(b)-shared(a)).slice(0,12)){
      if(log||a.log||lines.length<3||a.lines.length<3||((partial||a.partial)&&a.path!==p))continue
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
  if(old && old.step===s.step && old.key!==key){s.anchors.delete(p);return}
  const blockStarts=new Map()
  for(const b of blocks){
    const starts=blockStarts.get(b.key)??[]
    starts.push(b.start);blockStarts.set(b.key,starts)
  }
  const anchor={blocks:blockStarts,path:p,key,text,step:s.step,partial,log,lines,positions:new Map()}
  for(let i=0;i<lines.length;i++)if(lines[i]&&!anchor.positions.has(lines[i]))anchor.positions.set(lines[i],i)
  s.anchors.set(p,anchor);local?.set(p,anchor)
  while(s.anchors.size>24)s.anchors.delete(s.anchors.keys().next().value)
}

const declarationKeywords=new Set(['if','for','while','switch','catch','with','match','return','throw','new','delete','await','yield'])
function declaration(raw) {
  const trimmed=raw.trim()
  const indent=raw.length-trimmed.length
  const heading=/^#{1,6}\s+(.+)$/.exec(trimmed)
  if(heading)return {kind:'paragraph',name:heading[1].slice(0,100),indent,braced:false}
  let m=/^(?:(?:export|default|declare|abstract|sealed|partial|internal|public|private|protected|static|async)\s+)*(class|interface|struct|trait|enum)\s+([\w$]+)/.exec(trimmed)
  if(m)return {kind:'class',name:m[2].slice(0,100),indent,braced:null}
  m=/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([\w$]+)/.exec(trimmed)
  if(m)return {kind:'function',name:m[1].slice(0,100),indent,braced:null}
  m=/^(?:async\s+)?def\s+([\w$]+)/.exec(trimmed)
  if(m)return {kind:'function',name:m[1].slice(0,100),indent,braced:false}
  m=/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([\w$]+)/.exec(trimmed)
  if(m)return {kind:'function',name:m[1].slice(0,100),indent,braced:null}
  m=/^func\s+(?:\([^)]*\)\s*)?([\w$]+)/.exec(trimmed)
  if(m)return {kind:'function',name:m[1].slice(0,100),indent,braced:null}
  m=/^(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>/.exec(trimmed)
  if(m)return {kind:'function',name:m[1].slice(0,100),indent,braced:null}
  m=/^\s*(?:(?:public|private|protected|internal|static|async|final|abstract|override|virtual|sealed|synchronized|extern)\s+)*(?:[\w$<>[\],.?]+\s+)?([A-Za-z_$][\w$]*)\s*\([^;{}]*\)\s*(?:throws\s+[\w,.\s]+)?\{\s*$/.exec(raw)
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
      if(/^\s*(?:async\s+)?def\s+|^\s*class\s+.*:\s*$/.test(raw)){
        const indent=def.indent
        for(let j=i+1;j<lines.length;j++){
          const line=lines[j]
          if(!line.trim()||line.trimStart().startsWith('#'))continue
          const current=line.length-line.trimStart().length
          if(current<=indent)break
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
