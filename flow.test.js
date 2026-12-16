import test from 'node:test'
import assert from 'node:assert/strict'
import { tracker, auditPlan } from './tracker.js'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, utimesSync } from 'node:fs'
import { apply, install } from './index.js'
import { batch, progress, compact, prefetch, requestedFiles, completeRead, registerWorkflow, resetReadCursors, flowReadStream } from './workflow.js'
import { mkdtemp, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseCoverage } from './coverage.js'
import { scanDependencies } from './dependencies.js'
import { analyzeDependencies, parseAnalyzerOutput } from './analyzers.js'
import { evaluatePlanCases } from './plan-eval.mjs'
import { executeToolStream, supportsToolStream } from './stream-adapter.js'
import { validTestCommand } from './commands.js'
import { detectTestRunners } from './runners.js'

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
    return result.messages[0].content
  }
  for(const text of ['不要读 a.txt','速读 a.txt','速读 ../a.txt\n统计','速读 *.txt\n统计']) await run(text)
  await run('速读 a.txt\n统计','reject')
  await run('速读 a.txt\n统计','enter','runtime-context')
  assert.equal(calls.length,0)
  const content=await run('速读 a.txt、目录/b.csv\n统计')
  assert.equal(calls[0].calls.length,2)
  assert.match(content[1].text,/value=91/)
})

