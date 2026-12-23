// Central sensitive-file policy.
// A path is blocked only for files that are unambiguously credential stores
// (dotenv files, private keys, SSH identities, well-known credential files).
// Ordinary source/config files such as config/settings.ts or env.js are allowed;
// any secret-looking content is redacted before plugin output is handed to the model.

const foldSlash = /\/+/g
const leadingDotSlash = /^\.\//
const trailingDotSpace = /[. ]+$/u
const normalize = value => String(value ?? '')
  .replaceAll('\\','/')
  .replace(foldSlash,'/')
  .replace(leadingDotSlash,'')
  .split('/')
  .map(part => {
    const base = part.includes(':') ? part.split(':')[0] : part
    return base === '.' || base === '..' ? base : base.replace(trailingDotSpace, '')
  })
  .join('/')
  .toLowerCase()

const templateSuffix = /(?:^|[._-])(?:example|sample|template|dist|schema|defaults?)(?:\.[^.]+)?$/
const templateExtension = /\.(?:example|sample|template|dist)$/
const templateName = base => templateSuffix.test(base) || templateExtension.test(base)

const backupSuffix = /\.(?:bak|backup|old|orig|save|saved|swp|tmp|temp|copy)(?:\d+)?$/i
const stripBackupSuffix = base => {
  let current = base
  while (backupSuffix.test(current)) current = current.replace(backupSuffix, '')
  return current
}

const blockedPathCache = new Map()
export function isBlockedPath(raw) {
  if (typeof raw === 'string' && blockedPathCache.has(raw)) return blockedPathCache.get(raw)
  const path = normalize(raw)
  let blocked = false
  if (path) blocked = blockedPath(path)
  if (typeof raw === 'string') {
    blockedPathCache.set(raw, blocked)
    if (blockedPathCache.size > 512) blockedPathCache.delete(blockedPathCache.keys().next().value)
  }
  return blocked
}
const envFileName = /^env\.(?:local|dev|development|test|prod|production|staging)$/
const keyExtension = /\.(?:pem|key|p12|pfx|jks|keystore|truststore|ppk|kdbx|kdb|gpg|pgp|asc|age|p8)$/
const sshIdentity = /^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.[^.]+)?$/
const sshDirIdentity = /^id_/
const awsCredentials = /(?:^|\/)\.aws\/(?:credentials|config)$/
const dockerKubeConfig = /(?:^|\/)(?:\.docker\/config\.json|\.kube\/config)$/
const gcloudCredentials = /(?:^|\/)application_default_credentials\.json$/
const gcloudDatabase = /(?:^|\/)gcloud\/(?:credentials\.db|access_tokens\.db)$/
const credentialFile = /^\.?(?:credentials?|secrets?|passwords?|api[._-]?keys?|htpasswd|npmrc|pypirc|netrc|git-credentials)(?:\.[^.]+)?$/
const authFile = /^\.?(?:auth|login|token|passwd|shadow)(?:\.(?:json|ya?ml|toml|ini|conf|config|properties|txt|env|xml|cfg|local|dev|prod|production|staging))?$/
const serviceAccountFile = /^(?:.*[-_.])?service[-_]?account(?:[-_.].*)?\.json$/
const terraformState = /\.tfstate(?:\.backup)?$/
function blockedPath(path) {
  const parts = path.split('/')
  const base = parts.at(-1) ?? ''
  if (!base || templateName(base)) return false
  const canonicalBase = stripBackupSuffix(base)
  if (!canonicalBase || templateName(canonicalBase)) return false
  const canonicalPath = [...parts.slice(0, -1), canonicalBase].join('/')
  if (canonicalBase === '.env' || canonicalBase === '.envrc' || canonicalBase.startsWith('.env.') || canonicalBase.endsWith('.env')) return true
  if (envFileName.test(canonicalBase)) return true
  if (keyExtension.test(canonicalBase)) return true
  if (sshIdentity.test(canonicalBase) && !canonicalBase.endsWith('.pub')) return true
  if (parts.includes('.ssh') && sshDirIdentity.test(canonicalBase) && !canonicalBase.endsWith('.pub')) return true
  if (awsCredentials.test(canonicalPath)) return true
  if (dockerKubeConfig.test(canonicalPath)) return true
  if (gcloudCredentials.test(canonicalPath)) return true
  if (gcloudDatabase.test(canonicalPath)) return true
  if (credentialFile.test(canonicalBase)) return true
  if (authFile.test(canonicalBase)) return true
  if (serviceAccountFile.test(canonicalBase)) return true
  if (terraformState.test(canonicalBase)) return true
  return false
}

