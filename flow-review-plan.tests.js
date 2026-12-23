import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { observe, predict, memory } from './engine.js'
import { learn, persist, schedule } from './adaptive.js'
import { startTurn, review } from './review.js'
import { auditPlan } from './plan-audit.js'
import { fixture, contextText, source } from './flow-test-helpers.js'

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
test('纯语义计划项可依据文件修改验收并清理待验证状态',async t=>{
 const {agent,h,step,tool,stats}=fixture(t)
 await step(1,'更新文档并调整界面文案')
 await h.flow_progress({action:'plan',items:[
  {title:'更新使用文档',acceptance:'docs/guide.md 说明新流程',dependsOn:[],files:['docs/guide.md']},
  {title:'调整界面文案',acceptance:'src/ui.js 文案与新流程一致',dependsOn:[1],files:['src/ui.js']}
 ]},{agent})
 await tool('edit',{file_path:'docs/guide.md'})
 assert.equal((await stats()).pending,1)
 const first=JSON.parse(await h.flow_progress({action:'update',item:1,status:'accepted',files:['docs/guide.md']},{agent}))
 assert.equal(first.accepted,true)
 assert.equal((await stats()).pending,0)
 assert.equal((await stats()).checklist[0].status,'已验收')
 const second=JSON.parse(await h.flow_progress({action:'update',item:2,status:'active',files:['src/ui.js']},{agent}))
 assert.equal(second.ready,true)
 await tool('edit',{file_path:'src/ui.js'})
 const secondDone=JSON.parse(await h.flow_progress({action:'update',item:2,status:'accepted'},{agent}))
 assert.equal(secondDone.accepted,true)
 assert.equal((await stats()).pending,0)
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
test('自适应学习写入失败时保留待持久化样本',async t=>{
 const {dir,agent}=fixture(t),state=memory(agent)
 writeFileSync(join(dir,'blocker'),'x')
 state.file=join(dir,'blocker','project.json')
 state.pendingPairs=new Map([['a'.repeat(64),2]])
 state.samples=1;state.cost=42
 await assert.rejects(persist(agent))
 assert.equal(state.pendingPairs.get('a'.repeat(64)),2)
 assert.equal(state.samples,1)
})
test('结构化计划允许省略最低覆盖率，但拒绝非法门槛和语义自动验收',async t=>{
 const {agent,h,step}=fixture(t);await step(1,'实现功能并运行覆盖测试')
 const checklist=JSON.parse(await h.flow_progress({action:'plan',items:[
  {title:'覆盖测试',acceptance:'测试通过且覆盖率达标',files:['a.js'],test:true,coverageRequired:true}
 ]},{agent}))
 assert.equal(checklist[0].coverageRequired,true)
 assert.equal(checklist[0].coverage.minimum,undefined)
 assert.equal(checklist[0].autoAccept,false)
 for(const bad of [null,false,'',120,-1,'80',NaN]){
  await assert.rejects(h.flow_progress({action:'plan',items:[
   {title:'坏门槛',acceptance:'覆盖率达到',files:['a.js'],test:true,coverageRequired:true,minimumCoverage:bad}
  ]},{agent}),/覆盖率要求必须是/)
 }
 await assert.rejects(h.flow_progress({action:'plan',items:[
  {title:'语义自动验收',acceptance:'界面美观易用',files:['a.js'],test:true,command:'node --test a.test.js',coverageRequired:true,minimumCoverage:80,autoAccept:true}
 ]},{agent}),/语义验收/)
})

test('工作区根目录决定绝对覆盖率路径，不按目录深度猜测',async t=>{
 const {agent,j,step}=fixture(t)
 agent.session.header.cwd='D:/users/sample/project'
 await step(1,'测试 utils.js 和 src/a.js')
 await j.plan(agent,[{title:'覆盖验证',acceptance:'测试通过',files:['utils.js','src/a.js'],test:true,coverageRequired:true}])
 const lcov=path=>`SF:${path}\nLF:2\nLH:1\nend_of_record`
 const rows=await j.coverage(agent,[lcov('D:\\users\\sample\\project\\utils.js'),lcov('D:/users/sample/other/src/a.js')].join('\n'))
 assert.deepEqual(rows.map(row=>row.file),['utils.js'])
 const {task}=await j.stats(agent)
 assert.equal(task.coverage[0].linePercent,50)
 await j.record({agent,name:'bash',arguments:{command:'npm test'}},{content:[{text:'1 passed\n'+lcov('D:/users/sample/project/sub/src/a.js')}]})
 assert.deepEqual((await j.stats(agent)).task.coverage.map(row=>row.file),['utils.js'])
})

test('计划录入与审计拒绝无目标、无机器验收依据或门槛无效的自动验收',async t=>{
 const {agent,j,step}=fixture(t)
 await step(1,'运行测试')
 const base={title:'验证',acceptance:'测试通过且覆盖率达标',test:true,command:'npm test',files:['a.js'],coverageRequired:true,minimumCoverage:80,autoAccept:true}
 for(const change of [{files:[]},{acceptance:'用户能够成功注册并收到验证码'},{minimumCoverage:'80'},{autoAccept:'false'}]){
  const item={...base,...change}
  assert.ok(auditPlan('运行测试',[item]).some(x=>x.code==='unsafe-auto-accept'))
  await assert.rejects(j.plan(agent,[item]))
 }
 const manual={...base,autoAccept:false,minimumCoverage:null}
 assert.ok(auditPlan('运行测试',[manual]).some(x=>x.code==='invalid-coverage-threshold'))
})

test('前置项撤销后，已验收的后续项不能再解锁下一级',async t=>{
 const {agent,j,step,tool,stats}=fixture(t)
 await step(1,'修改三个模块')
 await j.plan(agent,['a','b','c'].map((name,i)=>({title:`修改 ${name}`,acceptance:'改动已确认',files:[name+'.js'],dependsOn:i?[i]:[]})))
 await tool('edit',{file_path:'a.js'})
 await j.item(agent,1,'accepted')
 await tool('edit',{file_path:'b.js'})
 await j.item(agent,2,'accepted')
 assert.equal((await stats()).checklist[2].ready,true)
 await tool('edit',{file_path:'a.js'})
 const {checklist}=await stats()
 assert.equal(checklist[1].accepted,false)
 assert.deepEqual(checklist[1].blockedBy,[1])
 assert.deepEqual(checklist[2].blockedBy,[2])
 assert.equal(checklist[2].ready,false)
})

test('测试失败后，随后通过但未提供覆盖率的测试不能沿用旧报告',async t=>{
 const {agent,j,step,tool,stats}=fixture(t)
 await step(1,'验证 a.js')
 const command='node --test a.test.js'
 await j.plan(agent,[{title:'验证',acceptance:'覆盖率达标',files:['a.js'],test:true,command,coverageRequired:true,minimumCoverage:80}])
 await tool('edit',{file_path:'a.js'})
 await tool('bash',{command},'1 passed\nSF:a.js\nLF:10\nLH:10\nend_of_record')
 await j.item(agent,1,'accepted')
 await tool('bash',{command},'1 failed')
 await tool('bash',{command},'1 passed')
 assert.equal((await stats()).checklist[0].coverage.status,'not-measured')
 await assert.rejects(j.item(agent,1,'accepted'),/覆盖率/)
})

test('外部覆盖率报告补齐的验证证据也受文件哈希保护',async t=>{
 const {agent,dir,j,step,tool,stats}=fixture(t)
 agent.session.header.cwd=dir
 writeFileSync(join(dir,'a.js'),'export const a=1')
 await step(1,'测试 a.js')
 await j.plan(agent,[{title:'验证',acceptance:'覆盖率达标',files:['a.js'],test:true,command:'npm test',coverageRequired:true,minimumCoverage:80}])
 await tool('bash',{command:'npm test'},'1 passed')
 await j.coverage(agent,'SF:a.js\nLF:1\nLH:1\nend_of_record')
 await j.item(agent,1,'accepted')
 assert.equal((await stats()).checklist[0].accepted,true)
 writeFileSync(join(dir,'a.js'),'export const a=2')
 assert.equal((await stats()).checklist[0].accepted,false)
})

test('定向命令名称匹配不能提前清除覆盖率不足的待验证文件',async t=>{
 const {agent,j,step,tool,stats}=fixture(t)
 await step(1,'修复 a.js 并验证覆盖率')
 const command='node --test a.test.js'
 await j.plan(agent,[{title:'验证',acceptance:'覆盖率达标',test:true,command,files:['a.js'],coverageRequired:true,minimumCoverage:80}])
 await tool('edit',{file_path:'a.js'})
 await tool('bash',{command},'1 passed\nSF:a.js\nLF:10\nLH:5\nend_of_record')
 const low=await stats()
 assert.equal(low.pending,1)
 assert.deepEqual(low.task.outstanding,['a.js'])
 assert.equal(low.checklist[0].coverage.status,'below-threshold')
 await j.coverage(agent,'SF:a.js\nLF:10\nLH:9\nend_of_record')
 assert.equal((await stats()).pending,0)
 await tool('bash',{command},'1 passed')
 assert.equal((await stats()).checklist[0].coverage.status,'not-measured')
 await assert.rejects(j.item(agent,1,'accepted'),/覆盖率/)
})

test('已手动标记依赖阻塞的验证在前置项通过后自动就绪',async t=>{
 const {agent,j,step,tool,stats}=fixture(t)
 await step(1,'修改 a.js 并测试')
 await j.plan(agent,[
  {title:'修改 a.js',acceptance:'人工核对',files:['a.js']},
  {title:'验证 a.js',acceptance:'测试通过',test:true,files:['a.js'],dependsOn:[1]}
 ])
 await j.item(agent,2,'blocked')
 await tool('edit',{file_path:'a.js'})
 await j.item(agent,1,'accepted')
 assert.equal((await stats()).checklist[1].ready,true)
})
