import test from 'node:test'
import assert from 'node:assert/strict'
import { tracker, auditPlan, verification } from './tracker.js'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, mkdirSync, existsSync, symlinkSync, realpathSync, utimesSync } from 'node:fs'
import { apply, install } from './index.js'
import { batch, progress, compact, prefetch, requestedFiles, nativeRead } from './workflow.js'
import { safeReadPath } from './read-batch.js'
import { isBlockedPath, containsSecretContent, sanitizeContent } from './sensitive.js'
import { mkdtemp, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, relative, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { readPagedText } from './src/read/report.js'
import { parseCoverage } from './coverage.js'
import { scanDependencies } from './dependencies.js'
import { pathKey, encode, memory, canonical, observe, observeCoverage } from './engine.js'
import { analyzeDependencies, parseAnalyzerOutput } from './analyzers.js'
import { evaluatePlanCases } from './plan-eval.mjs'
import { executeToolStream, supportsToolStream } from './stream-adapter.js'
import { validTestCommand } from './commands.js'
import { markChecked, markConfiguredCheck } from './test-verification.js'
import { detectTestRunners } from './runners.js'
import { configureHostConcurrency, hostConcurrencyLimit } from './host-limiter.js'
import { modelConcurrencyStats, resetHostRuntimeForTests } from './host-runtime.js'
import { emptyState, activate, taskKey, historyLimit, safeFile, safeReport } from './checkpoint-store.js'
import { saveSharedProgress, clearSharedTask, clearSharedProgress, clearNotes, saveNote, loadNote } from './progress-store.js'
import { sanitizeBriefText } from './task-brief.js'
import { envLimit } from './workflow-config.js'
import { isRecord, asRecord, asArray, asString, asNonNegativeInt } from './guards.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { startTurn, review } from './review.js'
import { harness, fixture, contextText, source } from './flow-test-helpers.js'

test('运行时守卫模块区分记录、数组与安全非负整数',()=>{
 assert.equal(isRecord({}),true)
 assert.equal(isRecord([]),false)
 assert.equal(isRecord(null),false)
 assert.deepEqual(asRecord(null),{})
 assert.deepEqual(asArray('x'),[])
 assert.equal(asString(42),'')
 assert.equal(asNonNegativeInt(0),0)
 assert.equal(asNonNegativeInt(-1),undefined)
 assert.equal(asNonNegativeInt(1.5),undefined)
})

test('路径与正文入口容忍非字符串输入且不破坏覆盖文件索引',()=>{
 const agent={},state=memory(agent)
 assert.equal(canonical(undefined),'')
 assert.equal(canonical(null),'')
 assert.equal(canonical('src/./a.js'),'src/a.js')
 assert.equal(observe(agent,undefined,'x'),false)
 assert.equal(observe(agent,null,123),false)
 assert.equal(encode(agent,undefined,'full text'),undefined)
 assert.equal(encode(agent,'a.js',123),undefined)
 assert.equal(encode(agent,'a.js',''),undefined)
 observeCoverage(agent,[undefined,'src/a.js'])
 assert.deepEqual([...state.coverageFiles],['src/a.js'])
})

test('覆盖率只从逐文件机器或报告表中提取，不把全项目摘要映射到目标文件',()=>{
 const lcov=[
  'TN:','SF:D:/repo/src/parser.js','FNF:2','FNH:1','LF:4','LH:3','BRF:2','BRH:1','end_of_record',
  'TN:','SF:src/other.js','FNF:1','FNH:1','LF:2','LH:2','end_of_record'
 ].join('\n')
 assert.deepEqual(parseCoverage(lcov,['src/parser.js']),[
  {file:'src/parser.js',linePercent:75,branchPercent:50,functionPercent:50,format:'lcov'}
 ])
 const table=['File | % Stmts | % Branch | % Funcs | % Lines | Uncovered Line #s',
  'src/parser.js | 82.5 | 50 | 100 | 80 | 7'].join('\n')
 assert.deepEqual(parseCoverage(table,['src/parser.js']),[
  {file:'src/parser.js',linePercent:80,branchPercent:50,functionPercent:100,format:'istanbul-text'}
 ])
 assert.deepEqual(parseCoverage('All files | 90 | 80 | 90 | 90 |', ['src/parser.js']),[])
 const xml='<class name="parse" filename="src/parser.js" line-rate="0.875" branch-rate="0.5">'
 assert.deepEqual(parseCoverage(xml,['src/parser.js']),[
  {file:'src/parser.js',linePercent:87.5,branchPercent:50,functionPercent:null,format:'cobertura'}
 ])
 const json=JSON.stringify({'D:/repo/src/parser.js':{statementMap:{0:{start:{line:1}},1:{start:{line:2}}},s:{0:1,1:0},f:{0:1},b:{0:[1,0]}}})
 assert.deepEqual(parseCoverage(json,['src/parser.js']),[
  {file:'src/parser.js',linePercent:50,branchPercent:50,functionPercent:100,format:'istanbul-json'}
 ])
})
test('验证命令接受 Node 内置覆盖率参数并继续拒绝 shell 控制符',()=>{
 assert.equal(validTestCommand('node --test --experimental-test-coverage'),true)
 assert.equal(validTestCommand('node --experimental-test-coverage --test'),true)
 assert.equal(validTestCommand('bun test'),true)
 assert.equal(validTestCommand('deno test'),true)
 assert.equal(validTestCommand('npx vitest run'),true)
 assert.equal(validTestCommand('npm run test:unit'),true)
 assert.equal(validTestCommand('pnpm run test:e2e:ci'),true)
 assert.equal(validTestCommand('.\\gradlew.bat test'),true)
 assert.equal(validTestCommand('node --test && echo unsafe'),false)
})
test('项目测试检测层识别常见生态并区分唯一命令与歧义',()=>{
 assert.equal(detectTestRunners({files:['package.json'],packageJson:JSON.stringify({scripts:{test:'vitest run'}})}).command,'npm test')
 assert.equal(detectTestRunners({files:['pnpm-lock.yaml','package.json'],packageJson:JSON.stringify({scripts:{test:'vitest run'}})}).command,'pnpm test')
 assert.equal(detectTestRunners({files:['go.mod','adder_test.go']}).command,'go test ./...')
 assert.equal(detectTestRunners({files:['Cargo.toml']}).command,'cargo test')
 assert.equal(detectTestRunners({files:['pom.xml']}).command,'mvn test')
 assert.equal(detectTestRunners({files:['gradlew.bat']}).command,'.\\gradlew.bat test')
 assert.equal(detectTestRunners({files:['app.csproj']}).command,'dotnet test')
 assert.equal(detectTestRunners({files:['package.json'],packageJson:JSON.stringify({scripts:{test:'vitest run','test:e2e':'vitest --mode e2e'}})}).command,'npm test')
 const mixed=detectTestRunners({files:['Cargo.toml','go.mod','main_test.go']})
 assert.equal(mixed.command,undefined);assert.equal(mixed.ambiguous,true)
 assert.equal(detectTestRunners({files:['README.md']}).unavailable,true)
  const vitestOnly=detectTestRunners({files:['vitest.config.ts']})
  assert.equal(vitestOnly.candidates[0].runner,'vitest')
  assert.equal(vitestOnly.unavailable,false)
})
test('review 通过项目检测层唯一命令自动验证并拒绝歧义项目',async t=>{
 for(const mixed of [false,true]){
  const {agent,j,step,tool,stats}=fixture(t),text='修改 a.js 并运行测试';await step(1,text)
  const turn=startTurn(text,j.binding(agent),1);await tool('edit',{file_path:'a.js'})
  const calls=[]
  const tools={async execute({calls:[c]}){
   const args=JSON.parse(c.arguments);calls.push({name:c.name,args})
   let result
   if(c.name==='glob'){
    if(args.pattern==='**/*a*.*')result={value:{paths:[]}}
    else if(args.pattern.includes('package.json'))result={value:{paths:mixed?['package.json','Cargo.toml']:['package.json']}}
    else result={value:{paths:['tests/a.test.js']}}
   }else if(c.name==='read')result={content:[{type:'text',text:'1: {"scripts":{"test":"vitest run"}}\n(End of file - total 1 lines)'}],value:{}}
   else result={value:{exitCode:0},content:[{type:'text',text:'1 passed'}]}
   return {results:[{callId:c.id,result}]}
  }}
  await review(tools,j,{agent,turn:1},turn)
  const shells=calls.filter(call=>call.name==='pwsh'||call.name==='bash')
  assert.equal(shells.length,mixed?0:1)
  if(!mixed)assert.equal(shells[0].args.command,'npm test')
 }
})
test('依赖扫描覆盖常见相对导入语言并忽略注释伪导入',()=>{
 assert.deepEqual(scanDependencies('src/lib.rb',"# require_relative '../fake'\nrequire_relative '../util'"),['util.rb'])
 assert.deepEqual(scanDependencies('src/view.php',"// require 'fake.php'\nrequire_once __DIR__ . '/../data.php';\ninclude 'layout.php';"),['data.php','src/layout.php'])
 assert.deepEqual(scanDependencies('src/lib.rs',"// mod fake;\nmod parser;\nuse crate::core::Parser;"),['src/parser','src/parser/mod','src/core'])
 assert.deepEqual(scanDependencies('app/main.go','import (\n _ "example.invalid/fake"\n "./helper"\n)'),['example.invalid/fake','app/helper'])
 assert.deepEqual(scanDependencies('pkg/tool.py','# import fake\nimport helpers.util\n'),['pkg/helpers/util.py'])
 const large='\n'.repeat(9000)+"import './late.js'"
 assert.ok(scanDependencies('src/app.js',large).includes('src/late.js'))
 assert.deepEqual(scanDependencies('tests/integration.rs','use crate::core::Parser;'),['src/core'])
 assert.deepEqual(new Set(scanDependencies('src/lib.rs','pub mod parser;\npub(crate) mod util;')),new Set(['src/parser','src/parser/mod','src/util','src/util/mod']))
})
test('项目分析器适配器解析 Python、TypeScript、Go 和 Rust 的工具输出',async()=>{
 const execute=(expected,output)=>async({calls:[call]})=>{assert.ok(JSON.parse(call.arguments).command.includes(expected));return {results:[{callId:call.id,result:{value:{exitCode:0},content:[{type:'text',text:output}]}}]}}
 assert.deepEqual(await analyzeDependencies({execute:execute('python','["lib/util.py"]')},{agent:{}},'pkg/app.py',{epoch:1}),['lib/util.py'])
 assert.deepEqual(await analyzeDependencies({execute:execute('node --input-type=module','["src/value.ts"]')},{agent:{}},'src/app.ts',{epoch:1}),['src/value.ts'])
 const go={execute:execute('go list -deps','D:/repo/internal/helper|a.go;b.go;')}
 assert.deepEqual(await analyzeDependencies(go,{agent:{session:{header:{cwd:'D:/repo'}}}},'cmd/main.go',{epoch:1}),[
  'internal/helper/a.go','internal/helper/b.go'
 ])
 const metadata=JSON.stringify({packages:[
  {manifest_path:'D:/repo/Cargo.toml',targets:[{src_path:'D:/repo/src/lib.rs'},{src_path:'D:/repo/src/bin/main.rs'}]},
  {manifest_path:'D:/repo/other/Cargo.toml',targets:[{src_path:'D:/repo/other/src/main.rs'}]}
 ]})
 const rust={execute:execute('cargo metadata',metadata)}
 assert.deepEqual(await analyzeDependencies(rust,{agent:{session:{header:{cwd:'D:/repo'}}}},'src/lib.rs',{epoch:1}),['src/bin/main.rs'])
 const nestedMetadata=JSON.stringify({packages:[
  {manifest_path:'D:/repo/Cargo.toml',targets:[{src_path:'D:/repo/src/lib.rs'}]},
  {manifest_path:'D:/repo/packages/web/Cargo.toml',targets:[{src_path:'D:/repo/packages/web/src/lib.rs'},{src_path:'D:/repo/packages/web/src/main.rs'}]}
 ]})
 const nestedRust={execute:execute('cargo metadata',nestedMetadata)}
 assert.deepEqual(await analyzeDependencies(nestedRust,{agent:{session:{header:{cwd:'D:/repo'}}}},'packages\\web\\src\\lib.rs',{epoch:1}),['packages/web/src/main.rs'])
 assert.deepEqual(parseAnalyzerOutput('warning: noise\n["src/a.js"]\nmore noise'),['src/a.js'])
 const state={epoch:1},counter={calls:0}
 const cached={execute:async({calls:[c]})=>{
  counter.calls++
  return {results:[{callId:c.id,result:{value:{exitCode:0},content:[{type:'text',text:'["pkg/util.py"]'}]}}]}
 }}
 await analyzeDependencies(cached,{agent:{}},'pkg/a.py',state,'first')
 await analyzeDependencies(cached,{agent:{}},'pkg/a.py',state,'first')
 assert.equal(counter.calls,1)
 await analyzeDependencies(cached,{agent:{}},'pkg/a.py',state,'changed')
 assert.equal(counter.calls,2)
 const denied={epoch:1},failed={execute:async({calls:[c]})=>({results:[{callId:c.id,result:{isError:true,error:{info:{code:'EACCES'}}}}]})}
 assert.deepEqual(await analyzeDependencies(failed,{agent:{}},'pkg/a.py',denied,'x'),[])
 assert.equal(denied.analyzerStatus.get('pkg/a.py').status,'unavailable')
 assert.match(denied.analyzerStatus.get('pkg/a.py').message,/EACCES/)
})
test('Python 分析器每个备用解释器使用独立超时信号',async()=>{
 const original=AbortSignal.timeout
 let short=0
 const signals=[]
 AbortSignal.timeout=ms=>{
  const controller=new AbortController()
  if(ms<=4000&&short++===0)controller.abort()
  return controller.signal
 }
 try{
  const tools={execute:async({calls:[c],signal})=>{
   signals.push(signal.aborted)
   if(signal.aborted)return {results:[{callId:c.id,result:{isError:true,error:{info:{code:'ABORT_ERR'}}}}]}
   return {results:[{callId:c.id,result:{value:{exitCode:0},content:[{type:'text',text:'[]'}]}}]}
  }}
  assert.deepEqual(await analyzeDependencies(tools,{agent:{}},'pkg/a.py',{epoch:1},'import os'),[])
  assert.deepEqual(signals,[true,false])
 }finally{AbortSignal.timeout=original}
})

test('计划校验找出原请求的遗漏文件和验证要求，修订后不再报告',()=>{
 const goal='修复 src/a.js 和 src/b.js，运行测试并达到 80% 覆盖率'
 const findings=auditPlan(goal,[{title:'修复 a',acceptance:'功能正确',files:['src/a.js']}])
 assert.deepEqual(new Set(findings.map(x=>x.code)),new Set(['missing-file','missing-verification','missing-coverage']))
 assert.equal(findings.find(x=>x.code==='missing-file').file,'src/b.js')
 const revised=[
  {title:'修复 a',acceptance:'功能正确',files:['src/a.js']},
  {title:'修复 b',acceptance:'功能正确',files:['src/b.js']},
  {title:'运行覆盖测试',acceptance:'目标文件测试通过且覆盖率达标',dependsOn:[1,2],files:['src/a.js','src/b.js'],test:true,coverageRequired:true}
 ]
 assert.deepEqual(auditPlan(goal,revised),[])
 const wrong=revised.map((item,index)=>index===2?{...item,dependsOn:[]}:item)
 assert.ok(auditPlan(goal,wrong).some(item=>item.code==='verification-missing-dependency'))
 assert.ok(auditPlan(goal,[revised[0],{...revised[0]}]).some(item=>item.code==='duplicate-item'))
})
test('计划评测夹具统计目标遗漏与错误自动验收',()=>{
 const report=evaluatePlanCases([
  {name:'遗漏',goal:'修改 a.js 和 b.js',plan:[{title:'a',acceptance:'完成',files:['a.js']}],expected:['missing-file']},
  {name:'错误',goal:'运行测试',plan:[{title:'测试',acceptance:'通过',files:['a.js'],test:true,command:'npm test',autoAccept:true}],expected:[]}
 ])
 assert.equal(report.total,2);assert.equal(report.passed,1);assert.equal(report.rows[1].pass,false)
 assert.deepEqual(report.rows[1].unexpected,['unsafe-auto-accept'])
})
test('宿主未提供异步工具流时退回批量结果，提供接口时可消费增量与最终结果',async()=>{
 const request={calls:[]}
 const fallback=[]
 for await(const item of executeToolStream({async execute(){return {results:[{callId:'a',result:{ok:true}}]}}},request))fallback.push(item)
 assert.equal(fallback[0].source,'batch');assert.equal(fallback[0].final,true)
 const empty=[]
 for await(const item of executeToolStream({async execute(){return {results:null}}},request))empty.push(item)
 assert.equal(empty.length,0)
 const stream={
  executeStream(){return (async function*(){
   yield {callId:'a',delta:'hel'}
   yield {callId:'a',delta:'lo',final:true}
   yield {callId:'a',result:{ok:true},final:true}
  })()}
 }
 assert.equal(supportsToolStream(stream),true)
 const items=[]
 for await(const item of executeToolStream(stream,request))items.push(item)
 assert.deepEqual(items.map(item=>({text:item.text,source:item.source,result:item.result?.ok})),[
  {text:'hel',source:'delta',result:undefined},{text:'hello',source:'delta',result:undefined},{text:undefined,source:'result',result:true}
 ])
})

test('无文件名时只预读明确的两份候选，多个候选时不猜',async()=>{
  for(const count of [2,3]){
    const names=['a.txt','b.txt','c.txt'].slice(0,count)
    const seen=[]
    const tools={async execute({calls}){
      seen.push(...calls.map(c=>c.name))
      return {results:calls.map(c=>({callId:c.id,result:c.name==='glob'
        ? {value:{paths:names}} : {content:[{type:'text',text:'ok'}]}}))}
    }}
    const msg={role:'user',source:{kind:'user'},content:[{type:'text',text:'有什么区别'}]}
    await prefetch(tools,{messages:[msg],agent:{},turn:1},{kind:'enter',messages:[msg]})
    assert.deepEqual(seen,count===2?['glob','read','read']:['glob'])
  }
})

test('原生读取事件不依赖聊天输入，保留文件正文和错误结果',async()=>{
  const run=harness()
  const body='1: sample\n(End of file - total 1 lines)'
  const raw=`<path>dir/a.txt</path>\n<type>file</type>\n<content>\n${body}\n</content>`
  assert.equal((await run('read','a',false,raw)).content[0].text,`"a.txt"\n${body}`)
  assert.equal((await run('read','a',true,raw)).content,undefined)
})
test('flow_read_next 工具结果不会使仍在进行的渐进游标失效',async t=>{
 const {agent,h,stats}=fixture(t),before=memory(agent).epoch
 const exec={agent,name:'flow_read_next',arguments:{cursor:'flow-1'}}
 for(let n=0;n<2;n++)await h['tools/post-execute'](exec,{content:[{type:'text',text:`{"remaining":${2-n}}`}],value:{}},async()=>({kind:'accept'}))
 assert.equal(memory(agent).epoch,before)
 assert.equal((await stats()).repeats,0);assert.equal((await stats()).retries,0)
})
test('速读保留原始消息并遵守拒绝决定', async () => {
  const calls = []
  const tools = {async execute(input) {
    calls.push(input)
    return {results:input.calls.map(c=>({callId:c.id,result:{content:[{type:'text',text:'value=91'}]}}))}
  }}
  async function run(text, kind='enter', source='user') {
    const msg={role:'user',source:{kind:source},content:[{type:'text',text}]}
    const decision={kind,messages:[msg]}
    const result=await prefetch(tools,{messages:[msg],agent:{}},decision)
    assert.equal(msg.content.length,1)
    assert.equal(result.messages[0].content.length,1)
    assert.equal(result.messages[0],msg)
    return result
  }
  for(const text of ['不要读 a.txt','速读 a.txt','速读 ../a.txt\n统计','速读 *.txt\n统计']) assert.equal((await run(text)).messages.length,1)
  assert.equal((await run('速读 a.txt\n统计','reject')).messages.length,1)
  assert.equal((await run('速读 a.txt\n统计','enter','runtime-context')).messages.length,1)
  assert.equal(calls.length,0)
  const result=await run('速读 a.txt、目录/b.csv\n统计')
  assert.equal(calls[0].calls.length,2)
  assert.equal(result.messages.length,2)
  const context=result.messages[1]
  assert.equal(context.source.kind,'dsh-flow')
  assert.equal(context.source.form,'notice')
  assert.match(context.source.summary,/2 个文件/)
  assert.equal(typeof context.id,'string');assert.ok(context.id.length>0)
  assert.match(context.content[0].text,/value=91/)
})

test('日常中文、路径、引号和文件列表无需速读前缀',()=>{
  assert.deepEqual(requestedFiles('帮我对比 a.txt 和 b.txt 有什么区别'),['a.txt','b.txt'])
  assert.deepEqual(requestedFiles('请分析`src\\main.ts`和“目录/数据.csv”的内容'),['src/main.ts','目录/数据.csv'])
  assert.deepEqual(requestedFiles('读a.txt、b.txt、a.txt，计算总和'),['a.txt','b.txt'])
  assert.deepEqual(requestedFiles('看看 package.json 里的依赖'),['package.json'])
  assert.deepEqual(requestedFiles('请读取 calc.test.js，并运行 calc.test.js'),['calc.test.js'])
  assert.deepEqual(requestedFiles('请读取 math.js 和 calc.js，并运行 calc.test.js 看看为什么失败。'),['math.js','calc.js','calc.test.js'])
  assert.deepEqual(requestedFiles('Compare a.txt and b.txt'),['a.txt','b.txt'])
  assert.deepEqual(requestedFiles('analiza src/a.ts'),['src/a.ts'])
  assert.deepEqual(requestedFiles('прочитай docs/readme.md'),['docs/readme.md'])
  assert.deepEqual(requestedFiles('確認して src/a.ts'),['src/a.ts'])
})
test('Windows 路径 key 忽略大小写但保留显示路径拼写',()=>{
  assert.equal(pathKey('Src/Utils/Main.TS','win32'),'src/utils/main.ts')
  assert.notEqual(pathKey('Src/Utils/Main.TS','linux'),pathKey('src/utils/main.ts','linux'))
})
test('普通讨论、否定、链接、目录外路径和敏感文件名跳过预读',()=>{
  for(const text of ['a.txt 是什么？','帮我分析 a.txt，但不要读取文件','怎么读取 a.txt',
    '请分析 https://example.org/a.txt','读取 ../data.txt','查看 /etc/a.txt','分析 credentials.json',
    'read secrets.yml','给我写一篇关于 a.txt 的文章','对比 a.txt 和 b.txt 的文件名，不读内容']) {
    assert.deepEqual(requestedFiles(text),[],text)
  }
})

test('相同完整正文只发送一次，差异、错误、截断和部分读取保留',()=>{
  const text='1: '+'a'.repeat(160)+'\n(End of file - total 1 lines)'
  const row={path:'a',ok:true,text,clipped:false}
  const others=[{...row,path:'c',text:text.replace('a','b')},{...row,path:'d',ok:false},
    {...row,path:'e',clipped:true},{...row,path:'f',text:'x'.repeat(180)}]
  const result=compact([row,{...row,path:'b'},...others])
  assert.deepEqual(result,[row,{path:'b',ok:true,sameTextAs:'a'},...others])
})
test('短正文也按 JSON 大小决定是否去重',()=>{
  const text='1: x\n(End of file - total 1 lines)'
  const a={path:'a'.repeat(200),ok:true,text,clipped:false},b={...a,path:'b'}
  assert.deepEqual(compact([a,b]),[a,b])
})

test('环境变量上限对空白值回退默认值并钳制越界数字',()=>{
 const name='DSH_FLOW_TEST_ENV_LIMIT'
 const before=process.env[name]
 try{
  delete process.env[name]
  assert.equal(envLimit(name,16,1,64),16)
  process.env[name]=''
  assert.equal(envLimit(name,16,1,64),16)
  process.env[name]='   '
  assert.equal(envLimit(name,16,1,64),16)
  process.env[name]='0'
  assert.equal(envLimit(name,16,1,64),1)
  process.env[name]='999'
  assert.equal(envLimit(name,16,1,64),64)
  process.env[name]='abc'
  assert.equal(envLimit(name,16,1,64),16)
 }finally{
  if(before===undefined)delete process.env[name]
  else process.env[name]=before
 }
})

test('并发、历史与备注上限遇到空白环境变量时回退默认值',async()=>{
 const keys=['DSH_FLOW_MAX_HISTORY','DSH_FLOW_MAX_CONCURRENCY','DSH_FLOW_MAX_MODEL_CONCURRENCY','DSH_FLOW_MAX_NOTES']
 const saved=Object.fromEntries(keys.map(key=>[key,process.env[key]]))
 const previousLimit=hostConcurrencyLimit()
 const dir=mkdtempSync(join(tmpdir(),'dsh-flow-env-'))
 try{
  process.env.DSH_FLOW_MAX_HISTORY=''
  assert.equal(historyLimit(),32)
  process.env.DSH_FLOW_MAX_CONCURRENCY=''
  assert.equal(configureHostConcurrency(NaN),8)
  process.env.DSH_FLOW_MAX_MODEL_CONCURRENCY=''
  resetHostRuntimeForTests()
  assert.equal(modelConcurrencyStats().limit,2)
  process.env.DSH_FLOW_MAX_NOTES=''
  const agent={session:{header:{cwd:dir,id:'notes-env'}}}
  for(let i=0;i<5;i++)await saveNote(agent,dir,{note:`note-${i}`,taskId:`task-${i}`,taskBrief:`brief-${i}`})
  assert.equal((await loadNote(agent,dir,'task-0',{taskBrief:'brief-0'}))?.note,'note-0')
 }finally{
  configureHostConcurrency(previousLimit)
  resetHostRuntimeForTests()
  for(const key of keys){
   if(saved[key]===undefined)delete process.env[key]
   else process.env[key]=saved[key]
  }
  rmSync(dir,{recursive:true,force:true})
 }
})

test('任务摘要脱敏覆盖带空格的引号凭据和普通凭据',()=>{
 const text=sanitizeBriefText('修复配置 password="my secret pass" 与 token: abc123 以及普通说明文字')
 assert.doesNotMatch(text,/my secret pass|abc123/)
 assert.match(text,/\[凭据已脱敏\]/)
 assert.match(text,/普通说明文字/)
})

test('任务摘要脱敏覆盖环境变量式凭据、pass 系列与 Authorization 头',()=>{
 for(const [input,secret] of [
  ['修复 DB_PASSWORD=supersecret 的问题','supersecret'],
  ['修复 DB_PASS=supersecret 的问题','supersecret'],
  ['DBPASSWORD=abcdef123','abcdef123'],
  ['dbPass: supersecret','supersecret'],
  ['DB_TOKEN=abcdef123','abcdef123'],
  ['DB_SECRET=abcdef123','abcdef123'],
  ['MY_API_KEY=abcdef123','abcdef123'],
  ['口令 passphrase: correct-horse-battery','correct-horse-battery'],
  ['passcode=12345678','12345678'],
  ['Authorization: Bearer abcdef123456','abcdef123456'],
 ]){
  const text=sanitizeBriefText(input)
  assert.doesNotMatch(text,new RegExp(secret),input)
  assert.match(text,/\[凭据已脱敏\]/,input)
 }
 const plain=sanitizeBriefText('compass: north 以及普通说明文字')
 assert.match(plain,/compass: north/)
 assert.doesNotMatch(plain,/\[凭据已脱敏\]/)
})

test('脱敏正文不做 sameTextAs 引用，敏感内容不建立正文 anchor',()=>{
  const text='1: '+'a'.repeat(160)+'\n(End of file - total 1 lines)'
  const first={path:'a',ok:true,redacted:true,text,clipped:false}
  const second={...first,path:'b'}
  assert.deepEqual(compact([first,second]),[first,second])

  const agent={}
  const secret='apiKey = supersecret\n(End of file - total 2 lines)'
  assert.equal(encode(agent,'config.js',secret),undefined)
  assert.equal(encode(agent,'.env',text),undefined)
  assert.equal(memory(agent).anchors.size,0)
})

test('模型收到的两个工具都声明对象参数及必填字段', () => {
  const tools = []
  apply({tools:{register:t=>tools.push(t)},systemPrompt:{section(){}},on(){}})
  assert.equal(tools.length,3)
  for (const {parameters:p,name} of tools) {
    assert.equal(p.type,'object')
    const key = name === 'flow_read' ? 'paths' : name === 'flow_read_next' ? 'cursor' : 'action'
    assert.deepEqual(p.required,[key])
    assert.ok(p.properties[key])
  }
})

test('安装辅助脚本使用显式指定的 DSH profile 并复制验证文档与评估器',async()=>{
  const profile=mkdtempSync(join(tmpdir(),'flow-profile-'))
  try{
    mkdirSync(join(profile,'vendor','dsh-flow','host-patch'),{recursive:true})
    writeFileSync(join(profile,'vendor','dsh-flow','host-patch','stale.txt'),'legacy artifact')
    writeFileSync(join(profile,'vendor','dsh-flow','client.js'),'legacy artifact')
    writeFileSync(join(profile,'vendor','dsh-flow','host-patch-control.js'),'legacy artifact')
    mkdirSync(join(profile,'node_modules'),{recursive:true})
    symlinkSync(join(profile,'missing-target'),join(profile,'node_modules','dsh-flow'),'junction')
    writeFileSync(join(profile,'package.json'),JSON.stringify({name:'test-profile',dependencies:{},dsh:{profile:{bundles:[]}}}))
    const env={...process.env,DSH_PROFILE_DIR:profile}
    await promisify(execFile)(process.execPath,['setup.js'],{cwd:new URL('.',import.meta.url),env})
    const config=JSON.parse(readFileSync(join(profile,'package.json'),'utf8'))
    assert.ok(config.dsh.profile.bundles.includes('dsh-flow'))
    assert.equal(config.dependencies['dsh-flow'],'file:./vendor/dsh-flow')
    assert.equal(realpathSync(join(profile,'node_modules','dsh-flow')),realpathSync(join(profile,'vendor','dsh-flow')))
    assert.ok(readFileSync(join(profile,'vendor','dsh-flow','engine.js'),'utf8').includes("export { canonical, pathKey } from './src/engine/paths.js'"))
    assert.ok(existsSync(join(profile,'vendor','dsh-flow','src','engine','paths.js')))
    assert.ok(readFileSync(join(profile,'vendor','dsh-flow','verification-3.4.6.md'),'utf8').length>0)
    assert.equal(JSON.parse(readFileSync(join(profile,'vendor','dsh-flow','package.json'),'utf8')).version,'3.4.6')
    assert.ok(readFileSync(join(profile,'vendor','dsh-flow','plan-eval.mjs'),'utf8').includes('evaluatePlanCases'))
    assert.equal(existsSync(join(profile,'vendor','dsh-flow','runtime-trace','python','__pycache__')),false)
    assert.equal(existsSync(join(profile,'vendor','dsh-flow','host-patch')),false)
    assert.equal(existsSync(join(profile,'vendor','dsh-flow','client.js')),false)
    assert.equal(existsSync(join(profile,'vendor','dsh-flow','host-patch-control.js')),false)
    assert.deepEqual(readdirSync(profile).filter(name=>name.startsWith('package.json.')&&/\.(?:bak|dsh-flow-\d+)$/.test(name)),[])
    const copied=await import(pathToFileURL(join(profile,'vendor','dsh-flow','index.js')).href+`?test=${Date.now()}`)
    assert.equal(copied.name,'dsh-flow')
    assert.equal(typeof copied.install,'function')
  }finally{rmSync(profile,{recursive:true,force:true})}
})

test('重试限于暂时性错误，超时与拒绝不重试，保留文件顺序与会话限制', async () => {
  const seen = []
  const exec = {agent:{},toolStep:{},signal:new AbortController().signal}
  const tools = {async execute(input) {
    assert.equal(input.agent,exec.agent)
    assert.equal(input.toolStep,exec.toolStep)
    assert.equal(input.signal,exec.signal)
    return {results:input.calls.map(call=>{
      const file = JSON.parse(call.arguments).file_path
      const code = file==='a' && !seen.includes(file) ? 'EBUSY' : file==='b' ? 'EACCES' : file==='d' ? 'ETIMEDOUT' : null
      seen.push(file)
      return {callId:call.id,result:{isError:!!code,error:{info:{code}},content:[{type:'text',text:code||file}]}}
    })}
  }}
  const report = JSON.parse(await batch(tools,{paths:['a','b','a','c','d']},exec))
  assert.deepEqual(seen,['a','b','c','d','a'])
  assert.deepEqual(report.results.map(x=>x.text),['a','EACCES','c','ETIMEDOUT'])
  assert.equal(report.retries,1)
})
test('取消后不派发读取',async()=>{
  await assert.rejects(batch({}, {paths:['a']},{signal:AbortSignal.abort()}),{name:'AbortError'})
})
test('进度在磁盘保存，按会话隔离且可清除',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'flow-test-'))
  const run=(id,action,note)=>progress({action,note},{agent:{session:{header:{id}}}},dir)
  await run('one','save','完成第一步')
  assert.match(await run('two','load'),/没有/)
  assert.equal(JSON.parse(await run('one','load')).note,'完成第一步')
  await run('one','clear')
  assert.match(await run('one','load'),/没有/)
  await rmdir(dir)
})
test('任务进度备注在同一工作区跨会话共享，不同工作区隔离并可清除',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'flow-shared-notes-'))
  try{
    const make=(id,cwd)=>({session:{header:{id,cwd}}})
    await progress({action:'save',note:'math.js 已定位，下一步验证',taskId:'turn-1'}, {agent:make('one','D:/repo/shared')}, dir, {taskBrief:'修复 add 函数'})
    const loaded=await progress({action:'load',taskId:'turn-1'}, {agent:make('two','D:/repo/shared')}, dir, {taskBrief:'修复 add 函数'})
    assert.equal(JSON.parse(loaded).note,'math.js 已定位，下一步验证')
    // 新会话没有匹配任务时不应自动带入其他任务的备注。
    assert.match(await progress({action:'load',taskId:'turn-9'}, {agent:make('three','D:\\repo\\shared')}, dir, {taskBrief:'其他任务'}),/当前任务没有保存备注/)
    assert.match(await progress({action:'load',taskId:'turn-1'}, {agent:make('four','D:/repo/other')}, dir, {taskBrief:'修复 add 函数'}),/没有/)
    await progress({action:'clear',scope:'workspace'},{agent:make('two','D:/repo/shared')},dir)
    assert.match(await progress({action:'load',taskId:'turn-1'}, {agent:make('five','D:/repo/shared')}, dir, {taskBrief:'修复 add 函数'}),/没有/)
    assert.equal(readdirSync(join(dir,'projects')).filter(name=>name.endsWith('.notes.json')).length,0)
  }finally{rmSync(dir,{recursive:true,force:true})}
})
test('新会话在同一工作区自动恢复上一会话的任务进度、文件和备注，其他工作区不继承',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'flow-shared-progress-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  function boot(cwd){
    const histories=new Map()
    const h={}
    const createAgent=id=>{
      if(!histories.has(id))histories.set(id,[])
      return {session:{header:{id,cwd},snapshotEvents:()=>histories.get(id)}}
    }
    const j=tracker(dir)
    install({tools:{register(x){h[x.name]=x.execute}},systemPrompt:{section(){},context(x){h.context=x.text}},on(k,v){h[k]=v}},j)
    const step=async(agent,text,turn=1)=>{
      const history=agent.session.snapshotEvents()
      const messages=[{role:'user',source:{kind:'user'},content:[{type:'text',text}]}]
      history.push({type:'turn/start',data:{turn}},{type:'user/message',data:messages[0]})
      return h['agent/pre-step']({agent,step:1,turn,messages},async()=>({kind:'enter',messages}))
    }
    return {h,j,createAgent,step}
  }
  const a=boot('D:/repo/shared')
  const agentA=a.createAgent('session-a')
  await a.step(agentA,'修复 add 函数并验证 math.js',1)
  await a.h['tools/post-execute']({name:'edit',agent:agentA,arguments:{file_path:'math.js'}},{content:[{type:'text',text:'ok'}]},async()=>({kind:'accept'}))
  await a.h.flow_progress({action:'save',note:'add 已修改，下一步运行 math 测试'},{agent:agentA})
  await a.j.flush(agentA)

  const b=boot('D:/repo/shared')
  const agentB=b.createAgent('session-b')
  const resumed=await b.step(agentB,'继续上次的任务',1)
  const context=contextText(resumed)
  assert.match(context,/修复 add 函数/)
  assert.match(context,/math\.js/)
  assert.match(context,/add 已修改，下一步运行 math 测试/)
  assert.match(await b.h.flow_progress({action:'load'},{agent:agentB}),/下一步运行 math 测试/)
  const bTool=await b.h['tools/pre-execute']({agent:agentB,name:'read',arguments:{file_path:'math.js'}},async()=>({kind:'allow'}))
  assert.equal(bTool.kind,'allow')
  assert.equal((await b.j.stats(agentB)).task.turn,1)

  const other=boot('D:/repo/other')
  const agentC=other.createAgent('session-c')
  const unrelated=await other.step(agentC,'继续',1)
  assert.doesNotMatch(contextText(unrelated),/修复 add 函数/)
  assert.match(await other.h.flow_progress({action:'load'},{agent:agentC}),/任务没有保存备注|没有保存进度/)

  await b.h.flow_progress({action:'clear',scope:'workspace'},{agent:agentB})
  const again=boot('D:/repo/shared')
  const agentD=again.createAgent('session-d')
  assert.match(await again.h.flow_progress({action:'load'},{agent:agentD}),/没有/)
})

