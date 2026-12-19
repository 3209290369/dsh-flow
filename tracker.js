import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdir, readFile, stat, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, posix, relative, resolve } from 'node:path'
import { parseCoverage } from './coverage.js'
import { validTestCommand } from './commands.js'
import { clearAnchorCache, flushAnchorCache, observeCoverage } from './engine.js'
import { isBlockedPath } from './sensitive.js'
import { taskBriefLimit, taskConstraintLimit, sanitizeBriefText, deriveTaskBrief, deriveTaskConstraints } from './task-brief.js'
import { namedFiles, auditPlan } from './plan-audit.js'
import { failedResult, checkText, verification, markChecked, markConfiguredCheck } from './test-verification.js'
export { verification } from './test-verification.js'
export { auditPlan } from './plan-audit.js'
export { deriveTaskBrief, deriveTaskConstraints, sanitizeBriefText } from './task-brief.js'
export { locked } from './checkpoint-store.js'
import { continueInput, returnTaskInput, startsTaskInput, followUpStatus, followUpQuestionTerms, followUpRetryPrefix, restrictedIntent, testIntent, coverageIntent, reportingIntent, codeChangeIntent, dependencyIntent, dependencyRestriction, compareIntent, shortReadIntent, uiSemanticIntent, testLabelIntent } from './multilingual.js'
import { digest, initial, historyLimit, task, taskKey, safeFile, safeReport, hydrate, emptyState, archive, activate, locked, restore, save } from './checkpoint-store.js'
import { hydrateSharedProgress, saveSharedProgress, loadNote, clearNotes, clearSharedProgress, clearSharedTask } from './progress-store.js'
import { contextMessage } from './context-message.js'

const sessionId = agent => agent?.session?.header?.id
function workspacePath(agent,file){
  const cwd=agent?.session?.header?.cwd
  if(typeof cwd!=='string'||!cwd.trim()||!safeFile(file))return null
  const root=resolve(cwd),target=resolve(root,file),rel=relative(root,target)
  return rel&&!rel.startsWith('..')&&!isAbsolute(rel)?target:null
}
async function fileHash(agent,file){
  const path=workspacePath(agent,file)
  if(!path)return null
  try{return createHash('sha256').update(await readFile(path)).digest('hex')}
  catch{return null}
}
async function captureFileHashes(agent,t,files=t.checked??[]){
  const targets=[...new Set(files.filter(safeFile))]
  if(!targets.length)return
  const rows=[]
  for(const file of targets){
    const sha256=await fileHash(agent,file)
    if(sha256)rows.push({file,sha256})
  }
  if(!rows.length)return
  const byFile=new Map(rows.map(row=>[row.file,row]))
  t.hashes=[...(t.hashes??[]).filter(row=>!byFile.has(row.file)),...rows].slice(-128)
  if(t.evidence)t.evidence=t.evidence.map(row=>byFile.has(row.file)?{...row,sha256:byFile.get(row.file).sha256}:row)
}
async function refreshFileHashes(agent,s){
  const hashes=s.task.hashes??[]
  if(!hashes.length)return
  const stale=[]
  for(const row of hashes){
    const current=await fileHash(agent,row.file)
    if(!current||current!==row.sha256)stale.push(row.file)
  }
  if(!stale.length)return
  const changed=new Set(stale)
  const added=stale.filter(file=>!s.task.outstanding.includes(file))
  s.task.outstanding=[...s.task.outstanding,...added].slice(-128)
  s.task.checked=(s.task.checked??[]).filter(file=>!changed.has(file))
  s.task.evidence=(s.task.evidence??[]).filter(row=>!changed.has(row.file))
  s.task.hashes=hashes.filter(row=>!changed.has(row.file))
  s.task.coverage=(s.task.coverage??[]).filter(row=>!changed.has(row.file))
  if(s.task.items)s.task.items=s.task.items.filter(row=>!row.files.some(file=>changed.has(file)))
  s.task.check=''
  s.task.scope=''
  s.m.pending+=added.length
  s.dirty=true
}
const continues = continueInput
const returnTask = returnTaskInput
const startsTask = startsTaskInput
function mentions(input,file) {
  const escaped=RegExp.escape(file)
  return new RegExp('(?:^|[^a-zA-Z0-9_./\\\\-])'+escaped+'(?![a-zA-Z0-9_./\\\\-])','u').test(input)
}
const returnPrefix = /^(?:请问[，,\s]*)?(?:请|帮我|麻烦)?(?:回到|切回|返回|继续|恢复|resume\b|vuelve\b|volver\b|regresa\b|regresar\b|reviens\b|revenir\b|retourne\b|retourner\b|zurück\b|gehe zurück\b|volte\b|voltar\b|вернись|вернуться|возвращайся|戻って|돌아가)/iu
const matchStop = new Set(['回到','切回','返回','继续','恢复','之前','刚才','前面','那个','这个','一个','任务','工作','话题','上一','上个','前一个','请用','帮我','麻烦','然后','最后','一下','进度','结果','读取','保存','验证','处理','问题',
  'back','to','the','task','previous','last','earlier','resume','return','continue','please','go','with','and','from'])
