import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { auditPlan, verification } from './tracker.js'
import { requestedFiles } from './workflow.js'
import { parseCoverage } from './coverage.js'
import { observe, predict } from './engine.js'
import { learn } from './adaptive.js'
import { startTurn, review } from './review.js'
import { fixture } from './flow-test-helpers.js'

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

test('自动验收保留多语言测试与覆盖率条件，混入业务条件时转人工',()=>{
 const accepted=acceptance=>!auditPlan('运行测试',[{title:'验证',acceptance,files:['a.js'],test:true,command:'npm test',coverageRequired:true,minimumCoverage:80,autoAccept:true}]).some(x=>x.code==='unsafe-auto-accept')
 for(const text of ['测试通过且覆盖率达标','Tests pass and coverage >= 80%','Pruebas aprobadas, cobertura 80%','Testes passaram, cobertura 80%','Тесты прошли, покрытие 80%','テスト成功、カバレッジ 80%','테스트 통과, 커버리지 80%']){
  assert.equal(accepted(text),true,text)
 }
 assert.equal(accepted('覆盖率达标且用户能够成功注册并收到验证码'),false)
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
 const {agent,j,step,tool,stats,h,dir}=fixture(t),text='修复 parser.js 并运行测试'
 agent.session.header.cwd=dir
 await step(1,text)
 await h.flow_progress({action:'plan',items:[{
  title:'验证 parser.js',acceptance:'parser.js 测试通过',files:['parser.js'],test:true,command:'node --test parser.test.js',testReport:'reports/junit.xml'
 }]},{agent})
 const turn=startTurn(text,j.binding(agent),1);await tool('edit',{file_path:'parser.js'})
 const calls=[]
 const tools={async execute({calls:[c]}){const args=JSON.parse(c.arguments);calls.push(c.name)
  if(c.name==='read')return {results:[{callId:c.id,result:{content:[{type:'text',text:'<path>reports/junit.xml</path>\n<type>file</type>\n<content>\n1: <testsuite tests="2" failures="0" errors="0" skipped="0">\n2: <testcase name="a"/>\n3: <testcase name="b"/>\n4: </testsuite>\n(End of file - total 4 lines)\n</content>'}]}}]}
  mkdirSync(join(dir,'reports'),{recursive:true});writeFileSync(join(dir,'reports','junit.xml'),'<testsuite tests="2" failures="0" errors="0" skipped="0"><testcase name="a"/><testcase name="b"/></testsuite>')
  return {results:[{callId:c.id,result:{value:{exitCode:0},content:[{type:'text',text:'custom runner summary'}]}}]}
 }}
 await review(tools,j,{agent,turn:1},turn)
 assert.deepEqual(calls,[process.platform==='win32'?'pwsh':'bash','read'])
 const state=(await stats()).task
 assert.equal(state.check,'passed')
 assert.ok(state.evidence.some(item=>item.file==='parser.js'))
})

test('计划测试报告文件中的覆盖率内容会按行号剥离后解析',async t=>{
 const {agent,j,step,tool,stats,h,dir}=fixture(t),text='修复 parser.js 并运行测试'
 agent.session.header.cwd=dir
 await step(1,text)
 await h.flow_progress({action:'plan',items:[{
  title:'验证 parser.js',acceptance:'parser.js 测试通过且覆盖率达标',files:['parser.js'],test:true,
  command:'node --test parser.test.js',coverageRequired:true,minimumCoverage:70,testReport:'coverage/lcov.info',autoAccept:true
 }]},{agent})
 const turn=startTurn(text,j.binding(agent),1);await tool('edit',{file_path:'parser.js'})
 const tools={async execute({calls:[c]}){const args=JSON.parse(c.arguments)
  if(c.name==='read')return {results:[{callId:c.id,result:{content:[{type:'text',text:'<path>coverage/lcov.info</path>\n<type>file</type>\n<content>\n1: TN:\n2: SF:parser.js\n3: LF:10\n4: LH:8\n5: end_of_record\n(End of file - total 5 lines)\n</content>'}]}}]}
  mkdirSync(join(dir,'coverage'),{recursive:true});writeFileSync(join(dir,'coverage','lcov.info'),'TN:\nSF:parser.js\nLF:10\nLH:8\nend_of_record')
  return {results:[{callId:c.id,result:{value:{exitCode:0},content:[{type:'text',text:'{"tests":1,"passed":1,"failed":0}'}]}}]}
 }}
 await review(tools,j,{agent,turn:1},turn)
 const state=(await stats()).task
 assert.ok(state.coverage.some(row=>row.file==='parser.js'&&row.linePercent===80))
 const checklistItem=(await stats()).checklist.find(item=>item.id===1)
 assert.equal(checklistItem?.coverage.status,'met')
 assert.equal(checklistItem?.status,'已核对并有测试记录')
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
 assert.deepEqual(parseCoverage('--- | --- | --- | --- | ---\nsrc/a.js | 1 | 1 | 1 | 80 |',['src/a.js']),[])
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