test('状态文件路径校验拒绝穿越与绝对路径',()=>{
 for(const path of ['../a.js','src/../../a.js','/tmp/a.js','C:\\tmp\\a.js','\\\\server\\share\\a.js'])assert.equal(safeFile(path),false,path)
 for(const path of ['../a.js','/tmp/a.js'])assert.equal(safeReport(path),false,path)
 assert.equal(safeFile('src/a.js'),true)
})

test('测试命令拒绝监听与界面模式参数',()=>{
 for(const command of ['jest --watch','vitest --ui','node --test --watch','npm test -- --watchAll','pytest --looponfail','vitest -w'])assert.equal(validTestCommand(command),false,command)
 assert.equal(validTestCommand('node --test --test-reporter=spec'),true)
 assert.equal(validTestCommand('jest --runInBand'),true)
})

test('同一任务的新备注替换旧任务摘要变体',async t=>{
 const {agent,dir}=fixture(t)
 await saveNote(agent,dir,{taskId:'same-task',taskBrief:'旧摘要',note:'旧备注'})
 await saveNote(agent,dir,{taskId:'same-task',taskBrief:'新摘要',note:'新备注'})
 assert.equal((await loadNote(agent,dir,'same-task',{taskBrief:'旧摘要'}))?.note,'新备注')
 assert.equal((await loadNote(agent,dir,'same-task',{taskBrief:'新摘要'}))?.note,'新备注')
})

