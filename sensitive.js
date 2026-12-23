// Central sensitive-file policy.
// A path is blocked only for files that are unambiguously credential stores
// (dotenv files, private keys, SSH identities, well-known credential files).
// Ordinary source/config files such as config/settings.ts or env.js are allowed;
// any secret-looking content is redacted before plugin output is handed to the model.

const normalize = value => String(value ?? '')
  .replaceAll('\\','/')
  .replace(/\/+/g,'/')
  .replace(/^\.\//,'')
  .split('/')
  .map(part => {
    const base = part.includes(':') ? part.split(':')[0] : part
    return base === '.' || base === '..' ? base : base.replace(/[. ]+$/u, '')
  })
  .join('/')
  .toLowerCase()

const templateName = base => /(?:^|[._-])(?:example|sample|template|dist|schema|defaults?)(?:\.[^.]+)?$/.test(base) ||
  /\.(?:example|sample|template|dist)$/.test(base)

const backupSuffix = /\.(?:bak|backup|old|orig|save|saved|swp|tmp|temp|copy)(?:\d+)?$/i
const stripBackupSuffix = base => {
  let current = base
  while (backupSuffix.test(current)) current = current.replace(backupSuffix, '')
  return current
}

export function isBlockedPath(raw) {
  const path = normalize(raw)
  if (!path) return false
  const parts = path.split('/')
  const base = parts.at(-1) ?? ''
  if (!base || templateName(base)) return false
  const canonicalBase = stripBackupSuffix(base)
  if (!canonicalBase || templateName(canonicalBase)) return false
  const canonicalPath = [...parts.slice(0, -1), canonicalBase].join('/')
  if (canonicalBase === '.env' || canonicalBase === '.envrc' || canonicalBase.startsWith('.env.') || canonicalBase.endsWith('.env')) return true
  if (/^env\.(?:local|dev|development|test|prod|production|staging)$/.test(canonicalBase)) return true
  if (/\.(?:pem|key|p12|pfx|jks|keystore|truststore|ppk|kdbx|kdb|gpg|pgp|asc|age|p8)$/.test(canonicalBase)) return true
  if (/^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.[^.]+)?$/.test(canonicalBase) && !canonicalBase.endsWith('.pub')) return true
  if (parts.includes('.ssh') && /^id_/.test(canonicalBase) && !canonicalBase.endsWith('.pub')) return true
  if (/(?:^|\/)\.aws\/(?:credentials|config)$/.test(canonicalPath)) return true
  if (/(?:^|\/)(?:\.docker\/config\.json|\.kube\/config)$/.test(canonicalPath)) return true
  if (/(?:^|\/)application_default_credentials\.json$/.test(canonicalPath)) return true
  if (/(?:^|\/)gcloud\/(?:credentials\.db|access_tokens\.db)$/.test(canonicalPath)) return true
  if (/^\.?(?:credentials?|secrets?|passwords?|api[._-]?keys?|htpasswd|npmrc|pypirc|netrc|git-credentials)(?:\.[^.]+)?$/.test(canonicalBase)) return true
  if (/^\.?(?:auth|login|token|passwd|shadow)(?:\.(?:json|ya?ml|toml|ini|conf|config|properties|txt|env|xml|cfg|local|dev|prod|production|staging))?$/.test(canonicalBase)) return true
  if (/^(?:.*[-_.])?service[-_]?account(?:[-_.].*)?\.json$/.test(canonicalBase)) return true
  if (/\.tfstate(?:\.backup)?$/.test(canonicalBase)) return true
  return false
}

