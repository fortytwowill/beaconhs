import { describe, expect, it } from 'vitest'
import {
  DOCUMENT_KEY_UNIQUE_CONSTRAINT,
  MAX_DOCUMENT_KEY_LENGTH,
  documentKeyFromTitle,
  isDocumentKeyConflict,
  parseDocumentKey,
} from './document-key-policy'

describe('document key policy', () => {
  it('canonicalizes a bounded explicit key without silently truncating it', () => {
    expect(parseDocumentKey('  SAFE Work / Practice 01  ')).toEqual({
      ok: true,
      key: 'safe-work-practice-01',
    })
    expect(parseDocumentKey('x'.repeat(MAX_DOCUMENT_KEY_LENGTH + 1))).toEqual({
      ok: false,
      error: 'Document key cannot exceed 120 characters.',
    })
    expect(parseDocumentKey('///')).toEqual({ ok: false, error: 'Document key is required.' })
  })

  it('normalises a very long hyphen run without stalling the server', () => {
    const started = performance.now()
    expect(parseDocumentKey(`--a${'-'.repeat(200_000)}a--`).ok).toBe(false)
    expect(documentKeyFromTitle('--a--')).toBe('a')
    // Linear time is a few milliseconds; the backtracking form takes many seconds.
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it('bounds automatically derived keys and identifies only the live-key constraint', () => {
    expect(documentKeyFromTitle('x'.repeat(200))).toHaveLength(MAX_DOCUMENT_KEY_LENGTH)
    expect(
      isDocumentKeyConflict({ code: '23505', constraint: DOCUMENT_KEY_UNIQUE_CONSTRAINT }),
    ).toBe(true)
    expect(isDocumentKeyConflict({ code: '23505', constraint: 'another_constraint' })).toBe(false)
  })
})