test('同一工作区不同会话的相同轮次任务使用稳定 ID 分开保存',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'flow-task-ids-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const agent={session:{header:{cwd:'D:/repo/shared'}}}
 const first=emptyState();activate(first);first.task.turn=1;first.task.brief='修复 a.js'
 const second=emptyState();activate(second);second.task.turn=1;second.task.brief='修复 b.js'
 assert.notEqual(taskKey(first),taskKey(second))
 await saveSharedProgress(agent,dir,first)
 await saveSharedProgress(agent,dir,second)
 const project=readdirSync(join(dir,'projects')).find(name=>name.endsWith('.progress.json'))
 const saved=JSON.parse(readFileSync(join(dir,'projects',project),'utf8'))
 assert.equal(saved.task.brief,'修复 b.js')
 assert.equal(saved.history.length,1)
 assert.equal(saved.history[0].task.brief,'修复 a.js')
})

test('共享进度合并历史时按最新写入顺序更新任务位置',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'flow-history-order-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const agent={session:{header:{cwd:'D:/repo/shared'}}}
 const make=(turn,brief)=>{const state=emptyState();activate(state);state.task.turn=turn;state.task.brief=brief;return state}
 const first=make(1,'任务甲'),second=make(2,'任务乙'),third=make(3,'任务丙')
 await saveSharedProgress(agent,dir,first)
 await saveSharedProgress(agent,dir,second)
 await saveSharedProgress(agent,dir,third)
 const next=make(4,'任务丁')
 next.history=[{task:structuredClone(third.task),pending:0},{task:structuredClone(second.task),pending:0}]
 await saveSharedProgress(agent,dir,next)
 const project=readdirSync(join(dir,'projects')).find(name=>name.endsWith('.progress.json'))
 const saved=JSON.parse(readFileSync(join(dir,'projects',project),'utf8'))
 assert.deepEqual(saved.history.map(item=>item.task.brief),['任务甲','任务丙','任务乙'])
})

