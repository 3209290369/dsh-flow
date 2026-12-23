import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { locked, digest, hydrate, emptyState, taskKey, historyLimit } from './checkpoint-store.js'
import { sanitizeContent } from './sensitive.js'

const notesLimit=()=>{
  const raw=process.env.DSH_FLOW_MAX_NOTES
  if(typeof raw!=='string'||!raw.trim())return 64
  const value=Number(raw)
  return Number.isFinite(value)?Math.max(4,Math.min(200,Math.floor(value))):64
}

const backslash = /\\/g
const repeatedSlash = /\/+/g
const trailingSlash = /\/+$/
const projectKeyCache = new Map()
const sessionHashCache = new Map()

export function normalizeProjectPath(cwd){
  if(typeof cwd!=='string'||!cwd.trim())return ''
  let value=cwd.trim().replace(backslash,'/').replace(repeatedSlash,'/').replace(trailingSlash,'')
  if(value.length===2&&value[1]===':')value+='/'
  if(!value)value='/'
  return process.platform==='win32'?value.toLowerCase():value
}

export function projectKey(agent){
  const cwd=normalizeProjectPath(agent?.session?.header?.cwd)
  if(!cwd)return ''
  let key=projectKeyCache.get(cwd)
  if(!key){
    key=digest('project:'+cwd)
    if(projectKeyCache.size>=64)projectKeyCache.delete(projectKeyCache.keys().next().value)
    projectKeyCache.set(cwd,key)
  }
  return key
}

function sessionDigest(session){
  if(typeof session!=='string'||!session)return ''
  let hash=sessionHashCache.get(session)
  if(!hash){
    hash=digest(session)
    if(sessionHashCache.size>=128)sessionHashCache.delete(sessionHashCache.keys().next().value)
    sessionHashCache.set(session,hash)
  }
  return hash
}

export function progressPaths(agent,dir){
  const session=agent?.session?.header?.id
  const sessionHash=sessionDigest(session)
  const project=projectKey(agent)
  const sessionNote=sessionHash?join(dir,sessionHash+'.json'):null
  const projectDir=project?join(dir,'projects'):null
  const projectNote=projectDir?join(projectDir,project+'.notes.json'):null
  const projectProgress=projectDir?join(projectDir,project+'.progress.json'):null
  return {
    sessionHash,
    sessionNote,
    projectNote,
    projectProgress,
    notePath:projectNote||sessionNote,
    checkpointPath:sessionHash?join(dir,sessionHash+'.auto.json'):null,
  }
}

async function readJson(path){
  if(!path)return null
  try{return JSON.parse(await readFile(path,'utf8'))}
  catch(error){if(error?.code==='ENOENT')return null;throw error}
}

async function writeJsonAtomic(path,data,{dir,lock=true,signal}={}){
  await mkdir(dir||dirname(path),{recursive:true})
  const write=async()=>{
    const temp=`${path}.${randomUUID()}.tmp`
    try{
      await writeFile(temp,JSON.stringify(data),{flag:'wx',mode:0o600,signal})
      await rename(temp,path)
    }finally{await rm(temp,{force:true})}
  }
  if(lock)await locked(path,write)
  else await write()
}

const cleanNote = value => sanitizeContent(String(value ?? '')).slice(0,1500)

function noteEntries(saved){
  if(!saved)return []
  if(Array.isArray(saved.notes)){
    const entries=[]
    for(const x of saved.notes)if(x&&typeof x.note==='string')entries.push({...x,note:cleanNote(x.note)})
    return entries
  }
  if(typeof saved.note==='string')return [{...saved,note:cleanNote(saved.note)}]
  return []
}

function newest(entries){
  let best
  for(const entry of entries){
    if(!best||String(entry.savedAt||'').localeCompare(String(best.savedAt||''))>=0)best=entry
  }
  return best
}

export async function loadNotes(agent,dir){
  const {projectNote,sessionNote}=progressPaths(agent,dir)
  const shared=await readJson(projectNote).catch(()=>null)
  if(shared)return shared
  const legacy=await readJson(sessionNote).catch(()=>null)
  return legacy
}

/**
 * 在同一工作区内跨会话加载备注；优先匹配 taskId + 任务摘要，其次同一 taskId 的最近备注，
 * 再按完全相同的任务摘要匹配。不会把其他任务的最近备注自动带入当前任务。
 */
