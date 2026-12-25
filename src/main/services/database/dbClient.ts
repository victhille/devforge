import { readFile, writeFile } from 'fs/promises'
import { createRequire } from 'module'
import { dirname, join } from 'path'
import initSqlJs, { type Database as SqlJsDb, type SqlJsStatic } from 'sql.js'
import type { DbBrowseOptions, DbBrowseResult, DbConnection, DbDiagram, DbOverview, DbQueryResult, DbTable, DbTableDetails, DbTableRef } from '@shared/types'
import { detailsFor, diagramFor, overviewFor, type Raw } from './dbMeta'
import { quoteColumn, quoteIdent } from '@shared/lib/sqlQuote'
import { rowChangesProblem, rowStatements, type RowChange, type RowStatement } from '@shared/lib/rowEdits'
import { getDbConnection, saveDbConnection, storedPasswordFor } from './dbStorage'
import { sqliteFunctions, withRegexp } from './sqliteFunctions'
import { DB_DEFAULT_PORT } from '@shared/lib/dbTarget'
import { findInCompose, findOnServer } from './dbDetect'
import { loadMysql, loadPg } from '../../lib/lazyLibs'
import { openTunnel } from '../ssh/sshClient'
import { loadSshConnections, sshServerFor, sshServersAt } from '../ssh/sshStorage'
import { isNetworkPath, sameSshAddress } from '@shared/lib/sshAddress'
import { loadSettings } from '../settings/settingsService'

const ROW_LIMIT = 1000
const TIMEOUT_MS = 15_000

// ─── Drivers ──────────────────────────────────────────────────────────────────

export interface Driver {
  version(): Promise<string>
  schema(): Promise<DbTable[]>
  query(sql: string): Promise<Omit<DbQueryResult, 'durationMs'>>
  /** Parameterized catalog query, rows as objects */
  raw: Raw
  /** Parameterized query, rows as arrays in the columns' order (the search); `regexp`: SQLite's REGEXP on while it runs */
  rows(sql: string, params: string[], opts?: { regexp?: boolean }): Promise<{ columns: string[]; rows: unknown[][] }>
  /** Statements with their parameters, all or none (rolled back at the first error, which carries its `statementIndex`); rows affected */
  transaction(statements: RowStatement[]): Promise<number>
  close(): Promise<void>
  /** Called once if the server drops the connection (restart, container stopped…) */
  onLost?(cb: () => void): void
}

/**
 * Lost-connection hook. Drivers emit 'error' when the server goes away; with
 * no listener that would crash the main process.
 */
function lostSignal(emitter: { on(event: string, fn: (...args: unknown[]) => void): unknown }, events: string[]) {
  let cb: (() => void) | null = null
  let fired = false
  const fire = () => {
    if (!fired) {
      fired = true
      cb?.()
    }
  }
  for (const ev of events) emitter.on(ev, fire)
  return (fn: () => void) => {
    cb = fn
    if (fired) fn()
  }
}

function limitRows(rows: unknown[][]): { rows: unknown[][]; truncated: boolean } {
  return rows.length > ROW_LIMIT ? { rows: rows.slice(0, ROW_LIMIT), truncated: true } : { rows, truncated: false }
}

/** Dates, buffers and bigints are not structured-clone friendly in every form: normalize */
function cell(v: unknown): unknown {
  if (v instanceof Date) return v.toISOString()
  if (typeof v === 'bigint') return v.toString()
  if (v instanceof Uint8Array) return `<binary ${v.length} bytes>`
  if (v !== null && typeof v === 'object') return JSON.stringify(v)
  return v
}