test('清除单个任务只移除该任务并保留工作区其他任务',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'flow-clear-scope-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const agent={session:{header:{cwd:'D:/repo/shared'}}}
 const first=emptyState();activate(first);first.task.turn=1;first.task.brief='修复 a.js'
 const second=emptyState();activate(second);second.task.turn=1;second.task.brief='修复 b.js'
 await saveSharedProgress(agent,dir,first)
 await saveSharedProgress(agent,dir,second)
 await clearSharedTask(agent,dir,taskKey(second))
 const project=readdirSync(join(dir,'projects')).find(name=>name.endsWith('.progress.json'))
 const saved=JSON.parse(readFileSync(join(dir,'projects',project),'utf8'))
 assert.equal(saved.task.brief,'修复 a.js')
 assert.equal(saved.history.length,0)
})

test('验收记录保存文件哈希，文件被外部修改后自动撤回验证',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'flow-hash-'))
 const cwd=mkdtempSync(join(tmpdir(),'flow-hash-project-'))
 t.after(()=>{rmSync(dir,{recursive:true,force:true});rmSync(cwd,{recursive:true,force:true})})
 writeFileSync(join(cwd,'a.js'),'export const value = 1\n')
 const history=[]
 const agent={session:{header:{id:'hash-session',cwd},snapshotEvents:()=>history}}
 const journal=tracker(dir)
 const message={role:'user',source:{kind:'user'},content:[{type:'text',text:'修改 a.js 并运行测试'}]}
 history.push({type:'turn/start',data:{turn:1}},{type:'user/message',data:message})
 await journal.step({agent,turn:1},{messages:[message]})
 await journal.record({agent,name:'edit',arguments:{file_path:'a.js'}},{content:[]},false,0)
 await journal.record({agent,name:'pwsh',arguments:{command:'node --test a.test.js'}},{value:{exitCode:0},content:[{text:'1 passed'}]},false,0)
 const verified=await journal.stats(agent)
 assert.equal(verified.pending,0)
 assert.equal(verified.task.hashes.length,1)
 writeFileSync(join(cwd,'a.js'),'export const value = 2\n')
 const changed=await journal.stats(agent)
 assert.equal(changed.pending,1)
 assert.deepEqual(changed.task.outstanding,['a.js'])
 assert.equal(changed.task.hashes.length,0)
})

