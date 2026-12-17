import { posix } from 'node:path'

const sourceExtensions = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|mdx|py|pyi|go|rs|rb|php|java|kt|kts|scala|cs|swift|dart|c|h|cc|cpp|cxx|hpp|hh|lua|ex|exs|erl|hs|clj|sh|bash|sql|proto|graphql|gql)$/i
const maxScanChars=Math.max(16000,Math.min(10000000,Number(process.env.DSH_FLOW_MAX_SCAN_CHARS)||2000000))
const maxDependencies=Math.max(24,Math.min(512,Number(process.env.DSH_FLOW_MAX_DEPENDENCIES)||128))

function cleanJavaScript(code) {
  return code.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\*[\s\S]*?\*\/|\/\/[^\r\n]*)/g,
    (all, string, comment) => string ? (string.startsWith('`') ? string.replace(/[^\r\n]/g, ' ') : string)
      : comment.replace(/[^\r\n]/g, ' ')
  )
}

// Remove comments while keeping strings/templates, used only for static template-literal
// dynamic imports such as import(`./lazy.js`) / require(`./req.js`).
function stripJsComments(code) {
  return code.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\*[\s\S]*?\*\/|\/\/[^\r\n]*)/g,
    (all, string, comment) => string ?? comment.replace(/[^\r\n]/g, ' ')
  )
}

