import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { digest, emptyState, locked, restore, save } from '../../checkpoint-store.js'
import { hydrateSharedProgress, saveSharedProgress } from '../../progress-store.js'
import { refreshFileHashes, sessionId } from './files.js'
import { createActions } from './actions.js'
import { createRecording } from './recording.js'

const taskSignature = s => JSON.stringify(s.task)

export function tracker(dir = join(homedir(), '.dsh', 'plugin-data', 'dsh-flow')) {
  const sessions = new Map()
  const flushOnly = () => {}
  function withState(agent, action, immediate = false, refresh = false) {
    const id = sessionId(agent)
    if (!id || typeof id !== 'string') return Promise.resolve()
    const path = join(dir, digest(id) + '.auto.json')
    let s = sessions.get(id)
    if (!s) {
      s = { ...emptyState(), busy: 0, queue: Promise.resolve() }
    }
    sessions.delete(id)
    sessions.set(id, s)
    s.busy++
    const run = async () => {
      if (refresh && action !== flushOnly) await refreshFileHashes(agent, s)
      const result = await action(s, path)
      if (immediate || !s.dirty) {
        clearTimeout(s.timer)
        s.timer = null
        if (immediate) {
          const wasDirty = s.dirty
          await save(s, path, dir)
          if (wasDirty && !s.saveError) {
            // Counter-only flushes leave the shared task snapshot unchanged;
            // skip the cross-session merge/write unless task state moved.
            const shared = `${taskSignature(s)}|${s.m.pending}`
            if (shared !== s.sharedSignature) {
              await saveSharedProgress(agent, dir, s).then(() => { s.sharedSignature = shared }).catch(() => {})
            }
          }
        }
      } else if (!s.timer) {
        s.timer = setTimeout(() => withState(agent, flushOnly, true).catch(() => {}), 1000)
      }
      return result
    }
    const job = s.queue.then(async () => {
      if (s.loaded && !immediate) return run()
      if (s.loaded && action === flushOnly && !s.dirty) return
      await mkdir(dir, { recursive: true })
      return locked(path, async () => {
        await restore(s, path)
        if (!s.task.turn && !s.m.calls && !s.m.batches && !s.m.edits && !s.task.brief) await hydrateSharedProgress(s, agent, dir).catch(() => {})
        s.loaded = true
        return run()
      })
    }).finally(() => {
      s.busy--
      if (sessions.size > 128) for (const [key, item] of sessions) if (!item.busy && !item.timer) { sessions.delete(key); break }
    })
    s.queue = job.catch(() => {})
    return job
  }
  const context = { dir, sessions, withState, flushOnly }
  return { dir, ...createActions(context), ...createRecording(context) }
}