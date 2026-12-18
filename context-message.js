import { randomUUID } from 'node:crypto'

/**
 * Build a model-visible, UI-collapsible context injection message.
 * DSH renders user-role messages whose source.kind is not "user" as a
 * ContextInjectionRow instead of a user bubble, while still sending their
 * content to the model. kind/form/summary are merge-extensible source fields.
 */
export function contextMessage(text, summary = '已注入 dsh-flow 上下文') {
  const clean = String(summary).replace(/\s+/g, ' ').trim().slice(0, 120) || '已注入 dsh-flow 上下文'
  return {
    id: randomUUID(),
    role: 'user',
    source: { kind: 'dsh-flow', form: 'notice', summary: clean },
    content: [{ type: 'text', text }],
  }
}