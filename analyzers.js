import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, posix } from 'node:path'

const encode=text=>Buffer.from(text).toString('base64')
const ANALYZER_VERSION=2
const maxScanChars=Math.max(16000,Math.min(10000000,Number(process.env.DSH_FLOW_MAX_SCAN_CHARS)||2000000))
const maxDependencies=Math.max(8,Math.min(64,Number(process.env.DSH_FLOW_MAX_DEPENDENCIES)||16))

const pythonSource = String.raw`
import ast,base64,json,os,sys
source=os.path.realpath(base64.b64decode(sys.argv[1]).decode())
root=os.path.realpath(os.getcwd())
found=set()
def inside(path):
    try:
        return os.path.commonpath([root,os.path.realpath(path)])==root
    except ValueError:
        return False
def add_module(base,module,names=()):
    parts=[part for part in module.split('.') if part] if module else []
    target=os.path.join(base,*parts) if parts else base
    candidates=[target+'.py',os.path.join(target,'__init__.py')]
    if not parts or names:
        candidates.extend(os.path.join(target,name+'.py') for name in names)
    for candidate in candidates:
        if candidate!=source and inside(candidate) and os.path.isfile(candidate):
            found.add(os.path.relpath(candidate,root).replace(os.sep,'/'))
try:
    tree=ast.parse(open(source,encoding='utf-8').read(),filename=source)
except Exception:
    print('[]')
    raise SystemExit
for node in ast.walk(tree):
    if isinstance(node,ast.Import):
        for alias in node.names: add_module(root,alias.name)
    elif isinstance(node,ast.ImportFrom):
        base=os.path.dirname(source)
        for _ in range(max(0,(node.level or 0)-1)): base=os.path.dirname(base)
        if not node.level: base=root
        add_module(base,node.module or '',[alias.name for alias in node.names])
    elif isinstance(node,ast.Call) and node.args and isinstance(node.args[0],ast.Constant) and isinstance(node.args[0].value,str):
        name=(getattr(node.func,'id',None) or getattr(node.func,'attr',None) or '')
        if name in ('__import__','import_module'): add_module(root,node.args[0].value)
print(json.dumps(sorted(found)[:${maxDependencies}]))
`

const typescriptSource = String.raw`(async()=>{
const fs=(await import('node:fs')).default;
const path=(await import('node:path')).default;
const source=Buffer.from(process.argv[1],'base64').toString();
const root=process.cwd();
const absolute=path.resolve(source),text=fs.readFileSync(absolute,'utf8');
const found=new Set();
const own=path.relative(root,absolute).replaceAll('\\','/');
function add(file,base=root){
  const relative=path.relative(root,path.resolve(base,file)).replaceAll('\\','/');
  if(relative&&!relative.startsWith('../')&&relative!==own&&fs.existsSync(path.resolve(root,relative)))found.add(relative);
}
const marker=/\/\/[#@]\s*sourceMappingURL=([^\s]+)/.exec(text);
if(marker){
  try{
    let map,mapDir=path.dirname(absolute);
    const url=marker[1];
    if(url.startsWith('data:')&&url.includes(','))map=JSON.parse(Buffer.from(url.slice(url.indexOf(',')+1),'base64').toString());
    else if(!/^[a-z]+:/i.test(url)){
      const mapPath=path.resolve(mapDir,url);mapDir=path.dirname(mapPath);
      map=JSON.parse(fs.readFileSync(mapPath,'utf8'));
    }
    if(map&&Array.isArray(map.sources))for(const item of map.sources){
      if(typeof item!=='string'||/^[a-z]+:/i.test(item))continue;
      add(path.join(map.sourceRoot??'',item),mapDir);
    }
  }catch{}
}
let ts;
try{ts=await import('typescript')}catch{
  try{
    const esbuild=await import('esbuild');
    const result=await esbuild.build({entryPoints:[absolute],bundle:true,write:false,metafile:true,packages:'external',logLevel:'silent'});
    for(const input of Object.keys(result.metafile?.inputs??{}))add(input);
  }catch{}
  console.log(JSON.stringify([...found].slice(0,${maxDependencies})));
  return;
}
const defaults={allowJs:true,moduleResolution:ts.ModuleResolutionKind.NodeNext};
let options=defaults;
let configFile=ts.findConfigFile(path.dirname(absolute),ts.sys.fileExists,'tsconfig.json');
if(configFile&&path.relative(root,configFile).startsWith('..'))configFile=undefined;
let parsedConfig;
if(configFile){
  const read=ts.readConfigFile(configFile,ts.sys.readFile);
  if(!read.error){
    parsedConfig=ts.parseJsonConfigFileContent(read.config,ts.sys,path.dirname(configFile));
    options={...defaults,...parsedConfig.options,allowJs:true};
    if(options.moduleResolution===undefined)options.moduleResolution=defaults.moduleResolution;
  }
}
const optionSets=[options];
for(const reference of parsedConfig?.projectReferences??[]){
  try{
    let target=path.resolve(path.dirname(configFile),reference.path);
    if(fs.statSync(target).isDirectory())target=path.join(target,'tsconfig.json');
    const read=ts.readConfigFile(target,ts.sys.readFile);
    if(read.error)continue;
    const parsed=ts.parseJsonConfigFileContent(read.config,ts.sys,path.dirname(target));
    optionSets.push({...defaults,...parsed.options,allowJs:true});
  }catch{}
}
const parsed=ts.createSourceFile(absolute,text,ts.ScriptTarget.Latest,true);
const specs=[];
function visit(node){
  if((ts.isImportDeclaration(node)||ts.isExportDeclaration(node))&&node.moduleSpecifier&&ts.isStringLiteral(node.moduleSpecifier))specs.push(node.moduleSpecifier.text);
  if(ts.isCallExpression(node)&&node.arguments.length&&ts.isStringLiteral(node.arguments[0])&&
    ((node.expression.kind===ts.SyntaxKind.ImportKeyword)||(ts.isIdentifier(node.expression)&&node.expression.text==='require')))specs.push(node.arguments[0].text);
  ts.forEachChild(node,visit);
}
visit(parsed);
for(const spec of specs){
  let resolved;
  for(const candidate of optionSets){
    resolved=ts.resolveModuleName(spec,absolute,candidate,ts.sys).resolvedModule?.resolvedFileName;
    if(resolved)break;
  }
  if(!resolved||!fs.existsSync(resolved))continue;
  add(resolved);
}
console.log(JSON.stringify([...found].slice(0,${maxDependencies})));
})()`

