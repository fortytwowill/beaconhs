import assert from 'node:assert/strict'
import test from 'node:test'
// @ts-expect-error This package compiles without Bun's types; `bun test` provides the module.
import { mock } from 'bun:test'
import type { ConnectorPullResult, ConnectorRunContext } from './types'

// The sources are replaced only for the made-up hosts below; other tests keep the real ones.
const long = 'n'.repeat(10_001)
const rows = [
  { id: '1', tag: 'T1', notes: 'short' },
  { id: '2', tag: 'T2', notes: long },
  { id: '3', tag: 'T3', notes: 'short' },
]

const drivers = await import('./db-drivers')
const connectDb = drivers.connectDb
mock.module('./db-drivers', () => ({
  ...drivers,
  connectDb: async (config: Parameters<typeof connectDb>[0]) =>
    config.host === 'templates.invalid'
      ? { query: async () => rows, close: async () => {} }
      : connectDb(config),
}))
const egress = await import('./egress')
const secureFetch = egress.secureFetch
mock.module('./egress', () => ({
  ...egress,
  secureFetch: async (...args: Parameters<typeof secureFetch>) =>
    String(args[0]).includes('templates.invalid')
      ? new Response(JSON.stringify(rows))
      : secureFetch(...args),
}))

const { databaseConnector } = await import('./connectors/database')
const { httpJsonConnector } = await import('./connectors/http-json')

const values = { assetTag: '{{tag}}', name: '{{notes}}' }
const sources = [
  {
    connector: databaseConnector,
    config: {
      dbKind: 'postgres',
      host: 'templates.invalid',
      database: 'd',
      username: 'u',
      mappings: { equipment: { table: 't', idColumn: 'id', cursorColumn: 'id', values } },
    },
  },
  {
    connector: httpJsonConnector,
    config: {
      url: 'https://templates.invalid/rows',
      entity: 'equipment',
      idPath: 'id',
      mappingJson: JSON.stringify({ values }),
    },
  },
]

for (const { connector, config } of sources) {
  test(`${connector.key}: a row over a template limit is skipped and logged`, async () => {
    const warnings: string[] = []
    const pulled = (await connector.pull({
      config,
      secrets: {},
      since: null,
      log: (level: string, message: string) => {
        if (level === 'warn') warnings.push(message)
      },
    } as unknown as ConnectorRunContext)) as ConnectorPullResult

    assert.deepEqual(
      pulled.records.map((r) => r.externalId),
      ['1', '3'],
    )
    assert.equal(warnings.length, 1)
    assert.match(warnings[0]!, /"2".*field "name".*longer than 10000/)
    // A partial snapshot: the skipped record must not be archived as missing.
    assert.equal(pulled.mode, 'incremental')
    // Nor may the cursor move past it.
    assert.equal(pulled.nextCursor, undefined)
  })
}
