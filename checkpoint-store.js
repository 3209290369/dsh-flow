import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { posix } from 'node:path'
import { validTestCommand } from './commands.js'
import { isBlockedPath } from './sensitive.js'
import { isRecord, asRecord, asNonNegativeInt, validCoverage } from './guards.js'
import { taskBriefLimit, taskConstraintLimit, sanitizeBriefText } from './task-brief.js'
import { autoAcceptanceProblem } from './plan-audit.js'
import { canonical } from './src/engine/paths.js'

export const digest = text => createHash('sha256').update(text).digest('hex')
export const initial = () => ({ calls:0, failures:0, repeats:0, retries:0, reads:0, groupedReads:0,
  readGroups:0, edits:0, reminders:0, checks:0, failedChecks:0, compressions:0,
  prefetchTurns:0,prefetchFiles:0,prefetchRereads:0,prefetchSupplements:0,prefetchTouched:0,prefetchUnobserved:0,modelSteps:0,modelTokens:0,reviewRuns:0,autoTests:0,
  prefetched:0,predictions:0,predictionRereads:0,merged:0,stalls:0,
  charsRemoved:0, batchRetries:0, skippedReads:0, batches:0, batchFailures:0, pending:0,
  tokensRemoved:0, batchTokensRemoved:0, tokenMeasured:0,
  providerInputTokens:0, providerOutputTokens:0, providerCacheReadTokens:0, providerCacheWriteTokens:0,
  meteredContextTokens:0, meteredProviderTurns:0,
  unknownChecks:0, timedCalls:0, toolMs:0, batchMs:0, batchReads:0, reused:0, batchCharsRemoved:0,
  preStepMs:0, preStepSamples:0, preStepAnchorMs:0, preStepStepMs:0, preStepLearnMs:0, preStepPrefetchMs:0, preStepContinuationMs:0,
  prefetchDiscoveryMs:0, prefetchReadMs:0, prefetchExpandMs:0,
  prefetchSkipNoIntent:0, prefetchSkipNoPaths:0, prefetchSkipBudget:0, prefetchSkipAborted:0, prefetchSkipStale:0, prefetchSkipError:0, prefetchSkipEmpty:0 })
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const messageIdPattern = /^[a-z0-9-]{1,80}$/i
const hex64 = /^[a-f0-9]{64}$/
const hex64CaseInsensitive = /^[a-f0-9]{64}$/i
const itemStatus = new Set(['accepted', 'blocked', 'active'])
const scopeKinds = new Set(['partial', 'suite', 'unknown', 'configured'])
const checkStatuses = new Set(['failed', 'unknown', 'passed'])
const lockContention = new Set(['EEXIST', 'EPERM', 'EBUSY'])
const workspaceName = /^[\p{L}\p{N} ._()/:\\-]{1,180}$/u
const rootedName = /^(?:[a-z]:|[/\\])/i
const pathSeparator = /[\\/]/
const safeEvidenceTestPattern = /^plan:[a-f0-9]{1,64}$/i
const wordName = /^[\w.-]{1,64}$/
const workspaceRelative = path => typeof path==='string' && !path.includes(':') && workspaceName.test(path) &&
  !rootedName.test(path) && !path.split(pathSeparator).includes('..')
export const safeFile = path => workspaceRelative(path) && !isBlockedPath(path)
const canonFile = value => typeof value === 'string' ? canonical(value) : value
const canonList = list => Array.isArray(list) ? list.map(canonFile) : list
const canonReport = value => typeof value === 'string' ? posix.normalize(value.replaceAll('\\', '/')) : value
export const safeReport = path => safeFile(path)
const safeEvidenceTest = value => safeFile(value) || (typeof value === 'string' && safeEvidenceTestPattern.test(value))
const envLimit=(name,fallback,min,max)=>{
  const raw=process.env[name]
  if(typeof raw!=='string'||!raw.trim())return fallback
  const value=Number(raw)
  return Number.isFinite(value)?Math.max(min,Math.min(max,Math.floor(value))):fallback
}
export const historyLimit=()=>envLimit('DSH_FLOW_MAX_HISTORY',32,4,100)
export const task = () => ({id:'',turn:0,messageId:'',files:[],outstanding:[],scope:'',done:[],lastError:'',check:'',lastTestCommand:'',reminded:false,plan:[],coverage:[],hashes:[],brief:'',constraints:[]})
export const taskKey = s => s.task.id || s.task.messageId || 'turn-'+s.task.turn