const placeholder = value => {
  const v = String(value ?? '').trim()
  return !v || /^(?:null|nil|none|true|false|undefined|\*+|x+|\.\.\.|string|number|boolean|required|optional|changeme|example|dummy|test)$/i.test(v) ||
    /^\$\{/.test(v) || /^<[^>]*>$/.test(v) || /^(?:process\.env|env\.|os\.environ)/i.test(v) || /^your[_-][\w-]*$/i.test(v)
}

const privateKeyBegin = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/
const privateKeyEnd = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/
const sensitiveField = name => /(?:api[_-]?key|secret(?:[_-]?key)?|token|password|passwd|passphrase|passcode|pwd|private[_-]?key|credentials?|(?:^|[_.-])pass)$/i.test(name) || /[a-z0-9]Pass$/.test(name)
const fieldPattern = /(?<![A-Za-z0-9_.-])["']?([A-Za-z0-9_.-]+)["']?\s*[:=：]\s*(?!=)(?="([^"\n]*)"|'([^'\n]*)'|([^\s,;#}\]]+))/g
const continuedField = /^(?:[{,]\s*)?["']?([A-Za-z0-9_.-]+)["']?\s*:\s*([|>][+-]?)?\s*(?:#.*)?$/
const pageMarkup = /^(?:<path>.*<\/path>|<type>file<\/type>|<\/?content>|\(Showing lines \d+-\d+ of \d+\. Use offset=\d+ to continue\.\)|\(End of file - total \d+ lines\))\s*$/

function lineHasSecret(line) {
  if (privateKeyBegin.test(line) || privateKeyEnd.test(line)) return true
  // Cheap substring gate: every pattern below needs one of these markers.
  const lower = line.toLowerCase()
  if (!lower.includes('key') && !lower.includes('secret') && !lower.includes('token') && !lower.includes('pass') &&
      !lower.includes('pwd') && !lower.includes('cred') && !lower.includes('eyj') && !lower.includes('://') && !lower.includes('akia') && !lower.includes('asia') &&
      !lower.includes('sk-') && !lower.includes('sk_') && !lower.includes('xox') && !lower.includes('glpat-') &&
      !lower.includes('aiza') && !lower.includes('ghp_') && !lower.includes('gho_') && !lower.includes('ghu_') &&
      !lower.includes('ghs_') && !lower.includes('ghr_') && !lower.includes('authorization') && !lower.includes('bearer') && !lower.includes('basic')) return false
  if (/\bauthorization\s*[:=]\s*(?:bearer|basic|token|digest)\s+(?!\*+|x+|\.\.\.)[^\s,;]{4,}/i.test(line)) return true
  if (/\bbearer\s+(?!\*+|x+|\.\.\.)[A-Za-z0-9._~+/=-]{8,}\b/i.test(line)) return true
  if (/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/.test(line)) return true
  if (/\b(?:sk-[A-Za-z0-9_-]{16,}|sk_live_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{25,})\b/.test(line)) return true
  if (/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/.test(line)) return true
  const connPattern = /[a-z][a-z0-9+.-]*:\/\/([^/\s:@]*):([^@\s/]+)@/gi
  for (const conn of line.matchAll(connPattern)) if (!placeholder(conn[2])) return true
  for (const match of line.matchAll(fieldPattern)) {
    if (!sensitiveField(match[1])) continue
    const quoted = match[2] !== undefined || match[3] !== undefined
    const value = match[2] ?? match[3] ?? match[4] ?? ''
    if (!placeholder(value) && value.length >= 4 && (quoted || !/[(){}[\]]/.test(value))) return true
  }
  return false
}

// Share the same scan for cache eligibility and displayed text. Keep only
// indentation and field mode in page state, never the preceding source text.
function redactLine(line, state) {
  const number = /^\s*\d+: ?/.exec(line)?.[0] ?? ''
  const source = line.slice(number.length)
  const body = source.trimStart()
  const indent = source.length - body.length
  if (!body || (!number && pageMarkup.test(body))) return
  const prefix = line.slice(0, number.length + indent)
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
  if (state.inKey) return prefix + '[私钥内容已脱敏]'
  const pending = state.pendingField
  if (pending) {
    if (pending.block && indent > pending.indent) return prefix + '[敏感内容已脱敏]'
    if (!pending.block && body.startsWith('#')) return
    state.pendingField = undefined
    if (!pending.block && (indent > pending.indent || /^["']/.test(body))) {
      const value = body.trim().replace(/,$/, '').replace(/^(["'])(.*)\1$/, '$2')
      if (!placeholder(value) && !/^[{[]$/.test(value)) return prefix + '[敏感内容已脱敏]'
    }
  }
  const field = continuedField.exec(body)
  if (field && sensitiveField(field[1])) state.pendingField = { indent, block: !!field[2] }
  if (lineHasSecret(body)) return prefix + '[敏感内容已脱敏]'
}

export function containsSecretContent(text) {
  const source = String(text ?? '')
  if (!source) return false
  const state = {}
  for (const line of source.split(/\r?\n/)) if (redactLine(line, state) !== undefined) return true
  return false
}

export function sanitizeContent(text, state) {
  const source = String(text ?? '')
  if (!source) return source
  const tracker = state && typeof state === 'object' ? state : {}
  return source.replace(/[^\r\n]+/g, line => redactLine(line, tracker) ?? line)
}