export async function loadNote(agent,dir,taskId,{taskBrief}={}){
  const saved=await loadNotes(agent,dir)
  if(!saved)return null
  if(!taskId){
    if(typeof saved.note==='string')return {...saved,note:cleanNote(saved.note)}
    const entries=noteEntries(saved)
    return entries.length?newest(entries):saved
  }
  const entries=noteEntries(saved)
  if(!entries.length)return null
  const byTask=entries.filter(x=>x.taskId===taskId)
  if(taskBrief){
    const exact=byTask.filter(x=>(x.taskBrief||'')===taskBrief)
    if(exact.length)return newest(exact)
  }
  if(byTask.length)return newest(byTask)
  if(taskBrief){
    const sameBrief=entries.filter(x=>(x.taskBrief||'')===taskBrief)
    if(sameBrief.length)return newest(sameBrief)
  }
  return null
}

export async function saveNote(agent,dir,{note,taskId,taskBrief},signal){
  const {notePath,projectNote,sessionNote}=progressPaths(agent,dir)
  if(!notePath)throw Error('当前会话缺少标识，无法访问进度。')
  await mkdir(dir,{recursive:true})
  await mkdir(dirname(notePath),{recursive:true})
  const entry={savedAt:new Date().toISOString(),note:cleanNote(note),...(taskId?{taskId}:{}),...(taskBrief?{taskBrief}:{})}
  await locked(notePath,async()=>{
    let old=await readJson(notePath).catch(()=>null)
    // 首次升级时把当前会话的旧版备注并入共享工作区文件。
    if(!old&&projectNote&&sessionNote&&sessionNote!==notePath){
      old=await readJson(sessionNote).catch(()=>null)
    }
    let data=entry
    if(taskId){
      const notes=noteEntries(old)
      // One saved note per task id: a newer note replaces any stale brief
      // variant left by an earlier save for the same task.
      const sameTask=x=>x.taskId===taskId
      data={version:2,notes:[...notes.filter(x=>!sameTask(x)),entry].slice(-notesLimit())}
    } else if(projectNote) {
      // A workspace-level save without a task id must not drop notes owned by
      // concrete tasks stored in the shared project notes file.
      const notes=noteEntries(old).filter(x=>x.taskId)
      if(notes.length)data={version:2,savedAt:entry.savedAt,note:entry.note,notes:[...notes,entry].slice(-notesLimit())}
    }
    await writeJsonAtomic(notePath,data,{dir,lock:false,signal})
  })
}

export async function clearNotes(agent,dir,{scope='workspace',taskId,taskBrief}={}){
  const {notePath,projectNote,sessionNote,projectProgress}=progressPaths(agent,dir)
  if(scope==='session'){
    if(sessionNote)await rm(sessionNote,{force:true})
    return
  }
  if(scope==='task'){
    if(!taskId)return
    const clearTaskFromNote=async path=>{
      if(!path)return
      await mkdir(dirname(path),{recursive:true})
      await locked(path,async()=>{
        const saved=await readJson(path)
        if(!saved)return
        const entries=noteEntries(saved)
        if(!entries.length)return
        const keep=Array.isArray(saved.notes)
          ? entries.filter(entry=>entry.taskId!==taskId)
          : entries.filter(entry=>!(entry.taskId===taskId||!entry.taskId||(taskBrief&&entry.taskBrief===taskBrief)))
        if(keep.length===entries.length)return
        if(!keep.length){await rm(path,{force:true});return}
        if(Array.isArray(saved.notes)){
          const top=keep.find(entry=>!entry.taskId)
          const data={version:2,notes:keep.slice(-notesLimit())}
          if(top){data.savedAt=top.savedAt;data.note=top.note}
          await writeJsonAtomic(path,data,{dir,lock:false})
        } else await writeJsonAtomic(path,keep[0],{dir,lock:false})
      })
    }
    await clearTaskFromNote(projectNote)
    if(sessionNote!==projectNote)await clearTaskFromNote(sessionNote)
    return
  }
  for(const path of new Set([notePath,sessionNote,projectProgress].filter(Boolean))){
    await rm(path,{force:true})
  }
}

