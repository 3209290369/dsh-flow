import { sections } from './sections.js'

const numberedLine = /(?:^|\n)(\d+): /g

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
        const original = row.text
        if (start + cap < original.length) {
          let end = start + cap
          let visible = original.slice(start, end)
          let lastCompleteLine = visible.lastIndexOf('\n')
          // Never cut inside the first numbered line: extend to its newline so
          // continuation resumes from the next line without losing text. Keep
          // the extension bounded so one huge minified line cannot blow the
          // context budget; in that case mark the line as truncated instead.
          if (lastCompleteLine < 0) {
            const nextBreak = original.indexOf('\n', end)
            const extendLimit = Math.min(5000, Math.max(1200, cap))
            if (nextBreak >= 0 && nextBreak - start <= extendLimit) {
              visible = original.slice(start, nextBreak)
              lastCompleteLine = visible.length
            } else if (/^\d+: /.test(original.slice(start, end))) row.partialLine = true
          }
          if (lastCompleteLine >= 0) {
            const complete = visible.slice(0, lastCompleteLine)
            let lastMatch
            for (const match of complete.matchAll(numberedLine)) lastMatch = match[1]
            const lastLine = lastMatch === undefined ? NaN : Number(lastMatch)
            if (Number.isSafeInteger(lastLine)) {
              row.resumeLine = lastLine + 1
              row.text = complete
            } else row.text = complete || visible
          } else row.text = visible
          row.clipped = row.text.length < original.length || start > 0
        } else {
          row.text = original.slice(start)
          row.clipped = start > 0
        }
      }
      break
    }
    for (const r of short) left -= r.text.length
    active = active.filter(r => r.text.length > share)
  }
}