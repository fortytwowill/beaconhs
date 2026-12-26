import { createHash } from 'node:crypto'

export type SourceRow = Record<string, unknown>

function scalar(value: unknown): string {
  if (value == null) return ''
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

export function getPath(row: unknown, path: string | undefined | null): unknown {
  if (!path) return undefined
  let cur = row
  for (const part of path
    .split('.')
    .map((p) => p.trim())
    .filter(Boolean)) {
    if (cur == null || typeof cur !== 'object') return undefined
    const key = part.match(/^\[(\d+)\]$/)?.[1] ?? part
    cur = (cur as Record<string, unknown>)[key]
  }
  return cur
}

function titleCase(value: string): string {
  return value.toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase())
}

function dateOnly(value: string): string {
  return datePart(value) ?? value.trim()
}

// --- Shared connector field helpers ----------------------------------------
// Every native connector (database, http-json, csv) plus netsuite/nango needs
// the same canonical-field coercions; they live here so there is exactly one
// implementation of each.

/** Normalize a source date string to YYYY-MM-DD; null when unparseable. */
export function datePart(v: string | null): string | null {
  if (!v) return null
  const s = v.trim()
  const iso = s.match(/^(\d{4}-\d{2}-\d{2})/)
  if (iso) return iso[1] ?? null
  const mdy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/)
  if (mdy) return `${mdy[3]}-${(mdy[1] ?? '').padStart(2, '0')}-${(mdy[2] ?? '').padStart(2, '0')}`
  const t = Date.parse(s)
  return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 10)
}

