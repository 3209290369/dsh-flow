import { sanitizeBriefText } from '../../task-brief.js'
import { mode, goal } from './matching.js'
import { checklist } from './checklist.js'

export function summary(agent, s) {
  const { m, task: t } = s
  if (mode(s) === 'light' && !checklist(agent, s).length) return '[dsh-flow] 历史目标（仅供参考）' + JSON.stringify(goal(agent, s))
  const items = checklist(agent, s)
  const open = items.filter(x => x.ready).map(x => x.id)
  const next = t.lastError ? '检查失败原因，调整后复测' : m.pending ? '核对修改并运行相关测试' : open.length ? '核对验收项 ' + open.join('、') : '对照原任务核对剩余事项'
  const unresolved = items.filter(x => !x.accepted)
  const compactItems = unresolved.slice(0, 8).map(item => ({
    id: item.id, label: item.label.slice(0, 96), ...(item.acceptance ? { acceptance: item.acceptance.slice(0, 160) } : {}),
    status: item.status, files: item.files.slice(0, 4), dependsOn: item.dependsOn,
    ...(item.blockedBy?.length ? { blockedBy: item.blockedBy } : {}), ready: item.ready, accepted: item.accepted,
    ...(item.test ? { test: true } : {}), ...(item.coverageRequired ? { coverageStatus: item.coverage.status, minimumCoverage: item.coverage.minimum } : {}),
  }))
  const completed = items.length - unresolved.length
  const pendingFiles = [...new Set(t.outstanding)].slice(-8)
  const brief = sanitizeBriefText(t.brief || goal(agent, s)).slice(0, 360)
  const constraints = (t.constraints ?? []).filter(item => item !== brief && !brief.includes(item))
  const payload = {
    目标: brief,
    ...(constraints.length ? { 关键约束: constraints.slice(0, 4) } : {}),
    ...(t.files?.length ? { 修改文件: t.files.slice(-8) } : {}),
    待验证次数: m.pending,
    ...(pendingFiles.length ? { 待验证文件: pendingFiles } : {}),
    ...(t.lastError ? { 近期失败: t.lastError } : {}),
    ...(completed > 0 ? { 已完成验收项: completed } : {}),
    ...(compactItems.length ? { 验收清单: compactItems } : {}),
    ...(items.length > compactItems.length + completed ? { 其余待验收项: items.length - compactItems.length - completed } : {}),
    ...(items.length || m.pending || t.lastError ? { 建议下一步: next } : {})
  }
  return '[dsh-flow] 任务摘要（仅供继续当前任务参考，以当前请求为准）。' + JSON.stringify(payload)
}