async function mysqlDriver(c: DbConnection): Promise<Driver> {
  const conn = await loadMysql().createConnection({
    host: c.host,
    port: c.port ?? 3306,
    user: c.user,
    password: c.password,
    database: c.database,
    connectTimeout: TIMEOUT_MS,
    multipleStatements: false,
    dateStrings: true,
    // The search's statements are prepared on the server, whose count is shared with other apps: few kept
    maxPreparedStatements: 32
  })
  const onLost = lostSignal(conn, ['error', 'end'])
  return {
    onLost,
    async version() {
      const v = (await conn.query('SELECT VERSION() AS v'))[0] as { v: string }[]
      const m = v[0].v.match(/^([\d.]+)-MariaDB/)
      return m ? `MariaDB ${m[1]}` : `MySQL ${v[0].v}`
    },
    async schema() {
      const [cols] = await conn.query(
        `SELECT c.TABLE_NAME t, c.COLUMN_NAME n, c.COLUMN_TYPE ty, c.IS_NULLABLE nu, c.COLUMN_KEY k, tb.TABLE_TYPE tt
         FROM information_schema.COLUMNS c JOIN information_schema.TABLES tb ON tb.TABLE_SCHEMA = c.TABLE_SCHEMA AND tb.TABLE_NAME = c.TABLE_NAME
         WHERE c.TABLE_SCHEMA = DATABASE() ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`
      )
      const map = new Map<string, DbTable>()
      for (const r of cols as { t: string; n: string; ty: string; nu: string; k: string; tt: string }[]) {
        if (!map.has(r.t)) map.set(r.t, { name: r.t, schema: '', type: r.tt === 'VIEW' ? 'view' : 'table', columns: [] })
        map.get(r.t)!.columns.push({ name: r.n, type: r.ty, nullable: r.nu === 'YES', key: r.k === 'PRI' })
      }
      return [...map.values()]
    },
    async query(sql) {
      const [result, fields] = await conn.query({ sql, rowsAsArray: true, timeout: 60_000 })
      if (!Array.isArray(result)) return { columns: [], rows: [], affected: (result as { affectedRows: number }).affectedRows, truncated: false }
      const { rows, truncated } = limitRows((result as unknown[][]).map(r => r.map(cell)))
      return { columns: (fields ?? []).map(f => f.name), rows, affected: null, truncated }
    },
    async raw(sql, params = []) {
      const [rows] = await conn.query({ sql, values: params, timeout: 60_000 })
      return rows as Record<string, unknown>[]
    },
    // Prepared on the server: the values never go into the SQL text (whatever sql_mode says of backslashes)
    async rows(sql, params) {
      const [result, fields] = await conn.execute({ sql, values: params, rowsAsArray: true, timeout: 60_000 })
      return { columns: (fields ?? []).map(f => f.name), rows: (result as unknown[][]).map(r => r.map(cell)) }
    },
    async transaction(statements) {
      await conn.beginTransaction()
      try {
        let n = 0
        for (const [i, s] of statements.entries()) {
          const [r] = await conn.query({ sql: s.sql, values: s.params, timeout: 60_000 }).catch(err => {
            throw Object.assign(err, { statementIndex: i })
          })
          n += (r as { affectedRows?: number }).affectedRows ?? 0
        }
        await conn.commit()
        return n
      } catch (err) {
        await conn.rollback().catch(() => {})
        throw err
      }
    },
    close: () => conn.end()
  }
}

async function postgresDriver(c: DbConnection): Promise<Driver> {
  const client = new (loadPg().Client)({
    host: c.host,
    port: c.port ?? 5432,
    user: c.user,
    password: c.password,
    database: c.database,
    connectionTimeoutMillis: TIMEOUT_MS,
    statement_timeout: 60_000
  })
  const onLost = lostSignal(client, ['error', 'end'])
  await client.connect()
  return {
    onLost,
    async version() {
      const r = await client.query('SHOW server_version')
      return `PostgreSQL ${r.rows[0].server_version}`
    },
    async schema() {
      const r = await client.query(
        `SELECT c.table_schema s, c.table_name t, c.column_name n, c.data_type ty, c.is_nullable nu, t.table_type tt,
                EXISTS (SELECT 1 FROM information_schema.key_column_usage k JOIN information_schema.table_constraints tc
                        ON tc.constraint_name = k.constraint_name AND tc.constraint_type = 'PRIMARY KEY'
                        WHERE k.table_schema = c.table_schema AND k.table_name = c.table_name AND k.column_name = c.column_name) pk
         FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
         WHERE c.table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY c.table_schema, c.table_name, c.ordinal_position`
      )
      const map = new Map<string, DbTable>()
      for (const row of r.rows) {
        const key = `${row.s}.${row.t}`
        if (!map.has(key)) map.set(key, { name: row.t, schema: row.s, type: row.tt === 'VIEW' ? 'view' : 'table', columns: [] })
        map.get(key)!.columns.push({ name: row.n, type: row.ty, nullable: row.nu === 'YES', key: row.pk })
      }
      return [...map.values()]
    },
    async query(sql) {
      const r = await client.query({ text: sql, rowMode: 'array' })
      const res = Array.isArray(r) ? r[r.length - 1] : r
      if (!res.fields?.length) return { columns: [], rows: [], affected: res.rowCount ?? null, truncated: false }
      const { rows, truncated } = limitRows((res.rows as unknown[][]).map(row => row.map(cell)))
      return { columns: res.fields.map((f: { name: string }) => f.name), rows, affected: null, truncated }
    },
    async raw(sql, params = []) {
      return (await client.query(sql, params as unknown[])).rows
    },
    async rows(sql, params) {
      const r = await client.query({ text: sql, values: params, rowMode: 'array' })
      return { columns: r.fields.map((f: { name: string }) => f.name), rows: (r.rows as unknown[][]).map(row => row.map(cell)) }
    },
    async transaction(statements) {
      await client.query('BEGIN')
      try {
        let n = 0
        for (const [i, s] of statements.entries())
          n +=
            (
              await client.query(s.sql, s.params).catch(err => {
                throw Object.assign(err, { statementIndex: i })
              })
            ).rowCount ?? 0
        await client.query('COMMIT')
        return n
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        throw err
      }
    },
    close: () => client.end()
  }
}

