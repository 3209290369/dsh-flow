import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { schedule } from './adaptive.js'
import { allocate, canonical, encode, memory, observe, pathKey } from './engine.js'
import { tokenDelta } from './token-meter.js'
import { hostConcurrencyLimit } from './host-limiter.js'
import { containsSecretContent, isBlockedPath, sanitizeContent } from './sensitive.js'
import { filePattern } from './workflow-config.js'

const capacity = new WeakMap()
const pagedReads = new WeakMap()
export function resetBatchCapacity(agent){capacity.delete(agent);pagedReads.delete(agent)}
export const wrapper = /^<path>[^\r\n]+<\/path>\r?\n<type>file<\/type>\r?\n<content>\r?\n([\s\S]*)\r?\n<\/content>$/

// Use the last completed request as an estimate, never as an exact token balance.
export function textBudget(agent,extra=0) {
  try {
    const session=agent?.session
    const window=session?.requestContext?.()?.contextWindow
    if (!Number.isFinite(window) || window<=0) return 16000
    const events=session.snapshotEvents()
    const last=events.findLast(e=>e.type==='assistant/message' && e.data?.usage)
    const used=last?.data?.usage?.totalTokens ?? 0
    if (!Number.isFinite(used)) return 16000
    const free=window-used-extra
    if (free<2000) return 0
    return Math.min(16000,Math.max(1600,Math.floor((free-2048)/2)))
  } catch { return 16000 }
}

const inflight=new WeakMap()
function lastDisplayedLine(text){
  const body=text.replace(/\n?\((?:Showing lines \d+-\d+ of \d+\. Use offset=\d+ to continue\.|End of file - total \d+ lines)\)\s*$/i,'')
  let last
  for(const match of body.matchAll(/(?:^|\n)(\d+): [^\r\n]*/g)){
    const line=Number(match[1])
    if(Number.isSafeInteger(line))last=line
  }
  return last
}
function collectCompletePageAnchors(agent,rows,epoch){
  if(!agent)return
  let pages=pagedReads.get(agent)
  if(!pages)pagedReads.set(agent,pages=new Map())
  for(const row of rows){
    const key=pathKey(row.path)
    if(!row.ok||row.redacted||row.omittedPrefix||typeof row.text!=='string'||containsSecretContent(row.text)){
      pages.delete(key);continue
    }
    const body=row.text.replace(/\n?\((?:Showing lines \d+-\d+ of \d+\. Use offset=\d+ to continue\.|End of file - total \d+ lines)\)\s*$/i,'')
    const numbered=[...body.matchAll(/(?:^|\n)(\d+): ([^\r\n]*)/g)]
    if(!numbered.length){pages.delete(key);continue}
    let entry=pages.get(key)
    if(!entry||entry.epoch!==epoch)entry={path:row.path,epoch,lines:new Map(),total:undefined,bytes:0}
    const pageLines=numbered.map(match=>[Number(match[1]),match[2]===undefined?'':`${match[1]}: ${match[2]}`])
    let conflict=false
    for(const [line,text] of pageLines){
      const existing=entry.lines.get(line)
      if(existing!==undefined&&existing!==text){conflict=true;break}
    }
    if(conflict){
      entry={path:row.path,epoch,lines:new Map(),total:undefined,bytes:0}
      if(pageLines[0][0]!==1){pages.delete(key);continue}
    }
    const eofMatch=/\(End of file - total (\d+) lines\)\s*$/.exec(row.text)
    if(eofMatch){
      const total=Number(eofMatch[1])
      if(entry.total!==undefined&&entry.total!==total){pages.delete(key);continue}
      entry.total=total
    }
    for(const [line,text] of pageLines){
      if(line<1||line>2000)continue
      if(!entry.lines.has(line)){entry.lines.set(line,text);entry.bytes+=text.length+1}
    }
    if(entry.bytes>64000){pages.delete(key);continue}
    if(entry.total!==undefined&&entry.lines.size>=entry.total){
      let complete=true
      const lines=[]
      for(let line=1;line<=entry.total;line++){
        const text=entry.lines.get(line)
        if(text===undefined){complete=false;break}
        lines.push(text)
      }
      if(complete){
        encode(agent,entry.path,`${lines.join('\n')}\n(End of file - total ${entry.total} lines)`)
        pages.delete(key)
        continue
      }
    }
    pages.set(key,entry)
  }
  while(pages.size>8)pages.delete(pages.keys().next().value)
}
async function dispatch(tools,exec,calls,parallel,epoch){
  const {agent,signal,toolStep}=exec
  const launch=calls=>tools.execute({calls,agent,signal,toolStep,maxParallelToolCalls:Math.min(parallel,calls.length)})
  if(!agent||(!toolStep && !exec.pipeline))return {...await launch(calls),merged:0}
  const pipeline=async entries=>{
    const settled=await Promise.all(entries.map(c=>schedule(agent,parallel,exec.priority??0,signal,async()=>{
      const started=performance.now()
      let item
      try{item=(await launch([c])).results[0]}
      catch(error){
        signal?.throwIfAborted()
        if(error?.name==='AbortError')throw error
        item={callId:c.id,result:{isError:true,content:[{type:'text',text:'读取异常，请单独核对该文件。'}]}}
      }
      if(item?.callId!==c.id)throw Error('读取结果与请求不匹配')
      const elapsedMs=Math.max(0,performance.now()-started)
      exec.onRead?.(c,item.result,elapsedMs)
      return {item,elapsedMs}
    })))
    return {results:settled.map(({item})=>item),timings:settled.map(({elapsedMs})=>elapsedMs)}
  }
  if(!toolStep)return {...await pipeline(calls),merged:0}
  const pool=inflight.get(agent)??new Map()
  inflight.set(agent,pool)
  const fresh=[],jobs=[]
  for(const c of calls){
    const prior=pool.get(c.arguments)
    if(prior && prior.tools===tools && prior.signal===signal && prior.toolStep===toolStep && prior.epoch===epoch) jobs.push(prior.promise)
    else {
      const slot={tools,signal,toolStep,epoch,...Promise.withResolvers()}
      pool.set(c.arguments,slot);fresh.push({c,slot});jobs.push(slot.promise)
    }
  }
  for(const {c,slot} of fresh)pipeline([c]).then(({results,timings})=>slot.resolve({result:results[0].result,elapsedMs:timings[0]}),slot.reject)
    .finally(()=>{if(pool.get(c.arguments)===slot)pool.delete(c.arguments)})
  const values=await Promise.all(jobs)
  return {merged:calls.length-fresh.length,results:values.map((value,i)=>({callId:calls[i].id,result:value.result})),
    timings:values.map(value=>value.elapsedMs)}
}

