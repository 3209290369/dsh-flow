import { digest } from '../../checkpoint-store.js'
import { namedFiles } from '../../plan-audit.js'
import { reportingIntent, testIntent, codeChangeIntent, testLabelIntent } from '../../multilingual.js'
import { goal, mentions } from './matching.js'

const actionWords = '完成|添加|增加|实现|检查|验证|执行|运行|修复|修改|优化|测试|更新|complete|add|implement|check|verify|execute|run|fix|modify|update|optimi[sz]e|test|completar|añadir|agregar|implementar|verificar|ejecutar|corregir|modificar|actualizar|probar|terminer|ajouter|implémenter|vérifier|exécuter|corriger|modifier|mettre à jour|optimiser|tester|abschließen|hinzufügen|implementieren|prüfen|ausführen|korrigieren|ändern|aktualisieren|optimieren|testen|concluir|adicionar|executar|otimizar|testar|завершить|добавить|реализовать|проверить|выполнить|исправить|изменить|обновить|оптимизировать|тестировать|完了|追加|実装|確認|実行|修正|変更|更新|最適化|テスト|완료|추가|구현|확인|실행|수정|변경|업데이트|최적화|테스트'
const connector = '(?<![\\p{L}\\p{N}_])(?:and|then|et|puis|und|dann|y|e|и|затем|そして|次に|그리고|및)(?![\\p{L}\\p{N}_])'
const chunkSplit = new RegExp(`(?:[、；;\\n]|[,，。.](?=\\s*(?:${actionWords}))|(?=然后|接着|再完成)|并且|并(?=${actionWords})|以及|和(?=\\s*[\\w\\u4e00-\\u9fff])|${connector})`, 'iu')
const reportingChunk = /^(?:然后|接着)?(?:修复|修改|完成)?后?(?:请|直接|只需|仅需|只)?(?:报告|说明|总结|告诉我|汇报)(?:修改|改动|结果|变更|情况|即可|[。！])*$/u
const reportingSuffix = /[，,。；;]\s*(?:修复后|测试后)?\s*(?:直接|只需|仅需)?\s*(?:报告|说明|总结|告诉我|汇报)(?:修改|改动|结果|变更|情况)?[^，,。；;]*$/u
const englishReportingSuffix = /(?:[,，。;；]\s*)?(?:and\s+)?(?:report|summarize|summarise|tell me|informe|resumen|rapport|bericht|relatório|отч[её]т|まとめ|요약)(?:\s+[\p{L}\d_-]+){0,8}[.!。！]?$/iu
const chunkLead = /^[，,\s\d.）)]+/
const testFilePattern = /\.(?:test|spec)\./i
const explicitDependency = /(?:依赖|完成第|after\s+|depende de|après|nach|após|после|依存|후)\s*(\d+)/gi
const sequentialDependency = /^(?:然后|接着|再完成|then|puis|dann|luego|depois|затем|そして|次に|그리고)/i
const inferredLabels = new Map([
  ['登录', 'login'], ['注册', 'register'], ['找回密码', 'reset'], ['首页', 'home'],
  ['iniciar sesión', 'login'], ['registro', 'register'], ['restablecer', 'reset'], ['inicio', 'home'],
  ['connexion', 'login'], ['inscription', 'register'], ['réinitialiser', 'reset'], ['accueil', 'home'],
  ['anmeldung', 'login'], ['registrierung', 'register'], ['zurücksetzen', 'reset'], ['startseite', 'home'],
  ['entrar', 'login'], ['cadastro', 'register'], ['redefinir', 'reset'], ['início', 'home'],
  ['вход', 'login'], ['регистрац', 'register'], ['сброс', 'reset'], ['главн', 'home'],
  ['ログイン', 'login'], ['登録', 'register'], ['リセット', 'reset'], ['ホーム', 'home'],
  ['로그인', 'login'], ['회원가입', 'register'], ['재설정', 'reset'], ['홈', 'home']
])

