import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { canonical, memory, pathKey } from './engine.js'
import { batch, completeRead, textBudget } from './read-batch.js'

const cursorBuckets=new WeakMap()
let cursorSequence=0
const MAX_PROGRESSIVE_WORKERS=8
const fullFile=/\(End of file - total \d+ lines\)\s*$/
function contentHash(row){
  if(!row?.ok||row.clipped||row.redacted||typeof row.text!=='string'||!fullFile.test(row.text))return
  return createHash('sha256').update(row.text).digest('hex')
}
export function resetReadCursors(agent) {
  const bucket=cursorBuckets.get(agent)
  if(bucket)for(const cursor of bucket.values())abortCursor(cursor,'cleared')
  cursorBuckets.delete(agent)
}
function abortCursor(cursor,reason) {
  if(cursor.closed)return
  cursor.closed=reason
  cursor.controller.abort(new Error(reason))
  for(const wake of cursor.waiters.splice(0))wake()
}
function bucketFor(agent) {
  let bucket=cursorBuckets.get(agent)
  if(!bucket){bucket=new Map();cursorBuckets.set(agent,bucket)}
  const cutoff=Date.now()-10*60*1000
  for(const cursor of bucket.values())if(cursor.createdAt<cutoff)abortCursor(cursor,'expired')
  while(bucket.size>=16){
    const oldest=bucket.values().next().value
    abortCursor(oldest,'capacity')
    bucket.delete(oldest.id)
  }
  return bucket
}
async function cursorPath(dir,id){return join(dir,'cursors',createHash('sha256').update(id).digest('hex')+'.json')}
async function saveCursor(cursor,dir){
  if(!dir||cursor.closed)return
  try{
    await mkdir(join(dir,'cursors'),{recursive:true})
    const temp=`${await cursorPath(dir,cursor.id)}.${randomUUID()}`
    await writeFile(temp,JSON.stringify({id:cursor.id,sessionId:cursor.sessionId,createdAt:cursor.createdAt,
      paths:cursor.paths,delivered:[...cursor.deliveredPaths],dedup:[...cursor.dedupAnchors],
      args:cursor.args,bindingKey:cursor.bindingKey,total:cursor.total}))
    await rename(temp,await cursorPath(dir,cursor.id))
  }catch{}
}
function launchCursorTasks(tools,cursor,paths,journal,binding){
  let next=0
  const worker=async()=>{
    while(next<paths.length&&!cursor.closed&&!cursor.controller.signal.aborted){
      const path=paths[next++]
      try{
        const background={agent:cursor.agent,signal:cursor.controller.signal,pipeline:true,deferEncoding:true}
        const raw=cursor.args.limit===undefined&&cursor.args.offset===undefined
          ? await completeRead(tools,{paths:[path],focus:cursor.args.focus},background,cursor.perFile)
          : await batch(tools,{paths:[path],limit:cursor.args.limit??80,offset:cursor.args.offset,focus:cursor.args.focus},background,cursor.perFile)
        const report=JSON.parse(raw),row=report.results[0]
        if(memory(cursor.agent).epoch!==cursor.epoch||(binding?.key&&journal?.binding?.(cursor.agent)?.key!==binding.key))abortCursor(cursor,'stale')
        else if(row){cursor.elapsedMs+=report.elapsedMs||0;await journal?.batch?.(cursor.agent,report,binding).catch(()=>{});deliverCursor(cursor,row)}
      }catch(error){if(!cursor.controller.signal.aborted)deliverCursor(cursor,{path,ok:false,clipped:true,text:`读取失败：${error?.message??'未知错误'}`})}
      finally{cursor.pending--;for(const wake of cursor.waiters.splice(0))wake()}
    }
  }
  for(let i=0;i<Math.min(MAX_PROGRESSIVE_WORKERS,paths.length);i++)worker()
}
function deliverCursor(cursor,row) {
  if(cursor.closed)return
  cursor.ready.push(row)
  cursor.completed++
  for(const wake of cursor.waiters.splice(0))wake()
}
async function nextCursorResult(cursor,signal,wait=true) {
  if(cursor.closed)return {cursor:cursor.id,status:cursor.closed,results:[],remaining:cursor.total-cursor.delivered}
  const progress=()=>{
    const remaining=cursor.total-cursor.delivered
    return remaining>0?{remaining,continuation:{tool:'flow_read_next',arguments:{cursor:cursor.id},remaining,expiresAt:cursor.createdAt+10*60*1000}}:{remaining:0}
  }
  if(cursor.ready.length){
    let row=cursor.ready.shift()
    const hash=contentHash(row)
    if(hash){
      const first=cursor.dedupAnchors.get(hash)
      if(first){
        const ref={path:row.path,ok:true,sameTextAs:first}
        if(JSON.stringify(ref).length<JSON.stringify(row).length)row=ref
      }else cursor.dedupAnchors.set(hash,row.path)
    }
    cursor.delivered++
    cursor.deliveredPaths?.add(row.path)
    return {cursor:cursor.id,status:'ready',results:[row],completed:cursor.completed,...progress(),
      elapsedMs:cursor.elapsedMs+Math.round(performance.now()-cursor.started)}
  }
  if(cursor.pending===0)return {cursor:cursor.id,status:'done',results:[],completed:cursor.completed,remaining:0,
    elapsedMs:cursor.elapsedMs+Math.round(performance.now()-cursor.started)}
  if(!wait)return {cursor:cursor.id,status:'waiting',results:[],completed:cursor.completed,...progress()}
  await new Promise(resolve=>{
    let settled=false
    let timer
    const cleanup=()=>{
      if(timer)clearTimeout(timer)
      signal?.removeEventListener('abort',wake)
      const index=cursor.waiters.indexOf(wake)
      if(index>=0)cursor.waiters.splice(index,1)
    }
    const wake=()=>{
      if(settled)return
      settled=true
      cleanup()
      resolve()
    }
    cursor.waiters.push(wake)
    timer=setTimeout(wake,15000)
    signal?.addEventListener('abort',wake,{once:true})
    Promise.resolve().then(()=>{
      if(cursor.ready.length||cursor.pending===0||cursor.closed)wake()
    })
  })
  if(signal?.aborted)abortCursor(cursor,'cancelled')
  return nextCursorResult(cursor,signal,false)
}
export async function startProgressive(tools,args,exec,journal,binding) {
  const {agent}=exec
  if(!agent)throw Error('渐进读取需要 DSH Agent 上下文。')
  const files=[],seenPaths=new Set()
  for(const raw of args.paths??[]){
    const display=canonical(raw),key=pathKey(display)
    if(!seenPaths.has(key)){seenPaths.add(key);files.push(display)}
  }
  if(files.length<1||files.length>8||files.some(path=>!path||path.length>4096))throw Error('渐进读取需要 1–8 个有效路径。')
  const bucket=bucketFor(agent),id=`flow-${++cursorSequence}-${randomUUID().slice(0,8)}`
  const cursor={id,agent,sessionId:agent.session?.header?.id,epoch:memory(agent).epoch,bindingKey:binding?.key,total:files.length,completed:0,delivered:0,pending:files.length,
    paths:files,deliveredPaths:new Set(),dedupAnchors:new Map(),args:{limit:args.limit,offset:args.offset,focus:args.focus},perFile:Math.min(5000,Math.max(600,Math.floor(textBudget(agent)/files.length))),
    ready:[],waiters:[],createdAt:Date.now(),started:performance.now(),elapsedMs:0,closed:'',controller:new AbortController()}
  bucket.set(id,cursor)
  launchCursorTasks(tools,cursor,files,journal,binding)
  const cancel=()=>abortCursor(cursor,'cancelled')
  exec.signal?.addEventListener('abort',cancel,{once:true})
  if(exec.signal?.aborted)cancel()
  const first=await nextCursorResult(cursor,exec.signal,true)
  exec.signal?.removeEventListener('abort',cancel)
  if(exec.signal?.aborted)abortCursor(cursor,'cancelled')
  if(memory(agent).epoch!==cursor.epoch||(binding?.key&&journal?.binding?.(agent)?.key!==binding.key))abortCursor(cursor,'stale')
  await saveCursor(cursor,journal?.dir)
  return JSON.stringify(first)
}
export async function nextProgressive(agent,cursorId,exec={}) {
  const bucket=cursorBuckets.get(agent)??bucketFor(agent)
  let cursor=bucket.get(cursorId)
  if(!cursor&&exec.dir){
    try{
      const file=await cursorPath(exec.dir,cursorId),saved=JSON.parse(await readFile(file,'utf8'))
      if(saved.id===cursorId&&saved.sessionId===agent?.session?.header?.id&&Date.now()-saved.createdAt<10*60*1000){
        const delivered=new Set(saved.delivered??[]),missing=saved.paths.filter(path=>!delivered.has(path))
        if(missing.length&&exec.tools){
          cursor={id:cursorId,agent,sessionId:saved.sessionId,epoch:memory(agent).epoch,bindingKey:saved.bindingKey,total:saved.paths.length,
            completed:delivered.size,delivered:delivered.size,pending:missing.length,paths:saved.paths,deliveredPaths:delivered,
            dedupAnchors:new Map((saved.dedup??[]).filter(entry=>Array.isArray(entry)&&entry.length===2&&typeof entry[0]==='string'&&typeof entry[1]==='string'&&delivered.has(entry[1]))),
            args:saved.args,perFile:Math.min(5000,Math.max(600,Math.floor(textBudget(agent)/Math.max(1,missing.length)))),ready:[],waiters:[],
            createdAt:saved.createdAt,started:performance.now(),elapsedMs:0,closed:'',controller:new AbortController()}
          bucket.set(cursorId,cursor)
          launchCursorTasks(exec.tools,cursor,missing,exec.journal,exec.binding)
        }else{await rm(file,{force:true});throw Error('读取游标不存在、已过期或已完成。')}
      }
    }catch{}
  }
  if(!cursor)throw Error('读取游标不存在、已过期或已完成。')
  if(memory(agent).epoch!==cursor.epoch)abortCursor(cursor,'stale')
  if(exec.signal?.aborted)abortCursor(cursor,'cancelled')
  if(exec.cancel===true)abortCursor(cursor,'cancelled')
  const result=await nextCursorResult(cursor,exec.signal,true)
  if(cursor.closed||result.status==='done'){bucket.delete(cursor.id);if(exec.dir)await rm(await cursorPath(exec.dir,cursorId),{force:true}).catch(()=>{})}
  else await saveCursor(cursor,exec.dir)
  return JSON.stringify(result)
}
export async function* streamRead(tools,args,exec,journal,binding) {
  const {agent}=exec
  const files=[],seenPaths=new Set()
  for(const raw of args?.paths??[]){
    const display=canonical(raw),key=pathKey(display)
    if(!seenPaths.has(key)){seenPaths.add(key);files.push(display)}
  }
  if(files.length<1||files.length>8||files.some(path=>!path||path.length>4096))throw Error('渐进读取需要 1–8 个有效路径。')
  const parentSignal=exec.signal
  const controller=new AbortController()
  const abortFromParent=()=>controller.abort(parentSignal?.reason)
  if(parentSignal?.aborted)abortFromParent()
  else parentSignal?.addEventListener('abort',abortFromParent,{once:true})
  const signal=controller.signal
  const epoch=memory(agent).epoch
  const perFile=Math.min(5000,Math.max(600,Math.floor(textBudget(agent)/files.length)))
  const ready=[],waiters=[]
  let pending=files.length,completed=0,exhausted=false
  const wake=()=>{for(const resolve of waiters.splice(0))resolve()}
  const enqueue=row=>{ready.push(row);completed++;wake()}
  let next=0
  const worker=async()=>{
    while(next<files.length&&!signal.aborted){
      const path=files[next++]
      try{
        if(memory(agent).epoch!==epoch||(binding?.key&&journal?.binding?.(agent)?.key!==binding.key)){
          controller.abort(new Error('stale'))
          break
        }
        const background={agent,signal,pipeline:true,deferEncoding:true}
        const raw=args.limit===undefined&&args.offset===undefined
          ? await completeRead(tools,{paths:[path],focus:args.focus},background,perFile)
          : await batch(tools,{paths:[path],limit:args.limit??80,offset:args.offset,focus:args.focus},background,perFile)
        const report=JSON.parse(raw),row=report.results[0]
        if(signal.aborted)break
        if(memory(agent).epoch!==epoch||(binding?.key&&journal?.binding?.(agent)?.key!==binding.key)){
          controller.abort(new Error('stale'))
          break
        }
        if(row){await journal?.batch?.(agent,report,binding).catch(()=>{});if(!signal.aborted)enqueue(row)}
        else enqueue({path,ok:false,clipped:true,text:'读取失败：没有返回结果。'})
      }catch(error){
        if(!signal.aborted)enqueue({path,ok:false,clipped:true,text:`读取失败：${error?.message??'未知错误'}`})
      }finally{pending--;wake()}
    }
  }
  for(let i=0;i<Math.min(MAX_PROGRESSIVE_WORKERS,files.length);i++)worker()
  try{
    yield {type:'start',total:files.length}
    let delivered=0
    while(delivered<files.length){
      if(signal.aborted)throw signal.reason instanceof Error?signal.reason:Object.assign(new Error('Aborted'),{name:'AbortError'})
      if(ready.length){
        const result=ready.shift();delivered++
        yield {type:'item',result,total:files.length,completed,remaining:files.length-delivered}
        continue
      }
      if(pending===0)break
      await new Promise(resolve=>{
        let settled=false
        const finish=()=>{if(settled)return;settled=true;signal.removeEventListener('abort',finish);resolve()}
        waiters.push(finish)
        signal.addEventListener('abort',finish,{once:true})
      })
    }
    exhausted=true
  }finally{
    parentSignal?.removeEventListener('abort',abortFromParent)
    if(!exhausted&&!controller.signal.aborted)controller.abort(new Error('stream-cancelled'))
  }
}
export async function* flowReadStream(tools,args,exec,journal,binding) {
  for await(const event of streamRead(tools,args,exec,journal,binding)){
    if(event.type==='start'){yield {type:'start',cursor:'host-stream',total:event.total};continue}
    yield {type:'item',cursor:'host-stream',result:event.result,remaining:event.remaining}
  }
}