test('日常中文、路径、引号和文件列表无需速读前缀',()=>{
  assert.deepEqual(requestedFiles('帮我对比 a.txt 和 b.txt 有什么区别'),['a.txt','b.txt'])
  assert.deepEqual(requestedFiles('请分析`src\\main.ts`和“目录/数据.csv”的内容'),['src/main.ts','目录/数据.csv'])
  assert.deepEqual(requestedFiles('读a.txt、b.txt、a.txt，计算总和'),['a.txt','b.txt'])
  assert.deepEqual(requestedFiles('看看 package.json 里的依赖'),['package.json'])
  assert.deepEqual(requestedFiles('Compare a.txt and b.txt'),['a.txt','b.txt'])
  assert.deepEqual(requestedFiles('analiza src/a.ts'),['src/a.ts'])
  assert.deepEqual(requestedFiles('прочитай docs/readme.md'),['docs/readme.md'])
  assert.deepEqual(requestedFiles('確認して src/a.ts'),['src/a.ts'])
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

test('安装辅助脚本使用显式指定的 DSH profile',async()=>{
  const profile=mkdtempSync(join(tmpdir(),'flow-profile-'))
  try{
    writeFileSync(join(profile,'package.json'),JSON.stringify({name:'test-profile',dependencies:{},dsh:{profile:{bundles:[]}}}))
    const env={...process.env,DSH_PROFILE_DIR:profile}
    await promisify(execFile)(process.execPath,['setup.js'],{cwd:new URL('.',import.meta.url),env})
    const config=JSON.parse(readFileSync(join(profile,'package.json'),'utf8'))
    assert.ok(config.dsh.profile.bundles.includes('dsh-flow'))
    assert.equal(config.dependencies['dsh-flow'],'file:./vendor/dsh-flow')
    assert.ok(readFileSync(join(profile,'vendor','dsh-flow','engine.js'),'utf8').includes('export function canonical'))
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
function fixture(t) {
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
    install({tools:{register(x){h[x.name]=x.execute}},systemPrompt:{section(){},context(x){h.context=x.text}},on(k,v){h[k]=v}},j)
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
  await step(1,'修正排版问题')
  await tool('edit',{file_path:'layout.css',content:'private-body'})
  await tool('compress')
  await step(2)
  assert.match(h.context({agent}),/修正排版问题.*layout.css/)
  assert.equal(h.context({agent:{session:{header:{id:'two'}}}}),'')
  const disk=readFileSync(join(dir,readdirSync(dir)[0]),'utf8')
  assert.doesNotMatch(disk,/private-body|修正排版问题/)
  await h.flow_progress({action:'save',note:'检查窄屏'},{agent})
  const resumed=boot()
  const response=await resumed.step(1,'继续',2)
  assert.match(response.messages[0].content[1].text,/修正排版问题.*layout.css[\s\S]*检查窄屏/)
  await resumed.h.flow_progress({action:'clear'},{agent})
  assert.deepEqual(readdirSync(dir),[])
  assert.equal((await boot().step(1,'继续',3)).messages[0].content.length,1)
})
test('并发记录合并写入，清除后延迟保存不会恢复旧记录',async t=>{
  const {agent,tool,h,boot,dir}=fixture(t)
  await Promise.all(Array.from({length:25},()=>tool('read',{file_path:'a.txt'})))
  await h['agent/turn-stopping']({agent})
  assert.equal((await boot().stats()).calls,25)
  await tool('read')
  await h.flow_progress({action:'clear'},{agent})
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
test('批量读取限制正文总量并对临时失败降低并发',async()=>{
  const sizes=[],agent={},paths=Array.from({length:8},(_,i)=>`${i}.txt`)
  const tools={async execute({calls,maxParallelToolCalls}){
    sizes.push(maxParallelToolCalls)
    return {results:calls.map((c,i)=>({callId:c.id,result:sizes.length===1 && i===0 ? {isError:true,error:{info:{code:'EBUSY'}}}:{content:[{type:'text',text:'a'.repeat(5000)}]}}))}
  }}
  for(let i=0;i<2;i++){
    const report=JSON.parse(await batch(tools,{paths},{agent}))
    assert.ok(report.results.every(r=>r.clipped && r.text.length===2000))
  }
  assert.deepEqual(sizes,[4,1,2])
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
  const text=(await r.step(1,'继续',3)).messages[0].content[1].text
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
  await recovered.h.flow_progress({action:'clear'},{agent})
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
  assert.match(res.messages[0].content.at(-1).text,/导出待检查/)
  assert.doesNotMatch(res.messages[0].content.at(-1).text,/搜索待检查/)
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
  await h.flow_progress({action:'clear'},{agent})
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
  await h.flow_progress({action:'clear'},{agent})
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
  assert.match(result.messages[0].content[1].text,/修复文件/)
  assert.match(result.messages[0].content[2].text,/fresh text/)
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

import {begin,encode,observe,predict,invalidate,memory} from './engine.js'
const mockRead=fn=>({async execute({calls}){return {results:await Promise.all(calls.map(async c=>({callId:c.id,result:{content:[{type:'text',text:await fn(JSON.parse(c.arguments))}]}})))}}})
const ask=(agent,text)=>{const messages=[{source:{kind:'user'},role:'user',content:[{type:'text',text}]}];return [{messages,agent},{kind:'enter',messages}]}
const end='\n(End of file - total 42 lines)'
const source=Array.from({length:42},(_,i)=>`${i+1}: const v${i} = ${i}`).join('\n')+end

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
  const msg=(await prefetch(tools,...ask(a,'分析 a.js 里的函数 login'))).messages[0].content[1].text
  assert.match(msg,/function login/);assert.match(msg,/startChar/)
})
test('依赖按需预取，跳过敏感路径和目录外文件',async()=>{
  const seen=[],tools=mockRead(({file_path:p})=>{seen.push(p);return `import './b.js'\nimport './config.js'\nimport '../../c.js'`})
  await prefetch(tools,...ask({},'分析 src/a.js 的依赖'))
  assert.deepEqual(seen,['src/a.js','src/b.js'])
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
test('并发流水线快项提前返回，最终结果保留输入顺序',async()=>{
 const agent={},gate=Promise.withResolvers(),seen=[]
 const r=await batch(mockRead(async({file_path:p})=>{if(p==='slow')await gate.promise;return p}),{paths:['slow','fast']},{agent,toolStep:{},onRead(c){seen.push(JSON.parse(c.arguments).file_path);gate.resolve()}})
 assert.deepEqual(seen,['fast','slow']);assert.deepEqual(JSON.parse(r).results.map(r=>r.text),['slow','fast'])
})
test('按 DSH 页脚继续查找大型文件中的函数',async()=>{
 const offsets=[];const tools=mockRead(({offset=1})=>{offsets.push(offset);return offset===401?'471: function finalValue() {return 92461}'+end:`${offset}: abc\n(Showing lines ${offset}-${offset+199} of 540. Use offset=${offset+200} to continue.)`})
 const r=await prefetch(tools,...ask({},'分析 huge.js 的函数 finalValue'))
 assert.deepEqual(offsets,[1,201,401]);assert.match(r.messages[0].content[1].text,/92461/)
})
test('完整读取大型文件按上下文预算分页并合并全部可读片段',async()=>{
 const offsets=[],agent={},tools=mockRead(({offset=1})=>{
  offsets.push(offset);const endLine=Math.min(offset+199,2000)
  return Array.from({length:endLine-offset+1},(_,i)=>`${offset+i}: x`).join('\n')+
   (endLine===2000?'\n(End of file - total 2000 lines)':`\n(Showing lines ${offset}-${endLine} of 2000. Use offset=${endLine+1} to continue.)`)
 })
 const result=await prefetch(tools,...ask(agent,'读取 huge.js 全文'))
 const report=result.messages[0].content[1].text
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
 const report=result.messages[0].content[1].text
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
test('多文件渐进读取先返回已经完成的文件，后续游标保持完成顺序',async()=>{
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
test('渐进读取首次调用取消及显式清理会立即中止后台读取',async()=>{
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


