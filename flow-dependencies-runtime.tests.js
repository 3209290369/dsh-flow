import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync, utimesSync } from 'node:fs'
import { batch, prefetch, requestedFiles, rememberReads } from './workflow.js'
import { tmpdir, homedir } from 'node:os'
import { join, delimiter } from 'node:path'
import { parseCoverage } from './coverage.js'
import { scanDependencies } from './dependencies.js'
import { observeCoverage, observe, memory, sections } from './engine.js'
import { configureRuntimeTrace, withRuntimeTraceEnvironment, loadRuntimeTrace, enterRuntimeTraceEnvironment } from './runtime-trace.js'
import { traceRootDir, selectTraceRoot } from './runtime-trace-core.mjs'
import { loadBuildManifests, matchBuildRoutes, clearBuildManifestCache } from './build-manifests.js'
import { verification } from './tracker.js'
import { typeAliases } from './import-resolver.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { startTurn, review } from './review.js'
import { fixture, mockRead, contextText, ask, findRuntime, end, source } from './flow-test-helpers.js'

test('统计本轮用量、预取及后续重读，不重复累计',async t=>{
 const {agent,h,step,stats,tool}=fixture(t);await step(1,'处理数据');await tool('read',{file_path:'a.js'})
 const state=memory(agent);state.offered=new Set(['a.js','b.js']);state.rereads=new Set(['b.js'])
 agent.session.snapshotEvents().push(...[17,29].map(totalTokens=>({type:'assistant/message',data:{usage:{totalTokens}}})))
 for(let i=0;i<2;i++)await h['agent/turn-stopping']({agent,turn:1})
 const m=await stats();assert.deepEqual([m.modelSteps,m.modelTokens,m.prefetchFiles,m.prefetchRereads,m.prefetchUnobserved],[2,46,2,1,1])
 assert.equal(m.prefetchRereadRate,.5);assert.equal(m.prefetchUnobservedRate,.5)
})
test('预取采纳区分完整重读与截断续读，并按工作区相对路径归并',async t=>{
 const {agent,h,step,stats,tool}=fixture(t)
 agent.session.header.cwd='D:/work/demo'
 await step(1,'处理文件')
 const state=memory(agent)
 state.offered=new Set(['a.js','b.js'])
 state.offeredInfo=new Map([['b.js',{nextLine:86}]])
 state.rereads=new Set();state.supplements=new Set()
 const read=(file,offset)=>rememberReads({agent,name:'read',arguments:{file_path:file,...(offset?{offset}:{})}},{content:[{type:'text',text:'1: ok'}]})
 read('D:\\work\\demo\\a.js')
 read('D:\\work\\demo\\b.js',86)
 assert.deepEqual([...state.rereads],[ 'a.js' ])
 assert.deepEqual([...state.supplements],[ 'b.js' ])
 await tool('read',{file_path:'other.js'})
 await h['agent/turn-stopping']({agent,turn:1})
 const m=await stats()
 assert.deepEqual([m.prefetchFiles,m.prefetchRereads,m.prefetchSupplements,m.prefetchUnobserved],[2,1,1,0])
})
test('预取范围内的偏移读取仍计为完整重读',()=>{
 const agent={session:{header:{cwd:'D:/work/demo'}}}
 const state=memory(agent)
 state.offered=new Set(['a.js']);state.offeredInfo=new Map([['a.js',{nextLine:86}]]);state.rereads=new Set();state.supplements=new Set()
 observe(agent,'a.js','',true,86)
 assert.deepEqual([...state.supplements],['a.js']);assert.equal(state.rereads.size,0)
 observe(agent,'a.js','',true,85)
 assert.deepEqual([...state.rereads],['a.js']);assert.equal(state.supplements.size,0)
})
test('预取后编辑目标文件计为已观察，与重读/续读并集去重',async t=>{
 const {agent,h,step,stats,tool}=fixture(t)
 await step(1,'处理文件')
 const state=memory(agent)
 state.offered=new Set(['a.js','b.js','c.js'])
 state.rereads=new Set(['b.js']);state.supplements=new Set();state.touched=new Set()
 await tool('edit',{file_path:'a.js'})
 await tool('edit',{file_path:'b.js'})
 await h['agent/turn-stopping']({agent,turn:1})
 const m=await stats()
 assert.deepEqual([m.prefetchFiles,m.prefetchRereads,m.prefetchSupplements,m.prefetchTouched,m.prefetchUnobserved],[3,1,0,2,1])
 assert.equal(m.prefetchUnobservedRate,1/3)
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
 assert.deepEqual(scanDependencies('src/a.js','export function run(a) {\n  return a + 1\n}'),[])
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
test('结构索引声明前置过滤覆盖箭头函数、修饰符与构造函数写法',()=>{
 const names=text=>sections(text).filter(x=>x.kind!=='paragraph').map(x=>x.name)
 const cases=[
  ['export const parse = (x) => {\n  return x\n}','parse'],
  ['export default class Box {\n  get() {\n    return 1\n  }\n}','Box,get'],
  ['interface Api {\n  run(): void\n}','Api'],
  ['pub(crate) unsafe fn run() {\n}','run'],
  ['suspend fun fetch() {\n}','fetch'],
  ['class Widget {\n  Widget() {\n  }\n}','Widget,Widget']
 ]
 for(const [text,expected] of cases) assert.equal(names(text).join(','),expected,text)
 assert.deepEqual(names('const plain = 1\nreturn plain'),[])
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
 const ambiguous=['mode: set','example.com/app/a/calc.go:1.1,2.2 1 1','example.com/app/b/calc.go:1.1,2.2 1 0'].join('\n')
 assert.deepEqual(parseCoverage(ambiguous,['calc.go']),[])
 assert.deepEqual(parseCoverage(ambiguous,['a/calc.go','b/calc.go']),[
   {file:'a/calc.go',linePercent:100,branchPercent:null,functionPercent:null,format:'go-cover'},
   {file:'b/calc.go',linePercent:0,branchPercent:null,functionPercent:null,format:'go-cover'}
 ])
 const xml='<coverage><packages><package><classes><class name="calc" filename="src/calc.go" line-rate="0.8" branch-rate="0.5"><methods><method name="A" line-rate="1"/><method name="B" line-rate="0"/></methods></class></classes></package></packages></coverage>'
 assert.deepEqual(parseCoverage(xml,['src/calc.go']),[{file:'src/calc.go',linePercent:80,branchPercent:50,functionPercent:50,format:'cobertura'}])
 const multi='<classes><class filename="src/a.js" line-rate="1"><methods><method line-rate="1"/><method line-rate="1"/></methods></class><class filename="src/b.js" line-rate="0.5"><methods><method line-rate="0"/></methods></class></classes>'
 assert.deepEqual(parseCoverage(multi,['src/a.js','src/b.js']),[
   {file:'src/a.js',linePercent:100,branchPercent:null,functionPercent:100,format:'cobertura'},
   {file:'src/b.js',linePercent:50,branchPercent:null,functionPercent:0,format:'cobertura'}
 ])
 const table='File | % Stmts | % Branch | % Funcs | % Lines |\n\x1b[2m-----------------|---------|----------|---------|---------|\x1b[0m\n\x1b[32m src/calc.js \x1b[39m |      80 |       50 |     100 |      90 |'
 assert.deepEqual(parseCoverage(table,['src/calc.js']),[{file:'src/calc.js',linePercent:90,branchPercent:50,functionPercent:100,format:'istanbul-text'}])
})
test('回合结束为 Go 修改匹配并运行定向测试',async t=>{
 const {agent,tool,step,j,stats}=fixture(t),text='修改 pkg/a.go 并运行测试',calls=[];agent.steer=()=>{}
 await step(1,text);const turn=startTurn(text,j.binding(agent),1);await tool('edit',{file_path:'pkg/a.go'})
 const tools={async execute({calls:[c]}){calls.push(c);return {results:[{callId:c.id,result:c.name==='glob'?{value:{paths:['pkg/a_test.go']}}:{value:{exitCode:0},content:[{type:'text',text:'ok  example/pkg  0.01s'}]}}]}}}
 await review(tools,j,{agent,turn:1},turn)
 assert.equal(calls.length,2)
 assert.equal(JSON.parse(calls[1].arguments).command,'go test ./pkg')
 const state=await stats()
 assert.equal(state.pending,0)
 assert.ok(state.task.evidence.some(row=>row.file==='pkg/a.go'))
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
 {
  const seen=[],tools=mockRead(({file_path:p})=>{seen.push(p);return p==='src/a.js'?"import './b.js'":'export const b=1'})
  await prefetch(tools,...ask({},'读取 src/a.js，不要修改测试文件。'))
  assert.deepEqual(seen,['src/a.js','src/b.js'])
 }
 {
  const seen=[],tools=mockRead(({file_path:p})=>{seen.push(p);return p==='src/a.js'?"import './b.js'":'export const b=1'})
  await prefetch(tools,...ask({},'读取 src/a.js，排除依赖。'))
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
test('运行时追踪按修改时间排序并清理过期文件',async()=>{
 const project=mkdtempSync(join(tmpdir(),'flow-trace-order-project-'))
 const base=mkdtempSync(join(tmpdir(),'flow-trace-order-base-'))
 try{
  const dir=traceRootDir(base,project);mkdirSync(dir,{recursive:true})
  const now=Date.now()/1000
  const oldFile=join(dir,'999999-100.jsonl'),newFile=join(dir,'1-200.jsonl'),staleFile=join(dir,'9999999-50.jsonl')
  writeFileSync(oldFile,JSON.stringify({p:'src/old.js',c:'src/dep-old.js'})+'\n')
  writeFileSync(newFile,JSON.stringify({p:'src/new.js',c:'src/dep-new.js'})+'\n')
  writeFileSync(staleFile,JSON.stringify({p:'src/stale.js',c:'src/dep-stale.js'})+'\n')
  utimesSync(oldFile,now-120,now-120)
  utimesSync(newFile,now,now)
  utimesSync(staleFile,now-8*24*3600,now-8*24*3600)
  const pairs=await loadRuntimeTrace(base,project)
  assert.equal([...pairs.keys()][0],'src/new.js')
  assert.ok(pairs.has('src/old.js'))
  assert.equal(pairs.has('src/stale.js'),false)
  assert.equal(existsSync(staleFile),false)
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
test('并发追踪环境的根目录在嵌套进入和退出时按序恢复',()=>{
 const beforeRoot=process.env.DSH_FLOW_TRACE_ROOT,beforeRoots=process.env.DSH_FLOW_TRACE_ROOTS
 const releases=[]
 try{
  releases.push(enterRuntimeTraceEnvironment('D:/repo/a'))
  assert.equal(process.env.DSH_FLOW_TRACE_ROOT,'D:/repo/a')
  assert.equal(process.env.DSH_FLOW_TRACE_ROOTS,undefined)
  releases.push(enterRuntimeTraceEnvironment('D:/repo/b'))
  assert.equal(process.env.DSH_FLOW_TRACE_ROOT,'D:/repo/b')
  assert.deepEqual(JSON.parse(process.env.DSH_FLOW_TRACE_ROOTS),['D:/repo/a','D:/repo/b'])
  releases[1]()
  assert.equal(process.env.DSH_FLOW_TRACE_ROOT,'D:/repo/a')
  assert.equal(process.env.DSH_FLOW_TRACE_ROOTS,undefined)
  releases.push(enterRuntimeTraceEnvironment())
  assert.equal(process.env.DSH_FLOW_TRACE_ROOT,undefined)
  releases[0]()
  assert.equal(process.env.DSH_FLOW_TRACE_ROOT,undefined)
  releases[2]()
  assert.equal(process.env.DSH_FLOW_TRACE_ROOT,beforeRoot)
  assert.equal(process.env.DSH_FLOW_TRACE_ROOTS,beforeRoots)
 }finally{
  for(const release of releases)release()
  while(process.env.DSH_FLOW_TRACE_ROOT!==beforeRoot){if(beforeRoot===undefined)delete process.env.DSH_FLOW_TRACE_ROOT;else process.env.DSH_FLOW_TRACE_ROOT=beforeRoot}
  if(beforeRoots===undefined)delete process.env.DSH_FLOW_TRACE_ROOTS;else process.env.DSH_FLOW_TRACE_ROOTS=beforeRoots
 }
})

test('并发追踪根目录候选按子进程 cwd 选择最匹配的根目录',()=>{
 const roots=JSON.stringify(['D:/repo/a','D:/repo/b'])
 assert.equal(selectTraceRoot(roots,'D:/repo/b','D:/repo/a/src').replaceAll('\\','/'),'D:/repo/a')
 assert.equal(selectTraceRoot(roots,'D:/repo/b','D:/repo/b/src').replaceAll('\\','/'),'D:/repo/b')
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
  writeFileSync(join(project,'.next','routes-manifest.json'),JSON.stringify({
   staticRoutes:['/','/about'],
  }))
  const manifests=await loadBuildManifests(project)
  assert.ok(manifests.routes.get('/dashboard').some(pattern=>pattern.includes('src/pages/dashboard.tsx')))
  assert.ok(manifests.routes.get('/').some(pattern=>pattern.includes('src/app/page.tsx')))
  assert.ok(manifests.routes.get('/about').some(pattern=>pattern.includes('src/pages/about.tsx')))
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

test('隐式发现首个扫描失败后仍继续回退并完成预取',async()=>{
 let globCalls=0
 const tools={async execute({calls:[call]}){
  const args=JSON.parse(call.arguments)
  if(call.name==='glob'){
   globCalls++
   if(globCalls===1)throw Error('temporary glob failure')
   return {results:[{callId:call.id,result:{value:{paths:['Login.vue'],incomplete:false}}}]}
  }
  if(call.name==='read'){
   const body='<path>Login.vue</path>\n<type>file</type>\n<content>\n1: <template/>\n(End of file - total 1 lines)\n</content>'
   return {results:[{callId:call.id,result:{content:[{type:'text',text:body}]}}]}
  }
  throw Error('unexpected '+call.name+' '+JSON.stringify(args))
 }}
 const result=await prefetch(tools,...ask({},'修复登录页面'))
 assert.equal(globCalls,2)
 assert.match(contextText(result),/Login\.vue/)
})

test('标识符搜索返回畸形匹配项时跳过并保留有效文件',async()=>{
 let readPaths=[]
 const tools={async execute({calls:[call]}){
  const args=JSON.parse(call.arguments)
  if(call.name==='grep')return {results:[{callId:call.id,result:{value:{matches:[{path:null},{path:'src/fooBar.js'}]}}}]}
  if(call.name==='read'){
   readPaths.push(args.file_path)
   const body=`<path>${args.file_path}</path>\n<type>file</type>\n<content>\n1: export const fooBar = 1\n(End of file - total 1 lines)\n</content>`
   return {results:[{callId:call.id,result:{content:[{type:'text',text:body}]}}]}
  }
  return {results:[{callId:call.id,result:{value:{paths:[]}}}]}
 }}
 const result=await prefetch(tools,...ask({},'分析 fooBar 的实现'))
 assert.deepEqual(readPaths,['src/fooBar.js'])
 assert.match(contextText(result),/src\/fooBar\.js/)
})

test('运行时追踪加载限制父文件总数与单文件行数',async()=>{
 const base=mkdtempSync(join(tmpdir(),'flow-trace-cap-'))
 try{
  const cwd=base,dir=traceRootDir(base,cwd)
  mkdirSync(dir,{recursive:true})
  const lines=[]
  for(let i=0;i<4200;i++)lines.push(JSON.stringify({p:`parent-${i}.js`,c:`child-${i}.js`}))
  writeFileSync(join(dir,'trace.jsonl'),lines.join('\n'))
  const pairs=await loadRuntimeTrace(base,cwd)
  assert.equal(pairs.size,4096)
 }finally{rmSync(base,{recursive:true,force:true})}
})

test('构建清单支持 Rollup 嵌套 modules 数组格式',async()=>{
 clearBuildManifestCache()
 const project=mkdtempSync(join(tmpdir(),'flow-build-rollup-nested-'))
 try{
  mkdirSync(join(project,'dist'),{recursive:true})
  const entry=join(project,'src','entry.js'),child=join(project,'src','child.js')
  writeFileSync(join(project,'dist','rollup-manifest.json'),JSON.stringify({modules:{modules:[
   {id:entry,importedIds:[child]},
   {id:child,importedIds:[]},
  ]}}))
  const manifests=await loadBuildManifests(project)
  assert.deepEqual(manifests.edges.get('src/entry.js'),['src/child.js'])
 }finally{rmSync(project,{recursive:true,force:true})}
})

test('构建清单支持自定义路径，并按原有规则过滤空文件和越界路径',async()=>{
 clearBuildManifestCache()
 const project=mkdtempSync(join(tmpdir(),'flow-build-custom-'))
 const oldEnv=process.env.DSH_FLOW_BUILD_MANIFESTS
 try{
  mkdirSync(join(project,'custom'),{recursive:true})
  writeFileSync(join(project,'custom','graph.json'),'{}')
  writeFileSync(join(project,'custom','empty.json'),'')
  writeFileSync(join(project,'custom','bundle.json'),'{"src":{"file":"assets/a.js"}}')
  process.env.DSH_FLOW_BUILD_MANIFESTS='custom/graph.json; custom/empty.json, custom/bundle.json;../outside.json'
  const manifests=await loadBuildManifests(project)
  assert.deepEqual(manifests.files,['custom/bundle.json','custom/graph.json'])
 }finally{
  if(oldEnv===undefined)delete process.env.DSH_FLOW_BUILD_MANIFESTS
  else process.env.DSH_FLOW_BUILD_MANIFESTS=oldEnv
  rmSync(project,{recursive:true,force:true})
 }
})

test('类型别名读取异常后可重试且编辑期间不缓存旧结果',async()=>{
 const agent={}
 const state=memory(agent)
 let fail=true
 const config=JSON.stringify({compilerOptions:{baseUrl:'.',paths:{'@/*':['src/*']}}})
 const tools={async execute({calls:[call]}){
  const file=JSON.parse(call.arguments).file_path
  if(fail)throw Error('temporary read failure')
  if(file==='tsconfig.json')return {results:[{callId:call.id,result:{content:[{type:'text',text:config}]}}]}
  return {results:[{callId:call.id,result:{isError:true,content:[]}}]}
 }}
 assert.deepEqual(await typeAliases(tools,{agent}),[])
 assert.equal(state.tsAliasesLoaded,undefined)
 fail=false
 const aliases=await typeAliases(tools,{agent})
 assert.equal(aliases[0].prefix,'@/')
 assert.equal(state.tsAliasesLoaded,true)

 const changed={}
 const changedState=memory(changed)
 const gate=Promise.withResolvers()
 let reads=0
 const slow={async execute({calls:[call]}){
  reads++
  if(reads===1)await gate.promise
  if(reads===1)return {results:[{callId:call.id,result:{content:[{type:'text',text:JSON.stringify({compilerOptions:{baseUrl:'.',paths:{'@/*':['old/*']}}})}]}}]}
  return {results:[{callId:call.id,result:{isError:true,content:[]}}]}
 }}
 const pending=typeAliases(slow,{agent:changed})
 changedState.epoch++
 gate.resolve()
 await pending
 assert.equal(changedState.tsAliasesLoaded,undefined)
 assert.equal(changedState.tsAliases,undefined)
})

test('编辑文件后清空类型别名与读取脱敏分页缓存',async t=>{
 const {agent,tool}=fixture(t)
 const state=memory(agent)
 state.tsAliases=[{prefix:'@/',target:'old/*',base:'.',star:true}]
 state.tsAliasesLoaded=true
 state.tsAliasesPromise=Promise.resolve([])
 state.sanitizeStates=new Map([['a.txt',{inKey:true}]])
 await tool('edit',{file_path:'tsconfig.json'})
 assert.equal(state.tsAliasesLoaded,false)
 assert.equal(state.tsAliases,undefined)
 assert.equal(state.tsAliasesPromise,undefined)
 assert.equal(state.sanitizeStates.size,0)
})
