import { codeChangeIntent, testIntent, restrictedIntent, dependencyIntent, dependencyRestriction, compareIntent, reportingIntent } from './multilingual.js'

export const taskBriefLimit = 600
export const taskConstraintLimit = 8

const briefPemBlock = /-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g
const briefCodeBlock = /```[\s\S]*?```/g
const briefInlineCode = /`[^`\n]{1,300}`/g
const briefToken = /\b(?:sk|pk|ghp|gho|ghu|github_pat|xox[baprs]|AKIA)[-_A-Za-z0-9]{8,}\b/gi
const briefJwt = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g
const briefEmail = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const briefCredential = /\b(?:(?:[A-Za-z0-9_.-]*[_.-])?pass|(?:[A-Za-z0-9_.-]*)(?:passwords?|passwd|passphrase|passcode|tokens?|secrets?|api[_-]?keys?|credentials?|authorization))\s*[:=：]\s*(?:(?:bearer|basic|token|digest)\s+)?(?:"[^"\r\n]{1,300}"|'[^'\r\n]{1,300}'|[^\s'"，,；;]{3,})/gi
const briefCamelCredential = /(?<![A-Za-z0-9])[A-Za-z0-9_.-]*[a-z0-9]Pass\s*[:=：]\s*(?:(?:bearer|basic|token|digest)\s+)?(?:"[^"\r\n]{1,300}"|'[^'\r\n]{1,300}'|[^\s'"，,；;]{3,})/g
const briefUrl = /\b(?:https?|ftp):\/\/[^\s)）]+/gi
const briefWhitespace = /\s+/g
const sentenceBoundary = /(?<=[。！？!?；;])|(?<=\.)\s+/u

export function sanitizeBriefText(text) {
  return String(text??'')
    .replace(briefPemBlock,' [密钥已脱敏] ')
    .replace(briefCodeBlock,' [代码块] ')
    .replace(briefInlineCode,' [行内代码] ')
    .replace(briefToken,'[密钥已脱敏]')
    .replace(briefJwt,'[令牌已脱敏]')
    .replace(briefEmail,'[邮箱已脱敏]')
    .replace(briefCredential,'[凭据已脱敏]')
    .replace(briefCamelCredential,'[凭据已脱敏]')
    .replace(briefUrl,'[链接已脱敏]')
    .replace(briefWhitespace,' ').trim()
}

const briefSentences = clean => clean
  .split(sentenceBoundary).map(x=>x.trim()).filter(Boolean)

export function deriveTaskBrief(text,max=taskBriefLimit) {
  const clean=sanitizeBriefText(String(text??'').slice(0,12000))
  if(!clean)return ''
  const parts=briefSentences(clean)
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
  const clean=sanitizeBriefText(String(text??'').slice(0,12000))
  return [...new Set(briefSentences(clean)
    .filter(x=>restrictedIntent.test(x)||dependencyRestriction.test(x)||testIntent.test(x))
    .map(x=>x.slice(0,160)))].slice(0,taskConstraintLimit)
}