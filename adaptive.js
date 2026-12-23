import {createHash,randomUUID} from 'node:crypto'
import {readFile,writeFile,rename,rm,mkdir} from 'node:fs/promises'
import {join,dirname} from 'node:path'
import {memory,projectCounts} from './engine.js'
import {locked} from './checkpoint-store.js'
import {hostConcurrencyLimit} from './host-limiter.js'

const digest=s=>createHash('sha256').update(s).digest('hex')
const validKey=/^[a-f0-9]{64}$/
const valid=([k,n])=>validKey.test(k)&&Number.isSafeInteger(n)&&n>0&&n<=100
async function load(file){
  try{
    const d=JSON.parse(await readFile(file,'utf8'))
    return {pairs:new Map(Object.entries(d.pairs??{}).filter(valid).slice(-256)),
      cost:Number.isFinite(d.cost)?Math.min(10000,Math.max(0,d.cost)):0,
      latency:Number.isFinite(d.latency)?Math.min(60000,Math.max(0,d.latency)):0,
      latencyP95:Number.isFinite(d.latencyP95)?Math.min(60000,Math.max(0,d.latencyP95)):0,
      policyConcurrency:Number.isSafeInteger(d.policyConcurrency)?Math.min(16,Math.max(1,Math.min(hostConcurrencyLimit(),d.policyConcurrency))):undefined}
  }catch{return {pairs:new Map(),cost:0,latency:0}}
}
export async function learn(agent,dir){
  const s=memory(agent),cwd=agent?.session?.header?.cwd
  if(!cwd||!dir||s.file)return
  s.file=join(dir,'projects',digest(cwd)+'.json')
  const saved=await load(s.file)
  s.cost=saved.cost
  s.latency=saved.latency||s.latency
  s.latencyP95=saved.latencyP95||s.latencyP95
  s.policyConcurrency=saved.policyConcurrency??s.policyConcurrency
  const counts=projectCounts(agent)
  for(const [k,v] of saved.pairs)counts.set(k,Math.max(v,counts.get(k)||0))
}
export async function persist(agent){
  const s=memory(agent)
  if(!s.file||(!s.pendingPairs?.size&&!s.samples&&s.policyConcurrency===undefined))return
  const pending=s.pendingPairs??new Map(),samples=s.samples||0,cost=s.cost
  s.pendingPairs=new Map();s.samples=0
  try{
    await mkdir(dirname(s.file),{recursive:true})
    await locked(s.file,async()=>{
      const saved=await load(s.file)
      for(const [k,v] of pending){
        saved.pairs.set(k,Math.min(100,(saved.pairs.get(k)||0)+v))
        if(saved.pairs.size>256)saved.pairs.delete(saved.pairs.keys().next().value)
      }
      const tmp=s.file+'.'+randomUUID()
      try{
        const policy={cost:cost??saved.cost,latency:Number.isFinite(s.latency)?s.latency:saved.latency,
          latencyP95:Number.isFinite(s.latencyP95)?s.latencyP95:saved.latencyP95,
          policyConcurrency:s.policyConcurrency??saved.policyConcurrency}
        await writeFile(tmp,JSON.stringify({pairs:Object.fromEntries(saved.pairs),...policy}),{flag:'wx',mode:0o600})
        await rename(tmp,s.file)
      }finally{await rm(tmp,{force:true})}
    })
  }catch(error){
    for(const [k,v] of pending){
      s.pendingPairs.set(k,Math.min(100,(s.pendingPairs.get(k)||0)+v))
      if(s.pendingPairs.size>256)s.pendingPairs.delete(s.pendingPairs.keys().next().value)
    }
    s.samples=(s.samples||0)+samples
    throw error
  }
}

// Limit shared work per agent. A newly available slot takes the highest
// priority pending job that can run at the current capacity. This avoids a
// low-concurrency retry parked at the head from blocking a normal read that
// still fits in the available pool.
const queues=new WeakMap()
export function schedule(agent,limit,priority,signal,run){
  if(!agent)return run()
  const capacity=Math.max(1,Number.isFinite(Number(limit))?Math.floor(Number(limit)):1)
  const q=queues.get(agent)??{active:0,waiting:[],sequence:0}
  queues.set(agent,q)
  const job={...Promise.withResolvers(),run,signal,priority,limit:capacity,queuedAt:Date.now(),sequence:q.sequence++}
  const cancel=()=>{const i=q.waiting.indexOf(job);if(i>=0){q.waiting.splice(i,1);job.reject(signal.reason)}}
  job.cancel=cancel
  const effective=(x,now)=>x.priority-Math.min(2,Math.floor((now-x.queuedAt)/500))
  function drain(){
    if(q.waiting.length>1){
      const now=Date.now()
      q.waiting.sort((a,b)=>effective(a,now)-effective(b,now)||a.sequence-b.sequence)
    }
    while(q.waiting.length){
      const index=q.waiting.findIndex(x=>q.active<x.limit)
      if(index<0)break
      const next=q.waiting.splice(index,1)[0];q.active++
      next.signal?.removeEventListener('abort',next.cancel)
      Promise.resolve().then(()=>{next.signal?.throwIfAborted();return next.run()})
        .then(next.resolve,next.reject).finally(()=>{q.active--;drain()})
    }
  }
  q.waiting.push(job)
  if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true})
  drain();return job.promise
}

