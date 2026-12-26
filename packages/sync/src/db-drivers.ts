// Thin, uniform adapter over the SQL drivers the database connector supports.
// Drivers are dynamically imported so they're only loaded when actually used
// (and never eagerly bundled). Each adapter exposes the same three operations:
// browse tables, browse columns, run a read query.

import { connect as connectTcp, isIP } from 'node:net'
import type { IntrospectColumn, IntrospectTable } from './types'
import { normalizeOutboundHostname, resolvePublicHost, type ResolvedPublicHost } from './egress'

export type DbKind = 'postgres' | 'mysql' | 'mariadb' | 'mssql'

export interface DbConn {
  listTables(): Promise<IntrospectTable[]>
  listColumns(table: { name: string; schema?: string }): Promise<IntrospectColumn[]>
  query(sql: string): Promise<Record<string, unknown>[]>
  close(): Promise<void>
}

export interface DbConnectConfig {
  dbKind: DbKind
  host: string
  port?: number
  database: string
  username: string
  password: string
  ssl?: boolean
  /** Certificate identity when it differs from `host` (required for IP literals). */
  tlsServerName?: string
  /** Optional pinned CA PEM for a private/self-signed database certificate. */
  tlsCa?: string
}

const DATABASE_HOST_ALLOWLIST_ENV = 'SYNC_DATABASE_HOST_ALLOWLIST'

function parseDatabaseHostAllowlist(raw = process.env[DATABASE_HOST_ALLOWLIST_ENV]): string[] {
  if (!raw?.trim()) return []
  const hosts: string[] = []
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    hosts.push(normalizeOutboundHostname(trimmed))
  }
  return hosts
}

export function isDatabaseHostAllowlisted(
  host: string,
  raw = process.env[DATABASE_HOST_ALLOWLIST_ENV],
): boolean {
  try {
    return parseDatabaseHostAllowlist(raw).includes(normalizeOutboundHostname(host))
  } catch {
    return false
  }
}

