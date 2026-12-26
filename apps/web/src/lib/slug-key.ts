// The lookbehinds keep trimming linear: a bare /-+$/ rescans a long run of
// separators from every position, which stalls the server on crafted input.
const EDGES = { '-': /^-+|(?<!-)-+$/g, _: /^_+|(?<!_)_+$/g }

/**
 * Keeps lowercase letters, digits, `_` and `-`, joins words with `separator`
 * and trims it from both ends. Callers apply their own length cap.
 */
export function slugifyKey(value: string, separator: '-' | '_'): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_\-\s]/g, '')
    .replace(/\s+/g, separator)
    .replace(EDGES[separator], '')
}
