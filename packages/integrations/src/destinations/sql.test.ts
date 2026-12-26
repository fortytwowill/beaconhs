import assert from 'node:assert/strict'
import test from 'node:test'
// @ts-expect-error This package compiles without Bun's types; `bun test` provides the module.
import { mock } from 'bun:test'
import * as sync from '@beaconhs/sync'
import type { DeliverContext } from '../types'

const statements: string[] = []
mock.module('@beaconhs/sync', () => ({
  ...sync,
  connectDb: async () => ({
    query: async (q: string) => {
      statements.push(q)
      return [{ ref: '1' }]
    },
    listTables: async () => [],
    listColumns: async () => [],
    close: async () => {},
  }),
}))

const { sqlDestination } = await import('./sql')

async function deliver(dbKind: string, value: string): Promise<string[]> {
  statements.length = 0
  const result = await sqlDestination.deliver({
    tenantId: 'tenant',
    config: { dbKind, host: 'db.example.com', database: 'd', username: 'u', ssl: true },
    secrets: { password: 'p' },
    mapping: { table: 't', idColumn: 'id', columns: { note: '{{note}}' } },
    items: [{ note: value }],
    priorRefs: [value],
    log: () => {},
  } as unknown as DeliverContext)
  assert.equal(result.ok, true)
  return statements.filter((q) => !q.startsWith('SELECT'))
}

const value = "C:\\new\\' quote ' é 漢"
const hex = Buffer.from(value, 'utf8').toString('hex')

for (const dbKind of ['mysql', 'mariadb']) {
  test(`${dbKind} values do not depend on backslash or quote escaping`, async () => {
    assert.deepEqual(await deliver(dbKind, value), [
      `DELETE FROM \`t\` WHERE \`id\` IN (_utf8mb4 X'${hex}')`,
      `INSERT INTO \`t\` (\`note\`) VALUES (_utf8mb4 X'${hex}')`,
    ])
  })
}

test('postgres and SQL Server keep quoted literals, where backslash is ordinary', async () => {
  assert.ok((await deliver('postgres', "a\\'b"))[1]?.includes("('a\\''b')"))
  assert.ok((await deliver('mssql', "a\\'b"))[1]?.includes("(N'a\\''b')"))
})
