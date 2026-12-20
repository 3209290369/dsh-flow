import test from 'node:test'
import assert from 'node:assert/strict'
import { tracker, auditPlan } from './tracker.js'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, utimesSync, statSync, mkdirSync, existsSync } from 'node:fs'
import { apply, install } from './index.js'
import { batch, progress, compact, prefetch, requestedFiles, completeRead, registerWorkflow, resetReadCursors, flowReadStream, streamRead, startProgressive, nextProgressive } from './workflow.js'
import { mkdtemp, rmdir } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { join, delimiter, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseCoverage } from './coverage.js'
import { scanDependencies } from './dependencies.js'
import { observeCoverage, pathKey } from './engine.js'
import { configureTokenMeter } from './token-meter.js'
import { analyzeDependencies, parseAnalyzerOutput } from './analyzers.js'
import { evaluatePlanCases } from './plan-eval.mjs'
import { executeToolStream, supportsToolStream } from './stream-adapter.js'
import { validTestCommand } from './commands.js'
import { detectTestRunners } from './runners.js'
import { configureRuntimeTrace, withRuntimeTraceEnvironment, loadRuntimeTrace, enterRuntimeTraceEnvironment } from './runtime-trace.js'
import { traceRootDir, normalizeTracePath } from './runtime-trace-core.mjs'
import { isBlockedPath, containsSecretContent, sanitizeContent } from './sensitive.js'
import { loadBuildManifests, matchBuildRoutes, clearBuildManifestCache } from './build-manifests.js'
import { configureHostConcurrency, hostConcurrencyLimit, registerHostConcurrency } from './host-limiter.js'
import { HOST_STREAM_BRIDGE_KEY, hostStreamingAvailable, publishHostStreamItem } from './host-stream.js'
import { acquireModelSlot, modelConcurrencyStats, registerLiveModelLimit, resetHostRuntimeForTests, runtimeContinuationContexts } from './host-runtime.js'
import { emptyState, activate, taskKey } from './checkpoint-store.js'
import { saveSharedProgress, clearSharedTask } from './progress-store.js'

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
 const mixed=detectTestRunners({files:['Cargo.toml','go.mod','main_test.go']})
 assert.equal(mixed.command,undefined);assert.equal(mixed.ambiguous,true)
 assert.equal(detectTestRunners({files:['README.md']}).unavailable,true)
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

test('安装辅助脚本使用显式指定的 DSH profile 并复制 3.4.4 文档与评估器',async()=>{
  const profile=mkdtempSync(join(tmpdir(),'flow-profile-'))
  try{
    mkdirSync(join(profile,'vendor','dsh-flow','host-patch'),{recursive:true})
    writeFileSync(join(profile,'vendor','dsh-flow','host-patch','stale.txt'),'legacy artifact')
    writeFileSync(join(profile,'vendor','dsh-flow','client.js'),'legacy artifact')
    writeFileSync(join(profile,'vendor','dsh-flow','host-patch-control.js'),'legacy artifact')
    writeFileSync(join(profile,'package.json'),JSON.stringify({name:'test-profile',dependencies:{},dsh:{profile:{bundles:[]}}}))
    const env={...process.env,DSH_PROFILE_DIR:profile}
    await promisify(execFile)(process.execPath,['setup.js'],{cwd:new URL('.',import.meta.url),env})
    const config=JSON.parse(readFileSync(join(profile,'package.json'),'utf8'))
    assert.ok(config.dsh.profile.bundles.includes('dsh-flow'))
    assert.equal(config.dependencies['dsh-flow'],'file:./vendor/dsh-flow')
    assert.ok(readFileSync(join(profile,'vendor','dsh-flow','engine.js'),'utf8').includes('export function canonical'))
    assert.ok(readFileSync(join(profile,'vendor','dsh-flow','verification-3.4.4.md'),'utf8').length>0)
    assert.ok(readFileSync(join(profile,'vendor','dsh-flow','verification-3.4.3.md'),'utf8').length>0)
    assert.equal(JSON.parse(readFileSync(join(profile,'vendor','dsh-flow','package.json'),'utf8')).version,'3.4.4')
    assert.ok(readFileSync(join(profile,'vendor','dsh-flow','plan-eval.mjs'),'utf8').includes('evaluatePlanCases'))
    assert.equal(existsSync(join(profile,'vendor','dsh-flow','runtime-trace','python','__pycache__')),false)
    assert.equal(existsSync(join(profile,'vendor','dsh-flow','host-patch')),false)
    assert.equal(existsSync(join(profile,'vendor','dsh-flow','client.js')),false)
    assert.equal(existsSync(join(profile,'vendor','dsh-flow','host-patch-control.js')),false)
    const copied=await import(pathToFileURL(join(profile,'vendor','dsh-flow','index.js')).href+`?test=${Date.now()}`)
    assert.equal(copied.name,'dsh-flow')
    assert.equal(typeof copied.install,'function')
  }finally{rmSync(profile,{recursive:true,force:true})}
})

test('重试限于暂时性错误，拒绝不重试，保留文件顺序与会话限制', async () => {
  const seen = []
  const exec = {agent:{},toolStep:{},signal:new AbortController().signal}
  const tools = {async execute(input) {
    assert.equal(input.agent,exec.agent)
    assert.equal(input.toolStep,exec.toolStep)
    assert.equal(input.signal,exec.signal)
    return {results:input.calls.map(call=>{
      const file = JSON.parse(call.arguments).file_path
      const code = file==='a' && !seen.includes(file) ? 'EBUSY' : file==='b' ? 'EACCES' : null
      seen.push(file)
      return {callId:call.id,result:{isError:!!code,error:{info:{code}},content:[{type:'text',text:code||file}]}}
    })}
  }}
  const report = JSON.parse(await batch(tools,{paths:['a','b','a','c']},exec))
  assert.deepEqual(seen,['a','b','c','a'])
  assert.deepEqual(report.results.map(x=>x.text),['a','EACCES','c'])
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

function harness() {
  const hooks={}
  const dir=mkdtempSync(join(tmpdir(),'flow-test-'))
  const journal=tracker(dir)
  test.after(async()=>{
    for (const id of ['a','b']) await journal.flush({session:{header:{id}}})
    rmSync(dir,{recursive:true,force:true})
  })
  install({ tools: { register() {} }, systemPrompt: { section() {} }, on(event, fn) { hooks[event] = fn } },journal)
  return (name, id = 'a', isError = false, text = 'ok', decision = {kind:'accept'}) =>
    hooks['tools/post-execute']({name, agent:{session:{header:{id}}}, arguments:{file_path:'a.txt'}},
      {content:[{type:'text',text}], isError}, async () => decision)
}
test('重复错误按会话隔离，保留原始输出', async () => {
  const run = harness()
  await run('pwsh','a',true)
  assert.equal((await run('pwsh','b',true)).content, undefined)
  const {content} = await run('pwsh','a',true)
  assert.equal(content[0].text,'ok')
  assert.match(content[1].text,/错误/)
})
test('读取内容变化时重新计数', async () => {
  const run = harness()
  await run('read')
  await run('read')
  assert.equal((await run('read','a',false,'new')).content,undefined)
  await run('read')
  await run('read')
  assert.match((await run('read')).content[1].text,/相同/)
})
test('成批编辑只提醒一次，拒绝和结构化结果保持原样', async () => {
  const run = harness()
  assert.match((await run('edit')).content[1].text,/验证/)
  assert.equal((await run('write')).content,undefined)
  for (const d of [{kind:'reject'}, {kind:'accept',value:42}]) {
    assert.equal(await run('edit','a',false,'ok',d),d)
  }
})

import { verification } from './tracker.js'
function fixture(t,extras={}) {
  const dir=mkdtempSync(join(tmpdir(),'flow21-'))
  const agent={session:{header:{id:'one'},snapshotEvents:()=>history}}
  const history=[]
  const journals=[]
  t.after(async()=>{
    for (const j of journals) await j.flush(agent)
    rmSync(dir,{force:true,recursive:true})
  })
  function boot(){
    const h={},j=tracker(dir)
    journals.push(j)
    install({tools:{register(x){h[x.name]=x.execute}},systemPrompt:{section(){},context(x){h.context=x.text}},on(k,v){h[k]=v},...extras},j)
    async function step(step,text,turn=1){
      const messages=text?[{role:'user',source:{kind:'user'},content:[{type:'text',text}]}]:[]
      if(text) history.push({type:'turn/start',data:{turn}},{type:'user/message',data:messages[0]})
      return h['agent/pre-step']({agent,step,turn,messages},async()=>({kind:'enter',messages}))
    }
    async function tool(name,args={},text='ok',value={}){
      const exec={agent,name,arguments:args}
      const gate=await h['tools/pre-execute'](exec,async()=>({kind:'allow'}))
      assert.equal(gate.kind,'allow')
      return h['tools/post-execute'](exec,{content:[{type:'text',text}],value},async()=>({kind:'accept'}))
    }
    return {j,h,step,tool,stats:()=>j.stats(agent)}
  }
  return {dir,agent,boot,...boot()}
}

test('验证使用测试数量及退出状态，空测试和后台任务保持未验证',()=>{
  const check=(text,value={})=>verification({name:'pwsh',arguments:{command:'pytest'}},{content:[{text}],value})
  assert.equal(check('3 passed, 0 failed'),'passed')
  assert.equal(check('tests 0\npass 0\nfail 0'),'unknown')
  assert.equal(check('3 passed, 1 failed'),'failed')
  assert.equal(check('3 passed',{exitCode:1}),'failed')
  assert.equal(check('3 passed',{kind:'background'}),'unknown')
  assert.equal(check('3 passed',{timedOut:true}),'failed')
  assert.equal(check('pass 2\nfail 0'),'passed')
})
test('普通命令与空测试不会重置提醒，测试通过后新修改再次提醒',async t=>{
  const {tool,stats}=fixture(t)
  await tool('edit')
  await tool('pwsh',{command:'Get-Date'})
  await tool('pwsh',{command:'node --test'},'pass 0\nfail 0')
  await tool('write')
  assert.equal((await stats()).pending,2)
  await tool('pwsh',{command:'pytest'},'3 passed, 0 failed')
  assert.equal((await stats()).pending,2)
  await tool('work_verify',{scope:'full'},'3 passed, 0 failed')
  await tool('write')
  const m=await stats()
  assert.equal(m.reminders,2)
  assert.equal(m.pending,1)
  assert.equal(m.timedCalls,7)
})
test('压缩后无需新消息即可提供上下文，重启恢复任务、文件和手动备注',async t=>{
  const {agent,step,tool,dir,h,boot}=fixture(t)
  await step(1,'修正排版问题，必须保留现有接口。token=sk-secret123456789 不要写入磁盘。')
  await tool('edit',{file_path:'layout.css',content:'private-body'})
  await tool('compress')
  await step(2)
  assert.match(h.context({agent}),/修正排版问题.*layout.css/)
  assert.equal(h.context({agent:{session:{header:{id:'two'}}}}),'')
  const disk=readFileSync(join(dir,readdirSync(dir)[0]),'utf8')
  assert.doesNotMatch(disk,/private-body|sk-secret123456789|token=sk/)
  assert.match(disk,/修正排版问题/)
  await h.flow_progress({action:'save',note:'检查窄屏'},{agent})
  const resumed=boot()
  const response=await resumed.step(1,'继续',2)
  assert.match(contextText(response),/修正排版问题.*layout.css[\s\S]*检查窄屏/)
  assert.equal(response.messages[0].content.length,1)
  await resumed.h.flow_progress({action:'clear',scope:'workspace'},{agent})
  assert.deepEqual(readdirSync(dir),[])
  const afterClear=await boot().step(1,'继续',3)
  assert.equal(afterClear.messages[0].content.length,1)
  assert.equal(contextTexts(afterClear).length,0)
})
test('历史被压缩或清空并重启后，检查点仍依靠脱敏摘要与约束恢复任务',async t=>{
  const {agent,step,tool,dir,h,boot}=fixture(t)
  const history=agent.session.snapshotEvents()
  await step(1,'重构登录页布局并保留旧接口。必须运行测试验证。不要修改缓存文件。token=sk-secret123456789 禁止写入磁盘。')
  await tool('edit',{file_path:'layout.css'})
  await h.flow_progress({action:'save',note:'检查窄屏适配'},{agent})
  const disk=readFileSync(join(dir,readdirSync(dir)[0]),'utf8')
  assert.doesNotMatch(disk,/sk-secret123456789|token=sk/)
  assert.match(disk,/"brief":"重构登录页布局/)
  assert.match(disk,/"constraints":\[/)
  history.length=0
  const resumed=boot()
  const response=await resumed.step(1,'继续',2)
  const text=contextText(response)
  assert.equal(response.messages[0].content.length,1)
  assert.match(text,/重构登录页布局/)
  assert.match(text,/必须运行测试验证/)
  assert.match(text,/不要修改缓存文件/)
  assert.ok(/关键约束/.test(text)||/必须运行测试验证/.test(text))
  assert.match(text,/layout\.css/)
  assert.match(text,/检查窄屏适配/)
})
test('任务摘要只保留继续任务所需信息并保留未解决失败',async t=>{
 const {agent,h,step,tool}=fixture(t)
 await step(1,'修复页面布局，必须运行测试验证，不要修改缓存文件。')
 await tool('edit',{file_path:'layout.css'})
 await tool('pwsh',{command:'npm test'},'测试失败',{exitCode:1})
 const resumed=await step(2,'继续')
 const text=contextText(resumed)
 const payload=JSON.parse(text.slice(text.indexOf('{')))
 assert.equal(payload.目标,'修复页面布局，必须运行测试验证，不要修改缓存文件。')
 assert.equal(payload.关键约束,undefined)
 assert.deepEqual(payload.修改文件,['layout.css'])
 assert.equal(payload.待验证次数,1)
 assert.equal(payload.近期失败,'pwsh')
 assert.equal(payload['已成功操作'],undefined)
 assert.equal(payload.测试范围,undefined)
 assert.equal(payload.最近测试,undefined)
 assert.equal(payload.验收清单,undefined)
 assert.ok(text.length<700)
})
test('按任务描述词语回到更早的历史任务并恢复该任务备注',async t=>{
  const {agent,step,stats,h}=fixture(t)
  await step(1,'修复 add 函数并验证 math.js',1)
  await h.flow_progress({action:'save',note:'add 已定位，下一步修改 math.js'},{agent})
  await step(1,'写一首关于秋天的短诗',2)
  const response=await step(1,'回到之前修复 add 函数的任务，继续处理。',3)
  const current=await stats()
  assert.match(current.task.brief,/修复 add 函数/)
  assert.equal(current.archivedTasks,1)
  assert.match(contextText(response),/修复 add 函数[\s\S]*add 已定位/)
  assert.equal(response.messages[0].content.length,1)
  const restoredContexts=contextTexts(response)
  assert.equal(restoredContexts.length,1)
  assert.equal(restoredContexts[0].source.kind,'dsh-flow')
  assert.equal(restoredContexts[0].source.form,'notice')
  assert.match(restoredContexts[0].source.summary,/已恢复历史任务进度与备注/)
  assert.equal(typeof restoredContexts[0].id,'string')
  const loaded=await h.flow_progress({action:'load'},{agent})
  assert.match(loaded,/add 已定位/)
  // 同样能按描述回到写诗任务，而不是总是落到最近归档任务
  const back=await step(1,'回到写短诗的任务，继续润色。',4)
  assert.match((await stats()).task.brief,/短诗/)
  assert.doesNotMatch(contextText(back),/add 已定位/)
  assert.equal(back.messages[0].content.length,1)
})
test('历史任务保留数超过旧的 12 上限并可从检查点恢复',async t=>{
  const {step,stats,boot}=fixture(t)
  for(let i=1;i<=15;i++)await step(1,`任务 ${i} 修改文件${i}.js`,i)
  assert.equal((await stats()).archivedTasks,14)
  assert.equal((await boot().stats()).archivedTasks,14)
})
test('任务备注保留数超过旧的 13 上限且按任务加载',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'flow-notes-'))
  try{
    const run=(action,taskId)=>progress({action,note:`备注-${taskId}`,taskId},{agent:{session:{header:{id:'notes'}}}},dir)
    for(let i=0;i<70;i++)await run('save',`task-${String(i).padStart(2,'0')}`)
    const saved=JSON.parse(readFileSync(join(dir,readdirSync(dir)[0]),'utf8'))
    assert.equal(saved.notes.length,64)
    assert.equal(saved.notes[0].taskId,'task-06')
    assert.equal(saved.notes.at(-1).taskId,'task-69')
    assert.match(await run('load','task-69'),/备注-task-69/)
  }finally{rmSync(dir,{recursive:true,force:true})}
})
test('并发记录合并写入，清除后延迟保存不会恢复旧记录',async t=>{
  const {agent,tool,h,boot,dir}=fixture(t)
  await Promise.all(Array.from({length:25},()=>tool('read',{file_path:'a.txt'})))
  await h['agent/turn-stopping']({agent})
  assert.equal((await boot().stats()).calls,25)
  await tool('read')
  await h.flow_progress({action:'clear',scope:'workspace'},{agent})
  await new Promise(r=>setTimeout(r,220))
  assert.deepEqual(readdirSync(dir),[])
})
test('原生正文跨步骤复用，修改、显式补读与压缩后返回全文',async t=>{
  const {step,tool,stats}=fixture(t)
  const run=(c,extra)=>tool('read',{file_path:'a.txt',...extra},`<path>a.txt</path>\n<type>file</type>\n<content>\n${c.repeat(500)}\n(End of file - total 1 lines)\n</content>`)
  await step(1,'处理文件')
  await run('a')
  await step(2)
  assert.match((await run('a')).content[0].text,/复用/)
  assert.match((await run('b')).content[0].text,/b{500}/)
  assert.match((await run('a',{offset:1})).content[0].text,/a{500}/)
  await tool('compress')
  await step(3)
  assert.match((await run('a')).content[0].text,/a{500}/)
  assert.equal((await stats()).reused,1)
})
test('新用户轮次保留正文锚点，跨轮次仍可复用完整正文',async t=>{
  const {tool,step,stats}=fixture(t)
  const body=`<path>a.js</path>\n<type>file</type>\n<content>\n${source}\n</content>`
  await step(1,'先读取 a.js')
  await tool('read',{file_path:'a.js'},body)
  await step(2,'继续检查 a.js')
  const out=await tool('read',{file_path:'a.js'},body)
  assert.match(out.content[0].text,/复用/)
  assert.equal((await stats()).reused,1)
})
test('编辑其他文件不清空锚点，压缩后安全回退全文',async t=>{
  const {tool,step}=fixture(t)
  const body=`<path>a.js</path>\n<type>file</type>\n<content>\n${source}\n</content>`
  await step(1,'先读取 a.js')
  await tool('read',{file_path:'a.js'},body)
  await tool('edit',{file_path:'other.js'})
  await step(2,'继续检查 a.js')
  assert.match((await tool('read',{file_path:'a.js'},body)).content[0].text,/复用/)
  await tool('compress')
  await step(3,'压缩后继续检查 a.js')
  const full=await tool('read',{file_path:'a.js'},body)
  assert.match(full.content[0].text,/v13/)
  assert.doesNotMatch(full.content[0].text,/复用/)
})
test('锚点缓存按会话持久化，插件重启恢复会话后仍复用正文',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'flow-anchor-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const body=`<path>a.js</path>\n<type>file</type>\n<content>\n${source}\n</content>`
  const make=()=>{
    const history=[],h={},j=tracker(dir)
    const agent={session:{header:{id:'resume-one'},snapshotEvents:()=>history}}
    install({tools:{register(x){h[x.name]=x.execute}},systemPrompt:{section(){},context(){}},on(k,v){h[k]=v}},j)
    const pre=async(step,turn)=>{
      const messages=[{role:'user',source:{kind:'user'},content:[{type:'text',text:'读取 a.js'}]}]
      history.push({type:'turn/start',data:{turn}},{type:'user/message',data:messages[0]})
      return h['agent/pre-step']({agent,step,turn,messages},async()=>({kind:'enter',messages}))
    }
    const tool=async(name,args,text)=>{
      const exec={agent,name,arguments:args}
      await h['tools/pre-execute'](exec,async()=>({kind:'allow'}))
      return h['tools/post-execute'](exec,{content:[{type:'text',text}],value:{}},async()=>({kind:'accept'}))
    }
    return {agent,h,j,pre,tool}
  }
  const first=make()
  await first.pre(1,1)
  await first.tool('read',{file_path:'a.js'},body)
  await first.j.flush(first.agent)
  const second=make()
  await second.pre(1,2)
  const out=await second.tool('read',{file_path:'a.js'},body)
  assert.match(out.content[0].text,/复用/)
  assert.equal((await second.j.stats(second.agent)).reused,1)
  await second.j.flush(second.agent)
})
test('去重 token 节省使用宿主 tokenMeter 计量，并记录提供方 usage',async t=>{
  const meter={
    estimateMessage(message){const text=(message.content??[]).map(x=>x.text??'').join('');return Math.ceil(text.length/3)+7},
    measure(){return {totalTokens:321,surfaceTokens:300,baseline:{kind:'usage'},nodes:[]}},
  }
  const {agent,h,step,tool,stats}=fixture(t,{tokenMeter:meter})
  const body=`<path>a.js</path>\n<type>file</type>\n<content>\n${source}\n</content>`
  await step(1,'读取 a.js')
  const fullOut=await tool('read',{file_path:'a.js'},body)
  await step(2,'再看 a.js')
  const out=await tool('read',{file_path:'a.js'},body)
  assert.match(out.content[0].text,/复用/)
  const m=await stats()
  assert.equal(m.tokenMeasurement,'host-token-meter')
  assert.equal(m.estimatedTokensRemoved,undefined)
  const expected=Math.max(0,meter.estimateMessage({content:[{type:'text',text:fullOut.content[0].text}]})-meter.estimateMessage({content:[{type:'text',text:out.content[0].text}]}))
  assert.equal(m.tokensRemoved,expected)
  assert.ok(m.charsRemoved>0)
  agent.session.snapshotEvents().push({type:'assistant/message',data:{usage:{inputTokens:11,outputTokens:7,cacheReadTokens:5,cacheWriteTokens:3,totalTokens:26}}})
  await h['agent/turn-stopping']({agent,turn:1})
  const m2=await stats()
  assert.deepEqual(m2.providerUsage,{inputTokens:11,outputTokens:7,cacheReadTokens:5,cacheWriteTokens:3,totalTokens:26})
  assert.equal(m2.meteredContextTokens,321)
  assert.equal(m2.meteredProviderTurns,1)
})
test('Cordis 严格上下文用 ctx.get 读取可选 tokenMeter，不触发 inject 错误',()=>{
  const meter={estimateMessage(){return 9},measure(){return {totalTokens:12}}}
  const strict=(m)=>new Proxy({
    get(name){return name==='tokenMeter'?m:undefined},
    tools:{register(){}},systemPrompt:{section(){},context(){}},on(){},
  },{get(target,prop,receiver){
    if(prop in target) return Reflect.get(target,prop,receiver)
    throw new Error(`cannot get property "${String(prop)}" without inject`)
  }})
  assert.doesNotThrow(()=>apply(strict(undefined)))
  assert.doesNotThrow(()=>apply(strict(meter)))
})