function safeRelative(path) {
  if(typeof path!=='string'||!path||path.length>4096||/^(?:[a-z]:|[/\\])/i.test(path))return
  const normalized=posix.normalize(path.replaceAll('\\','/'))
  if(normalized==='..'||normalized.startsWith('../'))return
  return normalized
}
export function parseAnalyzerOutput(text) {
  const raw=String(text??'').trim()
  if(!raw)return undefined
  const attempts=[raw]
  for(const [open,close] of [['[',']'],['{','}']]){
    const first=raw.indexOf(open),last=raw.lastIndexOf(close)
    if(first>=0&&last>first)attempts.push(raw.slice(first,last+1))
  }
  for(const candidate of attempts){
    try{return JSON.parse(candidate)}catch{}
  }
  return undefined
}
function parseOutput(text) {
  const value=parseAnalyzerOutput(text)
  return Array.isArray(value)?value.map(safeRelative).filter(Boolean):[]
}
async function shell(tools,agent,signal,command) {
  const name=process.platform==='win32'?'pwsh':'bash'
  const id=`flow-${randomUUID()}`
  const response=await tools.execute({agent,signal,pipeline:true,calls:[{id,name,arguments:JSON.stringify({command,timeoutMs:8000})}]})
  const row=response.results?.[0]
  if(!row||row.callId!==id||row.result?.isError||typeof row.result?.value?.exitCode==='number'&&row.result.value.exitCode!==0){
    const code=row?.result?.error?.info?.code??row?.result?.value?.exitCode??'UNAVAILABLE'
    throw Error(`analyzer unavailable: ${code}`)
  }
  return (row.result.content??[]).filter(x=>x.type==='text').map(x=>x.text).join('\n')
}
async function pythonDependencies(tools,exec,path,baseSignal) {
  const shellName=process.platform==='win32'?'python':'python3'
  const script=encode(pythonSource),target=encode(path)
  const signal=AbortSignal.any([baseSignal,AbortSignal.timeout(5000)].filter(Boolean))
  let lastError
  for(const interpreter of [...new Set([shellName,...(process.platform==='win32'?['py','python3','python']:['python'])])]){
    try{
      const out=await shell(tools,exec.agent,signal,`${interpreter} -c "import base64;exec(base64.b64decode('${script}').decode())" '${target}'`)
      if(out)return parseOutput(out)
    }catch(error){lastError=error}
  }
  throw lastError??Error('analyzer unavailable: python')
}
async function typescriptDependencies(tools,exec,path,baseSignal) {
  const signal=AbortSignal.any([baseSignal,AbortSignal.timeout(6000)].filter(Boolean))
  const code=encode(typescriptSource),target=encode(path)
  const out=await shell(tools,exec.agent,signal,`node --input-type=module -e "eval(Buffer.from('${code}','base64').toString())" '${target}'`)
  return parseOutput(out)
}
async function goDependencies(tools,exec,path,baseSignal) {
  const slash=path.replaceAll('\\','/'),dir=posix.dirname(slash)
  if(/['"\r\n\0]/.test(dir))throw Error('analyzer unavailable: unsafe path')
  const signal=AbortSignal.any([baseSignal,AbortSignal.timeout(8000)].filter(Boolean))
  const out=await shell(tools,exec.agent,signal,`go list -deps -f '{{.Dir}}|{{range .GoFiles}}{{.}};{{end}}{{range .CgoFiles}}{{.}};{{end}}{{range .TestGoFiles}}{{.}};{{end}}{{range .XTestGoFiles}}{{.}};{{end}}' './${dir}'`)
  if(!out)return []
  const cwd=exec.agent?.session?.header?.cwd?.replaceAll('\\','/').replace(/\/$/,'')
  if(!cwd)return []
  const found=[]
  for(const line of out.split(/\r?\n/)){
    const [directory,files='']=line.split('|')
    if(!directory||!files)continue
    for(const file of files.split(';').filter(Boolean)){
      const absolute=`${directory.replaceAll('\\','/').replace(/\/$/,'')}/${file}`
      if(absolute.toLowerCase().startsWith(cwd.toLowerCase()+'/'))found.push(safeRelative(absolute.slice(cwd.length+1)))
    }
  }
  return found.filter(Boolean).slice(0,maxDependencies)
}
async function rustDependencies(tools,exec,path,baseSignal) {
  const signal=AbortSignal.any([baseSignal,AbortSignal.timeout(8000)].filter(Boolean))
  const out=await shell(tools,exec.agent,signal,'cargo metadata --format-version 1 --no-deps')
  if(!out)return []
  const cwd=exec.agent?.session?.header?.cwd?.replaceAll('\\','/').replace(/\/$/,'')
  if(!cwd)return []
  try{
    const metadata=parseAnalyzerOutput(out),found=[]
    if(!metadata)return []
    const current=`${cwd}/${path}`.toLowerCase()
    const packages=(metadata.packages??[]).filter(pkg=>{
      const manifest=String(pkg.manifest_path??'').replaceAll('\\','/')
      const packageRoot=posix.dirname(manifest).toLowerCase()
      return packageRoot&&current.startsWith(packageRoot+'/')
    })
    for(const pkg of packages.slice(0,1))for(const target of pkg.targets??[]){
      const absolute=String(target.src_path??'').replaceAll('\\','/')
      if(absolute.toLowerCase().startsWith(cwd.toLowerCase()+'/'))found.push(safeRelative(absolute.slice(cwd.length+1)))
    }
    return [...new Set(found.filter(item=>item&&item!==path))].slice(0,maxDependencies)
  }catch{return []}
}
export async function analyzeDependencies(tools,exec,path,state,text='') {
  if(!tools?.execute||!state)return []
  let input=String(text??'')
  if(!input&&exec.agent?.session?.header?.cwd){
    try{input=(await readFile(join(exec.agent.session.header.cwd,path),'utf8')).slice(0,maxScanChars)}catch{}
  }
  const fingerprint=createHash('sha256').update(`${ANALYZER_VERSION}\0${input}`).digest('hex')
  const cached=state.analyzerCache?.get(path)
  if(cached?.epoch===state.epoch&&cached.fingerprint===fingerprint)return cached.paths
  const signal=exec.signal
  let paths=[]
  state.analyzerStatus??=new Map()
  try{
    if(/\.py$/i.test(path))paths=await pythonDependencies(tools,exec,path,signal)
    else if(/\.(?:[cm]?[jt]sx?|vue)$/i.test(path))paths=await typescriptDependencies(tools,exec,path,signal)
    else if(/\.go$/i.test(path))paths=await goDependencies(tools,exec,path,signal)
    else if(/\.rs$/i.test(path))paths=await rustDependencies(tools,exec,path,signal)
  }catch(error){
    if(signal?.aborted)throw error
    paths=[]
    state.analyzerStatus.set(path,{status:'unavailable',message:error?.message??'analyzer failed'})
  }
  paths=[...new Set(paths)].filter(item=>item&&item!==path).slice(0,maxDependencies)
  if(!state.analyzerStatus.has(path))state.analyzerStatus.set(path,{status:paths.length?'ok':'empty',count:paths.length})
  if(state.analyzerStatus.size>64)state.analyzerStatus.delete(state.analyzerStatus.keys().next().value)
  state.analyzerCache??=new Map()
  state.analyzerCache.set(path,{epoch:state.epoch,fingerprint,paths})
  if(state.analyzerCache.size>64)state.analyzerCache.delete(state.analyzerCache.keys().next().value)
  return paths
}
