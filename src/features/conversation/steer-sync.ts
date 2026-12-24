import { unwrapQuoteMarkers } from './quote-envelope.ts'

/** Visible text of a message's content: strings as-is, text parts joined.
 *  Mirrors MessageCard's rendering for the shapes user messages actually take. */
function userText(content: unknown): string {
  const unwrapped = unwrapQuoteMarkers(content)
  if (typeof unwrapped === 'string') return unwrapped
  if (Array.isArray(unwrapped)) {
    return unwrapped
      .map((part) => {
        if (typeof part === 'string') return part
        if (typeof part === 'object' && part !== null) {
          const text = (part as { text?: unknown }).text
          return typeof text === 'string' ? text : ''
        }
        return ''
      })
      .join('')
  }
  return ''
}

/** Steer chips the user sent that the fresh snapshot has not landed yet.
 *  A chip clears exactly when its message becomes visible at its real spot,
 *  so pi's internal queue state never leaves a ghost at the bottom. */
export function pendingSteersAfterSnapshot(pending: string[], messages: unknown[]): string[] {
  if (pending.length === 0) return pending
  const landed = new Set(
    messages
      .filter((message) =>
        typeof message === 'object' && message !== null
        && (message as { role?: unknown }).role === 'user'
      )
      .map((message) => {
        const content = message as { content?: unknown; output?: unknown }
        return userText(content.content ?? content.output).trim()
      }),
  )
  const remaining = pending.filter((steer) => !landed.has(steer.trim()))
  return remaining.length === pending.length ? pending : remaining
}
