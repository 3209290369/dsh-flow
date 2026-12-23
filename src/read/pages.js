import { encode, pathKey } from '../../engine.js'
import { containsSecretContent } from '../../sensitive.js'
import { pagedReads } from './state.js'

export function lastDisplayedLine(text) {
  const body = text.replace(/\n?\((?:Showing lines \d+-\d+ of \d+\. Use offset=\d+ to continue\.|End of file - total \d+ lines)\)\s*$/i, '')
  let last
  for (const match of body.matchAll(/(?:^|\n)(\d+): [^\r\n]*/g)) {
    const line = Number(match[1])
    if (Number.isSafeInteger(line)) last = line
  }
  return last
}

export function collectCompletePageAnchors(agent, rows, epoch) {
  if (!agent) return
  let pages = pagedReads.get(agent)
  if (!pages) pagedReads.set(agent, pages = new Map())
  for (const row of rows) {
    const key = pathKey(row.path)
    if (!row.ok || row.redacted || row.omittedPrefix || typeof row.text !== 'string' || containsSecretContent(row.text)) {
      pages.delete(key); continue
    }
    const body = row.text.replace(/\n?\((?:Showing lines \d+-\d+ of \d+\. Use offset=\d+ to continue\.|End of file - total \d+ lines)\)\s*$/i, '')
    const numbered = [...body.matchAll(/(?:^|\n)(\d+): ([^\r\n]*)/g)]
    if (!numbered.length) { pages.delete(key); continue }
    let entry = pages.get(key)
    if (!entry || entry.epoch !== epoch) entry = { path: row.path, epoch, lines: new Map(), total: undefined, bytes: 0 }
    const pageLines = numbered.map(match => [Number(match[1]), match[2] === undefined ? '' : `${match[1]}: ${match[2]}`])
    let conflict = false
    for (const [line, text] of pageLines) {
      const existing = entry.lines.get(line)
      if (existing !== undefined && existing !== text) { conflict = true; break }
    }
    if (conflict) {
      entry = { path: row.path, epoch, lines: new Map(), total: undefined, bytes: 0 }
      if (pageLines[0][0] !== 1) { pages.delete(key); continue }
    }
    const eofMatch = /\(End of file - total (\d+) lines\)\s*$/.exec(row.text)
    if (eofMatch) {
      const total = Number(eofMatch[1])
      if (entry.total !== undefined && entry.total !== total) { pages.delete(key); continue }
      entry.total = total
    }
    for (const [line, text] of pageLines) {
      if (line < 1 || line > 2000) continue
      if (!entry.lines.has(line)) { entry.lines.set(line, text); entry.bytes += text.length + 1 }
    }
    if (entry.bytes > 64000) { pages.delete(key); continue }
    if (entry.total !== undefined && entry.lines.size >= entry.total) {
      let complete = true
      const lines = []
      for (let line = 1; line <= entry.total; line++) {
        const text = entry.lines.get(line)
        if (text === undefined) { complete = false; break }
        lines.push(text)
      }
      if (complete) {
        encode(agent, entry.path, `${lines.join('\n')}\n(End of file - total ${entry.total} lines)`)
        pages.delete(key)
        continue
      }
    }
    pages.set(key, entry)
  }
  while (pages.size > 8) pages.delete(pages.keys().next().value)
}

// Compare whole numbered lines. Blank separators and the host continuation
// footer describe the page boundaries and are not part of the file.
export function numberedPage(text, offset) {
  const total = /\(End of file - total (\d+) lines\)\s*$/i.exec(text)
  const body = text.replace(/(?:\r?\n)+\((?:Showing lines \d+-\d+ of \d+\. Use offset=\d+ to continue\.|End of file - total \d+ lines)\)\s*$/i, '')
  const lines = body.replace(/(?:\r?\n)+$/, '').split(/\r?\n/)
  if (!lines.every((line, i) => line.startsWith(`${offset + i}: `))) return
  return { lines, total: total ? Number(total[1]) : undefined }
}

export const sameLines = (base, lines, offset) => lines.length + offset - 1 <= base.length &&
  lines.every((line, i) => line === base[offset + i - 1])