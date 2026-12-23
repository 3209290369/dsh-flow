import { homedir } from 'node:os'
import { join } from 'node:path'
import { loadNote, saveNote, clearNotes, clearSharedTask } from '../../progress-store.js'
import { tracker } from '../../tracker.js'

export async function progress({ action, note, taskId, scope = 'session' }, exec, dir = join(homedir(), '.dsh', 'plugin-data', 'dsh-flow'), meta = {}) {
  const id = exec.agent?.session?.header?.id
  if (typeof id !== 'string' || !id) throw Error('当前会话缺少标识，无法访问进度。')
  if (action === 'load') {
    try {
      if (taskId) {
        const found = await loadNote(exec.agent, dir, taskId, { taskBrief: meta.taskBrief })
        return found ? JSON.stringify(found) : '当前任务没有保存备注。'
      }
      const saved = await loadNote(exec.agent, dir)
      return saved ? JSON.stringify(saved) : '当前会话没有保存进度。'
    }
    catch (err) { throw err }
  }
  if (action === 'clear') {
    if (!['task', 'session', 'workspace'].includes(scope)) throw Error('clear 的 scope 必须是 task、session 或 workspace。')
    if (scope === 'task' && taskId) {
      await clearSharedTask(exec.agent, dir, taskId)
      await clearNotes(exec.agent, dir, { scope, taskId })
    } else {
      // The public tool accepts a scope, not a task id. Resolve the active
      // task from the same checkpoint as an installed journal would use.
      await tracker(dir).clear(exec.agent, scope)
    }
    return scope === 'workspace' ? '当前工作区的任务进度和备注已清除。' :
      scope === 'task' ? '当前任务的进度和备注已清除。' : '当前会话进度已清除，工作区共享任务仍保留。'
  }
  if (action !== 'save' || typeof note !== 'string' || !note.trim() || note.length > 1500)
    throw Error('save 需要 1–1500 字符的进度摘要。')
  await saveNote(exec.agent, dir, { note, taskId, taskBrief: meta.taskBrief }, exec.signal)
  return '已保存当前工作区任务进度，可在同一工作区的新会话中恢复。'
}
