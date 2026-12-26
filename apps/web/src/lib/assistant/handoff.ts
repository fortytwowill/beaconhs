// A prompt the user submitted in this app, on its way to the assistant. It lives
// in memory only: a link from outside can fill the composer (?q=) but not send.

const EVENT = 'safeops:assistant-prompt'
// Long enough for the navigation to the assistant; an older prompt was abandoned.
const MAX_AGE_MS = 30_000
let pending: { prompt: string; at: number } | null = null

export function handOffAssistantPrompt(prompt: string): void {
  pending = { prompt, at: Date.now() }
  window.dispatchEvent(new Event(EVENT))
}

export function takeAssistantPrompt(): string | null {
  const handedOff = pending
  pending = null
  return handedOff && Date.now() - handedOff.at <= MAX_AGE_MS ? handedOff.prompt : null
}

/** Runs `listener` when a prompt is handed off while the assistant is already open. */
export function onAssistantPrompt(listener: () => void): () => void {
  window.addEventListener(EVENT, listener)
  return () => window.removeEventListener(EVENT, listener)
}