test('分页读取公共模块按 offset 拼接并剥离行号、包装标签与页脚',async()=>{
 const offsets=[]
 const call=async(name,args)=>{
  offsets.push({name,file:args.file_path,offset:args.offset,limit:args.limit})
  return args.offset===1
   ? {content:[{type:'text',text:'<path>r.txt</path>\n<type>file</type>\n<content>\n1: alpha\n2: beta\n(Showing lines 1-2 of 3. Use offset=3 to continue.)\n</content>'}]}
   : {content:[{type:'text',text:'3: gamma\n(End of file - total 3 lines)'}]}
 }
 assert.equal(await readPagedText(call,'r.txt',{maxPages:8}),'alpha\nbeta\ngamma')
 assert.deepEqual(offsets,[{name:'read',file:'r.txt',offset:1,limit:200},{name:'read',file:'r.txt',offset:3,limit:200}])
 assert.equal(await readPagedText(async()=>({isError:true}),'x'),undefined)
 assert.equal(await readPagedText(async()=>({content:[{type:'text',text:''}]}),'x'),'')
 const literal=await readPagedText(async()=>({content:[{type:'text',text:'<path>x</path>\n<type>file</type>\n<content>\n1: head\n2: </content>\n3: tail\n</content>'}]}),'x')
 assert.equal(literal,'head\n</content>\ntail')
})

