// Central sensitive-file policy.
// A path is blocked only for files that are unambiguously credential stores
// (dotenv files, private keys, SSH identities, well-known credential files).
// Ordinary source/config files such as config/settings.ts or env.js are allowed;
// any secret-looking content is redacted before plugin output is handed to the model.

const normalize = value => String(value ?? '').replaceAll('\\','/').replace(/^\.\//,'').replace(/\/+/g,'/').toLowerCase()

const templateName = base => /(?:^|[._-])(?:example|sample|template|dist|schema|defaults?)(?:\.[^.]+)?$/.test(base) ||
  /\.(?:example|sample|template|dist)$/.test(base)

export function isBlockedPath(raw) {
  const path = normalize(raw)
  if (!path) return false
  const parts = path.split('/')
  const base = parts.at(-1) ?? ''
  if (!base || templateName(base)) return false
  if (base === '.env' || base === '.envrc' || base.startsWith('.env.') || base.endsWith('.env')) return true
  if (/^env\.(?:local|dev|development|test|prod|production|staging)$/.test(base)) return true
  if (/\.(?:pem|key|p12|pfx|jks|keystore|truststore|ppk|kdbx|kdb|gpg|pgp|age|p8)$/.test(base)) return true
  if (/^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.[^.]+)?$/.test(base) && !base.endsWith('.pub')) return true
  if (parts.includes('.ssh') && /^id_/.test(base)) return true
  if (/(?:^|\/)\.aws\/(?:credentials|config)$/.test(path)) return true
  if (/(?:^|\/)(?:\.docker\/config\.json|\.kube\/config)$/.test(path)) return true
  if (/(?:^|\/)application_default_credentials\.json$/.test(path)) return true
  if (/(?:^|\/)gcloud\/(?:credentials\.db|access_tokens\.db)$/.test(path)) return true
  if (/^\.?(?:credentials?|secrets?|passwords?|api[._-]?keys?|htpasswd|npmrc|pypirc|netrc|git-credentials)(?:\.[^.]+)?$/.test(base)) return true
  if (/^\.?(?:auth|login|token|passwd|shadow)(?:\.(?:json|ya?ml|toml|ini|conf|config|properties|txt|env|xml|cfg|local|dev|prod|production|staging))?$/.test(base)) return true
  if (/^(?:.*[-_.])?service[-_]?account(?:[-_.].*)?\.json$/.test(base)) return true
  if (/\.tfstate(?:\.backup)?$/.test(base)) return true
  return false
}

const placeholder = value => {
  const v = String(value ?? '').trim()
  return !v || /^(?:null|nil|none|true|false|undefined|\*+|x+|\.\.\.|string|number|boolean|required|optional|changeme|example|dummy|test)$/i.test(v) ||
    /^\$\{/.test(v) || /^<[^>]*>$/.test(v) || /^(?:process\.env|env\.|os\.environ)/i.test(v) || /^your[_-][\w-]*$/i.test(v)
}

function lineHasSecret(line) {
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(line)) return true
  if (/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/.test(line)) return true
  if (/\b(?:sk-[A-Za-z0-9_-]{16,}|sk_live_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{25,})\b/.test(line)) return true
  const conn = /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:([^@\s]+)@/i.exec(line)
  if (conn && !placeholder(conn[1])) return true
  const match = /["']?([A-Za-z0-9_.-]*(?:api[_-]?key|apikey|secret(?:[_-]?key)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|password|passwd|pwd|private[_-]?key|client[_-]?secret|aws_secret_access_key|db_password))["']?\s*[:=：]\s*(?!=)(?:"([^"\n]*)"|'([^'\n]*)'|([^\s,;#}\]]+))/i.exec(line)
  if (!match) return false
  const value = match[2] ?? match[3] ?? match[4] ?? ''
  return !placeholder(value) && value.length >= 4 && !/[(){}[\]]/.test(value)
}

export function containsSecretContent(text) {
  const source = String(text ?? '')
  if (!source) return false
  for (const line of source.split(/\r?\n/)) if (lineHasSecret(line)) return true
  return false
}

export function sanitizeContent(text) {
  const source = String(text ?? '')
  if (!source) return source
  let inKey = false
  return source.split(/\r?\n/).map(line => {
    const prefix = /^(\s*(?:\d+:\s*)?)/.exec(line)?.[1] ?? ''
    const body = line.slice(prefix.length)
    if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(body)) {
      inKey = !/-----END [A-Z0-9 ]*PRIVATE KEY-----/.test(body)
      return prefix + '[私钥已脱敏]'
    }
    if (inKey) {
      if (/-----END [A-Z0-9 ]*PRIVATE KEY-----/.test(body)) inKey = false
      return prefix + '[私钥内容已脱敏]'
    }
    return lineHasSecret(body) ? prefix + '[敏感内容已脱敏]' : line
  }).join('\n')
}