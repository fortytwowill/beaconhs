import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { afterAll, expect, it } from 'vitest'
import { createClient, extractRows, withTenant, type Database } from '@beaconhs/db'
import { discoverEntityMap } from './discover'
import { runBhql } from './execute'

const url = process.env.DATABASE_URL
if (!url || !['localhost', '127.0.0.1'].includes(new URL(url).hostname))
  throw new Error('Analytics timeout tests require an isolated localhost database')
const app = createClient({ url, max: 1 })
afterAll(() => app.sql.end())

const timeout = async (db: Database) =>
  extractRows(await db.execute(sql`SELECT current_setting('statement_timeout') AS value`))[0]?.value

it('runs an analytics query under a 30s statement limit that ends with its transaction', async () => {
  const before = await timeout(app.db)
  const inForce: unknown[] = []
  await withTenant(app.db, randomUUID(), (tx) => {
    // Record the limit in force as each statement is sent; the last is the query.
    const observed = new Proxy(tx, {
      get(target, property) {
        if (property !== 'execute') return Reflect.get(target, property)
        return async (statement: Parameters<Database['execute']>[0]) => {
          inForce.push(await timeout(target))
          return target.execute(statement)
        }
      },
    })
    return runBhql(
      observed,
      {
        version: 'bhql/1',
        display: 'table',
        stages: [{ source: 'people', aggregations: [{ fn: 'count', alias: 'n' }] }],
      },
      { entityMap: discoverEntityMap() },
    )
  })
  expect(inForce.at(-1)).toBe('30s')
  expect(await timeout(app.db)).toBe(before)
})
