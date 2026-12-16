import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdir, stat, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, posix } from 'node:path'
import { parseCoverage } from './coverage.js'
import { testCommandPattern, validTestCommand } from './commands.js'
import { observeCoverage } from './engine.js'

const digest = text => createHash('sha256').update(text).digest('hex')
const initial = () => ({ calls:0, failures:0, repeats:0, retries:0, reads:0, groupedReads:0,
  readGroups:0, edits:0, reminders:0, checks:0, failedChecks:0, compressions:0,
  prefetchTurns:0,prefetchFiles:0,prefetchRereads:0,prefetchUnobserved:0,modelSteps:0,modelTokens:0,reviewRuns:0,autoTests:0,
  prefetched:0,predictions:0,predictionRereads:0,merged:0,stalls:0,
  charsRemoved:0, batchRetries:0, skippedReads:0, batches:0, batchFailures:0, pending:0,
  unknownChecks:0, timedCalls:0, toolMs:0, batchMs:0, batchReads:0, reused:0, batchCharsRemoved:0 })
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
const safeReport = path => safeFile(path)&&typeof path==='string'&&!/^(?:[a-z]:|[/\\])/i.test(path)&&!path.split(/[\\/]/).includes('..')
const userText = msg => msg?.role==='user' && msg.source?.kind==='user' ? msg.content?.find(x=>x.type==='text')?.text?.trim() : undefined
const task = () => ({turn:0,messageId:'',files:[],outstanding:[],scope:'',done:[],lastError:'',check:'',reminded:false,plan:[],coverage:[]})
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
  if (!explicit && (!['pwsh','bash'].includes(exec.name) || !validTestCommand(cmd))) return ''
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
  const args=cmd.replace(testCommandPattern,'').trim().replace(/^--test-isolation=none\s+/,'')
  const full=exec.name==='work_verify' && exec.arguments?.scope==='full'
  if (full) {
    t.checked=[...new Set([...(t.checked??[]),...t.outstanding])].slice(-128)
    m.pending=0
    t.outstanding=[]
    t.scope='suite'
  } else {
    t.scope=args?'partial':'unknown'
    if (args && !/(?:^|\s)-|::|[\x22'*?]/.test(args)) {
      const stem=x=>x.replaceAll('\\','/').split('/').at(-1).toLowerCase().replace(/\.[a-z0-9]+$/,'').replace(/^test[_-]/,'').replace(/[._-](?:test|spec)$/,'')
      const folder=x=>x.replaceAll('\\','/').toLowerCase().split('/').slice(0,-1)
        .filter(part=>!['.','src','test','tests','__tests__','spec','specs'].includes(part)).join('/')
      const targets=args.split(/\s+/).filter(x=>/\.[a-z0-9]+$/i.test(x))
      if(targets.length!==1 || !/(?:^|[/\\])test[_-]|[._-](?:test|spec)\.|_test\./i.test(targets[0]))return
      for (const target of targets) {
        const matches=[...new Set(t.outstanding.filter(path=>stem(path)===stem(target)))]
        if (matches.length!==1 || folder(matches[0])!==folder(target)) continue
        if(matches[0].split('.').at(-1)!==target.split('.').at(-1))continue
        t.evidence=[...(t.evidence??[]).filter(e=>e.file!==matches[0]),{file:matches[0],test:target,edit:m.edits}].slice(-64)
        if(!t.checked)t.checked=[]
        t.checked=[...new Set([...t.checked,matches[0]])].slice(-128)
        const before=t.outstanding.length
        t.outstanding=t.outstanding.filter(path=>path!==matches[0])
        m.pending=Math.max(0,m.pending-before+t.outstanding.length)
      }
    }
  }
  if (!m.pending) t.reminded=false
}
function markConfiguredCheck(t,m,exec,result) {
  if(incomplete.test(checkText(result)))return
  const command=exec.arguments?.command?.trim()
  const planned=(t.plan??[]).filter(item=>item.test&&item.command===command&&item.files.length)
  if(!planned.length)return
  for(const item of planned)for(const file of item.files){
    t.evidence=[...(t.evidence??[]).filter(e=>e.file!==file),{file,test:`plan:${item.key.slice(0,12)}`,edit:m.edits}].slice(-64)
    t.checked=[...new Set([...(t.checked??[]),file])].slice(-128)
  }
  const files=new Set(planned.flatMap(item=>item.files))
  const before=t.outstanding.length
  t.outstanding=t.outstanding.filter(path=>!files.has(path))
  m.pending=Math.max(0,m.pending-before+t.outstanding.length)
  if(t.scope==='unknown')t.scope='configured'
  if(!m.pending)t.reminded=false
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
    if (s.task.messageId && msg.id===s.task.messageId) return s.goal=text.slice(0,4096)
    if ((e.data.turn??turn)===s.task.turn) fallback=text.slice(0,4096)
  }
  if (fallback) return s.goal=fallback
  return `第 ${s.task.turn} 轮任务`
}
function taskKey(s) { return s.task.messageId || 'turn-'+s.task.turn }
// Derive labels from session history. Never persist the original user request.
const namedFiles=label=>label.match(/(?<![\w./\\:-])(?:[\w-]+\/)*[\w-]+\.(?:js|ts|jsx|tsx|cjs|mjs|vue|py|html|css|json|md|txt|go|rs|java|kt|cs|rb|php|yaml|yml|log)(?![\w./\\-])/gi)??[]
export function auditPlan(text,plan=[]) {
  if(!Array.isArray(plan)||!plan.length||!text)return []
  const findings=[]
  const planned=plan.map((item,index)=>({...item,id:index+1}))
  const verification=item=>{
    const text=`${item.title} ${item.acceptance}`
    return !!(item.test||item.command||
      /(?:运行|执行|确认|验证|检查|验收|run|execute|verify|check).*(?:测试|test|pytest|coverage|覆盖率)|(?:测试|test|coverage|覆盖率).*(?:通过|结果|报告|pass|report)/i.test(text))
  }
  const reporting=item=>/汇总|总结|报告|说明|summary|report/i.test(`${item.title} ${item.acceptance}`)
  const mentions=planned.map(item=>[item.title,item.acceptance,item.command??'',...(item.files??[])].join(' ').toLowerCase()).join('\n')
  for(const file of new Set(namedFiles(text)))if(!mentions.includes(file.toLowerCase()))findings.push({code:'missing-file',file,message:`原请求提到了 ${file}，计划没有对应文件或验证项`})
  const asksTest=/测试|验证|\btests?\b|\btesting\b|pytest|coverage/i.test(text)
  const hasTest=planned.some(verification)
  if(asksTest&&!hasTest)findings.push({code:'missing-verification',message:'原请求要求验证，但计划没有验证步骤'})
  const asksCoverage=/覆盖率|coverage/i.test(text)
  const hasCoverage=planned.some(item=>item.coverageRequired)
  if(asksCoverage&&!hasCoverage)findings.push({code:'missing-coverage',message:'原请求涉及覆盖率，但计划没有明确的逐文件覆盖率验收'})
  const seen=new Set(),byId=new Map(planned.map(item=>[item.id,item]))
  const ancestors=id=>{
    const result=new Set(),stack=[...(byId.get(id)?.dependsOn??[])]
    while(stack.length){
      const parent=stack.pop()
      if(result.has(parent)||!byId.has(parent))continue
      result.add(parent);stack.push(...(byId.get(parent).dependsOn??[]))
    }
    return result
  }
  for(const item of planned){
    const signature=`${(item.title??'').trim().toLowerCase()}|${(item.acceptance??'').trim().toLowerCase()}|${[...(item.files??[])].sort().join(',')}`
    if(seen.has(signature))findings.push({code:'duplicate-item',item:item.id,message:`第 ${item.id} 项与前序任务标题、验收和文件相同`})
    seen.add(signature)
    if(!verification(item)&&!reporting(item)&&!(item.files??[]).length)findings.push({code:'missing-files',item:item.id,message:`第 ${item.id} 项既不是验证项也没有目标文件`})
    if(verification(item)&&!item.test)findings.push({code:'verification-without-test-flag',item:item.id,message:`第 ${item.id} 项是验证步骤但没有标记 test:true`})
    if(item.coverageRequired&&!verification(item))findings.push({code:'coverage-without-test',item:item.id,message:`第 ${item.id} 项要求覆盖率但不是验证项`})
    if(/覆盖率|coverage/i.test(`${item.title} ${item.acceptance}`)&&!item.coverageRequired)findings.push({code:'coverage-not-structured',item:item.id,message:`第 ${item.id} 项提到覆盖率但没有设置 coverageRequired`})
    if(verification(item)){
      const files=new Set(item.files??[])
      const related=planned.filter(other=>other.id<item.id&&!verification(other)&&!reporting(other)&&(!files.size||(other.files??[]).some(file=>files.has(file))))
      const reachable=ancestors(item.id)
      if(related.some(other=>!reachable.has(other.id)))findings.push({code:'verification-missing-dependency',item:item.id,message:`第 ${item.id} 个验证项没有依赖对应开发项`})
    }
    if(item.autoAccept&&(!item.test||!item.command||!item.coverageRequired||!Number.isFinite(Number(item.minimumCoverage))||
      item.acceptance&&/界面|体验|文档|样式|语义|性能|视觉|易用/.test(item.acceptance)))findings.push({code:'unsafe-auto-accept',item:item.id,message:`第 ${item.id} 项不能完全由测试命令和覆盖率自动验收`})
  }
  return findings.slice(0,16)
}
function checklist(agent,s){
  const text=goal(agent,s),t=s.task
  if(!text)return []
  if(Array.isArray(t.plan)&&t.plan.length)return t.plan.map((item,i)=>{
    const record=t.items?.find(r=>r.key===item.key),files=[...new Set([...(item.files??[]),...(record?.files??[])])]
    const proof=(t.evidence??[]).filter(e=>files.includes(e.file))
    const coverageRows=files.map(file=>t.coverage?.find(row=>row.file===file)).filter(Boolean)
    const coverageComplete=files.length>0&&coverageRows.length===files.length
    const coverageMet=coverageComplete&&(item.minimumCoverage===undefined||coverageRows.every(row=>row.linePercent!==null&&row.linePercent>=item.minimumCoverage))
    const accepted=!!(item.acceptance&&record?.status==='accepted'&&files.length&&files.every(f=>t.checked?.includes(f)&&!t.outstanding.includes(f))&&(!item.coverageRequired||coverageMet))
    return {id:i+1,label:item.title,acceptance:item.acceptance,command:item.command,autoAccept:!!item.autoAccept,coverageReport:item.coverageReport,dependsOn:item.dependsOn,status:accepted?'已核对并有测试记录':record?.status==='blocked'?'受阻':record?.status==='active'?'进行中':files.some(f=>t.outstanding.includes(f))?'已修改，待验证':item.coverageRequired&&!coverageMet?'覆盖率证据不足':'待核对',test:item.test,coverageRequired:item.coverageRequired,coverage:{status:item.coverageRequired?(coverageMet?'met':coverageComplete?'below-threshold':'not-measured'):coverageComplete?'measured':'not-requested',minimum:item.minimumCoverage,files:coverageRows},source:'plan',accepted,evidence:proof,files}
  }).map((item,i,items)=>({...item,blockedBy:item.dependsOn.filter(id=>!items[id-1]?.accepted),ready:!item.accepted&&item.status!=='受阻'&&item.dependsOn.every(id=>items[id-1]?.accepted)}))
  const normalized=text.replace(/[，,。；;]\s*(?:修复后|测试后)?\s*(?:直接|只需|仅需)?\s*(?:报告|说明|总结|告诉我|汇报)(?:修改|改动|结果|变更|情况)?[^，,。；;]*$/u,'')
  const chunks=normalized.split(/(?:[、；;\n]|[，,。](?=\s*(?:完成|添加|增加|实现|检查|验证|执行|运行|修复|修改|优化|测试|更新))|(?=然后|接着|再完成)|并且|并(?=完成|测试|验证|修复|修改|运行|执行)|\band\b|以及|和(?=\s*[\w\u4e00-\u9fff]))/iu)
    .map(x=>x.replace(/^[，,\s\d.）)]+/,'').trim()).filter(x=>x&&!/^(?:然后|接着)?(?:修复|修改|完成)?后?(?:请|直接|只需|仅需|只)?(?:报告|说明|总结|告诉我|汇报)(?:修改|改动|结果|变更|情况|即可|[。！])*$/u.test(x))
  if(chunks.length<2 || !/修改|开发|完成|修复|实现|增加|优化|添加|测试|验证|implement|fix|update/i.test(text))return []
  const evidence=[...new Set([...t.files,...t.outstanding,...(t.checked??[])])]
  const labels=new Map([['登录','login'],['注册','register'],['找回密码','reset'],['首页','home']])
  const items=chunks.slice(0,32).map((label,i)=>{
    const test=/测试|验证|验收|\btest\b/i.test(label) && !/\.(?:test|spec)\./i.test(label)
    const explicit=[...label.matchAll(/(?:依赖|完成第|after\s+)\s*(\d+)/gi)].map(m=>Number(m[1])).filter(n=>n>0&&n<=i)
    const dependsOn=explicit.length?explicit:test||/^(?:然后|接着|再完成)/.test(label)?Array.from({length:i},(_,j)=>j+1):[]
    const files=evidence.filter(f=>mentions(label,f))
    const related=evidence.filter(f=>[...labels].some(([k,v])=>label.includes(k)&&f.toLowerCase().includes(v)))
    const status=test?(t.check==='failed'?'失败':t.check==='passed'?(s.m.pending||t.scope!=='suite'?'通过，范围待核对':'套件通过'):'待执行'):
      files.some(f=>t.outstanding.includes(f))?'已修改，待验证':files.length&&files.every(f=>t.checked?.includes(f))?'有关联测试，待验收':related.length?'可能相关，待核对':'待核对'
    const taskFiles=files.length?files:test?(t.evidence??[]).map(e=>e.file):related
    const key=digest([i+1,label.slice(0,140)].join('|'))
    const record=t.items?.find(r=>r.key===key)
    const links=[...new Set([...taskFiles,...(record?.files??[])])]
    const proof=(t.evidence??[]).filter(e=>links.includes(e.file))
    const supported=record&&links.length&&namedFiles(label).every(f=>links.includes(f))&&links.every(f=>t.checked?.includes(f)&&!t.outstanding.includes(f))
    const testProof=test && t.check==='passed' && !s.m.pending &&
      (t.scope==='suite' || (t.scope==='partial' && proof.length>0 && links.every(f=>t.checked?.includes(f)&&!t.outstanding.includes(f))))
    const accepted=test?!!testProof:!!(supported&&record.status==='accepted')
    return {id:i+1,label:label.slice(0,140),acceptance:'',source:'inferred',dependsOn,status:accepted&&!test?'已核对并有测试记录':record?.status==='blocked'?'受阻':record?.status==='active'?'进行中':status,test,coverageRequired:false,coverage:{status:'unknown',files:[]},accepted,evidence:proof,files:links}
  })
  for(const item of items){
    item.blockedBy=item.dependsOn.filter(id=>!items[id-1]?.accepted)
    if(item.blockedBy.length&&item.accepted){item.accepted=false;item.status='等待前置项验收'}
    item.ready=!item.blockedBy.length&&!item.accepted&&item.status!=='受阻'
  }
  return items
}
function summary(agent,s) {
  const {m,task:t}=s
  if (mode(s)==='light' && !checklist(agent,s).length) return '[dsh-flow] 历史目标（仅供参考）'+JSON.stringify(goal(agent,s))
  const items=checklist(agent,s)
  const open=items.filter(x=>x.ready).map(x=>x.id)
  const next=t.lastError ? '检查失败原因，调整后复测' : m.pending ? '核对修改并运行相关测试' : open.length ? '核对验收项 '+open.join('、') : '对照原任务核对剩余事项'
  return '[dsh-flow] 历史任务记录，仅供参考，以当前请求为准。'+JSON.stringify({目标:goal(agent,s).slice(0,600),已成功操作:t.done,修改文件:t.files,待验证次数:m.pending,待验证文件:[...new Set(t.outstanding)].slice(-8),测试范围:t.scope,最近测试:t.check,近期失败:t.lastError,建议下一步:next,验收清单:items})
}
function hydrate(s,data) {
  for (const key of Object.keys(s.m)) if (Number.isSafeInteger(data[key]) && data[key]>=0) s.m[key]=data[key]
  const t=data.task??{}
  if (Number.isSafeInteger(t.turn)) s.task.turn=t.turn
  if (/^[a-z0-9-]{1,80}$/i.test(t.messageId||'')) s.task.messageId=t.messageId
  if (typeof t.failedOp==='string' && /^[a-f0-9]{64}$/.test(t.failedOp)) s.task.failedOp=t.failedOp
  if (Array.isArray(t.outstanding)) s.task.outstanding=t.outstanding.filter(safeFile).slice(-128)
  if(Array.isArray(t.items))s.task.items=t.items.filter(r=>/^[a-f0-9]{64}$/.test(r?.key)&&['accepted','blocked','active'].includes(r.status)&&Array.isArray(r.files)&&r.files.every(safeFile)&&(r.status!=='accepted'||r.files.length)).slice(-32).map(({key,status,files})=>({key,status,files:files.slice(0,8)}))
  if(Array.isArray(t.plan))s.task.plan=t.plan.filter(item=>typeof item?.title==='string'&&item.title.length>0&&item.title.length<=140&&typeof item.acceptance==='string'&&item.acceptance.length>0&&item.acceptance.length<=300&&Array.isArray(item.dependsOn)&&item.dependsOn.every(id=>Number.isSafeInteger(id)&&id>0)&&Array.isArray(item.files)&&item.files.every(safeFile)&&(item.command===undefined||validTestCommand(item.command))&&(item.coverageReport===undefined||safeReport(item.coverageReport))).slice(0,32).map((item,index)=>({key:digest([index+1,item.title].join('|')),title:item.title,acceptance:item.acceptance,dependsOn:[...new Set(item.dependsOn)].slice(0,32),files:[...new Set(item.files)].slice(0,8),test:!!item.test,command:item.command,autoAccept:!!item.autoAccept,coverageReport:item.coverageReport,coverageRequired:!!item.coverageRequired,minimumCoverage:Number.isFinite(item.minimumCoverage)?Number(item.minimumCoverage):undefined}))
  if(Array.isArray(t.coverage))s.task.coverage=t.coverage.filter(row=>safeFile(row?.file)&&Number.isFinite(row?.linePercent)).slice(-128).map(row=>({file:row.file,linePercent:Number(row.linePercent),branchPercent:Number.isFinite(row.branchPercent)?Number(row.branchPercent):null,functionPercent:Number.isFinite(row.functionPercent)?Number(row.functionPercent):null,format:typeof row.format==='string'?row.format.slice(0,32):'unknown'}))
  if(Array.isArray(t.evidence))s.task.evidence=t.evidence.filter(e=>safeFile(e?.file)&&safeFile(e?.test)&&Number.isSafeInteger(e.edit)).slice(-64).map(({file,test,edit})=>({file,test,edit}))
  if(t.audit&&Array.isArray(t.audit.gaps))s.task.audit={gaps:t.audit.gaps.filter(Number.isSafeInteger).slice(0,32),checks:Number(t.audit.checks)||0,pending:Number(t.audit.pending)||0}
  if(Array.isArray(t.checked))s.task.checked=t.checked.filter(safeFile).slice(-128)
  if (['partial','suite','unknown','configured'].includes(t.scope)) s.task.scope=t.scope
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
  s.window=[]
  s.key=null
  s.queries=0
  s.dirty=true
}
// Serialize disk transactions across DSH processes. Never hold the lock while a tool runs.
export async function locked(path,fn) {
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
    resumePaths:agent=>{
      const s=sessions.get(sessionId(agent))
      if(!s||/不读|不要|禁止|不许|不看|仅|只读|只看|无需|别读|勿|without|only|never|don't/i.test(goal(agent,s)))return []
      const next=checklist(agent,s).find(x=>x.ready&&!x.test)
      return next ? [...new Set([...next.files,...namedFiles(next.label)])].slice(0,3) : []
    },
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
          s.goal=input.slice(0,4096)
          // For a fresh question with no tool activity, DSH history is already sufficient.
          if (!s.lastSaved && !s.history.length && !s.m.calls && !s.m.batches) s.dirty=false
        }
        if(msg && checklist(event.agent,s).length)s.context=true
        if (!msg || (!s.resume && !(continues.test(input) && (s.task.turn || s.m.calls)))) return decision
        s.resume=false
        s.context=!!checklist(event.agent,s).length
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
    item:(agent,id,status,files=[])=>withState(agent,s=>{
      const entry=checklist(agent,s).find(x=>x.id===id)
      if(!entry||!['active','blocked','accepted'].includes(status))throw Error('请核对当前清单和状态')
      if(entry.source!=='plan'&&status==='accepted')throw Error('缺少结构化计划，推断清单不能直接验收，请先用 flow_progress plan 建立结构化验收项')
      if(entry.blockedBy.length&&status!=='blocked')throw Error('当前子任务仍有未验收的前置项')
      const plannedFiles=new Set((s.task.plan??[]).flatMap(item=>item.files??[]))
      if(!Array.isArray(files)||files.length>8||!files.every(f=>safeFile(f)&&(s.task.files.includes(f)||s.task.checked?.includes(f)||plannedFiles.has(f))))throw Error('仅可关联本任务的文件')
      const links=[...new Set([...entry.files,...files])]
      if(links.length>8)throw Error('每项最多关联八个文件')
      if(status==='blocked'&&entry.blockedBy.length===0)throw Error('没有未验收的前置项，不能标记为依赖阻塞')
      const verified=entry.test
        ? s.task.check==='passed'&&links.length>0&&links.every(f=>(s.task.evidence??[]).some(e=>e.file===f)&&s.task.checked?.includes(f)&&!s.task.outstanding.includes(f))&&['suite','partial','configured'].includes(s.task.scope)
        : s.task.check==='passed'&&links.length>0&&namedFiles(entry.label).every(f=>links.includes(f))&&links.every(f=>s.task.checked?.includes(f)&&!s.task.outstanding.includes(f))
      if(status==='accepted'&&(!verified||entry.coverage.status==='below-threshold'||entry.coverage.status==='not-measured'))throw Error('缺少可匹配的通过记录或覆盖率证据，保留待验收状态')
      const key=digest([entry.id,entry.label].join('|'))
      s.task.items=[...(s.task.items??[]).filter(r=>r.key!==key),{key,status,files:links}].slice(-32)
      s.dirty=true
      return JSON.stringify(checklist(agent,s).find(x=>x.id===id))
    },true),
    plan:(agent,items)=>withState(agent,s=>{
      if(!Array.isArray(items)||items.length<1||items.length>32)throw Error('任务计划需要 1–32 个子任务。')
      const plan=items.map((item,index)=>{
        if(typeof item?.title!=='string'||!item.title.trim()||item.title.length>140||typeof item.acceptance!=='string'||!item.acceptance.trim()||item.acceptance.length>300||!Array.isArray(item.dependsOn??[])||!Array.isArray(item.files??[]))throw Error('每个子任务必须有明确的验收条件。')
        const dependsOn=[...new Set(item.dependsOn??[])]
        if(dependsOn.some(id=>!Number.isSafeInteger(id)||id<1||id>index+1)||dependsOn.includes(index+1))throw Error('依赖只能指向更早的子任务。')
        const files=[...new Set(item.files??[])]
        if(files.length>8||files.some(f=>!safeFile(f)))throw Error('每个子任务最多关联八个安全文件路径。')
        const coverageRequired=!!item.coverageRequired
        if(coverageRequired&&!item.test)throw Error('覆盖率要求必须关联测试子任务。')
        if(item.command!==undefined&&(!item.test||!validTestCommand(item.command)))throw Error('验证命令必须是受支持的测试运行器且不能包含 shell 控制符。')
        if(item.autoAccept&&(!item.test||!item.command||!item.coverageRequired||!Number.isFinite(Number(item.minimumCoverage))))throw Error('自动验收只适用于显式测试命令和明确最低覆盖率的验收。')
        if(item.coverageReport!==undefined&&!safeReport(item.coverageReport))throw Error('覆盖率报告必须是工作区内的相对路径。')
        const minimumCoverage=coverageRequired?Number(item.minimumCoverage):undefined
        if(coverageRequired&&(!Number.isFinite(minimumCoverage)||minimumCoverage<0||minimumCoverage>100))throw Error('覆盖率要求必须是 0–100 的数字。')
        const coverageReport=typeof item.coverageReport==='string'?posix.normalize(item.coverageReport.replaceAll('\\','/')):undefined
        return {key:digest([index+1,item.title.trim()].join('|')),title:item.title.trim(),acceptance:item.acceptance.trim(),dependsOn,files,test:!!item.test,command:item.command,autoAccept:!!item.autoAccept,coverageReport,coverageRequired,minimumCoverage}
      })
      s.task.plan=plan;s.task.items=[];s.dirty=true;s.context=true
      return JSON.stringify(checklist(agent,s))
    },true),
    measure:(agent,metrics)=>withState(agent,s=>{
      if(!s.lastSaved&&!s.dirty)return
      for(const k of ['prefetchTurns','prefetchFiles','prefetchRereads','prefetchUnobserved','modelSteps','modelTokens'])if(Number.isSafeInteger(metrics[k])&&metrics[k]>0)s.m[k]+=metrics[k]
      s.dirty=true
    },true),
    coverage:(agent,text)=>withState(agent,s=>{
      const t=s.task,plain=String(text??'').replace(/^\d+:\s?/gm,'')
      const targets=[...new Set([...(t.files??[]),...(t.outstanding??[]),...(t.checked??[]),...(t.plan??[]).flatMap(item=>item.files??[])])]
      const rows=parseCoverage(plain,targets)
      if(!rows.length)return rows
      t.coverage=[...(t.coverage??[]).filter(row=>!rows.some(next=>next.file===row.file)),...rows].slice(-128)
      observeCoverage(agent,rows.map(row=>row.file))
      s.dirty=true
      return rows
    },true),
    planFindings:agent=>withState(agent,s=>auditPlan(goal(agent,s),s.task.plan)),
    audit:(agent,audit,binding)=>withState(agent,s=>{
      if(binding.key!==taskKey(s)||binding.edits!==s.m.edits)return
      s.task.audit=audit;s.m.reviewRuns++;s.m.autoTests+=audit.checks;s.dirty=true
    },true),
    stats:agent=>withState(agent,s=>({...s.m,mode:mode(s),checklist:checklist(agent,s),archivedTasks:s.history.length,task:structuredClone(s.task),saveError:!!s.saveError,
      policy:{concurrency:s.policyConcurrency??null,latencyMs:Math.round(s.latency??0),costMs:Math.round(s.cost??0)},
      analyzers:s.analyzerStatus?Object.fromEntries(s.analyzerStatus):{},
      estimatedTokensRemoved:Math.floor((s.m.charsRemoved+s.m.batchCharsRemoved)/4),
      failureRate:s.m.calls?s.m.failures/s.m.calls:0,repeatRate:s.m.calls?s.m.repeats/s.m.calls:0,
      prefetchRereadRate:s.m.prefetchFiles?s.m.prefetchRereads/s.m.prefetchFiles:0,
      prefetchUnobservedRate:s.m.prefetchFiles?s.m.prefetchUnobserved/s.m.prefetchFiles:0,
      predictionRereadRate:s.m.predictions?s.m.predictionRereads/s.m.predictions:0}),true),
    batch:(agent,report,binding)=>withState(agent,s=>{
      if (report.skipped || (binding?.key && taskKey(s)!==binding.key)) return
      const m=s.m
      m.batches++
      m.prefetched+=report.prefetched||0
      m.predictions+=report.predictions||0
      m.predictionRereads+=report.predictionRereads||0
      m.merged+=report.merged||0
      m.batchRetries+=report.retries
      m.batchMs+=report.elapsedMs
      m.batchReads+=report.results.length+report.retries-(report.merged||0)
      m.batchCharsRemoved+=report.charsRemoved||0
      m.skippedReads+=report.duplicatesSkipped
      m.batchFailures+=report.results.filter(x=>!x.ok).length
      if (report.results.some(x=>x.ok)) s.task.done=[...s.task.done.filter(x=>x!=='batch_read'),'batch_read'].slice(-6)
      s.dirty=true
    },true),
    record(exec,result,canHint,removed,elapsed,reused=false,binding,hit=false) {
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
          if(hit)m.predictionRereads++
          const operation=digest(JSON.stringify([name,exec.arguments?.command ?? exec.arguments]))
          if(name!=='flow_read_next'){
            if (s.seen.has(operation)) m.repeats++
            if (s.seen.get(operation)) m.retries++
            s.seen.set(operation,failed || check==='failed')
          }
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
            if (check==='failed') {
              m.failedChecks++
              if(t.items)t.items=t.items.filter(r=>r.status!=='accepted')
              const stale=(t.checked??[]).filter(f=>!t.outstanding.includes(f))
              t.outstanding=[...t.outstanding,...stale].slice(-128)
              m.pending+=stale.length
              t.checked=[];t.evidence=[]
            }
            else if (check==='unknown') m.unknownChecks++
            else {
              m.checks++
              const coverageTargets=[...new Set([...(t.outstanding??[]),...(t.files??[]),...(t.plan??[]).flatMap(item=>item.files??[])])]
              if (binding && binding.edits!==m.edits) t.scope='partial'
              else {
                markChecked(t,m,exec,result)
                markConfiguredCheck(t,m,exec,result)
                const coverage=parseCoverage(checkText(result),coverageTargets)
                if(coverage.length)t.coverage=[...(t.coverage??[]).filter(row=>!coverage.some(next=>next.file===row.file)),...coverage].slice(-128)
              }
            }
          }
          if (!failed && edit) {
            t.check=''
            t.scope=''
            const file=exec.arguments?.file_path??exec.arguments?.path
            const patch=exec.arguments?.patch??exec.arguments?.input??exec.arguments?.patchText
            const files=new Set([file].filter(safeFile))
            if(name==='apply_patch'&&typeof patch==='string'){
              for(const match of patch.matchAll(/^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/gm)){
                if(safeFile(match[1].trim()))files.add(match[1].trim())
              }
            }
            delete t.audit
            if(t.items)t.items=t.items.filter(r=>!r.files.some(f=>files.has(f)))
            if(t.coverage)t.coverage=t.coverage.filter(row=>!files.has(row.file))
            for(const path of files){
              if(t.evidence)t.evidence=t.evidence.filter(e=>e.file!==path)
              if(t.checked)t.checked=t.checked.filter(x=>x!==path)
              t.outstanding=[...t.outstanding,path].slice(-128)
              t.files=[...new Set([...t.files,path])].slice(-8)
            }
            m.edits++
            m.pending+=Math.max(1,files.size)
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
          if(query||failed||edit){
            s.window=[...(s.window??[]),key].slice(-6)
            if(s.window.length===6 && new Set(s.window).size<=3){
              s.window=[];m.stalls++
              return '最近六次操作重复且结果没变化。停止循环，核对遗漏的验收项并改用不同证据。'
            }
          }else s.window=[]
          if (s.queries===8) return '已连续查询八次。对照验收条件，只补齐仍缺的证据。'
        }
      },edit || !!check || failed || name==='flow_read' || name==='compress')
    }
  }
}
