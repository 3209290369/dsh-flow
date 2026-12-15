import test from 'node:test'
import assert from 'node:assert/strict'
import { tracker } from './tracker.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { apply, install } from './index.js'
import { batch, progress, compact, prefetch, requestedFiles } from './workflow.js'
import { mkdtemp, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
  assert.equal(tools.length,2)
  for (const {parameters:p,name} of tools) {
    assert.equal(p.type,'object')
    const key = name === 'flow_read' ? 'paths' : 'action'
    assert.deepEqual(p.required,[key])
    assert.ok(p.properties[key])
  }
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
import { readdirSync, readFileSync } from 'node:fs'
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
  await tool('write')
  const m=await stats()
  assert.equal(m.reminders,2)
  assert.equal(m.pending,1)
  assert.equal(m.timedCalls,6)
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
  await tool('pwsh',{command:'pytest'},'3 passed, 0 skipped',{exitCode:0})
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

import { writeFileSync } from 'node:fs'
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
  await tool('pwsh',{command:'pytest tests/test_search.py'},'1 passed',{exitCode:0})
  assert.equal((await stats()).pending,1)
  assert.deepEqual((await stats()).task.outstanding,['billing.js'])
  await tool('pwsh',{command:'pytest -k billing'},'1 passed',{exitCode:0})
  assert.equal((await stats()).pending,1)
  await tool('pwsh',{command:'pytest'},'3 passed',{exitCode:0})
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

import {utimesSync} from 'node:fs'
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
