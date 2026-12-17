import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import {execFile,execFileSync,spawn} from 'node:child_process'
import {promisify} from 'node:util'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import {checkHostCompatibility, injectHostContinuation, reverseHostContinuation, sha256, HOST_PATCH_TARGET, PATCH_MARKER} from './patch-lib.mjs'

const require = createRequire(import.meta.url)
const execFileAsync = promisify(execFile)

function electronNeedsRawChild(){
  return !!process.versions?.electron && process.env.DSH_FLOW_HOST_PATCH_CHILD!=='1' &&
    process.env.ELECTRON_NO_ASAR!=='1' && process.noAsar!==true
}

async function runHostPatchChild(args,envExtra={}){
  let stdout
  try{
    ({stdout}=await execFileAsync(process.execPath,[fileURLToPath(import.meta.url),...args],{
      env:{...process.env,ELECTRON_RUN_AS_NODE:'1',ELECTRON_NO_ASAR:'1',DSH_FLOW_HOST_PATCH_CHILD:'1',...envExtra},
      timeout:120000,maxBuffer:8*1024*1024,windowsHide:true,
    }))
  }catch(error){
    const detail=(error?.stderr||error?.stdout||error?.message||String(error)).toString().trim()
    throw new Error(`宿主补丁子进程失败：${detail}`)
  }
  const text=String(stdout||'').trim()
  const line=text.split(/\r?\n/).reverse().find(row=>row.trim().startsWith('{'))
  if(!line)return {ok:true,child:true,stdout:text}
  try{return JSON.parse(line.trim())}catch{return {ok:true,child:true,stdout:text}}
}

function asarEntryFromBase(base){
  try{return require.resolve('@electron/asar',{paths:[base]})}catch{}
  const direct=path.join(base,'@electron','asar','lib','asar.js')
  try{return fs.statSync(direct).isFile()?direct:null}catch{return null}
}

function asarCandidateEntries(){
  const out=[]
  const add=value=>{if(value)out.push(value)}
  const env=process.env.DSH_FLOW_ASAR_MODULE
  if(env){
    let resolved=env
    try{if(env.startsWith('file:'))resolved=fileURLToPath(env)}catch{}
    resolved=path.resolve(resolved)
    add(resolved)
    add(path.join(resolved,'lib','asar.js'))
  }
  try{add(require.resolve('@electron/asar'))}catch{}
  try{add(createRequire(path.join(process.cwd(),'dsh-flow-resolve.cjs')).resolve('@electron/asar'))}catch{}
  add(fileURLToPath(new URL('./vendor/node_modules/@electron/asar/lib/asar.js',import.meta.url)))

  const bases=[]
  if(process.resourcesPath){
    bases.push(process.resourcesPath,path.join(process.resourcesPath,'app.asar.unpacked'),path.join(process.resourcesPath,'runtime'))
  }
  const exeDir=path.dirname(process.execPath)
  bases.push(exeDir,path.join(exeDir,'resources'))
  const profileRoot=process.env.DSH_PROFILE_DIR||path.join(os.homedir(),'.dsh','profiles','desktop')
  bases.push(path.join(profileRoot,'node_modules'),path.join(profileRoot,'vendor','dsh-flow','node_modules'))
  if(process.platform==='win32'){
    if(process.env.APPDATA)bases.push(path.join(process.env.APPDATA,'npm','node_modules'))
    if(process.env.ProgramFiles)bases.push(path.join(process.env.ProgramFiles,'nodejs','node_modules'))
  }else{
    bases.push('/usr/local/lib/node_modules','/usr/lib/node_modules',path.join(os.homedir(),'.npm-global','lib','node_modules'))
  }
  for(const base of bases)add(asarEntryFromBase(base))

  const caches=[
    path.join(os.homedir(),'.npm','_npx'),
    process.env.npm_config_cache&&path.join(process.env.npm_config_cache,'_npx'),
    process.platform==='win32'&&process.env.LOCALAPPDATA&&path.join(process.env.LOCALAPPDATA,'npm-cache','_npx'),
  ].filter(Boolean)
  for(const cache of caches){
    let dirs=[]
    try{
      dirs=fs.readdirSync(cache,{withFileTypes:true}).filter(entry=>entry.isDirectory()).map(entry=>{
        const full=path.join(cache,entry.name)
        let mtime=0
        try{mtime=fs.statSync(full).mtimeMs}catch{}
        return {full,mtime}
      }).sort((a,b)=>b.mtime-a.mtime)
    }catch{continue}
    for(const dir of dirs)add(asarEntryFromBase(path.join(dir.full,'node_modules')))
  }
  return [...new Set(out)]
}