export async function loadSharedProgress(agent,dir){
  const {projectProgress}=progressPaths(agent,dir)
  if(!projectProgress)return null
  return readJson(projectProgress).catch(()=>null)
}

function boundedPending(value){
  return Number.isSafeInteger(value)?Math.max(0,Math.min(100000,value)):0
}

// 把工作区共享快照恢复到当前会话的检查点状态（不复制统计计数）。
export async function hydrateSharedProgress(state,agent,dir){
  if(state.task.turn||state.m.calls||state.m.batches||state.m.edits||state.task.brief)return false
  const saved=await loadSharedProgress(agent,dir)
  if(!saved||!saved.task)return false
  const preview=emptyState()
  const savedPending=boundedPending(saved.pending)
  hydrate(preview,{calls:0,pending:savedPending,task:saved.task})
  if(!preview.task.turn&&!preview.task.brief)return false
  Object.assign(state,emptyState())
  state.task=preview.task
  state.m.pending=savedPending
  const history=[]
  if(Array.isArray(saved.history)){
    for(const entry of saved.history.slice(-historyLimit())){
      if(!entry?.task)continue
      const slot=emptyState()
      const itemPending=boundedPending(entry.pending)
      hydrate(slot,{calls:0,pending:itemPending,task:entry.task})
      if(slot.task.turn||slot.task.brief)history.push({task:slot.task,pending:itemPending})
    }
  }
  const currentKey=taskKey(state)
  state.history=history.filter(x=>taskKey(x)!==currentKey).slice(-historyLimit())
  state.resume=!!(state.task.turn||state.task.brief)
  state.context=false
  state.goal=''
  state.seen=new Map()
  state.queries=0
  state.stepReads=0
  state.key=null
  state.dirty=false
  return true
}

export async function saveSharedProgress(agent,dir,state){
  const {projectProgress}=progressPaths(agent,dir)
  if(!projectProgress||(!state.task.turn&&!state.task.brief))return false
  await mkdir(join(dir,'projects'),{recursive:true})
  await locked(projectProgress,async()=>{
    const old=await readJson(projectProgress).catch(()=>null)
    const merged=new Map()
    const add=item=>{
      if(!item?.task)return
      const key=taskKey(item)
      merged.delete(key)
      merged.set(key,{task:structuredClone(item.task),pending:boundedPending(item.pending)})
    }
    if(Array.isArray(old?.history))for(const item of old.history)add(item)
    if(old?.task)add({task:old.task,pending:old.pending})
    for(const item of state.history)add(item)
    add({task:state.task,pending:state.m.pending})
    const currentKey=taskKey(state)
    const history=[...merged.entries()].filter(([key])=>key!==currentKey).map(([,item])=>item).slice(-historyLimit())
    const data={
      version:1,
      updatedAt:new Date().toISOString(),
      task:structuredClone(state.task),
      pending:boundedPending(state.m.pending),
      history,
    }
    await writeJsonAtomic(projectProgress,data,{dir,lock:false})
  })
  return true
}

export async function clearSharedProgress(agent,dir){
  const {projectProgress,projectNote}=progressPaths(agent,dir)
  for(const path of new Set([projectProgress,projectNote].filter(Boolean))){
    await rm(path,{force:true})
  }
}

export async function clearSharedTask(agent,dir,taskId){
  const {projectProgress}=progressPaths(agent,dir)
  if(!projectProgress||!taskId)return
  await mkdir(dirname(projectProgress),{recursive:true})
  await locked(projectProgress,async()=>{
    const saved=await readJson(projectProgress)
    if(!saved)return
    const entries=[...(Array.isArray(saved.history)?saved.history:[]),...(saved.task?[{task:saved.task,pending:saved.pending}]:[])]
    const remaining=entries.filter(entry=>taskKey(entry)!==taskId)
    if(remaining.length===entries.length)return
    if(!remaining.length){
      await rm(projectProgress,{force:true})
      return
    }
    const current=remaining.at(-1)
    const history=remaining.slice(0,-1).slice(-historyLimit())
    await writeJsonAtomic(projectProgress,{version:1,updatedAt:new Date().toISOString(),task:structuredClone(current.task),pending:boundedPending(current.pending),history},{dir,lock:false})
  })
}
