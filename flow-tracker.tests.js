import test from 'node:test'
import assert from 'node:assert/strict'
import { tracker, verification, locked } from './tracker.js'
import { emptyState, restore, save } from './checkpoint-store.js'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, utimesSync, existsSync, mkdirSync } from 'node:fs'
import { progressPaths } from './progress-store.js'
import { apply, install } from './index.js'
import { batch, progress, prefetch, requestedFiles, registerWorkflow } from './workflow.js'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureHostConcurrency, hostConcurrencyLimit, registerHostConcurrency } from './host-limiter.js'
import { HOST_STREAM_BRIDGE_KEY } from './host-stream.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { harness, fixture, contextTexts, contextText, source } from './flow-test-helpers.js'
import { mentions } from './src/tracker/matching.js'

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

test('继续普通优化指令保留当前任务而不切回历史',async t=>{
 const {step,tool,stats}=fixture(t)
 await step(1,'修复登录功能')
 await tool('edit',{file_path:'login.js'})
 await step(1,'新任务，修复缓存写入',2)
 await tool('edit',{file_path:'cache.js'})
 await step(1,'继续优化登录功能',3)
 const state=(await stats()).task
 assert.equal(state.turn,2)
 assert.deepEqual(state.files,['cache.js'])
})

test('用户任务目标拼接多个文本片段',async t=>{
 const {agent,h,stats}=fixture(t)
 const messages=[{id:'m1',role:'user',source:{kind:'user'},content:[{type:'text',text:'修复登录流程'},{type:'text',text:'并更新 docs/login.md'}]}]
 agent.session.snapshotEvents().push({type:'turn/start',data:{turn:1}},{type:'user/message',data:messages[0]})
 await h['agent/pre-step']({agent,step:1,turn:1,messages},async()=>({kind:'enter',messages}))
 const task=(await stats()).task
 assert.match(task.brief,/修复登录流程/)
 assert.match(task.brief,/docs\/login\.md/)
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

test('flow_read 计数延迟落盘并在 flush 时写入', async t => {
  const dir = await mkdtemp(join(tmpdir(),'flow-read-debounce-'))
  t.after(() => rmSync(dir,{recursive:true,force:true}))
  const j = tracker(dir)
  const agent = {session:{header:{id:'flow-read-debounce'}}}
  await j.batch(agent,{results:[{path:'a.js',ok:true}],elapsedMs:1})
  await j.record({agent,name:'flow_read',arguments:{paths:['a.js']}},{isError:false,content:[{type:'text',text:JSON.stringify({results:[{path:'a.js',ok:true,text:'x'}]})}]},true)
  assert.equal(readdirSync(dir).filter(f=>f.endsWith('.auto.json')).length,0)
  await j.flush(agent)
  assert.equal(readdirSync(dir).filter(f=>f.endsWith('.auto.json')).length,1)
})

test('锁等待预算覆盖陈旧锁阈值，存活持有者的锁不会被抢占',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'flow-lock-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const path=join(dir,'state.json'),lock=path+'.lock'
  writeFileSync(lock,'')
  const started=Date.now()
  assert.equal(await locked(path,async()=>'ok',{staleMs:80,waitMs:2500}),'ok')
  assert.ok(Date.now()-started>=80)
  assert.equal(existsSync(lock),false)
  writeFileSync(lock,String(process.pid))
  let ran=false
  await assert.rejects(locked(path,async()=>{ran=true},{staleMs:40,waitMs:300}),/EEXIST|EPERM|EBUSY/)
  assert.equal(ran,false)
  assert.equal(readFileSync(lock,'utf8'),String(process.pid))
})

test('待验证文件超过上限时按截断后的实际数量计数',async t=>{
  const {agent,j,stats}=fixture(t)
  for(let i=0;i<129;i++)await j.record({agent,name:'edit',arguments:{file_path:`f${i}.js`}},{content:[]})
  let state=await stats()
  assert.equal(state.task.outstanding.length,128)
  assert.equal(state.pending,128)
  await j.record({agent,name:'edit',arguments:{file_path:'f128.js'}},{content:[]})
  assert.equal((await stats()).pending,128)
  await j.record({agent,name:'edit',arguments:{}},{content:[]})
  assert.equal((await stats()).pending,129)
})

test('恢复检查点时只合并未落盘的缓冲统计，待验证计数以磁盘为准',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'flow-restore-dirty-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const path=join(dir,'state.json'),s=emptyState()
  s.task.turn=1;s.task.brief='修改首页';s.m.calls=1;s.m.reads=2;s.dirty=true
  await save(s,path,dir)
  s.m.calls=4;s.m.reads=5;s.m.pending=2;s.dirty=true
  const disk=JSON.parse(readFileSync(path,'utf8'))
  disk.calls=10;disk.reads=10;disk.pending=1
  writeFileSync(path,JSON.stringify(disk))
  await restore(s,path)
  assert.equal(s.m.calls,13);assert.equal(s.m.reads,13)
  assert.equal(s.m.pending,1);assert.equal(s.dirty,true);assert.equal(s.recovered,false)
  assert.equal(s.task.brief,'修改首页')
})

