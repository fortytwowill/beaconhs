import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { AddressInfo, Server, Socket } from 'node:net'
import test, { after } from 'node:test'
// @ts-expect-error This package compiles without Bun's types; `bun test` provides the module.
import { mock } from 'bun:test'

// The PostgreSQL case uses the real driver against the test database, without TLS; the
// SQL Server cases replace the driver with one that emits its events.
const realPostgres = (await import('postgres')).default
const testDb = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null
mock.module('postgres', () => ({
  default: (options: Record<string, unknown>) => realPostgres({ ...options, ssl: false }),
}))

// The MySQL cases run the real driver against a local fake server, without TLS.
const realMysql = await import('mysql2/promise')
const createConnection = realMysql.createConnection
const { createServer } = (await import('mysql2')).default as unknown as {
  createServer(onConnection: (connection: FakeClient) => void): FakeServer
}
interface FakeClient {
  stream: Socket
  sequenceId: number
  on(event: 'query' | 'error', fn: (sql: string) => void): void
  serverHandshake(options: object): void
  writeColumns(columns: object[]): void
  writeTextRow(row: unknown[]): void
  writeEof(): void
}
interface FakeServer {
  listen(port: number, host: string, fn: () => void): void
  close(): void
  _server: Server
}
interface RawConnection {
  stream: Socket
  query(options: { sql: string; timeout: number }): unknown
}
let mysqlSocket: Socket
mock.module('mysql2/promise', () => ({
  ...realMysql,
  createConnection: async (options: Record<string, unknown>) => {
    const conn = await createConnection({ ...options, ssl: undefined })
    const raw = (conn as unknown as { connection: RawConnection }).connection
    mysqlSocket = raw.stream
    // The driver's 120 s limit, shortened for the query that never answers.
    const query = raw.query.bind(raw)
    raw.query = (options) => query(options.sql === 'hang' ? { ...options, timeout: 200 } : options)
    return conn
  },
}))

const column = { catalog: 'def', schema: '', table: '', orgTable: '', name: 'n', orgName: '' }

