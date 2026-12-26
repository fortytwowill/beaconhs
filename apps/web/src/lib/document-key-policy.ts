import { isUniqueViolation } from '@beaconhs/db'
import { DOCUMENT_METADATA_LIMITS } from './document-metadata-limits'
import { slugifyKey } from './slug-key'

export const MAX_DOCUMENT_KEY_LENGTH = DOCUMENT_METADATA_LIMITS.key
export const DOCUMENT_KEY_UNIQUE_CONSTRAINT = 'documents_tenant_key_live_ux'

type DocumentKeyResult = { ok: true; key: string } | { ok: false; error: string }

export function parseDocumentKey(value: unknown): DocumentKeyResult {
  if (typeof value !== 'string') return { ok: false, error: 'Document key is invalid.' }
  const key = slugifyKey(value, '-')
  if (!key) return { ok: false, error: 'Document key is required.' }
  if (key.length > MAX_DOCUMENT_KEY_LENGTH) {
    return {
      ok: false,
      error: `Document key cannot exceed ${MAX_DOCUMENT_KEY_LENGTH} characters.`,
    }
  }
  return { ok: true, key }
}

export function documentKeyFromTitle(title: string): string {
  return slugifyKey(title, '-').slice(0, MAX_DOCUMENT_KEY_LENGTH)
}

export function isDocumentKeyConflict(error: unknown): boolean {
  return isUniqueViolation(error, DOCUMENT_KEY_UNIQUE_CONSTRAINT)
}
