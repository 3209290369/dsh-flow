// Process-wide tool concurrency limiter. DSH's own batch scheduler bounds one
// assistant step, but several sessions/subagents can still overlap. The plugin
// registers this around `tools/execute` so native host calls and plugin-issued
// reads share one bounded pool. Orchestrator calls (`flow_read`, etc.) pass
// through without a slot because their child reads acquire slots themselves;
// nested calls inherit their parent's slot.

const envLimit=(fallback,min,max)=>{
  const raw=process.env.DSH_FLOW_MAX_CONCURRENCY
  if(typeof raw!=='string'||!raw.trim())return fallback
  const value=Number(raw)
  return Number.isFinite(value)?Math.max(min,Math.min(max,Math.floor(value))):fallback
}

const DEFAULT_HOST_CONCURRENCY=8
const MIN_HOST_CONCURRENCY=1
const MAX_HOST_CONCURRENCY=16
let limit=envLimit(DEFAULT_HOST_CONCURRENCY,MIN_HOST_CONCURRENCY,MAX_HOST_CONCURRENCY)
// Replaced on dispose so release closures from an earlier plugin generation
// cannot subtract slots from a newly installed limiter.
let state={active:0,queue:[],highWater:0}
let sequence=0
const orchestrators=new Set(['flow_read','flow_read_next','flow_progress'])
let held=new WeakSet()

export function hostConcurrencyLimit(){return limit}

export function configureHostConcurrency(value){
  const next=Number(value)
  if(!Number.isFinite(next))limit=envLimit(DEFAULT_HOST_CONCURRENCY,MIN_HOST_CONCURRENCY,MAX_HOST_CONCURRENCY)
  else limit=Math.max(MIN_HOST_CONCURRENCY,Math.min(MAX_HOST_CONCURRENCY,Math.floor(next)))
  drain(state)
  return limit
}

export function resetHostLimiterStats(){
  state.highWater=state.active
  return hostLimiterStats()
}

export function hostLimiterStats(){
  return {limit,active:state.active,queued:state.queue.length,highWater:state.highWater}
}

function abortError(signal){
  if(signal?.reason instanceof Error)return signal.reason
  const error=new Error('The operation was aborted')
  error.name='AbortError'
  return error
}

function makeRelease(target){
  let released=false
  return ()=>{
    if(released)return
    released=true
    target.active=Math.max(0,target.active-1)
    drain(target)
  }
}

function drain(target=state){
  while(target.active<limit&&target.queue.length){
    const entry=target.queue.shift()
    if(entry.signal?.aborted){entry.cleanup?.();entry.reject(abortError(entry.signal));continue}
    target.active++
    target.highWater=Math.max(target.highWater,target.active)
    entry.cleanup?.()
    entry.resolve(makeRelease(target))
  }
}

export function acquireHostSlot(signal){
  if(signal?.aborted)return Promise.reject(abortError(signal))
  const target=state
  if(target.active<limit&&target.queue.length===0){
    target.active++
    target.highWater=Math.max(target.highWater,target.active)
    return Promise.resolve(makeRelease(target))
  }
  return new Promise((resolve,reject)=>{
    const entry={resolve,reject,signal,cleanup:null,sequence:sequence++}
    const cancel=()=>{
      const index=target.queue.indexOf(entry)
      if(index>=0)target.queue.splice(index,1)
      entry.cleanup?.()
      reject(abortError(signal))
    }
    entry.cleanup=()=>signal?.removeEventListener('abort',cancel)
    signal?.addEventListener('abort',cancel,{once:true})
    target.queue.push(entry)
  })
}

export function registerHostConcurrency(ctx){
  if(typeof ctx?.on!=='function')return ()=>{}
  const off=ctx.on('tools/execute',async(exec,next)=>{
    if(!exec||exec.parent!==undefined||orchestrators.has(exec.name)||held.has(exec))return next()
    const release=await acquireHostSlot(exec.signal)
    held.add(exec)
    try{return await next()}
    finally{held.delete(exec);release()}
  })
  let stopped=false
  return ()=>{
    if(stopped)return
    stopped=true
    try{if(typeof off==='function')off()}catch{}
    // Pending tool calls were only waiting for the plugin's slot; let them run
    // instead of stranding them after the plugin is disabled.
    const previous=state
    for(const entry of previous.queue.splice(0)){
      try{
        entry.cleanup?.()
        previous.active++
        entry.resolve(makeRelease(previous))
      }catch{}
    }
    previous.active=0
    previous.highWater=0
    state={active:0,queue:[],highWater:0}
    sequence=0
    held=new WeakSet()
  }
}