// Python strings (including triple-quoted docstrings) and comments are blanked out.
// Newlines are preserved so line-based scanning still sees statement boundaries.
function cleanPython(code) {
  return code.replace(
    /("""|''')[\s\S]*?\1|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|#[^\r\n]*/g,
    all => all.replace(/[^\r\n]/g, ' ')
  )
}

function cleanSlashComment(code) {
  return code.replace(
    /([`"'])(?:\\.|(?!\1)[\s\S])*\1|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    (all, quote) => quote ? all : all.replace(/[^\r\n]/g, ' ')
  )
}

function cleanHashComment(code) {
  return code.replace(
    /(["'`])(?:\\.|(?!\1)[^\\])*\1|#[^\r\n]*/g,
    (all, quote) => quote ? all : ''
  )
}

function relativeCandidate(base, specifier) {
  if(typeof specifier!=='string'||!specifier)return
  const normalized=specifier.replaceAll('\\','/')
  const candidate=posix.normalize(posix.join(base,normalized))
  if(candidate&&candidate!=='.'&&candidate!=='..'&&!candidate.startsWith('../')&&!candidate.startsWith('/')&&!/^[a-z]:/i.test(candidate))return candidate
}

function globCandidate(base, specifier) {
  if(typeof specifier!=='string'||!specifier)return
  const normalized=specifier.replaceAll('\\','/')
  const candidate=posix.normalize(posix.join(base,normalized))
  if(candidate&&candidate!=='.'&&candidate!=='..'&&!candidate.startsWith('../')&&!/^[a-z]:/i.test(candidate))return candidate
}

function dynamicJsSpecifier(base,spec,add){
  if(!spec)return
  if(/^\.{1,2}\//.test(spec)){
    if(/[*?[\]{}]/.test(spec))add(globCandidate(base,spec))
    else add(relativeCandidate(base,spec))
  }else if(/^(?:@|~\/|src\/)/.test(spec))add(spec)
}

const dynamicGlobExtensions='{js,jsx,ts,tsx,mjs,cjs,vue,svelte,astro,mdx,py,pyi,go,rs,rb,php,java,kt,kts,scala,cs,swift,dart,c,h,cc,cpp,cxx,hpp,hh,lua,ex,exs,sh,bash}'
const dynamicHintDirs={
  page:['pages','page'],route:['routes','route','router'],router:['routes','router'],
  view:['views','view'],component:['components','component'],module:['modules','module'],
  locale:['locales','locale','i18n','lang','languages'],lang:['locales','locale','lang','languages'],i18n:['locales','i18n'],
  layout:['layouts','layout'],template:['templates','template'],theme:['themes','theme'],
  plugin:['plugins','plugin'],worker:['workers','worker'],store:['stores','store'],
  reducer:['reducers','reducer'],slice:['slices','slice'],service:['services','service'],
  screen:['screens','screen'],dialog:['dialogs','dialog','modals'],api:['api','apis'],
  handler:['handlers','handler'],middleware:['middlewares','middleware'],
}

function stringIndexChecker(code){
  const spans=[]
  for(const m of code.matchAll(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g))spans.push([m.index,m.index+m[0].length])
  return index=>spans.some(([start,end])=>index>start&&index<end)
}

function collectStringBindings(code,inString){
  const bindings=new Map()
  for(const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\r\n]+)/g)){
    if(inString(m.index))continue
    const value=m[2].trim()
    if(!value||value.length>400)continue
    bindings.set(m[1],value)
  }
  return bindings
}

function resolveDynamicPart(part,bindings,depth,seen){
  const text=part.trim().replace(/^\((.*)\)$/s,'$1').trim()
  if(!text)return null
  const literal=/^(['"`])([^'"`$]+)\1$/.exec(text)
  if(literal)return literal[2]
  if(/^[A-Za-z_$][\w$]*$/.test(text)&&bindings.has(text)){
    if(seen.has(text)||depth>6)return null
    const next=new Set(seen);next.add(text)
    return resolveDynamicExpression(bindings.get(text),bindings,depth+1,next)
  }
  if(/^(['"`])([^'"`]*\$[^'"`]*)\1$/.test(text))return null
  return null
}

function resolveDynamicExpression(expr,bindings,depth=0,seen=new Set()){
  const text=String(expr??'').trim()
  if(!text||depth>6)return null
  const parts=text.split(/\s*\+\s*/)
  let out=''
  let partial=false
  for(const part of parts){
    const value=resolveDynamicPart(part,bindings,depth,seen)
    if(value===null){
      partial=true
      break
    }
    if(value.endsWith('*')){
      out+=value.slice(0,-1)
      return out?`${out}*`:null
    }
    out+=value
  }
  if(!out)return null
  return partial?`${out}*`:out
}

function dynamicHints(expr){
  const words=String(expr??'').replace(/([a-z0-9])([A-Z])/g,'$1_$2').split(/[^A-Za-z0-9]+/).map(w=>w.toLowerCase()).filter(Boolean)
  const dirs=[]
  for(const word of words){
    const singular=word.endsWith('s')?word.slice(0,-1):word
    for(const dir of dynamicHintDirs[word]??dynamicHintDirs[singular]??[]){
      if(!dirs.includes(dir))dirs.push(dir)
    }
  }
  return dirs
}

function addDynamicFallbackCandidates(base,expr,bindings,moduleLiterals,add){
  const resolved=resolveDynamicExpression(expr,bindings)
  if(resolved){
    dynamicJsSpecifier(base,resolved,add)
    return
  }
  for(const literal of moduleLiterals)dynamicJsSpecifier(base,literal.endsWith('/')?`${literal}*`:literal,add)
  const dirs=dynamicHints(expr)
  for(const dir of dirs){
    let root=base
    for(let depth=0;depth<4;depth++){
      const candidate=globCandidate(root,`./${dir}/**/*`)
      if(candidate)add(candidate)
      if(!root||root==='.')break
      const parent=posix.dirname(root)
      if(parent===root)break
      root=parent
    }
  }
  // Only use the broad source-file glob when nothing narrower was found.
  if(moduleLiterals.length||dirs.length)return
  const broad=`**/*.${dynamicGlobExtensions}`
  const localBroad=globCandidate(base,broad)
  if(localBroad)add(localBroad)
  if(base&&base!=='.'){
    const rootBroad=globCandidate('.',broad)
    if(rootBroad)add(rootBroad)
  }
}

function scanDynamicJs(base,code,add){
  const inString=stringIndexChecker(code)
  const bindings=collectStringBindings(code,inString)
  // Dynamic imports with a stable prefix: import(`./locales/${lang}.json`), require('./pages/' + name)
  for(const m of code.matchAll(/(?:\bimport|\brequire)\s*\(\s*`([^`$]*?)\$\{[^}]*\}([^`]*)`\s*\)/g)){
    if(inString(m.index))continue
    const prefix=m[1],suffix=m[2]
    if(!prefix)continue
    const tail=suffix&&/^\.[A-Za-z0-9_.-]+$/.test(suffix)?suffix:''
    dynamicJsSpecifier(base,prefix.endsWith('/')?`${prefix}*${tail}`:`${prefix}*${tail}`,add)
  }
  // Template with an expression at the start: import(`${pagePath}`) or import(`${base}/index.js`).
  for(const m of code.matchAll(/(?:\bimport|\brequire)\s*\(\s*`(\$\{[^`]*)`\s*\)/g)){
    if(inString(m.index))continue
    const template=m[1]
    let cursor=0,out='',unresolved=false
    while(cursor<template.length){
      const start=template.indexOf('${',cursor)
      if(start<0){out+=template.slice(cursor);break}
      out+=template.slice(cursor,start)
      let depth=1,i=start+2
      for(;i<template.length&&depth;i++){
        if(template[i]==='{')depth++
        else if(template[i]==='}')depth--
      }
      const expression=template.slice(start+2,i-1).trim()
      const resolved=resolveDynamicExpression(expression,bindings)
      if(resolved&&resolved.endsWith('*')){out+=resolved.slice(0,-1);unresolved=true;cursor=i;break}
      if(resolved){out+=resolved;cursor=i;continue}
      unresolved=true
      // Keep the static prefix gathered so far; unknown expression expands to a bounded wildcard.
      cursor=i
      break
    }
    if(unresolved||out){
      if(unresolved){
        if(out)dynamicJsSpecifier(base,`${out}*`,add)
        else addDynamicFallbackCandidates(base,template,bindings,[],add)
      }else dynamicJsSpecifier(base,out,add)
    }
  }
  for(const m of code.matchAll(/(?:\bimport|\brequire)\s*\(\s*(['"])([^'"]+)\1\s*\+/g)){
    if(inString(m.index))continue
    const prefix=m[2]
    if(!prefix)continue
    dynamicJsSpecifier(base,prefix.endsWith('/')?`${prefix}*`:`${prefix}*`,add)
  }
  for(const m of code.matchAll(/\bimport\.meta\.glob\s*\(\s*(\[[\s\S]*?\]|(['"`])([^'"`]+)\2)/g)){
    if(inString(m.index))continue
    for(const item of m[1].matchAll(/(['"`])([^'"`]+)\1/g))dynamicJsSpecifier(base,item[2],add)
  }
  for(const m of code.matchAll(/\brequire\.context\s*\(\s*(['"])([^'"]+)\1/g)){
    if(inString(m.index))continue
    const dir=m[2]
    if(/^\.{1,2}\//.test(dir))add(globCandidate(base,`${dir.replace(/\/+$/,'')}/*`))
  }
  let moduleLiterals
  for(const m of code.matchAll(/(?:\bimport|\brequire)\s*\(\s*(?!\s*['"`])([^)]{1,160})\)/g)){
    if(inString(m.index))continue
    const expr=m[1].trim()
    if(!expr)continue
    if(moduleLiterals===undefined){
      moduleLiterals=[]
      for(const literal of code.matchAll(/(['"`])([^'"`\r\n$]{1,220})\1/g)){
        const spec=literal[2]
        if(/^(?:\.{1,2}\/|@\/|~\/|src\/)/.test(spec)&&/[\w.-]/.test(spec))moduleLiterals.push(spec)
      }
    }
    addDynamicFallbackCandidates(base,expr,bindings,moduleLiterals,add)
  }
}

const pythonKeywords=new Set(['as','import','from','and','or','not','in','is','if','else','elif','for','while','with','def','class','lambda','return','yield','try','except','finally','raise','pass','break','continue','del','global','nonlocal','assert','async','await'])

function scanPython(path,clean,add){
  const base=posix.dirname(path)
  const lines=clean.split(/\r?\n/)
  for(let i=0;i<lines.length;i++){
    let line=lines[i].trim()
    if(!line)continue
    let m=/^from\s+(\.*)([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)?\s+import\s+(.*)$/.exec(line)
    if(m){
      let rest=m[3]
      // Parenthesized or backslash-continued import lists.
      while(!rest.includes('(')&&/\\\s*$/.test(rest)&&i+1<lines.length){rest=rest.replace(/\\\s*$/,'')+' '+lines[++i].trim()}
      while(rest.includes('(')&&!rest.includes(')')&&i+1<lines.length){rest+=' '+lines[++i].trim()}
      const dots=m[1].length
      const root=dots?posix.normalize(posix.join(base,...Array(Math.max(0,dots-1)).fill('..'))):base
      const modulePath=(m[2]??'').replaceAll('.','/')
      if(modulePath)add(relativeCandidate(root,`${modulePath}.py`))
      // For `from pkg import a, b` the names are usually attributes; only bare
      // relative imports (`from . import a`) reliably name sibling modules.
      if(!modulePath){
        const names=rest.replace(/[()\\]/g,' ').split(',')
        for(const raw of names){
          const entry=raw.trim().replace(/^as\s+/i,'')
          if(!entry||entry==='*')continue
          const name=/^([A-Za-z_]\w*)/.exec(entry)?.[1]
          if(!name||pythonKeywords.has(name))continue
          add(relativeCandidate(root,`${name}.py`))
        }
      }
      continue
    }
    m=/^import\s+(.+)$/.exec(line)
    if(!m)continue
    let rest=m[1]
    while(/\\\s*$/.test(rest)&&i+1<lines.length){rest=rest.replace(/\\\s*$/,'')+' '+lines[++i].trim()}
    for(const raw of rest.split(',')){
      const entry=raw.trim()
      const name=/^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)/.exec(entry)?.[1]
      if(!name)continue
      const first=name.split('.')[0]
      if(pythonKeywords.has(first))continue
      add(relativeCandidate(base,`${name.replaceAll('.','/')}.py`))
    }
  }
}

// Expand Rust `use` trees such as `crate::a::{b, c::{d, e}}` into full paths.
function expandRustUse(expr){
  const out=[]
  const walk=(text,prefix)=>{
    const leaf=text.trim().replace(/\s+as\s+[A-Za-z_$][\w$]*$/,'').replace(/\s+/g,'')
    if(!leaf)return
    const brace=leaf.indexOf('{')
    if(brace<0){
      if(leaf!=='*')out.push(prefix+leaf)
      return
    }
    const head=leaf.slice(0,brace).replace(/::$/,'')
    const close=leaf.lastIndexOf('}')
    const inner=leaf.slice(brace+1,close>brace?close:undefined)
    const nextPrefix=prefix+(head?head+'::':'')
    let depth=0,cur=''
    for(const ch of inner+','){
      if(ch==='{')depth++
      else if(ch==='}')depth--
      if(ch===','&&depth===0){if(cur.trim())walk(cur,nextPrefix);cur=''}
      else cur+=ch
    }
  }
  walk(expr,'')
  return out
}

export function scanDependencies(path,text){
  const p=path.replaceAll('\\','/')
  const code=String(text??'').slice(0,maxScanChars).replace(/^\d+: /gm,'')
  const deps=new Set()
  const add=value=>{if(value&&deps.size<maxDependencies)deps.add(value)}
  const base=posix.dirname(p)

  if(/\.(?:[cm]?[jt]sx?|vue|svelte|astro|mdx)$/i.test(p)){
    const clean=cleanJavaScript(code)
    const inStaticString=stringIndexChecker(clean)
    for(const m of clean.matchAll(/^[ \t]*(?:import|export)\b[\s\S]{0,2000}?\bfrom\s*(['"`])([^'"`]+)\1|^[ \t]*import\s*(['"`])([^'"`]+)\3|(?:\brequire|\bimport)\s*\(\s*(['"`])([^'"`]+)\5\s*\)/gm)){
      if(inStaticString(m.index))continue
      const specifier=m[2]??m[4]??m[6]
      if(/^\.{1,2}\//.test(specifier))add(relativeCandidate(base,specifier))
      else if(/^(?:@|~\/|src\/)/.test(specifier))add(specifier)
    }
    const commentsStripped=stripJsComments(code)
    const inJsString=stringIndexChecker(commentsStripped)
    for(const m of commentsStripped.matchAll(/(?:\brequire|\bimport)\s*\(\s*`([^`$\r\n]+)`\s*\)/g)){
      if(inJsString(m.index))continue
      const specifier=m[1]
      if(/^\.{1,2}\//.test(specifier))add(relativeCandidate(base,specifier))
      else if(/^(?:@|~\/|src\/)/.test(specifier))add(specifier)
    }
    scanDynamicJs(base,commentsStripped,add)
  }

  if(/\.(?:py|pyi)$/i.test(p)){
    scanPython(p,cleanPython(code),add)
    const noComments=cleanHashComment(code)
    for(const m of noComments.matchAll(/\b(?:import_module|__import__)\s*\(\s*(['"])([^'"]+)\1/g)){
      const name=m[2]
      const dots=/^(\.+)/.exec(name)?.[1].length??0
      if(dots){
        const root=posix.normalize(posix.join(base,...Array(Math.max(0,dots-1)).fill('..')))
        const rest=name.slice(dots).replaceAll('.','/')
        if(rest)add(relativeCandidate(root,`${rest}.py`))
      }else if(/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(name)){
        add(relativeCandidate(base,`${name.replaceAll('.','/')}.py`))
        add(`${name.replaceAll('.','/')}.py`)
      }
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
    const up=dir=>{const parent=posix.dirname(dir);return parent==='.'||parent.startsWith('..')?root:parent}
    for(const stmt of clean.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([^;]+);/gm)){
      for(const full of expandRustUse(stmt[1])){
        const parts=full.split('::').filter(Boolean)
        if(parts.length<2)continue
        const kind=parts.shift()
        let prefix
        if(kind==='crate')prefix=root
        else if(kind==='self')prefix=base
        else if(kind==='super'){
          prefix=up(base)
          while(parts[0]==='super'){prefix=up(prefix);parts.shift()}
        }else continue
        if(!parts.length)continue
        if(parts.length>1&&/^[A-Z]/.test(parts.at(-1)))parts.pop()
        add(relativeCandidate(prefix,parts.join('/')))
      }
    }
  }

  if(/\.rb$/i.test(p)){
    const clean=cleanHashComment(code)
    for(const m of clean.matchAll(/\brequire_relative\s*\(?\s*['"]([^'"]+)['"]/g)){
      add(relativeCandidate(base,`${m[1]}${m[1].endsWith('.rb')?'':'.rb'}`))
    }
  }

  if(/\.php$/i.test(p)){
    const clean=cleanSlashComment(cleanHashComment(code))
    for(const m of clean.matchAll(/\b(?:require|include)(?:_once)?\s*\(?\s*__DIR__\s*\.\s*['"]([^'"]+)['"]/gi))add(relativeCandidate(base,m[1]))
    for(const m of clean.matchAll(/\b(?:require|include)(?:_once)?\s*\(?\s*['"]([^'"]+)['"]/gi)){
      if(!m[1].startsWith('/')&&!m[1].startsWith('.'))add(relativeCandidate(base,m[1]))
      else if(m[1].startsWith('.'))add(relativeCandidate(base,m[1]))
    }
  }

  if(/\.(?:java|kt|kts|scala|cs)$/i.test(p)){
    const clean=cleanSlashComment(code)
    for(const m of clean.matchAll(/^\s*(?:import|using)\s+(?:static\s+)?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)(\s*\.\s*\*)?\s*;?/gm)){
      const parts=m[1].split('.').filter(Boolean)
      if(parts.length<2)continue
      if(m[2])add(`${parts.join('/')}/*`)
      else add(parts.join('/'))
    }
  }

  if(/\.(?:c|h|cc|cpp|cxx|hpp|hh)$/i.test(p)){
    const clean=cleanSlashComment(code)
    for(const m of clean.matchAll(/^\s*#\s*include\s*[<"]([^>"]+)[>"]/gm)){
      const spec=m[1].trim()
      if(!spec||spec.startsWith('/')||spec.includes('..'))continue
      if(m[0].includes('"'))add(relativeCandidate(base,spec))
      else add(spec)
    }
  }

  if(/\.dart$/i.test(p)){
    const clean=cleanSlashComment(code)
    for(const m of clean.matchAll(/\b(?:import|export|part)\s+['"]([^'"]+)['"]/g)){
      const spec=m[1]
      if(spec.startsWith('dart:'))continue
      if(spec.startsWith('package:')){
        const rest=spec.slice('package:'.length).split('/').slice(1).join('/')
        if(rest)add(`lib/${rest}`)
      }else if(/^\.{1,2}\//.test(spec))add(relativeCandidate(base,spec))
      else if(!/^[a-z]+:/i.test(spec))add(relativeCandidate(base,spec))
    }
  }

  if(/\.lua$/i.test(p)){
    const clean=cleanSlashComment(cleanHashComment(code))
    for(const m of clean.matchAll(/\brequire\s*\(?\s*['"]([^'"]+)['"]/g)){
      const name=m[1]
      if(!/^[A-Za-z0-9_./-]+$/.test(name))continue
      const rel=name.endsWith('.lua')?name:name.replaceAll('.','/')+'.lua'
      add(relativeCandidate(base,rel))
      if(/^\.{1,2}\//.test(name))add(relativeCandidate(base,name.endsWith('.lua')?name:`${name}.lua`))
    }
  }

  if(/\.(?:ex|exs)$/i.test(p)){
    const clean=cleanHashComment(code)
    const snake=s=>s.replace(/([a-z0-9])([A-Z])/g,'$1_$2').replace(/^([A-Z])/,m=>m.toLowerCase()).toLowerCase()
    for(const m of clean.matchAll(/^\s*(?:alias|import|require|use)\s+([A-Z][A-Za-z0-9_.]*)/gm)){
      const parts=m[1].split('.').map(snake).filter(Boolean)
      if(parts.length)add(`${parts.join('/')}.ex`)
    }
  }

  if(/\.(?:sh|bash)$/i.test(p)){
    const clean=cleanHashComment(code)
    for(const m of clean.matchAll(/^\s*(?:source|\.)\s+['"]?([^\s'"]+)['"]?/gm)){
      if(/^\.{1,2}\//.test(m[1])||m[1].includes('/'))add(relativeCandidate(base,m[1]))
    }
  }

  return [...deps]
}

export function isSupportedSource(path){
  return sourceExtensions.test(path)
}