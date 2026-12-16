const normalized = value => String(value).replaceAll('\\','/').replace(/^\.\//,'').replace(/\/+/g,'/')
const targetsFor = (reported,targets) => {
  const path=normalized(reported).toLowerCase()
  const candidates=targets.filter(target=>{
    const wanted=normalized(target).toLowerCase()
    return path===wanted||path.endsWith('/'+wanted)
  })
  return candidates.length===1?candidates[0]:undefined
}
const percent = (hit,total) => total>0?Math.round(hit/total*10000)/100:null
const number = value => Number.isFinite(Number(value))?Number(value):null

export function parseCoverage(text,targets=[]) {
  if(typeof text!=='string'||!Array.isArray(targets)||targets.length===0)return []
  const rows=[]
  if(text.trim().startsWith('{')){
    try{
      const report=JSON.parse(text)
      for(const [reported,data] of Object.entries(report)){
        const file=targetsFor(reported,targets)
        if(!file||!data||typeof data!=='object')continue
        let linePercent=null,branchPercent=null,functionPercent=null
        if(data.statementMap&&data.s){
          const coverage=new Map()
          for(const [id,location] of Object.entries(data.statementMap)){
            const line=location?.start?.line
            if(!Number.isSafeInteger(line))continue
            coverage.set(line,(coverage.get(line)??false)||Number(data.s[id]??0)>0)
          }
          if(coverage.size)linePercent=percent([...coverage.values()].filter(Boolean).length,coverage.size)
        }
        if(data.lines&&Number.isFinite(Number(data.lines.total))){
          linePercent=linePercent??percent(Number(data.lines.covered??0),Number(data.lines.total))
        }
        if(data.f&&typeof data.f==='object'){
          const counts=Object.values(data.f).filter(Number.isFinite)
          if(counts.length)functionPercent=percent(counts.filter(n=>n>0).length,counts.length)
        }
        if(data.functions&&Number.isFinite(Number(data.functions.total))){
          functionPercent=functionPercent??percent(Number(data.functions.covered??0),Number(data.functions.total))
        }
        if(data.b&&typeof data.b==='object'){
          const counts=Object.values(data.b).flat().filter(Number.isFinite)
          if(counts.length)branchPercent=percent(counts.filter(n=>n>0).length,counts.length)
        }
        if(data.branches&&Number.isFinite(Number(data.branches.total))){
          branchPercent=branchPercent??percent(Number(data.branches.covered??0),Number(data.branches.total))
        }
        if(linePercent!==null)rows.push({file,linePercent,branchPercent,functionPercent,format:'istanbul-json'})
      }
      if(rows.length)return unique(rows)
    }catch{}
  }
  const records=text.split(/end_of_record/i)
  for(const record of records){
    const file=/^SF:(.+)$/m.exec(record)?.[1]?.trim()
    const target=file&&targetsFor(file,targets)
    const lines=/^LF:(\d+)$/m.exec(record),lineHits=/^LH:(\d+)$/m.exec(record)
    const branches=/^BRF:(\d+)$/m.exec(record),branchHits=/^BRH:(\d+)$/m.exec(record)
    const functions=/^FNF:(\d+)$/m.exec(record),functionHits=/^FNH:(\d+)$/m.exec(record)
    if(target&&lines&&lineHits)rows.push({
      file:target,linePercent:percent(Number(lineHits[1]),Number(lines[1])),
      branchPercent:branches&&branchHits?percent(Number(branchHits[1]),Number(branches[1])):null,
      functionPercent:functions&&functionHits?percent(Number(functionHits[1]),Number(functions[1])):null,
      format:'lcov'
    })
  }
  if(rows.length)return unique(rows)

  for(const line of text.split(/\r?\n/)){
    const match=/^\s*(.+?)\s*\|\s*(-|\d+(?:\.\d+)?)\s*\|\s*(-|\d+(?:\.\d+)?)\s*\|\s*(-|\d+(?:\.\d+)?)\s*\|\s*(-|\d+(?:\.\d+)?)\s*\|/.exec(line)
    if(!match||/^all files$/i.test(match[1].trim()))continue
    const file=targetsFor(match[1].trim(),targets)
    if(file)rows.push({file,linePercent:number(match[5]),branchPercent:number(match[3]),functionPercent:number(match[4]),format:'istanbul-text'})
  }
  if(rows.length)return unique(rows)

  const classPattern=/<class\b[^>]*\bfilename=["']([^"']+)["'][^>]*>/gi
  for(const match of text.matchAll(classPattern)){
    const file=targetsFor(match[1],targets)
    if(!file)continue
    const tag=match[0]
    const lineRate=/\bline-rate=["']([\d.]+)["']/.exec(tag)?.[1]
    const branchRate=/\bbranch-rate=["']([\d.]+)["']/.exec(tag)?.[1]
    if(lineRate===undefined)continue
    rows.push({file,linePercent:Math.round(Number(lineRate)*10000)/100,
      branchPercent:branchRate===undefined?null:Math.round(Number(branchRate)*10000)/100,
      functionPercent:null,format:'cobertura'})
  }
  return unique(rows)
}

function unique(rows) {
  return [...new Map(rows.map(row=>[row.file,row])).values()]
}