/** Finite number or null. */
export function numPart(v: string | null): number | null {
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** Split "Last, First" or "First Last" into first/last. */
export function splitName(full: string | null): { first: string; last: string } {
  const s = String(full ?? '').trim()
  if (!s) return { first: '', last: '' }
  if (s.includes(',')) {
    const [last, first] = s.split(',', 2)
    return { first: (first ?? '').trim(), last: (last ?? '').trim() }
  }
  const parts = s.split(/\s+/)
  return {
    first: parts.slice(0, -1).join(' ') || (parts[0] ?? ''),
    last: parts.length > 1 ? (parts[parts.length - 1] ?? '') : '',
  }
}

/** Canonical org-unit level or undefined when the source value is unmapped. */
export function orgLevel(v: string | null): 'customer' | 'project' | 'site' | 'area' | undefined {
  const s = String(v ?? '')
    .trim()
    .toLowerCase()
  if (['customer', 'project', 'site', 'area'].includes(s)) {
    return s as 'customer' | 'project' | 'site' | 'area'
  }
  return undefined
}

/** Short stable content hash of a source row — external-id fallback. */
export function hashRow(o: unknown): string {
  return createHash('sha256').update(JSON.stringify(o)).digest('hex').slice(0, 16)
}

function boolText(value: string): string {
  const s = value.trim().toLowerCase()
  if (['1', 'true', 't', 'yes', 'y', 'active', 'on'].includes(s)) return 'true'
  if (['0', 'false', 'f', 'no', 'n', 'inactive', 'off'].includes(s)) return 'false'
  return value
}

// Mappings and request bodies are a few hundred characters and a few chained operations.
const MAX_TEMPLATE_LENGTH = 64_000
const MAX_TEMPLATE_OPS = 20
// A record field or external ID. Request bodies pass MAX_BODY_LENGTH instead.
const MAX_FIELD_LENGTH = 10_000
export const MAX_BODY_LENGTH = 1_000_000
// Characters all operations of one render may produce, as a multiple of its output limit.
const WORK_FACTOR = 10
// Across every row and field of one pull, so results that are each within limits cannot
// add up to exhaust the process.
const MAX_PULL_LENGTH = 100_000_000

/** One row's data pushed one render over a limit; other rows may render fine. */
export class TemplateLimitError extends Error {}

function assertRenderedLength(length: number, maxLength: number): void {
  if (length > maxLength) {
    throw new TemplateLimitError(`Template output is longer than ${maxLength} characters.`)
  }
}

function applyTransform(value: string, op: string, maxLength: number): string {
  const [nameRaw, ...args] = op.split(':')
  const name = (nameRaw ?? '').trim().toLowerCase()
  switch (name) {
    case '':
      return value
    case 'trim':
      return value.trim()
    case 'upper':
      return value.toUpperCase()
    case 'lower':
      return value.toLowerCase()
    case 'title':
      return titleCase(value)
    case 'date':
    case 'dateonly':
      return dateOnly(value)
    case 'number': {
      const n = Number(value.replace(/,/g, ''))
      return Number.isFinite(n) ? String(n) : value
    }
    case 'bool':
    case 'boolean':
      return boolText(value)
    case 'prefix':
      return `${args.join(':')}${value}`
    case 'suffix':
      return `${value}${args.join(':')}`
    case 'default':
      return value.trim() ? value : args.join(':')
    case 'replace': {
      const [from = '', to = ''] = args
      if (!from) return value
      const parts = value.split(from)
      // Checked before join: one step can multiply the value many thousand times.
      assertRenderedLength(value.length + (parts.length - 1) * (to.length - from.length), maxLength)
      return parts.join(to)
    }
    default:
      return value
  }
}

export function renderTemplate(
  template: string,
  row: SourceRow,
  maxLength = MAX_FIELD_LENGTH,
  spend: (characters: number) => void = () => {},
): string {
  if (template.length > MAX_TEMPLATE_LENGTH) {
    throw new Error(`Template is longer than ${MAX_TEMPLATE_LENGTH} characters.`)
  }
  let substituted = 0
  let work = 0
  const worked = (characters: number) => {
    work += characters
    if (work > maxLength * WORK_FACTOR) {
      throw new TemplateLimitError('Template operations do too much work.')
    }
    spend(characters)
  }
  // Scanning the template costs time even when it renders to nothing.
  spend(template.length)
  // The closing braces are optional in the pattern so an unclosed `{{` is consumed once
  // instead of being rescanned from every later position, which takes polynomial time.
  const result = template.replace(/\{\{([^}]*)(\}\})?/g, (match, expr: string, closed?: string) => {
    if (!closed || !expr) return match
    const [pathRaw, ...ops] = expr.split('|')
    if (ops.length > MAX_TEMPLATE_OPS) {
      throw new Error(`Template chains more than ${MAX_TEMPLATE_OPS} operations.`)
    }
    let value = scalar(getPath(row, pathRaw?.trim()))
    if (ops.length) worked(value.length)
    for (const op of ops) {
      value = applyTransform(value, op.trim(), maxLength)
      assertRenderedLength(value.length, maxLength)
      worked(value.length)
    }
    // Checked while substituting, so many placeholders cannot first build a huge string.
    substituted += value.length
    assertRenderedLength(substituted, maxLength)
    return value
  })
  assertRenderedLength(result.length, maxLength)
  spend(result.length)
  return result
}

/** Field and external-ID templates for one pull, sharing a total budget. */
export function createRowRenderer(): (template: string, row: SourceRow, field: string) => string {
  let used = 0
  const spend = (characters: number) => {
    used += characters
    if (used > MAX_PULL_LENGTH) {
      throw new Error(
        `Templates rendered more than ${MAX_PULL_LENGTH} characters in this sync. Simplify them.`,
      )
    }
  }
  return (template, row, field) => {
    try {
      return renderTemplate(template, row, MAX_FIELD_LENGTH, spend)
    } catch (error) {
      if (!(error instanceof TemplateLimitError)) throw error
      throw new TemplateLimitError(`field "${field}": ${error.message}`)
    }
  }
}

export function fieldFromPath(row: SourceRow, path: string | undefined | null): string | null {
  if (!path) return null
  const value = getPath(row, path)
  if (value == null) return null
  const s = scalar(value)
  return s === '' ? null : s
}
