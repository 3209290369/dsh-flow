import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { batch, prefetch, requestedFiles, completeRead, registerWorkflow, resetReadCursors, flowReadStream, startProgressive, nextProgressive, streamRead } from './workflow.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureTokenMeter } from './token-meter.js'
import { normalizeTracePath } from './runtime-trace-core.mjs'
import { normalizeSource } from './src/manifests/common.js'
import { isBlockedPath, containsSecretContent, sanitizeContent } from './sensitive.js'
import { begin, encode, observe, predict, invalidate, memory, allocate, sections } from './engine.js'
import { schedule } from './adaptive.js'
import { fixture, mockRead, contextText, ask, end, source } from './flow-test-helpers.js'
import { discoverIdentifiers, discoverWorkspace } from './src/workflow/discovery.js'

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

test('预算裁剪无法容纳完整首行时不推进下一页行号',async()=>{
 const text=`1: ${'x'.repeat(2000)}\n(Showing lines 1-1 of 2. Use offset=2 to continue.)`
 const report=JSON.parse(await batch(mockRead(()=>text),{paths:['long.js'],limit:1},{agent:{}},500))
 const row=report.results[0]
 assert.equal(row.clipped,true)
 assert.equal(row.partialLine,true)
 assert.equal(row.resumeLine,undefined)
 assert.equal(row.nextLine,undefined)
 assert.ok(row.text.length<=500)
})

