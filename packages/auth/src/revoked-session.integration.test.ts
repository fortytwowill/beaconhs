import { randomUUID } from 'node:crypto'
import { hashPassword } from 'better-auth/crypto'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// There is no Next request here to write cookies into.
vi.mock('better-auth/next-js', () => ({ nextCookies: () => ({ id: 'next-cookies' }) }))

import { getAuth } from './server'

for (const value of [process.env.AUTH_DATABASE_URL, process.env.SUPERADMIN_DATABASE_URL])
  if (!value || !['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(value).hostname))
    throw new Error('Revoked session tests require an isolated localhost database')

const admin = new Pool({ connectionString: process.env.SUPERADMIN_DATABASE_URL, max: 1 })
const origin = new URL(process.env.BETTER_AUTH_URL ?? 'http://localhost:3000').origin
const userId = `revoked-${randomUUID()}`
const email = `${userId}@example.test`
const password = randomUUID()

beforeAll(async () => {
  await admin.query('insert into "user" (id, email, name) values ($1, $2, $3)', [
    userId,
    email,
    'Before',
  ])
  await admin.query(
    'insert into account (id, "userId", "accountId", "providerId", password) values ($1, $2, $2, $3, $4)',
    [randomUUID(), userId, 'credential', await hashPassword(password)],
  )
})
afterAll(async () => {
  try {
    await admin.query('delete from "user" where id = $1', [userId])
  } finally {
    await admin.end()
  }
})

const post = (path: string, body: object, cookie = '') =>
  getAuth().handler(
    new Request(`${origin}/api/auth${path}`, {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )

// Both cookies a signed-in browser holds: the token and the cached session.
async function signIn() {
  const response = await post('/sign-in/email', { email, password })
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ')
  expect(cookie).toContain('session_token=')
  expect(cookie).toContain('session_data=')
  return cookie
}

describe('a revoked session with a cached cookie', () => {
  it('cannot change the account or be signed again', async () => {
    const copied = await signIn()
    expect((await post('/update-user', { name: 'Live' }, copied)).status).toBe(200)

    const owner = await signIn()
    expect((await post('/revoke-other-sessions', {}, owner)).status).toBe(200)

    for (const [path, body] of [
      ['/update-user', { name: 'Taken' }],
      ['/update-session', {}],
    ] as const) {
      const response = await post(path, body, copied)
      expect(response.status, path).toBe(401)
      const reissued = response.headers
        .getSetCookie()
        .filter((value) => /session_(data|token)=[^;]/.test(value))
      expect(reissued, path).toEqual([])
    }
    await expect(
      getAuth().api.updateUser({ body: { name: 'Taken' }, headers: { cookie: copied } }),
    ).rejects.toMatchObject({ status: 'UNAUTHORIZED' })
    const stored = await admin.query('select name from "user" where id = $1', [userId])
    expect(stored.rows[0].name).toBe('Live')

    expect((await post('/update-user', { name: 'Owner' }, owner)).status).toBe(200)
  })
})
