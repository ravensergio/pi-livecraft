import { open, stat } from 'node:fs/promises'
import { isObject } from '../shared/is-object.ts'
import type { JsonObject } from '../shared/types.ts'

/** Incremental reader for pi's append-only session files.
 *  Everything before the stored offset can never change (pi only appends),
 *  so each call parses just the bytes added since the last one: a mid-turn
 *  refresh costs the new kilobytes, not the whole 29 MB. A torn trailing line
 *  (reading while pi is mid-append) is left for the next call. */
interface TailState {
  offset: number
  entries: JsonObject[]
}

export interface SessionTail {
  entries: JsonObject[]
  /** Pi's own resume rule: the active leaf is the last persisted entry. */
  leafId: string | null
}

const tails = new Map<string, TailState>()

export async function readSessionTail(path: string): Promise<SessionTail> {
  let state = tails.get(path) ?? { offset: 0, entries: [] }
  let size: number
  try {
    size = (await stat(path)).size
  } catch {
    tails.delete(path)
    return { entries: [], leafId: null }
  }
  // Smaller than our mark: replaced or truncated — re-read from the start.
  if (size < state.offset) state = { offset: 0, entries: [] }
  if (size > state.offset) {
    const handle = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(size - state.offset)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, state.offset)
      const text = buffer.subarray(0, bytesRead).toString('utf8')
      const lastNewline = text.lastIndexOf('\n')
      if (lastNewline !== -1) {
        for (const line of text.slice(0, lastNewline).split('\n')) {
          const trimmed = line.trim()
          if (!trimmed) continue
          try {
            const entry: unknown = JSON.parse(trimmed)
            if (isObject(entry) && entry.type !== 'session' && typeof entry.id === 'string')
              state.entries.push(entry)
          } catch {
            // A complete but unparseable line is not ours to repair: skip it.
          }
        }
        state.offset += Buffer.byteLength(text.slice(0, lastNewline + 1))
      }
    } finally {
      await handle.close()
    }
  }
  tails.set(path, state)
  const last = state.entries[state.entries.length - 1]
  return { entries: state.entries, leafId: typeof last?.id === 'string' ? last.id : null }
}

/** Forgets the cached head of a session file that closed or moved away. */
export function dropSessionTail(path: string | null): void {
  if (path !== null) tails.delete(path)
}