export function loadAsar(){
  const attempted=[]
  for(const entry of asarCandidateEntries()){
    let actual=entry
    try{
      if(fs.statSync(actual).isDirectory())actual=path.join(actual,'lib','asar.js')
    }catch{}
    try{
      const mod=require(actual)
      if(typeof mod?.extractFile!=='function')throw Error('模块缺少 extractFile 接口')
      return {...mod,__entry:actual}
    }catch(error){
      attempted.push(`${actual}: ${error?.message??String(error)}`)
    }
  }
  const detail=attempted.length?`（尝试路径：${attempted.join('；')}）`:''
  throw new Error(`缺少 @electron/asar 依赖：已检查本地 node_modules、内置副本、DSH/全局目录和 npm npx 缓存，仍无法加载${detail}。可在插件目录运行 npm install，或设置 DSH_FLOW_ASAR_MODULE 指向 @electron/asar 入口。`)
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
  try{
    const saved=JSON.parse(fs.readFileSync(defaultStatePath(),'utf8'))
    if(typeof saved?.archive==='string'&&path.basename(saved.archive)==='app.asar')out.push(path.dirname(saved.archive))
  }catch{}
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
    const sa=fs.statSync(a),sb=fs.statSync(b)
    if(sa.size!==sb.size)return false
    if(Math.abs(sa.mtimeMs-sb.mtimeMs)<1)return true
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

export function defaultStatePath(){
  return process.env.DSH_FLOW_HOST_PATCH_STATE || path.join(os.homedir(),'.dsh','plugin-data','dsh-flow','host-patch-state.json')
}

export function pendingRestorePath(statePath=defaultStatePath()){
  return `${statePath}.rollback-pending.json`
}

export function readPendingRestore(statePath=defaultStatePath()){
  try{return JSON.parse(fs.readFileSync(pendingRestorePath(statePath),'utf8'))}catch{return null}
}

function writePendingRestore(statePath,data){
  try{
    fs.mkdirSync(path.dirname(pendingRestorePath(statePath)),{recursive:true})
    fs.writeFileSync(pendingRestorePath(statePath),JSON.stringify(data,null,2)+'\n',{mode:0o600})
  }catch{}
}

export function clearPendingRestore(statePath=defaultStatePath()){
  try{fs.rmSync(pendingRestorePath(statePath),{force:true})}catch{}
}

/**
 * Windows 上运行中的 DSH 会占用 app.asar，无法原地替换。这里启动一个脱离进程树的
 * 后台助手，等待当前 DSH 进程退出后自动从已验证备份还原；用户只需正常关闭一次 DSH。
 */
export function scheduleDeferredRestore({waitPid=process.pid,statePath=defaultStatePath()}={}){
  const script=fileURLToPath(import.meta.url)
  const env={...process.env,ELECTRON_RUN_AS_NODE:'1',ELECTRON_NO_ASAR:'1',DSH_FLOW_HOST_PATCH_CHILD:'1',
    ...(statePath?{DSH_FLOW_HOST_PATCH_STATE:statePath}:{})}
  const child=spawn(process.execPath,[script,'--deferred-restore',String(waitPid)],{
    detached:true,stdio:'ignore',windowsHide:true,env,
  })
  child.unref()
  const pending={waitPid,helperPid:child.pid,queuedAt:new Date().toISOString()}
  writePendingRestore(statePath,pending)
  return pending
}

const sha256File=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

const DEFAULT_LOCK_STALE_MS=10*60*1000

function resolveLockTimeout(value){
  const n=Number(value??process.env.DSH_FLOW_HOST_PATCH_LOCK_TIMEOUT_MS??DEFAULT_LOCK_STALE_MS)
  return Number.isFinite(n)&&n>0?n:DEFAULT_LOCK_STALE_MS
}

function acquireLock(lockPath,timeoutMs){
  const payload={pid:process.pid,startedAt:Date.now(),token:crypto.randomUUID()}
  for(let attempt=0;attempt<2;attempt++){
    try{
      fs.mkdirSync(path.dirname(lockPath),{recursive:true})
      fs.writeFileSync(lockPath,JSON.stringify(payload),{flag:'wx',mode:0o600})
      return {acquired:true,token:payload.token}
    }catch(err){
      if(err?.code!=='EEXIST')throw err
      let stale=false
      try{
        const st=fs.statSync(lockPath)
        stale=Date.now()-st.mtimeMs>timeoutMs
      }catch(statError){
        if(statError?.code==='ENOENT')continue
        throw statError
      }
      if(!stale)return {acquired:false}
      try{fs.unlinkSync(lockPath)}
      catch(unlinkError){if(unlinkError?.code!=='ENOENT')throw unlinkError}
    }
  }
  return {acquired:false}
}

function releaseLock(lockPath,token){
  if(!lockPath)return
  try{
    if(token){
      const data=JSON.parse(fs.readFileSync(lockPath,'utf8'))
      if(data?.token&&data.token!==token)return
    }
  }catch{}
  try{fs.rmSync(lockPath,{force:true})}catch{}
}

export function replaceFileAtomic(source,target){
  const staged=path.join(path.dirname(target),`.${path.basename(target)}.dsh-flow-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`)
  let renamed=false
  try{
    fs.copyFileSync(source,staged)
    try{
      const fd=fs.openSync(staged,'r+')
      try{fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
    }catch{}
    fs.renameSync(staged,target)
    renamed=true
  }catch(error){
    throw new Error(`无法原子替换 ${target}（可能被占用或权限不足：${error?.code||error?.message}）`)
  }finally{
    if(!renamed)try{fs.rmSync(staged,{force:true})}catch{}
  }
}

function backupUnpackedPath(backupFile){
  return backupFile.replace(/app\.asar\.before-reapply-([^\\/]+)$/,'app.asar.unpacked.before-reapply-$1')
}

function restoreUnpacked(backupFile,resources){
  const backupUnpacked=backupUnpackedPath(backupFile)
  if(backupUnpacked===backupFile||!fs.existsSync(backupUnpacked))return []
  return syncUnpacked(backupUnpacked,path.join(resources,'app.asar.unpacked'))
}

function readState(file){
  try{return JSON.parse(fs.readFileSync(file,'utf8'))}catch{return undefined}
}

function writeState(file,data){
  try{
    fs.mkdirSync(path.dirname(file),{recursive:true})
    fs.writeFileSync(file,JSON.stringify(data,null,2)+'\n',{mode:0o600})
  }catch{/* State is an optimization only; never fail the patch because of it. */}
}

/**
 * 重放宿主 continuation 补丁。
 * - 先校验宿主版本白名单、原始目标文件 SHA-256 与补丁片段，不匹配直接拒绝写入。
 * - 只把最小补丁片段注入原文件，并校验注入结果 hash 与白名单一致，不再整文件覆盖。
 * - auto: 插件加载时自动调用；先按状态文件判断是否已是最新，跳过重复解包/重复打补丁。
 * - dryRun: 只检查版本、hash 与补丁状态，不改写 app.asar。
 */
export async function reapplyHostPatch({dryRun=false,auto=false,force=false,statePath=defaultStatePath(),lockTimeoutMs}={}){
  if(electronNeedsRawChild()){
    const args=[...(dryRun?['--dry-run']:[]),...(auto?['--auto']:[]),...(force?['--force']:[])]
    const env={...(statePath?{DSH_FLOW_HOST_PATCH_STATE:statePath}:{}),...(lockTimeoutMs!==undefined?{DSH_FLOW_HOST_PATCH_LOCK_TIMEOUT_MS:String(lockTimeoutMs)}:{})}
    return runHostPatchChild(args,env)
  }
  const resources=findResourcesDir()
  const archive=path.join(resources,'app.asar')
  const targetRel=HOST_PATCH_TARGET
  const stamp=new Date().toISOString().replace(/[:.]/g,'-')
  const backupRoot=path.join(os.homedir(),'.dsh','backups','dsh-flow-host')
  const manifestPath=process.env.DSH_HOST_PATCH_COMPAT||fileURLToPath(new URL('./compat.json',import.meta.url))
  const snippetPath=process.env.DSH_HOST_PATCH_SNIPPET||fileURLToPath(new URL('./dsh-flow-continuation.snippet.js',import.meta.url))

  let manifestRaw, manifest, snippet
  try{manifestRaw=fs.readFileSync(manifestPath,'utf8');manifest=JSON.parse(manifestRaw)}
  catch(error){throw new Error(`无法读取宿主兼容清单 ${manifestPath}：${error.message}`)}
  try{snippet=fs.readFileSync(snippetPath,'utf8')}
  catch(error){throw new Error(`无法读取宿主补丁片段 ${snippetPath}：${error.message}`)}
  const manifestHash=sha256(manifestRaw)
  const patchHash=sha256(snippet)
  const before=fs.statSync(archive)

  if(auto && !force){
    const saved=readState(statePath)
    if(saved?.ok===true && saved.restored===true && saved.archive===archive && saved.size===before.size && saved.mtimeMs===before.mtimeMs){
      return {ok:true,skipped:true,reason:'restored',archive}
    }
    if(saved?.ok===true && saved.patched===true && saved.archive===archive && saved.size===before.size &&
       saved.mtimeMs===before.mtimeMs && saved.patchHash===patchHash && saved.manifestHash===manifestHash){
      return {ok:true,skipped:true,reason:'up-to-date',archive}
    }
  }

  let lockPath
  let lockToken
  if(auto){
    lockPath=`${statePath}.lock`
    const lock=acquireLock(lockPath,resolveLockTimeout(lockTimeoutMs))
    if(!lock.acquired)return {ok:true,skipped:true,reason:'locked',archive}
    lockToken=lock.token
  }

  let hostVersion
  let sourceHash
  try{
    const asar=loadAsar()
    try{asar.uncache?.(archive)}catch{}
    const asarFile=rel=>rel.split('/').join(path.sep)
    let hostPkg
    try{hostPkg=JSON.parse(asar.extractFile(archive,asarFile('package.json')).toString('utf8').replace(/^\uFEFF/,''))}
    catch(error){throw new Error(`无法读取宿主 package.json，拒绝打补丁：${error.message}`)}
    hostVersion=hostPkg?.version
    let sourceBuf
    try{sourceBuf=asar.extractFile(archive,asarFile(targetRel))}
    catch(error){throw new Error(`宿主目标文件不存在（${targetRel}），拒绝打补丁：${error.message}`)}
    const sourceText=sourceBuf.toString('utf8')
    sourceHash=sha256(sourceBuf)
    const alreadyPatched=sourceText.includes(PATCH_MARKER)
    const compat=checkHostCompatibility({manifest,hostName:hostPkg?.name,hostVersion,sourceHash,alreadyPatched,targetRel})
    const legacyPatched=compat.status==='legacy-patched'

    if(dryRun){
      return {ok:true,dryRun:true,archive,target:targetRel,hostVersion,
        targetSha256:sourceHash,alreadyPatched:compat.status==='already-patched',legacyPatched}
    }

    if(alreadyPatched&&!legacyPatched){
      if(auto){
        const now=fs.statSync(archive)
        writeState(statePath,{ok:true,patched:true,archive,size:now.size,mtimeMs:now.mtimeMs,hostVersion,
          targetSha256:sourceHash,patchHash,manifestHash,checkedAt:new Date().toISOString()})
      }
      return {ok:true,skipped:true,reason:'already-patched',archive,alreadyPatched:true,hostVersion}
    }

    let baseSourceText=sourceText
    if(legacyPatched){
      const legacyFile=path.resolve(path.dirname(manifestPath),compat.legacySnippet)
      let legacySnippet
      try{legacySnippet=fs.readFileSync(legacyFile,'utf8')}
      catch(error){throw new Error(`无法读取旧版补丁片段 ${compat.legacySnippet}，拒绝升级：${error.message}`)}
      const entry=manifest.hosts?.[hostVersion]?.[targetRel]
      baseSourceText=reverseHostContinuation(sourceText,legacySnippet,{expectedSourceSha256:entry?.sourceSha256})
    }

    const patchedText=injectHostContinuation(baseSourceText,snippet,{expectedPatchedSha256:compat.allowedPatchedHashes})
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-host-reapply-'))
    try{
      const checkFile=path.join(temp,'check.js')
      fs.writeFileSync(checkFile,patchedText)
      execFileSync(process.execPath,['--check',checkFile],{stdio:'inherit'})

      const extractDir=path.join(temp,'extract')
      fs.mkdirSync(extractDir)
      asar.extractAll(archive,extractDir)
      const target=path.join(extractDir,...targetRel.split('/'))
      if(sha256(fs.readFileSync(target))!==sourceHash)throw Error('宿主文件在校验后被修改，拒绝写入')
      fs.writeFileSync(target,patchedText)

      const output=path.join(temp,'app.asar')
      await asar.createPackageWithOptions(extractDir,output,{unpackDir:unpackDirs(asar,archive)})
      const newUnpacked=output+'.unpacked'

      fs.mkdirSync(backupRoot,{recursive:true})
      const backup=path.join(backupRoot,`app.asar.before-reapply-${stamp}`)
      fs.copyFileSync(archive,backup)
      const unpacked=path.join(resources,'app.asar.unpacked')
      if(fs.existsSync(unpacked))fs.cpSync(unpacked,path.join(backupRoot,`app.asar.unpacked.before-reapply-${stamp}`),{recursive:true})

      const locked=fs.existsSync(newUnpacked)?syncUnpacked(newUnpacked,unpacked):[]
      if(locked.length)throw Error(`以下 app.asar.unpacked 文件被占用且内容不同，请先退出 DeepSeek 再重试：\n${locked.join('\n')}`)
      replaceFileAtomic(output,archive)
      try{asar.uncache?.(archive)}catch{}
      if(auto){
        const now=fs.statSync(archive)
        writeState(statePath,{ok:true,patched:true,archive,size:now.size,mtimeMs:now.mtimeMs,hostVersion,
          sourceSha256:sourceHash,targetSha256:sha256(Buffer.from(patchedText,'utf8')),backup,archiveSha256:sha256File(archive),
          patchHash,manifestHash,checkedAt:new Date().toISOString()})
      }
      return {ok:true,archive,backup,hostVersion}
    }finally{
      fs.rmSync(temp,{recursive:true,force:true})
    }
  }catch(error){
    if(auto){
      let current=before
      try{current=fs.statSync(archive)}catch{}
      writeState(statePath,{ok:false,error:error?.message??String(error),archive,size:current.size,mtimeMs:current.mtimeMs,
        hostVersion,patchHash,manifestHash,checkedAt:new Date().toISOString()})
    }
    throw error
  }finally{
    releaseLock(lockPath,lockToken)
  }
}

/**
 * 从备份恢复 app.asar，撤销宿主补丁。
 * - 只恢复与当前宿主版本一致、且内部目标文件 hash 符合白名单原始 hash 的备份。
 * - 当前归档已不是本插件补丁状态时拒绝覆盖（已恢复则返回 skipped:not-patched）。
 * - dryRun 只校验并返回将要使用的备份，不写入。
 */
export async function restoreHostPatch(options={}){
  const {dryRun=false,statePath=defaultStatePath(),lockTimeoutMs}=options
  if(electronNeedsRawChild()){
    const args=['--restore',...(dryRun?['--dry-run']:[]),...(options.backup?['--backup',options.backup]:[])]
    const env={...(statePath?{DSH_FLOW_HOST_PATCH_STATE:statePath}:{}),...(lockTimeoutMs!==undefined?{DSH_FLOW_HOST_PATCH_LOCK_TIMEOUT_MS:String(lockTimeoutMs)}:{})}
    return runHostPatchChild(args,env)
  }
  let lockPath
  let lockToken
  if(!dryRun){
    lockPath=`${statePath}.lock`
    const lock=acquireLock(lockPath,resolveLockTimeout(lockTimeoutMs))
    if(!lock.acquired)return {ok:true,skipped:true,reason:'locked'}
    lockToken=lock.token
  }
  try{
    const result=await restoreHostPatchLocked(options)
    if(!dryRun&&(result.restored||result.skipped))clearPendingRestore(statePath)
    return result
  }finally{
    releaseLock(lockPath,lockToken)
  }
}

async function restoreHostPatchLocked({dryRun=false,statePath=defaultStatePath(),backup:explicitBackup,backupRoot=path.join(os.homedir(),'.dsh','backups','dsh-flow-host')}={}){
  const resources=findResourcesDir()
  const archive=path.join(resources,'app.asar')
  const targetRel=HOST_PATCH_TARGET
  const manifestPath=process.env.DSH_HOST_PATCH_COMPAT||fileURLToPath(new URL('./compat.json',import.meta.url))
  let manifestRaw,manifest
  try{manifestRaw=fs.readFileSync(manifestPath,'utf8');manifest=JSON.parse(manifestRaw)}
  catch(error){throw new Error(`无法读取宿主兼容清单 ${manifestPath}：${error.message}`)}
  const manifestHash=sha256(manifestRaw)

  let asar
  try{asar=loadAsar()}
  catch(error){
    // 没有 @electron/asar 时，仅在状态文件记录过本插件补丁输出与备份的情况下回退。
    const saved=readState(statePath)
    if(saved?.ok===true && saved.patched===true && saved.archive===archive && saved.backup && fs.existsSync(saved.backup) &&
       saved.archiveSha256 && sha256File(archive)===saved.archiveSha256){
      if(dryRun)return {ok:true,dryRun:true,restore:true,archive,backup:saved.backup,hostVersion:saved.hostVersion,wouldRestore:true}
      const locked=restoreUnpacked(saved.backup,resources)
      if(locked.length)throw new Error(`以下 app.asar.unpacked 文件被占用且内容不同，请先退出 DeepSeek 再重试：\n${locked.join('\n')}`)
      replaceFileAtomic(saved.backup,archive)
      const now=fs.statSync(archive)
      writeState(statePath,{ok:true,patched:false,restored:true,archive,size:now.size,mtimeMs:now.mtimeMs,
        hostVersion:saved.hostVersion,backup:saved.backup,manifestHash,restoredAt:new Date().toISOString()})
      return {ok:true,restored:true,archive,backup:saved.backup,hostVersion:saved.hostVersion}
    }
    throw error
  }

  try{asar.uncache?.(archive)}catch{}
  const asarFile=rel=>rel.split('/').join(path.sep)
  let hostPkg
  try{hostPkg=JSON.parse(asar.extractFile(archive,asarFile('package.json')).toString('utf8').replace(/^\uFEFF/,''))}
  catch(error){throw new Error(`无法读取宿主 package.json：${error.message}`)}
  let currentBuf
  try{currentBuf=asar.extractFile(archive,asarFile(targetRel))}
  catch(error){throw new Error(`宿主目标文件不存在（${targetRel}）：${error.message}`)}
  const currentHash=sha256(currentBuf)
  const alreadyPatched=currentBuf.toString('utf8').includes(PATCH_MARKER)
  const compat=checkHostCompatibility({manifest,hostName:hostPkg?.name,hostVersion:hostPkg?.version,sourceHash:currentHash,alreadyPatched,targetRel})
  if(!alreadyPatched&&compat.status==='compatible'){
    return {ok:true,skipped:true,reason:'not-patched',archive,hostVersion:hostPkg?.version}
  }

  let candidates=[]
  if(explicitBackup){
    const explicit=path.resolve(explicitBackup)
    if(!fs.existsSync(explicit))throw new Error(`指定的备份不存在：${explicit}`)
    candidates=[explicit]
  }else{
    let names=[]
    try{names=fs.readdirSync(backupRoot).filter(name=>/^app\.asar\.before-reapply-/.test(name))}
    catch{}
    names.sort().reverse()
    candidates=names.map(name=>path.join(backupRoot,name))
  }
  if(!candidates.length&&explicitBackup)throw new Error(`没有可用的宿主补丁备份（${backupRoot}），无法恢复`)

  let chosen
  for(const candidate of candidates){
    try{
      if(!fs.statSync(candidate).isFile())continue
      try{asar.uncache?.(candidate)}catch{}
      const pkg=JSON.parse(asar.extractFile(candidate,asarFile('package.json')).toString('utf8').replace(/^\uFEFF/,''))
      if(pkg?.version!==hostPkg?.version)continue
      const buf=asar.extractFile(candidate,asarFile(targetRel))
      if(buf.toString('utf8').includes(PATCH_MARKER))continue
      const sourceHash=sha256(buf)
      checkHostCompatibility({manifest,hostName:pkg?.name,hostVersion:pkg?.version,sourceHash,alreadyPatched:false,targetRel})
      chosen={path:candidate,hostVersion:pkg.version,sourceSha256:sourceHash}
      break
    }catch{continue}
  }
  if(explicitBackup&&!chosen)throw new Error(`指定的备份不是宿主版本 ${hostPkg?.version} 的有效未打补丁备份：${explicitBackup}`)

  if(!chosen){
    // 没有可用原始备份时，允许按当前补丁内容和补丁片段反向恢复，但结果必须匹配白名单原始 hash。
    let snippetPath=process.env.DSH_HOST_PATCH_SNIPPET||fileURLToPath(new URL('./dsh-flow-continuation.snippet.js',import.meta.url))
    if(!process.env.DSH_HOST_PATCH_SNIPPET&&compat.status==='legacy-patched'&&compat.legacySnippet){
      snippetPath=path.resolve(path.dirname(manifestPath),compat.legacySnippet)
    }
    let snippet
    try{snippet=fs.readFileSync(snippetPath,'utf8')}
    catch(error){throw new Error(`未找到与宿主版本 ${hostPkg?.version} 匹配的可回滚备份（${backupRoot}），且无法读取补丁片段：${error.message}`)}
    let originalText
    try{
      originalText=reverseHostContinuation(currentBuf.toString('utf8'),snippet)
      checkHostCompatibility({manifest,hostName:hostPkg?.name,hostVersion:hostPkg?.version,sourceHash:sha256(originalText),alreadyPatched:false,targetRel})
    }catch(error){
      throw new Error(`未找到与宿主版本 ${hostPkg?.version} 匹配的可回滚备份（${backupRoot}），且无法反向恢复：${error.message}`)
    }
    if(dryRun)return {ok:true,dryRun:true,restore:true,archive,method:'reverse',hostVersion:hostPkg.version,wouldRestore:true}
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-host-restore-'))
    try{
      const checkFile=path.join(temp,'check.js')
      fs.writeFileSync(checkFile,originalText)
      execFileSync(process.execPath,['--check',checkFile],{stdio:'inherit'})
      const extractDir=path.join(temp,'extract')
      fs.mkdirSync(extractDir)
      asar.extractAll(archive,extractDir)
      const target=path.join(extractDir,...targetRel.split('/'))
      if(sha256(fs.readFileSync(target))!==currentHash)throw Error('宿主文件在校验后被修改，拒绝恢复')
      fs.writeFileSync(target,originalText)
      const output=path.join(temp,'app.asar')
      await asar.createPackageWithOptions(extractDir,output,{unpackDir:unpackDirs(asar,archive)})
      replaceFileAtomic(output,archive)
      try{asar.uncacheAll?asar.uncacheAll():asar.uncache?.(archive)}catch{}
    }finally{
      fs.rmSync(temp,{recursive:true,force:true})
    }
    const now=fs.statSync(archive)
    writeState(statePath,{ok:true,patched:false,restored:true,method:'reverse',archive,size:now.size,mtimeMs:now.mtimeMs,
      hostVersion:hostPkg.version,manifestHash,restoredAt:new Date().toISOString()})
    return {ok:true,restored:true,method:'reverse',archive,hostVersion:hostPkg.version}
  }

  if(dryRun)return {ok:true,dryRun:true,restore:true,archive,backup:chosen.path,hostVersion:hostPkg.version,wouldRestore:true}
  const locked=restoreUnpacked(chosen.path,resources)
  if(locked.length)throw new Error(`以下 app.asar.unpacked 文件被占用且内容不同，请先退出 DeepSeek 再重试：\n${locked.join('\n')}`)
  replaceFileAtomic(chosen.path,archive)
  try{asar.uncacheAll?asar.uncacheAll():asar.uncache?.(archive)}catch{}
  const now=fs.statSync(archive)
  writeState(statePath,{ok:true,patched:false,restored:true,archive,size:now.size,mtimeMs:now.mtimeMs,
    hostVersion:hostPkg.version,backup:chosen.path,sourceSha256:chosen.sourceSha256,manifestHash,restoredAt:new Date().toISOString()})
  return {ok:true,restored:true,archive,backup:chosen.path,hostVersion:hostPkg.version}
}

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))