let SQL: SqlJsStatic | null = null

async function sqliteDriver(c: DbConnection): Promise<Driver> {
  if (!c.file) throw new Error('No SQLite file')
  // Opening \\server\share makes Windows send the user's credentials to that server: the path may come from an import
  if (isNetworkPath(c.file))
    throw new Error(
      loadSettings().language === 'fr'
        ? 'Fichier SQLite sur un partage réseau refusé : copie-le sur ce PC.'
        : 'SQLite file on a network share refused: copy it to this PC.'
    )
  if (!SQL) {
    // Locate the wasm next to the sql.js package (works in dev and packaged)
    const wasmDir = dirname(createRequire(__filename).resolve('sql.js/dist/sql-wasm.wasm'))
    // SQLite's own math functions, as the apps that use these files get them (not sql.js's older ones)
    SQL = await initSqlJs({ locateFile: f => join(wasmDir, f), useOldExtensionFunctions: false })
  }
  const file = c.file
  const db: SqlJsDb = new SQL.Database(await readFile(file))
  sqliteFunctions(db)
  // export() reopens the database in sql.js, which forgets the functions added: add them again
  const persist = async () => {
    const bytes = db.export()
    sqliteFunctions(db)
    await writeFile(file, bytes)
  }
  return {
    async version() {
      return `SQLite ${db.exec('select sqlite_version()')[0].values[0][0]}`
    },
    async schema() {
      const objs = db.exec(`SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name`)[0]?.values ?? []
      return objs.map(([name, type]) => {
        const info = db.exec(`PRAGMA table_info("${String(name).replace(/"/g, '""')}")`)[0]?.values ?? []
        return {
          name: String(name),
          schema: '',
          type: type === 'view' ? 'view' : 'table',
          columns: info.map(col => ({ name: String(col[1]), type: String(col[2]), nullable: col[3] === 0, key: Number(col[5]) > 0 }))
        } as DbTable
      })
    },
    async query(sql) {
      const before = db.getRowsModified()
      const results = db.exec(sql)
      const changed = db.getRowsModified() - before
      // sql.js works in memory: persist writes back to the file
      if (changed > 0 || /^\s*(create|drop|alter|insert|update|delete|replace|vacuum)/i.test(sql)) {
        await persist()
      }
      const last = results[results.length - 1]
      if (!last) return { columns: [], rows: [], affected: changed, truncated: false }
      const { rows, truncated } = limitRows(last.values.map(r => r.map(cell)))
      return { columns: last.columns, rows, affected: null, truncated }
    },
    async raw(sql, params = []) {
      const stmt = db.prepare(sql)
      try {
        stmt.bind(params as (string | number | null)[])
        const rows: Record<string, unknown>[] = []
        while (stmt.step()) rows.push(stmt.getAsObject())
        return rows
      } finally {
        stmt.free()
      }
    },
    async rows(sql, params, opts) {
      const run = () => {
        const stmt = db.prepare(sql)
        try {
          stmt.bind(params)
          const columns = stmt.getColumnNames()
          const rows: unknown[][] = []
          while (stmt.step()) rows.push(stmt.get().map(cell))
          return { columns, rows }
        } finally {
          stmt.free()
        }
      }
      return opts?.regexp ? withRegexp(db, run) : run()
    },
    async transaction(statements) {
      db.run('BEGIN')
      try {
        let n = 0
        for (const [i, s] of statements.entries()) {
          // sql.js takes 1/0 for booleans
          try {
            db.run(
              s.sql,
              s.params.map(v => (typeof v === 'boolean' ? Number(v) : v))
            )
          } catch (err) {
            throw Object.assign(err as Error, { statementIndex: i })
          }
          n += db.getRowsModified()
        }
        db.run('COMMIT')
        await persist()
        return n
      } catch (err) {
        try {
          db.run('ROLLBACK')
        } catch {
          /* already over */
        }
        throw err
      }
    },
    async close() {
      db.close()
    }
  }
}