export async function batch(tools, options, exec, budget=textBudget(exec.agent)) {
  const {paths,limit=80,offset,focus,auto=false}=options
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > 8 ||
      paths.some(p => typeof p !== 'string' || !p.trim() || p.length > 4096) ||
      (offset!==undefined && (!Number.isSafeInteger(offset)||offset<1)) || !Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw Error('提供 1–8 个文件路径，行数限制为 1–200。')
  }
  const files=[],seenPaths=new Set()
  for(const raw of paths){
    const display=canonical(raw),key=pathKey(display)
    if(!seenPaths.has(key)){seenPaths.add(key);files.push(display)}
  }
  const state=memory(exec.agent),epoch=state.epoch
  let merged=0,backoff=0
  const started = performance.now()
  const maxParallel=hostConcurrencyLimit()
  const parallel = Math.min(maxParallel, capacity.get(exec.agent) ?? state.policyConcurrency ?? maxParallel)
  const perFile = Math.min(5000,Math.floor(budget/files.length))
  if (!perFile) return JSON.stringify({elapsedMs:0,duplicatesSkipped:0,retries:0,limit,skipped:'context',
    results:files.map(path=>({path,ok:false,clipped:true,text:'上下文不足，未读取。'}))})
  const results = new Array(files.length)
  let pending = []
  files.forEach((path,i)=>{
    if(isBlockedPath(path))results[i]={path,ok:false,clipped:true,sensitive:true,text:'敏感凭据文件已跳过，未读取。'}
    else pending.push(i)
  })
  let retries = 0
  const durations = []
  for (let round = 0; pending.length && round < 2; round++) {
    exec.signal?.throwIfAborted()
    const calls = pending.map(i => ({
      id: `flow-${randomUUID()}`, name: 'read',
      arguments: JSON.stringify({ file_path: files[i], limit,offset })
    }))
    const response=await dispatch(tools,{...exec,pipeline:options.pipeline||!!exec.toolStep,priority:options.priority},calls,round?Math.min(2,parallel):parallel,epoch)
    merged+=response.merged
    for(const duration of response.timings??[])if(Number.isFinite(duration)&&duration>=0)durations.push(duration)
    exec.signal?.throwIfAborted()
    const retry = []
    for (const [j, index] of pending.entries()) {
      const item = response.results[j]
      if (item?.callId !== calls[j].id) throw Error('读取结果与请求不匹配')
      const r = item.result
      const code = r.error?.info?.code
      if (!round && r.isError && ['EAGAIN', 'EBUSY', 'ETIMEDOUT'].includes(code)) {
        backoff=Math.max(backoff,code==='ETIMEDOUT'?300:code==='EBUSY'?120:50)
        retry.push(index)
        continue
      }
      const body = r.content?.filter(x => x.type === 'text').map(x => x.text).join('\n') || ''
      const raw = r.isError ? body : body.replace(wrapper, '$1')
      const more=/Use offset=(\d+) to continue\.\)\s*$/i.exec(raw)
      if(focus&&raw.includes(focus)&&state.epoch===epoch&&exec.agent){
        const hit=raw.split('\n').findIndex(x=>x.includes(focus))
        state.symbols??=new Map()
        state.symbols.set(files[index],new Map([[focus,(offset??1)+hit]]))
        if(state.symbols.size>32)state.symbols.delete(state.symbols.keys().next().value)
      }
      const clean=r.isError?raw:sanitizeContent(raw)
      const redacted=!r.isError&&clean!==raw
      results[index] = {
        ...(more?{nextLine:Number(more[1])}:{}),
        ...(redacted?{redacted:true}:{}),
        path: files[index], ok: !r.isError && !!raw,
        text: clean || '没有文本结果，请用原生工具核对。',
        clipped: /(?:showing lines|use offset|more lines|truncated)/i.test(raw.slice(-180)) && !/\(End of file - total \d+ lines\)\s*$/.test(raw)
      }
    }
    pending = retry
    retries += retry.length
    if (retry.length) await delay(Math.min(600,backoff*(1+(state.errors||0))), undefined, { signal: exec.signal })
  }
  const elapsed=performance.now()-started
  if(exec.agent && state.epoch===epoch && auto){
    state.cost=state.cost?state.cost*.8+elapsed*.2:elapsed
    state.samples=(state.samples||0)+1
  }
  if(exec.agent && state.epoch===epoch && files.length>1){
    const failures=results.filter(r=>!r.ok).length
    state.errors=retries?Math.min(3,(state.errors||0)+1):0
    const sorted=durations.sort((a,b)=>a-b)
    const median=sorted.length?sorted[Math.floor(sorted.length/2)]:elapsed
    const p95=sorted.length?sorted[Math.min(sorted.length-1,Math.ceil(sorted.length*.95)-1)]:elapsed
    // A single slow file should not make an otherwise healthy batch reduce
    // concurrency. Use the per-file median for the control signal and retain
    // p95 as a diagnostic for future policy tuning.
    const slow=state.latency && median>Math.max(500,state.latency*2.5)
    const nextCapacity=retries||failures||slow?Math.max(1,Math.floor(parallel/2)):Math.min(maxParallel,parallel+1)
    capacity.set(exec.agent,nextCapacity)
    state.policyConcurrency=nextCapacity
    state.latency=state.latency?state.latency*.75+median*.25:median
    state.latencyP95=state.latencyP95?state.latencyP95*.75+p95*.25:p95
  }
  // Collapse complete duplicates before the context budget can clip their
  // bodies. A reference has no text and therefore receives no budget.
  const prepared=offset!==undefined?results:compact(results)
  allocate(prepared,budget,focus)
  for(const row of prepared){
    if(!row.ok||!row.clipped||typeof row.text!=='string'||row.partialLine)continue
    const last=lastDisplayedLine(row.text)
    const next=row.resumeLine??(last===undefined?undefined:last+1)
    if(next!==undefined){
      row.nextLine=next
      row.resumeLine=next
    }
  }
  if(offset!==undefined&&!exec.completePage&&!exec.deferEncoding&&state.epoch===epoch)collectCompletePageAnchors(exec.agent,prepared,epoch)
  const local=new Map()
  let predictionRereads=0
  const packed=prepared.map(row=>{
    if(!row.ok || !row.text || row.redacted || !exec.agent || state.epoch!==epoch)return row
    if(!exec.matchOnly&&filePattern.test(row.path)&&!isBlockedPath(row.path)&&observe(exec.agent,row.path,row.text,!auto))predictionRereads++
    if(offset!==undefined||exec.deferEncoding)return row
    if(row.clipped && (row.omittedPrefix||row.resumeLine||row.partialLine||!/^1: /u.test(row.text)))return row
    const delta=encode(exec.agent,row.path,row.text,{local,partial:row.clipped,force:!auto && options.limit!==undefined})
    if(!delta || JSON.stringify(delta).length>=row.text.length)return row
    return {path:row.path,ok:true,clipped:row.clipped,nextLine:row.nextLine,...delta}
  })
  const before=JSON.stringify(results),after=JSON.stringify(packed)
  const charsRemoved=Math.max(0,before.length-after.length)
  const priced=charsRemoved>0?tokenDelta(before,after):{tokens:0,source:'unavailable'}
  return JSON.stringify({ predictionRereads,merged,parallel,hostLimit:maxParallel,charsRemoved,tokensRemoved:priced.tokens,tokenMeasurement:priced.source, elapsedMs: Math.round(performance.now() - started),
    duplicatesSkipped: paths.length - files.length, retries, limit, results: packed })
}