test('文件时间戳较旧时复用哈希缓存，改回旧时间戳的改写仍被发现',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'flow-hash-cache-'))
 const cwd=mkdtempSync(join(tmpdir(),'flow-hash-cache-project-'))
 t.after(()=>{rmSync(dir,{recursive:true,force:true});rmSync(cwd,{recursive:true,force:true})})
 const file=join(cwd,'a.js'), old=new Date(Date.now()-60000)
 writeFileSync(file,'export const value = 1\n')
 utimesSync(file,old,old)
 const history=[]
 const agent={session:{header:{id:'hash-cache-session',cwd,snapshotEvents:()=>history}}}
 const journal=tracker(dir)
 const message={role:'user',source:{kind:'user'},content:[{type:'text',text:'修改 a.js 并运行测试'}]}
 history.push({type:'turn/start',data:{turn:1}},{type:'user/message',data:message})
 await journal.step({agent,turn:1},{messages:[message]})
 await journal.record({agent,name:'edit',arguments:{file_path:'a.js'}},{content:[]},false,0)
 await journal.record({agent,name:'pwsh',arguments:{command:'node --test a.test.js'}},{value:{exitCode:0},content:[{text:'1 passed'}]},false,0)
 assert.equal((await journal.stats(agent)).task.hashes.length,1)
 assert.equal((await journal.stats(agent)).pending,0)
 writeFileSync(file,'export const value = 2\n')
 utimesSync(file,old,old)
 const changed=await journal.stats(agent)
 assert.equal(changed.pending,1)
 assert.deepEqual(changed.task.outstanding,['a.js'])
})

test('架构护栏：外观导出契约保持稳定',async()=>{
 const rootDir=fileURLToPath(new URL('.',import.meta.url))
 const contracts={
  'engine.js':['allocate','begin','canonical','clearAnchorCache','configureAnchorCache','encode','flushAnchorCache','interrupt','invalidate','memory','observe','observeCoverage','pathKey','predict','projectCounts','restoreAnchorCache','scheduleAnchorSave','sections'],
  'read-batch.js':['batch','compact','completeRead','resetBatchCapacity','safeReadPath','textBudget','wrapper'],
  'progressive-read.js':['flowReadStream','nextProgressive','resetReadCursors','startProgressive','streamRead'],
  'workflow.js':['batch','compact','completeRead','flowReadStream','nativeRead','nextProgressive','prefetch','progress','registerWorkflow','rememberReads','requestedFiles','resetFocusState','resetReadCursors','resetReads','startProgressive','streamRead','textBudget'],
  'tracker.js':['auditPlan','deriveTaskBrief','deriveTaskConstraints','locked','sanitizeBriefText','tracker','verification'],
  'index.js':['apply','inject','install','name'],
 }
 for(const [file,expected] of Object.entries(contracts)){
  const mod=await import(pathToFileURL(join(rootDir,file)).href+`?contract=${Date.now()}-${Math.random()}`)
  assert.deepEqual(Object.keys(mod).sort(),expected,file)
 }
})