/** `persist`: remember the address found (false for a test of settings not saved yet: Cancel must leave nothing) */
async function open(c: DbConnection, persist = true): Promise<Driver> {
  // Database on one of our SSH servers: its port is usually firewalled, so go
  // through SSH. Docker may publish it on loopback or on the public address
  // only, so try both from the server.
  const server = c.type !== 'sqlite' && !c.sshConnectionId ? sshServerFor(c.host) : undefined
  // Several machines behind that address (a NAT): never fall back on a direct connection, unencrypted on the internet
  if (c.type !== 'sqlite' && !c.sshConnectionId && !server && sshServersAt(c.host).length > 1) {
    throw new Error(
      loadSettings().language === 'fr'
        ? `Plusieurs serveurs SSH sont enregistrés à l'adresse ${c.host}, sur des ports différents : choisis celui qui héberge la base dans « Se connecter via ».`
        : `Several SSH servers are saved at ${c.host}, on different ports: pick the one hosting the database in "Connect through".`
    )
  }
  // An empty id from the window counts as none
  const sshId = c.sshConnectionId || server?.id
  if (c.type !== 'sqlite' && sshId) {
    // The server as it is now: pointed elsewhere while this connects (each try opens its own
    // tunnel), nothing more goes through it, and nothing found is saved for it
    const via = loadSshConnections().find(s => s.id === sshId)
    const assertServerUnchanged = () => {
      const now = loadSshConnections().find(s => s.id === sshId)
      if (!via || !now || !sameSshAddress(via, now)) throw new Error('The SSH server changed while connecting: try again')
    }
    const hosts = server ? ['127.0.0.1', c.host!] : [c.host || '127.0.0.1']
    let last: UnreachableFromServer | null = null
    for (const host of hosts) {
      try {
        return await reachVia({ ...c, host, sshConnectionId: sshId }, c, persist, assertServerUnchanged)
      } catch (err) {
        if (!(err instanceof UnreachableFromServer)) throw err
        last = err
      }
    }
    // The server cannot reach any of these: look for the database on it
    const target = { ...c, host: hosts[0], sshConnectionId: sshId }
    assertServerUnchanged()
    const match = await findOnServer(sshId, target).catch(() => undefined)
    if (!match || (hosts.includes(match.host) && match.port === c.port)) throw last!.withHint(target)
    return reachVia({ ...target, host: match.host, port: match.port }, c, persist, assertServerUnchanged)
  }
  try {
    switch (c.type) {
      case 'mysql':
        return await mysqlDriver(c)
      case 'postgres':
        return await postgresDriver(c)
      case 'sqlite':
        return await sqliteDriver(c)
    }
  } catch (err) {
    const e = err as Error & { code?: string }
    // Wrong server on that port (or none): the database may be a compose
    // project's, published elsewhere. Use the container's credentials.
    if (isLocal(c) && (e.code === 'ECONNREFUSED' || AUTH_ERRORS.includes(e.code ?? ''))) {
      const match = await findInCompose(c).catch(() => undefined)
      if (match) {
        // The saved password only goes with its own user
        const password = match.password ?? (!match.user || match.user === c.user ? c.password : undefined)
        const fixed = { ...c, port: match.port, user: match.user ?? c.user, password }
        const d = await (c.type === 'mysql' ? mysqlDriver(fixed) : postgresDriver(fixed))
        if (persist && getDbConnection(c.id)) saveDbConnection(fixed)
        return d
      }
    }
    throw unreachableHint(e, c)
  }
}

