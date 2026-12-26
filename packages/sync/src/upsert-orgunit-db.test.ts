import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { eq } from 'drizzle-orm'
import { createClient, createSuperClient, withTenant } from '@beaconhs/db'
import { orgUnits, syncConnections, tenants } from '@beaconhs/db/schema'
import { runSync } from './orchestrator'
import { loadLookups, upsertRecord } from './upsert'

test(
  'sync never stores a location as its own ancestor',
  { skip: process.env.BEACON_TELEMETRY_DB_TEST !== '1' },
  async () => {
    const app = createClient({ max: 2 })
    const admin = createSuperClient({ max: 1 })
    const tenantId = randomUUID()
    const connectionId = randomUUID()
    const warnings: string[] = []
    const sync = (code: string, parentCode?: string) =>
      withTenant(app.db, tenantId, async (tx) =>
        upsertRecord(
          tx,
          {
            tenantId,
            connectionId,
            sourceSystem: 'csv',
            lookups: await loadLookups(tx),
            log: (level, message) => {
              if (level === 'warn') warnings.push(message)
            },
          },
          {
            entity: 'org_unit',
            externalId: code,
            data: { name: code, code, parentCode, level: 'customer' },
          },
        ),
      )
    const parents = async () => {
      const rows = await withTenant(app.db, tenantId, (tx) =>
        tx.select().from(orgUnits).where(eq(orgUnits.tenantId, tenantId)),
      )
      const code = new Map(rows.map((r) => [r.id, r.code]))
      return Object.fromEntries(rows.map((r) => [r.code, code.get(r.parentId!) ?? null]))
    }
    try {
      await admin.db
        .insert(tenants)
        .values({ id: tenantId, slug: 'cycle-test-' + tenantId, name: 'Cycle' })
      await withTenant(app.db, tenantId, (tx) =>
        tx
          .insert(syncConnections)
          .values({ id: connectionId, tenantId, connectorKey: 'csv', name: 'Cycle' }),
      )
      await sync('A')
      await sync('B', 'A')
      await sync('C', 'B')

      assert.match((await sync('A', 'A')).message ?? '', /parent left unchanged/)
      assert.match((await sync('A', 'C')).message ?? '', /parent left unchanged/)
      assert.deepEqual(await parents(), { A: null, B: 'A', C: 'B' })
      assert.equal(warnings.length, 1, 'a self-parent is never retried, so it is reported at once')

      // An ordinary move still applies.
      await sync('C', 'A')
      assert.deepEqual(await parents(), { A: null, B: 'A', C: 'A' })
    } finally {
      await admin.db.delete(tenants).where(eq(tenants.id, tenantId))
      await Promise.all([app.sql.end(), admin.sql.end()])
    }
  },
)

async function withConnection(
  run: (context: {
    sync: (rows: string) => Promise<{ parents: Record<string, string | null>; status: string }>
    geofence: (code: string, meters?: number) => Promise<number | null>
  }) => Promise<void>,
  ownership = 'source_wins',
) {
  const app = createClient({ max: 2 })
  const admin = createSuperClient({ max: 1 })
  const tenantId = randomUUID()
  const connectionId = randomUUID()
  const units = () =>
    withTenant(app.db, tenantId, (tx) =>
      tx.select().from(orgUnits).where(eq(orgUnits.tenantId, tenantId)),
    )
  try {
    await admin.db
      .insert(tenants)
      .values({ id: tenantId, slug: 'run-test-' + tenantId, name: 'Run' })
    await withTenant(app.db, tenantId, (tx) =>
      tx
        .insert(syncConnections)
        .values({ id: connectionId, tenantId, connectorKey: 'csv', name: 'Run' }),
    )
    await run({
      sync: async (rows) => {
        const config = {
          syncPolicy: { ownership },
          entity: 'org_unit',
          csv: `code,name,parent\n${rows}`,
        }
        await withTenant(app.db, tenantId, (tx) =>
          tx.update(syncConnections).set({ config }).where(eq(syncConnections.id, connectionId)),
        )
        const result = await runSync({ db: app.db, tenantId, connectionId, trigger: 'manual' })
        const all = await units()
        const code = new Map(all.map((u) => [u.id, u.code]))
        return {
          status: result.status,
          parents: Object.fromEntries(all.map((u) => [u.code, code.get(u.parentId!) ?? null])),
        }
      },
      geofence: async (code, meters) => {
        if (meters !== undefined) {
          await withTenant(app.db, tenantId, (tx) =>
            tx.update(orgUnits).set({ geofenceMeters: meters }).where(eq(orgUnits.code, code)),
          )
        }
        return (await units()).find((u) => u.code === code)!.geofenceMeters
      },
    })
  } finally {
    await admin.db.delete(tenants).where(eq(tenants.id, tenantId))
    await Promise.all([app.sql.end(), admin.sql.end()])
  }
}

const skip = process.env.BEACON_TELEMETRY_DB_TEST !== '1'

test('a run that swaps two levels converges with the refused row first', { skip }, async () => {
  await withConnection(async ({ sync }) => {
    await sync('R,R,\nA,A,R\nB,B,A')
    assert.deepEqual(await sync('R,R,\nA,A,B\nB,B,R'), {
      status: 'success',
      parents: { R: null, B: 'R', A: 'B' },
    })
  })
})

test('a refused move is applied by a later run that does not resend it', { skip }, async () => {
  await withConnection(async ({ sync }) => {
    await sync('R,R,\nA,A,R\nB,B,A')
    assert.equal((await sync('A,A,B')).parents.A, 'R')
    assert.deepEqual((await sync('B,B,R')).parents, { R: null, B: 'R', A: 'B' })
  })
})

for (const conflictPolicy of ['source_wins', 'manual_wins']) {
  test(
    `a permanently refused parent leaves local edits alone (${conflictPolicy})`,
    { skip },
    async () => {
      await withConnection(async ({ sync, geofence }) => {
        await sync('H,H,\nA,A,H')
        // H under itself can never apply; H under A cannot while A stays under H.
        for (const [rows, meters] of [
          ['H,H,H\nA,A,H', 50],
          ['H,H,A\nA,A,H', 75],
        ] as const) {
          await sync(rows)
          await geofence('H', meters)
          for (let again = 0; again < 2; again++) {
            assert.deepEqual(await sync(rows), {
              status: 'success',
              parents: { H: null, A: 'H' },
            })
            assert.equal(await geofence('H'), meters)
          }
        }
      }, conflictPolicy)
    },
  )
}
