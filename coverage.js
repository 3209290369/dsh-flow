const normalized = value => String(value).replaceAll('\\','/').replace(/\/+/g,'/')
  .replace(/^(?:\.\/)+/,'').replace(/\/(?:\.\/)+/g,'/')
const ansi = value => String(value).replace(/\x1b\[[\d;]*m/g,'')
const absolutePath = /^(?:[a-z]:)?\//i
function coverageMatcher(targets,cwd) {
  const root=typeof cwd==='string' && absolutePath.test(normalized(cwd)) ? normalized(cwd).replace(/\/?$/, '/') : ''
  const paths=new Map()
  for(const target of new Set(targets)){
    if(typeof target!=='string'||!target)continue
    const key=normalized(target)
    paths.set(key,paths.has(key)?undefined:target)
  }
  return (reported,allowModuleSuffix=false)=>{
    const path=normalized(reported)
    if(path.split('/').includes('..'))return
    if(paths.has(path))return paths.get(path)
    const absolute=absolutePath.test(path)
    // A known workspace gives an unambiguous relative path, even for a
    // root-level file in a deeply nested project. Never guess another root.
    if(absolute&&root)return path.startsWith(root)?paths.get(path.slice(root.length)):undefined
    if(!absolute&&!allowModuleSuffix)return
    let matched
    for(const [wanted,target] of paths){
      if(!wanted||!path.endsWith('/'+wanted))continue
      if(absolute&&!wanted.includes('/')&&path.replace(/^[a-z]:/i,'').split('/').filter(Boolean).length>2)continue
      if(matched||!target)return
      matched=target
    }
    return matched
  }
}
const percent = (hit,total) => Number.isSafeInteger(total)&&total>0&&Number.isSafeInteger(hit)&&hit>=0&&hit<=total
  ? Math.round(hit/total*10000)/100 : null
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
  .replace(/&#x([0-9a-f]+);/gi,(whole,hex)=>{const code=parseInt(hex,16);return code>=0&&code<=0x10ffff?String.fromCodePoint(code):whole})
  .replace(/&#(\d+);/g,(whole,dec)=>{const code=Number(dec);return code>=0&&code<=0x10ffff?String.fromCodePoint(code):whole})
  .replace(/&amp;/g,'&')

export function parseCoverage(text,targets=[],{cwd}={}) {
  if(typeof text!=='string'||!Array.isArray(targets)||targets.length===0)return []
  const targetsFor=coverageMatcher(targets,cwd)
  const source=ansi(text)
  const rows=[]
  if(source.trim().startsWith('{')){
    try{
      const report=JSON.parse(source)
      for(const [reported,data] of Object.entries(report)){
        const file=targetsFor(reported)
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
        if(data.lines)linePercent??=percent(data.lines.covered,data.lines.total)
        if(data.f&&typeof data.f==='object'){
          const counts=Object.values(data.f).filter(Number.isFinite)
          if(counts.length)functionPercent=percent(counts.filter(n=>n>0).length,counts.length)
        }
        if(data.functions)functionPercent??=percent(data.functions.covered,data.functions.total)
        if(data.b&&typeof data.b==='object'){
          const counts=Object.values(data.b).flat().filter(Number.isFinite)
          if(counts.length)branchPercent=percent(counts.filter(n=>n>0).length,counts.length)
        }
        if(data.branches)branchPercent??=percent(data.branches.covered,data.branches.total)
        if(linePercent!==null)rows.push({file,linePercent,branchPercent,functionPercent,format:'istanbul-json'})
      }
      if(rows.length)return unique(rows)
    }catch{}
  }
  const records=source.split(/end_of_record/i)
  for(const record of records){
    const file=/^SF:(.+)$/m.exec(record)?.[1]?.trim()
    const target=file&&targetsFor(file)
    const lines=/^LF:(\d+)$/m.exec(record),lineHits=/^LH:(\d+)$/m.exec(record)
    const branches=/^BRF:(\d+)$/m.exec(record),branchHits=/^BRH:(\d+)$/m.exec(record)
    const functions=/^FNF:(\d+)$/m.exec(record),functionHits=/^FNH:(\d+)$/m.exec(record)
    const linePercent=percent(Number(lineHits?.[1]),Number(lines?.[1]))
    if(target&&linePercent!==null)rows.push({
      file:target,linePercent,
      branchPercent:percent(Number(branchHits?.[1]),Number(branches?.[1])),
      functionPercent:percent(Number(functionHits?.[1]),Number(functions?.[1])),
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
      const file=targetsFor(m[1],true)
      if(!file)continue
      const total=Number(m[4]),hit=Number(m[5])
      if(!Number.isFinite(total)||total<=0)continue
      const row=stats.get(file)??{total:0,covered:0}
      row.total+=total
      if(Number.isFinite(hit)&&hit>0)row.covered+=total
      stats.set(file,row)
    }
    for(const [file,row] of stats){
      const linePercent=percent(row.covered,row.total)
      if(linePercent!==null)rows.push({file,linePercent,branchPercent:null,functionPercent:null,format:'go-cover'})
    }
    if(rows.length)return unique(rows)
  }

  // Only parse rows after an Istanbul text-table header; arbitrary Markdown or
  // log lines with pipe-separated numbers must not become coverage evidence.
  let istanbulHeader=false
  for(const line of source.split(/\r?\n/)){
    if(/^\s*File\s*\|\s*% Stmts\s*\|\s*% Branch\s*\|\s*% Funcs\s*\|\s*% Lines\s*\|/i.test(line)){istanbulHeader=true;continue}
    if(!istanbulHeader)continue
    if(/^\s*\|?\s*:?-{3,}:?(?:\s*\|\s*:?-{3,}:?)+\s*\|?\s*$/.test(line))continue
    const match=/^\s*(.+?)\s*\|\s*(-|\d+(?:\.\d+)?)\s*\|\s*(-|\d+(?:\.\d+)?)\s*\|\s*(-|\d+(?:\.\d+)?)\s*\|\s*(-|\d+(?:\.\d+)?)\s*\|/.exec(line)
    if(!match||/^all files$/i.test(match[1].trim()))continue
    const file=targetsFor(match[1].trim()),linePercent=number(match[5])
    if(file&&linePercent!==null)rows.push({file,linePercent,branchPercent:number(match[3]),functionPercent:number(match[4]),format:'istanbul-text'})
  }
  if(rows.length)return unique(rows)

  const classPattern=/<class\b[^>]*\bfilename=["']([^"']+)["'][^>]*>/gi
  for(const match of source.matchAll(classPattern)){
    const file=targetsFor(unescapeXml(match[1]))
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