/** Postgres invalid password / role, MySQL access denied */
const AUTH_ERRORS = ['28P01', '28000', 'ER_ACCESS_DENIED_ERROR']
const isLocal = (c: DbConnection) => !c.host || ['127.0.0.1', 'localhost', '::1'].includes(c.host)

class UnreachableFromServer extends Error {
  constructor(readonly cause: Error) {
    super(cause.message)
  }
  withHint(c: DbConnection): Error {
    return new Error(
      loadSettings().language === 'fr'
        ? `Le serveur SSH n'arrive pas à joindre ${c.host}:${c.port} (${this.cause.message}), ` +
            "et aucune base de ce type n'a été trouvée dans ses conteneurs Docker. Vérifiez l'hôte et le port."
        : `The SSH server cannot reach ${c.host}:${c.port} (${this.cause.message}), ` +
            'and no database of that type was found in its Docker containers. Check the host and port.'
    )
  }
}

/**
 * Connect through SSH; remember the address when it differs from the saved one. `assertServerUnchanged`
 * throws when the server was pointed elsewhere since the connection began (see open).
 */
async function reachVia(target: DbConnection, original: DbConnection, persist: boolean, assertServerUnchanged: () => void): Promise<Driver> {
  // Checked right before the tunnel reads the server's address, in the same tick
  assertServerUnchanged()
  const d = await viaSsh(target, target.sshConnectionId!)
  const moved = target.host !== original.host || target.port !== original.port || target.sshConnectionId !== original.sshConnectionId
  if (persist && moved && getDbConnection(original.id)) {
    try {
      assertServerUnchanged()
    } catch (err) {
      await d.close().catch(() => {})
      throw err
    }
    // Saved connections only; credentials are kept: read again, a server pointed elsewhere meanwhile has just forgotten them
    saveDbConnection({ ...target, password: storedPasswordFor(original) })
  }
  return d
}

/** The driver talks to a local port forwarded through the SSH server */
async function viaSsh(c: DbConnection, sshConnectionId: string): Promise<Driver> {
  // Only MySQL and PostgreSQL get here: SQLite has no port
  const tunnel = await openTunnel(sshConnectionId, c.host || '127.0.0.1', c.port ?? DB_DEFAULT_PORT[c.type as 'mysql' | 'postgres'])
  try {
    const direct = { ...c, host: '127.0.0.1', port: tunnel.localPort, sshConnectionId: undefined }
    const d = await (c.type === 'mysql' ? mysqlDriver(direct) : postgresDriver(direct))
    return {
      ...d,
      close: async () => {
        await d.close().catch(() => {})
        tunnel.close()
      }
    }
  } catch (err) {
    tunnel.close()
    // The driver only sees a closed socket; the real reason is on the SSH side
    const reason = tunnel.lastError()
    throw reason ? new UnreachableFromServer(reason) : err
  }
}

/** A remote DB port that does not answer is almost always firewalled */
function unreachableHint(err: Error & { code?: string }, c: DbConnection): Error {
  const local = !c.host || ['127.0.0.1', 'localhost', '::1'].includes(c.host)
  if (local || !['ETIMEDOUT', 'ECONNREFUSED', 'EHOSTUNREACH'].includes(err.code ?? '')) return err
  return new Error(
    loadSettings().language === 'fr'
      ? `${c.host}:${c.port} ne répond pas (${err.code}). Le port est sans doute fermé par le pare-feu : ` +
          'ajoutez le serveur dans SSH puis choisissez « Se connecter via » ce serveur.'
      : `${c.host}:${c.port} does not answer (${err.code}). The port is probably firewalled: ` + 'add the server in SSH, then pick it in "Connect through".'
  )
}

// ─── Connection pool (one open driver per saved connection) ─────────────────

const open$ = new Map<string, Promise<Driver>>()

export function driverFor(id: string): Promise<Driver> {
  let d = open$.get(id)
  if (!d) {
    const c = getDbConnection(id)
    if (!c) throw new Error('Unknown connection')
    const opening = open(c)
    d = opening
    // Dropped by the server: forget it, the next query reconnects
    opening.then(
      dr =>
        dr.onLost?.(() => {
          if (open$.get(id) === opening) open$.delete(id)
        }),
      () => open$.delete(id)
    )
    open$.set(id, d)
  }
  return d
}