test('进度写入失败保留脏标记与错误状态，恢复后可以继续保存',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'flow-save-fail-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const warn=console.warn;console.warn=()=>{};t.after(()=>{console.warn=warn})
  writeFileSync(join(dir,'blocked'),'x')
  const s=emptyState();s.task.turn=1;s.task.brief='任务';s.m.calls=1;s.dirty=true
  await save(s,join(dir,'blocked','state.json'),join(dir,'blocked'))
  assert.equal(s.saveError,true);assert.equal(s.dirty,true);assert.ok(!s.lastSaved)
  assert.deepEqual(readdirSync(dir),['blocked'])
  await save(s,join(dir,'state.json'),dir)
  assert.equal(s.saveError,false);assert.equal(s.dirty,false)
  assert.ok(existsSync(join(dir,'state.json')))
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

test('同一文件重复编辑只计一个待验收项且语义验收后归零',async t=>{
  const {agent,step,tool,h,stats}=fixture(t)
  await step(1,'修改首页')
  await tool('edit',{file_path:'home.js'})
  await tool('edit',{file_path:'home.js'})
  let state=await stats()
  assert.equal(state.pending,1)
  assert.deepEqual(state.task.outstanding,['home.js'])
  const checklist=JSON.parse(await h.flow_progress({action:'plan',items:[{title:'修改首页',acceptance:'首页已更新',files:['home.js']}]},{agent}))
  const item=checklist.find(x=>x.source==='plan')
  await h.flow_progress({action:'update',item:item.id,status:'accepted',files:['home.js']},{agent})
  state=await stats()
  assert.equal(state.pending,0)
  assert.deepEqual(state.task.outstanding,[])
})

test('清除当前任务保留历史任务且重启后仍可恢复',async t=>{
  const {agent,h,j,boot,step,tool}=fixture(t)
  await step(1,'修改首页并验证 home.js',1)
  await tool('edit',{file_path:'home.js'})
  await step(1,'修复搜索逻辑并验证 search.js',2)
  await tool('edit',{file_path:'search.js'})
  await h.flow_progress({action:'clear',scope:'task'},{agent})
  await j.flush(agent)
  const resumed=boot()
  const before=await resumed.stats()
  assert.equal(before.task.turn,0)
  assert.equal(before.archivedTasks,1)
  const response=await resumed.step(1,'回到修改首页的任务',3)
  const restored=await resumed.stats()
  assert.match(restored.task.brief,/修改首页/)
  assert.ok(restored.task.files.includes('home.js'))
  assert.ok(!restored.task.files.includes('search.js'))
  assert.match(contextText(response),/修改首页/)
})

test('清除唯一任务后当前会话与重启都不会重新加载已删检查点',async t=>{
 const {agent,dir,h,step,tool,boot,stats}=fixture(t)
 agent.session.header.cwd=dir
 await step(1,'修改 home.js')
 await tool('edit',{file_path:'home.js'})
 const {checkpointPath,projectProgress}=progressPaths(agent,dir)
 assert.ok(existsSync(checkpointPath))
 await h.flow_progress({action:'clear',scope:'task'},{agent})
 assert.equal(existsSync(checkpointPath),false)
 assert.equal(existsSync(checkpointPath+'.bak'),false)
 assert.equal(existsSync(projectProgress),false)
 assert.equal((await stats()).task.turn,0)
 assert.equal((await boot().stats()).task.turn,0)
})

test('任务摘要使用最后一条用户消息',async t=>{
  const {agent,h,stats}=fixture(t)
  const messages=[
    {role:'user',source:{kind:'user'},content:[{type:'text',text:'先修复登录问题'}]},
    {role:'user',source:{kind:'user'},content:[{type:'text',text:'再优化支付流程'}]},
  ]
  await h['agent/pre-step']({agent,step:1,turn:1,messages},async()=>({kind:'enter',messages}))
  assert.match((await stats()).task.brief,/支付流程/)
})

test('清除任务与工作区时同步清理遗留会话备注',async t=>{
  const {agent,dir,h,step}=fixture(t)
  const {sessionNote}=progressPaths(agent,dir)
  await step(1,'整理旧备注')
  mkdirSync(join(dir),{recursive:true})
  writeFileSync(sessionNote,JSON.stringify({savedAt:'2026-01-01T00:00:00.000Z',note:'旧会话备注'}))
  await h.flow_progress({action:'clear',scope:'task'},{agent})
  assert.equal(existsSync(sessionNote),false)
  writeFileSync(sessionNote,JSON.stringify({savedAt:'2026-01-01T00:00:00.000Z',note:'旧会话备注'}))
  await h.flow_progress({action:'clear',scope:'workspace'},{agent})
  assert.equal(existsSync(sessionNote),false)
})

test('批读失败统计排除敏感文件跳过项',async t=>{
  const {agent,j,tool,stats}=fixture(t)
  await tool('edit',{file_path:'a.js'})
  await j.batch(agent,{results:[{path:'secrets.json',ok:false,sensitive:true},{path:'a.js',ok:true}],prefetched:0,merged:0,duplicatesSkipped:0,charsRemoved:0,tokensRemoved:0,elapsedMs:1})
  assert.equal((await stats()).batchFailures,0)
})

test('无 journal 的工作区清理对齐共享进度和备注且全新目录不报错',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'flow-progress-clear-'));t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const agent={session:{header:{id:'clear-no-journal',cwd:'D:/repo/clear'}}}
 await progress({action:'clear',scope:'workspace'},{agent},dir)
 await progress({action:'save',note:'待清理备注'},{agent},dir)
 const {projectNote,projectProgress}=progressPaths(agent,dir)
 mkdirSync(join(dir,'projects'),{recursive:true})
 writeFileSync(projectProgress,JSON.stringify({version:1,task:{turn:1,brief:'任务'},pending:0,history:[]}))
 await progress({action:'clear',scope:'workspace'},{agent},dir)
 assert.equal(existsSync(projectNote),false)
 assert.equal(existsSync(projectProgress),false)
})

