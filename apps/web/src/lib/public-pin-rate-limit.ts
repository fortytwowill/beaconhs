import { createHash } from 'node:crypto'
import { headers } from 'next/headers'
import {
  beginAttempt,
  clearAttempts,
  isKeyRemembered,
  rememberKey,
  withdrawAttempt,
} from '@beaconhs/jobs/rate-limit'
import { clientAddress } from './client-address'

const BACKOFF = { baseSeconds: 60, maxSeconds: 60 * 60, memorySeconds: 24 * 60 * 60 }
const CLIENT_ATTEMPTS = 8
const TENANT_ATTEMPTS = 30
const KNOWN_CLIENT_SECONDS = 7 * 24 * 60 * 60

type PublicPinRateLimitHandle = {
  client: string
  /** Null for a known client, whose attempts do not count towards the tenant. */
  tenant: string | null
}

function waitMessage(retryAfterMs: number) {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1_000))
  const minutes = Math.ceil(seconds / 60)
  const wait =
    seconds < 60 ? `${seconds} seconds` : `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
  return `Too many PIN attempts. Try again in ${wait}.`
}

/**
 * Count a PIN attempt before the PIN is checked. Wrong PINs make first the
 * address and then the whole tenant wait, twice as long after every further
 * attempt. An address that used the right PIN in the last week is a known
 * kiosk: the tenant-wide wait does not stop it, so guessing from elsewhere
 * cannot close the kiosk for the crew.
 */
export async function guardPublicPinRateLimit(
  scope: 'people-kiosk' | 'equipment-kiosk',
  tenantId: string,
): Promise<{ ok: true; handle: PublicPinRateLimitHandle } | { ok: false; error: string }> {
  // A uuid matches in Postgres in either letter case; Redis keys do not.
  const tenantKey = tenantId.toLowerCase()
  try {
    const address = createHash('sha256')
      .update(clientAddress(await headers()))
      .digest('hex')
    const client = `public-pin:${scope}:client:${tenantKey}:${address}`
    const known = await isKeyRemembered(client)
    const own = await beginAttempt(client, {
      ...BACKOFF,
      freeAttempts: known ? TENANT_ATTEMPTS : CLIENT_ATTEMPTS,
    })
    if (!own.allowed) return { ok: false, error: waitMessage(own.retryAfterMs) }
    if (known) return { ok: true, handle: { client, tenant: null } }

    const tenant = `public-pin:${scope}:tenant:${tenantKey}`
    const shared = await beginAttempt(tenant, { ...BACKOFF, freeAttempts: TENANT_ATTEMPTS })
    if (shared.allowed) return { ok: true, handle: { client, tenant } }
    await withdrawAttempt(client)
    return { ok: false, error: waitMessage(shared.retryAfterMs) }
  } catch (error) {
    console.error('Public PIN rate limit unavailable', error)
    return { ok: false, error: 'Kiosk temporarily unavailable. Try again in a minute.' }
  }
}

/** The PIN was right: stop counting this attempt and remember the address. */
export async function acceptPublicPin({ client, tenant }: PublicPinRateLimitHandle) {
  try {
    await Promise.all([
      clearAttempts(client),
      rememberKey(client, KNOWN_CLIENT_SECONDS),
      ...(tenant ? [withdrawAttempt(tenant)] : []),
    ])
  } catch (error) {
    console.error('Public PIN rate limit reset unavailable', error)
  }
}
