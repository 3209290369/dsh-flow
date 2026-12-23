import { createHash } from 'node:crypto'

export const hash = text => createHash('sha256').update(text).digest('hex')