export function hydrate(s,data) {
  if(!isRecord(data))return
  for (const key of Object.keys(s.m)) {
    const value=asNonNegativeInt(data[key])
    if (value!==undefined) s.m[key]=value
  }
  const t=asRecord(data.task)
  if (uuidPattern.test(t.id||'')) s.task.id=t.id.toLowerCase()
  if (Number.isSafeInteger(t.turn)) s.task.turn=t.turn
  if (messageIdPattern.test(t.messageId||'')) s.task.messageId=t.messageId
  if (typeof t.failedOp==='string' && hex64.test(t.failedOp)) s.task.failedOp=t.failedOp
  if (Array.isArray(t.outstanding)) s.task.outstanding=canonList(t.outstanding).filter(safeFile).slice(-128)
  if(Array.isArray(t.items))s.task.items=t.items.filter(r=>hex64.test(r?.key)&&itemStatus.has(r.status)&&Array.isArray(r.files)&&canonList(r.files).every(safeFile)&&(r.status!=='accepted'||r.files.length)).slice(-32).map(({key,status,files})=>({key,status,files:canonList(files).slice(0,8)}))
  if(Array.isArray(t.plan))s.task.plan=t.plan.filter(item=>typeof item?.title==='string'&&item.title.length>0&&item.title.length<=140&&typeof item.acceptance==='string'&&item.acceptance.length>0&&item.acceptance.length<=300&&Array.isArray(item.dependsOn)&&item.dependsOn.every(id=>Number.isSafeInteger(id)&&id>0)&&Array.isArray(item.files)&&canonList(item.files).every(safeFile)&&(item.command===undefined||validTestCommand(item.command))&&(item.coverageReport===undefined||safeReport(item.coverageReport))&&(item.testReport===undefined||safeReport(item.testReport))).slice(0,32).map((item,index)=>{
    const test=item.test===true
    const coverageRequired=test&&item.coverageRequired===true&&(item.minimumCoverage===undefined||validCoverage(item.minimumCoverage))
    return {
      key:digest([index+1,item.title].join('|')),title:item.title,acceptance:item.acceptance,
      dependsOn:[...new Set(item.dependsOn)].filter(id=>id<=index).slice(0,32),files:[...new Set(canonList(item.files))].slice(0,8),
      test,command:test?item.command?.trim():undefined,testReport:test?canonReport(item.testReport):undefined,
      autoAccept:item.autoAccept===true&&!autoAcceptanceProblem({...item,command:typeof item.command==='string'?item.command.trim():item.command}),
      coverageReport:canonReport(item.coverageReport),coverageRequired,
      minimumCoverage:coverageRequired?item.minimumCoverage:undefined
    }
  })
  if(Array.isArray(t.coverage))s.task.coverage=t.coverage.filter(row=>safeFile(canonFile(row?.file))&&Number.isFinite(row?.linePercent)&&row.linePercent>=0&&row.linePercent<=100).slice(-128).map(row=>({file:canonFile(row.file),linePercent:Number(row.linePercent),branchPercent:Number.isFinite(row.branchPercent)&&row.branchPercent>=0&&row.branchPercent<=100?Number(row.branchPercent):null,functionPercent:Number.isFinite(row.functionPercent)&&row.functionPercent>=0&&row.functionPercent<=100?Number(row.functionPercent):null,format:typeof row.format==='string'?row.format.slice(0,32):'unknown'}))
  if(Array.isArray(t.hashes))s.task.hashes=t.hashes.filter(row=>safeFile(canonFile(row?.file))&&hex64CaseInsensitive.test(row?.sha256)).slice(-128).map(({file,sha256})=>({file:canonFile(file),sha256:sha256.toLowerCase()}))
  if(Array.isArray(t.evidence))s.task.evidence=t.evidence.filter(e=>safeFile(canonFile(e?.file))&&safeEvidenceTest(e?.test)&&Number.isSafeInteger(e.edit)).slice(-64).map(({file,test,edit,sha256})=>({file:canonFile(file),test,edit,...(hex64CaseInsensitive.test(sha256||'')?{sha256:sha256.toLowerCase()}:{})}))
  if(t.audit&&Array.isArray(t.audit.gaps))s.task.audit={gaps:t.audit.gaps.filter(Number.isSafeInteger).slice(0,32),checks:Number(t.audit.checks)||0,pending:Number(t.audit.pending)||0}
  if(Array.isArray(t.checked))s.task.checked=canonList(t.checked).filter(safeFile).slice(-128)
  if (scopeKinds.has(t.scope)) s.task.scope=t.scope
  if (typeof t.lastTestCommand==='string'&&validTestCommand(t.lastTestCommand)) s.task.lastTestCommand=t.lastTestCommand
  if (Array.isArray(t.done)) s.task.done=t.done.filter(x=>typeof x==='string' && wordName.test(x)).slice(-6)
  if (Array.isArray(t.files)) s.task.files=canonList(t.files).filter(safeFile).slice(-8)
  if (checkStatuses.has(t.check)) s.task.check=t.check
  if (wordName.test(t.lastError||'')) s.task.lastError=t.lastError
  if (typeof t.brief==='string') s.task.brief=sanitizeBriefText(t.brief).slice(0,taskBriefLimit)
  if (Array.isArray(t.constraints)) s.task.constraints=[...new Set(t.constraints.filter(x=>typeof x==='string'&&x.trim()).map(x=>sanitizeBriefText(x).slice(0,160)).filter(Boolean))].slice(0,taskConstraintLimit)
  s.task.reminded=!!s.m.pending && !!(t.reminded??s.m.reminders>0)
  s.resume=!!(s.task.turn || s.m.calls || s.m.batches)
}
export function emptyState() {
  return {m:initial(),task:task(),history:[],goal:'',context:false,resume:false,dirty:false,
    seen:new Map(),queries:0,stepReads:0,key:null,lastSaved:null,recovered:false}
}
export function archive(s) {
  if (!s.task.turn && !s.m.pending) return
  s.history=[...s.history.filter(x=>taskKey(x)!==taskKey(s)),{task:s.task,pending:s.m.pending}].slice(-historyLimit())
}
export function activate(s,entry) {
  s.task=entry?.task??task()
  if (!entry && !s.task.id) s.task.id=randomUUID()
  s.m.pending=entry?.pending??0
  s.goal=''
  s.context=false
  s.resume=!!entry
  s.seen.clear()
  s.window=[]
  s.key=null
  s.queries=0
  s.dirty=true
}
// Serialize disk transactions across DSH processes. Never hold the lock while a tool runs.
export async function locked(path,fn,{staleMs=30000,waitMs=staleMs+5000}={}) {
  const lock=path+'.lock',deadline=Date.now()+waitMs
  for(let n=0;;n++) {
    try {await writeFile(lock,String(process.pid),{flag:'wx',mode:0o600});break}
    catch(err) {
      if (!lockContention.has(err.code) || Date.now()>deadline) throw err
      if (n%20===0) {
        try {
          const info=await stat(lock)
          if (Date.now()-info.mtimeMs>staleMs) {
            const owner=Number(await readFile(lock,'utf8'))
            let stale=!Number.isInteger(owner) || owner<1 || owner>2147483647
            if (!stale) try { process.kill(owner,0) } catch (e) { stale=e.code==='ESRCH' }
            if (stale && (await stat(lock)).mtimeMs===info.mtimeMs) await rm(lock,{force:true})
          }
        } catch { /* Another instance released it. */ }
      }
      await delay(10+n%7)
    }
  }
  try {return await fn()} finally {await rm(lock,{force:true})}
}
export async function restore(s,path) {
  for (const file of [path,path+'.bak']) {
    try {
      const raw=await readFile(file,'utf8')
      const data=JSON.parse(raw)
      if (!Number.isSafeInteger(data?.calls) || data.calls<0) throw Error('Invalid checkpoint')
      if (raw===s.lastSaved && file===path) return
      const prior=s.lastSaved ? JSON.parse(s.lastSaved) : {}
      const fresh=emptyState()
      hydrate(fresh,data)
      if (Array.isArray(data.history)) for (const entry of data.history.slice(-historyLimit())) {
        if (!entry?.task) continue
        const slot=emptyState()
        hydrate(slot,entry)
        if(slot.task.turn||slot.task.brief||slot.task.id||slot.task.messageId) fresh.history.push({task:slot.task,pending:slot.m.pending})
      }
      // Only buffered statistics can still be dirty here. Task transitions are committed immediately.
      if (s.dirty && !s.recovered) {
        for (const k of Object.keys(fresh.m)) if (k!=='pending') fresh.m[k]+=Math.max(0,s.m[k]-(prior[k]??0))
        fresh.dirty=true
      }
      if (s.lastSaved && taskKey(fresh)===taskKey(s)) {
        fresh.context=s.context
        fresh.goal=s.goal
        fresh.resume=s.resume
      }
      Object.assign(s,fresh)
      s.lastSaved=raw
      s.recovered=file!==path
      if (s.recovered) s.dirty=true
      return
    } catch (err) {
      if (err.code!=='ENOENT') console.warn('[dsh-flow] 无法加载进度，尝试备用检查点。')
    }
  }
  // A different instance cleared the checkpoint. Discard buffered state from before that clear.
  if (s.lastSaved) Object.assign(s,emptyState())
}
export async function save(s,path,dir) {
  if (!s.dirty) return
  const tmp=path+'.'+randomUUID()+'.tmp'
  try {
    await mkdir(dir,{recursive:true})
    const raw=JSON.stringify({...s.m,task:s.task,history:s.history,savedAt:new Date().toISOString()})
    if (s.lastSaved && !s.recovered) {
      await writeFile(tmp,s.lastSaved,{flag:'wx',mode:0o600})
      await rename(tmp,path+'.bak')
    }
    await writeFile(tmp,raw,{flag:'wx',mode:0o600})
    await rename(tmp,path)
    s.lastSaved=raw
    s.recovered=false
    s.dirty=false
    s.saveError=false
  } catch {
    if (!s.saveError) console.warn('[dsh-flow] 自动进度写入失败，将在下一次保存时重试。')
    s.saveError=true
    await rm(tmp,{force:true}).catch(()=>{})
  }
}
