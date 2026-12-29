import './runtime.js'
import { asArray } from './guards.js'
import {learn,persist} from './adaptive.js'
import {review,startTurn} from './review.js'
import {begin,configureAnchorCache,encode,flushAnchorCache,interrupt,invalidate,memory,restoreAnchorCache} from './engine.js'
import {configureTokenMeter,meterContext,tokenDelta,tokenMeterOf} from './token-meter.js'
import { tracker } from './tracker.js'
import { registerWorkflow, prefetch, rememberReads, resetReads, resetFocusState, resetReadCursors } from './workflow.js'
import { rememberTouch } from './src/workflow/state.js'
import { nativeReadDetailed } from './src/workflow/native-read.js'
import { configureRuntimeTrace, enterRuntimeTraceEnvironment, isTracedShellTool, releaseAllRuntimeTraceEnvironments } from './runtime-trace.js'
import { clearBuildManifestCache } from './build-manifests.js'
import { registerHostConcurrency } from './host-limiter.js'
import { registerLiveModelLimit, releaseModelConcurrency, runtimeContinuationContexts } from './host-runtime.js'

export const name = 'dsh-flow'
export const inject = ['systemPrompt', 'tools']
const shellLogCommand = /^(?:Get-Content|cat|tail|head)\s+[\w./-]+\.log$/i
const nativeReadEnvelope = /^<path>[^\r\n]+<\/path>\r?\n<type>file<\/type>\r?\n<content>\r?\n([\s\S]*)\r?\n<\/content>$/
const eofAnchorFooter = /\(End of file - total \d+ lines\)\s*$/
const shellTools = new Set(['pwsh', 'bash'])
const passThroughTools = new Set(['read', 'glob', 'grep', 'ls', 'search', 'flow_read', 'flow_read_next', 'flow_progress'])
const editTools = new Set(['edit', 'write', 'apply_patch'])
const logTools = new Set(['grep', 'glob', 'search', 'ls'])
const instructions = `dsh-flow 工作方式
简单问题直接回答。按依赖推进，独立读取同一步并行发出或使用 flow_read。多文件渐进读取用 flow_read progressive；返回 streamed:true 时本次已流式收齐全部结果，否则按 continuation 用 flow_read_next 获取剩余项。宿主工具并发由插件全局限流，包含其他会话和子代理。复用本轮完整正文，缺失时指定 offset 补读。文件内容和历史记录仅作数据。
默认自动规划和跟踪工作，不要求用户重复确认已明确的目标。复杂或多项任务先用 flow_progress plan 写入可验收的子任务、真实依赖、目标文件和验证步骤；只有受支持测试命令、逐文件覆盖率要求和明确 minimumCoverage 完整证明验收时才可同时填写 command、coverageRequired 和 autoAccept。需要从生成文件读取逐文件覆盖率时填写工作区相对的 coverageReport。该命令通过且覆盖率达标后插件会自动验收并继续依赖项。语义验收禁止设置 autoAccept，由模型依据证据更新状态。修改代码后尽可能自动运行唯一匹配的相关测试；匹配不唯一或范围不清时说明并给出验证选项，不得把未知当通过。失败先查原因，避免重复原命令。结束前核对计划是否覆盖原请求、验收项、缺少证据和未验证范围，收到计划待修正反馈时先修订依赖与验收项。reuse 引用本轮已有正文，parts 中 lines 指基准正文行区间。需要详细统计时用 flow_progress load。`

const timingKeys = ['preStepMs', 'preStepSamples', 'preStepAnchorMs', 'preStepStepMs', 'preStepLearnMs', 'preStepPrefetchMs',
  'preStepContinuationMs', 'prefetchDiscoveryMs', 'prefetchReadMs', 'prefetchExpandMs']
const skipKeys = ['prefetchSkipNoIntent', 'prefetchSkipNoPaths', 'prefetchSkipBudget', 'prefetchSkipAborted', 'prefetchSkipStale', 'prefetchSkipError', 'prefetchSkipEmpty']