function pidAlive(pid){
  if(!pid||!Number.isFinite(pid)||pid<=0)return false
  try{process.kill(pid,0);return true}
  catch(error){return error?.code==='EPERM'}
}

async function runDeferredRestore(waitPid){
  while(pidAlive(waitPid))await sleep(500)
  await sleep(800)
  let lastError
  for(let attempt=0;attempt<120;attempt++){
    try{return await restoreHostPatch({})}
    catch(error){
      lastError=error
      const message=String(error?.message||error)
      if(!/EPERM|EBUSY|EACCES|原子替换|占用/.test(message))throw error
      await sleep(500)
    }
  }
  throw lastError||new Error('宿主补丁后台回滚超时')
}

const invokedDirectly=(()=>{
  try{
    const entry=process.argv[1]&&path.resolve(process.argv[1])
    const self=path.resolve(fileURLToPath(import.meta.url))
    return process.platform==='win32'?entry?.toLowerCase()===self.toLowerCase():entry===self
  }catch{return false}
})()

if(invokedDirectly){
  const args=process.argv.slice(2)
  const dryRun=args.includes('--dry-run')
  const restoreMode=args.includes('--restore')
  const auto=args.includes('--auto')
  const force=args.includes('--force')
  const backupIndex=args.indexOf('--backup')
  const backup=backupIndex>=0?args[backupIndex+1]:undefined
  const deferredIndex=args.indexOf('--deferred-restore')
  try{
    if(deferredIndex>=0){
      await runDeferredRestore(Number(args[deferredIndex+1])||0)
      console.log(JSON.stringify({ok:true,deferred:true,restored:true}))
    }else if(restoreMode){
      const result=await restoreHostPatch({dryRun,backup})
      if(result.skipped){
        console.log(JSON.stringify({ok:true,restore:true,skipped:true,reason:result.reason,archive:result.archive}))
      }else if(dryRun){
        console.log(JSON.stringify({ok:true,dryRun:true,restore:true,archive:result.archive,...(result.method?{method:result.method}:{backup:result.backup}),hostVersion:result.hostVersion,wouldRestore:true}))
      }else{
        console.log(JSON.stringify({ok:true,restored:true,archive:result.archive,...(result.method?{method:result.method}:{backup:result.backup}),hostVersion:result.hostVersion}))
      }
    }else{
      const result=await reapplyHostPatch({dryRun,auto,force})
      if(dryRun){
        console.log(JSON.stringify({ok:true,dryRun:true,archive:result.archive,target:result.target,hostVersion:result.hostVersion,targetSha256:result.targetSha256,alreadyPatched:result.alreadyPatched,...(result.legacyPatched?{legacyPatched:true}:{})}))
      }else if(result.skipped){
        console.log(JSON.stringify(result))
      }else{
        console.log(JSON.stringify({ok:true,archive:result.archive,backup:result.backup,hostVersion:result.hostVersion}))
      }
    }
  }catch(error){
    if(deferredIndex>=0){
      const statePath=defaultStatePath()
      const pending=readPendingRestore(statePath)||{}
      writePendingRestore(statePath,{...pending,error:error?.message??String(error),failedAt:new Date().toISOString()})
    }
    console.error('reapply-host-patch failed:',error.message)
    process.exitCode=1
  }
}