import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { auditPlan } from './tracker.js'

export function evaluatePlanCases(cases) {
  const rows=cases.map(item=>{
    const actual=[...new Set(auditPlan(item.goal,item.plan).map(finding=>finding.code))]
    const expected=[...new Set(item.expected??actual)]
    const missing=expected.filter(code=>!actual.includes(code))
    const unexpected=actual.filter(code=>!expected.includes(code))
    return {name:item.name,actual,expected,missing,unexpected,pass:!missing.length&&!unexpected.length}
  })
  return {total:rows.length,passed:rows.filter(row=>row.pass).length,rows}
}

async function main() {
  const args=process.argv.slice(2)
  const recordedAt=args.indexOf('--recorded')
  let cases
  if(recordedAt>=0){
    const file=args[recordedAt+1]
    if(!file)throw Error('用法：node plan-eval.mjs --recorded <含 goal 和 plan 的 JSONL>')
    const lines=(await readFile(resolve(file),'utf8')).split(/\r?\n/).filter(line=>line.trim())
    cases=lines.map((line,index)=>{
      const item=JSON.parse(line)
      if(typeof item.goal!=='string'||!Array.isArray(item.plan))throw Error(`第 ${index+1} 行缺少 goal 或 plan`)
      return item
    })
  }else{
    cases=JSON.parse(await readFile(resolve('eval/plan-cases.json'),'utf8'))
  }
  const report=evaluatePlanCases(cases)
  for(const row of report.rows)if(!row.pass)console.error('FAIL',row.name,JSON.stringify({missing:row.missing,unexpected:row.unexpected}))
  console.log(JSON.stringify({total:report.total,passed:report.passed,passRate:report.total?report.passed/report.total:1}))
  if(report.passed!==report.total)process.exitCode=1
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(error=>{console.error(error.message);process.exitCode=1})
