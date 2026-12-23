import { testIntent, testRunIntent, coverageIntent, reportingIntent, dependencyRestriction, uiSemanticIntent } from './multilingual.js'
import { validCoverage } from './guards.js'
import { validTestCommand } from './commands.js'

// Use the same decision at creation, audit, restore and execution time.
// An opt-in flag alone is not evidence that the criterion is measurable.
const clauseSplit = /[,，;；。\n]|并且|且|\band\b/iu
const fileMentionPattern = /(?<![\w./\\:-])(?:[\w-]+\/)*[\w-]+\.(?:js|ts|jsx|tsx|cjs|mjs|vue|py|html|css|json|md|txt|go|rs|java|kt|cs|rb|php|yaml|yml|log)(?!(?:[\w/\\-]|\.[\w/\\-]))/gi
export const namedFiles=label=>label.match(fileMentionPattern)??[]
const clauseDelimiter=/[，,、。；;!?！？\n]|\.(?=\s|$)/u
const nonTokenChars=/[^\p{L}\p{N}_-]+/gu
const tokenChars=/[\p{L}\p{N}_-]+/gu
const cjkChar=/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/

export function autoAcceptanceProblem(item) {
  if(item.autoAccept!==true || item.test!==true || !validTestCommand(item.command) ||
     item.coverageRequired!==true || !validCoverage(item.minimumCoverage) ||
     !Array.isArray(item.files) || !item.files.length || !item.files.every(f=>typeof f==='string'&&f.trim())) {
    return '自动验收需要目标文件、显式测试命令和明确最低覆盖率。'
  }
  const text=typeof item.acceptance==='string'?item.acceptance.trim():''
  const clauses=text.split(clauseSplit).map(part=>part.trim()).filter(Boolean)
  const measurable=part=>coverageIntent.test(part)||testRunIntent.test(part)||part.includes(item.command)
  if(!clauses.length || uiSemanticIntent.test(text) || !clauses.every(measurable)) {
    return '语义验收不能设置自动验收；请将其与测试及覆盖率条件分开。'
  }
  return null
}

// Derive labels from session history. Never persist the original user request.
const clauseConnector=/(?<![\p{L}\p{N}_])(?:and|then|ensuite|puis|et|und|dann|y|e|и|затем|luego|depois)(?![\p{L}\p{N}_])|然后|接着|并且|以及|并(?=接入|实现|添加|增加|修复|修改|更新|优化|重构|测试|验证|运行|执行|检查|开发|创建|删除|写|完成|支持|处理|配置|集成)|(?<!合)和(?=\s*[\p{L}\p{N}_])/iu
const requirementVerbs=/(?:实现|接入|集成|添加|增加|新增|完成|修复|修改|更新|优化|重构|开发|创建|删除|移除|编写|配置|支持|处理|调整|替换|迁移|部署|确保|覆盖|报告|说明|总结|验证|测试|检查|运行|执行|排查|定位|调试|补全|解释|审查|完善|扩展|增强|implement\w*|integrat\w*|add|create|fix|update|modify|refactor|remove|delete|write|configure|support|handle|deploy|ensure|verify|check|run|execute|test\w*|report|summar\w*|implementa\w*|integrar|agregar|añadir|corrig\w*|actualiz\w*|modific\w*|implementer|ajouter|corriger|modifier|mettre à jour|implément\w*|integrier\w*|hinzufügen|korrigier\w*|aktualisier\w*|adicionar|corrigir|implementar|atualizar|реализ\w*|интегр\w*|добав\w*|исправ\w*|обнов\w*|実装|統合|追加|修正|更新|구현|통합|추가|수정|업데이트|テスト|тест\w*|pruebas?|tests?)/giu
const requirementStop=/^(?:的|和|与|及|并|然后|接着|the|and|then|with|for|to|a|an|of|y|e|et|und|и|в|на|der|die|das|le|la|les|un|une)$/iu

function requirementsFrom(text){
  const clauses=String(text??'').split(clauseConnector).flatMap(x=>x.split(clauseDelimiter)).map(x=>x.trim()).filter(Boolean)
  const result=[]
  for(const clause of clauses){
    if(testIntent.test(clause)||coverageIntent.test(clause)||reportingIntent.test(clause)||dependencyRestriction.test(clause))continue
    const files=namedFiles(clause)
    let rest=clause
    for(const file of files)rest=rest.split(file).join(' ')
    rest=rest.replace(requirementVerbs,' ').replace(nonTokenChars,' ').trim()
    const tokens=[...new Set((rest.match(tokenChars)??[]).map(x=>x.toLowerCase())
      .filter(x=>!requirementStop.test(x)&&(x.length>=2)&&( cjkChar.test(x)||x.length>=3 )))]
    if(!tokens.length&&!files.length)continue
    const key=[files.join('|'),tokens.join('|')]
    if(!key.some(Boolean))continue
    result.push({clause:clause.slice(0,160),files,tokens})
  }
  return result
}

