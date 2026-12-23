import { continueInput, returnTaskInput, startsTaskInput, followUpStatus, followUpQuestionTerms, followUpRetryPrefix, shortReadIntent, compareIntent } from '../../multilingual.js'

export const continues = continueInput
const returnTask = returnTaskInput
const startsTask = startsTaskInput

const mentionPatterns = new Map()
export function mentions(input, file) {
  const key = String(file)
  let pattern = mentionPatterns.get(key)
  if (!pattern) {
    pattern = new RegExp('(?:^|[^a-zA-Z0-9_./\\\\-])' + RegExp.escape(key) + '(?![a-zA-Z0-9_./\\\\-])', 'u')
    mentionPatterns.set(key, pattern)
    if (mentionPatterns.size > 512) mentionPatterns.delete(mentionPatterns.keys().next().value)
  }
  return pattern.test(input)
}

const returnPrefix = /^(?:请问[，,\s]*)?(?:请|帮我|麻烦)?(?:回到|切回|返回|恢复|resume\b|vuelve\b|volver\b|regresa\b|regresar\b|reviens\b|revenir\b|retourne\b|retourner\b|zurück\b|gehe zurück\b|volte\b|voltar\b|вернись|вернуться|возвращайся|戻って|돌아가)/iu
const continuePrefix = /^(?:请问[，,\s]*)?(?:请|帮我|麻烦)?(?:继续|continue\b)/iu
const turnPattern = /第\s*(\d+)\s*轮/
const focusSplit = /[：:。！？!?；;\n]/
const leadingPolite = /^请问[，, ]*/
const newProjectIntent = /^(?:现在|接着|然后|再|顺便)?(?:请|帮我)?(?:修复|处理|检查|分析|优化|修改|corrige|arregla|réparer|behebe|corrigir|исправ|修正して|수정해)(?:一下)?(?:另|其他|其它|新项目|nuevo proyecto|otro módulo|nouveau projet|autre module|neues projekt|anderes modul|novo projeto|outro módulo|новый проект|другой модуль|新しいプロジェクト|別のモジュール|새 프로젝트|다른 모듈)/iu
const createTaskIntent = /^(?:现在|接着|然后|再|顺便)?(?:请|帮我)?(?:创建|写一|生成|设计|编写|新建|制作|crear|créer|erstelle|erstellen|criar|создай|作成|만들)/iu
const questionEnd = /[?？]$/
const matchStop = new Set(['回到', '切回', '返回', '继续', '恢复', '之前', '刚才', '前面', '那个', '这个', '一个', '任务', '工作', '话题', '上一', '上个', '前一个', '请用', '帮我', '麻烦', '然后', '最后', '一下', '进度', '结果', '读取', '保存', '验证', '处理', '问题',
  'back', 'to', 'the', 'task', 'previous', 'last', 'earlier', 'resume', 'return', 'continue', 'please', 'go', 'with', 'and', 'from'])

function matchTokens(text) {
  const tokens = new Set()
  for (const m of String(text).matchAll(/[a-zA-Z_][a-zA-Z0-9_.-]{1,60}/g)) {
    const word = m[0].toLowerCase()
    if (word.length >= 2 && !matchStop.has(word)) tokens.add(word)
  }
  for (const m of String(text).matchAll(/[\u3400-\u9fff]+/g)) {
    const chunk = m[0]
    for (let i = 0; i < chunk.length - 1; i++) {
      const bigram = chunk.slice(i, i + 2)
      if (!matchStop.has(bigram)) tokens.add(bigram)
    }
  }
  return tokens
}

function taskMatchScore(tokens, entry) {
  if (!tokens.size) return 0
  const hay = [entry.brief, ...(entry.constraints ?? []),
    ...(entry.plan ?? []).flatMap(item => [item.title, item.acceptance, ...(item.files ?? [])]),
    ...(entry.files ?? [])].filter(Boolean).join(' ').toLowerCase()
  let score = 0
  for (const token of tokens) if (hay.includes(token)) score += token.length >= 3 ? 3 : 1
  return score
}

export function targetIndex(input, s) {
  if (returnTask.test(input)) return s.history.length - 1
  const isReturn = returnPrefix.test(input), isContinue = continuePrefix.test(input)
  if (!isReturn && !isContinue) return -1
  const turn = turnPattern.exec(input)
  if (turn) return s.history.findLastIndex(x => x.task.turn === Number(turn[1]))
  if (s.task.files.some(f => mentions(input, f))) return -1
  const candidates = s.history.filter(x => x.task.files.some(f => mentions(input, f)))
  if (candidates.length === 1) return s.history.indexOf(candidates[0])
  if (isContinue || !isReturn) return -1
  const focus = input.split(focusSplit)[0].slice(0, 160)
  const tokens = matchTokens(focus)
  const scored = s.history.map((item, index) => ({ index, score: taskMatchScore(tokens, item.task) })).filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score)
  if (scored.length >= 1 && scored[0].score >= 2 && (scored.length === 1 || scored[0].score > scored[1].score)) return scored[0].index
  return -1
}

export function followUp(input, s) {
  input = input.replace(leadingPolite, '')
  if (newProjectIntent.test(input)) return false
  if (continues.test(input)) return true
  if (startsTask.test(input) || (!s.task.turn && !s.m.pending)) return false
  if (s.task.files.some(path => mentions(input, path))) return true
  if (shortReadIntent.test(input) || compareIntent.test(input) && input.length < 40) return true
  if (createTaskIntent.test(input)) return false
  if (input.length > 160) return false
  if (followUpStatus.test(input)) return true
  if (questionEnd.test(input) && followUpQuestionTerms.test(input)) return true
  return !!(s.m.pending || s.task.lastError) && followUpRetryPrefix.test(input)
}

export function userText(msg) {
  if (msg?.role !== 'user' || msg.source?.kind !== 'user') return undefined
  const parts = Array.isArray(msg.content) ? msg.content : typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : []
  const text = parts.filter(x => x?.type === 'text' && typeof x.text === 'string').map(x => x.text.trim()).filter(Boolean).join('\n').trim()
  return text || undefined
}

export function mode(s) {
  if (s.m.pending || s.task.lastError || s.task.check || s.context || s.task.files.length || s.task.done.some(x => x !== 'batch_read')) return 'tracked'
  return 'light'
}

export function goal(agent, s) {
  if (s.goal) return s.goal
  if (s.task.brief) return s.goal = s.task.brief
  if (!s.task.turn) return ''
  let turn = 0, fallback
  for (const e of agent.session.snapshotEvents?.() ?? []) {
    if (e.type === 'turn/start') turn = e.data.turn
    if (e.type !== 'user/message') continue
    const msg = e.data.message ?? e.data
    const text = userText(msg)
    if (!text) continue
    if (s.task.messageId && msg.id === s.task.messageId) return s.goal = text.slice(0, 4096)
    if ((e.data.turn ?? turn) === s.task.turn) fallback = text.slice(0, 4096)
  }
  if (fallback) return s.goal = fallback
  return `第 ${s.task.turn} 轮任务`
}