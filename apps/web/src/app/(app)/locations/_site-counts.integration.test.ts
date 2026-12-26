import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { createClient, createSuperClient, withTenant } from '@beaconhs/db'
import { orgUnits, tenants } from '@beaconhs/db/schema'
import { countSitesByRoot } from './_site-counts'

describe('countSitesByRoot roots', () => {
  it('returns nothing for no roots without querying', async () => {
    expect((await countSitesByRoot({} as never, [])).size).toBe(0)
  })
})

describe.skipIf(!process.env.DATABASE_URL)('countSitesByRoot', () => {
  it('finishes when stored parents form a loop', async () => {
    const app = createClient({ max: 1 })
    const admin = createSuperClient({ max: 1 })
    const tenantId = randomUUID()
    const a = randomUUID()
    const b = randomUUID()
    try {
      await admin.db
        .insert(tenants)
        .values({ id: tenantId, slug: 'loop-test-' + tenantId, name: 'Loop' })
      const counts = await withTenant(app.db, tenantId, async (tx) => {
        await tx.insert(orgUnits).values([
          { id: a, tenantId, name: 'A', level: 'customer' },
          { id: b, tenantId, name: 'B', level: 'site', parentId: a },
        ])
        await tx.update(orgUnits).set({ parentId: b }).where(eq(orgUnits.id, a))
        await tx.execute(sql`SET LOCAL statement_timeout = '5s'`)
        return countSitesByRoot(tx, [a])
      })
      expect([...counts]).toEqual([[a, 1]])
    } finally {
      await admin.db.delete(tenants).where(eq(tenants.id, tenantId))
      await Promise.all([app.sql.end(), admin.sql.end()])
    }
  }, 20_000)
})