const placeholderWord = /^(?:null|nil|none|true|false|undefined|\*+|x+|\.\.\.|string|number|boolean|required|optional|changeme|example|dummy|test)$/i
const placeholderTemplate = /^\$\{/
const placeholderAngle = /^<[^>]*>$/
const placeholderEnv = /^(?:process\.env|env\.|os\.environ)/i
const placeholderYour = /^your[_-][\w-]*$/i
const placeholder = value => {
  const v = String(value ?? '').trim()
  return !v || placeholderWord.test(v) ||
    placeholderTemplate.test(v) || placeholderAngle.test(v) || placeholderEnv.test(v) || placeholderYour.test(v)
}

const privateKeyBegin = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/
const privateKeyEnd = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/
const sensitiveFieldPattern = /(?:api[_-]?key|secret(?:[_-]?key)?|token|password|passwd|passphrase|passcode|pwd|private[_-]?key|credentials?|(?:^|[_.-])pass)$/i
const sensitivePassSuffix = /[a-z0-9]Pass$/
const sensitiveField = name => sensitiveFieldPattern.test(name) || sensitivePassSuffix.test(name)
const fieldPattern = /(?<![A-Za-z0-9_.-])["']?([A-Za-z0-9_.-]+)["']?\s*[:=：]\s*(?!=)(?="([^"\n]*)"|'([^'\n]*)'|([^\s,;#}\]]+))/g
const continuedField = /^(?:[{,]\s*)?["']?([A-Za-z0-9_.-]+)["']?\s*:\s*([|>][+-]?)?\s*(?:#.*)?$/
const pageMarkup = /^(?:<path>.*<\/path>|<type>file<\/type>|<\/?content>|\(Showing lines \d+-\d+ of \d+\. Use offset=\d+ to continue\.\)|\(End of file - total \d+ lines\))\s*$/
// Every redaction rule needs at least one of these markers; text without any
// marker can skip the per-line scan entirely.
const secretMarker = /key|secret|token|pass|pwd|cred|eyj|:\/\/|akia|asia|sk-|sk_|xox|glpat-|aiza|ghp_|gho_|ghu_|ghs_|ghr_|authorization|bearer|basic/i
const authorizationSecret = /\bauthorization\s*[:=]\s*(?:bearer|basic|token|digest)\s+(?!\*+|x+|\.\.\.)[^\s,;]{4,}/i
const bearerSecret = /\bbearer\s+(?!\*+|x+|\.\.\.)[A-Za-z0-9._~+/=-]{8,}\b/i
const awsAccessKey = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/
const tokenPrefixSecret = /\b(?:sk-[A-Za-z0-9_-]{16,}|sk_live_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{25,})\b/
const jwtSecret = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/
const credentialUrl = /[a-z][a-z0-9+.-]*:\/\/([^/\s:@]*):([^@\s/]+)@/gi
const lineNumberPrefix = /^\s*\d+: ?/
const lineBreak = /\r?\n/
const lineContent = /[^\r\n]+/g
const quotedStart = /^["']/
const openBracketOnly = /^[{[]$/
const trailingComma = /,$/
const quotedValue = /^(["'])(.*)\1$/
const bracketChars = /[(){}[\]]/

function lineHasSecret(line) {
  if (!secretMarker.test(line)) return false
  if (privateKeyBegin.test(line) || privateKeyEnd.test(line)) return true
  if (authorizationSecret.test(line)) return true
  if (bearerSecret.test(line)) return true
  if (awsAccessKey.test(line)) return true
  if (tokenPrefixSecret.test(line)) return true
  if (jwtSecret.test(line)) return true
  for (const conn of line.matchAll(credentialUrl)) if (!placeholder(conn[2])) return true
  for (const match of line.matchAll(fieldPattern)) {
    if (!sensitiveField(match[1])) continue
    const quoted = match[2] !== undefined || match[3] !== undefined
    const value = match[2] ?? match[3] ?? match[4] ?? ''
    if (!placeholder(value) && value.length >= 4 && (quoted || !bracketChars.test(value))) return true
  }
  return false
}

// Share the same scan for cache eligibility and displayed text. Keep only
// indentation and field mode in page state, never the preceding source text.
function redactLine(line, state) {
  const number = lineNumberPrefix.exec(line)?.[0] ?? ''
  const source = line.slice(number.length)
  const body = source.trimStart()
  const indent = source.length - body.length
  if (!body || (!number && pageMarkup.test(body))) return
  const prefix = line.slice(0, number.length + indent)
  if (body.includes('PRIVATE KEY')) {
    if (privateKeyBegin.test(body)) {
      state.pendingField = undefined
      state.inKey = !privateKeyEnd.test(body)
      state.hasKeyBlock = true
      return prefix + '[私钥已脱敏]'
    }
    if (privateKeyEnd.test(body)) {
      state.inKey = false
      return prefix + '[私钥内容已脱敏]'
    }
  }
  if (state.inKey) return prefix + '[私钥内容已脱敏]'
  const pending = state.pendingField
  if (pending) {
    if (pending.block && indent > pending.indent) return prefix + '[敏感内容已脱敏]'
    if (!pending.block && body.startsWith('#')) return
    state.pendingField = undefined
    if (!pending.block && (indent > pending.indent || quotedStart.test(body))) {
      const value = body.trim().replace(trailingComma, '').replace(quotedValue, '$2')
      if (!placeholder(value) && !openBracketOnly.test(value)) return prefix + '[敏感内容已脱敏]'
    }
  }
  if (body.includes(':')) {
    const field = continuedField.exec(body)
    if (field && sensitiveField(field[1])) state.pendingField = { indent, block: !!field[2] }
  }
  if (lineHasSecret(body)) return prefix + '[敏感内容已脱敏]'
}

export function containsSecretContent(text) {
  const source = String(text ?? '')
  if (!source || !secretMarker.test(source)) return false
  const state = {}
  for (const line of source.split(lineBreak)) if (redactLine(line, state) !== undefined) return true
  return false
}

export function sanitizeContent(text, state) {
  const source = String(text ?? '')
  const tracker = state && typeof state === 'object' ? state : {}
  // An open key block or pending field can redact marker-free lines, so only
  // take the whole-text fast path when the carried page state is clean.
  if (!source || (!tracker.inKey && !tracker.pendingField && !secretMarker.test(source))) return source
  return source.replace(lineContent, line => redactLine(line, tracker) ?? line)
}