test('预算裁剪首行超过配额但在有界扩展内时保留完整首行并返回下一行号',async()=>{
 const line=`1: ${'x'.repeat(1000)}`
 const text=`${line}\n2: second line\n3: third line\n(End of file - total 3 lines)`
 const report=JSON.parse(await batch(mockRead(()=>text),{paths:['min.js']},{agent:{}},200))
 const row=report.results[0]
 assert.equal(row.clipped,true)
 assert.equal(row.text,line)
 assert.equal(row.resumeLine,2)
 assert.equal(row.nextLine,2)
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

test('渐进读取仅在交付时建立基准，并在交付后复用已有完整正文',async()=>{
 const body=Array.from({length:30},(_,i)=>`${i+1}: ${'same content '.repeat(4)}`).join('\n')+'\n(End of file - total 30 lines)'
 const slowTools={async execute({calls:[call]}){await new Promise(r=>setTimeout(r,80));return {results:[{callId:call.id,result:{content:[{type:'text',text:body}]}}]}}}
 const abortedAgent={session:{header:{id:'progressive-abort-session'}}}
 const controller=new AbortController()
 const pending=startProgressive(slowTools,{paths:['aborted.js']},{agent:abortedAgent,signal:controller.signal},{})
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

test('批读直接路径拒绝绝对路径和工作区穿越',async()=>{
 for(const path of ['../secret.js','/etc/passwd','C:\\secret.js']){
  await assert.rejects(batch(mockRead(()=> 'ok'),{paths:[path]},{agent:{}}),/工作区内/)
 }
})

test('完整读取跨页仍脱敏私钥块',async()=>{
 const lines=Array.from({length:202},(_,i)=>`${i+1}: const line${i+1}`)
 lines[199]='200: -----BEGIN PRIVATE KEY-----'
 lines[200]='201: SUPER_SECRET_BASE64_ABCDEFGH'
 lines[201]='202: -----END PRIVATE KEY-----'
 const tools=mockRead(({offset=1,limit=200})=>{
  const end=Math.min(offset+limit-1,lines.length)
  const body=lines.slice(offset-1,end).join('\n')
  return end===lines.length?`${body}\n(End of file - total ${lines.length} lines)`:
   `${body}\n(Showing lines ${offset}-${end} of ${lines.length}. Use offset=${end+1} to continue.)`
 })
 const report=JSON.parse(await completeRead(tools,{paths:['key.txt']},{agent:{}},100000))
 const row=report.results[0]
 assert.equal(row.redacted,true)
 assert.match(row.text,/\[私钥已脱敏\]/)
 assert.match(row.text,/\[私钥内容已脱敏\]/)
 assert.doesNotMatch(row.text,/SUPER_SECRET_BASE64|BEGIN PRIVATE KEY|END PRIVATE KEY/)
})

test('只禁止写入仍可读，禁止读取优先',()=>{
  for(const s of ['读取 a.py，不要修改','读取 a.py，不要修改文件。','读取 a.py，不要修改文件内容','分析 a.py 如何工作'])assert.deepEqual(requestedFiles(s),['a.py'])
  assert.deepEqual(requestedFiles('读一下 a.py 和 b.py，分别概括作用，不要修改文件。'),['a.py','b.py'])
  assert.deepEqual(requestedFiles('读一下 math.js 和 math.test.js，修复 add 函数的 bug 并运行测试，不要修改测试文件。'),['math.js','math.test.js'])
  for(const s of ['读取 a.py，不要修改，不要读','读取 a.py，禁止访问','分析 a.py，别看内容'])assert.deepEqual(requestedFiles(s),[])
})
test('等价路径合并，空余额度优先给大文件',async()=>{
  const seen=[]
  const r=JSON.parse(await batch(mockRead(({file_path:p})=>{seen.push(p);return p==='a'?'x'.repeat(4400):p}),{paths:['a','./a','b','c','d','e','f','g']},{agent:{}}))
  assert.equal(seen.length,7);assert.equal(r.results[0].text.length,4400);assert.equal(r.results[0].clipped,false)
})
test('预算恰好容纳整行时不把完整正文误标为截断',()=>{
 const first={text:'1: '+'a'.repeat(499)},second={text:'1: '+'b'.repeat(499)},rows=[first,second]
 allocate(rows,1003)
 assert.equal(first.text.length,502)
 assert.ok(!first.clipped)
 assert.equal(second.clipped,true)
 assert.equal(second.text.length,501)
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
  assert.equal(normalizeTracePath('/repo','/repo/..foo.js'),'..foo.js')
  assert.equal(normalizeTracePath('/repo','/repo/../..foo.js'),undefined)
  assert.equal(normalizeSource('..foo.js','/repo'),'..foo.js')
  assert.equal(normalizeSource('../foo.js','/repo'),null)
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
test('泛化项目介绍不触发隐式工作区扫描',async()=>{
  let calls=0
  const tools={async execute(){calls++;return {results:[]}}}
  const agent={}
  await prefetch(tools,...ask(agent,'这个仓库是做什么的？用三句话说明，不要修改文件。'))
  assert.equal(calls,0)
  assert.equal(memory(agent).prefetchSkips.prefetchSkipNoIntent,1)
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
test('流式读取入口统一校验路径安全',async()=>{
 const agent={}
 await assert.rejects(async()=>{for await(const _ of flowReadStream({}, {paths:['../secret.js']}, {agent})){}}, /有效路径/)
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
test('磁盘恢复渐进游标校验 epoch 并拒绝编辑前遗留游标',async t=>{
 const oldEnv=process.env.DSH_FLOW_HOST_SINGLE_CALL;process.env.DSH_FLOW_HOST_SINGLE_CALL='0';t.after(()=>{if(oldEnv===undefined)delete process.env.DSH_FLOW_HOST_SINGLE_CALL;else process.env.DSH_FLOW_HOST_SINGLE_CALL=oldEnv})
 const dir=mkdtempSync(join(tmpdir(),'flow-cursor-epoch-'));t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const handlers1={},tools={register(tool){handlers1[tool.name]=tool},async execute({calls:[call]}){const path=JSON.parse(call.arguments).file_path;await new Promise(r=>setTimeout(r,path==='slow.js'?80:2));return {results:[{callId:call.id,result:{content:[{type:'text',text:`${path}\n(End of file - total 1 lines)`}]}}]}}}
 registerWorkflow({tools},{dir})
 const oldAgent={session:{header:{id:'cursor-epoch-session'}}}
 const first=JSON.parse(await handlers1.flow_read.execute({paths:['fast.js','slow.js'],progressive:true},{agent:oldAgent}))
 assert.equal(first.results[0].path,'fast.js')
 const handlers={},newTools={register(tool){handlers[tool.name]=tool},execute:tools.execute}
 registerWorkflow({tools:newTools},{dir})
 const newAgent={session:{header:{id:'cursor-epoch-session'}}}
 invalidate(newAgent,true)
 await assert.rejects(()=>handlers.flow_read_next.execute({cursor:first.cursor},{agent:newAgent}),/读取游标不存在、已过期或已完成/)
 assert.deepEqual(readdirSync(join(dir,'cursors')),[])
 resetReadCursors(oldAgent)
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
test('显式清理渐进游标会中止后台读取并删除磁盘游标',async t=>{
 const oldEnv=process.env.DSH_FLOW_HOST_SINGLE_CALL;process.env.DSH_FLOW_HOST_SINGLE_CALL='0'
 const dir=mkdtempSync(join(tmpdir(),'flow-cursor-reset-'));t.after(()=>rmSync(dir,{recursive:true,force:true}))
 t.after(()=>{if(oldEnv===undefined)delete process.env.DSH_FLOW_HOST_SINGLE_CALL;else process.env.DSH_FLOW_HOST_SINGLE_CALL=oldEnv})
 const handlers={},agent={session:{header:{id:'cursor-reset-session'}}}
 const tools={register(tool){handlers[tool.name]=tool},execute({calls:[call],signal}){
  const path=JSON.parse(call.arguments).file_path
  return new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>resolve({results:[{callId:call.id,result:{content:[{type:'text',text:`${path}\n(End of file - total 1 lines)`}]}}]}),path==='slow.js'?250:2)
   signal?.addEventListener('abort',()=>{clearTimeout(timer);reject(new Error('aborted'))},{once:true})
  })
 }}
 registerWorkflow({tools},{dir})
 const first=JSON.parse(await handlers.flow_read.execute({paths:['fast.js','slow.js'],progressive:true},{agent}))
 assert.equal(first.status,'ready');assert.equal(first.remaining,1)
 assert.equal(readdirSync(join(dir,'cursors')).length,1)
 resetReadCursors(agent)
 await new Promise(resolve=>setTimeout(resolve,15))
 assert.deepEqual(readdirSync(join(dir,'cursors')),[])
})
test('同一会话绑定变化时内存游标拒绝交付并删除文件',async t=>{
 const oldEnv=process.env.DSH_FLOW_HOST_SINGLE_CALL;process.env.DSH_FLOW_HOST_SINGLE_CALL='0'
 const dir=mkdtempSync(join(tmpdir(),'flow-cursor-memory-binding-'));t.after(()=>rmSync(dir,{recursive:true,force:true}))
 t.after(()=>{if(oldEnv===undefined)delete process.env.DSH_FLOW_HOST_SINGLE_CALL;else process.env.DSH_FLOW_HOST_SINGLE_CALL=oldEnv})
 let bindingKey='task-a'
 const handlers={},agent={session:{header:{id:'cursor-memory-binding'}}}
 const tools={register(tool){handlers[tool.name]=tool},execute({calls:[call],signal}){
  const path=JSON.parse(call.arguments).file_path
  return new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>resolve({results:[{callId:call.id,result:{content:[{type:'text',text:`${path}\n(End of file - total 1 lines)`}]}}]}),path==='slow.js'?200:2)
   signal?.addEventListener('abort',()=>{clearTimeout(timer);reject(new Error('aborted'))},{once:true})
  })
 }}
 registerWorkflow({tools},{dir,binding:()=>({key:bindingKey})})
 const first=JSON.parse(await handlers.flow_read.execute({paths:['fast.js','slow.js'],progressive:true},{agent}))
 assert.equal(first.remaining,1)
 bindingKey='task-b'
 await assert.rejects(()=>handlers.flow_read_next.execute({cursor:first.cursor},{agent}),/读取游标属于其他任务/)
 assert.deepEqual(readdirSync(join(dir,'cursors')),[])
})

test('渐进游标最后一项交付后立即释放文件且重复读取仍返回完成',async t=>{
 const oldEnv=process.env.DSH_FLOW_HOST_SINGLE_CALL;process.env.DSH_FLOW_HOST_SINGLE_CALL='0'
 const dir=mkdtempSync(join(tmpdir(),'flow-cursor-done-'));t.after(()=>rmSync(dir,{recursive:true,force:true}))
 t.after(()=>{if(oldEnv===undefined)delete process.env.DSH_FLOW_HOST_SINGLE_CALL;else process.env.DSH_FLOW_HOST_SINGLE_CALL=oldEnv})
 const handlers={},agent={session:{header:{id:'cursor-done-session'}}}
 const tools={register(tool){handlers[tool.name]=tool},async execute({calls:[call]}){
  const path=JSON.parse(call.arguments).file_path
  return {results:[{callId:call.id,result:{content:[{type:'text',text:`${path}\n(End of file - total 1 lines)`}]}}]}
 }}
 registerWorkflow({tools},{dir})
 const first=JSON.parse(await handlers.flow_read.execute({paths:['a.js','b.js'],progressive:true},{agent}))
 assert.equal(first.remaining,1)
 assert.equal(readdirSync(join(dir,'cursors')).length,1)
 const second=JSON.parse(await handlers.flow_read_next.execute({cursor:first.cursor},{agent}))
 assert.equal(second.status,'ready');assert.equal(second.remaining,0)
 assert.deepEqual(readdirSync(join(dir,'cursors')),[])
 const done=JSON.parse(await handlers.flow_read_next.execute({cursor:first.cursor},{agent}))
 assert.equal(done.status,'done');assert.equal(done.remaining,0)
})

test('私钥跨分页读取时后续页面继续脱敏',async()=>{
 const page1='1: const a = 1\n2: -----BEGIN RSA PRIVATE KEY-----'
 const page2='3: MIIEowIBAAKCAQEAsecretbase64\n4: -----END RSA PRIVATE KEY-----'
 const agent={}
 const tools=mockRead(({offset=1})=>offset===1?page1:page2)
 const first=JSON.parse(await batch(tools,{paths:['keys.txt'],offset:1,limit:2},{agent}))
 assert.equal(first.results[0].redacted,true)
 assert.doesNotMatch(first.results[0].text,/BEGIN RSA PRIVATE KEY/)
 const second=JSON.parse(await batch(tools,{paths:['keys.txt'],offset:3,limit:2},{agent}))
 assert.equal(second.results[0].redacted,true)
 assert.doesNotMatch(second.results[0].text,/secretbase64/)
 assert.match(second.results[0].text,/私钥内容已脱敏/)
 const skipped=JSON.parse(await batch(tools,{paths:['keys.txt'],offset:10,limit:2},{agent}))
 assert.doesNotMatch(skipped.results[0].text,/secretbase64/)
})


test('完整读取后续分页失败时仅返回错误文本',async()=>{
 const agent={}
 const tools={async execute({calls:[call]}){
  const {offset=1}=JSON.parse(call.arguments)
  if(offset===1)return {results:[{callId:call.id,result:{content:[{type:'text',text:'1: first\n2: second\n(Showing lines 1-2 of 4. Use offset=3 to continue.)'}]}}]}
  return {results:[{callId:call.id,result:{isError:true,content:[{type:'text',text:'page failed'}]}}]}
 }}
 const report=JSON.parse(await completeRead(tools,{paths:['a.txt']},{agent}))
 assert.equal(report.results[0].ok,false)
 assert.equal(report.results[0].text,'page failed')
 assert.doesNotMatch(report.results[0].text,/first/)
})

test('脱敏结果不参与依赖扩展，跨页合并保留 redacted 标记',async()=>{
 const seen=[]
 const leakTools=mockRead(({file_path:p})=>{
  seen.push(p)
  return p==='src/a.js'?'import "./b.js"\npassword=supersecret123\n':'export const b = 1\n'
 })
 await prefetch(leakTools,...ask({},'分析 src/a.js 的依赖'))
 assert.deepEqual(seen,['src/a.js'])
 const offsets=[],pageTools=mockRead(({offset=1})=>{
  offsets.push(offset)
  const end=Math.min(offset+59,150)
  const body=Array.from({length:end-offset+1},(_,i)=>{
   const line=offset+i
   return `${line}: ${line===1?'password=supersecret123':'value'}`
  }).join('\n')
  return end===150?`${body}\n(End of file - total 150 lines)`:
   `${body}\n(Showing lines ${offset}-${end} of 150. Use offset=${end+1} to continue.)`
 })
 const result=await prefetch(pageTools,...ask({},'分析 secret-page.txt'))
 const text=contextText(result)
 assert.match(text,/"redacted":true/)
 assert.doesNotMatch(text,/supersecret123/)
 assert.deepEqual(offsets,[1,61,121])
})

test('结构索引解析带注释、单行体和三引号文档字符串的 Python 块',()=>{
 const blocks=sections('def foo(): # comment\n    """doc\n    string"""\n    return 1\n\nclass Bar:\n    pass\n\ndef inline(x): return x + 1\n\nnext')
 const declared=blocks.filter(x=>x.kind!=='paragraph')
 assert.deepEqual(declared.map(x=>[x.kind,x.name,x.start,x.end]),[
  ['function','foo',0,3],['class','Bar',5,6],['function','inline',8,8]
 ])
 for(let i=1;i<declared.length;i++)assert.ok(declared[i].start>declared[i-1].end)
 const ruby=sections('def greet(name:)\n  "hi"\nend\n\nnext')
 assert.deepEqual(ruby.filter(x=>x.kind!=='paragraph').map(x=>[x.kind,x.name,x.start,x.end]),[
  ['function','greet',0,2]
 ])
})

test('Ruby 无括号关键字参数和命名空间按 end 收尾',()=>{
 const blocks=sections('class A::Box\n  def foo option: :default\n    use option\n  end\n  def other name:\n    consume name\n  end\nend')
 assert.deepEqual(blocks.filter(x=>x.kind!=='paragraph').map(x=>[x.start,x.end]),[[0,7],[1,3],[4,6]])
})

test('Python 注释和 CRLF 不影响缩进，纯文档字符串也属于函数体',()=>{
 const code='class Box:  # docs\r\n    def run(self):  # docs\r\n        """first\r\nnot_a_declaration\r\n        """\r\n    def next(self): return 1\r\nother = 1'
 assert.deepEqual(sections(code).filter(x=>x.kind!=='paragraph').map(x=>[x.name,x.end]),[['Box',5],['run',4],['next',5]])
})

test('预取成功时记录分段计时且不增加跳过计数',async t=>{
 const {agent,h,step,tool,stats}=fixture(t)
 await step(1,'处理数据')
 memory(agent).prefetchSkips={}
 await prefetch(mockRead(()=>source),...ask(agent,'读取 a.js'))
 const timings=memory(agent).timings
 assert.equal(typeof timings.prefetchDiscoveryMs,'number')
 assert.equal(typeof timings.prefetchReadMs,'number')
 assert.equal(typeof timings.prefetchExpandMs,'number')
 await tool('read',{file_path:'b.txt'})
 await h['agent/turn-stopping']({agent,turn:1})
 const m=await stats()
 assert.ok(m.prefetchFiles>=1)
 assert.ok(m.prefetchReadMs>=1)
 assert.ok(m.prefetchExpandMs>=1)
 assert.equal(m.prefetchSkipNoPaths,0)
 assert.equal(m.prefetchSkipNoIntent,0)
})

test('多标识符发现合并为一次批量 grep 并按 callId 归并得分',async()=>{
 const seen=[]
 const tools={async execute(input){
  seen.push(input.calls.map(call=>JSON.parse(call.arguments).pattern))
  return {results:[...input.calls].reverse().map((call,index)=>({callId:call.id,result:{value:{matches:[{path:`src/m${2-index}.js`},{path:'src/shared.js'}]}}}))}
 }}
 const paths=await discoverIdentifiers(tools,{agent:{},signal:new AbortController().signal},'检查 fooBar、bazQux、quxQuux 的实现')
 assert.equal(seen.length,1)
 assert.deepEqual(seen[0],['\\bfooBar\\b','\\bbazQux\\b','\\bquxQuux\\b'])
 assert.equal(paths.length,3)
 assert.equal(paths[0],'src/shared.js')
})
test('否定修改其他文件不阻断隐式发现与预取',async()=>{
 const text='运行 node --test 会失败，请定位原因并修复，不要修改测试文件。'
 const tools={async execute({calls}){
  return {results:calls.map(call=>call.name==='glob'
   ?{callId:call.id,result:{value:{paths:['/math.js','/math.test.js','/package.json']}}}
   :{callId:call.id,result:{content:[{type:'text',text:'1: ok'}]}})}
 }}
 assert.deepEqual(await discoverWorkspace(tools,{agent:{},signal:new AbortController().signal},text),['math.js','math.test.js'])
 const agent={session:{header:{cwd:'D:/demo'}}}
 const result=await prefetch(tools,...ask(agent,text))
 assert.match(contextText(result),/"path":"math\.js"/)
 assert.equal(memory(agent).prefetchSkips?.prefetchSkipNoIntent??0,0)
 let greps=0
 const grepTools={async execute(){greps++;return {results:[]}}}
 assert.deepEqual(await discoverIdentifiers(grepTools,{agent:{},signal:new AbortController().signal},text),[])
 assert.equal(greps,0)
})
test('隐式工作区发现直接读取根目录清单，不等待 glob 工具',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'flow-ws-'))
 try{
  writeFileSync(join(dir,'math.js'),'export const add = (a, b) => a + b')
  writeFileSync(join(dir,'math.test.js'),'// test')
  writeFileSync(join(dir,'package.json'),'{}')
  let calls=0
  const tools={async execute(){calls++;throw Error('should not call tools')}}
  const agent={session:{header:{cwd:dir}}}
  const text='运行 node --test 失败，请定位原因并修复，不要修改测试文件。'
  const started=performance.now()
  assert.deepEqual(await discoverWorkspace(tools,{agent,signal:new AbortController().signal},text),['math.js','math.test.js'])
  assert.equal(calls,0)
  assert.ok(performance.now()-started<200)
 } finally { rmSync(dir,{recursive:true,force:true}) }
})
test('隐式工作区发现覆盖一层子目录与小根目录上限',async()=>{
 const text='运行 node --test 失败，请定位原因并修复，不要修改测试文件。'
 const tools={async execute(){throw Error('should not call tools')}}
 const nested=mkdtempSync(join(tmpdir(),'flow-ws-nested-'))
 const many=mkdtempSync(join(tmpdir(),'flow-ws-many-'))
 const large=mkdtempSync(join(tmpdir(),'flow-ws-large-'))
 const deep=mkdtempSync(join(tmpdir(),'flow-ws-deep-'))
 try{
  mkdirSync(join(nested,'src'));mkdirSync(join(nested,'test'));mkdirSync(join(nested,'node_modules'))
  writeFileSync(join(nested,'package.json'),'{}')
  writeFileSync(join(nested,'src','math.js'),'export const add=(a,b)=>a+b')
  writeFileSync(join(nested,'src','helper.js'),'export const double=x=>x*2')
  writeFileSync(join(nested,'test','math.test.js'),'// test')
  writeFileSync(join(nested,'node_modules','fake.js'),'ignored')
  assert.deepEqual(await discoverWorkspace(tools,{agent:{session:{header:{cwd:nested}}},signal:new AbortController().signal},text),['src/helper.js','src/math.js','test/math.test.js'])
  const names=['math.js','math.test.js','a.js','b.js','c.js','d.js']
  for(const name of names)writeFileSync(join(many,name),'// source')
  assert.deepEqual(await discoverWorkspace(tools,{agent:{session:{header:{cwd:many}}},signal:new AbortController().signal},text),names.slice().sort((a,b)=>a.localeCompare(b)))
  const more=[...names,'e.js']
  for(const name of more)writeFileSync(join(large,name),'// source')
  assert.deepEqual(await discoverWorkspace(tools,{agent:{session:{header:{cwd:large}}},signal:new AbortController().signal},text),[])
  const agent={session:{header:{cwd:large}}}
  const result=await prefetch(tools,...ask(agent,text))
  assert.equal(memory(agent).prefetchSkips?.prefetchSkipNoPaths,1)
  assert.ok((memory(agent).timings?.prefetchDiscoveryMs??0)<200)
  assert.equal(contextText(result),'')
  for(let i=0;i<21;i++)mkdirSync(join(deep,`d${String(i).padStart(2,'0')}`))
  writeFileSync(join(deep,'d00','a.js'),'// source')
  writeFileSync(join(deep,'d20','z.js'),'// source')
  assert.deepEqual(await discoverWorkspace(tools,{agent:{session:{header:{cwd:deep}}},signal:new AbortController().signal},text),['d00/a.js','d20/z.js'])
 } finally { for(const dir of [nested,many,large,deep])rmSync(dir,{recursive:true,force:true}) }
})

test('小工作区泛化提示会预取全部源码，超过上限后改为跳过',async()=>{
 const text='修复代码里的问题'
 const dir=mkdtempSync(join(tmpdir(),'flow-ws-medium-'))
 try{
  const files=['math.js','math.test.js','login.js','cart.js','report.js','utils.js']
  for(const name of files)writeFileSync(join(dir,name),'export const value=1\n')
  const seen=[]
  const tools={
   async execute({calls}){
    return {results:calls.map(c=>{
     const args=JSON.parse(c.arguments)
     if(c.name==='glob')return {callId:c.id,result:{value:{paths:[...files]}}}
     if(c.name==='read'){seen.push(args.file_path);return {callId:c.id,result:{content:[{type:'text',text:'export const value=1'}]}}}
     return {callId:c.id,result:{value:{matches:[]}}}
    })}
   }
  }
  const agent={session:{header:{cwd:dir}}}
  const result=await prefetch(tools,...ask(agent,text))
  assert.deepEqual(seen.slice().sort((a,b)=>a.localeCompare(b)),files.slice().sort((a,b)=>a.localeCompare(b)))
  assert.match(contextText(result),/cart\.js/)
  writeFileSync(join(dir,'legacy.js'),'export const value=1\n')
  const agent7={session:{header:{cwd:dir}}}
  const result7=await prefetch(tools,...ask(agent7,text))
  assert.equal(contextText(result7),'')
  assert.equal(memory(agent7).prefetchSkips?.prefetchSkipNoPaths,1)
 }finally{rmSync(dir,{recursive:true,force:true})}
})

test('有唯一命名线索时优先收窄目标，不落入小工作区全量兜底',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'flow-ws-hint-'))
 try{
  const files=['math.js','math.test.js','login.js','cart.js','report.js','utils.js']
  for(const name of files)writeFileSync(join(dir,name),'export const value=1\n')
  const seen=[]
  const tools={
   async execute({calls}){
    return {results:calls.map(c=>{
     const args=JSON.parse(c.arguments)
     if(c.name==='glob'){
      const paths=/login/i.test(args.pattern)?['login.js']:[]
      return {callId:c.id,result:{value:{paths}}}
     }
     if(c.name==='read'){seen.push(args.file_path);return {callId:c.id,result:{content:[{type:'text',text:'export const value=1'}]}}}
     return {callId:c.id,result:{value:{matches:[]}}}
    })}
   }
  }
  const agent={session:{header:{cwd:dir}}}
  const result=await prefetch(tools,...ask(agent,'修复登录页的问题'))
  assert.deepEqual(seen,['login.js'])
  assert.match(contextText(result),/login\.js/)
  assert.doesNotMatch(contextText(result),/cart\.js/)
 }finally{rmSync(dir,{recursive:true,force:true})}
})

