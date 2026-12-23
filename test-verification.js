import { testCommandPattern, validTestCommand } from './commands.js'
import { parseTestEvidence } from './evidence.js'
import { asArray } from './guards.js'

export const failedResult = r => !!(r && (r.isError || r.value?.success===false || r.value?.timedOut || r.value?.aborted || r.value?.signal || (typeof r.value?.exitCode==='number' && r.value.exitCode!==0)))

export function checkText(result) {
  return asArray(result?.content).map(x=>x?.text||'').join('\n').replace(/\x1b\[[\d;]*m/g,'')
}

const incomplete=/\b(?:[1-9]\d* (?:skipped|ignored|todo|cancelled|canceled|deselected|filtered out|pending|xfailed)|(?:skipped|ignored|todo|cancelled|canceled|deselected|pending)[:= ]+[1-9]\d*|no tests? to run)\b/i

function positiveLine(line) {
  const raw=line.trim()
  if (/^tests run:\s*[1-9]\d*,\s*failures:\s*0,\s*errors:\s*0(?:,|$)/i.test(raw)) return true
  // Strip each known prefix once so long separator lines take linear time.
  const body=line.replace(/^=+\s*/,'').replace(/^[ℹ#]\s*/,'').replace(/^tests?(?:\s*:)?\s+/i,'').replace(/^test result: ok\.\s*/i,'')
  if (/^ok\s+\S+\s+(?:[\d.]+s|\(cached\))$/i.test(body)) return true
  if (/^(?:failed:\s*0,\s*)?pass(?:ed)?[: ]+[1-9]\d*(?=$|[,; (]\s*(?:$|\d|skipped|failed|total|duration))/i.test(body)) return true
  if (/^pass(?:ed)?!\s*-\s*failed:\s*0,\s*passed:\s*[1-9]\d*(?=,|$)/i.test(body)) return true
  if (/^[1-9]\d* (?:examples?|specs?),\s*0 failures?(?=$|,)/i.test(body)) return true
  if (/^[1-9]\d* passing(?=$|[\s,(])/i.test(body)) return true
  if (/^ok\s*\(\s*[1-9]\d* tests?(?:,|\))/i.test(body)) return true
  return /^(?:\d+ (?:skipped|ignored|deselected),\s*)*[1-9]\d* passed(?:$|[,;]|\s+(?:in\s+\d|\(\d|=|\|\s*\d))/i.test(body)
}

const failureLine=/^(?:[✖×]\s*)?(?:FAIL(?:ED)?\b(?![:= ]+0\b)|FAILURES!|not ok\b)|^(?:Tests?|Test Suites?|Test Files?)\s*:.*\b[1-9]\d*\s+(?:failed|failing|errors?|failures?)\b|(?:^|[,;]\s*)[1-9]\d*\s+(?:failed|failing|errors?|failures?|cancelled|canceled)\b|(?:^|[,;]\s*)(?:fail(?:ed|ures?|ing)?|errors?|exit code|cancelled|canceled)\s*[:=]\s*[1-9]\d*\b|\b(?:Failures|Errors):\s*[1-9]\d*\b|\[(?:timed out|killed by signal)/i

export function verification(exec,result) {
  const cmd=exec.arguments?.command?.trim?.() ?? ''
  const explicit=exec.name==='work_verify'
  if (!explicit && (!['pwsh','bash'].includes(exec.name) || !validTestCommand(cmd))) return ''
  const text=checkText(result)
  if (result?.value?.kind==='background' || result?.value?.exitCode===null) return 'unknown'
  if (failedResult(result)) return 'failed'
  const structured=parseTestEvidence(text)
  if (structured) {
    if (structured.status==='failed') return 'failed'
    if (structured.status==='passed') return 'passed'
    return 'unknown'
  }
  if (text.split(/\r?\n/).some(line=>failureLine.test(line.trim()))) return 'failed'
  const lines=text.split(/\r?\n/).map(line=>line.trim()).filter(line=>!/^test (?:suites?|files?):?/i.test(line))
  const totals=lines.filter(x=>/^tests?\s*:/i.test(x))
  const reports=totals.length ? totals : lines
  if (reports.some(x=>/^(?:[ℹ#]\s*)?pass[: ]+0\b/i.test(x)) && !reports.some(x=>/^(?:[ℹ#]\s*)?pass[: ]+[1-9]\d*\b/i.test(x))) return 'unknown'
  if (reports.some(positiveLine)) return 'passed'
  if (explicit && result?.value?.success===true && !/\b(?:no tests?|0 tests?|0 passed|tests?[: ]+0|skipped|ignored|pass[: ]+0)\b/i.test(text)) return 'passed'
  return 'unknown'
}

// A human-readable module match is a coverage hint, not proof of line coverage.
export function markChecked(t,m,exec,result) {
  if (incomplete.test(checkText(result))) { t.scope='partial'; return }
  const cmd=String(exec?.arguments?.command??'').trim()
  const args=cmd.replace(testCommandPattern,'').trim().replace(/^--test-isolation=none\s+/,'')
  const full=exec.name==='work_verify' && exec.arguments?.scope==='full'
  if (full) {
    t.checked=[...new Set([...(t.checked??[]),...t.outstanding])].slice(-128)
    m.pending=0
    t.outstanding=[]
    t.scope='suite'
  } else {
    t.scope=args?'partial':'unknown'
    if (args && !/(?:^|\s)-|::|[\x22'*?]/.test(args)) {
      const stem=x=>x.replaceAll('\\','/').split('/').at(-1).toLowerCase().replace(/\.[a-z0-9]+$/,'').replace(/^test[_-]/,'').replace(/[._-](?:test|spec)$/,'')
      const folder=x=>x.replaceAll('\\','/').toLowerCase().split('/').slice(0,-1)
        .filter(part=>!['.','src','test','tests','__tests__','spec','specs'].includes(part)).join('/')
      const targets=args.split(/\s+/).filter(x=>/\.[a-z0-9]+$/i.test(x))
      if(targets.length!==1 || !/(?:^|[/\\])test[_-]|[._-](?:test|spec)\.|_test\./i.test(targets[0]))return
      for (const target of targets) {
        const matches=[...new Set(t.outstanding.filter(path=>stem(path)===stem(target)))]
        if (matches.length!==1 || folder(matches[0])!==folder(target)) continue
        if(matches[0].split('.').at(-1)!==target.split('.').at(-1))continue
        // Configured coverage checks must wait for their per-file report.
        if(t.plan?.some(item=>item.command===cmd&&item.coverageRequired&&item.files.includes(matches[0])))continue
        t.evidence=[...(t.evidence??[]).filter(e=>e.file!==matches[0]),{file:matches[0],test:target,edit:m.edits}].slice(-64)
        if(!t.checked)t.checked=[]
        t.checked=[...new Set([...t.checked,matches[0]])].slice(-128)
        const before=t.outstanding.length
        t.outstanding=t.outstanding.filter(path=>path!==matches[0])
        m.pending=Math.max(0,m.pending-before+t.outstanding.length)
      }
    }
  }
  if (!m.pending) t.reminded=false
}

export function markConfiguredCheck(t,m,exec,result,coverageFiles=[]) {
  if(incomplete.test(checkText(result)))return
  const command=String(exec?.arguments?.command??'').trim()
  const planned=(t.plan??[]).filter(item=>item.test&&item.command===command&&item.files.length)
  if(!planned.length)return
  const verifiedFiles=new Set()
  for(const item of planned){
   const covered=item.files.every(file=>coverageFiles.includes(file))
   const coverageMet=!item.coverageRequired||item.files.every(file=>{
     if(!coverageFiles.includes(file))return false
     if(item.minimumCoverage===undefined)return true
     const row=(t.coverage??[]).find(entry=>entry.file===file)
     return Number.isFinite(row?.linePercent)&&row.linePercent>=item.minimumCoverage
   })
   const files=item.coverageRequired?(coverageMet?item.files:[]):(item.files.length===1||covered?item.files:[])
   for(const file of files)verifiedFiles.add(file)
   for(const file of files){
    t.evidence=[...(t.evidence??[]).filter(e=>e.file!==file),{file,test:`plan:${item.key.slice(0,12)}`,edit:m.edits}].slice(-64)
    t.checked=[...new Set([...(t.checked??[]),file])].slice(-128)
   }
  }
  const before=t.outstanding.length
  t.outstanding=t.outstanding.filter(path=>!verifiedFiles.has(path))
  m.pending=Math.max(0,m.pending-before+t.outstanding.length)
  if(t.scope==='unknown')t.scope='configured'
  if(!m.pending)t.reminded=false
}
