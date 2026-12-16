import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'

const require = createRequire(import.meta.url)
const dryRun = process.argv.includes('--dry-run')

function loadAsar(){
  try{
    const entry=require.resolve('@electron/asar')
    return {...require(entry),__entry:entry}
  }catch{
    throw new Error('缺少 @electron/asar 依赖：请在插件目录重新安装依赖（npm install / pnpm install）。')
  }
}

function hasAsar(dir){
  try{return fs.statSync(path.join(dir,'app.asar')).isFile()}catch{return false}
}

function pushInstallDir(out,dir){
  if(!dir)return
  out.push(dir,path.join(dir,'resources'),path.join(dir,'Contents','Resources'))
}

function readRegistryInstallDirs(){
  if(process.platform!=='win32')return []
  const found=[]
  const roots=[
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ]
  for(const root of roots){
    let text=''
    try{text=execFileSync('reg',['query',root,'/s','/f','DeepSeek'],{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','ignore']})}catch{continue}
    for(const line of text.split(/\r?\n/)){
      const m=line.match(/^\s*(DisplayIcon|InstallLocation|UninstallString)\s+REG_SZ\s+(.*)$/i)
      if(!m)continue
      const value=m[2].trim().replace(/^"|"$/g,'').split(',')[0].replace(/^"|"$/g,'')
      if(!value)continue
      const dir=/\.exe$/i.test(value)?path.dirname(value):value
      if(dir)found.push(dir)
    }
  }
  return found
}

function candidateResourcesDirs(){
  const out=[]
  if(process.resourcesPath)out.push(process.resourcesPath)
  pushInstallDir(out,path.dirname(process.execPath))
  for(const d of readRegistryInstallDirs())pushInstallDir(out,d)
  if(process.platform==='win32'){
    const bases=[process.env.LOCALAPPDATA,process.env.PROGRAMFILES,process.env['PROGRAMFILES(X86)'],process.env.APPDATA].filter(Boolean)
    for(const base of bases){
      for(const name of ['DeepSeek','DSH','deepseek','Programs\\DeepSeek','Programs\\DSH'])pushInstallDir(out,path.join(base,name))
    }
  }else if(process.platform==='darwin'){
    pushInstallDir(out,'/Applications/DeepSeek.app/Contents')
    pushInstallDir(out,path.join(os.homedir(),'Applications/DeepSeek.app/Contents'))
  }else{
    for(const d of ['/opt/deepseek','/opt/DeepSeek','/usr/lib/deepseek','/usr/lib/DeepSeek',path.join(os.homedir(),'.local/share/deepseek')])pushInstallDir(out,d)
  }
  return [...new Set(out)]
}

function findResourcesDir(){
  const explicit=process.env.DSH_RESOURCES_DIR
  if(explicit){
    if(!hasAsar(explicit))throw new Error(`DSH_RESOURCES_DIR=${explicit} 下没有 app.asar`)
    return explicit
  }
  for(const dir of candidateResourcesDirs())if(hasAsar(dir))return dir
  throw new Error('找不到 DSH 的 app.asar。请设置 DSH_RESOURCES_DIR 指向 DSH 安装目录下的 resources 目录（例如 ...\\DeepSeek\\resources 或 .../DeepSeek.app/Contents/Resources）。')
}

const resources=findResourcesDir()
const archive=path.join(resources,'app.asar')
const payload=process.env.DSH_HOST_PATCH_PAYLOAD||fileURLToPath(new URL('./dsh-agent-loop-index.js',import.meta.url))
const targetRel='dsh/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js'
const stamp=new Date().toISOString().replace(/[:.]/g,'-')
const backupRoot=path.join(os.homedir(),'.dsh','backups','dsh-flow-host')
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-host-reapply-'))
const output=path.join(temp,'app.asar')

function unpackDirs(asar,file){
  const dirs=new Set()
  const walk=(node,prefix)=>{for(const [name,value] of Object.entries(node.files??{})){
    const rel=prefix?`${prefix}/${name}`:name
    if(value.files)walk(value,rel)
    else if(value.unpacked){const m=rel.match(/^(dsh\/node_modules\/(?:@[^/]+\/)?[^/]+)/);dirs.add(m?m[1]:rel.slice(0,rel.lastIndexOf('/')))}
  }}
  walk(asar.getRawHeader(file).header,'')
  return `{${[...dirs].join(',')}}`
}

function sameFile(a,b){
  try{
    if(fs.statSync(a).size!==fs.statSync(b).size)return false
    const hash=p=>crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
    return hash(a)===hash(b)
  }catch{return false}
}

// 只复制内容有变化的文件；正在被 DSH 占用但内容一致的文件跳过，避免 EPIPE/EBUSY。
function syncUnpacked(fromDir,toDir){
  const failures=[]
  const walk=(dir,rel)=>{
    for(const e of fs.readdirSync(dir,{withFileTypes:true})){
      const from=path.join(dir,e.name)
      const r=rel?path.join(rel,e.name):e.name
      if(e.isDirectory()){fs.mkdirSync(path.join(toDir,r),{recursive:true});walk(from,r);continue}
      const to=path.join(toDir,r)
      if(fs.existsSync(to)&&sameFile(from,to))continue
      try{fs.mkdirSync(path.dirname(to),{recursive:true});fs.copyFileSync(from,to)}
      catch(err){if(!sameFile(from,to))failures.push(`${r}: ${err.code||err.message}`)}
    }
  }
  walk(fromDir,'')
  return failures
}

try{
  const asar=loadAsar()
  asar.extractAll(archive,temp)
  const target=path.join(temp,targetRel)
  const text=fs.readFileSync(target,'utf8')
  if(!text.includes('this.loopCtx.tools.execute'))throw Error('宿主锚点不匹配，拒绝打补丁')
  if(dryRun){
    console.log(JSON.stringify({ok:true,dryRun:true,archive,target,alreadyPatched:text.includes('dsh-flow-continuation')}))
  }else{
    fs.mkdirSync(backupRoot,{recursive:true})
    fs.copyFileSync(archive,path.join(backupRoot,`app.asar.before-reapply-${stamp}`))
    const unpacked=path.join(resources,'app.asar.unpacked')
    if(fs.existsSync(unpacked))fs.cpSync(unpacked,path.join(backupRoot,`app.asar.unpacked.before-reapply-${stamp}`),{recursive:true})
    fs.copyFileSync(payload,target)
    execFileSync(process.execPath,['--check',target],{stdio:'inherit'})
    await asar.createPackageWithOptions(temp,output,{unpackDir:unpackDirs(asar,archive)})
    const newUnpacked=output+'.unpacked'
    const locked=fs.existsSync(newUnpacked)?syncUnpacked(newUnpacked,unpacked):[]
    if(locked.length)throw Error('以下 app.asar.unpacked 文件被占用且内容不同，请先退出 DeepSeek 再重试：\n'+locked.join('\n'))
    fs.copyFileSync(output,archive)
    console.log(JSON.stringify({ok:true,archive,backup:path.join(backupRoot,`app.asar.before-reapply-${stamp}`)}))
  }
}catch(error){
  console.error('reapply-host-patch failed:',error.message)
  process.exitCode=1
}finally{
  fs.rmSync(temp,{recursive:true,force:true})
}