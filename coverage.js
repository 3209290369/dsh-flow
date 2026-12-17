const normalized = value => String(value).replaceAll('\\','/').replace(/^\.\//,'').replace(/\/+/g,'/')
const ansi = value => String(value).replace(/\x1b\[[\d;]*m/g,'')
const targetsFor = (reported,targets) => {
  const path=normalized(reported).toLowerCase()
  const candidates=targets.filter(target=>{
    const wanted=normalized(target).toLowerCase()
    return path===wanted||path.endsWith('/'+wanted)
  })
  return candidates.length===1?candidates[0]:undefined
}
const percent = (hit,total) => total>0?Math.round(hit/total*10000)/100:null
const percentRate = value => {
  const n=Number(value)
  return Number.isFinite(n)&&n>=0&&n<=1?Math.round(n*10000)/100:null
}
const number = value => {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null
}
const unescapeXml = value => String(value)
  .replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>')
  .replace(/&#x([0-9a-f]+);/gi,(_,hex)=>String.fromCodePoint(parseInt(hex,16)))
  .replace(/&#(\d+);/g,(_,dec)=>String.fromCodePoint(Number(dec)))
  .replace(/&amp;/g,'&')

export function parseCoverage(text,targets=[]) {
  if(typeof text!=='string'||!Array.isArray(targets)||targets.length===0)return []
  const source=ansi(text)
  const rows=[]
  if(source.trim().startsWith('{')){
    try{
      const report=JSON.parse(source)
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
  const records=source.split(/end_of_record/i)
  for(const record of records){
    const file=/^SF:(.+)$/m.exec(record)?.[1]?.trim()
    const target=file&&targetsFor(file,targets)
    const lines=/^LF:(\d+)$/m.exec(record),lineHits=/^LH:(\d+)$/m.exec(record)
    const branches=/^BRF:(\d+)$/m.exec(record),branchHits=/^BRH:(\d+)$/m.exec(record)
    const functions=/^FNF:(\d+)$/m.exec(record),functionHits=/^FNH:(\d+)$/m.exec(record)
    const branch=(branches&&branchHits)?[Number(branches[1]),Number(branchHits[1])]:null
    const fn=(functions&&functionHits)?[Number(functions[1]),Number(functionHits[1])]:null
    const validRatio=ratio=>ratio&&Number.isFinite(ratio[0])&&ratio[0]>0&&Number.isFinite(ratio[1])&&ratio[1]>=0&&ratio[1]<=ratio[0]
    const total=Number(lines?.[1]),hit=Number(lineHits?.[1])
    if(target&&lines&&lineHits&&Number.isFinite(total)&&total>0&&Number.isFinite(hit)&&hit>=0&&hit<=total)rows.push({
      file:target,linePercent:percent(hit,total),
      branchPercent:validRatio(branch)?percent(branch[1],branch[0]):null,
      functionPercent:validRatio(fn)?percent(fn[1],fn[0]):null,
      format:'lcov'
    })
  }
  if(rows.length)return unique(rows)

  // Go coverprofile: mode: set|count|atomic, then file.go:startLine.startCol,endLine.endCol numStmt count
  const goLines=source.split(/\r?\n/)
  if(/^\s*mode:\s*(?:set|count|atomic)\b/.test(goLines[0]??'')){
    const stats=new Map()
    for(const line of goLines.slice(1)){
      const m=/^(.+):(\d+)\.\d+,(\d+)\.\d+\s+(\d+)\s+(\d+)\s*$/.exec(line.trim())
      if(!m)continue
      const file=targetsFor(m[1],targets)
      if(!file)continue
      const total=Number(m[4]),hit=Number(m[5])
      if(!Number.isFinite(total)||total<=0)continue
      const row=stats.get(file)??{total:0,covered:0}
      row.total+=total
      if(Number.isFinite(hit)&&hit>0)row.covered+=total
      stats.set(file,row)
    }
    for(const [file,row] of stats)if(row.total>0)rows.push({file,linePercent:percent(row.covered,row.total),branchPercent:null,functionPercent:null,format:'go-cover'})
    if(rows.length)return unique(rows)
  }

  // Only parse rows after an Istanbul text-table header; arbitrary Markdown or
  // log lines with pipe-separated numbers must not become coverage evidence.
  let istanbulHeader=false
  for(const line of source.split(/\r?\n/)){
    if(/^\s*File\s*\|\s*% Stmts\s*\|\s*% Branch\s*\|\s*% Funcs\s*\|\s*% Lines\s*\|/i.test(line)||/^\s*-{3,}\s*\|/.test(line)){istanbulHeader=true;continue}
    if(!istanbulHeader)continue
    const match=/^\s*(.+?)\s*\|\s*(-|\d+(?:\.\d+)?)\s*\|\s*(-|\d+(?:\.\d+)?)\s*\|\s*(-|\d+(?:\.\d+)?)\s*\|\s*(-|\d+(?:\.\d+)?)\s*\|/.exec(line)
    if(!match||/^all files$/i.test(match[1].trim()))continue
    const file=targetsFor(match[1].trim(),targets),linePercent=number(match[5])
    if(file&&linePercent!==null)rows.push({file,linePercent,branchPercent:number(match[3]),functionPercent:number(match[4]),format:'istanbul-text'})
  }
  if(rows.length)return unique(rows)

  const classPattern=/<class\b[^>]*\bfilename=["']([^"']+)["'][^>]*>/gi
  for(const match of source.matchAll(classPattern)){
    const file=targetsFor(unescapeXml(match[1]),targets)
    if(!file)continue
    const tag=match[0]
    const lineRate=/\bline-rate=["']([\d.]+)["']/.exec(tag)?.[1]
    const branchRate=/\bbranch-rate=["']([\d.]+)["']/.exec(tag)?.[1]
    const linePct=lineRate===undefined?null:percentRate(lineRate)
    if(linePct===null)continue
    // Cobertura stores function coverage on nested <method line-rate="..."> elements.
    const tail=source.slice((match.index??0)+match[0].length)
    const nextClass=tail.search(/<class\b/i)
    const body=nextClass<0?tail:tail.slice(0,nextClass)
    const methodRates=[...body.matchAll(/<method\b[^>]*\bline-rate=["']([\d.]+)["']/gi)].map(x=>percentRate(x[1])).filter(x=>x!==null)
    const functionPercent=methodRates.length?percent(methodRates.filter(rate=>rate>0).length,methodRates.length):null
    rows.push({file,linePercent:linePct,
      branchPercent:branchRate===undefined?null:percentRate(branchRate),
      functionPercent,format:'cobertura'})
  }
  return unique(rows)
}

function unique(rows) {
  return [...new Map(rows.map(row=>[row.file,row])).values()]
}