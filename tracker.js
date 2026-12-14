import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const digest = text => createHash('sha256').update(text).digest('hex')
const initial = () => ({ calls:0, failures:0, repeats:0, retries:0, reads:0, groupedReads:0,
  readGroups:0, edits:0, reminders:0, checks:0, failedChecks:0, compressions:0,
  charsRemoved:0, batchRetries:0, skippedReads:0, batches:0, batchFailures:0, pending:0 })
const checkCommand = /^(?:npm (?:run )?test|pnpm (?:run )?test|yarn test|node --test|pytest|python -m pytest|go test|cargo test|dotnet test|Invoke-Pester)(?:\s|$)/i
function verification(exec) {
  const cmd = exec.arguments?.command?.trim?.() ?? ''
  return exec.name === 'work_verify' || (['pwsh','bash'].includes(exec.name) &&
    checkCommand.test(cmd) && !/[;&|`\r\n<>$]/.test(cmd) && !/--(?:help|version|collect-only|list|dry-run)\b/.test(cmd))
}
function summary(m) {
  return `[dsh-flow] 本会话累计 ${m.calls} 次工具调用，${m.failures} 次失败，${m.edits} 次成功修改。${m.pending ? `最近 ${m.pending} 次修改尚未观察到成功测试。` : '请按当前需求核对测试覆盖范围。'}`
}

export function tracker(dir = join(homedir(),'.dsh','plugin-data','dsh-flow')) {
  const sessions = new Map()
  function withState(agent, action) {
    const id = agent?.session?.header?.id
    if (!id || typeof id !== 'string') return Promise.resolve()
    const path = join(dir,digest(id)+'.auto.json')
    let s = sessions.get(id)
    if (!s) {
      s = { m:initial(), seen:new Map(), busy:0 }
      s.queue = readFile(path,'utf8').then(raw => {
        const data = JSON.parse(raw)
        for (const key of Object.keys(s.m)) if (Number.isSafeInteger(data[key]) && data[key]>=0) s.m[key]=data[key]
        s.reminded = s.m.pending > 0 && s.m.reminders > 0
        s.resume = s.m.calls > 0 || s.m.batches > 0
      }).catch(()=>{})
    }
    sessions.delete(id)
    sessions.set(id,s)
    s.busy++
    const job = s.queue.then(async()=>{
      const result = await action(s,path)
      if (s.dirty) {
        const tmp = path+'.'+randomUUID()+'.tmp'
        try {
          await mkdir(dir,{recursive:true})
          await writeFile(tmp,JSON.stringify({...s.m,savedAt:new Date().toISOString()}),{flag:'wx',mode:0o600})
          await rename(tmp,path)
          s.dirty=false
        } catch { await rm(tmp,{force:true}).catch(()=>{}) }
      }
      return result
    }).finally(()=>{
      s.busy--
      if (sessions.size>128) for (const [key,item] of sessions) if (!item.busy) { sessions.delete(key); break }
    })
    s.queue=job.catch(()=>{})
    return job
  }
  return {
    dir,
    step(event,decision) {
      return withState(event.agent,s=>{
        s.stepReads=0
        if (!s.resume) return decision
        const msg=decision.messages.find(x=>x.role==='user' && x.source?.kind==='user' && Array.isArray(x.content))
        if (!msg) return decision
        s.resume=false
        return {...decision,messages:decision.messages.map(x=>x===msg ? {...x,content:[...x.content,{type:'text',text:summary(s.m)}]} : x)}
      })
    },
    clear:agent=>withState(agent,async(s,path)=>{
      await rm(path,{force:true})
      Object.assign(s,{m:initial(),seen:new Map(),dirty:false,resume:false,reminded:false,key:null,queries:0,stepReads:0})
    }),
    stats:agent=>withState(agent,s=>({...s.m})),
    batch:(agent,report)=>withState(agent,s=>{
      s.m.batches++
      s.m.batchRetries+=report.retries
      s.m.skippedReads+=report.duplicatesSkipped
      s.m.batchFailures+=report.results.filter(x=>!x.ok).length
      s.dirty=true
    }),
    record(exec,result,canHint,removed) {
      return withState(exec.agent,s=>{
        const m=s.m, name=exec.name, failed=!!result.isError
        s.dirty=true
        m.calls++
        if (failed) m.failures++
        m.charsRemoved+=removed
        const operation=digest(JSON.stringify([name,exec.arguments?.command ?? exec.arguments]))
        if (s.seen.has(operation)) m.repeats++
        if (s.seen.get(operation)) m.retries++
        s.seen.set(operation,failed)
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
        if (verification(exec)) {
          const bad=failed || result.value?.exitCode>0 || result.value?.success===false || result.content?.some(x=>/\b(?:[1-9]\d* failed|fail [1-9]\d*|exit code[: ]+[1-9]\d*|FAIL|FAILED)\b/i.test(x.text||'') && !/\bfail 0\b/i.test(x.text||''))
          if (bad) m.failedChecks++
          else { m.checks++; m.pending=0; s.reminded=false }
        }
        if (!failed && ['edit','write','apply_patch'].includes(name)) {
          m.edits++
          m.pending++
          if (canHint && !s.reminded) {
            s.reminded=true
            m.reminders++
            return '完成本批修改后，针对原始需求验证实际效果，记录无法验证的部分。'
          }
        }
        if (!failed && name==='compress') { m.compressions++; return summary(m) }
        if (failed && s.streak===2) return '同一操作连续两次返回相同错误。检查前置条件或换一种验证方法。'
        if (!failed && s.streak===3 && (query || ['pwsh','bash'].includes(name))) return '连续三次操作结果相同。复用已有证据，按需缩小查询范围。'
        if (s.queries===8) return '已连续查询八次。对照验收条件，只补齐仍缺的证据。'
      })
    }
  }
}
