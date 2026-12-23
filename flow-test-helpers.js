import test from 'node:test'
import assert from 'node:assert/strict'
import { tracker } from './tracker.js'
import { mkdtempSync, rmSync, readdirSync, existsSync } from 'node:fs'
import { install } from './index.js'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

export function harness() {
  const hooks={}
  const dir=mkdtempSync(join(tmpdir(),'flow-test-'))
  const journal=tracker(dir)
  test.after(async()=>{
    for (const id of ['a','b']) await journal.flush({session:{header:{id}}})
    rmSync(dir,{recursive:true,force:true})
  })
  install({ tools: { register() {} }, systemPrompt: { section() {} }, on(event, fn) { hooks[event] = fn } },journal)
  return (name, id = 'a', isError = false, text = 'ok', decision = {kind:'accept'}) =>
    hooks['tools/post-execute']({name, agent:{session:{header:{id}}}, arguments:{file_path:'a.txt'}},
      {content:[{type:'text',text}], isError}, async () => decision)
}
export function fixture(t,extras={}) {
  const dir=mkdtempSync(join(tmpdir(),'flow21-'))
  const agent={session:{header:{id:'one'},snapshotEvents:()=>history}}
  const history=[]
  const journals=[]
  t.after(async()=>{
    for (const j of journals) await j.flush(agent)
    rmSync(dir,{force:true,recursive:true})
  })
  function boot(){
    const h={},j=tracker(dir)
    journals.push(j)
    install({tools:{register(x){h[x.name]=x.execute}},systemPrompt:{section(){},context(x){h.context=x.text}},on(k,v){h[k]=v},...extras},j)
    async function step(step,text,turn=1){
      const messages=text?[{role:'user',source:{kind:'user'},content:[{type:'text',text}]}]:[]
      if(text) history.push({type:'turn/start',data:{turn}},{type:'user/message',data:messages[0]})
      return h['agent/pre-step']({agent,step,turn,messages},async()=>({kind:'enter',messages}))
    }
    async function tool(name,args={},text='ok',value={}){
      const exec={agent,name,arguments:args}
      const gate=await h['tools/pre-execute'](exec,async()=>({kind:'allow'}))
      assert.equal(gate.kind,'allow')
      return h['tools/post-execute'](exec,{content:[{type:'text',text}],value},async()=>({kind:'accept'}))
    }
    return {j,h,step,tool,stats:()=>j.stats(agent)}
  }
  return {dir,agent,boot,...boot()}
}

export const mockRead=fn=>({async execute({calls}){return {results:await Promise.all(calls.map(async c=>({callId:c.id,result:{content:[{type:'text',text:await fn(JSON.parse(c.arguments))}]}})))}}})
export const contextTexts=r=>r.messages.filter(m=>m.source?.kind==='dsh-flow')
export const contextText=r=>contextTexts(r).flatMap(m=>m.content.filter(x=>x?.type==='text').map(x=>x.text)).join('\n')
export const ask=(agent,text)=>{const messages=[{source:{kind:'user'},role:'user',content:[{type:'text',text}]}];return [{messages,agent},{kind:'enter',messages}]}
export function runtimeCandidates(envName,name){
 const win=process.platform==='win32',exe=win?`${name}.exe`:name
 const candidates=[process.env[envName],exe]
 if(win){
  const program=join(homedir(),'AppData','Local','Programs')
  const app=name==='ruby'?'Ruby':'PHP'
  candidates.push(join(program,app,exe==='ruby.exe'?'bin':'',exe))
  candidates.push(join(homedir(),'scoop','apps',name,'current',...(name==='ruby'?['bin']:[]),exe))
  const drive=process.env.SystemDrive??'C:'
  const root=`${drive}\\`
  try{
   for(const entry of readdirSync(root,{withFileTypes:true})){
    if(!entry.isDirectory())continue
    if(name==='ruby'&&/^ruby.*$/i.test(entry.name))candidates.push(join(root,entry.name,'bin',exe))
    if(name==='php'&&/^php.*$/i.test(entry.name))candidates.push(join(root,entry.name,exe))
   }
  }catch{}
 }else{
  candidates.push(name==='ruby'?join(homedir(),'.rbenv','shims',exe):'/usr/local/bin/php')
 }
 return [...new Set(candidates.filter(Boolean))]
}
export async function findRuntime(envName,name,args){
 for(const candidate of runtimeCandidates(envName,name)){
  if(candidate!==name&&!existsSync(candidate))continue
  try{await promisify(execFile)(candidate,args);return candidate}catch{}
 }
}
export const end='\n(End of file - total 42 lines)'
export const source=Array.from({length:42},(_,i)=>`${i+1}: const v${i} = ${i}`).join('\n')+end
