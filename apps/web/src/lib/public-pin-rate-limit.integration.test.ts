import { randomInt, randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const request = vi.hoisted(() => ({ headers: new Headers() }))
vi.mock('next/headers', () => ({ headers: async () => request.headers }))
import { acceptPublicPin, guardPublicPinRateLimit } from './public-pin-rate-limit'

if (!['localhost', '127.0.0.1'].includes(new URL(process.env.REDIS_URL ?? '').hostname))
  throw new Error('PIN limit tests require an isolated localhost Redis')

let tenant: string
beforeEach(() => {
  tenant = randomUUID()
})
afterEach(() => vi.unstubAllEnvs())
const address = () => `10.${randomInt(256)}.${randomInt(256)}.${randomInt(256)}`
function from(forwardedFor: string, userAgent = 'kiosk') {
  request.headers = new Headers({ 'x-forwarded-for': forwardedFor, 'user-agent': userAgent })
}
const attempt = () => guardPublicPinRateLimit('people-kiosk', tenant)
async function failures(count: number) {
  for (let index = 0; index < count; index++) expect((await attempt()).ok).toBe(true)
}

describe('kiosk PIN attempts', () => {
  it('makes one address wait after eight wrong PINs', async () => {
    from(address())
    await failures(8)
    expect(await attempt()).toEqual({
      ok: false,
      error: 'Too many PIN attempts. Try again in 1 minute.',
    })
    from(address())
    expect((await attempt()).ok).toBe(true)
  })

  it('identifies the address by the entry the proxy added, not by what the client sent', async () => {
    const real = address()
    for (let index = 0; index < 8; index++) {
      from(`${address()}, ${real}`, `browser ${index}`)
      expect((await attempt()).ok).toBe(true)
    }
    from(`${address()}, ${real}`, 'another browser')
    request.headers.set('x-real-ip', address())
    request.headers.set('cf-connecting-ip', address())
    expect((await attempt()).ok).toBe(false)
  })

  it('reads further left when more proxies are trusted', async () => {
    vi.stubEnv('TRUSTED_PROXY_HOPS', '2')
    const real = address()
    for (let index = 0; index < 8; index++) {
      from(`${address()}, ${real}, ${address()}`)
      expect((await attempt()).ok).toBe(true)
    }
    from(`${address()}, ${real}, ${address()}`)
    expect((await attempt()).ok).toBe(false)
  })

  it('makes new addresses wait after thirty wrong PINs across the tenant', async () => {
    for (let index = 0; index < 30; index++) {
      from(address())
      await failures(1)
    }
    from(address())
    expect((await attempt()).ok).toBe(false)
    tenant = randomUUID()
    expect((await attempt()).ok).toBe(true)
  })

  it('keeps a kiosk that has used the right PIN working while others wait', async () => {
    const kiosk = address()
    from(kiosk)
    const accepted = await attempt()
    if (!accepted.ok) throw new Error(accepted.error)
    await acceptPublicPin(accepted.handle)
    for (let index = 0; index < 30; index++) {
      from(address())
      await failures(1)
    }
    from(address())
    expect((await attempt()).ok).toBe(false)
    from(kiosk)
    expect((await attempt()).ok).toBe(true)
  })

  it('counts a tenant id the same in any letter case', async () => {
    tenant = `abcdef${tenant.slice(6)}`
    const upper = () => guardPublicPinRateLimit('people-kiosk', tenant.toUpperCase())
    from(address())
    await failures(8)
    expect((await upper()).ok).toBe(false)
    for (let index = 0; index < 22; index++) {
      from(address())
      await failures(1)
    }
    from(address())
    expect((await upper()).ok).toBe(false)
  })

  it('does not count accepted PINs', async () => {
    from(address())
    for (let index = 0; index < 40; index++) {
      const accepted = await attempt()
      if (!accepted.ok) throw new Error(accepted.error)
      await acceptPublicPin(accepted.handle)
    }
  })
})
