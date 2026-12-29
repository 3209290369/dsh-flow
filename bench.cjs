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
const {hostConcurrencyLimit}=require('./host-limiter.js')
const ctx = new (load('cordis').Context)()
ctx.provide('sessionProjections',{register(){return {dispose(){}}}})
const configRef = value => ({get:() => value})
new (load('dsh-system-prompt').default)(ctx,{includeHarnessIdentity:configRef(true),includeRuntimeContext:configRef(false),personaPrefix:configRef(''),personaSuffix:configRef(''),toolOrder:configRef(undefined)})
new (load('dsh-tools').default)(ctx)
load('dsh-tool-registry-native').apply(ctx)
const plugin = process.argv.includes('--installed')
  ? require('node:module').createRequire(path.join(
      process.env.DSH_PROFILE_DIR || path.join(require('node:os').homedir(),'.dsh','profiles','desktop'),
      'package.json'
    ))('dsh-flow')
  : require('./index.js')
const { tracker } = require('./tracker.js')
const benchDir = require('node:fs').mkdtempSync(path.join(require('node:os').tmpdir(),'dsh-flow-bench-'))
process.on('exit',()=>{try{require('node:fs').rmSync(benchDir,{recursive:true,force:true})}catch{}})
plugin.install(ctx, tracker(benchDir))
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
    if(!allowed.has(file_path))throw Error(`unexpected benchmark path ${JSON.stringify(file_path)}`)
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
  const calls=mode==='plugin' ? [{name:'flow_read',id:'batch',arguments:JSON.stringify({paths,offset:1})}]
    : paths.map((file_path,i)=>({name:'read',id:String(i),arguments:JSON.stringify({file_path})}))
  const start=performance.now()
  const {results}=await ctx.tools.execute({calls,signal:new AbortController().signal,maxParallelToolCalls:mode==='serial'?1:4})
  const ms=Math.round(performance.now()-start)
  for(const {result} of results)if(!allowErrors)assert(!result.isError,result.content[0].text)
  const nativeRows=results.slice(0,paths.length).map((x,i)=>({path:paths[i],text:x.result.content[0].text}))
  const values=mode==='plugin'?JSON.parse(results[0].result.content[0].text).results.map(x=>x.text)
    : nativeRows.filter((row,index)=>nativeRows.findIndex(item=>item.path===row.path)===index).map(row=>row.text)
  if(!allowErrors)assert.equal(count,mode==='plugin'?new Set(paths).size:paths.length)
  if(!allowErrors)assert.equal(peak,mode==='serial'?1:mode==='plugin'?Math.min(hostConcurrencyLimit(),new Set(paths).size):Math.min(4,paths.length))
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
      const batches=await Promise.all(agents.map(agent=>ctx.tools.execute({agent,signal:new AbortController().signal,maxParallelToolCalls:4,calls:mode==='plugin'?[{name:'flow_read',id:'batch-'+agent.session.header.id,arguments:JSON.stringify({paths:files.slice(0,3),offset:1})}]:files.slice(0,3).map((file_path,i)=>({name:'read',id:String(i),arguments:JSON.stringify({file_path})}))})))
      const ms=Math.round(performance.now()-start)
      for(const batch of batches)for(const row of batch.results)assert(!row.result.isError,row.result.content?.[0]?.text)
      rows.push(ms)
    }
    multi[mode]={medianMs:median(rows),samplesMs:rows}
  }
  console.log(JSON.stringify({scenario:'multi-agent',agents:2,sharedFiles:3,note:'two independent Agent objects submit concurrent batches',report:multi}))
  const {continuationCursors}=require('./host-runtime.js')
  const hookReport={}
  for(const size of [1000,10000]){
    const events=[{type:'turn/start',data:{turn:1}},{type:'step/start',data:{turn:1,step:1}}]
    for(let i=0;i<size;i++)events.push({type:'tool/result',data:{message:{role:'tool',source:{kind:'tool',callId:String(i)},content:[{type:'text',text:'ok'}]}}})
    events.push({type:'tool/result',data:{message:{role:'tool',source:{kind:'tool',callId:'last'},content:[{type:'text',text:'{"status":"ready","remaining":0}'}]}}})
    events.push({type:'step/end',data:{turn:1,step:1}})
    const cold=[],warm=[]
    for(let i=0;i<iterations;i++){
      const agent={session:{snapshotEvents:()=>events}}
      let start=performance.now()
      assert.equal(continuationCursors(agent).length,0)
      cold.push(performance.now()-start)
      start=performance.now()
      continuationCursors(agent)
      warm.push(performance.now()-start)
    }
    hookReport[size]={coldMedianMs:Math.round(median(cold)*100)/100,warmMedianMs:Math.round(median(warm)*100)/100,samples:iterations}
  }
  console.log(JSON.stringify({scenario:'hook-continuation-scan',eventCounts:[1000,10000],report:hookReport}))
  const {prefetch}=await import('./workflow.js')
  const {memory}=await import('./engine.js')
  const prefetchRoot=path.join(benchDir,'prefetch-fixture')
  await fs.mkdir(prefetchRoot,{recursive:true})
  await fs.writeFile(path.join(prefetchRoot,'math.js'),'export function add(a, b) {\n  return a - b\n}\n')
  await fs.writeFile(path.join(prefetchRoot,'math.test.js'),'import { add } from "./math.js"\n')
  for(let i=0;i<20;i++){
    const dir=path.join(prefetchRoot,`d${String(i).padStart(2,'0')}`)
    await fs.mkdir(dir,{recursive:true})
    await fs.writeFile(path.join(dir,'note.txt'),'x')
  }
  const prefetchPrompt='运行 node --test 会失败，请定位原因并修复，不要修改测试文件。'
  let discoveryToolMs=0,discoveryGlobCalls=0
  const prefetchTools={
    async execute({calls}){
      const started=performance.now()
      const result={results:await Promise.all(calls.map(async call=>{
        if(call.name!=='read')return {callId:call.id,result:{value:{paths:[]}}}
        const args=JSON.parse(call.arguments||'{}')
        const target=path.isAbsolute(args.file_path)?args.file_path:path.join(prefetchRoot,args.file_path)
        return {callId:call.id,result:{content:[{type:'text',text:await fs.readFile(target,'utf8')}]}}
      }))}
      if(calls.some(call=>call.name==='glob')){
        discoveryToolMs+=performance.now()-started
        discoveryGlobCalls+=calls.filter(call=>call.name==='glob').length
      }
      return result
    }
  }
  const runPrefetch=async()=>{
    const agent={session:{header:{cwd:prefetchRoot}}}
    const messages=[{role:'user',source:{kind:'user'},content:[{type:'text',text:prefetchPrompt}]}]
    const decision={kind:'enter',messages}
    discoveryToolMs=0;discoveryGlobCalls=0
    const start=performance.now()
    const result=await prefetch(prefetchTools,{agent,messages},decision,null,messages[0])
    const ms=performance.now()-start
    assert.equal(result.messages.length,2,'implicit prefetch did not inject context')
    const injected=result.messages[1].content[0].text
    assert.match(injected,/math\.js/)
    assert.match(injected,/math\.test\.js/)
    const timings=memory(agent).timings??{}
    const discoveryMs=timings.prefetchDiscoveryMs??0
    return {ms,discoveryMs,discoveryToolMs,discoveryGlobCalls,readMs:timings.prefetchReadMs??0,expandMs:timings.prefetchExpandMs??0}
  }
  await runPrefetch()
  const prefetchRows=[]
  for(let i=0;i<iterations;i++)prefetchRows.push(await runPrefetch())
  const round=v=>Math.round(v*100)/100
  console.log(JSON.stringify({scenario:'implicit-prefetch',files:2,extraDirs:20,iterations,report:{
    totalMedianMs:round(median(prefetchRows.map(x=>x.ms))),
    discoveryMedianMs:round(median(prefetchRows.map(x=>x.discoveryMs))),
    discoveryToolMedianMs:round(median(prefetchRows.map(x=>x.discoveryToolMs))),
    discoveryNonToolMedianMs:round(median(prefetchRows.map(x=>Math.max(0,x.discoveryMs-x.discoveryToolMs)))),
    discoveryGlobCalls:median(prefetchRows.map(x=>x.discoveryGlobCalls)),
    readMedianMs:round(median(prefetchRows.map(x=>x.readMs))),
    expandMedianMs:round(median(prefetchRows.map(x=>x.expandMs))),
    samplesMs:prefetchRows.map(x=>round(x.ms))
  }}))
  const {candidateFiles}=await import('./src/manifests/candidates.js')
  await candidateFiles(prefetchRoot)
  const manifestRows=[]
  for(let i=0;i<iterations;i++){
    const start=performance.now()
    const found=await candidateFiles(prefetchRoot)
    manifestRows.push(performance.now()-start)
    assert.equal(found.length,0)
  }
  console.log(JSON.stringify({scenario:'manifest-candidates',files:0,iterations,report:{medianMs:round(median(manifestRows)),samplesMs:manifestRows.map(x=>round(x))}}))
  console.log(JSON.stringify({soak:{iterations,scenarios:scenarios.length+4,ok:true}}))
}
main().catch(err=>{console.error(err);process.exitCode=1})