test('架构护栏：运行时相对导入存在、无循环依赖且全部进入打包清单',()=>{
 const rootDir=fileURLToPath(new URL('.',import.meta.url))
 const pkg=JSON.parse(readFileSync(join(rootDir,'package.json'),'utf8'))
 const packageFiles=new Set(pkg.files.map(String))
 const files=[]
 const walk=dir=>{
  for(const entry of readdirSync(dir,{withFileTypes:true})){
   if(entry.name==='.git'||entry.name==='node_modules'||entry.name==='releases')continue
   const full=join(dir,entry.name)
   if(entry.isDirectory()){walk(full);continue}
   if(!/\.(?:js|mjs)$/.test(entry.name))continue
   const rel=relative(rootDir,full).replaceAll('\\','/')
   if(/\.tests\.js$|^flow\.test\.js$|^analyzers\.integration\.test\.mjs$|^flow-test-helpers\.js$|^bench\.cjs$/.test(rel))continue
   files.push(rel)
  }
 }
 walk(rootDir)
 const graph=new Map()
 const importPattern=/(?:from\s*|import\s*\(\s*|new\s+URL\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g
 for(const rel of files){
  const abs=join(rootDir,rel),source=readFileSync(abs,'utf8'),targets=[]
  for(const match of source.matchAll(importPattern)){
   const spec=match[1]
   if(spec.endsWith('/'))continue
   const target=relative(rootDir,resolve(dirname(abs),spec)).replaceAll('\\','/')
   assert.ok(existsSync(join(rootDir,target)),`${rel} -> ${spec} 不存在`)
   assert.ok(packageFiles.has(target),`${rel} -> ${spec} 未列入 package.json.files`)
   if(files.includes(target))targets.push(target)
  }
  graph.set(rel,[...new Set(targets)])
 }
 const visiting=new Set(),visited=new Set()
 const visit=(node,stack)=>{
  if(visiting.has(node))assert.fail(`循环依赖: ${[...stack,node].join(' -> ')}`)
  if(visited.has(node))return
  visiting.add(node)
  for(const next of graph.get(node)??[])visit(next,[...stack,node])
  visiting.delete(node);visited.add(node)
 }
 for(const file of files)visit(file,[])
})

test('测试命令拒绝表达式语法与脚本加载参数，同时保留受支持参数',()=>{
 for(const bad of [
  'pytest @(Remove-Item a.txt)', 'pytest (Get-Item a.txt)', 'npm test "$(Get-Content secrets)"',
  'node --test --import=./evil.mjs', 'node --experimental-strip-types --import ./evil.mjs --test',
  'node --test --require=./evil.cjs', 'node --test --test-reporter=./evil.mjs', 'node --test --loader ./evil.mjs',
  'npm test -- --import=./evil.mjs', 'vitest run --require=./evil.cjs', 'mocha -r ts-node/register',
  'pytest -p evil', 'c8 node --test --import=./evil.mjs', 'c8', 'vitest -w',
 ]) assert.equal(validTestCommand(bad), false, bad)
 for(const good of [
  'node --experimental-strip-types --test --test-isolation=none --test-reporter=spec tests/a.test.ts',
  'node --test --test-reporter=spec --experimental-test-coverage',
  'node --test tests/*.test.js',
  'go test ./... -p 2', 'pytest -q tests/test_a.py -r a', 'c8 --reporter=text node --test',
  'dotnet test --filter FullyQualifiedName~Foo',
 ]) assert.equal(validTestCommand(good), true, good)
 for(const bad of ['node --test *--import ./evil.mjs','pytest *','pytest -p* evil']) assert.equal(validTestCommand(bad), false, bad)
})

test('原生读取多内容块和结构化 value 都会执行脱敏',()=>{
 const exec={name:'read',callId:'native-multi',arguments:{file_path:'notes.txt'},agent:{}}
 const multi=nativeRead(exec,{content:[{type:'text',text:'token=abcdef123456'},{type:'text',text:'ok'}]},{kind:'accept'})
 assert.equal(multi.content.length,2)
 assert.doesNotMatch(JSON.stringify(multi),/abcdef123456/)
 assert.match(multi.content[0].text,/敏感内容已脱敏/)
 const withValue=nativeRead(exec,{content:[{type:'text',text:'ok'}]},{kind:'accept',value:{text:'password="abc(123)"'}})
 assert.doesNotMatch(JSON.stringify(withValue),/abc\(123\)/)
 assert.match(JSON.stringify(withValue),/敏感内容已脱敏/)
})

test('脱敏规则覆盖带括号引号密码、PGP 私钥与 .asc 凭据文件',()=>{
 assert.equal(containsSecretContent('password="abc(123)"'),true)
 assert.match(sanitizeContent('password="abc(123)"'),/敏感内容已脱敏/)
 assert.equal(containsSecretContent('-----BEGIN PGP PRIVATE KEY BLOCK-----'),true)
 const block='1: -----BEGIN PGP PRIVATE KEY BLOCK-----\n2: secretbodyline\n3: -----END PGP PRIVATE KEY BLOCK-----'
 assert.doesNotMatch(sanitizeContent(block),/secretbodyline/)
 assert.equal(isBlockedPath('private.asc'),true)
})

test('单文件覆盖率计划项在覆盖率未达标前不会清除待验证状态',()=>{
 const item={key:'a'.repeat(64),test:true,command:'node --test',files:['a.js'],coverageRequired:true,minimumCoverage:80}
 const task={plan:[item],coverage:[{file:'a.js',linePercent:50}],outstanding:['a.js'],checked:[],evidence:[]}
 const metrics={pending:1,edits:1}
 const result={content:[{type:'text',text:'3 passed, 0 failed'}],value:{exitCode:0}}
 const exec={arguments:{command:'node --test'}}
 markConfiguredCheck(task,metrics,exec,result,['a.js'])
 assert.equal(metrics.pending,1)
 assert.deepEqual(task.outstanding,['a.js'])
 assert.equal(task.evidence.length,0)
 task.coverage=[{file:'a.js',linePercent:80}]
 markConfiguredCheck(task,metrics,exec,result,['a.js'])
 assert.equal(metrics.pending,0)
 assert.deepEqual(task.outstanding,[])
 assert.equal(task.evidence.length,1)
})

test('定向测试匹配兼容 CamelCase 测试后缀并区分 Go 包范围',()=>{
 const run=(outstanding,command,text='OK (3 tests, 1 assertion)')=>{
  const task={outstanding:[...outstanding],files:[...outstanding],evidence:[]}
  const metrics={pending:outstanding.length,edits:1}
  markChecked(task,metrics,{name:'pwsh',arguments:{command}},{content:[{type:'text',text}]})
  return {checked:task.checked??[],evidence:task.evidence.map(e=>e.file),pending:metrics.pending}
 }
 assert.deepEqual(run(['src/User.php'],'vendor/bin/phpunit tests/UserTest.php'),{checked:['src/User.php'],evidence:['src/User.php'],pending:0})
 assert.deepEqual(run(['src/user.rb'],'bundle exec rspec spec/user_spec.rb'),{checked:['src/user.rb'],evidence:['src/user.rb'],pending:0})
 assert.deepEqual(run(['src/Late.php'],'vendor/bin/phpunit src/Latest.php'),{checked:[],evidence:[],pending:1})
 assert.deepEqual(run(['pkg/a.go'],'go test ./pkg','ok  example/pkg  0.01s'),{checked:['pkg/a.go'],evidence:['pkg/a.go'],pending:0})
 assert.deepEqual(run(['main.go'],'go test ./','ok  example  0.01s'),{checked:['main.go'],evidence:['main.go'],pending:0})
 assert.deepEqual(run(['pkg/a.go'],'go test ./...','ok  example/pkg  0.01s'),{checked:[],evidence:[],pending:1})
 assert.deepEqual(run(['pkg/a.go','pkg/b.go'],'go test ./pkg','ok  example/pkg  0.01s'),{checked:[],evidence:[],pending:2})
 assert.deepEqual(run(['pkg/a.go'],'go test ./pkg','2 skipped'),{checked:[],evidence:[],pending:1})
})

test('路径校验拒绝 Windows 数据流冒号并统一 Windows 绝对路径键',()=>{
 assert.equal(safeFile('src/.env:stream.txt'), false)
 assert.equal(safeReadPath('notes.txt:secret'), false)
 assert.equal(isBlockedPath('secrets.json:stream'), true)
 assert.equal(pathKey('C:\\Repo\\Src\\A.js', 'win32'), pathKey('C:/repo/src/a.js', 'win32'))
})

test('分析器不可用时标记 unavailable 且不缓存空结果', async()=>{
 const state = memory({})
 const tools = { async execute({ calls: [call] }) { return { results: [{ callId: call.id, result: { isError: true, error: { info: { code: 'UNAVAILABLE' } } } }] } } }
 const paths = await analyzeDependencies(tools, { agent: {} }, 'src/a.ts', state, 'export const x = 1')
 assert.deepEqual(paths, [])
 assert.equal(state.analyzerStatus.get('src/a.ts')?.status, 'unavailable')
 assert.equal(state.analyzerCache?.has('src/a.ts') ?? false, false)
})

test('路径规范化折叠连续 /./ 且保留绝对路径与 .. 保守语义',()=>{
 assert.equal(canonical('a/././b.js'),'a/b.js')
 assert.equal(canonical('././src/././a.js'),'src/a.js')
 assert.equal(canonical('/repo/././src/a.js'),'/repo/src/a.js')
 assert.equal(canonical('C:/repo/././a.js'),'C:/repo/a.js')
 assert.equal(canonical('a/../b.js'),'a/../b.js')
})

test('覆盖率路径区分目录层级与大小写并保留明确后缀匹配',()=>{
 const row={statementMap:{0:{start:{line:1}}},s:{0:1}}
 assert.deepEqual(parseCoverage(JSON.stringify({'/repo/src/utils.js':row}),['utils.js']),[])
 assert.deepEqual(parseCoverage(JSON.stringify({'/repo/src/utils.js':row}),['src/utils.js']),[
  {file:'src/utils.js',linePercent:100,branchPercent:null,functionPercent:null,format:'istanbul-json'}
 ])
 assert.deepEqual(parseCoverage(JSON.stringify({'/repo/./src/utils.js':row}),['src/utils.js']),[
  {file:'src/utils.js',linePercent:100,branchPercent:null,functionPercent:null,format:'istanbul-json'}
 ])
 assert.deepEqual(parseCoverage(JSON.stringify({'/repo/src/Utils.js':row}),['src/utils.js']),[])
 assert.deepEqual(parseCoverage('TN:\nSF:/repo/src/Utils.js\nLF:1\nLH:1\nend_of_record',['src/utils.js']),[])
 const nested=parseCoverage('TN:\nSF:D:/repo/src/parser.js\nLF:4\nLH:3\nend_of_record',['src/parser.js'])
 assert.equal(nested[0]?.file,'src/parser.js')
})

test('Istanbul 汇总计数必须自洽，不能生成超过 100% 或虚构的行覆盖率',()=>{
 for (const covered of [2,-1,0.5,null,'invalid',undefined]) {
  assert.deepEqual(parseCoverage(JSON.stringify({'a.js':{lines:{total:1,covered}}}),['a.js']),[])
 }
 assert.equal(parseCoverage('{"a.js":{"lines":{"total":3,"covered":0}}}', ['a.js'])[0].linePercent,0)
})

test('脱敏保留原始 CRLF 换行并放行 SSH 公钥',()=>{
 const plain='const a = 1\r\nconst b = 2\r\n'
 assert.equal(sanitizeContent(plain),plain)
 const secret='const a = 1\r\npassword=supersecret123\r\nconst b = 2\r\n'
 const clean=sanitizeContent(secret)
 assert.equal(clean.split('\r\n').length,4)
 assert.match(clean,/^const a = 1\r\n/)
 assert.match(clean,/\r\nconst b = 2\r\n$/)
 assert.ok(clean.includes('[敏感内容已脱敏]'))
 assert.doesNotMatch(clean,/supersecret123/)
 assert.equal(isBlockedPath('.ssh/id_ed25519.pub'),false)
 assert.equal(isBlockedPath('.ssh/id_custom.pub'),false)
 assert.equal(isBlockedPath('.ssh/id_ed25519'),true)
 assert.equal(isBlockedPath('.ssh/id_custom'),true)
})

test('跨行 JSON 字段和 YAML 块标量脱敏保留换行及相邻字段',()=>{
 const json='{\r\n  "apiKey":\r\n    "example-value-123",\r\n  "label": "visible"\r\n}'
 assert.equal(containsSecretContent(json),true)
 assert.equal(sanitizeContent(json),json.replace('"example-value-123",','[敏感内容已脱敏]'))
 const yaml='password: |-\n  value-one\n  value-two\nname: visible'
 assert.equal(containsSecretContent(yaml),true)
 assert.equal(sanitizeContent(yaml),'password: |-\n  [敏感内容已脱敏]\n  [敏感内容已脱敏]\nname: visible')
 const ordinary='token:\n  ${TOKEN}\ncompass: north\npassword:\nlabel: visible'
 assert.equal(sanitizeContent(ordinary),ordinary)
 assert.equal(containsSecretContent(ordinary),false)
})

test('分页脱敏跨过 DSH 页脚并按源文件缩进结束',()=>{
 const state={}
 sanitizeContent('1:   password: >\n(Showing lines 1-1 of 4. Use offset=2 to continue.)',state)
 assert.equal(sanitizeContent('2:     first-value\r\n3:     second-value\r\n4:   label: visible',state),
  '2:     [敏感内容已脱敏]\r\n3:     [敏感内容已脱敏]\r\n4:   label: visible')
})

test('无敏感标记文本跳过逐行扫描，携带跨页状态时仍执行脱敏',()=>{
 const plain='const value = 1\nreturn value'
 assert.equal(containsSecretContent(plain),false)
 assert.equal(sanitizeContent(plain),plain)
 assert.equal(sanitizeContent('plainbase64line===',{inKey:true}),'[私钥内容已脱敏]')
 assert.equal(sanitizeContent('  k9x2m8q7',{pendingField:{indent:0,block:true}}),'  [敏感内容已脱敏]')
 assert.equal(isBlockedPath('.env'),true)
 assert.equal(isBlockedPath('.env'),true)
 assert.equal(isBlockedPath('src/env.js'),false)
})

test('全新工作区清理不抛 ENOENT 且持久化备注会脱敏',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'flow-clear-fresh-'));t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const agent={session:{header:{id:'fresh',cwd:'D:/repo/fresh'}}}
 await clearNotes(agent,dir,{scope:'task',taskId:'missing'})
 await clearNotes(agent,dir,{scope:'workspace'})
 await clearSharedTask(agent,dir,'missing')
 await clearSharedProgress(agent,dir)
 await saveNote(agent,dir,{note:'token=supersecret123',taskId:'task-1'})
 const project=readdirSync(join(dir,'projects')).find(name=>name.endsWith('.notes.json'))
 assert.ok(project)
 assert.doesNotMatch(readFileSync(join(dir,'projects',project),'utf8'),/supersecret123/)
 assert.match((await loadNote(agent,dir,'task-1')).note,/敏感内容已脱敏/)
})

