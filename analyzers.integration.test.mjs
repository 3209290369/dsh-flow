import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,mkdirSync,rmSync,symlinkSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {analyzeDependencies} from './analyzers.js'

const run=promisify(execFile)
const shell=process.platform==='win32'?['pwsh',['-NoProfile','-Command']]:['bash',['-lc']]
async function has(command){try{await run(command,[command==='go'?'version':'--version'],{timeout:10000});return true}catch{return false}}
function toolsFor(root){return {async execute({calls:[call]}){
  const args=JSON.parse(call.arguments)
  try{const out=await run(shell[0],[...shell[1],args.command],{cwd:root,timeout:30000,maxBuffer:10*1024*1024});return {results:[{callId:call.id,result:{value:{exitCode:0},content:[{type:'text',text:out.stdout}]}}]}}
  catch(error){return {results:[{callId:call.id,result:{isError:true,error:{info:{code:error.code??'FAILED'}},content:[{type:'text',text:String(error.message)}]}}]}}
}}}
function workspace(t){const dir=mkdtempSync(join(tmpdir(),'dsh-flow-int-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir}
const nodeModules=join(process.cwd(),'node_modules')
const tsReady=existsSync(join(nodeModules,'typescript'))&&existsSync(join(nodeModules,'esbuild'))
const goReady=await has('go')
const cargoReady=await has('cargo')
if (process.env.REQUIRE_ANALYZERS === '1') {
  assert.ok(tsReady && goReady && cargoReady, 'CI requires TypeScript, esbuild, Go and Cargo')
}

test('TypeScript 真实编译器解析路径别名与 tsconfig references',{skip:!tsReady&&'typescript/esbuild not installed'},async t=>{
  const dir=workspace(t),tools=toolsFor(dir)
  symlinkSync(nodeModules,join(dir,'node_modules'),process.platform==='win32'?'junction':'dir')
  mkdirSync(join(dir,'src/lib'),{recursive:true});mkdirSync(join(dir,'packages/core/src'),{recursive:true})
  writeFileSync(join(dir,'package.json'),JSON.stringify({type:'module'}))
  writeFileSync(join(dir,'tsconfig.json'),JSON.stringify({compilerOptions:{baseUrl:'.',paths:{'@/*':['src/*']}},references:[{path:'./packages/core'}]}))
  writeFileSync(join(dir,'packages/core/tsconfig.json'),JSON.stringify({compilerOptions:{composite:true},include:['src']}))
  writeFileSync(join(dir,'packages/core/src/core.ts'),'export const core=1\n')
  writeFileSync(join(dir,'src/lib/value.ts'),'export const value=1\n')
  writeFileSync(join(dir,'src/app.ts'),"import {value} from '@/lib/value'\nimport {core} from '../packages/core/src/core'\nexport const total=value+core\n")
  const paths=await analyzeDependencies(tools,{agent:{session:{header:{cwd:dir}}}}, 'src/app.ts',{epoch:1})
  assert.ok(paths.includes('src/lib/value.ts'),JSON.stringify(paths))
  assert.ok(paths.includes('packages/core/src/core.ts'),JSON.stringify(paths))
})
test('Go 真实 go list 解析 workspace 包文件',{skip:!goReady&&'go not installed'},async t=>{
  const dir=workspace(t),tools=toolsFor(dir)
  mkdirSync(join(dir,'helper'),{recursive:true})
  writeFileSync(join(dir,'go.mod'),'module example.com/fixture\n\ngo 1.22\n')
  writeFileSync(join(dir,'main.go'),'package main\nimport "example.com/fixture/helper"\nfunc main(){ helper.Run() }\n')
  writeFileSync(join(dir,'helper/a.go'),'package helper\nfunc Run(){}\n')
  const paths=await analyzeDependencies(tools,{agent:{session:{header:{cwd:dir}}}},'main.go',{epoch:1})
  assert.ok(paths.includes('helper/a.go'),JSON.stringify(paths))
})
test('Rust 真实 cargo metadata 仅返回当前 crate target 文件',{skip:!cargoReady&&'cargo not installed'},async t=>{
  const dir=workspace(t),tools=toolsFor(dir)
  mkdirSync(join(dir,'src/bin'),{recursive:true})
  writeFileSync(join(dir,'Cargo.toml'),'[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\n')
  writeFileSync(join(dir,'src/lib.rs'),'pub fn value()->i32{1}\n')
  writeFileSync(join(dir,'src/bin/tool.rs'),'fn main(){}\n')
  const paths=await analyzeDependencies(tools,{agent:{session:{header:{cwd:dir}}}},'src/lib.rs',{epoch:1})
  assert.ok(paths.includes('src/bin/tool.rs'),JSON.stringify(paths))
})