export async function closeDb(id: string): Promise<void> {
  const d = open$.get(id)
  open$.delete(id)
  if (d) await (await d.catch(() => null))?.close().catch(() => {})
}

export async function closeAllDbs(): Promise<void> {
  await Promise.all([...open$.keys()].map(closeDb))
}

/** Test unsaved settings; password falls back to the stored one while they still go to the same place */
export async function testDb(c: DbConnection): Promise<string> {
  const full = { ...c, password: c.password || storedPasswordFor(c) }
  const d = await open(full, false)
  try {
    return await d.version()
  } finally {
    await d.close().catch(() => {})
  }
}

export async function dbSchema(id: string): Promise<DbTable[]> {
  return (await driverFor(id)).schema()
}

export async function dbQuery(id: string, sql: string): Promise<DbQueryResult> {
  const start = Date.now()
  try {
    const r = await (await driverFor(id)).query(sql)
    return { ...r, durationMs: Date.now() - start }
  } catch (err) {
    // A broken connection must be reopened next time
    if (/closed|terminated|ECONNRESET|Connection lost/i.test(String(err))) await closeDb(id)
    return { columns: [], rows: [], affected: null, truncated: false, durationMs: Date.now() - start, error: err instanceof Error ? err.message : String(err) }
  }
}

// ─── Explorer (overview, table details, paged rows) ───────────────────────────

export function connOf(id: string): DbConnection {
  const c = getDbConnection(id)
  if (!c) throw new Error('Unknown connection')
  return c
}

export async function dbOverview(id: string): Promise<DbOverview> {
  const c = connOf(id)
  const d = await driverFor(id)
  return overviewFor(c.type, d.raw, await d.version(), c.file)
}

export async function dbDiagram(id: string): Promise<DbDiagram> {
  const c = connOf(id)
  return diagramFor(c.type, (await driverFor(id)).raw)
}

export async function dbDetails(id: string, t: DbTableRef): Promise<DbTableDetails> {
  const c = connOf(id)
  const d = await driverFor(id)
  const stats = (await overviewFor(c.type, d.raw, '', c.file).catch(() => null))?.tables.find(s => s.name === t.name && s.schema === t.schema) ?? null
  return detailsFor(c.type, d.raw, t, stats)
}

/**
 * rows changed from the Browse tab, checked against the table's
 * real columns and primary key, then run in one transaction.
 */
export async function dbApplyRows(id: string, t: DbTableRef, changes: RowChange[]): Promise<{ affected: number; error?: string }> {
  const c = connOf(id)
  const details = await dbDetails(id, t)
  if (details.stats?.type === 'view') return { affected: 0, error: 'A view cannot be changed here' }
  const problem = rowChangesProblem(
    changes,
    details.columns.map(x => x.name),
    details.columns.filter(x => x.key === 'PRI').map(x => x.name)
  )
  if (problem) return { affected: 0, error: problem }
  try {
    return { affected: await (await driverFor(id)).transaction(rowStatements(c.type, t, changes)) }
  } catch (err) {
    if (/closed|terminated|ECONNRESET|Connection lost/i.test(String(err))) await closeDb(id)
    return { affected: 0, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function dbBrowse(id: string, t: DbTableRef, o: DbBrowseOptions): Promise<DbBrowseResult> {
  const c = connOf(id)
  const table = quoteIdent(c.type, t)
  const limit = Math.min(Math.max(Math.floor(o.limit) || 50, 1), ROW_LIMIT)
  const offset = Math.max(Math.floor(o.offset) || 0, 0)
  const order = o.orderBy ? ` ORDER BY ${quoteColumn(c.type, o.orderBy)} ${o.desc ? 'DESC' : 'ASC'}` : ''
  const page = await dbQuery(id, `SELECT * FROM ${table}${order} LIMIT ${limit} OFFSET ${offset}`)
  if (page.error) return { ...page, total: null }
  const count = await dbQuery(id, `SELECT COUNT(*) FROM ${table}`)
  return { ...page, total: count.error ? null : Number(count.rows[0]?.[0]) }
}