export function compact(results) {
  const seen = new Map(), redirects = new Map()
  // Keep literals used by range deltas, whose base path and step must agree.
  const bases = new Set(results.map(row => row.base).filter(Boolean))
  return results.map(row => {
    const redirected = redirects.get(row.sameTextAs)
    if (redirected !== undefined) return {...row,sameTextAs:redirected}
    if (!row.ok || typeof row.text !== 'string' || row.clipped || row.redacted || row.fromLine > 1 ||
        !/\(End of file - total \d+ lines\)\s*$/.test(row.text)) return row
    const hash = createHash('sha256').update(row.text).digest('hex')
    const first = seen.get(hash)
    if (first === undefined) {
      seen.set(hash, row.path)
      return row
    }
    if (first === row.path || bases.has(row.path)) return row
    const ref = {path:row.path,ok:true,sameTextAs:first}
    if (JSON.stringify(ref).length >= JSON.stringify(row).length) return row
    redirects.set(row.path,first)
    return ref
  })
}

// Compare whole numbered lines. Blank separators and the host continuation
// footer describe the page boundaries and are not part of the file.
function numberedPage(text,offset){
  const total=/\(End of file - total (\d+) lines\)\s*$/i.exec(text)
  const body=text.replace(/(?:\r?\n)+\((?:Showing lines \d+-\d+ of \d+\. Use offset=\d+ to continue\.|End of file - total \d+ lines)\)\s*$/i,'')
  const lines=body.replace(/(?:\r?\n)+$/,'').split(/\r?\n/)
  if(!lines.every((line,i)=>line.startsWith(`${offset+i}: `)))return
  return {lines,total:total?Number(total[1]):undefined}
}
const sameLines=(base,lines,offset)=>lines.length+offset-1<=base.length&&
  lines.every((line,i)=>line===base[offset+i-1])