test('统计可按需跳过文件哈希刷新',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'flow-stats-refresh-'))
 const cwd=mkdtempSync(join(tmpdir(),'flow-stats-project-'))
 t.after(()=>{rmSync(dir,{recursive:true,force:true});rmSync(cwd,{recursive:true,force:true})})
 writeFileSync(join(cwd,'a.js'),'export const value = 1\n')
 const history=[],agent={session:{header:{id:'stats-refresh',cwd},snapshotEvents:()=>history}}
 const journal=tracker(dir)
 const message={role:'user',source:{kind:'user'},content:[{type:'text',text:'修改 a.js 并运行测试'}]}
 history.push({type:'turn/start',data:{turn:1}},{type:'user/message',data:message})
 await journal.step({agent,turn:1},{messages:[message]})
 await journal.record({agent,name:'edit',arguments:{file_path:'a.js'}},{content:[]},false,0)
 await journal.record({agent,name:'pwsh',arguments:{command:'node --test a.test.js'}},{value:{exitCode:0},content:[{text:'1 passed'}]},false,0)
 assert.equal((await journal.stats(agent)).pending,0)
 writeFileSync(join(cwd,'a.js'),'export const value = 2\n')
 const skipped=await journal.stats(agent,{refresh:false})
 assert.equal(skipped.pending,0)
 assert.equal(skipped.task.hashes.length,1)
 const refreshed=await journal.stats(agent)
 assert.equal(refreshed.pending,1)
})
