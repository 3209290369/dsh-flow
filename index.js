import { tracker } from './tracker.js'
import { registerWorkflow, prefetch, rememberReads, nativeRead } from './workflow.js'

export const name = 'dsh-flow'
export const inject = ['systemPrompt', 'tools']
const instructions = `dsh-flow 工作方式
简单问题直接回答。执行任务先定验收条件，按依赖推进。独立读取在同一步并行发出或使用 flow_read。已有完整正文时避免重复读取。
自动记录操作状态。需要保留具体目标和下一步时可用 flow_progress。失败先定位原因再复测。交付说明结果、证据和未验证项。`

export function apply(ctx) { install(ctx,tracker()) }
export function install(ctx, journal) {
  registerWorkflow(ctx,journal)
  ctx.systemPrompt.section({ name, order:41, text:instructions })
  ctx.on('agent/pre-step',async(event,next)=>{
    const decision=await next()
    if (decision?.kind!=='enter') return decision
    const enriched=await prefetch(ctx.tools,event,decision,journal)
    try { return await journal.step(event,enriched) ?? enriched } catch { return enriched }
  })
  ctx.on('tools/post-execute',async(exec,result,next)=>{
    let decision=await next()
    if (decision?.kind!=='accept' || exec.parent!==undefined || exec.callId?.startsWith('flow-') || exec.name==='flow_progress') return decision
    try {
      rememberReads(exec,result)
      const original=decision
      decision=nativeRead(exec,result,decision)
      const content=decision.content ?? result.content
      const canHint=!Object.hasOwn(decision,'value') && Array.isArray(content) && content.every(x=>x.type==='text')
      const removed=original===decision ? 0 : Math.max(0,result.content[0].text.length-content[0].text.length)
      const hint=await journal.record(exec,result,canHint,removed)
      if (hint && canHint) return {...decision,content:[...content,{type:'text',text:hint.startsWith('[dsh-flow]')?hint:'[dsh-flow] '+hint}]}
    } catch { /* Preserve DSH results if tracking is unavailable. */ }
    return decision
  })
}
