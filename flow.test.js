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
  test.after(()=>rmSync(dir,{recursive:true,force:true}))
  install({ tools: { register() {} }, systemPrompt: { section() {} }, on(event, fn) { hooks[event] = fn } },tracker(dir))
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