test('页面命名线索按表收窄，多候选时回退不猜选',async()=>{
 const cases=[
  {prompt:'修复登录页的问题',files:['math.js','math.test.js','login.js','cart.js','report.js','utils.js'],match:/login/i,expected:['login.js']},
  {prompt:'修复首页的问题',files:['math.js','home.js','cart.js','report.js','utils.js','about.js'],match:/home/i,expected:['home.js']},
  {prompt:'修复登录页的问题',files:['login.js','signin.js','cart.js','report.js','utils.js','about.js'],match:/login|signin/i,expected:null},
 ]
 for(const item of cases){
  const dir=mkdtempSync(join(tmpdir(),'flow-ws-hint-table-'))
  try{
   for(const name of item.files)writeFileSync(join(dir,name),'export const value=1\n')
   const seen=[]
   const tools={
    async execute({calls}){
     return {results:calls.map(c=>{
      const args=JSON.parse(c.arguments)
      if(c.name==='glob'){
       const paths=item.match.test(args.pattern)?item.files.filter(name=>item.match.test(name)):[]
       return {callId:c.id,result:{value:{paths}}}
      }
      if(c.name==='read'){seen.push(args.file_path);return {callId:c.id,result:{content:[{type:'text',text:'export const value=1'}]}}}
      return {callId:c.id,result:{value:{matches:[]}}}
     })}
    }
   }
   const agent={session:{header:{cwd:dir}}}
   const result=await prefetch(tools,...ask(agent,item.prompt))
   const expected=item.expected??item.files.slice().sort((a,b)=>a.localeCompare(b))
   assert.deepEqual(seen,expected,item.prompt)
   assert.equal(result.messages.length,2,item.prompt)
  }finally{rmSync(dir,{recursive:true,force:true})}
 }
})