export function auditPlan(text,plan=[]) {
  if(!Array.isArray(plan)||!plan.length||!text)return []
  const source=String(text??'')
  const filesOf=item=>Array.isArray(item?.files)?item.files.filter(file=>typeof file==='string'&&file):[]
  const depsOf=item=>Array.isArray(item?.dependsOn)?item.dependsOn:[]
  const findings=[]
  const planned=plan.map((item,index)=>({...item,id:index+1}))
  const verification=item=>{
    const text=`${item.title} ${item.acceptance}`
    return !!(item.test||item.command||testIntent.test(text))
  }
  const reporting=item=>reportingIntent.test(`${item.title} ${item.acceptance}`)
  const mentions=planned.map(item=>[item.title,item.acceptance,item.command??'',...filesOf(item)].join(' ').toLowerCase()).join('\n')
  for(const file of new Set(namedFiles(source)))if(!mentions.includes(file.toLowerCase()))findings.push({code:'missing-file',file,message:`原请求提到了 ${file}，计划没有对应文件或验证项`})
  const requirements=requirementsFrom(source)
  const workItems=planned.filter(item=>!verification(item)&&!reporting(item))
  const planCorpus=planned.map(item=>[item.title,item.acceptance,item.command??'',...filesOf(item)].join(' ').toLowerCase()).join('\n')
  for(const requirement of requirements){
    const fileCovered=requirement.files.length?requirement.files.every(file=>planCorpus.includes(file.toLowerCase())):true
    const tokenCovered=requirement.tokens.every(token=>planCorpus.includes(token))
    if(fileCovered&&tokenCovered)continue
    // Missing files already get a dedicated finding; avoid duplicating that signal.
    if(requirement.files.length&&!fileCovered)continue
    findings.push({code:'missing-requirement',clause:requirement.clause,files:requirement.files,suggestedTitle:requirement.clause.slice(0,140),message:`原请求中的需求“${requirement.clause}”没有对应的计划项`})
  }
  const semanticRequirements=requirements.filter(requirement=>requirement.tokens.length)
  if(semanticRequirements.length>1&&workItems.length<semanticRequirements.length)findings.push({code:'plan-too-coarse',requirements:semanticRequirements.map(x=>x.clause),suggestedItems:semanticRequirements.length,planItems:workItems.length,message:`原请求包含 ${semanticRequirements.length} 个需求片段，计划只有 ${workItems.length} 个工作项，建议按片段拆分后再验收`})
  const asksTest=testIntent.test(source)
  const hasTest=planned.some(verification)
  if(asksTest&&!hasTest)findings.push({code:'missing-verification',message:'原请求要求验证，但计划没有验证步骤'})
  const asksCoverage=coverageIntent.test(source)
  const hasCoverage=planned.some(item=>item.coverageRequired)
  if(asksCoverage&&!hasCoverage)findings.push({code:'missing-coverage',message:'原请求涉及覆盖率，但计划没有明确的逐文件覆盖率验收'})
  const seen=new Set(),byId=new Map(planned.map(item=>[item.id,item]))
  const ancestors=id=>{
    const result=new Set(),stack=[...depsOf(byId.get(id))]
    while(stack.length){
      const parent=stack.pop()
      if(result.has(parent)||!byId.has(parent))continue
      result.add(parent);stack.push(...depsOf(byId.get(parent)))
    }
    return result
  }
  for(const item of planned){
    const files=filesOf(item)
    const signature=`${String(item.title??'').trim().toLowerCase()}|${String(item.acceptance??'').trim().toLowerCase()}|${[...files].sort().join(',')}`
    if(seen.has(signature))findings.push({code:'duplicate-item',item:item.id,message:`第 ${item.id} 项与前序任务标题、验收和文件相同`})
    seen.add(signature)
    if(!verification(item)&&!reporting(item)&&!files.length)findings.push({code:'missing-files',item:item.id,message:`第 ${item.id} 项既不是验证项也没有目标文件`})
    if(verification(item)&&!item.test)findings.push({code:'verification-without-test-flag',item:item.id,message:`第 ${item.id} 项是验证步骤但没有标记 test:true`})
    if(item.coverageRequired&&!verification(item))findings.push({code:'coverage-without-test',item:item.id,message:`第 ${item.id} 项要求覆盖率但不是验证项`})
    if(coverageIntent.test(`${item.title} ${item.acceptance}`)&&!item.coverageRequired)findings.push({code:'coverage-not-structured',item:item.id,message:`第 ${item.id} 项提到覆盖率但没有设置 coverageRequired`})
    if(verification(item)){
      const files=new Set(filesOf(item))
      const related=planned.filter(other=>other.id<item.id&&!verification(other)&&!reporting(other)&&(!files.size||filesOf(other).some(file=>files.has(file))))
      const reachable=ancestors(item.id)
      if(related.some(other=>!reachable.has(other.id)))findings.push({code:'verification-missing-dependency',item:item.id,message:`第 ${item.id} 个验证项没有依赖对应开发项`})
    }
    if(item.minimumCoverage!==undefined&&(!validCoverage(item.minimumCoverage)||item.coverageRequired!==true))
      findings.push({code:'invalid-coverage-threshold',item:item.id,message:`第 ${item.id} 项的最低覆盖率必须是 0–100 的数字并启用覆盖率要求`})
    if(item.autoAccept!==undefined&&item.autoAccept!==false&&autoAcceptanceProblem(item))
      findings.push({code:'unsafe-auto-accept',item:item.id,message:`第 ${item.id} 项不能完全由测试命令和覆盖率自动验收`})
  }
  return findings.slice(0,16)
}
