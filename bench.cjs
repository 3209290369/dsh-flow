const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const base = path.join(process.resourcesPath,'app.asar/dsh/node_modules/@deepseek-ai')
const load = n => require(path.join(base,n,'lib/index.js'))
const ctx = new (load('cordis').Context)()
ctx.provide('sessionProjections',{})
new (load('dsh-system-prompt').default)(ctx,{includeRuntimeContext:false})
new (load('dsh-tools').default)(ctx)
load('dsh-tool-registry-native').apply(ctx)
const plugin = process.argv.includes('--installed')
  ? require('node:module').createRequire(path.join(require('node:os').homedir(),'.dsh/profiles/desktop/package.json'))('dsh-flow')
  : require('./index.js')
plugin.apply(ctx)
let active=0, peak=0, count=0
const files=['index.js','workflow.js','package.json','setup.js','flow.test.js','cordis.patch.yml']
ctx.tools.register({
  name:'read', description:'Local test fixture', isConcurrencySafe:()=>true,
  parameters:{file_path:{type:'string',required:true},limit:{type:'integer'}},
  output:{schema:{type:'string'},render:(_,text)=>[{type:'text',text}]},
  async execute({file_path}) {
    assert(files.includes(file_path))
    peak=Math.max(peak,++active)
    count++
    try {
      await new Promise(resolve=>setTimeout(resolve,25))
      return (await fs.readFile(path.join(__dirname,file_path),'utf8')).slice(0,160)
    } finally { active-- }
  }
})
async function run(mode,paths) {
  count=peak=0
  const calls=mode==='plugin' ? [{name:'flow_read',id:'batch',arguments:JSON.stringify({paths})}]
    : paths.map((file_path,i)=>({name:'read',id:String(i),arguments:JSON.stringify({file_path})}))
  const start=performance.now()
  const {results}=await ctx.tools.execute({calls,signal:new AbortController().signal,maxParallelToolCalls:mode==='serial'?1:4})
  const ms=Math.round(performance.now()-start)
  for(const {result} of results) assert(!result.isError,result.content[0].text)
  const values=mode==='plugin'?JSON.parse(results[0].result.content[0].text).results.map(x=>x.text)
    : results.slice(0,files.length).map(x=>x.result.content[0].text)
  assert.equal(count,mode==='plugin'?files.length:paths.length)
  assert.equal(peak,mode==='serial'?1:4)
  return {values,ms}
}
async function main(){
  for(const paths of [files,[...files,...files.slice(0,2)]]) {
    const times={serial:[],native:[],plugin:[]}
    let expected
    for(let i=0;i<5;i++) for(const mode of Object.keys(times)){
      const {values,ms}=await run(mode,paths)
      expected??=values
      assert.deepEqual(values,expected)
      times[mode].push(ms)
    }
    console.log(paths.length,JSON.stringify(times))
  }
}
main().catch(err=>{console.error(err);process.exitCode=1})