function matchTokens(text) {
  const tokens = new Set()
  for (const m of String(text).matchAll(/[a-zA-Z_][a-zA-Z0-9_.-]{1,60}/g)) {
    const word = m[0].toLowerCase()
    if (word.length >= 2 && !matchStop.has(word)) tokens.add(word)
  }
  for (const m of String(text).matchAll(/[\u3400-\u9fff]+/g)) {
    const chunk = m[0]
    for (let i = 0; i < chunk.length - 1; i++) {
      const bigram = chunk.slice(i, i + 2)
      if (!matchStop.has(bigram)) tokens.add(bigram)
    }
  }
  return tokens
}
function taskMatchScore(input, entry) {
  const tokens = matchTokens(input)
  if (!tokens.size) return 0
  const hay = [entry.brief, ...(entry.constraints ?? []),
    ...(entry.plan ?? []).flatMap(item => [item.title, item.acceptance, ...(item.files ?? [])]),
    ...(entry.files ?? [])].filter(Boolean).join(' ').toLowerCase()
  let score = 0
  for (const token of tokens) if (hay.includes(token)) score += token.length >= 3 ? 3 : 1
  return score
}
function targetIndex(input,s) {
  if (returnTask.test(input)) return s.history.length-1
  if (!returnPrefix.test(input)) return -1
  const turn=/第\s*(\d+)\s*轮/.exec(input)
  if (turn) return s.history.findLastIndex(x=>x.task.turn===Number(turn[1]))
  if (s.task.files.some(f=>mentions(input,f))) return -1
  const candidates=s.history.filter(x=>x.task.files.some(f=>mentions(input,f)))
  if (candidates.length===1) return s.history.indexOf(candidates[0])
  const focus=input.split(/[：:。！？!?；;\n]/)[0].slice(0,160)
  const scored=s.history.map((item,index)=>({index,score:taskMatchScore(focus,item.task)})).filter(x=>x.score>0)
    .sort((a,b)=>b.score-a.score)
  if (scored.length>=1 && scored[0].score>=2 && (scored.length===1 || scored[0].score>scored[1].score)) return scored[0].index
  return -1
}
function followUp(input,s) {
  input=input.replace(/^请问[，, ]*/,'')
  if (/^(?:现在|接着|然后|再|顺便)?(?:请|帮我)?(?:修复|处理|检查|分析|优化|修改|corrige|arregla|réparer|behebe|corrigir|исправ|修正して|수정해)(?:一下)?(?:另|其他|其它|新项目|nuevo proyecto|otro módulo|nouveau projet|autre module|neues projekt|anderes modul|novo projeto|outro módulo|новый проект|другой модуль|新しいプロジェクト|別のモジュール|새 프로젝트|다른 모듈)/iu.test(input)) return false
  if (continues.test(input)) return true
  if (startsTask.test(input) || (!s.task.turn && !s.m.pending)) return false
  if (s.task.files.some(path=>mentions(input,path))) return true
  if (shortReadIntent.test(input) || compareIntent.test(input) && input.length<40) return true
  if (/^(?:现在|接着|然后|再|顺便)?(?:请|帮我)?(?:创建|写一|生成|设计|编写|新建|制作|crear|créer|erstelle|erstellen|criar|создай|作成|만들)/iu.test(input)) return false
  if (input.length>160) return false
  if (followUpStatus.test(input)) return true
  if (/[?？]$/.test(input) && followUpQuestionTerms.test(input)) return true
  return !!(s.m.pending || s.task.lastError) && followUpRetryPrefix.test(input)
}
const userText = msg => msg?.role==='user' && msg.source?.kind==='user' ? msg.content?.find(x=>x.type==='text')?.text?.trim() : undefined
function mode(s) {
  if (s.m.pending || s.task.lastError || s.task.check || s.context || s.task.files.length || s.task.done.some(x=>x!=='batch_read')) return 'tracked'
  return 'light'
}
function goal(agent,s) {
  if (s.goal) return s.goal
  if (s.task.brief) return s.goal=s.task.brief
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
    return {id:i+1,label:item.title,acceptance:item.acceptance,command:item.command,testReport:item.testReport,autoAccept:!!item.autoAccept,coverageReport:item.coverageReport,dependsOn:item.dependsOn,status:accepted?'已核对并有测试记录':record?.status==='blocked'?'受阻':record?.status==='active'?'进行中':files.some(f=>t.outstanding.includes(f))?'已修改，待验证':item.coverageRequired&&!coverageMet?'覆盖率证据不足':'待核对',test:item.test,coverageRequired:item.coverageRequired,coverage:{status:item.coverageRequired?(coverageMet?'met':coverageComplete?'below-threshold':'not-measured'):coverageComplete?'measured':'not-requested',minimum:item.minimumCoverage,files:coverageRows},source:'plan',accepted,evidence:proof,files}
  }).map((item,i,items)=>({...item,blockedBy:item.dependsOn.filter(id=>!items[id-1]?.accepted),ready:!item.accepted&&item.status!=='受阻'&&item.dependsOn.every(id=>items[id-1]?.accepted)}))
  const normalized=text
    .replace(/[，,。；;]\s*(?:修复后|测试后)?\s*(?:直接|只需|仅需)?\s*(?:报告|说明|总结|告诉我|汇报)(?:修改|改动|结果|变更|情况)?[^，,。；;]*$/u,'')
    .replace(/(?:[,，。;；]\s*)?(?:and\s+)?(?:report|summarize|summarise|tell me|informe|resumen|rapport|bericht|relatório|отч[её]т|まとめ|요약)(?:\s+[\p{L}\d_-]+){0,8}[.!。！]?$/iu,'')
  const actionWords='完成|添加|增加|实现|检查|验证|执行|运行|修复|修改|优化|测试|更新|complete|add|implement|check|verify|execute|run|fix|modify|update|optimi[sz]e|test|completar|añadir|agregar|implementar|verificar|ejecutar|corregir|modificar|actualizar|probar|terminer|ajouter|implémenter|vérifier|exécuter|corriger|modifier|mettre à jour|optimiser|tester|abschließen|hinzufügen|implementieren|prüfen|ausführen|korrigieren|ändern|aktualisieren|optimieren|testen|concluir|adicionar|executar|otimizar|testar|завершить|добавить|реализовать|проверить|выполнить|исправить|изменить|обновить|оптимизировать|тестировать|完了|追加|実装|確認|実行|修正|変更|更新|最適化|テスト|완료|추가|구현|확인|실행|수정|변경|업데이트|최적화|테스트'
  const connector='(?<![\\p{L}\\p{N}_])(?:and|then|et|puis|und|dann|y|e|и|затем|そして|次に|그리고|및)(?![\\p{L}\\p{N}_])'
  const chunks=normalized.split(new RegExp(`(?:[、；;\\n]|[,，。.](?=\\s*(?:${actionWords}))|(?=然后|接着|再完成)|并且|并(?=${actionWords})|以及|和(?=\\s*[\\w\\u4e00-\\u9fff])|${connector})`,'iu'))
    .map(x=>x.replace(/^[，,\s\d.）)]+/,'').trim()).filter(x=>x&&!(reportingIntent.test(x)&&x.length<80)&&!/^(?:然后|接着)?(?:修复|修改|完成)?后?(?:请|直接|只需|仅需|只)?(?:报告|说明|总结|告诉我|汇报)(?:修改|改动|结果|变更|情况|即可|[。！])*$/u.test(x))
  if(chunks.length<2 || (!codeChangeIntent.test(text)&&!testIntent.test(text)))return []
  const evidence=[...new Set([...t.files,...t.outstanding,...(t.checked??[])])]
  const labels=new Map([
    ['登录','login'],['注册','register'],['找回密码','reset'],['首页','home'],
    ['iniciar sesión','login'],['registro','register'],['restablecer','reset'],['inicio','home'],
    ['connexion','login'],['inscription','register'],['réinitialiser','reset'],['accueil','home'],
    ['anmeldung','login'],['registrierung','register'],['zurücksetzen','reset'],['startseite','home'],
    ['entrar','login'],['cadastro','register'],['redefinir','reset'],['início','home'],
    ['вход','login'],['регистрац','register'],['сброс','reset'],['главн','home'],
    ['ログイン','login'],['登録','register'],['リセット','reset'],['ホーム','home'],
    ['로그인','login'],['회원가입','register'],['재설정','reset'],['홈','home']
  ])
  const items=chunks.slice(0,32).map((label,i)=>{
    const test=testLabelIntent.test(label) && !/\.(?:test|spec)\./i.test(label)
    const explicit=[...label.matchAll(/(?:依赖|完成第|after\s+|depende de|après|nach|após|после|依存|후)\s*(\d+)/gi)].map(m=>Number(m[1])).filter(n=>n>0&&n<=i)
    const dependsOn=explicit.length?explicit:test||/^(?:然后|接着|再完成|then|puis|dann|luego|depois|затем|そして|次に|그리고)/i.test(label)?Array.from({length:i},(_,j)=>j+1):[]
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
  const unresolved=items.filter(x=>!x.accepted)
  const compactItems=unresolved.slice(0,8).map(item=>({
    id:item.id,label:item.label.slice(0,96),...(item.acceptance?{acceptance:item.acceptance.slice(0,160)}:{}),
    status:item.status,files:item.files.slice(0,4),dependsOn:item.dependsOn,
    ...(item.blockedBy?.length?{blockedBy:item.blockedBy}:{}),ready:item.ready,accepted:item.accepted,
    ...(item.test?{test:true}:{}),...(item.coverageRequired?{coverageStatus:item.coverage.status,minimumCoverage:item.coverage.minimum}:{}),
  }))
  const completed=items.length-unresolved.length
  const pendingFiles=[...new Set(t.outstanding)].slice(-8)
  const brief=sanitizeBriefText(t.brief||goal(agent,s)).slice(0,360)
  const constraints=(t.constraints??[]).filter(item=>item!==brief&&!brief.includes(item))
  const payload={
    目标:brief,
    ...(constraints.length?{关键约束:constraints.slice(0,4)}:{}),
    ...(t.files?.length?{修改文件:t.files.slice(-8)}:{}),
    待验证次数:m.pending,
    ...(pendingFiles.length?{待验证文件:pendingFiles}:{}),
    ...(t.lastError?{近期失败:t.lastError}:{}),
    ...(completed>0?{已完成验收项:completed}:{}),
    ...(compactItems.length?{验收清单:compactItems}:{}),
    ...(items.length>compactItems.length+completed?{其余待验收项:items.length-compactItems.length-completed}:{}),
    ...(items.length||m.pending||t.lastError?{建议下一步:next}:{})
  }
  return '[dsh-flow] 任务摘要（仅供继续当前任务参考，以当前请求为准）。'+JSON.stringify(payload)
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
      await refreshFileHashes(agent,s)
      const result=await action(s,path)
      if (immediate || !s.dirty) {
        clearTimeout(s.timer)
        s.timer=null
        if (immediate) {
          const wasDirty=s.dirty
          await save(s,path,dir)
          if (wasDirty && !s.saveError) await saveSharedProgress(agent,dir,s).catch(()=>{})
        }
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
        if(!s.task.turn&&!s.m.calls&&!s.m.batches&&!s.m.edits&&!s.task.brief)await hydrateSharedProgress(s,agent,dir).catch(()=>{})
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
      if(!s||restrictedIntent.test(goal(agent,s)))return []
      const next=checklist(agent,s).find(x=>x.ready&&!x.test)
      return next ? [...new Set([...next.files,...namedFiles(next.label)])].slice(0,3) : []
    },
    manual:(agent,fn)=>withState(agent,async s=>{
      if (!s.lastSaved && s.task.turn) s.dirty=true
      return fn(taskKey(s),{taskBrief:s.task.brief})
    },true),
    flush:async agent=>{
      const result=await withState(agent,flushOnly,true)
      await flushAnchorCache(agent).catch(()=>{})
      return result
    },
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
          s.task.brief=deriveTaskBrief(input)
          s.task.constraints=deriveTaskConstraints(input)
          // For a fresh question with no tool activity, DSH history is already sufficient.
          if (!s.lastSaved && !s.history.length && !s.m.calls && !s.m.batches) s.dirty=false
        }
        if(msg && checklist(event.agent,s).length)s.context=true
        if (!msg || (!s.resume && !(continues.test(input) && (s.task.turn || s.m.calls)))) return decision
        s.resume=false
        s.context=!!checklist(event.agent,s).length
        if (mode(s)==='light' && index<0 && !continues.test(input) && !s.task.done.length && !s.m.calls) return decision
        let text=summary(event.agent,s)
        let hasNote=false
        try {
          const note=await loadNote(event.agent,dir,taskKey(s),{taskBrief:s.task.brief})
          if (note && typeof note.note==='string') { text+='\n已保存备注 '+JSON.stringify(note.note.slice(0,1500)); hasNote=true }
        } catch { /* Manual notes are optional. */ }
        const summaryLine=index>=0
          ? `已恢复历史任务进度${hasNote?'与备注':''}`
          : '已注入任务进度摘要'
        return {...decision,messages:[...decision.messages,contextMessage(text,summaryLine)]}
      },decision.messages.some(x=>userText(x)))
    },
    clear:(agent,scope='session')=>withState(agent,async(s,path)=>{
      if(!['task','session','workspace'].includes(scope))throw Error('clear 的 scope 必须是 task、session 或 workspace。')
      await rm(path+'.bak',{force:true})
      await rm(path,{force:true})
      await rm(path.replace(/\.auto\.json$/,'.json'),{force:true})
      if(scope==='task'){
        const key=taskKey(s)
        await clearSharedTask(agent,dir,key).catch(()=>{})
        await clearNotes(agent,dir,{scope:'task',taskId:key}).catch(()=>{})
      }else if(scope==='session'){
        await clearNotes(agent,dir,{scope:'session'}).catch(()=>{})
      }else{
        await clearSharedProgress(agent,dir).catch(()=>{})
      }
      await clearAnchorCache(agent,dir).catch(()=>{})
      Object.assign(s,emptyState())
      s.loaded=true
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
        if(item.testReport!==undefined&&(!item.test||!safeReport(item.testReport)))throw Error('测试结果报告必须是测试子任务关联的工作区内相对路径。')
        if(item.autoAccept&&(!item.test||!item.command||!item.coverageRequired||!Number.isFinite(Number(item.minimumCoverage))))throw Error('自动验收只适用于显式测试命令和明确最低覆盖率的验收。')
        if(item.coverageReport!==undefined&&!safeReport(item.coverageReport))throw Error('覆盖率报告必须是工作区内的相对路径。')
        const minimumCoverage=coverageRequired?Number(item.minimumCoverage):undefined
        if(coverageRequired&&(!Number.isFinite(minimumCoverage)||minimumCoverage<0||minimumCoverage>100))throw Error('覆盖率要求必须是 0–100 的数字。')
        const coverageReport=typeof item.coverageReport==='string'?posix.normalize(item.coverageReport.replaceAll('\\','/')):undefined
        const testReport=typeof item.testReport==='string'?posix.normalize(item.testReport.replaceAll('\\','/')):undefined
        return {key:digest([index+1,item.title.trim()].join('|')),title:item.title.trim(),acceptance:item.acceptance.trim(),dependsOn,files,test:!!item.test,command:item.command,testReport,autoAccept:!!item.autoAccept,coverageReport,coverageRequired,minimumCoverage}
      })
      s.task.plan=plan;s.task.items=[];s.dirty=true;s.context=true
      return JSON.stringify(checklist(agent,s))
    },true),
    measure:(agent,metrics)=>withState(agent,s=>{
      if(!s.lastSaved&&!s.dirty)return
      for(const k of ['prefetchTurns','prefetchFiles','prefetchRereads','prefetchUnobserved','modelSteps','modelTokens',
        'providerInputTokens','providerOutputTokens','providerCacheReadTokens','providerCacheWriteTokens',
        'meteredContextTokens','meteredProviderTurns'])if(Number.isSafeInteger(metrics[k])&&metrics[k]>0)s.m[k]+=metrics[k]
      s.dirty=true
    },true),
    coverage:(agent,text)=>withState(agent,s=>{
      const t=s.task,plain=String(text??'').replace(/^\d+:\s?/gm,'')
      const targets=[...new Set([...(t.files??[]),...(t.outstanding??[]),...(t.checked??[]),...(t.plan??[]).flatMap(item=>item.files??[])])]
      const rows=parseCoverage(plain,targets)
      if(!rows.length)return rows
      t.coverage=[...(t.coverage??[]).filter(row=>!rows.some(next=>next.file===row.file)),...rows].slice(-128)
      if(t.check==='passed'&&t.lastTestCommand)markConfiguredCheck(t,s.m,{arguments:{command:t.lastTestCommand}},{content:[]},rows.map(row=>row.file))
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
      charsRemoved:s.m.charsRemoved+s.m.batchCharsRemoved,
      tokensRemoved:s.m.tokensRemoved+s.m.batchTokensRemoved,
      tokenMeasurement:s.m.tokenMeasured>0?'host-token-meter':'unavailable',
      providerUsage:{
        inputTokens:s.m.providerInputTokens,
        outputTokens:s.m.providerOutputTokens,
        cacheReadTokens:s.m.providerCacheReadTokens,
        cacheWriteTokens:s.m.providerCacheWriteTokens,
        totalTokens:s.m.modelTokens,
      },
      meteredContextTokens:s.m.meteredContextTokens,
      meteredProviderTurns:s.m.meteredProviderTurns,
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
      m.batchTokensRemoved+=report.tokensRemoved||0
      if(report.tokenMeasurement==='host-token-meter'&&(report.tokensRemoved||0)>0)m.tokenMeasured++
      m.skippedReads+=report.duplicatesSkipped
      m.batchFailures+=report.results.filter(x=>!x.ok).length
      if (report.results.some(x=>x.ok)) s.task.done=[...s.task.done.filter(x=>x!=='batch_read'),'batch_read'].slice(-6)
      s.dirty=true
    },true),
    record(exec,result,canHint,removed,elapsed,reused=false,binding,hit=false,tokensRemoved=0,tokenMeasurement='') {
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
      return withState(exec.agent,async state=>{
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
        async function recordResult() {
          s.dirty=true
          m.calls++
          if (Number.isFinite(elapsed)) {m.timedCalls++;m.toolMs+=Math.round(elapsed)}
          if (failed) m.failures++
          m.charsRemoved+=removed||0
          if(Number.isSafeInteger(tokensRemoved)&&tokensRemoved>0){
            m.tokensRemoved+=tokensRemoved
            if(tokenMeasurement==='host-token-meter')m.tokenMeasured++
          }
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
              t.checked=[];t.evidence=[];t.hashes=[];t.lastTestCommand=''
            }
            else if (check==='unknown') {m.unknownChecks++;t.lastTestCommand=''}
            else {
              m.checks++
              t.lastTestCommand=exec.arguments?.command?.trim?.()??''
              const coverageTargets=[...new Set([...(t.outstanding??[]),...(t.files??[]),...(t.plan??[]).flatMap(item=>item.files??[])])]
              if (binding && binding.edits!==m.edits) t.scope='partial'
              else {
                markChecked(t,m,exec,result)
                const coverage=parseCoverage(checkText(result),coverageTargets)
                if(coverage.length)t.coverage=[...(t.coverage??[]).filter(row=>!coverage.some(next=>next.file===row.file)),...coverage].slice(-128)
                markConfiguredCheck(t,m,exec,result,coverage.map(row=>row.file))
              }
              await captureFileHashes(exec.agent,t)
            }
          }
          if (!failed && edit) {
            t.check=''
            t.scope=''
            t.lastTestCommand=''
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
              if(t.hashes)t.hashes=t.hashes.filter(row=>row.file!==path)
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
