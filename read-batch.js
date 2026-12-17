import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { schedule } from './adaptive.js'
import { allocate, canonical, encode, memory, observe } from './engine.js'
import { tokenDelta } from './token-meter.js'
import { hostConcurrencyLimit } from './host-limiter.js'
import { isBlockedPath, sanitizeContent } from './sensitive.js'
import { filePattern } from './workflow-config.js'

const capacity = new WeakMap()
export function resetBatchCapacity(agent){capacity.delete(agent)}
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
async function dispatch(tools,exec,calls,parallel,epoch){
  const {agent,signal,toolStep}=exec
  const launch=calls=>tools.execute({calls,agent,signal,toolStep,maxParallelToolCalls:Math.min(parallel,calls.length)})
  if(!agent||(!toolStep && !exec.pipeline))return {...await launch(calls),merged:0}
  const pipeline=async entries=>{
    const results=await Promise.all(entries.map(c=>schedule(agent,parallel,exec.priority??0,signal,async()=>{
      let item
      try{item=(await launch([c])).results[0]}
      catch(error){
        signal?.throwIfAborted()
        if(error?.name==='AbortError')throw error
        item={callId:c.id,result:{isError:true,content:[{type:'text',text:'读取异常，请单独核对该文件。'}]}}
      }
      if(item?.callId!==c.id)throw Error('读取结果与请求不匹配')
      exec.onRead?.(c,item.result)
      return item
    })))
    return {results}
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
  for(const {c,slot} of fresh)pipeline([c]).then(({results})=>slot.resolve(results[0].result),slot.reject)
    .finally(()=>{if(pool.get(c.arguments)===slot)pool.delete(c.arguments)})
  const values=await Promise.all(jobs)
  return {merged:calls.length-fresh.length,results:values.map((result,i)=>({callId:calls[i].id,result}))}
}

export async function batch(tools, options, exec, budget=textBudget(exec.agent)) {
  const {paths,limit=80,offset,focus,auto=false}=options
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > 8 ||
      paths.some(p => typeof p !== 'string' || !p.trim() || p.length > 4096) ||
      (offset!==undefined && (!Number.isSafeInteger(offset)||offset<1)) || !Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw Error('提供 1–8 个文件路径，行数限制为 1–200。')
  }
  const files = [...new Set(paths.map(canonical))]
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
  for (let round = 0; pending.length && round < 2; round++) {
    exec.signal?.throwIfAborted()
    const calls = pending.map(i => ({
      id: `flow-${randomUUID()}`, name: 'read',
      arguments: JSON.stringify({ file_path: files[i], limit,offset })
    }))
    const response=await dispatch(tools,{...exec,pipeline:options.pipeline||!!exec.toolStep,priority:options.priority},calls,round?Math.min(2,parallel):parallel,epoch)
    merged+=response.merged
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
    const slow=state.latency && elapsed>Math.max(500,state.latency*3)
    const nextCapacity=retries||failures||slow?Math.max(1,Math.floor(parallel/2)):Math.min(maxParallel,parallel+1)
    capacity.set(exec.agent,nextCapacity)
    state.policyConcurrency=nextCapacity
    state.latency=state.latency?state.latency*.75+elapsed*.25:elapsed
  }
  allocate(results,budget,focus)
  const local=new Map()
  let predictionRereads=0
  const packed=(offset!==undefined || (!auto && options.limit!==undefined)?results:compact(results)).map(row=>{
    if(!row.ok || !row.text || row.redacted || !exec.agent || state.epoch!==epoch)return row
    if(filePattern.test(row.path)&&!isBlockedPath(row.path)&&observe(exec.agent,row.path,row.text,!auto))predictionRereads++
    if(offset!==undefined)return row
    if(row.clipped && (row.omittedPrefix||row.resumeLine||!/^1: /u.test(row.text)))return row
    const delta=encode(exec.agent,row.path,row.text,{local,partial:row.clipped,force:!auto && options.limit!==undefined})
    if(!delta || JSON.stringify(delta).length>=row.text.length)return row
    return {path:row.path,ok:true,clipped:row.clipped,nextLine:row.nextLine,...delta}
  })
  const before=JSON.stringify(results),after=JSON.stringify(packed)
  const charsRemoved=Math.max(0,before.length-after.length)
  const priced=tokenDelta(before,after)
  return JSON.stringify({ predictionRereads,merged,parallel,hostLimit:maxParallel,charsRemoved,tokensRemoved:priced.tokens,tokenMeasurement:priced.source, elapsedMs: Math.round(performance.now() - started),
    duplicatesSkipped: paths.length - files.length, retries, limit, results: packed })
}

export function compact(results) {
  const seen = new Map()
  return results.map(row => {
    if (!row.ok || row.clipped || row.text.length < 100 ||
        !/\(End of file - total \d+ lines\)\s*$/.test(row.text)) return row
    const first = seen.get(row.text)
    if (first === undefined) {
      seen.set(row.text, row.path)
      return row
    }
    const ref = { path: row.path, ok: true, sameTextAs: first }
    return JSON.stringify(ref).length < JSON.stringify(row).length ? ref : row
  })
}

export async function completeRead(tools,args,exec,budget=textBudget(exec.agent)) {
  const path=canonical(args.paths[0]),parts=[]
  let offset=1,last,meta={elapsedMs:0,duplicatesSkipped:0,retries:0,merged:0,charsRemoved:0,tokensRemoved:0,tokenMeasurement:'unavailable'},used=0
  for(let page=0;page<32;page++){
    const remaining=budget-used
    if(remaining<600)break
    const raw=await batch(tools,{paths:[path],offset,limit:200},exec,remaining)
    const report=JSON.parse(raw),row=report.results[0]
    if(!row)return raw
    if(page===0&&!row.ok)return raw
    for(const key of Object.keys(meta))if(key!=='tokenMeasurement')meta[key]+=report[key]||0
    if(report.tokenMeasurement==='host-token-meter')meta.tokenMeasurement='host-token-meter'
    const body=row.text.replace(/\n?\(Showing lines \d+-\d+ of \d+\. Use offset=\d+ to continue\.\)\s*$/i,'')
    parts.push(body);used+=body.length;last=row
    if(!row.clipped)break
    const next=row.resumeLine?offset+row.resumeLine-1:row.nextLine
    if(!next||next<=offset)break
    offset=next
  }
  if(!last)return JSON.stringify({...meta,tokensRemoved:0,limit:200,results:[{path,ok:false,clipped:true,text:'上下文不足，未读取。'}]})
  const text=parts.join('\n')
  return JSON.stringify({...meta,limit:200,
    results:[{...last,path,text,clipped:!!last.clipped}]})
}