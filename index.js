import { createHash } from 'node:crypto'
import { registerWorkflow, prefetch, rememberReads, nativeRead } from './workflow.js'

export const name = 'dsh-flow'
export const inject = ['systemPrompt', 'tools']
const instructions = `dsh-flow 工作方式
简单问题直接回答。执行任务先定验收条件，按依赖推进，独立查询并行。已给出文件路径时直接读取，多文件用 flow_read，仅路径不明或找不到时搜索，截断时用 read 补读。
长任务用 flow_progress 保存目标、已验证进度和下一步。继续时加载并核对，完成后清除。失败先定位原因再复测。交付时说明结果、证据和未验证项。`

export function apply(ctx) {
  registerWorkflow(ctx)
  ctx.on('agent/pre-step', async (event, next) => {
    const decision = await next()
    return prefetch(ctx.tools, event, decision)
  })
  ctx.systemPrompt.section({ name, order: 41, text: instructions })
  const sessions = new Map()
  ctx.on('tools/post-execute', async (exec, result, next) => {
    let decision = await next()
    try {
      if (decision?.kind === 'accept') {
        rememberReads(exec,result)
        decision = nativeRead(exec,result,decision)
      }
      const id = exec.agent?.session?.header?.id
      if (!id || exec.parent !== undefined || decision?.kind !== 'accept' ||
          Object.hasOwn(decision, 'value')) return decision
      const now = Date.now()
      const last = sessions.get(id)
      const state = last && now - last.time < 120000 ? last : { reads: 0 }
      state.time = now
      sessions.delete(id)
      sessions.set(id, state)
      if (sessions.size > 128) sessions.delete(sessions.keys().next().value)
      const content = decision.content ?? result.content
      if (!Array.isArray(content) || !content.every(x => x.type === 'text')) return decision
      const read = ['read', 'glob', 'grep', 'ls', 'search'].includes(exec.name)
      const failed = result.isError === true
      let hint
      if (read || failed) {
        const key = createHash('sha256').update(JSON.stringify(
          [exec.name, exec.arguments, failed, content]
        )).digest('hex')
        state.streak = state.key === key ? state.streak + 1 : 1
        state.key = key
        state.reads = failed ? 0 : state.reads + 1
        if (failed && state.streak === 2) hint = '同一操作连续两次返回相同错误。检查前置条件或换一种验证方法。'
        else if (state.streak === 3 && read && !failed) hint = '连续三次读取结果相同。复用已有内容，按需缩小查询范围。'
        else if (state.reads === 8) hint = '已连续查询八次。对照验收条件，只补齐仍缺的证据。'
      } else {
        state.key = null
        state.reads = 0
        if (['write', 'edit', 'apply_patch'].includes(exec.name) && !state.reminded) {
          state.reminded = true
          hint = '完成本批修改后，针对原始需求验证实际效果，记录无法验证的部分。'
        }
        if (['bash', 'pwsh', 'work_verify'].includes(exec.name)) state.reminded = false
      }
      if (hint) return { ...decision, content: [...content, { type: 'text', text: `[dsh-flow] ${hint}` }] }
    } catch { /* An unsupported result must pass through unchanged. */ }
    return decision
  })
}