async function matchRemainingPages(tools,exec,path,prefix,offset,pagesLeft,epoch,record){
  const state=memory(exec.agent)
  const first=numberedPage(prefix,1)
  if(state.epoch!==epoch||!first||first.total!==undefined||first.lines.length+1!==offset)return
  let candidates=[]
  for(const anchor of state.anchors?.values()??[]){
    if(anchor.changed||anchor.partial||anchor.log||anchor.step>=state.step||anchor.text.length<=prefix.length)continue
    const base=numberedPage(anchor.text,1)
    if(base&&base.total===base.lines.length&&sameLines(base.lines,first.lines,1))candidates.push({anchor,lines:base.lines})
  }
  for(let page=0;page<pagesLeft&&candidates.length;page++){
    const report=JSON.parse(await batch(tools,{paths:[path],offset,limit:200},{...exec,matchOnly:true},5000))
    record(report)
    const row=report.results[0]
    if(state.epoch!==epoch||!row?.ok||row.redacted||containsSecretContent(row.text))return
    const part=numberedPage(row.text,offset)
    if(!part)return
    candidates=candidates.filter(c=>sameLines(c.lines,part.lines,offset))
    const next=offset+part.lines.length
    if(!row.clipped){
      for(const {anchor,lines} of candidates){
        if(part.total!==lines.length||next!==lines.length+1||state.anchors.get(pathKey(anchor.path))!==anchor)continue
        const delta=encode(exec.agent,path,anchor.text,{reuseOnly:true})
        if(delta)return {delta,text:anchor.text}
      }
      return
    }
    if((row.resumeLine??row.nextLine)!==next)return
    offset=next
    candidates=candidates.filter(c=>offset<=c.lines.length)
  }
}

