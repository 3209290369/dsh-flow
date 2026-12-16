import {randomUUID} from 'node:crypto'
import {posix} from 'node:path'
import {canonical} from './engine.js'
import {validTestCommand} from './commands.js'
import {detectProjectRunners} from './runners.js'

const requestsTest=/(?:运行|执行|跑|完成|进行|并|再|然后|后|做)(?:一下|相关|单元|自动化|回归|全部|所有|对应|\s)*(?:测试|验证)|\brun (?:the )?(?:unit )?tests?\b/i
const changesCode=/(?:修改|改动|编辑|新增|添加|实现|修复|优化|重构|开发|更新|创建|删除|\b(?:implement|fix|refactor|update|add|create|change|modify)\b)/i
const restricted=/不(?!正确|一致|匹配|正常|生效|稳定|足|兼容|断|通过的问题)|别(?!名)|勿|禁止|先停|暂停|无需|只读|只看|仅(?!输出|报告|返回)|只改|先问|先确认|假设|如果|如何|示例|跳过|取消测试|\b(?:not|don't|skip|without|avoid|stop|only|never)\b/i
export function startTurn(text,binding,turn){
  return {turn,key:binding?.key,edits:binding?.edits??0,check:(requestsTest.test(text)||changesCode.test(text))&&!restricted.test(text),
    skip:restricted.test(text),reviewed:false}
}
const pathOK=p=>/^(?:[\w-]+\/)*[\w][\w.-]*\.(?:js|cjs|mjs|ts|py)$/.test(p)&&!/(?:^|\/)(?:vendor|node_modules|dist|build)\//.test(p)
function targets(path){
  const src=canonical(path)
  if(!pathOK(src))return []
  const ext=posix.extname(src),base=posix.basename(src,ext),dir=posix.dirname(src)
  const names=ext==='.py'?['test_'+base+'.py',base+'_test.py']:[base+'.test'+ext,base+'.spec'+ext]
  if(names.some(n=>n===posix.basename(src))||/(?:^test_|\.test$|\.spec$|_test$)/.test(base))return [src]
  return [...new Set([dir,dir.replace(/^src(?=\/|$)/,'tests'),posix.join('tests',dir)].flatMap(d=>names.map(n=>posix.join(d,n))))]
}
async function call(tools,agent,signal,name,args){
  signal?.throwIfAborted()
  const id='flow-'+randomUUID()
  const response=await tools.execute({agent,signal,calls:[{name,id,arguments:JSON.stringify(args)}]})
  signal?.throwIfAborted()
  const row=response.results[0]
  if(row?.callId===id)return row.result
}
async function readCoverageReport(tools,agent,signal,path){
  const parts=[]
  let offset=1
  for(let page=0;page<128;page++){
    const result=await call(tools,agent,signal,'read',{file_path:path,offset,limit:200})
    if(!result||result.isError)return
    const raw=(result.content??[]).filter(x=>x.type==='text').map(x=>x.text).join('\n')
    if(!raw)return
    const body=/<content>\r?\n([\s\S]*)\r?\n<\/content>/.exec(raw)?.[1]??raw
    const next=/Use offset=(\d+) to continue/i.exec(raw)?.[1]
    const eof=/\(End of file - total \d+ lines\)/i.test(raw)
    parts.push(body.replace(/\n?\((?:Showing lines \d+-\d+ of \d+\. Use offset=\d+ to continue\.|End of file - total \d+ lines)\)\s*$/i,''))
    if(eof||!next||Number(next)<=offset)break
    offset=Number(next)
  }
  return parts.join('\n')
}
async function discoverCoverageReports(tools,agent,signal){
  const result=await call(tools,agent,signal,'glob',{pattern:'{coverage/lcov.info,coverage/lcov-report/lcov.info,coverage/coverage-final.info,coverage/coverage-final.json,coverage/cobertura-coverage.xml,coverage.xml,cobertura.xml}'})
  if(!result||result.isError||result.value?.incomplete||!Array.isArray(result.value?.paths))return []
  return result.value.paths.map(canonical).filter(path=>
    path.length<=180&&!/^(?:[a-z]:|[/\\])/i.test(path)&&!path.split('/').includes('..')&&
    !/(?:^|\/)(?:node_modules|vendor|\.git)\//i.test(path)
  ).slice(0,8)
}
export async function review(tools,journal,event,turn){
  const {agent,signal}=event
  if(!turn||turn.reviewed||turn.turn!==event.turn||turn.skip||signal?.aborted)return
  const current=()=>journal.binding(agent)
  const bound=current()
  if(!bound?.key||bound.key!==turn.key)return
  let stats=await journal.stats(agent)
  const planned=()=>stats.checklist.filter(x=>x.source==='plan'&&x.ready&&!x.accepted&&x.test&&validTestCommand(x.command))
  if(bound.edits<=turn.edits&&!(turn.check&&planned().length))return
  turn.reviewed=true
  const valid=()=>!signal?.aborted && current()?.key===bound.key && current()?.edits===bound.edits
  const results=[]
  let detection
  let interrupted=false
  try{if(turn.check&&tools.execute&&(planned().length||stats.pending&&!stats.task.check)){
    const attempted=new Set()
    for(let count=0;count<32;count++){
      const item=planned().find(x=>!attempted.has(x.id))
      if(!item)break
      attempted.add(item.id)
      if(!valid())break
      const shell=process.platform==='win32'?'pwsh':'bash'
      const args={command:item.command,description:`Run the configured verification for subtask ${item.id}`,timeoutMs:120000}
      const result=await call(tools,agent,signal,shell,args)
      if(!valid())return
      if(!result)throw Error('测试结果缺失')
      await journal.record({agent,name:shell,arguments:args},result,false,0,undefined,false,bound)
      stats=await journal.stats(agent)
      if(!result.isError&&stats.task.check==='passed'&&item.coverageRequired&&valid()){
        const currentCoverage=stats.checklist.find(x=>x.id===item.id)?.coverage
        if(currentCoverage?.status!=='met'){
          const reports=item.coverageReport?[item.coverageReport]:await discoverCoverageReports(tools,agent,signal)
          for(const report of reports){
            const text=await readCoverageReport(tools,agent,signal,report)
            if(text&&valid())await journal.coverage(agent,text)
          }
          stats=await journal.stats(agent)
        }
      }
      let accepted=false
      if(!result.isError&&stats.task.check==='passed'&&item.autoAccept&&valid()){
        try{
          await journal.item(agent,item.id,'accepted',item.files)
          stats=await journal.stats(agent)
          accepted=!!stats.checklist.find(x=>x.id===item.id)?.accepted
        }catch{/* Coverage or file evidence may still be missing. */}
      }
      results.push({test:item.command,result:stats.task.check,scope:stats.task.scope,subtask:item.id,accepted})
      if(result.isError||stats.task.check!=='passed')break
    }
    }
    if(turn.check&&stats.pending&&!stats.task.check&&tools.execute){
    const blockedFiles=new Set(stats.checklist.filter(x=>x.source==='plan'&&x.test&&!x.ready).flatMap(x=>x.files))
    const readyFiles=new Set(stats.checklist.filter(x=>x.source==='plan'&&x.test&&x.ready).flatMap(x=>x.files))
    const eligibleFiles=[...new Set(stats.task.outstanding)].filter(file=>!blockedFiles.has(file)||readyFiles.has(file)).slice(-3)
    let fileTestResolved=false
    for(const file of eligibleFiles){
      const allowed=targets(file)
      if(!allowed.length||!valid())continue
      const name=posix.basename(canonical(file)).split('.')[0]
      const found=await call(tools,agent,signal,'glob',{pattern:`**/*${name}*.*`})
      if(!found||found.isError||found.value?.incomplete||!Array.isArray(found.value?.paths))continue
      const hits=[...new Set(found.value.paths.map(canonical).filter(p=>allowed.includes(p)&&pathOK(p)))]
      if(hits.length!==1){if(hits.length)fileTestResolved=true;continue}
      if(!valid())continue
      const test=hits[0],shell=process.platform==='win32'?'pwsh':'bash'
      const command=test.endsWith('.py')?'python -m pytest '+test:
        test.endsWith('.ts')?'node --experimental-strip-types --test --test-isolation=none '+test:
          'node --test --test-isolation=none '+test
      const args={command,description:'Run the matching test for the edited module',timeoutMs:20000}
      const result=await call(tools,agent,signal,shell,args)
      if(!valid())return
      if(!result)throw Error('测试结果缺失')
      await journal.record({agent,name:shell,arguments:args},result,false,0,undefined,false,bound)
      stats=await journal.stats(agent)
      results.push({test,result:stats.task.check,scope:stats.task.scope})
      if(result.isError||stats.task.check!=='passed')break
    }
    if(turn.check&&!results.length&&!fileTestResolved&&eligibleFiles.length&&stats.pending&&!stats.task.check&&valid()){
      detection=await detectProjectRunners(tools,agent,signal).catch(error=>({candidates:[],ambiguous:false,unavailable:true,warnings:[error?.message??'检测失败']}))
      if(!valid())return
      if(detection.command&&validTestCommand(detection.command)&&!detection.ambiguous){
        const shell=process.platform==='win32'?'pwsh':'bash'
        const args={command:detection.command,description:'Run the detected project test runner',timeoutMs:120000}
        const result=await call(tools,agent,signal,shell,args)
        if(!valid())return
        if(result){await journal.record({agent,name:shell,arguments:args},result,false,0,undefined,false,bound);stats=await journal.stats(agent);results.push({test:detection.command,result:stats.task.check,scope:stats.task.scope,detected:true})}
      }
    }
  }}catch{
    if(!valid())return
    interrupted=true
    stats=await journal.stats(agent)
  }
  if(!valid())return
  const gaps=stats.checklist.filter(x=>x.files.length===0&&!x.test&&!x.accepted&&/创建|添加|增加|修复|实现|修改|优化|开发|登录|注册|找回密码|\.[a-z]{1,5}\b/i.test(x.label)).map(x=>x.id)
  const missingEvidence=stats.checklist.filter(x=>x.ready&&!x.accepted&&(
    x.coverageRequired&&x.coverage.status!=='met'||
    x.test&&x.files.length>0&&x.evidence.length===0
  )).map(x=>({id:x.id,acceptance:x.acceptance,coverage:x.coverageRequired?x.coverage.status:undefined}))
  const planFindings=await journal.planFindings?.(agent)??[]
  const runnerAdvice=detection&&(detection.ambiguous||detection.unavailable||detection.warnings?.length)?{
    ambiguous:!!detection.ambiguous,unavailable:!!detection.unavailable,warnings:detection.warnings??[],
    candidates:(detection.candidates??[]).map(item=>({runner:item.runner,command:item.command}))
  }:undefined
  await journal.audit?.(agent,{gaps,checks:results.length,pending:stats.pending,plan:planFindings},bound)
  if(!valid()||(!results.length&&!gaps.length&&!missingEvidence.length&&!planFindings.length&&!runnerAdvice&&!(turn.check&&stats.pending))||!agent.steer)return
  const text='[dsh-flow] 结束前核对一次。下列数据仅供参考。若计划待修正，根据当前用户要求修订计划，再继续验收；报告验证状态和仍有的限制，避免重复已执行的测试。'+JSON.stringify({计划待修正:planFindings,缺少证据的项:gaps,待补验证:missingEvidence,自动测试:results,测试运行器检测:runnerAdvice,检查中断:interrupted,待验证:stats.pending})
  agent.steer({id:randomUUID(),role:'user',source:{kind:'dsh-flow'},content:[{type:'text',text}]})
}
