import { posix } from 'node:path'

const sourceExtensions = /\.(?:[cm]?[jt]sx?|vue|py|go|rs|rb|php)$/i
const maxScanChars=Math.max(16000,Math.min(10000000,Number(process.env.DSH_FLOW_MAX_SCAN_CHARS)||2000000))
const maxDependencies=Math.max(24,Math.min(512,Number(process.env.DSH_FLOW_MAX_DEPENDENCIES)||128))

function cleanJavaScript(code) {
  return code.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\*[\s\S]*?\*\/|\/\/[^\r\n]*)/g,
    (all, string, comment) => string ? (string.startsWith('`') ? string.replace(/[^\r\n]/g, ' ') : string)
      : comment.replace(/[^\r\n]/g, ' ')
  )
}

function cleanHashComment(code) {
  return code.replace(
    /(["'`])(?:\\.|(?!\1)[^\\])*\1|#[^\r\n]*/g,
    (all, quote) => quote ? all : ''
  )
}

function cleanSlashComment(code) {
  return code.replace(
    /([`"'])(?:\\.|(?!\1)[\s\S])*\1|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    (all, quote) => quote ? all : all.replace(/[^\r\n]/g, ' ')
  )
}

function relativeCandidate(base, specifier) {
  if(typeof specifier!=='string'||!specifier)return
  const candidate=posix.normalize(posix.join(base,specifier))
  if(candidate&&candidate!=='.'&&candidate!=='..'&&!candidate.startsWith('../')&&!candidate.startsWith('/')&&!/^[a-z]:/i.test(candidate))return candidate
}

export function scanDependencies(path,text){
  const p=path.replaceAll('\\','/')
  const code=String(text??'').slice(0,maxScanChars).replace(/^\d+: /gm,'')
  const deps=new Set()
  const add=value=>{if(value&&deps.size<maxDependencies)deps.add(value)}
  const base=posix.dirname(p)

  if(/\.(?:[cm]?[jt]sx?|vue)$/i.test(p)){
    const clean=cleanJavaScript(code)
    for(const m of clean.matchAll(/^[ \t]*(?:import|export)\b[\s\S]{0,500}?\bfrom\s*['"]([^'"]+)['"]|^[ \t]*import\s*['"]([^'"]+)['"]|(?:\brequire|\bimport)\s*\(\s*['"]([^'"]+)['"]/gm)){
      const specifier=m[1]??m[2]??m[3]
      if(/^\.{1,2}\//.test(specifier))add(relativeCandidate(base,specifier))
      else if(/^(?:@|~\/|src\/)/.test(specifier))add(specifier)
    }
  }

  if(/\.py$/i.test(p)){
    const clean=cleanHashComment(code)
    for(const m of clean.matchAll(/^\s*from\s+(\.*)([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)?\s+import\s+([\s\S]*?)(?=\n\s*(?:from|import)\s|\n\s*\n|$)/gm)){
      const dots=m[1].length,module=(m[2]??'').replaceAll('.','/')
      const root=dots?posix.normalize(posix.join(base,...Array(Math.max(0,dots-1)).fill('..'))):base
      if(module)add(relativeCandidate(root,`${module}.py`))
      else for(const name of m[3].matchAll(/\b([a-zA-Z_]\w*)\b/g))add(relativeCandidate(root,`${name[1]}.py`))
    }
    for(const m of clean.matchAll(/^\s*import\s+([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)(?=\s|,|$)/gm)){
      add(relativeCandidate(base,`${m[1].replaceAll('.','/')}.py`))
    }
  }

  if(/\.go$/i.test(p)){
    const clean=cleanSlashComment(code)
    for(const m of clean.matchAll(/^\s*import\s+(?:[\w.]+\s+)?["`]([^"`]+)["`]/gm)){
      if(m[1].startsWith('.'))add(relativeCandidate(base,m[1]))
      else if(m[1].includes('/'))add(m[1])
    }
    for(const block of clean.matchAll(/^\s*import\s*\(([\s\S]*?)\)/gm)){
      for(const m of block[1].matchAll(/["`]([^"`]+)["`]/g)){
        if(m[1].startsWith('.'))add(relativeCandidate(base,m[1]))
        else if(m[1].includes('/'))add(m[1])
      }
    }
  }

  if(/\.rs$/i.test(p)){
    const clean=cleanSlashComment(code)
    const marker=/(?:^|\/)(?:src|tests)\//.exec(p)
    const root=marker?p.slice(0,marker.index+marker[0].length-1).replace(/\/tests$/,'/src'):base
    for(const m of clean.matchAll(/^\s*mod\s+([a-zA-Z_]\w*)\s*;/gm)){
      add(relativeCandidate(base,m[1]));add(relativeCandidate(base,`${m[1]}/mod`))
    }
    for(const m of clean.matchAll(/^\s*(?:pub\s+)?use\s+(crate|self|super)::([a-zA-Z_]\w*(?:::[a-zA-Z_]\w*)*)/gm)){
      const parts=m[2].split('::')
      if(parts.length>1&&/^[A-Z]/.test(parts.at(-1)))parts.pop()
      const prefix=m[1]==='crate'?root:m[1]==='self'?base:posix.dirname(base)
      add(relativeCandidate(prefix,parts.join('/')))
    }
  }

  if(/\.rb$/i.test(p)){
    const clean=cleanHashComment(code)
    for(const m of clean.matchAll(/\brequire_relative\s*\(?\s*['"]([^'"]+)['"]/g))add(relativeCandidate(base,`${m[1]}.rb`))
  }

  if(/\.php$/i.test(p)){
    const clean=cleanSlashComment(cleanHashComment(code))
    for(const m of clean.matchAll(/\b(?:require|include)(?:_once)?\s*\(?\s*__DIR__\s*\.\s*['"]([^'"]+)['"]/gi))add(relativeCandidate(base,m[1]))
    for(const m of clean.matchAll(/\b(?:require|include)(?:_once)?\s*\(?\s*['"]([^'"]+)['"]/gi)){
      if(!m[1].startsWith('/')&&!m[1].startsWith('.'))add(relativeCandidate(base,m[1]))
      else if(m[1].startsWith('.'))add(relativeCandidate(base,m[1]))
    }
  }

  return [...deps]
}

export function isSupportedSource(path){
  return sourceExtensions.test(path)
}