test('未传 journal 时按会话恢复当前任务并清除，不要求工具未公开的 taskId',async t=>{
 const {dir,agent,step,tool,boot}=fixture(t)
 agent.session.header.cwd=dir
 await step(1,'修改 index.js')
 await tool('edit',{file_path:'index.js'})
 await progress({action:'clear',scope:'task'},{agent},dir)
 assert.equal((await boot().stats()).task.turn,0)
})

test('工作区清理失败时不报告成功，保留本地检查点以供重试',async t=>{
 const {dir,agent,step,tool,h}=fixture(t)
 agent.session.header.cwd=dir
 const {projectProgress,checkpointPath}=progressPaths(agent,dir)
 mkdirSync(projectProgress,{recursive:true})
 await step(1,'修改 index.js')
 await tool('edit',{file_path:'index.js'})
 await assert.rejects(h.flow_progress({action:'clear',scope:'workspace'},{agent}))
 assert.equal(existsSync(checkpointPath),true)
})

test('仅计数变化时不重写工作区共享进度，任务变化后才同步',async t=>{
 const {dir,agent,step,tool,j}=fixture(t)
 agent.session.header.cwd=dir
 const {projectProgress}=progressPaths(agent,dir)
 await step(1,'修复 a.js')
 await tool('edit',{file_path:'a.js'})
 await j.flush(agent)
 assert.equal(existsSync(projectProgress),true)
 const before=readFileSync(projectProgress,'utf8')
 await new Promise(resolve=>setTimeout(resolve,20))
 await tool('glob',{pattern:'*.js'})
 await j.flush(agent)
 assert.equal(readFileSync(projectProgress,'utf8'),before)
 await tool('edit',{file_path:'b.js'})
 await j.flush(agent)
 const after=readFileSync(projectProgress,'utf8')
 assert.notEqual(after,before)
 assert.match(after,/"files":\["a\.js","b\.js"\]/)
})

test('文件名提及匹配缓存复用正则且不串边界状态',()=>{
 assert.equal(mentions('修复 a.js 的问题','a.js'),true)
 assert.equal(mentions('修复 a.js 的问题','a.js'),true)
 assert.equal(mentions('查看 xa.js','a.js'),false)
 assert.equal(mentions('查看 a.jsx','a.js'),false)
})

test('无用户消息的步骤仍清零读取分组且不改变工具统计',async t=>{
 const {step,tool,stats,boot}=fixture(t)
 await step(1,'处理文件')
 await tool('read',{file_path:'a.txt'})
 await step(2)
 await tool('read',{file_path:'b.txt'})
 assert.equal((await stats()).readGroups,0)
 assert.equal((await stats()).groupedReads,0)
 assert.equal((await boot().stats()).readGroups,0)
})

test('pre-step 分段计时与预取跳过原因写入指标并在汇总后清零',async t=>{
 const {agent,h,step,tool,stats}=fixture(t)
 await step(1,'你好')
 await h['agent/turn-stopping']({agent,turn:1})
 // 无工具活动的纯问答不落盘，计时与跳过计数保留到下一次可保存的汇总
 assert.equal((await stats()).prefetchSkipNoIntent,0)
 await step(2,'还是你好',2)
 await tool('read',{file_path:'a.txt'})
 await h['agent/turn-stopping']({agent,turn:2})
 const m=await stats()
 assert.equal(m.prefetchSkipNoIntent,2)
 assert.ok(m.preStepSamples>=2)
 assert.ok(m.preStepMs>=1)
 assert.ok(m.preStepStepMs>=1)
 // 同一轮重复触发不重复累计
 await h['agent/turn-stopping']({agent,turn:2})
 assert.equal((await stats()).prefetchSkipNoIntent,2)
})