function normalizeTlsServerName(raw: string): string {
  const value = raw.trim()
  if (!value || value.length > 253 || /[\u0000-\u001f\u007f/%\\?#@\s]/.test(value)) {
    throw new Error('TLS certificate host name is not valid.')
  }
  return value
}

function parsePinnedCa(raw: string | undefined): string | undefined {
  if (raw == null) return undefined
  const pem = raw.trim()
  if (!pem) return undefined
  if (!/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----\s*$/.test(pem)) {
    throw new Error('Pinned CA must be a PEM certificate.')
  }
  return pem
}

const DEFAULT_PORT: Record<DbKind, number> = {
  postgres: 5432,
  mysql: 3306,
  mariadb: 3306,
  mssql: 1433,
}

const CONNECT_TIMEOUT_MS = 15_000
const QUERY_TIMEOUT_MS = 120_000
// Totals for one connection, so one sync run, across all of its queries. A very large
// organisation's people, location and equipment tables stay well below both.
export const DB_MAX_ROWS = 200_000
export const DB_MAX_BYTES = 128 * 1024 * 1024
// One column value, or one MySQL row packet. PostgreSQL has no such driver setting.
const DB_MAX_VALUE_BYTES = 16 * 1024 * 1024

// Approximate in-memory size; strings count their length.
function rowBytes(row: unknown): number {
  if (typeof row === 'string' || Buffer.isBuffer(row)) {
    if (row.length >= DB_MAX_VALUE_BYTES) {
      throw new Error('The database returned a single value of 16 MB or more. Narrow the query.')
    }
    return row.length
  }
  if (row === null || typeof row !== 'object' || row instanceof Date) return 8
  let total = 0
  for (const key in row) total += key.length + rowBytes((row as Record<string, unknown>)[key])
  return total
}

// Throws once the rows read on one connection pass either limit. A row is already in memory
// when it is counted.
function createRowBudget(): (row: unknown) => void {
  let rows = 0
  let bytes = 0
  return (row) => {
    rows += 1
    bytes += rowBytes(row)
    if (rows > DB_MAX_ROWS) {
      throw new Error(`The database returned more than ${DB_MAX_ROWS} rows. Narrow the query.`)
    }
    if (bytes > DB_MAX_BYTES) {
      throw new Error(
        `The database returned more than ${DB_MAX_BYTES / 1024 / 1024} MB. Narrow the query.`,
      )
    }
  }
}

function connectPinnedTcp(
  resolved: ResolvedPublicHost,
  port: number,
): Promise<ReturnType<typeof connectTcp>> {
  return new Promise((resolve, reject) => {
    const socket = connectTcp({ host: resolved.address, port, family: resolved.family })
    const timer = setTimeout(() => {
      socket.destroy(new Error(`Database connection timed out after ${CONNECT_TIMEOUT_MS} ms.`))
    }, CONNECT_TIMEOUT_MS)
    timer.unref?.()
    socket.once('connect', () => {
      clearTimeout(timer)
      resolve(socket)
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

// Escape a value for use inside a single-quoted SQL string literal (used only
// for introspection queries against information_schema with table/schema names).
function esc(s: string): string {
  return s.replace(/'/g, "''")
}

function str(v: unknown): string {
  return v == null ? '' : String(v)
}

function isYes(v: unknown): boolean {
  return str(v).toUpperCase() === 'YES'
}

export async function connectDb(cfg: DbConnectConfig): Promise<DbConn> {
  if (!cfg.host || !cfg.database || !cfg.username) {
    throw new Error('Database connection requires host, database and username.')
  }
  const port = cfg.port ?? DEFAULT_PORT[cfg.dbKind]
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('Database port must be an integer between 1 and 65535.')
  }
  if (cfg.ssl !== true) {
    throw new Error('External database connections require SSL/TLS.')
  }
  const allowPrivate = isDatabaseHostAllowlisted(cfg.host)
  const tlsServerName = cfg.tlsServerName?.trim()
    ? normalizeTlsServerName(cfg.tlsServerName)
    : undefined
  const tlsCa = parsePinnedCa(cfg.tlsCa)
  const hostLooksLikeIp = isIP(normalizeOutboundHostname(cfg.host)) !== 0
  if (allowPrivate && hostLooksLikeIp && !tlsServerName) {
    throw new Error('IP-literal database hosts require a TLS certificate host name.')
  }
  const resolved = await resolvePublicHost(cfg.host, {
    timeoutMs: CONNECT_TIMEOUT_MS,
    allowNonPublic: allowPrivate,
  })
  if (resolved.ipLiteral && !allowPrivate) {
    throw new Error(
      'External database host must be a DNS name so its TLS identity can be verified.',
    )
  }
  const normalized = {
    ...cfg,
    host: resolved.hostname,
    port,
    ssl: true,
    tlsServerName,
    tlsCa,
  }
  switch (cfg.dbKind) {
    case 'postgres':
      return connectPostgres(normalized, resolved)
    case 'mysql':
    case 'mariadb':
      return connectMysql(normalized, resolved)
    case 'mssql':
      return connectMssql(normalized, resolved)
    default:
      throw new Error(`Unsupported database type "${String(cfg.dbKind)}".`)
  }
}

// --- PostgreSQL (postgres-js) ---------------------------------------------

interface PgClient {
  unsafe(query: string): {
    forEach(fn: (row: Record<string, unknown>) => void): Promise<unknown>
  }
  end(opts?: { timeout?: number }): Promise<void>
}

async function connectPostgres(
  cfg: DbConnectConfig,
  resolved: ResolvedPublicHost,
): Promise<DbConn> {
  const postgres = (await import('postgres')).default
  const client = postgres({
    host: resolved.address,
    port: cfg.port ?? DEFAULT_PORT.postgres,
    database: cfg.database,
    username: cfg.username,
    password: cfg.password,
    ssl: {
      rejectUnauthorized: true,
      servername: cfg.tlsServerName ?? resolved.hostname,
      ...(cfg.tlsCa ? { ca: cfg.tlsCa } : {}),
    },
    max: 2,
    idle_timeout: 10,
    connect_timeout: CONNECT_TIMEOUT_MS / 1000,
    connection: { statement_timeout: QUERY_TIMEOUT_MS },
    prepare: false,
  }) as unknown as PgClient

  const take = createRowBudget()
  // Rows are taken one at a time so an oversized result is dropped, not buffered.
  const run = async (q: string): Promise<Record<string, unknown>[]> => {
    const rows: Record<string, unknown>[] = []
    let exceeded: unknown
    try {
      await client.unsafe(q).forEach((row) => {
        if (exceeded) return
        try {
          take(row)
          rows.push(row)
        } catch (error) {
          exceeded = error
          void client.end({ timeout: 0 })
        }
      })
    } catch (error) {
      throw exceeded ?? error
    }
    if (exceeded) throw exceeded
    return rows
  }

  return {
    query: run,
    async listTables() {
      const rows = await run(
        `select table_schema as schema, table_name as name from information_schema.tables
         where table_type in ('BASE TABLE','VIEW')
           and table_schema not in ('pg_catalog','information_schema')
         order by table_schema, table_name`,
      )
      return rows.map((r) => ({ name: str(r.name), schema: str(r.schema) }))
    },
    async listColumns(table) {
      const where = table.schema ? `and table_schema = '${esc(table.schema)}'` : ''
      const rows = await run(
        `select column_name as name, data_type as type, is_nullable as nullable
         from information_schema.columns
         where table_name = '${esc(table.name)}' ${where}
         order by ordinal_position`,
      )
      return rows.map((r) => ({
        name: str(r.name),
        type: str(r.type),
        nullable: isYes(r.nullable),
      }))
    },
    async close() {
      await client.end({ timeout: 5 })
    },
  }
}

// --- MySQL / MariaDB (mysql2) ----------------------------------------------

interface MyQuery {
  on(event: 'result', fn: (row: Record<string, unknown>) => void): MyQuery
  on(event: 'error', fn: (error: Error) => void): MyQuery
  on(event: 'end', fn: () => void): MyQuery
}
interface MyConn {
  // The callback-API connection under the promise wrapper; only it emits row by row.
  connection: {
    query(options: { sql: string; timeout: number }): MyQuery
    on(event: 'error', fn: (error: Error) => void): void
    off(event: 'error', fn: (error: Error) => void): void
    destroy(): void
    stream: { destroyed: boolean; destroy(): void }
  }
  end(): Promise<void>
}

async function connectMysql(cfg: DbConnectConfig, resolved: ResolvedPublicHost): Promise<DbConn> {
  const mysql = await import('mysql2/promise')
  const port = cfg.port ?? DEFAULT_PORT.mysql
  const conn = (await mysql.createConnection({
    // mysql2 uses config.host for SNI/certificate identity. A supplied stream
    // prevents its own DNS lookup and connects to the already-approved address.
    host: cfg.tlsServerName ?? resolved.hostname,
    port,
    stream: () => connectTcp({ host: resolved.address, port, family: resolved.family }),
    database: cfg.database,
    user: cfg.username,
    password: cfg.password,
    ssl: {
      rejectUnauthorized: true,
      verifyIdentity: true,
      ...(cfg.tlsCa ? { ca: cfg.tlsCa } : {}),
    },
    connectTimeout: CONNECT_TIMEOUT_MS,
    dateStrings: true,
    maxAllowedPacket: DB_MAX_VALUE_BYTES,
  })) as unknown as MyConn
  // A connection error with no query waiting must not crash the shared process.
  conn.connection.on('error', () => {})

  // destroy() only closes the sending half; the socket must go too, or the server's rows
  // keep arriving.
  const discard = () => {
    conn.connection.destroy()
    conn.connection.stream.destroy()
  }

  const take = createRowBudget()
  const run = (q: string) =>
    new Promise<Record<string, unknown>[]>((resolve, reject) => {
      const rows: Record<string, unknown>[] = []
      let failed = false
      // Connection loss and oversized packets are reported on the connection, not the query.
      const fail = (error: unknown) => {
        failed = true
        conn.connection.off('error', fail)
        // A timed-out query is still running: nothing else stops its rows arriving, and
        // close() would wait behind it.
        if ((error as { code?: string }).code === 'PROTOCOL_SEQUENCE_TIMEOUT') discard()
        reject(error)
      }
      conn.connection.on('error', fail)
      conn.connection
        .query({ sql: q, timeout: QUERY_TIMEOUT_MS })
        .on('result', (row) => {
          if (failed) return
          try {
            take(row)
            rows.push(row)
          } catch (error) {
            fail(error)
            discard()
          }
        })
        .on('error', fail)
        .on('end', () => {
          conn.connection.off('error', fail)
          resolve(rows)
        })
    })

  return {
    query: run,
    async listTables() {
      const rows = await run(
        `select table_schema as \`schema\`, table_name as name from information_schema.tables
         where table_schema = database() order by table_name`,
      )
      return rows.map((r) => ({ name: str(r.name), schema: str(r.schema) }))
    },
    async listColumns(table) {
      const rows = await run(
        `select column_name as name, data_type as type, is_nullable as nullable
         from information_schema.columns
         where table_name = '${esc(table.name)}' and table_schema = database()
         order by ordinal_position`,
      )
      return rows.map((r) => ({
        name: str(r.name),
        type: str(r.type),
        nullable: isYes(r.nullable),
      }))
    },
    async close() {
      if (!conn.connection.stream.destroyed) await conn.end()
    },
  }
}

// --- SQL Server (mssql / tedious) ------------------------------------------

interface MssqlRequest {
  stream: boolean
  on(event: 'recordset', fn: (columns: Record<string, unknown>) => void): void
  on(event: 'row', fn: (row: Record<string, unknown>) => void): void
  on(event: 'error', fn: (error: Error) => void): void
  on(event: 'done', fn: () => void): void
  query(sql: string): unknown
  cancel(): void
}
interface MssqlPool {
  request(): MssqlRequest
  close(): Promise<void>
}
interface MssqlModule {
  ConnectionPool: new (cfg: unknown) => { connect(): Promise<MssqlPool> }
}

async function connectMssql(cfg: DbConnectConfig, resolved: ResolvedPublicHost): Promise<DbConn> {
  // String specifier (not a literal) so consumer programs that compile this
  // file don't need mssql's (absent) type declarations; it resolves from
  // node_modules at runtime.
  const mssqlSpecifier = 'mssql'
  const mod = (await import(mssqlSpecifier)) as { default?: unknown }
  const mssql = (mod.default ?? mod) as unknown as MssqlModule
  const port = cfg.port ?? DEFAULT_PORT.mssql
  const pool = await new mssql.ConnectionPool({
    server: resolved.address,
    port,
    database: cfg.database,
    user: cfg.username,
    password: cfg.password,
    options: {
      encrypt: true,
      // In bytes, so a value the server truncates is still at least DB_MAX_VALUE_BYTES
      // characters (two bytes each at most) and is refused rather than imported short.
      textsize: 2 * DB_MAX_VALUE_BYTES,
      trustServerCertificate: false,
      serverName: cfg.tlsServerName ?? resolved.hostname,
      ...(cfg.tlsCa ? { cryptoCredentialsDetails: { ca: cfg.tlsCa } } : {}),
      // Tedious otherwise follows a server-supplied routing target with a fresh
      // unrestricted DNS lookup. Reusing the pinned connector makes such a
      // redirect fail closed instead of turning the SQL protocol into SSRF.
      connector: () => connectPinnedTcp(resolved, port),
    },
    connectionTimeout: CONNECT_TIMEOUT_MS,
    requestTimeout: QUERY_TIMEOUT_MS,
  }).connect()

  const take = createRowBudget()
  const run = (q: string) =>
    new Promise<Record<string, unknown>[]>((resolve, reject) => {
      const rows: Record<string, unknown>[] = []
      let failed = false
      const fail = (error: unknown) => {
        failed = true
        reject(error)
      }
      const request = pool.request()
      request.stream = true
      // For FOR JSON and FOR XML results the driver buffers every row itself and emits
      // only the joined result, so the limits could not apply.
      request.on('recordset', (columns) => {
        if (failed || !Object.keys(columns).some((name) => /^(JSON|XML)_F52E2B61-/.test(name))) {
          return
        }
        fail(new Error('FOR JSON and FOR XML queries are not supported. Return plain rows.'))
        request.cancel()
      })
      request.on('row', (row) => {
        if (failed) return
        try {
          take(row)
          rows.push(row)
        } catch (error) {
          fail(error)
          request.cancel()
        }
      })
      request.on('error', fail)
      request.on('done', () => resolve(rows))
      request.query(q)
    })

  return {
    query: run,
    async listTables() {
      const rows = await run(
        `select TABLE_SCHEMA as [schema], TABLE_NAME as name from INFORMATION_SCHEMA.TABLES
         where TABLE_TYPE in ('BASE TABLE','VIEW') order by TABLE_SCHEMA, TABLE_NAME`,
      )
      return rows.map((r) => ({ name: str(r.name), schema: str(r.schema) }))
    },
    async listColumns(table) {
      const where = table.schema ? `and TABLE_SCHEMA = '${esc(table.schema)}'` : ''
      const rows = await run(
        `select COLUMN_NAME as name, DATA_TYPE as type, IS_NULLABLE as nullable
         from INFORMATION_SCHEMA.COLUMNS
         where TABLE_NAME = '${esc(table.name)}' ${where}
         order by ORDINAL_POSITION`,
      )
      return rows.map((r) => ({
        name: str(r.name),
        type: str(r.type),
        nullable: isYes(r.nullable),
      }))
    },
    async close() {
      await pool.close()
    },
  }
}