test('命名线索多候选且超过源码上限时跳过预取',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'flow-ws-hint-skip-'))
 try{
  const files=['login.js','signin.js','cart.js','report.js','utils.js','about.js','legacy.js']
  for(const name of files)writeFileSync(join(dir,name),'export const value=1\n')
  const seen=[]
  const tools={
   async execute({calls}){
    return {results:calls.map(c=>{
     const args=JSON.parse(c.arguments)
     if(c.name==='glob'){
      const paths=/login|signin/i.test(args.pattern)?['login.js','signin.js']:[]
      return {callId:c.id,result:{value:{paths}}}
     }
     if(c.name==='read'){seen.push(args.file_path);return {callId:c.id,result:{content:[{type:'text',text:'export const value=1'}]}}}
     return {callId:c.id,result:{value:{matches:[]}}}
    })}
   }
  }
  const agent={session:{header:{cwd:dir}}}
  const result=await prefetch(tools,...ask(agent,'修复登录页的问题'))
  assert.equal(seen.length,0)
  assert.equal(contextText(result),'')
  assert.equal(memory(agent).prefetchSkips?.prefetchSkipNoPaths,1)
 }finally{rmSync(dir,{recursive:true,force:true})}
})

test('隐式发现超时后放弃预取并计入 NoPaths',async()=>{
 process.env.DSH_FLOW_DISCOVERY_TIMEOUT_MS='50'
 try{
  const tools={async execute(input){
   const signal=input.signal
   if(signal?.aborted)throw Error('aborted')
   await new Promise((_,reject)=>{signal?.addEventListener('abort',()=>reject(Error('aborted')),{once:true})})
   return {results:[]}
  }}
  const agent={}
  const started=performance.now()
  const result=await prefetch(tools,...ask(agent,'检查 fooBar 的实现'))
  assert.equal(result.kind,'enter')
  assert.equal(memory(agent).prefetchSkips.prefetchSkipNoPaths,1)
  assert.ok(performance.now()-started<500)
 }finally{delete process.env.DSH_FLOW_DISCOVERY_TIMEOUT_MS}
})