test('批量读取限制正文总量并对临时失败降低并发',async()=>{
  const previous=configureHostConcurrency(8)
  try{
    const sizes=[],agent={},paths=Array.from({length:8},(_,i)=>`${i}.txt`)
    const tools={async execute({calls,maxParallelToolCalls}){
      sizes.push(maxParallelToolCalls)
      return {results:calls.map((c,i)=>({callId:c.id,result:sizes.length===1 && i===0 ? {isError:true,error:{info:{code:'EBUSY'}}}:{content:[{type:'text',text:'a'.repeat(5000)}]}}))}
    }}
    for(let i=0;i<2;i++){
      const report=JSON.parse(await batch(tools,{paths},{agent}))
      assert.ok(report.results.every(r=>r.clipped && r.text.length===2000))
      assert.equal(report.hostLimit,8)
    }
    assert.deepEqual(sizes,[8,1,4])
  }finally{configureHostConcurrency(previous)}
})
test('宿主工具并发由插件全局限流跨代理生效并支持取消排队',async()=>{
  const previous=configureHostConcurrency(2)
  try{
    const handlers=[]
    for(let i=0;i<2;i++)registerHostConcurrency({on(name,fn){if(name==='tools/execute')handlers.push(fn)}})
    let active=0,peak=0
    const run=(exec,delay=20,index=0)=>handlers[index](exec,async()=>{
      active++;peak=Math.max(peak,active)
      try{await new Promise(resolve=>setTimeout(resolve,delay));return {ok:true,name:exec.name}}
      finally{active--}
    })
    const results=await Promise.all(Array.from({length:6},(_,i)=>run({name:'read',callId:`c${i}`,agent:{}},20,i%2)))
    assert.equal(results.length,6);assert.equal(peak,2);assert.equal(hostConcurrencyLimit(),2)
    assert.equal((await run({name:'flow_read',callId:'flow-skip',agent:{}},0)).ok,true)
    const first=run({name:'read',callId:'c0',agent:{}},80)
    const queued=run({name:'read',callId:'c1',agent:{}},80,1)
    const controller=new AbortController()
    const aborted=handlers[1]({name:'read',callId:'c2',agent:{},signal:controller.signal},async()=>{throw Error('must not run')})
    setTimeout(()=>controller.abort(),10)
    await assert.rejects(aborted,/abort/i)
    await Promise.all([first,queued])
    assert.equal(active,0)
  }finally{configureHostConcurrency(previous)}
})
test('宿主流式桥下单次 progressive 读取流式发布各项并返回全部结果',async()=>{
  const previous=configureHostConcurrency(8)
  const hadBridge=HOST_STREAM_BRIDGE_KEY in globalThis
  const savedBridge=globalThis[HOST_STREAM_BRIDGE_KEY]
  const events=[]
  let finished=false
  globalThis[HOST_STREAM_BRIDGE_KEY]={version:2,streaming:true,publish(agent,callId,event){events.push({agent,callId,event,beforeResolve:!finished})}}
  try{
    const registered={},agent={}
    const tools={
      register(tool){registered[tool.name]=tool},
      async execute({calls:[call]}){
        const path=JSON.parse(call.arguments).file_path
        await new Promise(resolve=>setTimeout(resolve,path==='slow.js'?80:5))
        return {results:[{callId:call.id,result:{content:[{type:'text',text:`${path}\n(End of file - total 1 lines)`}]}}]}
      }
    }
    registerWorkflow({tools})
    const raw=await registered.flow_read.execute({paths:['slow.js','fast.js'],progressive:true},{agent,callId:'host-stream-call'})
    finished=true
    const report=JSON.parse(raw)
    assert.equal(report.streamed,true);assert.equal(report.status,'done');assert.equal(report.total,2)
    assert.equal(report.remaining,0);assert.equal(report.cursor,undefined);assert.equal(report.continuation,undefined)
    assert.deepEqual(report.results.map(row=>row.path).sort(),['fast.js','slow.js'])
    assert.deepEqual(events.map(entry=>entry.event.item.path),['fast.js','slow.js'])
    assert.ok(events.every(entry=>entry.callId==='host-stream-call'&&entry.beforeResolve&&entry.event.type==='item'))
    assert.deepEqual(events.map(entry=>entry.event.remaining),[1,0])
  }finally{
    if(hadBridge)globalThis[HOST_STREAM_BRIDGE_KEY]=savedBridge
    else delete globalThis[HOST_STREAM_BRIDGE_KEY]
    configureHostConcurrency(previous)
  }
})
test('flow_read 直接读取 Ruby 和 PHP 主文件时自动返回本地静态依赖',async()=>{
 for(const [main,child,source] of [
  ['ruby_main.rb','ruby_item.rb',"require_relative 'ruby_item'"],
  ['php_main.php','php_item.php',"<?php require __DIR__ . '/php_item.php';"],
 ]){
  const registered={},seen=[]
  const tools={
   register(tool){registered[tool.name]=tool},
   async execute({calls}){
    return {results:await Promise.all(calls.map(async call=>{
     const path=JSON.parse(call.arguments).file_path
     seen.push(path)
     const text=path===main?source:'// dependency fixture'
     return {callId:call.id,result:{content:[{type:'text',text:`<path>${path}</path>\n<type>file</type>\n<content>\n1: ${text}\n(End of file - total 1 lines)\n</content>`}]}}
    }))}
   }
  }
  registerWorkflow({tools})
  const report=JSON.parse(await registered.flow_read.execute({paths:[main]},{agent:{}}))
  assert.deepEqual(seen,[main,child],main)
  assert.deepEqual(report.results.map(row=>row.path),[main,child],main)
  assert.equal(report.results[1].ok,true,main)
 }
})
test('flow_read 命中正文复用引用时仍按当前路径展开依赖',async()=>{
 const registered={},seen=[],agent={}
 const lines=["require_relative 'ruby_item'",...Array.from({length:10},(_,i)=>`# padding ${i} ${'x'.repeat(30)}`)]
 const mainText=`${lines.map((line,i)=>`${i+1}: ${line}`).join('\n')}\n(End of file - total ${lines.length} lines)`
 const tools={
  register(tool){registered[tool.name]=tool},
  async execute({calls}){
   return {results:await Promise.all(calls.map(async call=>{
    const path=JSON.parse(call.arguments).file_path
    seen.push(path)
    const content=path==='ruby_reuse.rb'?mainText:`1: // dependency fixture\n(End of file - total 1 lines)`
    return {callId:call.id,result:{content:[{type:'text',text:`<path>${path}</path>\n<type>file</type>\n<content>\n${content}\n</content>`}]}}
   }))}
  }
 }
 registerWorkflow({tools})
 const first=JSON.parse(await registered.flow_read.execute({paths:['ruby_reuse.rb']},{agent}))
 assert.equal(first.results[0].ok,true)
 assert.ok(seen.includes('ruby_item.rb'))
 begin(agent,1,true)
 seen.length=0
 const second=JSON.parse(await registered.flow_read.execute({paths:['ruby_reuse.rb']},{agent}))
 assert.equal(second.results[0].reuse,'ruby_reuse.rb')
 assert.deepEqual(seen,['ruby_reuse.rb','ruby_item.rb'])
 assert.ok(second.results.some(row=>row.path==='ruby_item.rb'&&row.ok))
})
test('追问保留文件、待验证状态和当前任务，压缩后摘要同步更新',async t=>{
  const {agent,h,step,tool,stats}=fixture(t)
  await step(1,'修复布局')
  await tool('edit',{file_path:'layout.css'})
  await tool('compress')
  await step(2)
  await tool('work_verify',{scope:'full'},'3 passed, 0 skipped',{exitCode:0})
  assert.match(h.context({agent}),/待验证次数":0/)
  await tool('write',{file_path:'header.css'})
  await step(1,'现在怎么样了？',2)
  assert.deepEqual((await stats()).task.files,['layout.css','header.css'])
  assert.equal((await stats()).pending,1)
  assert.equal((await stats()).task.turn,1)
})
test('不同任务的备注在自动恢复和显式加载时都隔离',async t=>{
  const {h,agent,step,tool,boot}=fixture(t)
  await step(1,'修复导出')
  await h.flow_progress({action:'save',note:'检查导出页面'},{agent})
  await step(1,'调整搜索框宽度',2)
  await tool('edit',{file_path:'search.css'})
  const r=boot()
  const text=contextText(await r.step(1,'继续',3))
  assert.match(text,/搜索框/)
  assert.doesNotMatch(text,/导出页面/)
  assert.doesNotMatch(await r.h.flow_progress({action:'load'},{agent}),/导出页面/)
})
test('同一路径 A B A 三次都返回最新正文',async t=>{
  const {tool,step}=fixture(t)
  let i=0
  for(const c of 'aba'){
    await step(++i)
    const out=await tool('read',{file_path:'a.txt'},`<path>a.txt</path>\n<type>file</type>\n<content>\n${c.repeat(400)}\n(End of file - total 1 lines)\n</content>`)
    assert.ok(out.content[0].text.includes(c.repeat(400)))
  }
})
test('多组测试汇总优先识别失败，部分跳过不抹除已通过组',()=>{
  const check=text=>verification({name:'pwsh',arguments:{command:'cargo test'}},{content:[{text}],value:{exitCode:0}})
  assert.equal(check('3 passed, 1 skipped'),'passed')
  assert.equal(check('4 passed; 0 failed\n0 passed; 0 failed'),'passed')
  assert.equal(check('4 passed; 0 failed\n0 passed; 1 failed'),'failed')
  assert.equal(check('0 passed; 2 skipped'),'unknown')
})

test('主记录损坏时从上一份检查点恢复，清除后不再读出旧状态',async t=>{
  const {step,tool,dir,boot,agent}=fixture(t)
  await step(1,'修复布局')
  await tool('edit',{file_path:'layout.css'})
  await tool('edit',{file_path:'nav.css'})
  const main=readdirSync(dir).find(f=>f.endsWith('.auto.json'))
  writeFileSync(join(dir,main),'{')
  const recovered=boot()
  assert.deepEqual((await recovered.stats()).task.files,['layout.css'])
  await recovered.j.flush(agent)
  assert.equal(JSON.parse(readFileSync(join(dir,main))).pending,1)
  await recovered.h.flow_progress({action:'clear',scope:'workspace'},{agent})
  assert.deepEqual(readdirSync(dir),[])
  assert.equal((await boot().stats()).pending,0)
})
test('剩余上下文较少时缩短批读正文并标注截断',async()=>{
  const agent={session:{requestContext:()=>({contextWindow:32000}),snapshotEvents:()=>[{type:'assistant/message',data:{usage:{totalTokens:30000}}}]}}
  const tools={async execute({calls}){return {results:calls.map(c=>({callId:c.id,result:{content:[{type:'text',text:'a'.repeat(4000)}]}}))}}}
  const result=JSON.parse(await batch(tools,{paths:['a','b']},{agent}))
  assert.ok(result.results.every(x=>x.text.length===800 && x.clipped))
})
test('重复失败只提示一次具体原因，成功后可以重新计数',async t=>{
  const {j,agent}=fixture(t)
  const run=(bad=true)=>j.record({name:'read',arguments:{file_path:'gone.txt'},agent},{isError:bad,error:{info:{code:'ENOENT'}},content:[]},true)
  await run()
  assert.match(await run(),/文件路径/)
  assert.equal(await run(),undefined)
  await run(false)
  assert.equal(await run(),undefined)
  assert.match(await run(),/文件路径/)
})

test('追问在只读、修改、测试成功三种状态下都不改变原始任务',async t=>{
  const {step,tool,stats}=fixture(t)
  await step(1,'排查布局')
  await tool('read',{file_path:'login.js'})
  await step(1,'还有什么问题呢',2)
  assert.equal((await stats()).task.turn,1)
  await tool('edit',{file_path:'login.js'})
  for(const question of ['刚才改了哪些文件？','有什么问题吗？','为什么还没好？']){
    await step(1,question,3)
    assert.equal((await stats()).pending,1)
  }
  await tool('pwsh',{command:'pytest'},'3 passed',{exitCode:0})
  await step(1,'还有什么问题呢',4)
  assert.equal((await stats()).task.check,'passed')
  assert.equal((await stats()).task.turn,1)
})
test('切换任务后不预读旧文件，恢复上个任务时正确找回备注与待验证记录',async t=>{
  const {agent,step,h,tool,stats,boot}=fixture(t)
  await step(1,'修复导出')
  await tool('edit',{file_path:'export.js'})
  await h.flow_progress({action:'save',note:'导出待检查'},{agent})
  await step(1,'新任务，修复搜索',2)
  await h.flow_progress({action:'save',note:'搜索待检查'},{agent})
  const r=boot()
  const res=await r.step(1,'回到上一个任务，继续',3)
  assert.equal(res.messages[0].content.length,1)
  const restored=contextText(res)
  assert.match(restored,/导出待检查/)
  assert.doesNotMatch(restored,/搜索待检查/)
  assert.equal((await r.stats()).pending,1)
  await r.step(1,'回到上一个任务',4)
  assert.match(await r.h.flow_progress({action:'load'},{agent}),/搜索待检查/)
})
test('不同任务之间不沿用文件焦点',async t=>{
  const {dir,agent}=fixture(t),hooks={},calls=[]
  const j=tracker(dir)
  install({on(k,v){hooks[k]=v},systemPrompt:{section(){}},tools:{register(){},async execute({calls:items}){
    calls.push(...items);return {results:items.map(c=>({callId:c.id,result:{content:[{type:'text',text:'abc'}]}}))}
  }}},j)
  let turn=0
  for(const text of ['分析 a.txt 和 b.txt','新任务，写一段产品文案','总结一下']){
    const messages=[{role:'user',source:{kind:'user'},content:[{type:'text',text}]}]
    await hooks['agent/pre-step']({agent,turn:++turn,step:1,messages},async()=>({kind:'enter',messages}))
  }
  await j.flush(agent)
  assert.equal(calls.length,2)
})
test('局部验证仅关联唯一匹配的文件，筛选器和未知范围不清除其他修改',async t=>{
  const {tool,stats}=fixture(t)
  for (const file_path of ['billing.js','search.js']) await tool('edit',{file_path})
  await tool('pwsh',{command:'node --test tests/search.test.js'},'1 passed',{exitCode:0})
  assert.equal((await stats()).pending,1)
  assert.deepEqual((await stats()).task.outstanding,['billing.js'])
  await tool('pwsh',{command:'pytest -k billing'},'1 passed',{exitCode:0})
  assert.equal((await stats()).pending,1)
  await tool('pwsh',{command:'pytest'},'3 passed',{exitCode:0})
  assert.equal((await stats()).pending,1)
  assert.equal((await stats()).task.scope,'unknown')
  await tool('pwsh',{command:'node --test billing.test.js'},'pass 2')
  assert.equal((await stats()).pending,0)
})
test('套件汇总、测试名称及全跳过不能充当通过数量',()=>{
  const check=text=>verification({name:'pwsh',arguments:{command:'npm test'}},{content:[{text}],value:{exitCode:0}})
  for(const text of ['Test Suites: 1 passed, 1 total\nTests: 1 skipped, 1 total','✔ renders 1 passed label\nℹ tests 0\nℹ pass 0\nℹ fail 0','Test Suites: 1 passed, 1 total']) assert.equal(check(text),'unknown')
  assert.equal(check('Tests: 5 passed (5)'),'passed')
})
test('多实例清除后旧实例不能把进度写回来，并行编辑在磁盘合并',async t=>{
  const {agent,h,tool,boot}=fixture(t)
  await tool('edit',{file_path:'deleted.js'})
  const other=boot()
  await other.stats()
  await h.flow_progress({action:'clear',scope:'workspace'},{agent})
  await other.tool('read',{file_path:'now.js'})
  await other.j.flush(agent)
  assert.deepEqual((await boot().stats()).task.files,[])
  const a=boot(),b=boot()
  await Promise.all([a.tool('edit',{file_path:'a.js'}),b.tool('edit',{file_path:'b.js'})])
  assert.deepEqual((await boot().stats()).task.files.sort(),['a.js','b.js'])
})
test('窗口耗尽时不触发自动扫描、读取或批读重试',async()=>{
  const agent={session:{requestContext:()=>({contextWindow:8192}),snapshotEvents:()=>[{type:'assistant/message',data:{usage:{totalTokens:8192}}}]}}
  let calls=0
  const tools={async execute(){calls++;throw Error('unexpected')}}
  for(const text of ['读取 a.txt','有什么区别']){
    const messages=[{role:'user',source:{kind:'user'},content:[{type:'text',text}]}]
    await prefetch(tools,{agent,messages},{kind:'enter',messages})
  }
  assert.equal(calls,0)
})

import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
test('两个独立进程各写入十条修改，记录均保留',async t=>{
  const {dir,stats}=fixture(t)
  const script=`import {tracker} from './tracker.js'
    const j=tracker(process.argv[1]),agent={session:{header:{id:'one'}}}
    for(let n=0;n<10;n++)await j.record({name:'edit',agent,arguments:{file_path:process.argv[2]+n+'.js'}},{content:[]},true)`
  await Promise.all(['a','b'].map(prefix=>promisify(execFile)(process.execPath,['--input-type=module','-e',script,dir,prefix],{cwd:new URL('.',import.meta.url)})))
  const m=await stats()
  assert.equal(m.pending,20)
  assert.equal(m.reminders,1)
  assert.equal(new Set(m.task.outstanding).size,20)
})
test('简单问答不留检查点，发生修改后升级为跟踪模式，支持按轮次和文件切换',async t=>{
  const {step,dir,tool,stats}=fixture(t)
  await step(1,'什么是缓存？')
  assert.equal((await stats()).mode,'light')
  assert.deepEqual(readdirSync(dir),[])
  await tool('edit',{file_path:'cache.js'})
  assert.equal((await stats()).mode,'tracked')
  await step(1,'新任务，修复搜索',2)
  await tool('edit',{file_path:'search.js'})
  await step(1,'新任务，写一段话',3)
  await step(1,'回到第1轮',4)
  assert.deepEqual((await stats()).task.files,['cache.js'])
  await step(1,'继续 search.js',5)
  assert.deepEqual((await stats()).task.files,['search.js'])
})

test('跳过、取消和未执行的测试不清掉待验证修改',async t=>{
  const {tool,stats}=fixture(t)
  await tool('edit',{file_path:'billing.js'})
  for(const output of ['3 passed, 1 skipped','ℹ pass 3\nℹ cancelled 1','Tests: 1 passed, 2 todo','ok pkg 0.12s [no tests to run]','3 passed examples are listed below']){
    await tool('pwsh',{command:'npm test'},output,{exitCode:0})
    assert.equal((await stats()).pending,1,output)
  }
})
test('验证支持零失败、真实失败及超长分隔符',()=>{
  const check=text=>verification({name:'bash',arguments:{command:'pytest'}},{content:[{text}],value:{exitCode:0}})
  assert.equal(check('Failed: 0, Passed: 5, Skipped: 0'),'passed')
  assert.equal(check('2 passed\nFAIL: 1'),'failed')
  assert.equal(check('='.repeat(50000)+' 4 passed in 1.2s ==='),'passed')
  assert.equal(check('='.repeat(50000)),'unknown')
})
test('旧任务的延迟编辑不污染新任务，恢复后可见',async t=>{
  const {step,tool,agent,h,boot}=fixture(t)
  await step(1,'排查导出')
  await tool('edit',{file_path:'first.js'})
  const exec={agent,name:'edit',arguments:{file_path:'late.js'}}
  await h['tools/pre-execute'](exec,async()=>({kind:'allow'}))
  const b=boot()
  await b.step(1,'新任务，处理搜索',2)
  await h['tools/post-execute'](exec,{content:[]},async()=>({kind:'accept'}))
  assert.deepEqual((await b.stats()).task.files,[])
  await b.step(1,'回到上一个任务',3)
  assert.deepEqual((await b.stats()).task.files,['first.js','late.js'])
})
test('追问、明确换任务和文件名边界',async t=>{
  const {step,tool,stats}=fixture(t)
  await step(1,'修复首页')
  await tool('edit',{file_path:'a.js'})
  await step(1,'请问刚才具体做了什么？',2)
  assert.equal((await stats()).task.turn,1)
  await step(1,'现在帮我修复另一个模块',3)
  assert.equal((await stats()).task.turn,3)
  await step(1,'继续 data.js',4)
  assert.equal((await stats()).task.turn,3)
})
test('速读遇到否定请求时不执行',()=>{
  assert.deepEqual(requestedFiles('速读 a.txt\n不要读取，只讨论格式'),[])
})
test('失败操作跨重启后可恢复，其他测试通过不掩盖读取失败',async t=>{
  const {agent,j,boot}=fixture(t)
  const exec={agent,name:'read',arguments:{file_path:'a.txt'}}
  await j.record(exec,{isError:true,content:[]},true)
  const b=boot()
  await b.tool('pwsh',{command:'pytest'},'2 passed')
  assert.equal((await b.stats()).task.lastError,'read')
  const c=boot()
  await c.tool('read',exec.arguments)
  assert.equal((await c.stats()).task.lastError,'')
})

test('进程异常退出留下的空锁可以自动恢复',async t=>{
  const {dir,tool,stats}=fixture(t)
  await tool('edit',{file_path:'a.js'})
  const lock=join(dir,readdirSync(dir).find(f=>f.endsWith('.auto.json'))+'.lock')
  writeFileSync(lock,'')
  utimesSync(lock,new Date(0),new Date(0))
  assert.equal((await stats()).pending,1)
})

test('运行测试期间发生的编辑仍待验证',async t=>{
  const {agent,h,step,tool,stats}=fixture(t)
  await step(1,'修改首页')
  await tool('edit',{file_path:'home.js'})
  const exec={agent,name:'pwsh',arguments:{command:'pytest'}}
  await h['tools/pre-execute'](exec,async()=>({kind:'allow'}))
  await tool('edit',{file_path:'other.js'})
  await h['tools/post-execute'](exec,{content:[{text:'2 passed'}]},async()=>({kind:'accept'}))
  assert.ok((await stats()).task.outstanding.includes('other.js'))
})
test('清除进度后晚到的操作不重新写入',async t=>{
  const {agent,h,step,tool,stats,dir}=fixture(t)
  await step(1,'修改首页')
  await tool('edit',{file_path:'home.js'})
  const exec={agent,name:'edit',arguments:{file_path:'late.js'}}
  await h['tools/pre-execute'](exec,async()=>({kind:'allow'}))
  await h.flow_progress({action:'clear',scope:'workspace'},{agent})
  await h['tools/post-execute'](exec,{content:[]},async()=>({kind:'accept'}))
  assert.equal((await stats()).pending,0)
  assert.deepEqual(readdirSync(dir),[])
})
test('跨重启追问带明确文件时同时保留历史和新正文',async t=>{
  const {agent,dir,step,tool}=fixture(t)
  await step(1,'修复文件')
  await tool('edit',{file_path:'home.js'})
  const hooks={},journal=tracker(dir)
  install({on(k,v){hooks[k]=v},systemPrompt:{section(){}},tools:{register(){},async execute({calls}){
    return {results:calls.map(c=>({callId:c.id,result:{content:[{type:'text',text:'fresh text'}]}}))}
  }}},journal)
  const messages=[{role:'user',source:{kind:'user'},content:[{type:'text',text:'检查 home.js'}]}]
  const result=await hooks['agent/pre-step']({agent,turn:2,step:1,messages},async()=>({kind:'enter',messages}))
  await journal.flush(agent)
  assert.match(contextText(result),/修复文件/)
  assert.match(contextText(result),/fresh text/)
  assert.equal(result.messages[0].content.length,1)
})

test('整批失败不标记成功，首轮小窗口不预读',async t=>{
  const {tool,stats,agent}=fixture(t)
  await tool('flow_read',{paths:['old.txt']},JSON.stringify({results:[{ok:false}]}))
  assert.equal((await stats()).failures,1)
  assert.deepEqual((await stats()).task.done,[])
  agent.session.requestContext=()=>({contextWindow:2048})
  const messages=[{role:'user',source:{kind:'user'},content:[{type:'text',text:'读取 a.txt，'+'内容'.repeat(100)}]}]
  let calls=0
  await prefetch({execute(){calls++}},{agent,messages},{kind:'enter',messages})
  assert.equal(calls,0)
})
test('历史任务数量有上限，切换后不会把已淘汰的旧结果写入当前任务',async t=>{
  const previous=process.env.DSH_FLOW_MAX_HISTORY
  process.env.DSH_FLOW_MAX_HISTORY='12'
  try{
    const {step,tool,h,agent,stats}=fixture(t)
    await step(1,'修改首页')
    await tool('edit',{file_path:'home.js'})
    const exec={agent,name:'edit',arguments:{file_path:'late.js'}}
    await h['tools/pre-execute'](exec,async()=>({kind:'allow'}))
    for(let n=2;n<=15;n++) await step(1,'新任务 '+n,n)
    await h['tools/post-execute'](exec,{content:[]},async()=>({kind:'accept'}))
    const state=await stats()
    assert.equal(state.archivedTasks,12)
    assert.equal(state.task.turn,15)
    assert.equal(state.pending,0)
  }finally{
    if(previous===undefined)delete process.env.DSH_FLOW_MAX_HISTORY
    else process.env.DSH_FLOW_MAX_HISTORY=previous
  }
})

test('否定指令在无路径推断和速读入口同样生效',async()=>{
  for (const text of ['不许检查这些文件','暂不分析目录里的文件','只看文件名，比较这两个文件','示例：检查这两个文件','速读 a.txt\n只看文件名']) {
    const messages=[{role:'user',source:{kind:'user'},content:[{type:'text',text}]}]
    let calls=0
    await prefetch({execute(){calls++}},{agent:{},messages,turn:1},{kind:'enter',messages})
    assert.equal(calls,0,text)
  }
})
test('同名文件跨目录时限定测试不能误清另一目录修改',async t=>{
  const {tool,stats}=fixture(t)
  await tool('edit',{file_path:'src/admin/home.js'})
  await tool('bash',{command:'node --test tests/shop/home.test.js'},'pass 1')
  assert.equal((await stats()).pending,1)
})

import {begin,encode,observe,predict,invalidate,memory,allocate} from './engine.js'
const mockRead=fn=>({async execute({calls}){return {results:await Promise.all(calls.map(async c=>({callId:c.id,result:{content:[{type:'text',text:await fn(JSON.parse(c.arguments))}]}})))}}})
const contextTexts=r=>r.messages.filter(m=>m.source?.kind==='dsh-flow')
const contextText=r=>contextTexts(r).flatMap(m=>m.content.filter(x=>x?.type==='text').map(x=>x.text)).join('\n')
const ask=(agent,text)=>{const messages=[{source:{kind:'user'},role:'user',content:[{type:'text',text}]}];return [{messages,agent},{kind:'enter',messages}]}
function runtimeCandidates(envName,name){
 const win=process.platform==='win32',exe=win?`${name}.exe`:name
 const candidates=[process.env[envName],exe]
 if(win){
  const program=join(homedir(),'AppData','Local','Programs')
  const app=name==='ruby'?'Ruby':'PHP'
  candidates.push(join(program,app,exe==='ruby.exe'?'bin':'',exe))
  candidates.push(join(homedir(),'scoop','apps',name,'current',...(name==='ruby'?['bin']:[]),exe))
  const drive=process.env.SystemDrive??'C:'
  const root=`${drive}\\`
  try{
   for(const entry of readdirSync(root,{withFileTypes:true})){
    if(!entry.isDirectory())continue
    if(name==='ruby'&&/^ruby.*$/i.test(entry.name))candidates.push(join(root,entry.name,'bin',exe))
    if(name==='php'&&/^php.*$/i.test(entry.name))candidates.push(join(root,entry.name,exe))
   }
  }catch{}
 }else{
  candidates.push(name==='ruby'?join(homedir(),'.rbenv','shims',exe):'/usr/local/bin/php')
 }
 return [...new Set(candidates.filter(Boolean))]
}
async function findRuntime(envName,name,args){
 for(const candidate of runtimeCandidates(envName,name)){
  if(candidate!==name&&!existsSync(candidate))continue
  try{await promisify(execFile)(candidate,args);return candidate}catch{}
 }
}
const end='\n(End of file - total 42 lines)'
const source=Array.from({length:42},(_,i)=>`${i+1}: const v${i} = ${i}`).join('\n')+end

test('显式 limit 的完整同文结果仍执行全局去重',async()=>{
 const text=`1: ${'same content '.repeat(24)}\n(End of file - total 1 lines)`
 const report=JSON.parse(await batch(mockRead(()=>text),{paths:['a.js','b.js'],limit:200},{agent:{}},16000))
 assert.equal(report.results[0].text,text)
 assert.equal(report.results[1].sameTextAs,'a.js')
})
test('批量长同文在上下文预算裁剪前折叠为引用',async()=>{
 const text=`1: ${'same content '.repeat(180)}\n(End of file - total 1 lines)`
 const report=JSON.parse(await batch(mockRead(()=>text),{paths:['qa01.js','qa09.js'],limit:200},{agent:{}},1600))
 assert.equal(report.results[0].path,'qa01.js')
 assert.equal(report.results[0].clipped,true)
 assert.equal(report.results[1].sameTextAs,'qa01.js')
 assert.equal(report.results[1].text,undefined)
})
test('连续 offset 页覆盖全文后建立基准并复用长文件副本',async()=>{
 const agent={},lines=Array.from({length:322},(_,i)=>`${i+1}: const row${i+1} = ${i+1}`)
 const tools=mockRead(({file_path,offset=1,limit=80})=>{
  const end=Math.min(offset+limit-1,lines.length)
  const body=lines.slice(offset-1,end).join('\n')
  return end===lines.length?`${body}\n(End of file - total ${lines.length} lines)`:
   `${body}\n(Showing lines ${offset}-${end} of ${lines.length}. Use offset=${end+1} to continue.)`
 })
 begin(agent,1,true)
 for(let offset=1;offset<=lines.length;offset+=40)
  await batch(tools,{paths:['paged.js'],offset,limit:40},{agent},20000)
 assert.equal(memory(agent).anchors.get('paged.js')?.text.endsWith(`(End of file - total ${lines.length} lines)`),true)
 begin(agent,2,true)
 const copy=JSON.parse(await completeRead(tools,{paths:['paged-copy.js']},{agent},60000))
 assert.equal(copy.results[0].reuse,'paged.js')
})
test('flow_read 复用超出默认预算的已交付分页全文，差异或脱敏时只返回预算内正文',async()=>{
 const registered={},agent={},reads=[]
 const lines=Array.from({length:322},(_,i)=>`${i+1}: // row ${i+1} ${'abcdefghij'.repeat(7)}`)
 const tools={register:tool=>{registered[tool.name]=tool},...mockRead(({file_path,offset=1,limit=80})=>{
  reads.push({file_path,offset})
  const end=Math.min(offset+limit-1,lines.length)
  const body=lines.slice(offset-1,end).map((line,i)=>{
   if(file_path==='changed.js'&&offset+i===230)return line.replace('abcdefghij','changed')
   if(file_path==='redacted.js'&&offset+i===280)return `280: const api_key = 'fake_secret_for_test_only_343'`
   return line
  }).join('\n')
  return end===lines.length?`${body}\n\n(End of file - total ${lines.length} lines)`:
   `${body}\n\n(Showing lines ${offset}-${end} of ${lines.length}. Use offset=${end+1} to continue.)`
 })}
 registerWorkflow({tools})
 let step=0
 const read=async args=>{begin(agent,++step);return JSON.parse(await registered.flow_read.execute(args,{agent})).results[0]}
 const base=await read({paths:['before-base.js']})
 assert.equal(base.clipped,true)
 assert.ok(base.text.length<=16000)
 assert.equal(memory(agent).anchors.has('before-base.js'),false)
 for(let offset=1;offset<=lines.length;offset+=40){
  const row=await read({paths:['paged.js'],offset,limit:40})
  assert.match(row.text,new RegExp(`^${offset}: `))
 }
 assert.ok(memory(agent).anchors.get('paged.js').text.length>16000)
 const copy=await read({paths:['paged-copy.js']})
 assert.equal(copy.reuse,'paged.js')
 assert.equal(copy.text,undefined)
 assert.equal(copy.clipped,false)
 for(const path of ['changed.js','redacted.js']){
  const row=await read({paths:[path]})
  if(path==='changed.js')assert.ok(reads.some(r=>r.file_path===path&&r.offset===row.nextLine))
  else assert.equal(reads.some(r=>r.file_path===path&&r.offset===row.nextLine),false)
  assert.equal(row.reuse,undefined)
  assert.equal(row.clipped,true)
  assert.equal(row.text,base.text)
  assert.equal(row.nextLine,base.nextLine)
  assert.equal(memory(agent).anchors.has(path),false)
 }
})
test('预算裁剪按完整行返回绝对下一行号',()=>{
 const row={path:'paged.js',ok:true,clipped:true,text:Array.from({length:200},(_,i)=>`${i+1}: ${'row '.repeat(8)}`).join('\n')}
 allocate([row],1200)
 const last=Number([...row.text.matchAll(/(?:^|\n)(\d+): /g)].at(-1)[1])
 assert.equal(row.resumeLine,last+1)
 assert.ok(!row.text.endsWith('row'))
})

test('只禁止写入仍可读，禁止读取优先',()=>{
  for(const s of ['读取 a.py，不要修改','分析 a.py 如何工作'])assert.deepEqual(requestedFiles(s),['a.py'])
  for(const s of ['读取 a.py，不要修改，不要读','读取 a.py，禁止访问','分析 a.py，别看内容'])assert.deepEqual(requestedFiles(s),[])
})
test('等价路径合并，空余额度优先给大文件',async()=>{
  const seen=[]
  const r=JSON.parse(await batch(mockRead(({file_path:p})=>{seen.push(p);return p==='a'?'x'.repeat(4400):p}),{paths:['a','./a','b','c','d','e','f','g']},{agent:{}}))
  assert.equal(seen.length,7);assert.equal(r.results[0].text.length,4400);assert.equal(r.results[0].clipped,false)
})
test('并发交叠只合并同一调度上下文，保留结果顺序',async()=>{
  const seen=[],tools=mockRead(({file_path:p})=>{seen.push(p);return p}),exec={agent:{},toolStep:{}}
  const [a,b]=await Promise.all([['a','b'],['b','c']].map(paths=>batch(tools,{paths},exec).then(JSON.parse)))
  assert.equal(seen.length,3);assert.equal(b.merged,1);assert.deepEqual(b.results.map(x=>x.text),['b','c'])
  await batch(tools,{paths:['a']},{...exec,toolStep:{}});assert.equal(seen.length,4)
})
test('指定函数的截断片段保留目标和偏移',async()=>{
  const a={},tools=mockRead(()=>('x'.repeat(7000)+'\nfunction login(){}\n'))
  const msg=contextText(await prefetch(tools,...ask(a,'分析 a.js 里的函数 login')))
  assert.match(msg,/function login/);assert.match(msg,/startChar/)
})
test('依赖按需预取，跳过敏感路径和目录外文件但保留普通配置文件',async()=>{
  const seen=[],tools=mockRead(({file_path:p})=>{seen.push(p);return `import './b.js'\nimport './config.js'\nimport './secrets.js'\nimport '../../c.js'`})
  await prefetch(tools,...ask({},'分析 src/a.js 的依赖'))
  assert.deepEqual(seen,['src/a.js','src/b.js','src/config.js'])
})
test('敏感分类只拦截明确凭据文件，不误伤 config/settings/env 命名的源码与模板',()=>{
  for(const p of ['src/config.ts','src/settings.js','env.js','src/auth/login.ts','src/tokens.ts','.env.example','credentials.example.json','config/settings/env'])
    assert.equal(isBlockedPath(p),false,p)
  for(const p of ['.env','config/.env.local','keys/server.pem','deploy/id_rsa','docs/secrets.js','config/credentials.json','.aws/credentials','service-account-prod.json','terraform.tfstate','.npmrc','src/passwords.json'])
    assert.equal(isBlockedPath(p),true,p)
})
test('任意命名文件中的密钥内容在输出前脱敏，普通配置内容保持原样',async()=>{
  const normal='export const settings = { theme: "dark", retries: 3 }\n'
  const leak='export const value = 1\nconst apiKey = "sk-live-1234567890abcdef"\nconst db = "postgres://user:topsecret@db/app"\n'
  assert.equal(containsSecretContent(normal),false)
  assert.equal(containsSecretContent(leak),true)
  const clean=sanitizeContent(leak)
  assert.doesNotMatch(clean,/sk-live-1234567890abcdef|topsecret/)
  assert.match(clean,/\[敏感内容已脱敏\]/)
  const configTools=mockRead(({file_path:p})=>p==='config/settings.json'?normal:leak)
  const configResult=JSON.parse(await batch(configTools,{paths:['config/settings.json']},{}))
  assert.equal(configResult.results[0].ok,true)
  assert.equal(configResult.results[0].redacted,undefined)
  assert.match(configResult.results[0].text,/theme: "dark"/)
  const leakResult=JSON.parse(await batch(mockRead(()=>leak),{paths:['src/anything-data.txt']},{}))
  assert.equal(leakResult.results[0].redacted,true)
  assert.doesNotMatch(leakResult.results[0].text,/sk-live-1234567890abcdef|topsecret/)
  const prefetched=await prefetch(mockRead(()=>leak),...ask({},'分析 src/anything-data.txt'))
  assert.doesNotMatch(contextText(prefetched),/sk-live-1234567890abcdef/)
})
test('批读跳过明确凭据文件而不追求底层读取，普通配置文件仍可读取',async()=>{
  const seen=[],result=JSON.parse(await batch(mockRead(({file_path:p})=>{seen.push(p);return 'theme=dark'}),
    {paths:['config/settings.json','.env','keys/server.pem']},{}))
  assert.deepEqual(seen,['config/settings.json'])
  assert.equal(result.results[0].ok,true)
  assert.equal(result.results[1].ok,false)
  assert.equal(result.results[1].sensitive,true)
  assert.equal(result.results[2].sensitive,true)
})
test('运行时追踪保留普通 config/settings 文件并过滤无关键词凭据文件',()=>{
  assert.equal(normalizeTracePath('/repo','/repo/src/config.ts'),'src/config.ts')
  assert.equal(normalizeTracePath('/repo','/repo/src/settings.json'),'src/settings.json')
  assert.equal(normalizeTracePath('/repo','/repo/.env.example'),undefined)
  assert.equal(normalizeTracePath('/repo','/repo/config/credentials.json'),undefined)
  assert.equal(normalizeTracePath('/repo','/repo/deploy/id_rsa'),undefined)
})
test('显式请求允许普通配置文件但拒绝真正凭据文件',()=>{
  assert.deepEqual(requestedFiles('分析 config/settings.json 和 env.js'),['config/settings.json','env.js'])
  assert.deepEqual(requestedFiles('分析 .env 和 config/settings.json'),['config/settings.json'])
  assert.deepEqual(requestedFiles('分析 credentials.json 和 config/settings.json'),[])
})
test('访问序列学习限定在当前任务',()=>{
  const a={};for(const p of ['a.js','b.js','a.js','b.js'])observe(a,p,'')
  assert.deepEqual(predict(a,['a.js'],'分析关联文件'),['b.js']);invalidate(a,true)
  assert.deepEqual(predict(a,['a.js'],'分析关联文件'),[])
})
test('切换任务后撤销迟到的预取',async()=>{
  const a={},args=ask(a,'读取 a.js')
  const r=await prefetch(mockRead(()=>{invalidate(a,true);return source}),...args)
  assert.equal(r,args[1]);assert.equal(memory(a).anchors.size,0)
})
test('分块增量可无损重建，压缩后重新提供正文',()=>{
  const a={};begin(a,1,true);encode(a,'file',source);begin(a,2)
  const next=source.replace('v13','changed').replace('v21','revised')
  const delta=encode(a,'file',next)
  assert.equal(delta.parts.map(x=>typeof x==='string'?x:source.split('\n').slice(x.lines[0]-1,x.lines[1]).join('\n')).join('\n'),next)
  invalidate(a);assert.equal(encode(a,'file',next),undefined)
})
test('预取和原生读取共享正文索引，指定 offset 强制返回',async t=>{
  const {agent,tool,step}=fixture(t);await step(1,'处理数据');await prefetch(mockRead(()=>source),...ask(agent,'读取 a.js'));await step(2)
  const body=`<path>a.js</path>\n<type>file</type>\n<content>\n${source}\n</content>`
  assert.match((await tool('read',{file_path:'a.js'},body)).content[0].text,/复用/)
  assert.match((await tool('read',{file_path:'a.js',offset:1},body)).content[0].text,/v13/)
})
test('多目标按文件恢复并保留未验收事项',async t=>{
  const {step,tool,boot,stats}=fixture(t);await step(1,'修改 a.js、b.js，然后测试');await tool('edit',{file_path:'a.js'})
  await tool('bash',{command:'node --test a.test.js'},'pass 3')
  assert.match((await stats()).checklist[0].status,/关联测试/)
  const b=boot();await b.step(1,'继续',2);const items=(await b.stats()).checklist
  assert.equal(items.length,3);assert.deepEqual(items[2].dependsOn,[1,2]);assert.equal(items[1].status,'待核对')
})
test('交替重复操作也触发停滞提醒',async t=>{
  const {tool,stats}=fixture(t);for(const p of 'ababab')await tool('read',{file_path:p})
  assert.equal((await stats()).stalls,1)
})
test('同名跨语言和多个目标不推断覆盖',async t=>{
  const {tool,stats}=fixture(t);await tool('edit',{file_path:'app.js'})
  for(const command of ['pytest test_app.py','node --test app.test.js other.test.js','node --test app.js']){
    await tool('bash',{command},'pass 1');assert.equal((await stats()).pending,1)
  }
})
test('指定行号从附近预取，要求重取时不返回相同内容引用',async()=>{
  const offsets=[],tools=mockRead(({offset})=>{offsets.push(offset);return source})
  const agent={};await prefetch(tools,...ask(agent,'检查 a.js 第 880 行'))
  const result=JSON.parse(await batch(tools,{paths:['a.js','b.js'],offset:1},{agent}))
  assert.deepEqual(offsets,[860,1,1]);assert.ok(result.results.every(x=>x.text===source))
})
test('不输入读取指令或文件名也能按标识符和自然提问自动预取',async()=>{
  const reads=[],greps=[]
  const tools={async execute({calls}){
    return {results:calls.map(c=>{
      const args=JSON.parse(c.arguments)
      if(c.name==='grep'){
        greps.push(args.pattern)
        return {callId:c.id,result:{value:{matches:[{path:'calc.js',lineNumber:1,line:'export function cartTotal(){}'}]}}}
      }
      if(c.name==='glob')return {callId:c.id,result:{value:{paths:['calc.js']}}}
      reads.push(args.file_path)
      return {callId:c.id,result:{content:[{type:'text',text:source}]}}
    })}
  }}
  const agent={}
  const result=await prefetch(tools,...ask(agent,'cartTotal 是怎么实现的？'))
  assert.deepEqual(greps,['\\bcartTotal\\b'])
  assert.deepEqual(reads,['calc.js'])
  assert.match(contextText(result),/const v0/)
  reads.length=0
  await prefetch(tools,...ask(agent,'写一首关于秋天的短诗'))
  assert.deepEqual(reads,[])
})
test('自然提问无需修复命令前缀也会按页面关键词预取唯一文件',async()=>{
  const reads=[];const paths=['src/LoginPage.tsx']
  const tools={async execute({calls}){
    return {results:calls.map(c=>{
      const args=JSON.parse(c.arguments)
      if(c.name==='glob')return {callId:c.id,result:{value:{paths}}}
      if(c.name==='read'){
        reads.push(args.file_path)
        return {callId:c.id,result:{content:[{type:'text',text:source}]}}
      }
      return {callId:c.id,result:{value:{paths:[]}}}
    })}
  }}
  await prefetch(tools,...ask({},'登录页面为什么点击没反应'))
  assert.deepEqual(reads,['src/LoginPage.tsx'])
})
test('小型根目录项目按问题意图自动预取根源码文件',async()=>{
  const reads=[]
  const tools={async execute({calls}){
    return {results:calls.map(c=>{
      const args=JSON.parse(c.arguments)
      if(c.name==='glob')return {callId:c.id,result:{value:{paths:['math.js','calc.js','calc.test.js']}}}
      if(c.name==='read'){
        reads.push(args.file_path)
        return {callId:c.id,result:{content:[{type:'text',text:source}]}}
      }
      return {callId:c.id,result:{value:{matches:[]}}}
    })}
  }}
  await prefetch(tools,...ask({},'这个项目为什么测试失败'))
  assert.deepEqual(reads,['math.js','calc.js','calc.test.js'])
})
test('无路径修复任务只预取唯一匹配，歧义和否定都跳过',async()=>{
  for(const paths of [['src/LoginPage.tsx'],['admin/login.js','shop/login.js']]){
    const reads=[];const tools={async execute({calls}){return {results:calls.map(c=>{if(c.name==='read')reads.push(JSON.parse(c.arguments).file_path);return {callId:c.id,result:{value:{paths},content:[{type:'text',text:source}]}}})}}}
    await prefetch(tools,...ask({},'修复登录页面点击按钮没有反应的问题'))
    await prefetch(tools,...ask({},'检查登录页面，别打开文件'))
    assert.deepEqual(reads,paths.length===1?paths:[])
  }
})
test('增量变化后回退到原文不误指最近的修改版',()=>{
  const a={};begin(a,1,true);encode(a,'a',source);begin(a,2);assert.ok(encode(a,'a',source.replace('v12','new')).parts)
  begin(a,3);assert.equal(encode(a,'a',source),undefined)
})
test('部分区间可按相同原始行恢复',()=>{
  const a={},lines=source.split('\n');begin(a,1,true);encode(a,'a',lines.slice(0,35).join('\n'),{partial:true});begin(a,2)
  const d=encode(a,'a',lines.slice(5,40).join('\n'),{partial:true});assert.deepEqual(d.parts[0].lines,[6,35])
})
test('不同的取消信号不合并读取',async()=>{
  const agent={},toolStep={};let n=0;const tools=mockRead(()=>String(++n))
  await Promise.all([1,2].map(()=>batch(tools,{paths:['x']},{agent,toolStep,signal:new AbortController().signal})))
  assert.equal(n,2)
})
test('限制输出格式不限制依赖预取，注释不引发额外读取',async()=>{
  const paths=[],tools=mockRead(({file_path:p})=>{paths.push(p);return `1: import './view.js'\n2: // import './fake.js'`})
  await prefetch(tools,...ask({},'分析 src/LoginPage.tsx 的依赖，只输出两个值。'))
  assert.deepEqual(paths,['src/LoginPage.tsx','src/view.js'])
})
test('Python 相对依赖按目录解析',async()=>{
  const paths=[];await prefetch(mockRead(({file_path:p})=>{paths.push(p);return '1: from .utils import calc'}),...ask({},'分析 src/main.py 的依赖'))
  assert.deepEqual(paths,['src/main.py','src/utils.py'])
})
test('多行 JS 导入与 Python from-dot 导入纳入递归依赖',async()=>{
  for(const [source,body,expected] of [
    ['src/main.ts',"import {\n  calculate\n} from './math.js'\nexport {format} from '../shared/format.js'",['src/main.ts','src/math.js','shared/format.js']],
    ['src/pkg/main.py','from . import helpers\nfrom ..shared import format',['src/pkg/main.py','src/pkg/helpers.py','src/shared.py']]
  ]){
    const paths=[],tools=mockRead(({file_path:p})=>{paths.push(p);return p===source?body:'ok'})
    await prefetch(tools,...ask({},`分析 ${source} 的依赖`))
    assert.deepEqual(paths,expected)
  }
})
test('JS 导入扫描忽略注释和模板字符串中的伪代码',async()=>{
  const paths=[],body="const example = `\nimport './fake.js'\n`\n// import './comment.js'\nimport './real.js'"
  await prefetch(mockRead(({file_path:p})=>{paths.push(p);return p==='a.js'?body:'ok'}),...ask({},'分析 a.js 的依赖'))
  assert.deepEqual(paths,['a.js','real.js'])
})
test('TypeScript tsconfig paths 别名可安全解析为项目内文件',async()=>{
  const paths=[],tools={async execute({calls}){
    return {results:calls.map(c=>{
      const args=JSON.parse(c.arguments)
      if(c.name==='glob')return {callId:c.id,result:{value:{paths:args.pattern.includes('src/lib/value')?['src/lib/value.ts']:[]}}}
      paths.push(args.file_path)
      const text=args.file_path==='a.ts'?"import { value } from '@/lib/value'"+end:
        args.file_path==='tsconfig.json'?'{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}'+end:'export const value=1'+end
      return {callId:c.id,result:{content:[{type:'text',text}]}}
    })}
  }}
  await prefetch(tools,...ask({},'分析 a.ts 的依赖'))
  assert.deepEqual(paths,['a.ts','tsconfig.json','go.mod','src/lib/value.ts'])
})
test('Go module 导入解析到工作区内对应的多个源文件',async()=>{
  const reads=[]
  const tools={async execute({calls}){return {results:calls.map(c=>{
    const args=JSON.parse(c.arguments)
    if(c.name==='glob')return {callId:c.id,result:{value:{paths:args.pattern.startsWith('{internal/helper.')?['internal/helper/a.go','internal/helper/b.go']:[]}}}
    reads.push(args.file_path)
    const text=args.file_path==='main.go'?'import "example.com/demo/internal/helper"\n(End of file - total 1 lines)':
      args.file_path==='go.mod'?'module example.com/demo\n(End of file - total 1 lines)':
      args.file_path.endsWith('.go')?'package helper\n(End of file - total 1 lines)':''
    return {callId:c.id,result:{content:[{type:'text',text}]}}
  })}}
  }
  await prefetch(tools,...ask({},'分析 main.go 的依赖'))
  assert.ok(reads.includes('internal/helper/a.go'));assert.ok(reads.includes('internal/helper/b.go'))
})
test('安全解析回退一级的 JS 与 Python 导入，拒绝越出工作区的路径',async()=>{
 for(const [source,body,expected] of [
  ['src/pkg/main.ts',"import '../shared.js'\nimport '../../../secrets.js'",['src/pkg/main.ts','src/shared.js']],
  ['src/pkg/main.py','from ..utils import calc',['src/pkg/main.py','src/utils.py']],
  ['main.js',"import '../../outside.js'",['main.js']]
 ]){
  const paths=[],tools=mockRead(({file_path:p})=>{paths.push(p);return p===source?body:'ok'})
  await prefetch(tools,...ask({},`分析 ${source} 的依赖`))
  assert.deepEqual(paths,expected)
 }
})
test('补丁里的每个文件独立跟踪，局部测试只消除一个',async t=>{
  const {step,tool,stats}=fixture(t);await step(1,'修改 one.js、two.js 并测试')
  await tool('apply_patch',{patch:'*** Begin Patch\n*** Update File: one.js\n*** Add File: two.js\n*** End Patch'})
  assert.equal((await stats()).pending,2);await tool('bash',{command:'node --test one.test.js'},'pass 1')
  assert.deepEqual((await stats()).task.outstanding,['two.js'])
})
test('搜索输出完全相同才复用，搜索内容变化重新展示',async t=>{
  const {step,tool}=fixture(t);await step(1,'排查问题');await tool('grep',{pattern:'find'},source);await step(2)
  assert.match((await tool('grep',{pattern:'find'},source)).content[0].text,/复用/)
  assert.equal((await tool('grep',{pattern:'find'},source+'changed')).content,undefined)
})
test('项目历史只调整已声明依赖顺序，跨项目保持隔离',()=>{
  const make=cwd=>({session:{header:{cwd}}});const a=make('projectA')
  for(const p of ['a.js','last.js','a.js','unrelated.js'])observe(a,p,'')
  for(const [cwd,first] of [['projectA','last.js'],['projectB','first.js']]){
    const b=make(cwd);observe(b,'a.js',"import './first.js'\nimport './last.js'",false)
    const paths=predict(b,['a.js'],'查看依赖');assert.equal(paths[0],first);assert.ok(!paths.includes('unrelated.js'))
  }
})
test('随机长短文件重分配不超出预算且不丢可容纳的正文',async()=>{
  let seed=70
  for(let i=0;i<120;i++){
    const length=()=>((seed=seed*16807%2147483647)%6800)+1
    const sizes=Array.from({length:1+i%8},length),budget=length()+5000
    const rows=JSON.parse(await batch(mockRead(({file_path})=>'x'.repeat(sizes[+file_path])),{paths:sizes.map((_,j)=>String(j))},{agent:{}},budget)).results
    assert.equal(rows.reduce((sum,r)=>sum+r.text.length,0),Math.min(budget,sizes.reduce((sum,n)=>sum+Math.min(5000,n),0)))
  }
})
test('同一批次近似文件增量去重且指定 limit 时可强制获得全文',async()=>{
  const tools=mockRead(({file_path})=>source.replace('v12',file_path)),agent={}
  for(const limit of [undefined,100]){
    const r=JSON.parse(await batch(tools,{paths:['a.js','b.js'],limit},{agent}))
    if(limit)assert.ok(r.results[1].text.includes('b.js'))
    else {assert.equal(r.results[1].base,'a.js');assert.ok(r.charsRemoved>300)}
  }
})
test('没有实际压缩时不调用 token meter',async()=>{
  let calls=0
  configureTokenMeter({estimateMessage(){calls++;return 1}})
  try{
    const report=JSON.parse(await batch(mockRead(()=> 'short text'),{paths:['a.txt']},{agent:{}}))
    assert.equal(report.charsRemoved,0)
    assert.equal(calls,0)
  }finally{configureTokenMeter(undefined)}
})
test('完整 flow_read 首次建立 anchor，后续完整读取返回 reuse',async()=>{
  const agent={},tools=mockRead(()=>source)
  begin(agent,1,true)
  const first=JSON.parse(await completeRead(tools,{paths:['a.js']},{agent},16000))
  assert.equal(first.results[0].text,source)
  begin(agent,2)
  const second=JSON.parse(await completeRead(tools,{paths:['a.js']},{agent},16000))
  assert.equal(second.results[0].reuse,'a.js')
  assert.ok(second.charsRemoved>0)
})
test('正文 hash 索引支持跨路径复用并随 anchor 清理',()=>{
  const agent={},text=source
  begin(agent,1,true);assert.equal(encode(agent,'A.js',text),undefined)
  begin(agent,2);assert.equal(encode(agent,'B.js',text).reuse,'A.js')
  invalidate(agent)
  assert.equal(memory(agent).anchorHashes.size,0)
})
test('完整文件仅一行变化时直接给出准确行号和前后值',()=>{
  const a={};begin(a,1,true);encode(a,'a.txt',source);begin(a,2)
  const d=encode(a,'b.txt',source.replace('v35','other'))
  assert.deepEqual(d.changes,[{line:36,before:'36: const v35 = 35',after:'36: const other = 35'}])
})

import {learn,persist,schedule} from './adaptive.js'
import {sections} from './engine.js'
import {startTurn,review} from './review.js'
test('多层导入去环且排除敏感文件',async()=>{
 const paths=[],graph={'a.js':"import './b.js'",'b.js':"import './a.js'\nimport './c.js'\nimport './secrets.js'",'c.js':"import './d.js'",'d.js':'done'}
 await prefetch(mockRead(({file_path:p})=>{paths.push(p);return graph[p]}),...ask({},'分析 a.js 的依赖'))
 assert.deepEqual(paths,['a.js','b.js','c.js','d.js'])
})
test('依赖队列有空位时高优先级先于预测文件',async()=>{
 const a={},gate=Promise.withResolvers(),order=[]
 const jobs=[schedule(a,1,1,null,()=>gate.promise),schedule(a,1,3,null,()=>order.push(3)),schedule(a,1,0,null,()=>order.push(0))]
 gate.resolve();await Promise.all(jobs);assert.deepEqual(order,[0,3])
})
test('低并发重试不会堵住仍可运行的普通读取',async()=>{
 const a={},gate=Promise.withResolvers(),order=[]
 const running=schedule(a,8,0,null,()=>gate.promise)
 await Promise.resolve()
 const retry=schedule(a,1,0,null,async()=>{order.push('retry')})
 const normal=schedule(a,8,3,null,async()=>{order.push('normal')})
 await Promise.resolve()
 assert.deepEqual(order,['normal'])
 gate.resolve();await Promise.all([running,retry,normal])
 assert.deepEqual(order,['normal','retry'])
})
test('并发流水线快项提前返回，最终结果保留输入顺序',async()=>{
 const agent={},gate=Promise.withResolvers(),seen=[]
 const r=await batch(mockRead(async({file_path:p})=>{if(p==='slow')await gate.promise;return p}),{paths:['slow','fast']},{agent,toolStep:{},onRead(c){seen.push(JSON.parse(c.arguments).file_path);gate.resolve()}})
 assert.deepEqual(seen,['fast','slow']);assert.deepEqual(JSON.parse(r).results.map(r=>r.text),['slow','fast'])
})
test('按 DSH 页脚继续查找大型文件中的函数',async()=>{
 const offsets=[];const tools=mockRead(({offset=1})=>{offsets.push(offset);return offset===401?'471: function finalValue() {return 92461}'+end:`${Array.from({length:200},(_,i)=>`${offset+i}: abc`).join('\n')}\n(Showing lines ${offset}-${offset+199} of 540. Use offset=${offset+200} to continue.)`})
 const r=await prefetch(tools,...ask({},'分析 huge.js 的函数 finalValue'))
 assert.deepEqual(offsets,[1,201,401]);assert.match(contextText(r),/92461/)
})
test('完整读取大型文件按上下文预算分页并合并全部可读片段',async()=>{
 const offsets=[],agent={},tools=mockRead(({offset=1})=>{
  offsets.push(offset);const endLine=Math.min(offset+199,2000)
  return Array.from({length:endLine-offset+1},(_,i)=>`${offset+i}: x`).join('\n')+
   (endLine===2000?'\n(End of file - total 2000 lines)':`\n(Showing lines ${offset}-${endLine} of 2000. Use offset=${endLine+1} to continue.)`)
 })
 const result=await prefetch(tools,...ask(agent,'读取 huge.js 全文'))
 const report=contextText(result)
 assert.ok(offsets.length>6,`expected >6 pages, got ${offsets.length}`)
 assert.match(report,/2000: x/)
 assert.match(report,/End of file - total 2000 lines/)
})
test('普通分析请求遇到截断的大型文件也会在预算内自动续读',async()=>{
 const offsets=[],agent={},tools=mockRead(({offset=1})=>{
  offsets.push(offset);const end=Math.min(offset+59,180)
  return Array.from({length:end-offset+1},(_,i)=>`${offset+i}: value`).join('\n')+
   (end===180?'\n(End of file - total 180 lines)':`\n(Showing lines ${offset}-${end} of 180. Use offset=${end+1} to continue.)`)
 })
 const result=await prefetch(tools,...ask(agent,'分析 huge.js'))
 const report=contextText(result)
 assert.deepEqual(offsets,[1,61,121]);assert.match(report,/180: value/)
})
test('flow_read 单文件默认在预算内自动续读并保留截断状态',async()=>{
 const offsets=[],tools=mockRead(({offset=1})=>{
  offsets.push(offset);const end=Math.min(offset+59,180)
  return Array.from({length:end-offset+1},(_,i)=>`${offset+i}: value`).join('\n')+
   (end===180?'\n(End of file - total 180 lines)':`\n(Showing lines ${offset}-${end} of 180. Use offset=${end+1} to continue.)`)
 })
 const report=JSON.parse(await completeRead(tools,{paths:['huge.js']},{agent:{}},16000))
 assert.deepEqual(offsets,[1,61,121]);assert.equal(report.results[0].clipped,false)
 assert.match(report.results[0].text,/180: value/)
})
test('分页续读依据实际末行校正跳号页脚并继续到 EOF',async()=>{
 const offsets=[],tools=mockRead(({offset=1})=>{
  offsets.push(offset)
  const end=Math.min(offset+4,10)
  const body=Array.from({length:end-offset+1},(_,i)=>`${offset+i}: row ${offset+i}`).join('\n')
  return end===10?`${body}\n(End of file - total 10 lines)`:
   `${body}\n(Showing lines ${offset}-${end} of 10. Use offset=${end+5} to continue.)`
 })
 const report=JSON.parse(await completeRead(tools,{paths:['paged.js']},{agent:{}},16000))
 assert.deepEqual(offsets,[1,6])
 assert.equal(report.results[0].clipped,false)
 for(let line=1;line<=10;line++)assert.match(report.results[0].text,new RegExp(`(?:^|\\n)${line}: row ${line}(?:\\n|$)`))
})
test('截断页缺少续读页脚时从实际最后一行生成续读位置',async()=>{
 const report=JSON.parse(await batch(mockRead(()=>`251: row\n(Truncated)`),{paths:['paged.js'],offset:251,limit:80},{agent:{}},16000))
 assert.equal(report.results[0].clipped,true)
 assert.equal(report.results[0].nextLine,252)
 assert.equal(report.results[0].resumeLine,252)
})
test('多文件渐进读取先返回已经完成的文件，后续游标保持完成顺序',async t=>{
 const oldEnv=process.env.DSH_FLOW_HOST_SINGLE_CALL;process.env.DSH_FLOW_HOST_SINGLE_CALL='0';t.after(()=>{if(oldEnv===undefined)delete process.env.DSH_FLOW_HOST_SINGLE_CALL;else process.env.DSH_FLOW_HOST_SINGLE_CALL=oldEnv})
 const registered={},agent={}
 const tools={
  register:tool=>{registered[tool.name]=tool},
  async execute({calls:[call]}){
   const path=JSON.parse(call.arguments).file_path
   await new Promise(resolve=>setTimeout(resolve,path==='slow.js'?90:path==='mid.js'?40:5))
   return {results:[{callId:call.id,result:{content:[{type:'text',text:`${path}\n(End of file - total 1 lines)`}]}}]}
  }
 }
 registerWorkflow({tools})
 const first=JSON.parse(await registered.flow_read.execute({paths:['slow.js','fast.js','mid.js'],progressive:true},{agent}))
 assert.equal(first.status,'ready');assert.equal(first.results[0].path,'fast.js');assert.equal(first.remaining,2)
 assert.deepEqual(first.continuation,{tool:'flow_read_next',arguments:{cursor:first.cursor},remaining:2,expiresAt:first.continuation.expiresAt})
 await new Promise(resolve=>setTimeout(resolve,140))
 const second=JSON.parse(await registered.flow_read_next.execute({cursor:first.cursor},{agent}))
 assert.equal(second.results[0].path,'mid.js');assert.equal(second.remaining,1);assert.equal(second.continuation.remaining,1)
 const third=JSON.parse(await registered.flow_read_next.execute({cursor:first.cursor},{agent}))
 assert.equal(third.results[0].path,'slow.js');assert.equal(third.remaining,0);assert.equal(third.continuation,undefined)
 const done=JSON.parse(await registered.flow_read_next.execute({cursor:first.cursor},{agent}))
 assert.equal(done.status,'done')
})
test('渐进读取首次调用取消及显式清理会立即中止后台读取',async t=>{
 const oldEnv=process.env.DSH_FLOW_HOST_SINGLE_CALL;process.env.DSH_FLOW_HOST_SINGLE_CALL='0';t.after(()=>{if(oldEnv===undefined)delete process.env.DSH_FLOW_HOST_SINGLE_CALL;else process.env.DSH_FLOW_HOST_SINGLE_CALL=oldEnv})
 for(const scenario of ['cancel','reset']){
  const registered={},agent={},controller=new AbortController(),aborted=[]
  const tools={
   register:tool=>{registered[tool.name]=tool},
   execute({calls:[call],signal}){
    return new Promise((resolve,reject)=>{
     const timer=setTimeout(()=>resolve({results:[{callId:call.id,result:{content:[{type:'text',text:'ok\n(End of file - total 1 lines)'}]}}]}),300)
     signal?.addEventListener('abort',()=>{clearTimeout(timer);aborted.push(call.id);reject(new Error('aborted'))},{once:true})
    })
   }
  }
  registerWorkflow({tools})
  const call=registered.flow_read.execute({paths:['slow.js'],progressive:true},{agent,signal:controller.signal})
  if(scenario==='cancel')setTimeout(()=>controller.abort(),10)
  else setTimeout(()=>resetReadCursors(agent),10)
  const result=JSON.parse(await call)
  await new Promise(resolve=>setTimeout(resolve,10))
  assert.equal(result.status,scenario==='cancel'?'cancelled':'cleared')
  assert.ok(aborted.length>=1)
 }
})
test('flowReadStream 逐个产出完整文件结果供宿主流式接口消费',async()=>{
 const agent={},tools={
  async execute({calls:[call]}){const path=JSON.parse(call.arguments).file_path;await new Promise(r=>setTimeout(r,path==='slow.js'?40:5));return {results:[{callId:call.id,result:{content:[{type:'text',text:`${path}\n(End of file - total 1 lines)`}]}}]}}
 }
 const events=[]
 for await(const event of flowReadStream(tools,{paths:['slow.js','fast.js']},{agent},undefined,undefined))events.push(event)
 assert.deepEqual(events.map(event=>event.type),[ 'start','item','item'])
 assert.deepEqual(events.filter(event=>event.type==='item').map(event=>event.result.path).sort(),['fast.js','slow.js'])
})
test('渐进游标元数据写入检查点并可在新实例恢复未交付文件',async t=>{
 const oldEnv=process.env.DSH_FLOW_HOST_SINGLE_CALL;process.env.DSH_FLOW_HOST_SINGLE_CALL='0';t.after(()=>{if(oldEnv===undefined)delete process.env.DSH_FLOW_HOST_SINGLE_CALL;else process.env.DSH_FLOW_HOST_SINGLE_CALL=oldEnv})
 const dir=mkdtempSync(join(tmpdir(),'flow-cursor-'));t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const handlers1={},tools={register(tool){handlers1[tool.name]=tool},async execute({calls:[call]}){const path=JSON.parse(call.arguments).file_path;await new Promise(r=>setTimeout(r,path==='slow.js'?80:2));return {results:[{callId:call.id,result:{content:[{type:'text',text:`${path}\n(End of file - total 1 lines)`}]}}]}}}
 registerWorkflow({tools},{dir})
 const oldAgent={session:{header:{id:'cursor-session'}}}
 const first=JSON.parse(await handlers1.flow_read.execute({paths:['fast.js','slow.js'],progressive:true},{agent:oldAgent}))
 assert.equal(first.results[0].path,'fast.js')
 const newTools={register(){},execute:tools.execute}
 const handlers={};newTools.register=tool=>{handlers[tool.name]=tool}
 registerWorkflow({tools:newTools},{dir})
 const newAgent={session:{header:{id:'cursor-session'}}}
 const next=JSON.parse(await handlers.flow_read_next.execute({cursor:first.cursor},{agent:newAgent}))
 assert.equal(next.results[0].path,'slow.js')
})
test('渐进游标只在正文基准已交付后引用重复文件',async t=>{
  const oldEnv=process.env.DSH_FLOW_HOST_SINGLE_CALL;process.env.DSH_FLOW_HOST_SINGLE_CALL='0';t.after(()=>{if(oldEnv===undefined)delete process.env.DSH_FLOW_HOST_SINGLE_CALL;else process.env.DSH_FLOW_HOST_SINGLE_CALL=oldEnv})
  const dir=mkdtempSync(join(tmpdir(),'flow-cursor-dedup-'));t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const body=Array.from({length:30},(_,i)=>`${i+1}: same content`).join('\n')+'\n(End of file - total 30 lines)'
  const make=()=>{
    const handlers={},tools={register(tool){handlers[tool.name]=tool},async execute({calls}){return {results:calls.map(call=>({callId:call.id,result:{content:[{type:'text',text:body}]}}))}}}
    registerWorkflow({tools},{dir})
    return handlers
  }
  const first=JSON.parse(await make().flow_read.execute({paths:['a.js','b.js'],progressive:true},{agent:{session:{header:{id:'cursor-dedup-session'}}}}))
  const next=JSON.parse(await make().flow_read_next.execute({cursor:first.cursor},{agent:{session:{header:{id:'cursor-dedup-session'}}}}))
  assert.equal(next.results[0].sameTextAs,first.results[0].path)
})
test('函数、类、段落由行范围和内容指纹独立索引',()=>{
 const b=sections('1: class Foo {}\n2: function run() {}\n\ntext\nnext')
 assert.deepEqual(b.map(x=>x.kind),['class','function','paragraph']);assert.equal(new Set(b.map(x=>x.key)).size,3)
})
test('结构索引保留函数和类内部空行，段落仍按空行切分',()=>{
 const b=sections('function run() {\n  const x = 1\n\n  return x\n}\n\nclass Box {\n  value = 1\n\n  get() { return this.value }\n}\n\n第一段\n续行\n\n第二段')
 assert.deepEqual(b.map(x=>[x.kind,x.name]),[['function','run'],['class','Box'],['paragraph',''],['paragraph','']])
 assert.equal(b[0].end,4);assert.equal(b[1].end,10)
 assert.equal(b[2].start,12);assert.equal(b[2].end,13)
 assert.equal(b[3].start,15);assert.equal(b[3].end,15)
})
test('结构索引识别方法和多语言声明范围而不越过结束符',()=>{
 const java=sections('class Box {\n  value = 1\n\n  get() {\n    return 1\n  }\n}')
 assert.deepEqual(java.map(x=>[x.kind,x.name,x.start,x.end]).slice(0,2),[
  ['class','Box',0,6],['function','get',3,5]
 ])
 const python=sections('class Run:\n    def parse(self):\n        value = "def fake():"\n\n        return value\n\n    def close(self) -> None:\n        return None\n\nnext') 
 assert.deepEqual(python.filter(x=>x.kind!=='paragraph').map(x=>[x.kind,x.name,x.start,x.end]),[
  ['class','Run',0,7],['function','parse',1,4],['function','close',6,7]
 ])
 const rust=sections('pub fn run() {\n  let x = "}";\n}\n\nfn next() {\n}')
 assert.deepEqual(rust.filter(x=>x.kind==='function').map(x=>[x.name,x.end]),[['run',2],['next',5]])
})
test('结构索引忽略多行注释和模板字符串中的伪声明与括号',()=>{
 const blocks=sections('/*\nfunction fake() {\n}\n*/\nfunction real() {\n  const text = `\n  function nestedFake() {\n  }\n  `\n  /* } */\n  return 1\n}')
 assert.deepEqual(blocks.filter(x=>x.kind!=='paragraph').map(x=>[x.name,x.start,x.end]),[['real',4,11]])
})
test('项目学习跨独立进程恢复，只保存哈希和统计',async t=>{
 const {dir}=fixture(t),agent={session:{header:{cwd:'unique-test-cwd'}}}
 await learn(agent,dir);observe(agent,'source.js','');observe(agent,'last.js','');await persist(agent)
 const raw=readFileSync(memory(agent).file,'utf8');assert.doesNotMatch(raw,/source.js|last.js|unique-test-cwd/)
 const script=`import {learn} from './adaptive.js';import {observe,predict} from './engine.js';const a={session:{header:{cwd:'unique-test-cwd'}}};await learn(a,process.argv[1]);observe(a,'source.js',"import './one.js'\\nimport './last.js'",false);console.log(predict(a,['source.js'],'依赖')[0])`
 const out=await promisify(execFile)(process.execPath,['--input-type=module','-e',script,dir],{cwd:new URL('.',import.meta.url)})
 assert.equal(out.stdout.trim(),'last.js')
})
test('性能策略随项目跨会话恢复且队列等待过久会提升优先级',async t=>{
 const {dir}=fixture(t),cwd='policy-project',first={session:{header:{cwd}}}
 await learn(first,dir);const state=memory(first)
 state.policyConcurrency=2;state.latency=321;state.cost=456;await persist(first)
 const second={session:{header:{cwd}}};await learn(second,dir)
 assert.equal(memory(second).policyConcurrency,2)
 assert.equal(memory(second).latency,321)
 assert.equal(memory(second).cost,456)
 const agent={},gate=Promise.withResolvers(),order=[]
 const running=schedule(agent,1,0,undefined,()=>gate.promise)
 await Promise.resolve()
 const aged=schedule(agent,1,2,undefined,async()=>{order.push('aged')})
 await new Promise(resolve=>setTimeout(resolve,1050))
 const fresh=schedule(agent,1,0,undefined,async()=>{order.push('fresh')})
 gate.resolve();await Promise.all([running,aged,fresh])
 assert.deepEqual(order,['aged','fresh'])
})
test('回合结束为 TypeScript 修改匹配并运行定向测试',async t=>{
 const {agent,tool,step,j}=fixture(t),text='修改 src/a.ts 并运行测试',calls=[];agent.steer=()=>{}
 await step(1,text);const turn=startTurn(text,j.binding(agent),1);await tool('edit',{file_path:'src/a.ts'})
 const tools={async execute({calls:[c]}){calls.push(c);return {results:[{callId:c.id,result:c.name==='glob'?
   {value:{paths:['tests/a.test.ts']}}:{value:{exitCode:0},content:[{type:'text',text:'1 passed'}]}}]}}}
 await review(tools,j,{agent,turn:1},turn)
 assert.equal(calls.length,2)
 assert.equal(JSON.parse(calls[1].arguments).command,'node --experimental-strip-types --test --test-isolation=none tests/a.test.ts')
})
test('代码修改默认安排唯一匹配的定向测试，无需用户额外要求',async t=>{
 const {agent,tool,step,j,stats}=fixture(t),text='修复 src/a.js 的问题',calls=[];agent.steer=()=>{}
 await step(1,text);const turn=startTurn(text,j.binding(agent),1);await tool('edit',{file_path:'src/a.js'})
 const tools={async execute({calls:[c]}){calls.push(c);return {results:[{callId:c.id,result:c.name==='glob'?
   {value:{paths:['tests/a.test.js']}}:{value:{exitCode:0},content:[{type:'text',text:'1 passed'}]}}]}}}
 await review(tools,j,{agent,turn:1},turn)
 assert.equal(calls.length,2)
 assert.equal((await stats()).pending,0)
})
for(const scenario of ['passed','failed','禁止','歧义'])test('回合结束补查 '+scenario,async t=>{
 const {agent,tool,stats,step,j}=fixture(t),steering=[],calls=[];agent.steer=m=>steering.push(m)
 const text='修改 a.js、b.js 并运行测试'+(scenario==='禁止'?'，不要执行测试':'');await step(1,text)
 const turn=startTurn(text,j.binding(agent),1);await tool('edit',{file_path:'a.js'})
 const tools={async execute({calls:[c]}){calls.push(c.name);return {results:[{callId:c.id,result:c.name==='glob'?{value:{paths:scenario==='歧义'?['a.test.js','a.spec.js']:['a.test.js']}}:{value:{exitCode:scenario==='failed'?1:0},content:[{type:'text',text:scenario==='failed'?'1 failed':'1 passed'}]}}]}}}
 for(let n=0;n<2;n++)await review(tools,j,{agent,turn:1},turn)
 assert.equal((await stats()).pending,scenario==='passed'?0:1)
 assert.equal(calls.length,scenario==='禁止'?0:scenario==='歧义'?1:2)
 assert.equal(steering.length,scenario==='禁止'?0:1)
 if(scenario==='passed')assert.equal((await stats()).task.evidence[0].test,'a.test.js')
})
test('独立验收要求对应文件，通过后重启恢复，再次编辑撤回',async t=>{
 const {agent,step,h,tool,boot,stats,j}=fixture(t)
 await step(1,'修改 a.js、然后修改 b.js 并测试')
 await h.flow_progress({action:'plan',items:[
  {title:'修复 a.js',acceptance:'a.test.js 中该模块的测试通过',dependsOn:[],files:['a.js'],test:true},
  {title:'修复 b.js',acceptance:'b.test.js 中该模块的测试通过',dependsOn:[1],files:['b.js'],test:true}
 ]},{agent})
 const update=(item,status,files)=>h.flow_progress({action:'update',item,status,files},{agent}).then(JSON.parse)
 await assert.rejects(update(1,'blocked'),/前置/)
 assert.equal((await update(1,'active')).status,'进行中')
 assert.equal((await update(1,'active')).status,'进行中')
 await tool('edit',{file_path:'a.js'})
 await assert.rejects(update(1,'accepted'),/缺少/)
 assert.deepEqual((await stats()).checklist[1].blockedBy,[1])
 await tool('bash',{command:'node --test a.test.js'},'pass 2')
 assert.ok((await update(1,'accepted')).accepted)
 await assert.rejects(update(2,'accepted',['a.js']),/缺少/)
 assert.deepEqual(j.resumePaths(agent),[])
 const b=boot();await b.step(1,'继续',2)
 assert.ok((await b.stats()).checklist[0].accepted)
 await b.tool('edit',{file_path:'a.js'})
 assert.equal((await b.stats()).checklist[0].accepted,false)
})
test('推断出的自然语言清单不能冒充结构化验收计划',async t=>{
 const {agent,h,step,tool,stats}=fixture(t);await step(1,'修改 a.js、然后更新 b.js 并运行测试')
 await tool('edit',{file_path:'a.js'});await tool('bash',{command:'node --test a.test.js'},'pass 2')
 const item=(await stats()).checklist[0]
 assert.equal(item.source,'inferred')
 assert.equal(item.acceptance,'')
 await assert.rejects(h.flow_progress({action:'update',item:item.id,status:'accepted',files:['a.js']},{agent}),/结构化计划/)
})
test('结构化任务计划保存显式依赖和文件，重启后仍阻塞后续子任务',async t=>{
 const {agent,h,step,boot,stats}=fixture(t);await step(1,'实现解析器并接入应用')
 const items=[
  {title:'实现解析器',acceptance:'解析器能正确处理有效输入和错误输入',dependsOn:[],files:['src/parser.js']},
  {title:'接入应用',acceptance:'应用调用解析器并正确显示结果',dependsOn:[1],files:['src/app.js']}
 ]
 const planned=JSON.parse(await h.flow_progress({action:'plan',items},{agent}))
 assert.equal(planned.length,2);assert.deepEqual(planned[1].blockedBy,[1]);assert.equal(planned[1].ready,false)
 await assert.rejects(h.flow_progress({action:'update',item:2,status:'active',files:['src/app.js']},{agent}),/前置/)
 const restored=boot();await restored.step(1,'继续',2)
 const checklist=(await restored.stats()).checklist
 assert.deepEqual(checklist.map(x=>x.dependsOn),[[],[1]])
 assert.deepEqual(checklist[1].files,['src/app.js'])
 assert.equal(checklist[0].acceptance,'解析器能正确处理有效输入和错误输入')
})
test('结构化计划把定向测试证据关联到文件，前置验收解锁后续项',async t=>{
 const {agent,h,step,tool,stats}=fixture(t);await step(1,'实现解析器并接入应用')
 await h.flow_progress({action:'plan',items:[
  {title:'实现解析器',acceptance:'parser.test.js 对有效和无效输入断言通过',dependsOn:[],files:['src/parser.js'],test:true},
  {title:'接入应用',acceptance:'应用端到端测试确认解析结果已显示',dependsOn:[1],files:['src/app.js']}
 ]},{agent})
 await tool('edit',{file_path:'src/parser.js'})
 await tool('bash',{command:'node --test --test-isolation=none tests/parser.test.js'},'tests 1\npass 1\nfail 0')
 const first=JSON.parse(await h.flow_progress({action:'update',item:1,status:'accepted',files:['src/parser.js']},{agent}))
 assert.equal(first.accepted,true)
 const second=JSON.parse(await h.flow_progress({action:'update',item:2,status:'active',files:['src/app.js']},{agent}))
 assert.equal(second.ready,true)
 await tool('edit',{file_path:'src/parser.js'})
 assert.equal((await stats()).checklist[0].accepted,false)
 assert.deepEqual((await stats()).checklist[1].blockedBy,[1])
})
test('覆盖率要求必须有目标文件的逐文件报告才可验收',async t=>{
 const {agent,h,step,tool,stats}=fixture(t);await step(1,'修复 parser.js 并运行覆盖率测试')
 await h.flow_progress({action:'plan',items:[
  {title:'修复 parser.js',acceptance:'parser.js 测试通过且行覆盖率至少 80%',dependsOn:[],files:['parser.js'],test:true,coverageRequired:true,minimumCoverage:80}
 ]},{agent})
 await tool('edit',{file_path:'parser.js'})
 await tool('bash',{command:'node --test parser.test.js'},'1 passed\nAll files | 99 | 99 | 99 | 99 |')
 assert.equal((await stats()).checklist[0].coverage.status,'not-measured')
 await assert.rejects(h.flow_progress({action:'update',item:1,status:'accepted',files:['parser.js']},{agent}),/覆盖率/)
 await tool('bash',{command:'node --test parser.test.js'},'1 passed\nTN:\nSF:parser.js\nLF:10\nLH:9\nend_of_record')
 const measured=(await stats()).checklist[0]
 assert.equal(measured.coverage.files[0].linePercent,90,JSON.stringify(measured))
 assert.equal((await h.flow_progress({action:'update',item:1,status:'accepted',files:['parser.js']},{agent})).includes('已核对'),true)
 await tool('edit',{file_path:'parser.js'})
 assert.equal((await stats()).checklist[0].coverage.status,'not-measured')
 assert.equal((await stats()).checklist[0].accepted,false)
})
test('结构化验证命令由结束前调度执行并关联覆盖率证据',async t=>{
 const {agent,j,step,tool,stats,h}=fixture(t),text='修复 parser.js 并运行测试'
 await step(1,text)
 await h.flow_progress({action:'plan',items:[
  {title:'修复 parser.js',acceptance:'parser.js 测试通过且行覆盖率至少 80%',files:['parser.js'],test:true,command:'node --test parser.test.js',coverageRequired:true,minimumCoverage:80}
 ]},{agent})
 const turn=startTurn(text,j.binding(agent),1);await tool('edit',{file_path:'parser.js'})
 const calls=[]
 const tools={async execute({calls:[c]}){calls.push({name:c.name,args:JSON.parse(c.arguments)});return {results:[{callId:c.id,result:{value:{exitCode:0},content:[{type:'text',text:'1 passed\nTN:\nSF:parser.js\nLF:10\nLH:9\nend_of_record'}]}}]}}}
 await review(tools,j,{agent,turn:1},turn)
 assert.equal(calls.length,1);assert.match(calls[0].args.command,/node --test parser\.test\.js/)
 const checked=(await stats()).task
 assert.equal(checked.check,'passed');assert.equal(checked.coverage[0].linePercent,90)
 assert.deepEqual(checked.evidence.map(x=>x.file),['parser.js'])
 const accepted=JSON.parse(await h.flow_progress({action:'update',item:1,status:'accepted',files:['parser.js']},{agent}))
 assert.equal(accepted.accepted,true)
})
test('自动验收标志可按依赖连续执行验证并支持无新修改的测试请求',async t=>{
 const {agent,j,step,tool,stats,h}=fixture(t),planText='实现并验证两个模块'
 await step(1,planText)
 await h.flow_progress({action:'plan',items:[
  {title:'验证 a.js',acceptance:'a.test.js 通过且覆盖率达到 80%',files:['a.js'],test:true,command:'node --test a.test.js',coverageRequired:true,minimumCoverage:80,autoAccept:true},
  {title:'验证 b.js',acceptance:'b.test.js 通过且覆盖率达到 80%',dependsOn:[1],files:['b.js'],test:true,command:'node --test b.test.js',coverageRequired:true,minimumCoverage:80,autoAccept:true}
 ]},{agent})
 const turn=startTurn('运行测试',j.binding(agent),1),calls=[]
 const tools={async execute({calls:[c]}){const command=JSON.parse(c.arguments).command;calls.push(command);const file=command.includes('a.test.js')?'a.js':'b.js';return {results:[{callId:c.id,result:{value:{exitCode:0},content:[{type:'text',text:`1 passed\nTN:\nSF:${file}\nLF:10\nLH:9\nend_of_record`}]}}]}}}
 await review(tools,j,{agent,turn:1},turn)
 assert.deepEqual(calls,['node --test a.test.js','node --test b.test.js'])
 assert.deepEqual((await stats()).checklist.map(x=>x.accepted),[true,true])
})

test('多文件结构化测试没有逐文件覆盖率时不自动验收全部文件',async t=>{
 const {agent,h,step,tool,stats}=fixture(t)
 await step(1,'修改 a.js 和 b.js 并运行联合测试')
 await h.flow_progress({action:'plan',items:[{
  title:'联合验证',acceptance:'a.js 和 b.js 均有测试证据',files:['a.js','b.js'],test:true,command:'node --test all.test.js'
 }]},{agent})
 await tool('edit',{file_path:'a.js'})
 await tool('edit',{file_path:'b.js'})
 await tool('bash',{command:'node --test all.test.js'},'1 passed')
 let state=await stats()
 assert.deepEqual(state.task.checked??[],[])
 assert.equal(state.pending,2)
 await tool('bash',{command:'node --test all.test.js'},'1 passed\nTN:\nSF:a.js\nLF:10\nLH:10\nend_of_record')
 state=await stats()
 assert.deepEqual(state.task.checked??[],[])
 assert.equal(state.pending,2)
 await tool('bash',{command:'node --test all.test.js'},'1 passed\nTN:\nSF:a.js\nLF:10\nLH:10\nend_of_record\nTN:\nSF:b.js\nLF:10\nLH:10\nend_of_record')
 state=await stats()
 assert.deepEqual(state.task.checked.sort(),['a.js','b.js'])
 assert.equal(state.pending,0)
})

test('文件编辑后覆盖率报告不会沿用旧的测试命令',async t=>{
 const {agent,j,h,step,tool,stats}=fixture(t)
 await step(1,'修改 a.js 并运行测试')
 await h.flow_progress({action:'plan',items:[{
  title:'验证 a.js',acceptance:'a.js 测试通过',files:['a.js'],test:true,command:'node --test a.test.js'
 }]},{agent})
 await tool('edit',{file_path:'a.js'})
 await tool('bash',{command:'node --test a.test.js'},'1 passed')
 assert.equal((await stats()).pending,0)
 await tool('edit',{file_path:'a.js'})
 await j.coverage(agent,'TN:\nSF:a.js\nLF:10\nLH:10\nend_of_record')
 const state=await stats()
 assert.deepEqual(state.task.checked??[],[])
 assert.equal(state.pending,1)
 assert.equal(state.task.lastTestCommand,'')
})

test('恢复进度摘要保留验收要点但省略完整证据与覆盖率明细',async t=>{
 const {agent,h,step,tool}=fixture(t)
 await step(1,'修复 parser.js 并运行覆盖率测试')
 await h.flow_progress({action:'plan',items:[{
  title:'验证 parser',acceptance:'parser.js 行覆盖率至少 80%',files:['parser.js'],test:true,
  command:'node --test parser.test.js',coverageRequired:true,minimumCoverage:80
 }]},{agent})
 await tool('edit',{file_path:'parser.js'})
 await tool('bash',{command:'node --test parser.test.js'},'1 passed\nTN:\nSF:parser.js\nLF:10\nLH:9\nend_of_record')
 const response=await step(2,'继续')
 const text=contextText(response)
 assert.match(text,/parser\.js 行覆盖率至少 80%/)
 assert.match(text,/"coverageStatus":"met"/)
 assert.doesNotMatch(text,/"evidence"|linePercent|branchPercent|functionPercent/)
})

test('测试命令没有打印覆盖率时读取计划指定的报告文件完成验收',async t=>{
 const {agent,j,step,tool,stats,h}=fixture(t),text='修复 parser.js 并运行覆盖率测试'
 await step(1,text)
 await h.flow_progress({action:'plan',items:[{
  title:'覆盖率验证',acceptance:'parser.js 测试通过且行覆盖率至少 80%',files:['parser.js'],test:true,
  command:'node --test parser.test.js',autoAccept:true,coverageRequired:true,minimumCoverage:80,coverageReport:'coverage/lcov.info'
 }]},{agent})
 const turn=startTurn(text,j.binding(agent),1);await tool('edit',{file_path:'parser.js'})
 const reads=[]
 const tools={async execute({calls:[c]}){const args=JSON.parse(c.arguments)
  if(c.name==='read'){reads.push(args.file_path);return {results:[{callId:c.id,result:{content:[{type:'text',text:'<path>coverage/lcov.info</path>\n<type>file</type>\n<content>\n1: SF:parser.js\n2: LF:10\n3: LH:9\n4: end_of_record\n(End of file - total 4 lines)\n</content>'}]}}]}}
  return {results:[{callId:c.id,result:{value:{exitCode:0},content:[{type:'text',text:'1 passed'}]}}]}
 }}
 await review(tools,j,{agent,turn:1},turn)
 assert.deepEqual(reads,['coverage/lcov.info'])
 const checked=(await stats()).checklist[0]
 assert.equal(checked.coverage.status,'met');assert.equal(checked.accepted,true)
 assert.ok(memory(agent).coverageFiles.has('parser.js'))
})
test('未满足前置依赖的计划项不会由自动测试调度绕过',async t=>{
 const {agent,j,step,tool,stats,h}=fixture(t),text='修改 b.js 并运行测试'
 await step(1,text)
 await h.flow_progress({action:'plan',items:[
  {title:'先修改 a.js',acceptance:'a.js 的行为符合要求',files:['a.js']},
  {title:'验证 b.js',acceptance:'b.js 测试通过',dependsOn:[1],files:['b.js'],test:true,command:'node --test b.test.js'}
 ]},{agent})
 const turn=startTurn(text,j.binding(agent),1);await tool('edit',{file_path:'b.js'})
 const calls=[];await review({async execute({calls:c}){calls.push(c);return {results:[]}}},j,{agent,turn:1},turn)
 assert.equal(calls.length,0);assert.equal((await stats()).checklist[1].ready,false)
})
test('结构化任务计划拒绝自依赖、后向依赖和敏感路径',async t=>{
 const {agent,h,step}=fixture(t);await step(1,'实现工作流')
 for(const items of [
  [{title:'循环',acceptance:'完成',dependsOn:[1]}],
  [{title:'先做',acceptance:'完成',dependsOn:[2]},{title:'后做',acceptance:'完成'}],
  [{title:'读密钥',acceptance:'完成',files:['.env']}],
  [{title:'无验收条件'}],
  [{title:'覆盖率要求缺少测试条件',acceptance:'覆盖率达到 80%',coverageRequired:true,minimumCoverage:80}],
  [{title:'危险验证',acceptance:'完成',test:true,command:'npm test && echo unsafe'}],
  [{title:'越界报告',acceptance:'覆盖率达到 80%',test:true,coverageRequired:true,coverageReport:'../coverage.info'}],
  [{title:'语义自动验收',acceptance:'界面美观易用',test:true,command:'npm test',autoAccept:true}]
 ])await assert.rejects(h.flow_progress({action:'plan',items},{agent}))
})
test('失败撤回历史通过记录，其他模块通过不能恢复旧验收',async t=>{
 const {agent,j,step,tool,stats}=fixture(t);await step(1,'修改 a.js、b.js 并测试')
 await j.plan(agent,[
  {title:'修复 a.js',acceptance:'a.test.js 测试通过',dependsOn:[],files:['a.js'],test:true},
  {title:'修复 b.js',acceptance:'b.test.js 测试通过',dependsOn:[],files:['b.js'],test:true}
 ])
 await tool('edit',{file_path:'a.js'});await tool('bash',{command:'node --test a.test.js'},'pass 2');await j.item(agent,1,'accepted')
 await tool('bash',{command:'node --test'},'1 failed');await tool('bash',{command:'node --test b.test.js'},'1 passed')
 assert.equal((await stats()).pending,1);await assert.rejects(j.item(agent,1,'accepted'),/缺少/)
})
test('异常检查只提醒一次，报告要求不算遗漏',async t=>{
 const {agent,j,step,tool,stats}=fixture(t),text='修复 a.js 不正确的问题并运行测试，修复后直接报告修改'
 await step(1,text);const turn=startTurn(text,j.binding(agent),1);await tool('edit',{file_path:'a.js'})
 const messages=[];agent.steer=m=>messages.push(m.content[0].text)
 for(let i=0;i<2;i++)await review({execute(){throw Error()}},j,{agent,turn:1},turn)
 assert.equal(messages.length,1);assert.match(messages[0],/检查中断":true/);assert.deepEqual((await stats()).task.audit.gaps,[])
})
test('查找测试期间切换任务不会执行旧任务测试',async t=>{
 const {agent,j,step,tool,stats}=fixture(t),text='修复 a.js 并运行测试';await step(1,text)
 const turn=startTurn(text,j.binding(agent),1);await tool('edit',{file_path:'a.js'})
 const calls=[];await review({async execute({calls:[c]}){calls.push(c.name);await step(1,'新任务，整理数据',2);return {results:[{callId:c.id,result:{value:{paths:['a.test.js']}}}]}}},j,{agent,turn:1},turn)
 assert.deepEqual(calls,['glob']);assert.equal((await stats()).reviewRuns,0)
})
test('统计本轮用量、预取及后续重读，不重复累计',async t=>{
 const {agent,h,step,stats,tool}=fixture(t);await step(1,'处理数据');await tool('read',{file_path:'a.js'})
 const state=memory(agent);state.offered=new Set(['a.js','b.js']);state.rereads=new Set(['b.js'])
 agent.session.snapshotEvents().push(...[17,29].map(totalTokens=>({type:'assistant/message',data:{usage:{totalTokens}}})))
 for(let i=0;i<2;i++)await h['agent/turn-stopping']({agent,turn:1})
 const m=await stats();assert.deepEqual([m.modelSteps,m.modelTokens,m.prefetchFiles,m.prefetchRereads,m.prefetchUnobserved],[2,46,2,1,1])
 assert.equal(m.prefetchRereadRate,.5);assert.equal(m.prefetchUnobservedRate,.5)
})
test('共享快项不等慢项，单文件异常隔离',{timeout:2000},async()=>{
 const gate=Promise.withResolvers(),exec={agent:{},toolStep:{}},tools=mockRead(async({file_path:p})=>{if(p==='slow')await gate.promise;if(p==='bad')throw Error();return p})
 const all=batch(tools,{paths:['slow','fast','bad']},exec)
 const quick=JSON.parse(await batch(tools,{paths:['fast']},exec));gate.resolve();assert.equal(quick.merged,1);assert.deepEqual(JSON.parse(await all).results.map(r=>r.ok),[true,true,false])
})
test('无扩展名导入要求唯一结果',async()=>{
 for(const paths of [['lib/index.ts'],['lib.js','lib.ts']]){
 const seen=[];const tools={async execute({calls:[c]}){const p=JSON.parse(c.arguments).file_path;if(p)seen.push(p);return {results:[{callId:c.id,result:p?{content:[{type:'text',text:p==='a.js'?"import './lib'":'ok'}]}:{value:{paths}}}]}}}
 await prefetch(tools,...ask({},'分析 a.js 的依赖'));assert.deepEqual(seen,paths.length===1?['a.js','lib/index.ts']:['a.js'])
 }
})
test('普通测试清单按目标模块定向测试证据验收，全量目标保持严格',async t=>{
 const {agent,j,step,tool,stats,h}=fixture(t);await step(1,'修复 sum.cjs 加法问题并运行测试，修复后直接报告修改')
 await h.flow_progress({action:'plan',items:[
  {title:'修复 sum.cjs 的加法错误',acceptance:'5 + 7 的结果为 12',dependsOn:[],files:['sum.cjs']},
  {title:'运行 sum.cjs 的定向测试',acceptance:'sum.test.cjs 的测试断言全部通过',dependsOn:[1],files:['sum.cjs'],test:true}
 ]},{agent})
 const items=(await stats()).checklist;assert.equal(items.length,2);assert.equal(items[1].test,true)
 await tool('edit',{file_path:'sum.cjs'});await tool('bash',{command:'node --test --test-isolation=none sum.test.cjs'},'tests 1\npass 1\nfail 0')
 assert.equal((await stats()).pending,0)
 await h.flow_progress({action:'update',item:1,status:'accepted',files:['sum.cjs']},{agent});const updated=JSON.parse(await h.flow_progress({action:'update',item:2,status:'accepted',files:['sum.cjs']},{agent}))
 assert.equal(updated.accepted,true)
 const full=fixture(t);await full.step(1,'修改整个项目并运行完整测试');await full.tool('edit',{file_path:'app.js'})
 await full.tool('bash',{command:'node --test app.test.js'},'tests 1\npass 1\nfail 0')
 const testItem=(await full.stats()).checklist.find(x=>x.test)
 assert.equal(testItem.accepted,false)
 await assert.rejects(full.j.item(full.agent,testItem.id,'accepted',['app.js']),/缺少/)
})
test('依赖扫描支持静态模板导入、Python 逗号与续行导入、Rust 分组导入',()=>{
 assert.deepEqual(scanDependencies('src/a.js',"const x=()=>import(`./lazy.js`)\nconst y=require(`./req.js`)\nimport {a} from './multi.js'").sort(),['src/lazy.js','src/multi.js','src/req.js'])
 const py=scanDependencies('pkg/app.py','import helpers.util as hu, helpers.extra\nfrom . import (\n  alpha,\n  beta as b,\n)\n"""\nimport fake\n"""')
 assert.deepEqual(py,['pkg/helpers/util.py','pkg/helpers/extra.py','pkg/alpha.py','pkg/beta.py'])
 const rs=scanDependencies('src/lib.rs','use crate::core::{Parser, util};\nuse super::super::top::Thing;\nuse self::inner::run;')
 assert.deepEqual(new Set(rs),new Set(['src/core','src/core/util','src/top','src/inner/run']))
})
test('结构索引覆盖生成器、impl、Go struct、Ruby end 块',()=>{
 const js=sections('class A {\n  *gen() {\n    yield 1\n  }\n  async run() {\n    return 2\n  }\n}\nasync function* flow() {\n  yield 3\n}')
 assert.deepEqual(js.filter(x=>x.kind!=='paragraph').map(x=>[x.kind,x.name]),[['class','A'],['function','gen'],['function','run'],['function','flow']])
 const rb=sections('class Box\n  def self.build(x)\n    if x\n      x\n    end\n  end\n\n  def value?\n    true\n  end\nend\n\nnext')
 assert.deepEqual(rb.filter(x=>x.kind!=='paragraph').map(x=>[x.kind,x.name]),[['class','Box'],['function','build'],['function','value?']])
 const gs=sections('type Box struct {\n  value int\n}\n\nfunc (b *Box) Get() int {\n  return b.value\n}\n\nfunc main() {}')
 assert.deepEqual(gs.filter(x=>x.kind!=='paragraph').map(x=>[x.kind,x.name]).slice(0,2),[['class','Box'],['function','Get']])
 const rs=sections('impl Foo {\n  fn new() -> Self {\n    Foo {}\n  }\n}\n\nfn free() {\n}')
 assert.deepEqual(rs.filter(x=>x.kind!=='paragraph').map(x=>[x.kind,x.name]),[['class','Foo'],['function','new'],['function','free']])
})
test('英文 line 与 L 行号同样触发聚焦读取',async()=>{
 for(const text of ['检查 a.js line 120','检查 a.js L120']){
  const offsets=[],tools=mockRead(({offset})=>{offsets.push(offset);return source});const agent={}
  await prefetch(tools,...ask(agent,text));assert.equal(offsets[0],100)
 }
})
test('验证识别 Maven、dotnet、RSpec、Mocha、PHPUnit 输出并优先报失败',()=>{
 const check=text=>verification({name:'bash',arguments:{command:'npm test'}},{content:[{text}],value:{exitCode:0}})
 assert.equal(check('Tests run: 3, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS'),'passed')
 assert.equal(check('Tests run: 3, Failures: 1, Errors: 0, Skipped: 0'),'failed')
 assert.equal(check('Passed!  - Failed: 0, Passed: 5, Skipped: 0, Total: 5, Duration: 12 ms'),'passed')
 assert.equal(check('Failed!  - Failed: 1, Passed: 4, Skipped: 0, Total: 5'),'failed')
 assert.equal(check('3 examples, 0 failures'),'passed')
 assert.equal(check('3 examples, 1 failure'),'failed')
 assert.equal(check('3 passing (20ms)'),'passed')
 assert.equal(check('3 passing\n1 failing'),'failed')
 assert.equal(check('OK (3 tests, 5 assertions)'),'passed')
 assert.equal(check('FAILURES!\nTests: 2, Assertions: 2, Failures: 1.'),'failed')
 assert.equal(check('OK (0 tests, 0 assertions)'),'unknown')
})
test('覆盖率解析支持 Go coverprofile、Cobertura 方法函数覆盖与 ANSI 文本表',()=>{
 const go=['mode: set','example.com/app/calc.go:10.20,12.5 2 1','example.com/app/calc.go:14.2,16.3 4 0','example.com/app/other.go:1.1,2.2 1 1'].join('\n')
 assert.deepEqual(parseCoverage(go,['calc.go']),[{file:'calc.go',linePercent:33.33,branchPercent:null,functionPercent:null,format:'go-cover'}])
 const xml='<coverage><packages><package><classes><class name="calc" filename="src/calc.go" line-rate="0.8" branch-rate="0.5"><methods><method name="A" line-rate="1"/><method name="B" line-rate="0"/></methods></class></classes></package></packages></coverage>'
 assert.deepEqual(parseCoverage(xml,['src/calc.go']),[{file:'src/calc.go',linePercent:80,branchPercent:50,functionPercent:50,format:'cobertura'}])
 const table='\x1b[2m-----------------|---------|----------|---------|---------|\x1b[0m\n\x1b[32m src/calc.js \x1b[39m |      80 |       50 |     100 |      90 |'
 assert.deepEqual(parseCoverage(table,['src/calc.js']),[{file:'src/calc.js',linePercent:90,branchPercent:50,functionPercent:100,format:'istanbul-text'}])
})
test('回合结束为 Go 修改匹配并运行定向测试',async t=>{
 const {agent,tool,step,j}=fixture(t),text='修改 pkg/a.go 并运行测试',calls=[];agent.steer=()=>{}
 await step(1,text);const turn=startTurn(text,j.binding(agent),1);await tool('edit',{file_path:'pkg/a.go'})
 const tools={async execute({calls:[c]}){calls.push(c);return {results:[{callId:c.id,result:c.name==='glob'?{value:{paths:['pkg/a_test.go']}}:{value:{exitCode:0},content:[{type:'text',text:'ok  example/pkg  0.01s'}]}}]}}}
 await review(tools,j,{agent,turn:1},turn)
 assert.equal(calls.length,2)
 assert.equal(JSON.parse(calls[1].arguments).command,'go test ./pkg')
})
test('插件加载显式校验 Node.js 版本与 RegExp.escape',async()=>{
 const { assertNodeVersion }=await import('./runtime.js')
 assert.doesNotThrow(()=>assertNodeVersion('24.20.0',true))
 assert.doesNotThrow(()=>assertNodeVersion('25.0.0',true))
 assert.throws(()=>assertNodeVersion('22.23.2',false),/Node\.js 24\+/)
 assert.throws(()=>assertNodeVersion('24.0.0',false),/缺少 RegExp\.escape/)
 assert.throws(()=>assertNodeVersion('',true),/未知版本/)
 const script="Object.defineProperty(process.versions,'node',{value:'22.23.2',configurable:true});import('./index.js').then(()=>{console.log('loaded');process.exit(1)}).catch(e=>{console.log(e.message);process.exit(/Node\\.js 24\\+/.test(e.message)?0:2)})"
 const {stdout}=await promisify(execFile)(process.execPath,['--input-type=module','-e',script],{cwd:new URL('.',import.meta.url)})
 assert.match(stdout,/dsh-flow 不支持当前 Node\.js 运行时（22\.23\.2）/)
})
test('显式路径触发放宽到长消息、句中路径和超过 8 个文件',async()=>{
 const long='请帮我看看这个项目里的 src/main.ts 为什么报错 '+'背景说明'.repeat(250)
 assert.ok(long.length>1024)
 assert.deepEqual(requestedFiles(long),['src/main.ts'])
 assert.deepEqual(requestedFiles('帮我分析一下：这个报错来自 src/app.py，请排查'),['src/app.py'])
 const names=Array.from({length:12},(_,i)=>`src/f${i}.ts`)
 assert.equal(requestedFiles(`读取 ${names.join('、')}`).length,12)
 const seen=[],tools=mockRead(({file_path:p})=>{seen.push(p);return source})
 await prefetch(tools,...ask({},`读取 ${names.join('、')}`))
 assert.deepEqual([...new Set(seen)].sort(),[...names].sort())
 assert.equal(seen.length,12)
})

test('prefetch 跨分批结果执行全局正文去重',async()=>{
  const names=Array.from({length:12},(_,i)=>`src/duplicate-${i}.ts`)
  const result=await prefetch(mockRead(()=>source),...ask({},`读取 ${names.join('、')}`))
  const text=contextText(result)
  assert.equal((text.match(/"sameTextAs"/g)||[]).length,11)
})

test('多轮历史消息只预取最新用户消息，多段文本拼接后仍触发',async()=>{
 const old={role:'user',source:{kind:'user'},content:[{type:'text',text:'读取 old.js'}]}
 const assistant={role:'assistant',source:{kind:'assistant'},content:[{type:'text',text:'ok'}]}
 const latest={role:'user',source:{kind:'user'},content:[{type:'text',text:'先看下这个，'},{type:'text',text:'读取 src/new.ts'}]}
 const seen=[],tools=mockRead(({file_path:p})=>{seen.push(p);return source})
 const messages=[old,assistant,latest],decision={kind:'enter',messages}
 await prefetch(tools,{messages,agent:{}},decision)
 assert.deepEqual(seen,['src/new.ts'])
 const lateCalls=[]
 await prefetch({async execute(){lateCalls.push(1)}},{messages:[latest,assistant],agent:{}},{kind:'enter',messages:[latest,assistant]})
 assert.equal(lateCalls.length,0)
})
test('普通读取也自动展开隐式静态依赖，显式禁止时不展开',async()=>{
 {
  const seen=[],tools=mockRead(({file_path:p})=>{seen.push(p);return p==='src/a.js'?"import './b.js'":'export const b=1'})
  await prefetch(tools,...ask({},'读取 src/a.js'))
  assert.deepEqual(seen,['src/a.js','src/b.js'])
 }
 {
  const seen=[],tools=mockRead(({file_path:p})=>{seen.push(p);return p==='src/a.js'?"import './b.js'":'export const b=1'})
  await prefetch(tools,...ask({},'只读取 src/a.js'))
  assert.deepEqual(seen,['src/a.js'])
 }
})
test('普通读取会自动展开 Ruby require_relative 与 PHP require 子文件',async()=>{
 for(const [main,child,source] of [
  ['ruby_main.rb','ruby_item.rb',"require_relative 'ruby_item'"],
  ['php_main.php','php_item.php',"<?php require __DIR__ . '/php_item.php';"],
 ]){
  const seen=[],tools=mockRead(({file_path:path})=>{
   seen.push(path)
   return path===main?source:'// dependency fixture'
  })
  await prefetch(tools,...ask({},`读取 ${main}`))
  assert.deepEqual(seen,[main,child],main)
 }
})
test('动态导入前缀与 glob 会生成可解析候选，不误报普通字符串',()=>{
 const deps=scanDependencies('src/a.ts',"const p=()=>import(`./locales/${lang}.json`)\nconst q=()=>import('./pages/' + name)\nimport.meta.glob('./views/*.vue')\nrequire.context('./icons', false, /\\.svg$/)\nconst text='import(\"../not-code.js\")'")
 assert.deepEqual(new Set(deps),new Set(['src/locales/*.json','src/pages/*','src/views/*.vue','src/icons/*']))
})
test('扩展语言静态依赖扫描覆盖 Java、C/C++、Dart、Lua、Shell 与 Python 动态导入',()=>{
 assert.deepEqual(new Set(scanDependencies('src/Main.java','import com.app.util.Helper;\nimport static org.junit.Assert.*;')),new Set(['com/app/util/Helper','org/junit/Assert/*']))
 assert.deepEqual(new Set(scanDependencies('src/a.c','#include "local.h"\n#include <common.h>')),new Set(['src/local.h','common.h']))
 assert.deepEqual(new Set(scanDependencies('lib/main.dart',"import 'src/foo.dart';\nimport 'package:app/bar.dart';\nimport 'dart:async';")),new Set(['lib/src/foo.dart','lib/bar.dart']))
 assert.deepEqual(scanDependencies('scripts/main.lua',"local m=require('utils.math')"),['scripts/utils/math.lua'])
 assert.deepEqual(scanDependencies('bin/run.sh','source ./env.sh'),['bin/env.sh'])
 const py=scanDependencies('app/main.py',"importlib.import_module('pkg.mod')\n__import__('pkg.extra')")
 assert.ok(py.includes('pkg/mod.py')&&py.includes('app/pkg/mod.py'))
})
test('动态导入的相对 glob 经 glob 工具解析并预取匹配文件',async()=>{
 const reads=[],globs=[]
 const tools={async execute({calls}){return {results:calls.map(c=>{
  const args=JSON.parse(c.arguments)
  if(c.name==='glob'){
   globs.push(args.pattern)
   return {callId:c.id,result:{value:{paths:args.pattern.includes('locales/*.json')?['src/locales/en.json','src/locales/zh.json']:[]}}}
  }
  reads.push(args.file_path)
  const text=args.file_path==='src/app.ts'?'const load=(l)=>import(`./locales/${l}.json`)':'{}'
  return {callId:c.id,result:{content:[{type:'text',text}]}}
 })}}
 }
 await prefetch(tools,...ask({},'读取 src/app.ts'))
 assert.ok(globs.some(p=>p.includes('src/locales/*.json')))
 assert.deepEqual(reads,['src/app.ts','src/locales/en.json','src/locales/zh.json'])
})
test('完全动态 import 通过局部常量和路径字面量解析',()=>{
 assert.ok(scanDependencies('src/router.js',"const pagePath = './pages/Home.js'\nimport(pagePath)").includes('src/pages/Home.js'))
 assert.ok(scanDependencies('src/router.js',"const dir = './pages/'\nimport(dir + name)").includes('src/pages/*'))
 const literals=scanDependencies('src/router.js',"const pages=['./views/a.vue','./views/b.vue']\nimport(pages[current])")
 assert.ok(literals.includes('src/views/a.vue')&&literals.includes('src/views/b.vue'))
 assert.ok(scanDependencies('src/router.js',"const page = `./pages/About.js`\nimport(`${page}`)").includes('src/pages/About.js'))
 assert.ok(scanDependencies('src/router.js',"const prefix='./pages'\nimport(`${prefix}/Home.js`)").includes('src/pages/Home.js'))
})
test('无静态前缀的动态 import 回退到变量提示目录和源文件 glob',()=>{
 const page=scanDependencies('src/router.js','import(pageName)')
 assert.ok(page.includes('src/pages/**/*'))
 const opaque=scanDependencies('src/router.js','import(someRuntimeValue)')
 assert.ok(opaque.some(x=>x.startsWith('src/**/*.{')))
 assert.ok(opaque.some(x=>x.startsWith('**/*.{')))
 const ternary=scanDependencies('src/router.js','import(cond ? a : b)')
 assert.ok(ternary.some(x=>x.startsWith('src/**/*.{')))
})
test('完全动态 import 在预取阶段经 glob 解析并受依赖上限约束',async()=>{
 const reads=[]
 const tools={async execute({calls}){return {results:calls.map(c=>{
  const args=JSON.parse(c.arguments)
  if(c.name==='glob'){
   if(args.pattern.includes('src/pages/**/*'))return {callId:c.id,result:{value:{paths:['src/pages/Home.js','src/pages/About.js']}}}
   return {callId:c.id,result:{value:{paths:[]}}}
  }
  reads.push(args.file_path)
  return {callId:c.id,result:{content:[{type:'text',text:args.file_path==='src/router.js'?'import(pageName)':'export default 1'}]}}
 })}}
 }
 await prefetch(tools,...ask({},'读取 src/router.js'))
 assert.deepEqual(reads,['src/router.js','src/pages/About.js','src/pages/Home.js'])
})
test('完全动态 import 支持多级常量、对象映射和条件分支路径',()=>{
 assert.ok(scanDependencies('src/router.js',"const base='./pages'; const part='Home.js'; const full=base+'/'+part; import(full)").includes('src/pages/Home.js'))
 const branches=scanDependencies('src/router.js',"const flag=1; import(flag?'./pages/A.js':'./pages/B.js')")
 assert.ok(branches.includes('src/pages/A.js')&&branches.includes('src/pages/B.js'))
 assert.ok(!branches.some(x=>x.startsWith('src/**/*.{')))
 const objectMap=scanDependencies('src/router.js',"const pages={home:'./pages/Home.js',about:'./pages/About.js'}; import(pages[key])")
 assert.ok(objectMap.includes('src/pages/Home.js')&&objectMap.includes('src/pages/About.js'))
})
test('运行时追踪 hook 记录实际动态 import 并写入项目缓存',async()=>{
 const project=mkdtempSync(join(tmpdir(),'flow-trace-project-'))
 const base=mkdtempSync(join(tmpdir(),'flow-trace-base-'))
 try{
  mkdirSync(join(project,'src'),{recursive:true})
  writeFileSync(join(project,'src','target.mjs'),'export const value=42\n')
  writeFileSync(join(project,'src','router.mjs'),"const someRuntimeValue='./target.mjs'\nconst mod=await import(someRuntimeValue)\nconsole.log(mod.value)\n")
  const hook=new URL('./runtime-trace-hook.mjs',import.meta.url).href
  const env={...process.env,NODE_OPTIONS:`--import=${hook}`,DSH_FLOW_TRACE_BASE:base,DSH_FLOW_TRACE_ROOT:project}
  const {stdout}=await promisify(execFile)(process.execPath,['src/router.mjs'],{cwd:project,env})
  assert.match(stdout,/42/)
  const trace=await loadRuntimeTrace(base,project)
  assert.ok(trace.get('src/router.mjs')?.has('src/target.mjs'))
 }finally{rmSync(project,{recursive:true,force:true});rmSync(base,{recursive:true,force:true})}
})
test('预取优先使用运行时追踪到的动态模块，不再依赖宽泛 glob',async()=>{
 const project=mkdtempSync(join(tmpdir(),'flow-trace-consumer-'))
 const data=mkdtempSync(join(tmpdir(),'flow-trace-data-'))
 try{
  configureRuntimeTrace(data)
  const traceDir=traceRootDir(join(data,'runtime-traces'),project)
  mkdirSync(traceDir,{recursive:true})
  writeFileSync(join(traceDir,'trace.jsonl'),JSON.stringify({p:'src/router.js',c:'src/pages/Real.js'})+'\n')
  const seen=[],tools={async execute({calls}){return {results:calls.map(c=>{
   const args=JSON.parse(c.arguments)
   if(c.name==='glob')return {callId:c.id,result:{value:{paths:[]}}}
   seen.push(args.file_path)
   return {callId:c.id,result:{content:[{type:'text',text:args.file_path==='src/router.js'?'import(someRuntimeValue)':'export default 1'}]}}
  })}}
  }
  const agent={session:{header:{cwd:project}}}
  const messages=[{role:'user',source:{kind:'user'},content:[{type:'text',text:'读取 src/router.js'}]}]
  await prefetch(tools,{agent,messages},{kind:'enter',messages},{dir:data})
  assert.deepEqual(seen,['src/router.js','src/pages/Real.js'])
 }finally{rmSync(project,{recursive:true,force:true});rmSync(data,{recursive:true,force:true})}
})
test('明确限制依赖展开时忽略运行时追踪和覆盖率候选',async()=>{
 const project=mkdtempSync(join(tmpdir(),'flow-trace-restricted-project-'))
 const data=mkdtempSync(join(tmpdir(),'flow-trace-restricted-data-'))
 try{
  configureRuntimeTrace(data)
  const traceDir=traceRootDir(join(data,'runtime-traces'),project)
  mkdirSync(traceDir,{recursive:true})
  writeFileSync(join(traceDir,'trace.jsonl'),JSON.stringify({p:'src/router.js',c:'src/pages/Traced.js'})+'\n')
  const seen=[],agent={session:{header:{cwd:project}}}
  observeCoverage(agent,['src/pages/Covered.js'])
  const tools={async execute({calls}){return {results:calls.map(c=>{
   const args=JSON.parse(c.arguments)
   if(c.name==='glob')return {callId:c.id,result:{value:{paths:[]}}}
   seen.push(args.file_path)
   return {callId:c.id,result:{content:[{type:'text',text:'export default 1'}]}}
  })}}}
  const messages=[{role:'user',source:{kind:'user'},content:[{type:'text',text:'只读取 src/router.js'}]}]
  await prefetch(tools,{agent,messages},{kind:'enter',messages},{dir:data})
  assert.deepEqual(seen,['src/router.js'])
 }finally{rmSync(project,{recursive:true,force:true});rmSync(data,{recursive:true,force:true})}
})
test('自动测试执行环境注入运行时追踪并在结束后恢复',async()=>{
 const data=mkdtempSync(join(tmpdir(),'flow-trace-env-'))
 try{
  configureRuntimeTrace(data)
  const beforeNode=process.env.NODE_OPTIONS,beforeBase=process.env.DSH_FLOW_TRACE_BASE
  let inside
  const result=await withRuntimeTraceEnvironment(async()=>{
   inside={node:process.env.NODE_OPTIONS,base:process.env.DSH_FLOW_TRACE_BASE}
   return 7
  })
  assert.equal(result,7)
  assert.match(inside.node,/runtime-trace-hook\.mjs/)
  assert.equal(inside.base,join(data,'runtime-traces'))
  assert.equal(process.env.NODE_OPTIONS,beforeNode)
  assert.equal(process.env.DSH_FLOW_TRACE_BASE,beforeBase)
 }finally{rmSync(data,{recursive:true,force:true})}
})
test('手动 shell 工具调用注入多语言追踪环境并在执行完成后恢复',async t=>{
 const {h,agent}=fixture(t)
 const keys=['NODE_OPTIONS','PYTHONPATH','RUBYLIB','RUBYOPT','PHP_INI_SCAN_DIR','DSH_FLOW_TRACE_BASE','DSH_FLOW_TRACE_ROOT']
 const before=Object.fromEntries(keys.map(key=>[key,process.env[key]]))
 const first={agent,name:'pwsh',arguments:{command:'node --test'}}
 const second={agent,name:'bash',arguments:{command:'python -c pass'}}
 await h['tools/pre-execute'](first,async()=>({kind:'allow'}))
 assert.match(process.env.NODE_OPTIONS??'',/runtime-trace-hook\.mjs/)
 assert.match(process.env.PYTHONPATH??'',/runtime-trace[\\/]python/)
 assert.match(process.env.RUBYLIB??'',/runtime-trace[\\/]ruby/)
 assert.match(process.env.RUBYOPT??'',/-rdsh_flow_runtime_trace/)
 const phpDir=(process.env.PHP_INI_SCAN_DIR??'').split(delimiter)[0]
 assert.match(phpDir,/hook-config/)
 assert.match(readFileSync(join(phpDir,'php.ini'),'utf8'),/runtime-trace-php\.php/)
 await h['tools/pre-execute'](second,async()=>({kind:'allow'}))
 await h['tools/post-execute'](first,{content:[],value:{exitCode:0}},async()=>({kind:'accept'}))
 assert.match(process.env.NODE_OPTIONS??'',/runtime-trace-hook\.mjs/)
 await h['tools/post-execute'](second,{content:[],value:{exitCode:0}},async()=>({kind:'accept'}))
 for(const key of keys)assert.equal(process.env[key],before[key],key)
})
test('Python 运行时 hook 记录实际 import 的父子文件关系',async t=>{
 const candidates=[process.env.DSH_FLOW_TEST_PYTHON,process.platform==='win32'?join(homedir(),'AppData','Local','Python','bin','python.exe'):null,'python','python3'].filter(Boolean)
 let python=null
 for(const candidate of candidates){
  try{await promisify(execFile)(candidate,['--version']);python=candidate;break}catch{}
 }
 if(!python){t.skip('Python 运行时不可用');return}
 const project=mkdtempSync(join(tmpdir(),'flow-trace-py-project-'))
 const data=mkdtempSync(join(tmpdir(),'flow-trace-py-data-'))
 try{
  mkdirSync(join(project,'src'),{recursive:true})
  writeFileSync(join(project,'src','main.py'),'import helper\nprint(helper.VALUE)\n')
  writeFileSync(join(project,'src','helper.py'),'VALUE=7\n')
  configureRuntimeTrace(data)
  const release=enterRuntimeTraceEnvironment(project)
  let stdout
  try{({stdout}=await promisify(execFile)(python,['src/main.py'],{cwd:project}))}finally{release()}
  assert.match(stdout,/7/)
  const trace=await loadRuntimeTrace(join(data,'runtime-traces'),project)
  assert.ok(trace.get('src/main.py')?.has('src/helper.py'),JSON.stringify([...trace]))
 }finally{rmSync(project,{recursive:true,force:true});rmSync(data,{recursive:true,force:true})}
})
test('Ruby 运行时 hook 记录实际 require_relative 的父子文件关系',async t=>{
 const ruby=await findRuntime('DSH_FLOW_TEST_RUBY','ruby',['-v'])
 if(!ruby){t.skip('Ruby 运行时不可用');return}
 const project=mkdtempSync(join(tmpdir(),'flow-trace-ruby-project-'))
 const data=mkdtempSync(join(tmpdir(),'flow-trace-ruby-data-'))
 try{
  mkdirSync(join(project,'src'),{recursive:true})
  writeFileSync(join(project,'src','main.rb'),"require_relative 'helper'\nputs DSH_HELPER_VALUE\n")
  writeFileSync(join(project,'src','helper.rb'),'DSH_HELPER_VALUE = 7\n')
  configureRuntimeTrace(data)
  const release=enterRuntimeTraceEnvironment(project)
  let stdout
  try{({stdout}=await promisify(execFile)(ruby,['src/main.rb'],{cwd:project}))}finally{release()}
  assert.match(stdout,/7/)
  const trace=await loadRuntimeTrace(join(data,'runtime-traces'),project)
  assert.ok(trace.get('src/main.rb')?.has('src/helper.rb'),JSON.stringify([...trace]))
 }finally{rmSync(project,{recursive:true,force:true});rmSync(data,{recursive:true,force:true})}
})
test('PHP 运行时 hook 记录实际 include 的父子文件关系',async t=>{
 const php=await findRuntime('DSH_FLOW_TEST_PHP','php',['-v'])
 if(!php){t.skip('PHP 运行时不可用');return}
 const project=mkdtempSync(join(tmpdir(),'flow-trace-php-project-'))
 const data=mkdtempSync(join(tmpdir(),'flow-trace-php-data-'))
 try{
  mkdirSync(join(project,'src'),{recursive:true})
  writeFileSync(join(project,'src','main.php'),"<?php require __DIR__ . '/helper.php'; echo dsh_helper_value();\n")
  writeFileSync(join(project,'src','helper.php'),'<?php function dsh_helper_value(){ return 7; }\n')
  configureRuntimeTrace(data)
  const release=enterRuntimeTraceEnvironment(project)
  let stdout
  try{({stdout}=await promisify(execFile)(php,['src/main.php'],{cwd:project}))}finally{release()}
  assert.match(stdout,/7/)
  const trace=await loadRuntimeTrace(join(data,'runtime-traces'),project)
  assert.ok(trace.get('src/main.php')?.has('src/helper.php'),JSON.stringify([...trace]))
 }finally{rmSync(project,{recursive:true,force:true});rmSync(data,{recursive:true,force:true})}
})
test('构建清单接入 Vite 模块图并优先作为预取依赖',async()=>{
 clearBuildManifestCache()
 const project=mkdtempSync(join(tmpdir(),'flow-build-vite-'))
 try{
  mkdirSync(join(project,'dist','.vite'),{recursive:true})
  writeFileSync(join(project,'dist','.vite','manifest.json'),JSON.stringify({
   'src/router.ts':{file:'assets/router.js',src:'src/router.ts',dynamicImports:['src/pages/Home.tsx']},
   'src/pages/Home.tsx':{file:'assets/Home.js',src:'src/pages/Home.tsx'},
  }))
  const manifests=await loadBuildManifests(project)
  assert.deepEqual(manifests.edges.get('src/router.ts'),['src/pages/Home.tsx'])
  const seen=[],tools={async execute({calls}){return {results:calls.map(c=>{
   const args=JSON.parse(c.arguments)
   if(c.name==='glob')return {callId:c.id,result:{value:{paths:[]}}}
   seen.push(args.file_path)
   return {callId:c.id,result:{content:[{type:'text',text:args.file_path==='src/router.ts'?'const marker=1':'export default 1'}]}}
  })}}
  }
  const agent={session:{header:{cwd:project}}}
  await prefetch(tools,...ask(agent,'读取 src/router.ts'))
  assert.deepEqual(seen,['src/router.ts','src/pages/Home.tsx'])
 }finally{rmSync(project,{recursive:true,force:true})}
})
test('构建清单接入 Rollup 模块图和 Webpack stats 的模块关系',async()=>{
 clearBuildManifestCache()
 const project=mkdtempSync(join(tmpdir(),'flow-build-rollup-'))
 try{
  mkdirSync(join(project,'dist'),{recursive:true})
  const entry=join(project,'src','entry.js'),lazy=join(project,'src','lazy.js')
  writeFileSync(join(project,'dist','rollup-manifest.json'),JSON.stringify({output:[
   {fileName:'assets/entry.js',moduleIds:[entry],dynamicImports:['assets/lazy.js']},
   {fileName:'assets/lazy.js',moduleIds:[lazy]},
  ]}))
  writeFileSync(join(project,'stats.json'),JSON.stringify({modules:[
   {identifier:join(project,'src','parent.ts'),nameForCondition:join(project,'src','parent.ts')},
   {identifier:join(project,'src','child.ts'),nameForCondition:join(project,'src','child.ts'),reasons:[
    {moduleIdentifier:join(project,'src','parent.ts'),type:'import()'},
   ]},
  ]}))
  const manifests=await loadBuildManifests(project)
  assert.deepEqual(manifests.edges.get('src/entry.js'),['src/lazy.js'])
  assert.deepEqual(manifests.edges.get('src/parent.ts'),['src/child.ts'])
 }finally{rmSync(project,{recursive:true,force:true})}
})
test('构建清单接入 Next.js 路由清单并按路由定位源码',async()=>{
 clearBuildManifestCache()
 const project=mkdtempSync(join(tmpdir(),'flow-build-next-'))
 try{
  mkdirSync(join(project,'.next','server'),{recursive:true})
  writeFileSync(join(project,'.next','server','pages-manifest.json'),JSON.stringify({
   '/dashboard':'pages/dashboard.js',
   '/settings':'pages/settings.js',
  }))
  writeFileSync(join(project,'.next','server','app-paths-manifest.json'),JSON.stringify({
   '/profile/page':'app/profile/page.js',
  }))
  const manifests=await loadBuildManifests(project)
  assert.ok(manifests.routes.get('/dashboard').some(pattern=>pattern.includes('src/pages/dashboard.tsx')))
  assert.ok(manifests.routes.get('/settings').length>0)
  assert.ok(manifests.routes.get('/profile').some(pattern=>pattern.includes('src/app/profile/page.tsx')))
  assert.ok(manifests.routes.get('/profile').some(pattern=>pattern.includes('src/app/profile/layout.tsx')))
  assert.ok(matchBuildRoutes(manifests.routes,'分析 /dashboard 页面').length>0)
  assert.equal(matchBuildRoutes(manifests.routes,'分析 /dashboard-extra 页面').length,0)
  const seen=[],tools={async execute({calls}){return {results:calls.map(c=>{
   const args=JSON.parse(c.arguments)
   if(c.name==='glob'){
    const paths=args.pattern.includes('dashboard')?['src/pages/dashboard.tsx']:[]
    return {callId:c.id,result:{value:{paths}}}
   }
   seen.push(args.file_path)
   return {callId:c.id,result:{content:[{type:'text',text:'export default 1'}]}}
  })}}
  }
  const agent={session:{header:{cwd:project}}}
  await prefetch(tools,...ask(agent,'分析 /dashboard 页面'))
  assert.deepEqual(seen,['src/pages/dashboard.tsx'])
 }finally{rmSync(project,{recursive:true,force:true})}
})
test('多语言追问、换任务和回到上一任务识别',async t=>{
  const {step,tool,stats}=fixture(t)
  await step(1,'修复首页')
  await tool('edit',{file_path:'a.js'})
  let turn=2
  for(const text of ['继续','continúa','progreso','résumé','Fortschritt','まとめ','진행']){
    await step(1,text,turn++)
    assert.equal((await stats()).task.turn,1,text)
  }
  await step(1,'nueva tarea',30)
  assert.equal((await stats()).task.turn,30)
  await step(1,'vuelve a la tarea anterior',31)
  assert.equal((await stats()).task.turn,1)
})

test('多语言验收审计识别测试、覆盖率和语义验收',()=>{
  const cases=[
    ['Corrige src/a.js y src/b.js. Ejecuta las pruebas y mide la cobertura','La interfaz debe verse correcta'],
    ['Corrige src/a.js et src/b.js. Exécute les tests et mesure la couverture','L’expérience utilisateur doit être correcte'],
    ['Repariere src/a.js und src/b.js. Tests ausführen und Abdeckung messen','Die Oberfläche muss korrekt aussehen'],
    ['src/a.js と src/b.js を修正し、テストを実行してカバレッジを測る','画面の使いやすさを確認する'],
    ['src/a.js 와 src/b.js 수정하고 테스트 실행 및 커버리지 측정','화면 사용성을 확인한다']
  ]
  for(const [goal,acceptance] of cases){
    const missing=auditPlan(goal,[{title:'修复 a',acceptance:'功能正确',files:['src/a.js']}])
    const codes=new Set(missing.map(x=>x.code))
    assert.ok(codes.has('missing-file'),goal)
    assert.ok(codes.has('missing-verification'),goal)
    assert.ok(codes.has('missing-coverage'),goal)
    const semantic=auditPlan(goal,[{title:'修复并验证',acceptance,dependsOn:[],files:['src/a.js','src/b.js'],test:true,command:'npm test',coverageRequired:true,minimumCoverage:80,autoAccept:true}])
    assert.ok(semantic.some(x=>x.code==='unsafe-auto-accept'),goal)
  }
})

test('多语言修改、测试识别与只读限制',()=>{
  for(const text of [
    'Corrige el error y ejecuta las pruebas',
    'Corrige le bug et exécute les tests',
    'Behebe den Fehler und führe Tests aus',
    '修正してテストを実行して',
    '수정하고 테스트 실행해'
  ]){
    const turn=startTurn(text,{key:'k',edits:0},1)
    assert.equal(turn.check,true,text)
    assert.equal(turn.skip,false,text)
  }
  for(const text of [
    'No modifiques el archivo, solo lee',
    'Ne modifie pas le fichier',
    'Nicht ändern, nur lesen',
    '変更しないで',
    '수정하지 마'
  ]){
    const turn=startTurn(text,{key:'k',edits:0},1)
    assert.equal(turn.skip,true,text)
    assert.equal(turn.check,false,text)
  }
})

test('多语言依赖预测与否定限制',()=>{
  const learn=()=>{const a={};for(const p of ['a.js','b.js','a.js','b.js'])observe(a,p,'');return a}
  for(const text of ['analiza las dependencias','analyse les dépendances','Abhängigkeiten anzeigen','分析依赖','依存関係を分析して','의존성 분석']){
    assert.deepEqual(predict(learn(),['a.js'],text),['b.js'],text)
  }
  for(const text of ['analiza las dependencias sin dependencias','analyse les dépendances sans dépendances','Abhängigkeiten anzeigen ohne Abhängigkeiten','анализируй зависимости без зависимостей','依存関係を分析して 依存なし','의존성 분석 의존성 없이']){
    assert.deepEqual(predict(learn(),['a.js'],text),[],text)
  }
})

test('多语言文件请求列表连词与碎片化任务清单',async t=>{
  for(const text of ['lee a.js y b.js','lis a.js et b.js','Lese a.js und b.js','leia a.js e b.js','прочитай a.js и b.js','読んで a.js と b.js','읽어줘 a.js 과 b.js']){
    assert.deepEqual(requestedFiles(text),['a.js','b.js'],text)
  }
  const {step,tool,stats}=fixture(t)
  await step(1,'Corrige a.js y ejecuta las pruebas, luego informe el resultado')
  await tool('edit',{file_path:'a.js'})
  const items=(await stats()).checklist
  assert.ok(items.some(item=>item.test),JSON.stringify(items))
  assert.ok(items.some(item=>item.files.includes('a.js')),JSON.stringify(items))
})

test('结构化测试报告优先于文本启发式并保持未知输出保守',()=>{
 const check=(text,value={exitCode:0})=>verification({name:'bash',arguments:{command:'npm test'}},{content:[{type:'text',text}],value})
 assert.equal(check('✔ handles 1 failed request\nℹ tests 1\nℹ pass 1\nℹ fail 0'),'passed')
 assert.equal(check('all good\ncustom runner output'),'unknown')
 const xmlOk='<?xml version="1.0"?><testsuites><testsuite name="x" tests="3" failures="0" errors="0" skipped="0"><testcase name="a"/></testsuite></testsuites>'
 const xmlFail='<testsuite tests="3" failures="1" errors="0" skipped="0"><testcase name="a"><failure/></testcase></testsuite>'
 assert.equal(check(xmlOk),'passed');assert.equal(check(xmlFail),'failed')
 assert.equal(check('{"numTotalTests":2,"numPassedTests":2,"numFailedTests":0,"success":true}'),'passed')
 assert.equal(check('{"numTotalTests":2,"numPassedTests":1,"numFailedTests":1,"success":false}'),'failed')
 assert.equal(check('{"stats":{"tests":4,"passes":4,"failures":0,"pending":0}}'),'passed')
 assert.equal(check('TAP version 13\n1..2\nok 1 - a\nok 2 - b'),'passed')
 assert.equal(check('TAP version 13\n1..2\nok 1 - a\nnot ok 2 - b'),'failed')
 const goOk='{"Action":"pass","Package":"p","Test":"TestA"}\n{"Action":"pass","Package":"p","Test":"TestB"}'
 const goFail='{"Action":"pass","Package":"p","Test":"TestA"}\n{"Action":"fail","Package":"p","Test":"TestB"}'
 assert.equal(check(goOk),'passed');assert.equal(check(goFail),'failed')
})

test('计划测试报告文件可提供结构化判定',async t=>{
 const {agent,j,step,tool,stats,h}=fixture(t),text='修复 parser.js 并运行测试'
 await step(1,text)
 await h.flow_progress({action:'plan',items:[{
  title:'验证 parser.js',acceptance:'parser.js 测试通过',files:['parser.js'],test:true,command:'node --test parser.test.js',testReport:'reports/junit.xml'
 }]},{agent})
 const turn=startTurn(text,j.binding(agent),1);await tool('edit',{file_path:'parser.js'})
 const calls=[]
 const tools={async execute({calls:[c]}){const args=JSON.parse(c.arguments);calls.push(c.name)
  if(c.name==='read')return {results:[{callId:c.id,result:{content:[{type:'text',text:'<path>reports/junit.xml</path>\n<type>file</type>\n<content>\n1: <testsuite tests="2" failures="0" errors="0" skipped="0">\n2: <testcase name="a"/>\n3: <testcase name="b"/>\n4: </testsuite>\n(End of file - total 4 lines)\n</content>'}]}}]}
  return {results:[{callId:c.id,result:{value:{exitCode:0},content:[{type:'text',text:'custom runner summary'}]}}]}
 }}
 await review(tools,j,{agent,turn:1},turn)
 assert.deepEqual(calls,[process.platform==='win32'?'pwsh':'bash','read'])
 const state=(await stats()).task
 assert.equal(state.check,'passed')
 assert.ok(state.evidence.some(item=>item.file==='parser.js'))
})

test('计划审计提取多需求片段并提示拆分或遗漏',()=>{
 const missing=auditPlan('实现解析器并接入应用',[{title:'实现解析器',acceptance:'解析器正确处理输入',files:['src/parser.js']}])
 assert.ok(missing.some(item=>item.code==='missing-requirement'&&/接入应用/.test(item.clause)))
 assert.ok(missing.some(item=>item.code==='plan-too-coarse'))
 const revised=auditPlan('实现解析器并接入应用',[
  {title:'实现解析器',acceptance:'解析器正确处理输入',files:['src/parser.js']},
  {title:'接入应用',acceptance:'应用调用解析器显示结果',dependsOn:[1],files:['src/app.js']}
 ])
 assert.deepEqual(revised,[])
})

test('覆盖率解析拒绝缺少表头表格和异常比例',()=>{
 assert.deepEqual(parseCoverage('src/a.js | 80 | 50 | 100 | 90 |',['src/a.js']),[])
 assert.deepEqual(parseCoverage('File | % Stmts | % Branch | % Funcs | % Lines |\n--- | --- | --- | --- | --- |\nsrc/a.js | 80 | 50 | 100 | 101 |',['src/a.js']),[])
 assert.deepEqual(parseCoverage('TN:\nSF:src/a.js\nLF:10\nLH:11\nend_of_record',['src/a.js']),[])
 assert.deepEqual(parseCoverage('<coverage><packages><package><classes><class filename="src/a.js" line-rate="1.5"/></classes></package></packages></coverage>',['src/a.js']),[])
 assert.deepEqual(parseCoverage('File | % Stmts | % Branch | % Funcs | % Lines |\n--- | --- | --- | --- | --- |\nsrc/a.js | 80 | 50 | 100 | 90 |',['src/a.js']),[{file:'src/a.js',linePercent:90,branchPercent:50,functionPercent:100,format:'istanbul-text'}])
})

test('计划拒绝无测试关联或越界的测试报告路径',async t=>{
 const {agent,h,step}=fixture(t);await step(1,'实现工作流')
 await assert.rejects(h.flow_progress({action:'plan',items:[{title:'只做实现',acceptance:'完成',testReport:'reports/junit.xml'}]},{agent}))
 await assert.rejects(h.flow_progress({action:'plan',items:[{title:'测试',acceptance:'通过',test:true,testReport:'../junit.xml'}]},{agent}))
})

test('运行时直接发布 tools/stream，不再依赖宿主补丁桥',()=>{
 const old=globalThis[HOST_STREAM_BRIDGE_KEY]
 delete globalThis[HOST_STREAM_BRIDGE_KEY]
 try{
  assert.equal(hostStreamingAvailable(),true)
  const events=[]
  const agent={dispatch:{emit:(name,payload)=>events.push({name,payload})}}
  assert.equal(publishHostStreamItem(agent,'call-1',{index:1,total:2,remaining:1,item:{path:'a.js'}}),true)
  assert.equal(events.length,1)
  assert.equal(events[0].name,'tools/stream')
  assert.equal(events[0].payload.tool,'flow_read')
  assert.equal(events[0].payload.callId,'call-1')
  assert.equal(events[0].payload.index,1)
  assert.equal(events[0].payload.remaining,1)
 }finally{
  if(old===undefined)delete globalThis[HOST_STREAM_BRIDGE_KEY]
  else globalThis[HOST_STREAM_BRIDGE_KEY]=old
 }
})

test('模型并发限制通过 llm/stream 运行时生效并遵守上限与排队',async()=>{
 const old=process.env.DSH_FLOW_MAX_MODEL_CONCURRENCY
 process.env.DSH_FLOW_MAX_MODEL_CONCURRENCY='2'
 resetHostRuntimeForTests()
 const listeners={}
 const ctx={on:(name,fn)=>{listeners[name]=fn;return()=>{delete listeners[name]}}}
 const dispose=registerLiveModelLimit(ctx)
 try{
  assert.equal(typeof listeners['llm/stream'],'function')
  let active=0,max=0
  const gates=[]
  const next=()=>{
   return (async function*(){
    active++;max=Math.max(max,active)
    let resolveGate
    const gate=new Promise(resolve=>{resolveGate=resolve;gates.push(resolve)})
    try{
     yield {id:'chunk'}
     await gate
    }finally{active--}
   })()
  }
  const s1=listeners['llm/stream']({},next)
  const s2=listeners['llm/stream']({},next)
  const s3=listeners['llm/stream']({},next)
  const first=await s1.next()
  assert.equal(first.value.id,'chunk')
  const second=await s2.next()
  assert.equal(second.value.id,'chunk')
  const thirdPending=s3.next()
  assert.deepEqual(modelConcurrencyStats(),{limit:2,active:2,queued:1})
  assert.equal(max,2)
  gates.shift()()
  await s1.next()
  const third=await thirdPending
  assert.equal(third.value.id,'chunk')
  assert.equal(max,2)
  assert.deepEqual(modelConcurrencyStats(),{limit:2,active:2,queued:0})
  gates.shift()()
  await s2.next()
  const s3Pending=s3.next()
  await new Promise(resolve=>setTimeout(resolve,0))
  gates.shift()()
  await s3Pending
  await s1.return();await s2.return();await s3.return()
  assert.equal(modelConcurrencyStats().active,0)
 }finally{
  dispose()
  resetHostRuntimeForTests()
  if(old===undefined)delete process.env.DSH_FLOW_MAX_MODEL_CONCURRENCY
  else process.env.DSH_FLOW_MAX_MODEL_CONCURRENCY=old
 }
})

test('运行时在下一步自动预取 flow_read 续读并避免重复',async()=>{
 resetHostRuntimeForTests()
 const continuationResult=cursor=>JSON.stringify({status:'ready',results:[{path:'b.js',content:'export const b=1'}],remaining:cursor==='c1'?1:0,continuation:cursor==='c1'?{tool:'flow_read_next',arguments:{cursor:'c2'},remaining:1}:undefined})
 const events=[
  {type:'turn/start',data:{turn:1}},
  {type:'step/start',data:{turn:1,step:1}},
  {type:'tool/result',data:{message:{role:'tool',source:{kind:'tool',callId:'x'},content:[{type:'text',text:JSON.stringify({status:'ready',results:[{path:'a.js'}],remaining:2,continuation:{tool:'flow_read_next',arguments:{cursor:'c1'},remaining:2}})}]}}},
  {type:'step/end',data:{turn:1,step:1}},
 ]
 const agent={session:{snapshotEvents:()=>events}}
 const calls=[]
 const tools={execute:async input=>{
  calls.push(input)
  const id=input.calls[0].id
  return {results:[{callId:id,result:{isError:false,content:[{type:'text',text:continuationResult('c1')}]}}]}
 }}
 const decision={kind:'enter',messages:[]}
 const contexts=await runtimeContinuationContexts(tools,agent,decision,undefined)
 assert.equal(calls.length,1)
 assert.equal(calls[0].calls[0].name,'flow_read_next')
 assert.deepEqual(JSON.parse(calls[0].calls[0].arguments),{cursor:'c1'})
 assert.equal(contexts.length,1)
 assert.equal(contexts[0].role,'user')
 assert.equal(contexts[0].source.kind,'dsh-flow-continuation')
 assert.equal(contexts[0].source.summary,'prefetched continuation (remaining 1)')
 assert.match(contexts[0].content[0].text,/b\.js/)
 // Same agent/cursor is not fetched twice, and an already injected legacy context suppresses the live one.
 assert.deepEqual(await runtimeContinuationContexts(tools,agent,decision,undefined),[])
 assert.deepEqual(await runtimeContinuationContexts(tools,agent,{kind:'enter',messages:[{source:{kind:'dsh-flow-continuation'}}]},undefined),[])
})

test('默认渐进读取无需宿主补丁即可单次流式收齐并直接发布 tools/stream',async()=>{
 const old=globalThis[HOST_STREAM_BRIDGE_KEY];delete globalThis[HOST_STREAM_BRIDGE_KEY]
 try{
  const registered={},events=[]
  const agent={dispatch:{emit:(name,payload)=>events.push({name,payload})}}
  const tools={register:tool=>{registered[tool.name]=tool},async execute({calls:[call]}){const path=JSON.parse(call.arguments).file_path;return {results:[{callId:call.id,result:{content:[{type:'text',text:`${path}\nline\n(End of file - total 2 lines)`}]}}]}}}
  registerWorkflow({tools})
  const result=JSON.parse(await registered.flow_read.execute({paths:['a.js','b.js'],progressive:true},{agent,callId:'call-stream'}))
  assert.equal(result.streamed,true)
  assert.equal(result.status,'done')
  assert.equal(result.remaining,0)
  assert.equal(result.results.length,2)
  assert.equal(events.length,2)
  assert.equal(events[0].name,'tools/stream')
  assert.equal(events[0].payload.tool,'flow_read')
  assert.equal(events[0].payload.callId,'call-stream')
  assert.equal(events[0].payload.type,'item')
 }finally{
  if(old===undefined)delete globalThis[HOST_STREAM_BRIDGE_KEY];else globalThis[HOST_STREAM_BRIDGE_KEY]=old
 }
})

test('停用插件时显式释放模型与工具并发、路由及后续步骤回调',async()=>{
 const oldLimit=process.env.DSH_FLOW_MAX_MODEL_CONCURRENCY
 process.env.DSH_FLOW_MAX_MODEL_CONCURRENCY='2'
 resetHostRuntimeForTests()
 const listeners={},disposers=[]
 const ctx={
  tools:{register(){}},
  systemPrompt:{section(){},context(){}},
  on(name,fn){listeners[name]=fn;const off=()=>{if(listeners[name]===fn)delete listeners[name]};disposers.push(off);return off},
  effect(fn){const dispose=fn();disposers.push(dispose);return dispose},
 }
 try{
  apply(ctx)
  const preStep=listeners['agent/pre-step']
  assert.equal(typeof preStep,'function')
  // Simulate Cordis fiber disposal in reverse effect order.
  const disposeAll=()=>{for(const dispose of disposers.splice(0).reverse())dispose?.()}
  disposeAll()
  for(const name of ['llm/stream','tools/execute','tools/pre-execute','tools/post-execute','agent/pre-step','agent/turn-stopping']){
   assert.equal(listeners[name],undefined,name)
  }
  // A handler already captured before unload must not inject tracking after dispose.
  const event={agent:{session:{header:{id:'s1',cwd:'C:/tmp'},snapshotEvents:()=>[]}},step:1,turn:1,messages:[]}
  const decision={kind:'enter',messages:[]}
  assert.equal(await preStep(event,async()=>decision),decision)
 }finally{
  resetHostRuntimeForTests()
  if(oldLimit===undefined)delete process.env.DSH_FLOW_MAX_MODEL_CONCURRENCY
  else process.env.DSH_FLOW_MAX_MODEL_CONCURRENCY=oldLimit
 }
})

test('停用插件立即恢复解释器追踪环境变量并释放未完成的 shell 追踪',async()=>{
 const keys=['NODE_OPTIONS','DSH_FLOW_TRACE_BASE','DSH_FLOW_TRACE_ROOT','PYTHONPATH','RUBYLIB','RUBYOPT','PHP_INI_SCAN_DIR']
 const saved=Object.fromEntries(keys.map(key=>[key,process.env[key]]))
 const oldLimit=process.env.DSH_FLOW_MAX_MODEL_CONCURRENCY
 process.env.DSH_FLOW_MAX_MODEL_CONCURRENCY='2'
 resetHostRuntimeForTests()
 const dir=mkdtempSync(join(tmpdir(),'dsh-flow-dispose-'))
 const hooks={}
 const ctx={tools:{register(){}},systemPrompt:{section(){},context(){}},on(name,fn){hooks[name]=fn}}
 const journal={dir,binding(){return null},context(){return ''}}
 const stop=install(ctx,journal)
 try{
  const exec={name:'pwsh',callId:'trace-1',agent:{session:{header:{cwd:dir}}}}
  await hooks['tools/pre-execute'](exec,async()=>({kind:'allow'}))
  assert.match(process.env.NODE_OPTIONS??'',/runtime-trace-hook\.mjs/)
  assert.equal(process.env.DSH_FLOW_TRACE_ROOT,dir)
  stop()
  for(const key of keys) assert.equal(process.env[key],saved[key],key)
 }finally{
  stop()
  resetHostRuntimeForTests()
  if(oldLimit===undefined)delete process.env.DSH_FLOW_MAX_MODEL_CONCURRENCY
  else process.env.DSH_FLOW_MAX_MODEL_CONCURRENCY=oldLimit
  rmSync(dir,{recursive:true,force:true})
 }
})

test('停用模型并发限制会放行排队请求且不遗留监听',async()=>{
 const old=process.env.DSH_FLOW_MAX_MODEL_CONCURRENCY
 process.env.DSH_FLOW_MAX_MODEL_CONCURRENCY='1'
 resetHostRuntimeForTests()
 let listenerCount=0
 const ctx={on(name,fn){listenerCount++; return ()=>{listenerCount--;if(listenerCount<0)listenerCount=0}}}
 const dispose=registerLiveModelLimit(ctx)
 try{
  const releaseFirst=await acquireModelSlot()
  const pending=acquireModelSlot()
  assert.deepEqual(modelConcurrencyStats(),{limit:1,active:1,queued:1})
  dispose()
  const releaseSecond=await Promise.race([pending,new Promise((_,reject)=>setTimeout(()=>reject(new Error('dispose left model request queued')),150))])
  assert.equal(listenerCount,0)
  assert.deepEqual(modelConcurrencyStats(),{limit:1,active:0,queued:0})
  releaseFirst()
  releaseSecond()
 }finally{
  dispose()
  resetHostRuntimeForTests()
  if(old===undefined)delete process.env.DSH_FLOW_MAX_MODEL_CONCURRENCY
  else process.env.DSH_FLOW_MAX_MODEL_CONCURRENCY=old
 }
})

test('停用工具并发限制会放行排队调用且保留清理后的状态',async()=>{
 const previous=configureHostConcurrency(1)
 let listener
 const dispose=registerHostConcurrency({on(name,fn){listener=fn;return()=>{if(listener===fn)listener=undefined}}})
 let releaseFirst
 try{
  const first=listener({name:'read',callId:'a'},async()=>{
   await new Promise(resolve=>{releaseFirst=resolve})
   return 'first'
  })
  const second=listener({name:'read',callId:'b'},async()=>'second')
  await new Promise(resolve=>setTimeout(resolve,0))
  assert.equal(typeof releaseFirst,'function')
  dispose()
  const result=await Promise.race([second,new Promise((_,reject)=>setTimeout(()=>reject(new Error('dispose left tool call queued')),150))])
  assert.equal(result,'second')
  assert.equal(listener,undefined)
  assert.equal(hostConcurrencyLimit(),1)
  releaseFirst()
  assert.equal(await first,'first')
 }finally{
  dispose()
  configureHostConcurrency(previous)
 }
})

test('预算裁剪首行超过配额时保留完整首行并返回下一行号',async()=>{
 const line=`1: ${'x'.repeat(1000)}`
 const text=`${line}\n2: second line\n3: third line\n(End of file - total 3 lines)`
 const report=JSON.parse(await batch(mockRead(()=>text),{paths:['min.js']},{agent:{}},200))
 const row=report.results[0]
 assert.equal(row.clipped,true)
 assert.equal(row.text,line)
 assert.equal(row.resumeLine,2)
 assert.equal(row.nextLine,2)
})

test('预算裁剪首行超长时保持配额且不伪造下一行号',async()=>{
 const line=`1: ${'x'.repeat(6000)}`
 const text=`${line}\n2: tail\n(End of file - total 2 lines)`
 const report=JSON.parse(await batch(mockRead(()=>text),{paths:['huge.min.js']},{agent:{}},200))
 const row=report.results[0]
 assert.equal(row.clipped,true)
 assert.equal(row.partialLine,true)
 assert.equal(row.text.length,200)
 assert.equal(row.nextLine,undefined)
 assert.equal(row.resumeLine,undefined)
})

test('流式渐进读取折叠完整同文并在交付后建立可复用基准',async()=>{
 const body=Array.from({length:30},(_,i)=>`${i+1}: ${'same content '.repeat(4)}`).join('\n')+'\n(End of file - total 30 lines)'
 const tools=mockRead(()=>body)
 const agent={}
 const first=[]
 for await(const event of streamRead(tools,{paths:['a.js','b.js']},{agent}))if(event.type==='item')first.push(event.result)
 assert.equal(first[0].path,'a.js')
 assert.equal(first[0].text,body)
 assert.equal(first[1].path,'b.js')
 assert.equal(first[1].sameTextAs,'a.js')
 assert.equal(first[1].text,undefined)
 assert.ok(memory(agent).anchors.has('a.js'))
 begin(agent,1,true)
 const later=[]
 for await(const event of streamRead(tools,{paths:['c.js']},{agent}))if(event.type==='item')later.push(event.result)
 assert.equal(later[0].path,'c.js')
 assert.equal(later[0].reuse,'a.js')
 assert.equal(later[0].text,undefined)
})

test('流式渐进显式 offset 始终返回正文，显式 limit 只去重不做增量复用',async()=>{
 const body=Array.from({length:30},(_,i)=>`${i+1}: ${'same content '.repeat(4)}`).join('\n')+'\n(End of file - total 30 lines)'
 const tools=mockRead(()=>body)
 const offsetAgent={session:{header:{id:'stream-offset-session'}}}
 const offsetResults=[]
 for await(const event of streamRead(tools,{paths:['a.js','b.js'],offset:1},{agent:offsetAgent}))if(event.type==='item')offsetResults.push(event.result)
 assert.equal(offsetResults[0].text,body)
 assert.equal(offsetResults[1].text,body)
 assert.equal(offsetResults[1].sameTextAs,undefined)

 const limitAgent={session:{header:{id:'stream-limit-session'}}}
 begin(limitAgent,1,true)
 encode(limitAgent,'base.js',body)
 begin(limitAgent,2,true)
 const limitResults=[]
 for await(const event of streamRead(tools,{paths:['copy.js'],limit:200},{agent:limitAgent}))if(event.type==='item')limitResults.push(event.result)
 assert.equal(limitResults[0].text,body)
 assert.equal(limitResults[0].reuse,undefined)
})

test('渐进读取仅在交付时建立基准，并在交付后复用已有完整正文',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'flow-progressive-anchor-'));t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const body=Array.from({length:30},(_,i)=>`${i+1}: ${'same content '.repeat(4)}`).join('\n')+'\n(End of file - total 30 lines)'
 const slowTools={async execute({calls:[call]}){await new Promise(r=>setTimeout(r,80));return {results:[{callId:call.id,result:{content:[{type:'text',text:body}]}}]}}}
 const abortedAgent={session:{header:{id:'progressive-abort-session'}}}
 const controller=new AbortController()
 const pending=startProgressive(slowTools,{paths:['aborted.js']},{agent:abortedAgent,signal:controller.signal},{dir})
 setTimeout(()=>controller.abort(),5)
 const cancelled=JSON.parse(await pending)
 assert.equal(cancelled.status,'cancelled')
 await new Promise(r=>setTimeout(r,120))
 assert.equal(memory(abortedAgent).anchors.has('aborted.js'),false)

 const tools=mockRead(()=>body)
 const freshAgent={}
 const delivered=JSON.parse(await startProgressive(tools,{paths:['fresh.js']},{agent:freshAgent}))
 assert.equal(delivered.results[0].text,body)
 assert.ok(memory(freshAgent).anchors.has('fresh.js'))

 const reusedAgent={}
 begin(reusedAgent,1,true)
 encode(reusedAgent,'base.js',body)
 begin(reusedAgent,2,true)
 const reused=JSON.parse(await startProgressive(tools,{paths:['copy.js']},{agent:reusedAgent}))
 assert.equal(reused.results[0].reuse,'base.js')
 assert.equal(reused.results[0].text,undefined)
})

test('resetReadCursors 删除磁盘检查点后旧游标不能复活',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'flow-cursor-reset-'));t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const tools={async execute({calls:[call]}){const path=JSON.parse(call.arguments).file_path;if(path==='slow.js')await new Promise(r=>setTimeout(r,60));return {results:[{callId:call.id,result:{content:[{type:'text',text:`${path}\n(End of file - total 1 lines)`}]}}]}}}
 const agent={session:{header:{id:'cursor-reset-session'}}}
 const first=JSON.parse(await startProgressive(tools,{paths:['fast.js','slow.js']},{agent},{dir}))
 assert.equal(first.results[0].path,'fast.js')
 assert.equal(readdirSync(join(dir,'cursors')).length,1)
 resetReadCursors(agent,dir)
 assert.equal(readdirSync(join(dir,'cursors')).length,0)
 await new Promise(r=>setTimeout(r,80))
 await assert.rejects(()=>nextProgressive(agent,first.cursor,{dir,tools}),/读取游标不存在/)
})

