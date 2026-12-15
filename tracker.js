import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdir, stat, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const digest = text => createHash('sha256').update(text).digest('hex')
const initial = () => ({ calls:0, failures:0, repeats:0, retries:0, reads:0, groupedReads:0,
  readGroups:0, edits:0, reminders:0, checks:0, failedChecks:0, compressions:0,
  charsRemoved:0, batchRetries:0, skippedReads:0, batches:0, batchFailures:0, pending:0,
  unknownChecks:0, timedCalls:0, toolMs:0, batchMs:0, batchReads:0, reused:0, batchCharsRemoved:0 })
const checkCommand = /^(?:npm (?:run )?test|pnpm (?:run )?test|yarn test|node --test|pytest|python -m pytest|go test|cargo test|dotnet test|Invoke-Pester)(?:\s|$)/i
const sessionId = agent => agent?.session?.header?.id
const continues = /^(?:好|好的|继续(?:吧|执行|优化|升级|处理|工作|上次的任务)?|接着做|接着来|恢复|再试一次|continue|resume|go on|retry|yes|ok)[。！! .]*$/i
const returnTask = /^(?:请|帮我)?(?:回到|切回|返回|继续|恢复)(?:上一个|上个|前一个|之前的|刚才的)(?:任务|工作|话题)|^(?:go back to|resume) (?:the )?previous task/i
const startsTask = /^(?:新任务|换个任务|另外一个任务|重新开始|new task\b)/i
function mentions(input,file) {
  const escaped=RegExp.escape(file)
  return new RegExp('(?:^|[^a-zA-Z0-9_./\\\\-])'+escaped+'(?![a-zA-Z0-9_./\\\\-])','u').test(input)
}
function targetIndex(input,s) {
  if (returnTask.test(input)) return s.history.length-1
  if (!/^(?:请|帮我)?(?:回到|切回|返回|继续|恢复|resume\b)/i.test(input)) return -1
  const turn=/第\s*(\d+)\s*轮/.exec(input)
  if (turn) return s.history.findLastIndex(x=>x.task.turn===Number(turn[1]))
  if (s.task.files.some(f=>mentions(input,f))) return -1
  const candidates=s.history.filter(x=>x.task.files.some(f=>mentions(input,f)))
  return candidates.length===1 ? s.history.indexOf(candidates[0]) : -1
}
function followUp(input,s) {
  input=input.replace(/^请问[，, ]*/,'')
  if (/^(?:现在|接着|然后|再|顺便)?(?:请|帮我)?(?:修复|处理|检查|分析|优化|修改)(?:一下)?(?:另|其他|其它|新项目)/.test(input)) return false
  if (continues.test(input)) return true
  if (startsTask.test(input) || (!s.task.turn && !s.m.pending)) return false
  if (s.task.files.some(path=>mentions(input,path))) return true
  if (/^(?:对比|比较|汇总|看看|检查|分析|总结)(?:一下|下)?[。？?！!]*$/.test(input)) return true
  if (/^(?:现在|接着|然后|再|顺便)?(?:请|帮我)?(?:创建|写一|生成|设计|编写|新建|制作)/.test(input)) return false
  if (input.length>160) return false
  if (/^(?:现在|目前|当前|刚才|刚刚|之前|上面|这些|这次|进展|进度|到哪了|还有|有没有|有什么|为什么|怎么|结果|完成了|做好了|改了|好了吗|哪一步|总结一下|对比一下|继续|接着|再试|复测|验证一下|status\b|what (?:did|changed|else)|how(?:'s| is) it going|any (?:issues|updates))/i.test(input)) return true
  if (/[?？]$/.test(input) && /(?:任务|进度|工作|问题|改动|修改|测试|完成|结果|剩下|未验证|哪些文件|还有)/.test(input)) return true
  return !!(s.m.pending || s.task.lastError) && /^(?:再|然后|顺便|测试|检查一下)/.test(input)
}
const safeFile = path => typeof path==='string' && /^[\p{L}\p{N} ._()/:\\-]{1,180}$/u.test(path) && !/(?:\.env|token|secret|password|credential|private.key|api.key)/i.test(path)
const userText = msg => msg?.role==='user' && msg.source?.kind==='user' ? msg.content?.find(x=>x.type==='text')?.text?.trim() : undefined
const task = () => ({turn:0,messageId:'',files:[],outstanding:[],scope:'',done:[],lastError:'',check:'',reminded:false})
const failedResult = r => !!(r.isError || r.value?.success===false || r.value?.timedOut || r.value?.aborted || r.value?.signal || (typeof r.value?.exitCode==='number' && r.value.exitCode!==0))

function checkText(result) {
  return (result.content??[]).map(x=>x.text||'').join('\n').replace(/\x1b\[[\d;]*m/g,'')
}
const incomplete=/\b(?:[1-9]\d* (?:skipped|ignored|todo|cancelled|canceled|deselected|filtered out|pending|xfailed)|(?:skipped|ignored|todo|cancelled|canceled|deselected|pending)[:= ]+[1-9]\d*|no tests? to run)\b/i
function positiveLine(line) {
  // Strip each known prefix once so long separator lines take linear time.
  const body=line.replace(/^=+\s*/,'').replace(/^[ℹ#]\s*/,'').replace(/^tests?(?:\s*:)?\s+/i,'').replace(/^test result: ok\.\s*/i,'')
  if (/^ok\s+\S+\s+(?:[\d.]+s|\(cached\))$/i.test(body)) return true
  if (/^(?:failed:\s*0,\s*)?pass(?:ed)?[: ]+[1-9]\d*(?=$|[,; (]\s*(?:$|\d|skipped|failed|total|duration))/i.test(body)) return true
  return /^(?:\d+ (?:skipped|ignored|deselected),\s*)*[1-9]\d* passed(?:$|[,;]|\s+(?:in\s+\d|\(\d|=|\|\s*\d))/i.test(body)
}
export function verification(exec,result) {
  const cmd=exec.arguments?.command?.trim?.() ?? ''
  const explicit=exec.name==='work_verify'
  if (!explicit && (!['pwsh','bash'].includes(exec.name) || !checkCommand.test(cmd) ||
      /[;&|\x60\r\n<>$]|--(?:help|version|collect-only|list|dry-run)\b/.test(cmd))) return ''
  const text=checkText(result)
  if (failedResult(result) || /\b(?:[1-9]\d* (?:failed|errors?|failures?|cancelled|canceled)|(?:fail(?:ed|ures)?|errors?|exit code|cancelled|canceled)[:= ]+[1-9]\d*)\b|^[ \t]*(?:FAIL(?:ED)?\b(?![:= ]+0\b)|not ok\b)|\[(?:timed out|killed by signal)/im.test(text)) return 'failed'
  if (result.value?.kind==='background' || result.value?.exitCode===null) return 'unknown'
  const lines=text.split(/\r?\n/).map(line=>line.trim()).filter(line=>!/^test (?:suites?|files?):?/i.test(line))
  const totals=lines.filter(x=>/^tests?\s*:/i.test(x))
  const reports=totals.length ? totals : lines
  if (reports.some(x=>/^(?:[ℹ#]\s*)?pass[: ]+0\b/i.test(x)) && !reports.some(x=>/^(?:[ℹ#]\s*)?pass[: ]+[1-9]\d*\b/i.test(x))) return 'unknown'
  if (reports.some(positiveLine)) return 'passed'
  if (explicit && result.value?.success===true && !/\b(?:no tests?|0 tests?|0 passed|tests?[: ]+0|skipped|ignored|pass[: ]+0)\b/i.test(text)) return 'passed'
  return 'unknown'
}

// A human-readable module match is a coverage hint, not proof of line coverage.
function markChecked(t,m,exec,result) {
  if (incomplete.test(checkText(result))) { t.scope='partial'; return }
  const cmd=exec.arguments?.command?.trim()??''
  const args=cmd.replace(checkCommand,'').trim()
  const full=exec.name==='work_verify' ? exec.arguments?.scope==='full' :
    (!args && !/^go test$/i.test(cmd)) || /^go test \.\/\.\.\.$/i.test(cmd)
  if (full) {
    m.pending=0
    t.outstanding=[]
    t.scope='suite'
  } else {
    t.scope='partial'
    if (args && !/(?:^|\s)-|::|[\x22'*?]/.test(args)) {
      const stem=x=>x.replaceAll('\\','/').split('/').at(-1).toLowerCase().replace(/\.[a-z0-9]+$/,'').replace(/^test[_-]/,'').replace(/[._-](?:test|spec)$/,'')
      const folder=x=>x.replaceAll('\\','/').toLowerCase().split('/').slice(0,-1)
        .filter(part=>!['.','src','test','tests','__tests__','spec','specs'].includes(part)).join('/')
      const targets=args.split(/\s+/).filter(x=>/\.[a-z0-9]+$/i.test(x))
      for (const target of targets) {
        const matches=[...new Set(t.outstanding.filter(path=>stem(path)===stem(target)))]
        if (matches.length!==1 || folder(matches[0])!==folder(target)) continue
        const before=t.outstanding.length
        t.outstanding=t.outstanding.filter(path=>path!==matches[0])
        m.pending=Math.max(0,m.pending-before+t.outstanding.length)
      }
    }
  }
  if (!m.pending) t.reminded=false
}
function mode(s) {
  if (s.m.pending || s.task.lastError || s.task.check || s.context || s.task.files.length || s.task.done.some(x=>x!=='batch_read')) return 'tracked'
  return 'light'
}
function goal(agent,s) {
  if (s.goal) return s.goal
  if (!s.task.turn) return ''
  let turn=0, fallback
  for (const e of agent.session.snapshotEvents?.()??[]) {
    if (e.type==='turn/start') turn=e.data.turn
    if (e.type!=='user/message') continue
    const msg=e.data.message??e.data
    const text=userText(msg)
    if (!text) continue
    if (s.task.messageId && msg.id===s.task.messageId) return s.goal=text.slice(0,240)
    if ((e.data.turn??turn)===s.task.turn) fallback=text.slice(0,240)
  }
  if (fallback) return s.goal=fallback
  return `第 ${s.task.turn} 轮任务`
}
function taskKey(s) { return s.task.messageId || 'turn-'+s.task.turn }
function summary(agent,s) {
  const {m,task:t}=s
  if (mode(s)==='light') return '[dsh-flow] 历史目标（仅供参考）'+JSON.stringify(goal(agent,s))
  const next=t.lastError ? '检查失败原因，调整后复测' : m.pending ? '核对修改并运行相关测试' : '对照原任务核对剩余事项'
  return '[dsh-flow] 历史任务记录，仅供参考，以当前请求为准。'+JSON.stringify({目标:goal(agent,s),已成功操作:t.done,修改文件:t.files,待验证次数:m.pending,待验证文件:[...new Set(t.outstanding)].slice(-8),测试范围:t.scope,最近测试:t.check,近期失败:t.lastError,建议下一步:next})
}
function hydrate(s,data) {
  for (const key of Object.keys(s.m)) if (Number.isSafeInteger(data[key]) && data[key]>=0) s.m[key]=data[key]
  const t=data.task??{}
  if (Number.isSafeInteger(t.turn)) s.task.turn=t.turn
  if (/^[a-z0-9-]{1,80}$/i.test(t.messageId||'')) s.task.messageId=t.messageId
  if (typeof t.failedOp==='string' && /^[a-f0-9]{64}$/.test(t.failedOp)) s.task.failedOp=t.failedOp
  if (Array.isArray(t.outstanding)) s.task.outstanding=t.outstanding.filter(safeFile).slice(-128)
  if (['partial','suite'].includes(t.scope)) s.task.scope=t.scope
  if (Array.isArray(t.done)) s.task.done=t.done.filter(x=>typeof x==='string' && /^[\w.-]{1,64}$/.test(x)).slice(-6)
  if (Array.isArray(t.files)) s.task.files=t.files.filter(safeFile).slice(-8)
  if (['failed','unknown','passed'].includes(t.check)) s.task.check=t.check
  if (/^[\w.-]{1,64}$/.test(t.lastError||'')) s.task.lastError=t.lastError
  s.task.reminded=!!s.m.pending && (t.reminded??s.m.reminders>0)
  s.resume=!!(s.task.turn || s.m.calls || s.m.batches)
}
function emptyState() {
  return {m:initial(),task:task(),history:[],goal:'',context:false,resume:false,dirty:false,
    seen:new Map(),queries:0,stepReads:0,key:null,lastSaved:null,recovered:false}
}
function archive(s) {
  if (!s.task.turn && !s.m.pending) return
  s.history=[...s.history.filter(x=>taskKey(x)!==taskKey(s)),{task:s.task,pending:s.m.pending}].slice(-12)
}
function activate(s,entry) {
  s.task=entry?.task??task()
  s.m.pending=entry?.pending??0
  s.goal=''
  s.context=false
  s.resume=!!entry
  s.seen.clear()
  s.key=null
  s.queries=0
  s.dirty=true
}
// Serialize disk transactions across DSH processes. Never hold the lock while a tool runs.
async function locked(path,fn) {
  const lock=path+'.lock'
  for(let n=0;;n++) {
    try {await writeFile(lock,String(process.pid),{flag:'wx',mode:0o600});break}
    catch(err) {
      if (!['EEXIST','EPERM','EBUSY'].includes(err.code) || n>=120) throw err
      if (n%20===0) {
        try {
          const info=await stat(lock)
          if (Date.now()-info.mtimeMs>30000) {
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
async function restore(s,path) {
  for (const file of [path,path+'.bak']) {
    try {
      const raw=await readFile(file,'utf8')
      const data=JSON.parse(raw)
      if (!Number.isSafeInteger(data?.calls) || data.calls<0) throw Error('Invalid checkpoint')
      if (raw===s.lastSaved && file===path) return
      const prior=s.lastSaved ? JSON.parse(s.lastSaved) : {}
      const fresh=emptyState()
      hydrate(fresh,data)
      if (Array.isArray(data.history)) for (const entry of data.history.slice(-12)) {
        if (!entry?.task) continue
        const slot=emptyState()
        hydrate(slot,entry)
        fresh.history.push({task:slot.task,pending:slot.m.pending})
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
async function save(s,path,dir) {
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
export function tracker(dir = join(homedir(),'.dsh','plugin-data','dsh-flow')) {
  const sessions=new Map()
  const flushOnly=()=>{}
  function withState(agent,action,immediate=false) {
    const id=sessionId(agent)
    if (!id || typeof id!=='string') return Promise.resolve()
    const path=join(dir,digest(id)+'.auto.json')
    let s=sessions.get(id)
    if (!s) {
      s={...emptyState(),busy:0,queue:Promise.resolve()}
    }
    sessions.delete(id)
    sessions.set(id,s)
    s.busy++
    const run=async()=>{
      const result=await action(s,path)
      if (immediate || !s.dirty) {
        clearTimeout(s.timer)
        s.timer=null
        if (immediate) await save(s,path,dir)
      } else if (!s.timer) {
        s.timer=setTimeout(()=>withState(agent,flushOnly,true).catch(()=>{}),180)
      }
      return result
    }
    const job=s.queue.then(async()=>{
      if (s.loaded && !immediate) return run()
      if (s.loaded && action===flushOnly && !s.dirty) return
      await mkdir(dir,{recursive:true})
      return locked(path,async()=>{
        await restore(s,path)
        s.loaded=true
        return run()
      })
    }).finally(()=>{
      s.busy--
      if (sessions.size>128) for (const [key,item] of sessions) if (!item.busy && !item.timer) { sessions.delete(key); break }
    })
    s.queue=job.catch(()=>{})
    return job
  }
  return {
    dir,
    manual:(agent,fn)=>withState(agent,async s=>{
      if (!s.lastSaved && s.task.turn) s.dirty=true
      return fn(taskKey(s))
    },true),
    flush:agent=>withState(agent,flushOnly,true),
    binding:agent=>{
      const s=sessions.get(sessionId(agent))
      return s ? {key:s.task.turn ? taskKey(s) : undefined,edits:s.m.edits} : undefined
    },
    context:agent=>{
      const s=sessions.get(sessionId(agent))
      return s?.context ? summary(agent,s) : ''
    },
    step(event,decision,resetFocus) {
      return withState(event.agent,async s=>{
        s.stepReads=0
        const msg=decision.messages.find(x=>userText(x))
        const input=userText(msg)
        const index=input?targetIndex(input,s):-1
        if (index>=0) {
          const [target]=s.history.splice(index,1)
          archive(s)
          activate(s,target)
          resetFocus?.()
        } else if (input && !followUp(input,s)) {
          archive(s)
          activate(s)
          resetFocus?.()
          s.task.turn=event.turn||0
          if (/^[a-z0-9-]{1,80}$/i.test(msg.id||'')) s.task.messageId=msg.id
          s.goal=input.slice(0,240)
          // For a fresh question with no tool activity, DSH history is already sufficient.
          if (!s.lastSaved && !s.history.length && !s.m.calls && !s.m.batches) s.dirty=false
        }
        if (!msg || (!s.resume && !(continues.test(input) && (s.task.turn || s.m.calls)))) return decision
        s.resume=false
        s.context=''
        if (mode(s)==='light' && index<0 && !continues.test(input) && !s.task.done.length && !s.m.calls) return decision
        let text=summary(event.agent,s)
        try {
          const saved=JSON.parse(await readFile(join(dir,digest(sessionId(event.agent))+'.json'),'utf8'))
          const note=saved.notes?.find(x=>x.taskId===taskKey(s))?.note ?? (saved.taskId===taskKey(s) ? saved.note : undefined)
          if (typeof note==='string') text+='\n已保存备注 '+JSON.stringify(note.slice(0,1500))
        } catch { /* Manual notes are optional. */ }
        return {...decision,messages:decision.messages.map(x=>x===msg ? {...x,content:[...x.content,{type:'text',text}]} : x)}
      },decision.messages.some(x=>userText(x)))
    },
    clear:agent=>withState(agent,async(s,path)=>{
      await rm(path+'.bak',{force:true})
      await rm(path,{force:true})
      await rm(path.replace(/\.auto\.json$/,'.json'),{force:true})
      Object.assign(s,emptyState())
    },true),
    stats:agent=>withState(agent,s=>({...s.m,mode:mode(s),archivedTasks:s.history.length,task:structuredClone(s.task),saveError:!!s.saveError,
      failureRate:s.m.calls?s.m.failures/s.m.calls:0,repeatRate:s.m.calls?s.m.repeats/s.m.calls:0}),true),
    batch:(agent,report,binding)=>withState(agent,s=>{
      if (report.skipped || (binding?.key && taskKey(s)!==binding.key)) return
      const m=s.m
      m.batches++
      m.batchRetries+=report.retries
      m.batchMs+=report.elapsedMs
      m.batchReads+=report.results.length+report.retries
      m.batchCharsRemoved+=report.charsRemoved||0
      m.skippedReads+=report.duplicatesSkipped
      m.batchFailures+=report.results.filter(x=>!x.ok).length
      if (report.results.some(x=>x.ok)) s.task.done=[...s.task.done.filter(x=>x!=='batch_read'),'batch_read'].slice(-6)
      s.dirty=true
    },true),
    record(exec,result,canHint,removed,elapsed,reused=false,binding) {
      const name=exec.name
      let failed=failedResult(result)
      if (name==='flow_read' && !failed) {
        try {
          const report=JSON.parse(typeof result.value==='string' ? result.value : result.content[0].text)
          failed=report.results.every(item=>!item.ok)
        } catch { /* Preserve the host result for other formats. */ }
      }
      const edit=['edit','write','apply_patch'].includes(name)
      const check=verification(exec,result)
      return withState(exec.agent,state=>{
        const archived=binding?.key && binding.key!==taskKey(state)
        const slot=archived ? state.history.find(x=>taskKey(x)===binding.key) : undefined
        if (archived && !slot) return
        const s=slot ? {...emptyState(),task:slot.task,m:{...state.m,pending:slot.pending}} : state
        const m=s.m,t=s.task
        try {
          return recordResult()
        } finally {
          if (slot) {
            slot.pending=m.pending
            Object.assign(state.m,m,{pending:state.m.pending})
            state.dirty=true
          }
        }
        function recordResult() {
          s.dirty=true
          m.calls++
          if (Number.isFinite(elapsed)) {m.timedCalls++;m.toolMs+=Math.round(elapsed)}
          if (failed) m.failures++
          m.charsRemoved+=removed||0
          if (reused) m.reused++
          const operation=digest(JSON.stringify([name,exec.arguments?.command ?? exec.arguments]))
          if (s.seen.has(operation)) m.repeats++
          if (s.seen.get(operation)) m.retries++
          s.seen.set(operation,failed || check==='failed')
          if (s.seen.size>256) s.seen.delete(s.seen.keys().next().value)
          if (name==='read') {
            m.reads++
            if (s.stepReads!==undefined && ++s.stepReads===2) { m.readGroups++; m.groupedReads+=2 }
            else if (s.stepReads>2) m.groupedReads++
          }
          const query=['read','glob','grep','ls','search'].includes(name)
          s.queries=query && !failed ? (s.queries||0)+1 : 0
          const key=digest(JSON.stringify([operation,failed,result.content]))
          s.streak=s.key===key ? s.streak+1 : 1
          s.key=key
          if (failed || check==='failed') {
            const code=result.error?.info?.code
            t.lastError=(/^[\w.-]+$/.test(name)?name:'tool')+(/^[A-Z_0-9]{1,20}$/.test(code||'')?'.'+code:'')
            t.failedOp=operation
          } else if (operation===t.failedOp && (!check || check==='passed')) {
            t.lastError=''
            delete t.failedOp
          }
          if (!failed && !check && !query && name!=='compress' && /^[\w.-]{1,64}$/.test(name)) {
            t.done=[...t.done.filter(x=>x!==name),name].slice(-6)
          }
          if (check) {
            t.scope=''
            t.check=check
            if (check==='failed') m.failedChecks++
            else if (check==='unknown') m.unknownChecks++
            else {
              m.checks++
              if (binding && binding.edits!==m.edits) t.scope='partial'
              else markChecked(t,m,exec,result)
            }
          }
          if (!failed && edit) {
            t.check=''
            t.scope=''
            const file=exec.arguments?.file_path??exec.arguments?.path
            if (safeFile(file)) t.outstanding=[...t.outstanding,file].slice(-128)
            if (safeFile(file)) t.files=[...new Set([...t.files,file])].slice(-8)
            m.edits++
            m.pending++
            if (canHint && !t.reminded) {
              t.reminded=true
              m.reminders++
              return '完成本批修改后，针对原始需求验证实际效果，记录无法验证的部分。'
            }
          }
          if (!failed && name==='compress') {m.compressions++;s.context=true}
          if ((failed || check==='failed') && s.streak===2) {
            const reason=result.error?.info?.code
            const guidance=reason==='ENOENT' ? '核对工作目录和文件路径。' :
              ['EACCES','EPERM'].includes(reason) ? '检查当前授权范围，权限不足时说明阻塞。' :
              result.value?.timedOut || reason==='ETIMEDOUT' ? '缩小范围并检查超时原因。' :
              check==='failed' ? '先定位失败的测试和断言，修复后复测。' : '检查前置条件或换一种验证方法。'
            return '同一操作重复返回相同错误。停止原样重试，'+guidance
          }
          if (!failed && s.streak===3 && (query || ['pwsh','bash'].includes(name))) return '连续三次操作结果相同。复用已有证据，按需缩小查询范围。'
          if (s.queries===8) return '已连续查询八次。对照验收条件，只补齐仍缺的证据。'
        }
      },edit || !!check || failed || name==='flow_read' || name==='compress')
    }
  }
}