export async function completeRead(tools,args,exec,budget=textBudget(exec.agent)) {
  const path=canonical(args.paths[0]),parts=[],visiblePages=[]
  const request={...exec,completePage:true},state=memory(exec.agent),epoch=state.epoch
  let offset=1,last,redacted=false,page=0,used=0
  const meta={elapsedMs:0,duplicatesSkipped:0,retries:0,merged:0,charsRemoved:0,tokensRemoved:0,tokenMeasurement:'unavailable'}
  const record=report=>{
    for(const key of Object.keys(meta))if(key!=='tokenMeasurement')meta[key]+=report[key]||0
    if(report.tokenMeasurement==='host-token-meter')meta.tokenMeasurement='host-token-meter'
  }
  for(;page<32;page++){
    const remaining=budget-used
    if(remaining<600)break
    const raw=await batch(tools,{paths:[path],offset,limit:200},request,remaining)
    const report=JSON.parse(raw),row=report.results[0]
    if(!row)return raw
    if(page===0&&!row.ok)return raw
    record(report)
    const body=row.text.replace(/(?:\r?\n)+\(Showing lines \d+-\d+ of \d+\. Use offset=\d+ to continue\.\)\s*$/i,'')
    parts.push(body);visiblePages.push(row);used+=body.length+Number(page>0);last=row
    redacted||=!!row.redacted
    if(!row.ok||!row.clipped)break
    const next=row.resumeLine??row.nextLine
    if(!next||next<=offset)break
    offset=next
  }
  if(!last)return JSON.stringify({...meta,tokensRemoved:0,limit:200,results:[{path,ok:false,clipped:true,text:'上下文不足，未读取。'}]})
  const text=parts.join('\n')
  const full={...last,path,text,clipped:!last.ok||!!last.clipped,...(redacted?{redacted:true}:{})}
  let result=full
  if(!exec.deferEncoding&&exec.agent&&state.epoch===epoch&&full.ok&&!redacted){
    const match=full.clipped&&budget-used<600
      ? await matchRemainingPages(tools,request,path,text,offset,32-page,epoch,record)
      : undefined
    const delta=match?.delta??(!full.clipped?encode(exec.agent,path,text):undefined)
    if(delta){
      const encoded={path,ok:true,clipped:false,...delta}
      const before=JSON.stringify(match?{path,ok:true,clipped:false,text:match.text}:full),after=JSON.stringify(encoded)
      if(after.length<before.length){
        result=encoded
        meta.charsRemoved+=before.length-after.length
        const priced=tokenDelta(before,after)
        meta.tokensRemoved+=priced.tokens
        if(priced.source==='host-token-meter')meta.tokenMeasurement='host-token-meter'
      }
    }
  }
  if(result===full&&full.clipped&&!redacted&&!exec.deferEncoding&&state.epoch===epoch)
    collectCompletePageAnchors(exec.agent,visiblePages,epoch)
  return JSON.stringify({...meta,limit:200,results:[result]})
}
