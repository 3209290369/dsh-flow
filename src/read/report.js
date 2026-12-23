import { asArray } from '../../guards.js'

const lineNumberPrefix = /^(?:\d+):\s?/gm
const pageFooter = /\n?\((?:Showing lines \d+-\d+ of \d+\. Use offset=\d+ to continue\.|End of file - total \d+ lines)\)\s*$/i
const nextOffset = /Use offset=(\d+) to continue/i
const eofFooter = /\(End of file - total \d+ lines\)/i
const contentWrapper = /<content>\r?\n([\s\S]*)\r?\n<\/content>/

const stripReadPage = text => text
  .replace(lineNumberPrefix, '')
  .replace(pageFooter, '')

// Read a workspace text file page by page through the host `read` tool and
// return its full text. Callers inject their own tool bridge; the helper only
// owns the paging, line-number stripping and footer cleanup rules.
export async function readPagedText(call, file, { limit = 200, maxPages = 8 } = {}) {
  const parts = []
  let offset = 1
  for (let page = 0; page < maxPages; page++) {
    const result = await call('read', { file_path: file, offset, limit })
    if (!result || result.isError) return undefined
    const raw = asArray(result.content).filter(item => item?.type === 'text').map(item => item?.text ?? '').join('\n')
    if (!raw) { parts.push(''); break }
    const next = nextOffset.exec(raw)?.[1]
    const eof = eofFooter.test(raw)
    const unwrapped = contentWrapper.exec(raw)?.[1] ?? raw
    parts.push(stripReadPage(unwrapped))
    if (eof || !next || Number(next) <= offset) break
    offset = Number(next)
  }
  return parts.join('\n')
}