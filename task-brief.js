import { codeChangeIntent, testIntent, restrictedIntent, dependencyIntent, dependencyRestriction, compareIntent, reportingIntent } from './multilingual.js'

export const taskBriefLimit = 600
export const taskConstraintLimit = 8

export function sanitizeBriefText(text) {
  return String(text??'')
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g,' [密钥已脱敏] ')
    .replace(/```[\s\S]*?```/g,' [代码块] ')
    .replace(/`[^`\n]{1,300}`/g,' [行内代码] ')
    .replace(/\b(?:sk|pk|ghp|gho|ghu|github_pat|xox[baprs]|AKIA)[-_A-Za-z0-9]{8,}\b/gi,'[密钥已脱敏]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,'[令牌已脱敏]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,'[邮箱已脱敏]')
    .replace(/\b(?:(?:[A-Za-z0-9_.-]*[_.-])?pass|(?:[A-Za-z0-9_.-]*)(?:passwords?|passwd|passphrase|passcode|tokens?|secrets?|api[_-]?keys?|credentials?|authorization))\s*[:=：]\s*(?:(?:bearer|basic|token|digest)\s+)?(?:"[^"\r\n]{1,300}"|'[^'\r\n]{1,300}'|[^\s'"，,；;]{3,})/gi,'[凭据已脱敏]')
    .replace(/(?<![A-Za-z0-9])[A-Za-z0-9_.-]*[a-z0-9]Pass\s*[:=：]\s*(?:(?:bearer|basic|token|digest)\s+)?(?:"[^"\r\n]{1,300}"|'[^'\r\n]{1,300}'|[^\s'"，,；;]{3,})/g,'[凭据已脱敏]')
    .replace(/\b(?:https?|ftp):\/\/[^\s)）]+/gi,'[链接已脱敏]')
    .replace(/\s+/g,' ').trim()
}

const briefSentences = text => sanitizeBriefText(String(text??'').slice(0,12000))
  .split(/(?<=[。！？!?；;])|(?<=\.)\s+/u).map(x=>x.trim()).filter(Boolean)

export function deriveTaskBrief(text,max=taskBriefLimit) {
  const clean=sanitizeBriefText(String(text??'').slice(0,12000))
  if(!clean)return ''
  const parts=briefSentences(text)
  const priority=parts.filter(x=>codeChangeIntent.test(x)||testIntent.test(x)||restrictedIntent.test(x)||dependencyIntent.test(x)||compareIntent.test(x)||reportingIntent.test(x))
  let out=''
  for(const part of [...new Set([parts[0],...priority])].filter(Boolean)){
    const next=out?out+' '+part:part
    if(next.length>max)break
    out=next
  }
  return (out||clean).slice(0,max)
}

export function deriveTaskConstraints(text) {
  return [...new Set(briefSentences(text)
    .filter(x=>restrictedIntent.test(x)||dependencyRestriction.test(x)||testIntent.test(x))
    .map(x=>x.slice(0,160)))].slice(0,taskConstraintLimit)
}