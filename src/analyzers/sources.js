export const encode = text => Buffer.from(text).toString('base64')
export const ANALYZER_VERSION = 2
export const maxScanChars = Math.max(16000, Math.min(10000000, Number(process.env.DSH_FLOW_MAX_SCAN_CHARS) || 2000000))
export const maxDependencies = Math.max(8, Math.min(64, Number(process.env.DSH_FLOW_MAX_DEPENDENCIES) || 16))

export const pythonSource = String.raw`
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
    with open(source,encoding='utf-8') as f:
        raw=f.read(${maxScanChars}+1)
    if len(raw)>${maxScanChars}:
        raise ValueError('source too large')
    tree=ast.parse(raw,filename=source)
except Exception as exc:
    print(f'analyzer unavailable: python parse: {exc}', file=sys.stderr)
    raise SystemExit(1)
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

export const typescriptSource = String.raw`(async()=>{
const fs=(await import('node:fs')).default;
const path=(await import('node:path')).default;
const source=Buffer.from(process.argv[1],'base64').toString();
const root=process.cwd();
const absolute=path.resolve(source);
if(fs.statSync(absolute).size>${maxScanChars})throw new Error('analyzer unavailable: source too large');
const text=fs.readFileSync(absolute,'utf8');
const found=new Set();
const own=path.relative(root,absolute).replaceAll('\\','/');
function insideRoot(file){const rel=path.relative(root,path.resolve(file));return !rel && !!file || (!!rel&&rel!=='..'&&!rel.startsWith('..'+path.sep)&&!path.isAbsolute(rel))}
function add(file,base=root){
  const relative=path.relative(root,path.resolve(base,file)).replaceAll('\\','/');
  if(relative&&relative!=='..'&&!relative.startsWith('../')&&relative!==own&&fs.existsSync(path.resolve(root,relative)))found.add(relative);
}
const marker=/\/\/[#@]\s*sourceMappingURL=([^\s]+)/.exec(text);
if(marker){
  try{
    let map,mapDir=path.dirname(absolute);
    const url=marker[1];
    if(url.startsWith('data:')&&url.includes(','))map=JSON.parse(Buffer.from(url.slice(url.indexOf(',')+1),'base64').toString());
    else if(!/^[a-z]+:/i.test(url)){
      const mapPath=path.resolve(mapDir,url);if(!insideRoot(mapPath))throw new Error('source map outside workspace');
      if(fs.statSync(mapPath).size>${maxScanChars})throw new Error('source map too large');
      mapDir=path.dirname(mapPath);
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
    console.log(JSON.stringify([...found].slice(0,${maxDependencies})));
    return;
  }catch{throw new Error('analyzer unavailable: typescript/esbuild')}
}
const defaults={allowJs:true,moduleResolution:ts.ModuleResolutionKind.NodeNext};
let options=defaults;
let configFile=ts.findConfigFile(path.dirname(absolute),ts.sys.fileExists,'tsconfig.json');
if(configFile){const rel=path.relative(root,configFile);if(rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel))configFile=undefined}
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