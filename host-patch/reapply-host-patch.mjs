import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {extractAll,getRawHeader,createPackageWithOptions} from '../node_modules/@electron/asar/lib/asar.js'

const resources=process.env.DSH_RESOURCES_DIR||'D:/DSH/resources'
const archive=path.join(resources,'app.asar')
const payload=process.env.DSH_HOST_PATCH_PAYLOAD||fileURLToPath(new URL('./dsh-agent-loop-index.js',import.meta.url))
const targetRel='dsh/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js'
const stamp=new Date().toISOString().replace(/[:.]/g,'-')
const backupRoot=path.join(os.homedir(),'.dsh','backups','dsh-flow-host')
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-host-reapply-'))
const output=path.join(temp,'app.asar')

function unpackDirs(file){
  const dirs=new Set()
  const walk=(node,prefix)=>{for(const [name,value] of Object.entries(node.files??{})){
    const rel=prefix?`${prefix}/${name}`:name
    if(value.files)walk(value,rel)
    else if(value.unpacked){const m=rel.match(/^(dsh\/node_modules\/(?:@[^/]+\/)?[^/]+)/);dirs.add(m?m[1]:rel.slice(0,rel.lastIndexOf('/')))}
  }}
  walk(getRawHeader(file).header,'')
  return `{${[...dirs].join(',')}}`
}
try{
  fs.mkdirSync(backupRoot,{recursive:true})
  fs.copyFileSync(archive,path.join(backupRoot,`app.asar.before-reapply-${stamp}`))
  const unpacked=path.join(resources,'app.asar.unpacked')
  if(fs.existsSync(unpacked))fs.cpSync(unpacked,path.join(backupRoot,`app.asar.unpacked.before-reapply-${stamp}`),{recursive:true})
  extractAll(archive,temp)
  const target=path.join(temp,targetRel)
  const text=fs.readFileSync(target,'utf8')
  if(!text.includes('this.loopCtx.tools.execute'))throw Error('宿主锚点不匹配，拒绝打补丁')
  fs.copyFileSync(payload,target)
  execFileSync(process.execPath,['--check',target],{stdio:'inherit'})
  await createPackageWithOptions(temp,output,{unpackDir:unpackDirs(archive)})
  fs.copyFileSync(output,archive)
  const newUnpacked=output+'.unpacked'
  if(fs.existsSync(newUnpacked))fs.cpSync(newUnpacked,unpacked,{recursive:true,force:true})
  console.log(JSON.stringify({ok:true,archive,backup:path.join(backupRoot,`app.asar.before-reapply-${stamp}`)}))
}catch(error){
  console.error('reapply-host-patch failed:',error.message)
  process.exitCode=1
}finally{
  fs.rmSync(temp,{recursive:true,force:true})
}