export function checklist(agent, s) {
  const text = goal(agent, s), t = s.task
  if (!text) return []
  if (Array.isArray(t.plan) && t.plan.length) {
    const items = t.plan.map((item, i) => {
      const record = t.items?.find(r => r.key === item.key)
      const files = [...new Set([...(item.files ?? []), ...(record?.files ?? [])])]
      const proof = (t.evidence ?? []).filter(e => files.includes(e.file))
      const coverageRows = files.map(file => t.coverage?.find(row => row.file === file)).filter(Boolean)
      const coverageComplete = files.length > 0 && coverageRows.length === files.length
      const coverageMet = coverageComplete && (item.minimumCoverage === undefined || coverageRows.every(row => row.linePercent !== null && row.linePercent >= item.minimumCoverage))
      const accepted = !!(item.acceptance && record?.status === 'accepted' && files.length &&
        (item.test
          ? files.every(f => t.checked?.includes(f) && !t.outstanding.includes(f))
          : files.every(f => ((t.files ?? []).includes(f) || t.checked?.includes(f) || (record?.files ?? []).includes(f)) && !t.outstanding.includes(f))) &&
        (!item.coverageRequired || coverageMet))
      const status = accepted ? (item.test ? '已核对并有测试记录' : '已验收')
        : record?.status === 'blocked' ? '受阻' : record?.status === 'active' ? '进行中'
        : files.some(f => t.outstanding.includes(f)) ? '已修改，待验证'
        : item.coverageRequired && !coverageMet ? '覆盖率证据不足' : '待核对'
      const coverageStatus = item.coverageRequired ? (coverageMet ? 'met' : coverageComplete ? 'below-threshold' : 'not-measured')
        : coverageComplete ? 'measured' : 'not-requested'
      return {
        id: i + 1, label: item.title, acceptance: item.acceptance, command: item.command, testReport: item.testReport,
        autoAccept: !!item.autoAccept, coverageReport: item.coverageReport, dependsOn: item.dependsOn, status,
        test: item.test, coverageRequired: item.coverageRequired,
        coverage: { status: coverageStatus, minimum: item.minimumCoverage, files: coverageRows },
        source: 'plan', accepted, evidence: proof, files
      }
    })
    return applyDependencies(items)
  }
  const normalized = text
    .replace(reportingSuffix, '')
    .replace(englishReportingSuffix, '')
  const chunks = normalized.split(chunkSplit)
    .map(x => x.replace(chunkLead, '').trim()).filter(x => x && !(reportingIntent.test(x) && x.length < 80) && !reportingChunk.test(x))
  if (chunks.length < 2 || (!codeChangeIntent.test(text) && !testIntent.test(text))) return []
  const evidence = [...new Set([...t.files, ...t.outstanding, ...(t.checked ?? [])])]
  const items = chunks.slice(0, 32).map((label, i) => {
    const test = testLabelIntent.test(label) && !testFilePattern.test(label)
    const explicit = [...label.matchAll(explicitDependency)].map(m => Number(m[1])).filter(n => n > 0 && n <= i)
    const dependsOn = explicit.length ? explicit : test || sequentialDependency.test(label) ? Array.from({ length: i }, (_, j) => j + 1) : []
    const files = evidence.filter(f => mentions(label, f))
    const related = evidence.filter(f => {
      const lower = f.toLowerCase()
      for (const [k, v] of inferredLabels) if (label.includes(k) && lower.includes(v)) return true
      return false
    })
    const status = test ? (t.check === 'failed' ? '失败' : t.check === 'passed' ? (s.m.pending || t.scope !== 'suite' ? '通过，范围待核对' : '套件通过') : '待执行') :
      files.some(f => t.outstanding.includes(f)) ? '已修改，待验证' : files.length && files.every(f => t.checked?.includes(f)) ? '有关联测试，待验收' : related.length ? '可能相关，待核对' : '待核对'
    const taskFiles = files.length ? files : test ? (t.evidence ?? []).map(e => e.file) : related
    const key = digest([i + 1, label.slice(0, 140)].join('|'))
    const record = t.items?.find(r => r.key === key)
    const links = [...new Set([...taskFiles, ...(record?.files ?? [])])]
    const proof = (t.evidence ?? []).filter(e => links.includes(e.file))
    const supported = record && links.length && namedFiles(label).every(f => links.includes(f)) && links.every(f => t.checked?.includes(f) && !t.outstanding.includes(f))
    const testProof = test && t.check === 'passed' && !s.m.pending &&
      (t.scope === 'suite' || (t.scope === 'partial' && proof.length > 0 && links.every(f => t.checked?.includes(f) && !t.outstanding.includes(f))))
    const accepted = test ? !!testProof : !!(supported && record.status === 'accepted')
    return { id: i + 1, label: label.slice(0, 140), acceptance: '', source: 'inferred', dependsOn, status: accepted && !test ? '已核对并有测试记录' : record?.status === 'blocked' ? '受阻' : record?.status === 'active' ? '进行中' : status, test, coverageRequired: false, coverage: { status: 'unknown', files: [] }, accepted, evidence: proof, files: links }
  })
  return applyDependencies(items)
}

// Dependencies only reference earlier items. Apply their effective state in
// order so invalidating a prerequisite also blocks indirect dependents.
function applyDependencies(items) {
  for (const item of items) {
    item.blockedBy = item.dependsOn.filter(id => !items[id - 1]?.accepted)
    if (item.blockedBy.length && item.accepted) { item.accepted = false; item.status = '等待前置项验收' }
    if (!item.blockedBy.length && item.status === '受阻') item.status = '待核对'
    item.ready = !item.blockedBy.length && !item.accepted
  }
  return items
}
