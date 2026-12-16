const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const iterations = Math.max(3, Math.min(50, Number(process.env.DSH_BENCH_ITERATIONS) || 7))
const fixtureDelayMs = Math.max(1, Math.min(1000, Number(process.env.DSH_BENCH_DELAY_MS) || 25))
const resources = process.env.DSH_RESOURCES_DIR || process.resourcesPath
if (!resources && !process.env.DSH_PACKAGES_DIR) {
  throw Error('Set DSH_RESOURCES_DIR or DSH_PACKAGES_DIR, or run the benchmark inside DSH.')
}
const base = process.env.DSH_PACKAGES_DIR ||
  path.join(resources,'app.asar','dsh','node_modules','@deepseek-ai')
const load = n => require(path.join(base,n,'lib/index.js'))
const {HarnessError}=load('dsh-llm')
const ctx = new (load('cordis').Context)()
ctx.provide('sessionProjections',{})
new (load('dsh-system-prompt').default)(ctx,{includeRuntimeContext:false})
new (load('dsh-tools').default)(ctx)
load('dsh-tool-registry-native').apply(ctx)
const plugin = process.argv.includes('--installed')
  ? require('node:module').createRequire(path.join(
      process.env.DSH_PROFILE_DIR || path.join(require('node:os').homedir(),'.dsh','profiles','desktop'),
      'package.json'
    ))('dsh-flow')
  : require('./index.js')