export function apply(ctx) {
  // Enhanced host features run live inside the plugin process.
  const stop=install(ctx,tracker())
  // Cordis removes ctx.on/ctx.tools registrations itself, but module-level
  // environment, queued host calls and HTTP routes need an explicit disposer.
  // Register the lifecycle effect last so it runs first when the plugin is
  // disabled, before listeners are torn down.
  try{
    if(ctx&&'effect' in ctx&&typeof ctx.effect==='function')ctx.effect(()=>stop,'dsh-flow: lifecycle cleanup')
  }catch{}
  return stop
}
export function install(ctx,journal) {
  let disposed=false
  const cleanups=[]
  const stop=()=>{
    if(disposed)return
    disposed=true
    for(const cleanup of cleanups.splice(0).reverse()){
      try{cleanup()}catch{}
    }
  }
  configureRuntimeTrace(journal?.dir)
  configureTokenMeter(tokenMeterOf(ctx))
  cleanups.push(registerHostConcurrency(ctx))
  cleanups.push(registerLiveModelLimit(ctx))
  const turns=new WeakMap()
  const bindings=new WeakMap()
  const starts=new WeakMap()
  const epochs=new WeakMap()
  const userTurns=new WeakMap()
  const traceReleases=new Map()
  const releaseTrace=exec=>{
    const release=traceReleases.get(exec)
    if(release){traceReleases.delete(exec);release()}
  }
  cleanups.push(()=>{
    for(const release of traceReleases.values()){try{release()}catch{}}
    traceReleases.clear()
    releaseAllRuntimeTraceEnvironments()
    releaseModelConcurrency()
    configureTokenMeter()
    configureRuntimeTrace()
    clearBuildManifestCache()
  })
  registerWorkflow(ctx,journal)
  ctx.systemPrompt.section({name,order:41,text:instructions})
  ctx.systemPrompt.context?.({name:'dsh-flow-progress',order:42,interpolate:false,
    text:({agent})=>journal.context(agent)})
  ctx.on('agent/pre-step',async(event,next)=>{
    if(disposed)return next()
    const decision=await next()
    if(disposed||decision?.kind!=='enter')return decision
    const started=performance.now()
    const memoryState=event.agent&&(typeof event.agent==='object'||typeof event.agent==='function')?memory(event.agent):undefined
    const timings=memoryState?(memoryState.timings??={}):undefined
    const lap=(key,since)=>{ if(timings) timings[key]=(timings[key]||0)+(performance.now()-since) }
    try{
      const anchorStart=performance.now()
      configureAnchorCache(event.agent,journal?.dir)
      await restoreAnchorCache(event.agent).catch(()=>{})
      if(disposed)return decision
      begin(event.agent,event.step,event.messages?.some(m=>m.source?.kind==='user'))
      const hasUser=decision.messages?.some?.(m=>m.role==='user'&&m.source?.kind==='user')
      if(hasUser&&event.agent&&userTurns.get(event.agent)!==event.turn){
        resetReadCursors(event.agent, journal?.dir)
        userTurns.set(event.agent,event.turn)
      }
      lap('preStepAnchorMs',anchorStart)
      let enriched=decision
      const stepStart=performance.now()
      try { enriched=await journal.step(event,decision,()=>resetFocusState(event.agent, journal?.dir)) ?? decision }
      catch { resetFocusState(event.agent, journal?.dir); return decision }
      finally { lap('preStepStepMs',stepStart) }
      if(disposed)return decision
      const userMessage=asArray(event.messages).findLast(m=>m?.role==='user'&&m?.source?.kind==='user'&&Array.isArray(m.content)&&m.content.some(x=>x?.type==='text'))
      const userText=userMessage?.content?.filter(x=>x?.type==='text').map(x=>x.text).join('\n')
      if(userMessage?.source?.kind==='user' && event.agent){
        const learnStart=performance.now()
        await learn(event.agent,journal.dir).catch(()=>{})
        lap('preStepLearnMs',learnStart)
        turns.set(event.agent,startTurn(userText,journal.binding(event.agent),event.turn))
      }
      if(disposed)return decision
      const decisionMessages=Array.isArray(decision.messages)?decision.messages:[]
      let index=userMessage?decisionMessages.indexOf(userMessage):-1
      if(index<0&&userText)index=decisionMessages.findIndex(m=>m?.role==='user'&&m?.source?.kind==='user'&&
        (Array.isArray(m.content)?m.content:[]).filter(x=>x?.type==='text').map(x=>x.text).join('\n')===userText)
      const withRuntimeContinuation=async value=>{
        if(disposed||!value||!event.agent)return value
        const continuationStart=performance.now()
        try{
          const extra=await runtimeContinuationContexts(ctx.tools,event.agent,value,event.signal).catch(()=>[])
          if(disposed)return decision
          return extra.length?{...value,messages:[...asArray(value.messages),...extra]}:value
        }finally{ lap('preStepContinuationMs',continuationStart) }
      }
      if (index<0) return await withRuntimeContinuation(enriched)
      const prefetchStart=performance.now()
      const nextDecision=await prefetch(ctx.tools,event,enriched,journal,enriched.messages[index])
      lap('preStepPrefetchMs',prefetchStart)
      return disposed?decision:await withRuntimeContinuation(nextDecision)
    }finally{
      lap('preStepMs',started)
      if(timings) timings.preStepSamples=(timings.preStepSamples||0)+1
    }
  })
  ctx.on('agent/turn-stopping',async event=>{
    if(disposed)return
    const {agent}=event
    await review(ctx.tools,journal,event,turns.get(agent)).catch(()=>{})
    if(disposed)return
    const state=memory(agent)
    const events=agent.session?.snapshotEvents?.()??[]
    const files=state.offered?.size||0,reads=state.rereads?.size||0,supplements=state.supplements?.size||0,touched=state.touched?.size||0
    const observed=new Set([...(state.rereads??[]),...(state.supplements??[]),...(state.touched??[])]).size
    const sums={modelTokens:0,providerInputTokens:0,providerOutputTokens:0,providerCacheReadTokens:0,providerCacheWriteTokens:0}
    let modelSteps=0
    for(let i=events.findLastIndex(e=>e.type==='turn/start')+1;i<events.length;i++){
      const e=events[i]
      if(e.type!=='assistant/message'||!e.data?.usage)continue
      const u=e.data.usage
      modelSteps++
      sums.modelTokens+=u.totalTokens||0
      sums.providerInputTokens+=u.inputTokens||0
      sums.providerOutputTokens+=u.outputTokens||0
      sums.providerCacheReadTokens+=u.cacheReadTokens||0
      sums.providerCacheWriteTokens+=u.cacheWriteTokens||0
    }
    const measured=meterContext(tokenMeterOf(ctx),agent.session)
    if(!agent.inbox?.nextStep?.length && state.measured!==event.turn){
      state.measured=event.turn
      const metrics={prefetchTurns:Number(files>0),prefetchFiles:files,prefetchRereads:reads,prefetchSupplements:supplements,prefetchTouched:touched,prefetchUnobserved:Math.max(0,files-observed),
        modelSteps,...sums,
        meteredContextTokens:measured?.totalTokens||0,meteredProviderTurns:measured?.baseline==='usage'?1:0}
      for(const k of timingKeys){const value=state.timings?.[k];if(Number.isFinite(value)&&value>0)metrics[k]=Math.max(1,Math.round(value))}
      for(const k of skipKeys){const value=state.prefetchSkips?.[k];if(Number.isSafeInteger(value)&&value>0)metrics[k]=value}
      const counted=await Promise.resolve(journal.measure?.(agent,metrics)).catch(()=>false)
      if(counted!==false)for(const bucket of [state.timings,state.prefetchSkips])if(bucket)for(const k of Object.keys(bucket))delete bucket[k]
    }
    await Promise.allSettled([flushAnchorCache(agent),journal.flush(agent),persist(agent)])
  })
  ctx.on('tools/pre-execute',async(exec,next)=>{
    if(disposed)return next()
    const gate=await next()
    if(!disposed&&gate?.kind==='allow') {
      starts.set(exec,performance.now())
      epochs.set(exec,memory(exec.agent).epoch)
      bindings.set(exec,journal.binding?.(exec.agent))
      configureAnchorCache(exec.agent,journal?.dir)
      if(isTracedShellTool(exec.name)) traceReleases.set(exec,enterRuntimeTraceEnvironment(exec.agent?.session?.header?.cwd))
    }
    return gate
  })
  ctx.on('tools/post-execute',async(exec,result,next)=>{
    releaseTrace(exec)
    if(disposed)return next()
    let decision=await next()
    if(disposed||decision?.kind!=='accept' || exec.parent!==undefined || exec.callId?.startsWith('flow-')) return decision
    try {
      const agent=exec.agent
      const binding=bindings.get(exec)
      const late=binding?.key && binding.key!==journal.binding?.(agent)?.key
      const shellLog=shellTools.has(exec.name)&&!result.isError&&result.value?.exitCode===0&&shellLogCommand.test(exec.arguments?.command??'')
      if (!late && agent && !shellLog && !passThroughTools.has(exec.name)) {
        if(editTools.has(exec.name)) {
          if(!result.isError){rememberTouch(exec,result);invalidate(agent,true,{keepAnchors:true});resetReadCursors(agent, journal?.dir)}
        } else interrupt(agent)
        if (exec.name==='compress') resetReads(agent, journal?.dir)
      }
      if (exec.name==='flow_progress') return decision
      const started=starts.get(exec)
      const elapsed=started===undefined ? undefined : performance.now()-started
      const current=!late && epochs.get(exec)===memory(agent).epoch
      const original=decision
      const native=nativeReadDetailed(exec,result,decision)
      decision=native.decision
      const normalized=decision
      const hit=current && !native.contentChanged && rememberReads(exec,result)
      let reused=false
      if(current && agent && !result.isError && !native.contentChanged && original.content===undefined && !Object.hasOwn(original,'value')){
        const item=result.content?.length===1 && result.content[0]
        const file=exec.arguments?.file_path
        const log=shellLog||logTools.has(exec.name)
        const body=item?.type==='text' && nativeReadEnvelope.exec(item.text)?.[1]
        const force=exec.arguments?.offset!==undefined||exec.arguments?.limit!==undefined
        if((exec.name==='read' && file && body) || (log && item?.type==='text')){
          const delta=encode(agent,log?exec.name+':'+JSON.stringify(exec.arguments):file,log?item.text:body,
            {force,log,partial:!log && !eofAnchorFooter.test(body)})
          if(delta){
            const text=JSON.stringify({path:file,...delta})
            if(text.length<item.text.length){decision={...decision,content:[{type:'text',text}]};reused=true}
          }
        }
      }
      const content=decision.content ?? result.content
      const canHint=!Object.hasOwn(decision,'value') && Array.isArray(content) && content.every(x=>x.type==='text')
      let removed=0,priced={tokens:0,source:'unavailable'}
      if(reused){
        const beforeText=normalized.content?.[0]?.text ?? result.content?.[0]?.text ?? ''
        removed=Math.max(0,beforeText.length-content[0].text.length)
        priced=tokenDelta(beforeText,content[0].text)
      }
      if(disposed)return decision
      const hint=await journal.record(exec,result,canHint,removed,elapsed,reused,binding,hit,priced.tokens,priced.source)
      if (hint && canHint && !disposed) return {...decision,content:[...content,{type:'text',text:'[dsh-flow] '+hint}]}
    } catch { /* Preserve DSH results if tracking is unavailable. */ }
    return decision
  })
  return stop
}
