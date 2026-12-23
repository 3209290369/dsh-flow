import { sections } from './sections.js'

export function allocate(rows, budget, focus) {
  let active = rows.filter(r => typeof r.text === 'string'), left = Number.isFinite(budget) ? Math.max(0, Math.floor(budget)) : 0
  while (active.length) {
    const share = Math.min(5000, Math.floor(left / active.length))
    const short = active.filter(r => r.text.length <= share)
    if (!short.length) {
      for (const row of active) {
        const cap = share + Number(share < 5000 && left > share * active.length)
        left -= cap - share
        const lines = row.text.split('\n')
        let start = 0
        if (focus && cap > 128) {
          const hit = sections(row.text).find(b => b.name === focus)?.start ?? lines.findIndex(line => line.includes(focus))
          if (hit > 0) start = Math.max(0, lines.slice(0, hit).join('\n').length + 1 - Math.floor(cap / 4))
        }
        if (start) { row.startChar = start; row.omittedPrefix = true }
        const truncated = start + cap < row.text.length
        if (truncated) {
          const visible = row.text.slice(start, start + cap)
          const lastCompleteLine = visible.lastIndexOf('\n')
          const complete = lastCompleteLine < 0 ? '' : visible.slice(0, lastCompleteLine)
          const numberedLines = [...complete.matchAll(/(?:^|\n)(\d+): /g)]
          if (numberedLines.length) {
            const lastLine = Number(numberedLines.at(-1)[1])
            if (Number.isSafeInteger(lastLine)) {
              row.resumeLine = lastLine + 1
              row.text = complete
            } else {
              row.text = complete || visible
              row.lineTruncated = true
            }
          } else {
            row.text = visible
            row.lineTruncated = true
          }
        } else if (start) row.text = row.text.slice(start)
        if (start || truncated) row.clipped = true
      }
      break
    }
    for (const r of short) left -= r.text.length
    active = active.filter(r => r.text.length > share)
  }
}