// A query is "<rows>", "<rows> endless", "big" (one 20 MB value) or "drop".
async function mysqlServer(): Promise<FakeServer> {
  const server = createServer((client) => {
    client.on('error', () => {})
    client.stream.on('error', () => {})
    client.serverHandshake({
      protocolVersion: 10,
      serverVersion: '8.0.0',
      connectionId: 1,
      statusFlags: 2,
      characterSet: 33,
      capabilityFlags: 0xffffff & ~0x800,
    })
    client.on('query', (sql) => {
      // Replies start at packet 1; any other number makes mysql2 warn once per row.
      client.sequenceId = 1
      if (sql === 'drop') return void client.stream.destroy()
      if (sql === 'hang') return
      client.writeColumns([
        { ...column, characterSet: 33, columnLength: 255, columnType: 253, flags: 0, decimals: 0 },
      ])
      const count = sql === 'big' ? 1 : Number.parseInt(sql, 10)
      const value = sql === 'big' ? 'x'.repeat(20 * 1024 * 1024) : '1'
      for (let i = 0; i < count; i++) client.writeTextRow([value])
      if (!sql.endsWith('endless')) client.writeEof()
      client.sequenceId = 0
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return server
}

let emitted = 0
let stopped = false
let mssqlColumn = 'n'
let mssqlValue: unknown = 1
let textsize: unknown

function emitRows(emitter: EventEmitter, count: number): void {
  queueMicrotask(() => {
    emitter.emit('recordset', { [mssqlColumn]: {} })
    for (emitted = 0; emitted < count && !stopped; emitted++) {
      emitter.emit('row', { [mssqlColumn]: mssqlValue })
    }
    emitter.emit('done')
  })
}

mock.module('mssql', () => ({
  ConnectionPool: class {
    constructor(config: { options: { textsize?: number } }) {
      textsize = config.options.textsize
    }

    async connect() {
      return {
        request: () => {
          const request = Object.assign(new EventEmitter(), {
            query: (sql: string) => emitRows(request, Number(sql)),
            cancel: () => {
              stopped = true
            },
          })
          return request
        },
        close: async () => {},
      }
    }
  },
}))

const priorAllowlist = process.env.SYNC_DATABASE_HOST_ALLOWLIST
process.env.SYNC_DATABASE_HOST_ALLOWLIST = '127.0.0.1'
after(() => {
  if (priorAllowlist === undefined) delete process.env.SYNC_DATABASE_HOST_ALLOWLIST
  else process.env.SYNC_DATABASE_HOST_ALLOWLIST = priorAllowlist
})
const { connectDb } = await import('./db-drivers')

function open(dbKind: 'postgres' | 'mysql' | 'mssql', port?: number) {
  return connectDb({
    dbKind,
    host: '127.0.0.1',
    tlsServerName: 'localhost',
    port: port ?? (testDb && dbKind === 'postgres' ? Number(testDb.port) : undefined),
    database: testDb?.pathname.slice(1) || 'd',
    username: testDb?.username || 'u',
    password: testDb?.password || 'p',
    ssl: true,
  })
}

test('PostgreSQL results are cut off at the row and byte limits', { skip: !testDb }, async () => {
  const conn = await open('postgres')
  const within = await conn.query('select g from generate_series(1, 1000) g')
  assert.equal(within.length, 1000)
  await assert.rejects(conn.query('select g from generate_series(1, 200000) g'), /200000 rows/)
  await conn.close()

  const wide = await open('postgres')
  await assert.rejects(
    wide.query("select repeat('x', 1000000) from generate_series(1, 200) g"),
    /128 MB/,
  )
  await wide.close()
})

async function withMysql(run: (conn: Awaited<ReturnType<typeof open>>) => Promise<void>) {
  const server = await mysqlServer()
  const conn = await open('mysql', (server._server.address() as AddressInfo).port)
  try {
    await run(conn)
  } finally {
    await conn.close().catch(() => {})
    server.close()
  }
}

// Reads over 200,000 rows: more than the default 5 s on a loaded runner.
test(
  'MySQL stops receiving once the row limit is passed, counted across queries',
  { timeout: 30_000 },
  async () => {
    await withMysql(async (conn) => {
      assert.equal((await conn.query('150000')).length, 150_000)
      await assert.rejects(conn.query('60000 endless'), /200000 rows/)
      // destroy() alone only closes the sending half and keeps receiving.
      assert.equal(mysqlSocket.destroyed, true)
    })
  },
)

test('MySQL reports a dropped connection at once', { timeout: 2000 }, async () => {
  await withMysql(async (conn) => {
    await assert.rejects(conn.query('drop'), /Connection lost/)
  })
})

test('MySQL drops the connection when a query times out', { timeout: 2000 }, async () => {
  await withMysql(async (conn) => {
    await assert.rejects(conn.query('hang'), /timeout/)
    assert.equal(mysqlSocket.destroyed, true)
    // The pull waits on close(), so it must not wait for the server.
    await conn.close()
  })
})

test('MySQL refuses one oversized value before buffering it', async () => {
  await withMysql(async (conn) => {
    await assert.rejects(conn.query('big'), /maxAllowedPacket/)
  })
})

test('SQL Server results are cut off at the row limit, counted across queries', async () => {
  stopped = false
  const conn = await open('mssql')
  assert.equal((await conn.query('150000')).length, 150_000)
  await assert.rejects(conn.query('1000000'), /200000 rows/)
  assert.equal(stopped, true)
  assert.equal(emitted < 1_000_000, true)
  await conn.close()
})

test('SQL Server FOR JSON and FOR XML results, which the driver buffers, are refused', async () => {
  for (const kind of ['JSON', 'XML']) {
    stopped = false
    mssqlColumn = `${kind}_F52E2B61-18A1-11d1-B105-00805F49916B`
    const conn = await open('mssql')
    await assert.rejects(conn.query('10'), /FOR JSON/)
    assert.equal(stopped, true)
    await conn.close()
  }
  mssqlColumn = 'n'
})

test('SQL Server large values are capped and never passed on truncated', async () => {
  stopped = false
  mssqlValue = 'x'.repeat(16 * 1024 * 1024)
  const conn = await open('mssql')
  await assert.rejects(conn.query('1'), /single value/)
  // Bytes: enough that any value the server cuts off still reaches the refused length.
  assert.equal(textsize, 32 * 1024 * 1024)
  mssqlValue = 1
  await conn.close()
})