plugin.apply(ctx)
let active=0, peak=0, count=0
let currentTextChars=160,currentSlowFile='',currentJitterMs=0,currentBusyFile='',currentDeniedFile='',currentTimeoutFile='',allowErrors=false
const attempts=new Map()
const files=['index.js','workflow.js','package.json','setup.js','flow.test.js','cordis.patch.yml']
const allowed=new Set([...files,'large.txt','slow.js','busy.txt','denied.txt','timeout.txt'])
function fixtureText(name){
  if(name==='large.txt')return Array.from({length:120},(_,i)=>`line ${i+1}: ${'x'.repeat(38)}`).join('\n').slice(0,currentTextChars)
  if(name==='slow.js')return 'export const slow = 1'.slice(0,currentTextChars)
  if(name==='busy.txt')return 'busy recovery payload'.slice(0,currentTextChars)
  if(name==='denied.txt'||name==='timeout.txt')return name.slice(0,currentTextChars)
  return null
}
ctx.tools.register({
  name:'read', description:'Local test fixture', isConcurrencySafe:()=>true,
  parameters:{file_path:{type:'string',required:true},limit:{type:'integer'}},
  output:{schema:{type:'string'},render:(_,text)=>[{type:'text',text}]},
  async execute({file_path}) {
    assert(allowed.has(file_path))
    peak=Math.max(peak,++active)
    count++
    try {
      if(file_path===currentBusyFile&&(attempts.get(file_path)??0)===0){
        attempts.set(file_path,1)
        throw new HarnessError('temporary busy','EAGAIN')
      }
      if(file_path===currentDeniedFile)throw new HarnessError('permission denied','EACCES')
      if(file_path===currentTimeoutFile)throw new HarnessError('permanent timeout','ETIMEDOUT')
      const jitter=currentJitterMs?Math.floor(Math.random()*currentJitterMs):0
      await new Promise(resolve=>setTimeout(resolve,fixtureDelayMs*(file_path===currentSlowFile?4:1)+jitter))
      const virtual=fixtureText(file_path)
      return virtual!==null?virtual:(await fs.readFile(path.join(__dirname,file_path),'utf8')).slice(0,currentTextChars)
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
  for(const {result} of results)if(!allowErrors)assert(!result.isError,result.content[0].text)
  const nativeRows=results.slice(0,paths.length).map((x,i)=>({path:paths[i],text:x.result.content[0].text}))
  const values=mode==='plugin'?JSON.parse(results[0].result.content[0].text).results.map(x=>x.text)
    : nativeRows.filter((row,index)=>nativeRows.findIndex(item=>item.path===row.path)===index).map(row=>row.text)
  if(!allowErrors)assert.equal(count,mode==='plugin'?new Set(paths).size:paths.length)
  if(!allowErrors)assert.equal(peak,mode==='serial'?1:Math.min(4,mode==='plugin'?new Set(paths).size:paths.length))
  return {values,ms,reads:count,peak,outputBytes:Buffer.byteLength(JSON.stringify(values))}
}
const median=values=>[...values].sort((a,b)=>a-b)[Math.floor(values.length/2)]
async function main(){
  const scenarios=[
    {name:'baseline',paths:files},
    {name:'duplicates',paths:[...files,...files.slice(0,2)]},
    {name:'large',paths:['large.txt',...files.slice(0,2)],textChars:5000},
    {name:'slow',paths:['slow.js',...files.slice(0,2)],slowFile:'slow.js'},
    {name:'jitter',paths:files.slice(0,3),jitterMs:fixtureDelayMs},
    {name:'transient-error',paths:['busy.txt',...files.slice(0,2)],busyFile:'busy.txt',allowErrors:true},
    {name:'permission-denied',paths:['denied.txt',...files.slice(0,2)],deniedFile:'denied.txt',allowErrors:true},
    {name:'permanent-timeout',paths:['timeout.txt',...files.slice(0,2)],timeoutFile:'timeout.txt',allowErrors:true}
  ]
  for(const scenario of scenarios) {
    const {paths}=scenario
    currentTextChars=scenario.textChars??160;currentSlowFile=scenario.slowFile??'';currentJitterMs=scenario.jitterMs??0;currentBusyFile=scenario.busyFile??'';currentDeniedFile=scenario.deniedFile??'';currentTimeoutFile=scenario.timeoutFile??'';allowErrors=!!scenario.allowErrors;attempts.clear()
    const samples={serial:[],native:[],plugin:[]}
    let expected
    for(let i=0;i<iterations;i++) for(const mode of Object.keys(samples)){
      attempts.clear()
      const {values,ms,reads,peak,outputBytes}=await run(mode,paths)
      expected??=values
      if(!scenario.allowErrors)assert.deepEqual(values,expected)
      samples[mode].push({ms,reads,peak,outputBytes})
    }
    const report=Object.fromEntries(Object.entries(samples).map(([mode,rows])=>[mode,{
      medianMs:median(rows.map(x=>x.ms)),
      medianReads:median(rows.map(x=>x.reads)),
      maxParallel:Math.max(...rows.map(x=>x.peak)),
      medianOutputBytes:median(rows.map(x=>x.outputBytes)),
      samplesMs:rows.map(x=>x.ms)
    }]))
    console.log(JSON.stringify({scenario:scenario.name,paths:paths.length,uniquePaths:new Set(paths).size,textChars:currentTextChars,slowFile:currentSlowFile||null,jitterMs:currentJitterMs,busyFile:currentBusyFile||null,deniedFile:currentDeniedFile||null,timeoutFile:currentTimeoutFile||null,report}))
  }
  currentJitterMs=fixtureDelayMs;allowErrors=false;currentSlowFile='';currentBusyFile='';currentDeniedFile='';currentTimeoutFile=''
  const multi={}
  for(const mode of ['native','plugin']){
    const rows=[]
    for(let i=0;i<iterations;i++){
      attempts.clear()
      const agents=[{session:{header:{id:'bench-a'}}},{session:{header:{id:'bench-b'}}}]
      const start=performance.now()
      const batches=await Promise.all(agents.map(agent=>ctx.tools.execute({agent,signal:new AbortController().signal,maxParallelToolCalls:4,calls:mode==='plugin'?[{name:'flow_read',id:'batch-'+agent.session.header.id,arguments:JSON.stringify({paths:files.slice(0,3)})}]:files.slice(0,3).map((file_path,i)=>({name:'read',id:String(i),arguments:JSON.stringify({file_path})}))})))
      const ms=Math.round(performance.now()-start)
      for(const batch of batches)for(const row of batch.results)assert(!row.result.isError,row.result.content?.[0]?.text)
      rows.push(ms)
    }
    multi[mode]={medianMs:median(rows),samplesMs:rows}
  }
  console.log(JSON.stringify({scenario:'multi-agent',agents:2,sharedFiles:3,note:'two independent Agent objects submit concurrent batches',report:multi}))
  console.log(JSON.stringify({soak:{iterations,scenarios:scenarios.length+1,ok:true}}))
}
main().catch(err=>{console.error(err);process.exitCode=1})
