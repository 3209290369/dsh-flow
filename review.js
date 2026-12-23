import {randomUUID} from 'node:crypto'
import {stat} from 'node:fs/promises'
import {isAbsolute,posix,relative,resolve,sep} from 'node:path'
import {canonical} from './engine.js'
import {validTestCommand} from './commands.js'
import {detectProjectRunners} from './runners.js'
import {withRuntimeTraceEnvironment} from './runtime-trace.js'
import {testIntent, codeChangeIntent, restrictedIntent} from './multilingual.js'
import {autoAcceptanceProblem} from './plan-audit.js'
import {asArray} from './guards.js'
import {readPagedText} from './src/read/report.js'

const requestsTest=testIntent
const changesCode=codeChangeIntent
const restricted=restrictedIntent
const shellName=process.platform==='win32'?'pwsh':'bash'
const testPathShape=/^(?:[\w-]+\/)*[\w][\w.-]*\.(?:js|cjs|mjs|ts|py|go|rb|php)$/
const excludedTestDir=/(?:^|\/)(?:vendor|node_modules|dist|build)\//
const goTestFile=/_test\.go$/
const rubyTestFile=/(?:^test_|_test$|_spec$)/
const phpTestFile=/Test$/
const existingTestName=/(?:^test_|\.test$|\.spec$|_test$)/
const sourceDirPrefix=/^src(?=\/|$)/
const rootedReportPath=/^(?:[a-z]:|[/\\])/i
const excludedReportDir=/(?:^|\/)(?:node_modules|vendor|\.git)\//i
const gapLabel=/(?:登录|注册|找回密码|login|register|reset|home|iniciar sesión|registro|connexion|inscription|anmeldung|registrierung|ログイン|登録|로그인|회원가입|\.[a-z]{1,5}\b)/iu
// Filesystem timestamps can lag Date.now() by one clock tick on Windows.
const reportClockSlopMs=100
export function startTurn(text,binding,turn){
  return {turn,key:binding?.key,edits:binding?.edits??0,check:(requestsTest.test(text)||changesCode.test(text))&&!restricted.test(text),
    skip:restricted.test(text),reviewed:false}
}
const pathOK=p=>testPathShape.test(p)&&!excludedTestDir.test(p)
function targets(path){
  const src=canonical(path)
  if(!pathOK(src))return []
  const ext=posix.extname(src),base=posix.basename(src,ext),dir=posix.dirname(src)
  if(ext==='.go'){
    if(goTestFile.test(base))return [src]
    return [posix.join(dir,base+'_test.go')]
  }
  if(ext==='.rb'){
    if(rubyTestFile.test(base))return [src]
    return [...new Set([dir,'spec','test'].flatMap(d=>[posix.join(d,base+'_spec.rb'),posix.join(d,base+'_test.rb'),posix.join(d,'test_'+base+'.rb')]))]
  }
  if(ext==='.php'){
    if(phpTestFile.test(base))return [src]
    return [...new Set([dir,'tests',posix.join('tests',dir)].flatMap(d=>[posix.join(d,base+'Test.php'),posix.join(d,base+'.test.php')]))]
  }
  const names=ext==='.py'?['test_'+base+'.py',base+'_test.py']:[base+'.test'+ext,base+'.spec'+ext]
  if(names.some(n=>n===posix.basename(src))||existingTestName.test(base))return [src]
  return [...new Set([dir,dir.replace(sourceDirPrefix,'tests'),posix.join('tests',dir)].flatMap(d=>names.map(n=>posix.join(d,n))))]
}
async function call(tools,agent,signal,name,args){
  signal?.throwIfAborted()
  const id='flow-'+randomUUID()
  const run=()=>tools.execute({agent,signal,calls:[{name,id,arguments:JSON.stringify(args)}]})
  const response=(name==='bash'||name==='pwsh')?await withRuntimeTraceEnvironment(run,agent?.session?.header?.cwd):await run()
  signal?.throwIfAborted()
  const row=response?.results?.[0]
  if(row?.callId===id)return row.result
}
async function readCoverageReport(tools,agent,signal,path){
  return readPagedText((name,args)=>call(tools,agent,signal,name,args),path,{limit:200,maxPages:128})
}
async function freshReport(agent,path,since){
  const cwd=agent?.session?.header?.cwd
  if(typeof cwd!=='string'||!cwd.trim())return false
  const root=resolve(cwd),target=resolve(root,path),rel=relative(root,target)
  if(!rel||rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))return false
  try{return (await stat(target)).mtimeMs>=since-reportClockSlopMs}catch{return false}
}
async function withTestReport(tools,agent,signal,result,path,since){
  if(!path||!(await freshReport(agent,path,since)))return result
  const report=await readCoverageReport(tools,agent,signal,path)
  if(!report)return result
  return {...result,content:[...asArray(result.content),{type:'text',text:`[flow-test-report]\n${report}`}]}
}
async function discoverCoverageReports(tools,agent,signal){
  const result=await call(tools,agent,signal,'glob',{pattern:'{coverage/lcov.info,coverage/lcov-report/lcov.info,coverage/coverage-final.info,coverage/coverage-final.json,coverage/cobertura-coverage.xml,coverage.xml,cobertura.xml}'})
  if(!result||result.isError||result.value?.incomplete||!Array.isArray(result.value?.paths))return []
  return result.value.paths.map(canonical).filter(path=>
    path.length<=180&&!rootedReportPath.test(path)&&!path.split('/').includes('..')&&
    !excludedReportDir.test(path)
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
      const args={command:item.command,description:`Run the configured verification for subtask ${item.id}`,timeoutMs:120000}
      const startedAt=Date.now()
      const result=await call(tools,agent,signal,shellName,args)
      if(!valid())return
      if(!result)throw Error('测试结果缺失')
      const recorded=await withTestReport(tools,agent,signal,result,item.testReport,startedAt)
      if(!valid())return
      await journal.record({agent,name:shellName,arguments:args},recorded,false,0,undefined,false,bound)
      stats=await journal.stats(agent)
      if(!result.isError&&stats.task.check==='passed'&&item.coverageRequired&&valid()){
        const currentCoverage=stats.checklist.find(x=>x.id===item.id)?.coverage
        if(currentCoverage?.status!=='met'){
          const reports=item.coverageReport?[item.coverageReport]:await discoverCoverageReports(tools,agent,signal)
          for(const report of reports){
            if(!(await freshReport(agent,report,startedAt))||!valid())continue
            const text=await readCoverageReport(tools,agent,signal,report)
            if(text&&valid())await journal.coverage(agent,text)
          }
          stats=await journal.stats(agent)
        }
      }
      let accepted=false
      if(!result.isError&&stats.task.check==='passed'&&item.autoAccept&&
         !autoAcceptanceProblem({...item,minimumCoverage:item.coverage?.minimum})&&valid()){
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
      const test=hits[0]
      const command=test.endsWith('.py')?'python -m pytest '+test:
        test.endsWith('.ts')?'node --experimental-strip-types --test --test-isolation=none '+test:
        test.endsWith('.go')?'go test ./'+(posix.dirname(test)==='.'?'':posix.dirname(test)):
        test.endsWith('.rb')?'bundle exec rspec '+test:
        test.endsWith('.php')?'vendor/bin/phpunit '+test:
          'node --test --test-isolation=none '+test
      const args={command,description:'Run the matching test for the edited module',timeoutMs:20000}
      const result=await call(tools,agent,signal,shellName,args)
      if(!valid())return
      if(!result)throw Error('测试结果缺失')
      await journal.record({agent,name:shellName,arguments:args},result,false,0,undefined,false,bound)
      stats=await journal.stats(agent)
      results.push({test,result:stats.task.check,scope:stats.task.scope})
      if(result.isError||stats.task.check!=='passed')break
    }
    if(turn.check&&!results.length&&!fileTestResolved&&eligibleFiles.length&&stats.pending&&!stats.task.check&&valid()){
      detection=await detectProjectRunners(tools,agent,signal).catch(error=>({candidates:[],ambiguous:false,unavailable:true,warnings:[error?.message??'检测失败']}))
      if(!valid())return
      if(detection.command&&validTestCommand(detection.command)&&!detection.ambiguous){
        const args={command:detection.command,description:'Run the detected project test runner',timeoutMs:120000}
        const result=await call(tools,agent,signal,shellName,args)
        if(!valid())return
        if(result){await journal.record({agent,name:shellName,arguments:args},result,false,0,undefined,false,bound);stats=await journal.stats(agent);results.push({test:detection.command,result:stats.task.check,scope:stats.task.scope,detected:true})}
      }
    }
  }}catch{
    if(!valid())return
    interrupted=true
    stats=await journal.stats(agent)
  }
  if(!valid())return
  const gaps=stats.checklist.filter(x=>x.files.length===0&&!x.test&&!x.accepted&&(codeChangeIntent.test(x.label)||gapLabel.test(x.label))).map(x=>x.id)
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
