import { readFile } from 'fs/promises'
import { join } from 'path'
import { randomUUID } from 'crypto'
import type { DbConnection, DetectedDatabase, Project } from '@shared/types'
import { sameSshAddress } from '@shared/lib/sshAddress'
import { isPrivateAddress } from '@shared/lib/netAddress'
import { dbEngineOf, ENGINE_PORT } from '@shared/lib/dbEngine'
import { findSubProjects } from '../projects/projectScanner'
import { connectSsh, shQuote, sshRun } from '../ssh/sshClient'
import { getSshConnectionWithSecret, sshServerFor } from '../ssh/sshStorage'
import { loadProjects } from '../projects/projectStorage'
import { parseEnv } from '../envfiles/envFiles'
import { listDbConnections, saveDbConnection } from './dbStorage'
import { composeConfig, composeDirFor, publishedPorts, type PublishedPorts } from '../docker/composeProjects'

type Found = Omit<DetectedDatabase, 'key' | 'exists' | 'hasPassword'> & { password?: string; sshConnectionId?: string }

/** Full candidates (with passwords) stay here; the renderer only gets keys */
const cache = new Map<string, Found>()

const COLORS = ['#3DD68C', '#4F8EF7', '#F5A623', '#A78BFA', '#34D399', '#60A5FA']

function publish(found: Found[]): DetectedDatabase[] {
  const saved = listDbConnections()
  return found.map(f => {
    const key = randomUUID()
    cache.set(key, f)
    const exists = saved.some(
      s =>
        s.type === f.type &&
        (s.host ?? '') === f.host &&
        (s.port ?? 0) === f.port &&
        (s.database ?? '') === (f.database ?? '') &&
        (s.sshConnectionId ?? '') === (f.sshConnectionId ?? '')
    )
    const { password, sshConnectionId: _s, ...rest } = f
    return { ...rest, key, hasPassword: !!password, exists }
  })
}

/** Candidates found through a server removed or pointed elsewhere: their passwords belong to the old machine (see serverChanges) */
export function forgetDetectedThrough(sshConnectionId: string): void {
  for (const [key, f] of cache) if (f.sshConnectionId === sshConnectionId) cache.delete(key)
}

export function addDetected(key: string): string {
  const f = cache.get(key)
  if (!f) throw new Error('Detection expired, run it again')
  const id = randomUUID()
  const conn: DbConnection = {
    id,
    name: f.name,
    type: f.type,
    host: f.host,
    port: f.port,
    user: f.user,
    database: f.database,
    password: f.password,
    sshConnectionId: f.sshConnectionId,
    color: COLORS[listDbConnections().length % COLORS.length]
  }
  saveDbConnection(conn)
  return id
}

// ─── On a server, through SSH ─────────────────────────────────────────────────

/**
 * One SSH command: inspect running DB containers (docker, or sudo -n docker
 * when the user is not in the docker group) and list listening ports.
 */
const REMOTE_SCRIPT = `
D=docker; $D ps >/dev/null 2>&1 || D="sudo -n docker"
for id in $($D ps -q 2>/dev/null); do
  echo "C|$($D inspect --format '{{.Name}}|{{.Config.Image}}|{{json .Config.Env}}|{{json .NetworkSettings.Ports}}|{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' $id 2>/dev/null)"
done
(ss -tlnH 2>/dev/null || netstat -tln 2>/dev/null) | awk '{for(i=1;i<=NF;i++) if ($i ~ /:(5432|3306)$/) print "L|" $i}'
`

type Ports = Record<string, { HostIp: string; HostPort: string }[] | null>

function envMap(list: string[]): Record<string, string> {
  return Object.fromEntries(
    list.map(e => {
      const i = e.indexOf('=')
      return [e.slice(0, i), e.slice(i + 1)]
    })
  )
}

export { REMOTE_SCRIPT }

export async function detectRemote(sshConnectionId: string): Promise<DetectedDatabase[]> {
  const server = getSshConnectionWithSecret(sshConnectionId)
  if (!server) throw new Error('SSH connection not found')
  const client = await connectSsh(sshConnectionId)
  let output: string
  try {
    output = (await sshRun(client, `bash -c ${shQuote(REMOTE_SCRIPT)}`)).output
  } finally {
    client.end()
  }

  // Pointed elsewhere meanwhile: these passwords belong to the old machine, never tie them to the server
  const now = getSshConnectionWithSecret(sshConnectionId)
  if (!now || !sameSshAddress(server, now)) throw new Error('The server changed during the detection: run it again')
  return publish(parseRemoteOutput(output, server.name, sshConnectionId))
}

/**
 * The database a connection means, as actually running on the server: same
 * type, and the same database name or published port. Used when the saved
 * host/port does not answer from the server (e.g. a port only known inside
 * Docker's network, or a project .env written for docker compose).
 */
export async function findOnServer(sshConnectionId: string, c: DbConnection): Promise<Found | undefined> {
  const server = getSshConnectionWithSecret(sshConnectionId)
  if (!server) return undefined
  const client = await connectSsh(sshConnectionId)
  let output: string
  try {
    output = (await sshRun(client, `bash -c ${shQuote(REMOTE_SCRIPT)}`)).output
  } finally {
    client.end()
  }
  return pickMatch(parseRemoteOutput(output, server.name, sshConnectionId), c)
}

/** Best candidate for a saved connection (exported for tests) */
export function pickMatch(found: Found[], c: DbConnection): Found | undefined {
  const same = found.filter(f => f.type === c.type)
  return same.find(f => c.database && f.database === c.database) ?? same.find(f => f.port === c.port) ?? (same.length === 1 ? same[0] : undefined)
}

/** Turn the remote script output into candidates (exported for tests) */
export function parseRemoteOutput(output: string, serverName: string, sshConnectionId: string): Found[] {
  const found: Found[] = []
  const publishedPorts = new Set<number>()

  for (const line of output.split('\n')) {
    if (!line.startsWith('C|')) continue
    // Read from both ends: a variable of the container may hold `|`, never its name, image, ports or addresses
    const parts = line.split('|')
    if (parts.length < 6) continue
    const [, rawName, image] = parts
    const ips = parts.pop()!
    const portsJson = parts.pop()!
    const envJson = parts.slice(3).join('|')
    let env: Record<string, string> = {}
    let ports: Ports = {}
    try {
      env = envMap(JSON.parse(envJson))
    } catch {
      /* no env */
    }
    try {
      ports = JSON.parse(portsJson) ?? {}
    } catch {
      /* no ports */
    }

    const type = dbEngineOf(
      image ?? '',
      Object.keys(ports).map(p => parseInt(p, 10)),
      Object.keys(env)
    )
    if (!type) continue
    const inner = ENGINE_PORT[type]
    const binding = (ports[`${inner}/tcp`] ?? [])[0]
    let host: string, port: number
    if (binding?.HostPort) {
      host = '127.0.0.1'
      port = Number(binding.HostPort)
      publishedPorts.add(port)
    } else {
      // Not published: reach the container directly on its Docker network IP, a private one only
      // (the password goes there); no address at all is the host's network
      const addresses = ips.trim().split(/\s+/).filter(Boolean)
      const inside = addresses.find(isPrivateAddress)
      if (addresses.length && !inside) continue
      host = inside ?? '127.0.0.1'
      port = inner
    }

    let user: string | undefined, password: string | undefined, database: string | undefined
    if (type === 'postgres') {
      user = env.POSTGRES_USER || 'postgres'
      password = env.POSTGRES_PASSWORD
      database = env.POSTGRES_DB || user
    } else if (env.MYSQL_USER || env.MARIADB_USER) {
      user = env.MYSQL_USER || env.MARIADB_USER
      password = env.MYSQL_PASSWORD || env.MARIADB_PASSWORD
      database = env.MYSQL_DATABASE || env.MARIADB_DATABASE
    } else {
      user = 'root'
      password = env.MYSQL_ROOT_PASSWORD || env.MARIADB_ROOT_PASSWORD
      database = env.MYSQL_DATABASE || env.MARIADB_DATABASE
    }

    const container = rawName.replace(/^\//, '')
    found.push({
      name: `${database ?? container} @ ${serverName}`,
      type,
      host,
      port,
      user,
      password,
      database,
      source: 'docker',
      origin: container,
      sshConnectionId
    })
  }

  // Native services (not a published Docker port)
  for (const line of output.split('\n')) {
    if (!line.startsWith('L|')) continue
    const addr = line.slice(2)
    const port = Number(addr.split(':').pop())
    if (publishedPorts.has(port) || found.some(f => f.source === 'native' && f.port === port)) continue
    const type = port === 5432 ? 'postgres' : 'mysql'
    found.push({
      name: `${type === 'postgres' ? 'PostgreSQL' : 'MySQL'} @ ${serverName}`,
      type,
      host: '127.0.0.1',
      port,
      user: type === 'postgres' ? 'postgres' : 'root',
      source: 'native',
      origin: addr,
      sshConnectionId
    })
  }

  return found
}

// ─── In local projects' .env files ────────────────────────────────────────────

/** Compose service names (db, mysql…) are reachable on localhost when published */
const localHost = (h: string) => (!h || /^(localhost|127\.0\.0\.1|::1)$/.test(h) || !/[.:]/.test(h) ? '127.0.0.1' : h)

function fromUrl(url: string): Omit<Found, 'name' | 'source' | 'origin'> | null {
  const m = url.match(/^(postgres(?:ql)?|pgsql|mysql|mariadb|mysql2):\/\/(?:([^:@/]*)(?::([^@/]*))?@)?([^:/?]+)?(?::(\d+))?\/([^?]+)?/i)
  if (!m) return null
  const type = /^(postgres|pgsql)/i.test(m[1]) ? 'postgres' : 'mysql'
  return {
    type,
    user: m[2] ? decodeURIComponent(m[2]) : undefined,
    password: m[3] ? decodeURIComponent(m[3]) : undefined,
    host: localHost(m[4] ?? ''),
    port: m[5] ? Number(m[5]) : type === 'postgres' ? 5432 : 3306,
    database: m[6] ? decodeURIComponent(m[6]) : undefined
  }
}

/** Database described by a project's .env (URL, Laravel or Docker style) */
export function fromEnv(env: Record<string, string>): Omit<Found, 'name' | 'source' | 'origin'> | null {
  for (const k of ['DATABASE_URL', 'DB_URL', 'POSTGRES_URL', 'MYSQL_URL']) {
    if (env[k]) {
      const r = fromUrl(env[k])
      if (r) return r
    }
  }
  // Laravel style
  if (env.DB_CONNECTION && /mysql|mariadb|pgsql|postgres/i.test(env.DB_CONNECTION)) {
    const type = /pg|postgres/i.test(env.DB_CONNECTION) ? 'postgres' : 'mysql'
    return {
      type,
      host: localHost(env.DB_HOST ?? ''),
      port: Number(env.DB_PORT) || (type === 'postgres' ? 5432 : 3306),
      user: env.DB_USERNAME || env.DB_USER,
      password: env.DB_PASSWORD,
      database: env.DB_DATABASE || env.DB_NAME
    }
  }
  // Docker-compose style variables
  if (env.POSTGRES_PASSWORD || env.POSTGRES_DB) {
    return {
      type: 'postgres',
      host: localHost(env.POSTGRES_HOST ?? ''),
      port: Number(env.POSTGRES_PORT) || 5432,
      user: env.POSTGRES_USER || 'postgres',
      password: env.POSTGRES_PASSWORD,
      database: env.POSTGRES_DB || env.POSTGRES_USER || 'postgres'
    }
  }
  if (env.MYSQL_DATABASE || env.MYSQL_ROOT_PASSWORD) {
    return {
      type: 'mysql',
      host: localHost(env.MYSQL_HOST ?? ''),
      port: Number(env.MYSQL_PORT) || 3306,
      user: env.MYSQL_USER || 'root',
      password: env.MYSQL_PASSWORD || env.MYSQL_ROOT_PASSWORD,
      database: env.MYSQL_DATABASE
    }
  }
  return null
}

/**
 * Databases a compose project publishes on this PC, read from the resolved
 * config: the port really used (the running container's, else override files
 * and variables) and the credentials given to the container. More reliable than the app's .env,
 * which often targets the Docker network (`database:5432`).
 */
async function fromCompose(dir: string, label: string, running: PublishedPorts): Promise<Found[]> {
  const config = await composeConfig(dir)
  if (!config) return []
  const found: Found[] = []
  const databases = Object.entries(config.services ?? {}).flatMap(([service, s]) => {
    const type = dbEngineOf(s.image ?? '', s.ports?.map(p => p.target) ?? [], Object.keys(s.environment ?? {}))
    return type ? [{ service, s, type }] : []
  })
  for (const { service, s, type } of databases) {
    const inner = ENGINE_PORT[type]
    const port = running.get(config.name)?.get(service)?.get(inner) ?? Number(s.ports?.find(p => p.target === inner)?.published)
    if (!port) continue
    const env = Object.fromEntries(Object.entries(s.environment ?? {}).map(([k, v]) => [k, v ?? '']))
    const user = type === 'postgres' ? env.POSTGRES_USER || 'postgres' : env.MYSQL_USER || env.MARIADB_USER || 'root'
    const password =
      type === 'postgres'
        ? env.POSTGRES_PASSWORD
        : env.MYSQL_USER || env.MARIADB_USER
          ? env.MYSQL_PASSWORD || env.MARIADB_PASSWORD
          : env.MYSQL_ROOT_PASSWORD || env.MARIADB_ROOT_PASSWORD
    const database = type === 'postgres' ? env.POSTGRES_DB || user : env.MYSQL_DATABASE || env.MARIADB_DATABASE
    found.push({
      name: `${database ?? service} (${label})`,
      type,
      host: '127.0.0.1',
      port,
      user,
      password: password || undefined,
      database,
      source: 'docker',
      origin: `${label}/compose · ${service}`
    })
  }
  return found
}

/**
 * Same database published by a local compose project on another port, e.g.
 * 5433 because a PostgreSQL installed on Windows already holds 5432. Only when
 * there is no doubt: the connection is saved with what is found here, and two
 * projects often call their database the same (`app`).
 */
export async function findInCompose(c: DbConnection): Promise<Found | undefined> {
  // The folders of a group too: its compose file is often in one of them (`db/`)
  const places = (await Promise.all(loadProjects().map(async p => [{ dir: p.path, label: p.name }, ...(await configDirs(p))]))).flat()
  const dirs = new Map<string, string>()
  for (const { dir: path, label } of places) {
    const dir = composeDirFor(path)
    if (dir && !dirs.has(dir)) dirs.set(dir, label)
  }
  const running = await publishedPorts()
  const found = (await Promise.all([...dirs].map(([dir, label]) => fromCompose(dir, label, running)))).flat()
  const same = found.filter(f => f.type === c.type && (c.database ? f.database === c.database : f.user === c.user))
  // Already on this port (another problem: a wrong password…), or several candidates: not ours to guess
  return same.length === 1 && same[0].port !== c.port ? same[0] : undefined
}

/** The database a folder's .env files describe (.env.local overrides .env, like most frameworks) */
async function fromEnvFiles(dir: string, files: string[]): Promise<{ db: NonNullable<ReturnType<typeof fromEnv>>; file: string } | null> {
  const merged: Record<string, string> = {}
  let file = ''
  for (const name of files) {
    const content = await readFile(join(dir, name), 'utf-8').catch(() => null)
    if (content === null) continue
    Object.assign(merged, parseEnv(content))
    file = name
  }
  const db = file ? fromEnv(merged) : null
  return db ? { db, file } : null
}

/** Where a saved project keeps its configuration: itself, or each project of a group */
export async function configDirs(p: Pick<Project, 'name' | 'path' | 'framework'>): Promise<{ dir: string; label: string }[]> {
  if (p.framework !== 'group') return [{ dir: p.path, label: p.name }]
  return (await findSubProjects(p.path)).map(s => ({ dir: s.path, label: `${p.name}/${s.name}` }))
}

export async function detectLocal(): Promise<DetectedDatabase[]> {
  const found: Found[] = []
  const composeDone = new Set<string>()
  const running = await publishedPorts()
  const places = (await Promise.all(loadProjects().map(configDirs))).flat()
  await Promise.all(
    places.map(async ({ dir: path, label }) => {
      // A compose project describes its database better than the app's .env
      const dir = composeDirFor(path)
      if (dir) {
        if (composeDone.has(dir)) return
        composeDone.add(dir)
        const fromDocker = await fromCompose(dir, label, running)
        if (fromDocker.length) {
          found.push(...fromDocker)
          return
        }
      }
      const r = await fromEnvFiles(path, ['.env', '.env.local', 'backend/.env', 'api/.env'])
      if (!r) return
      // Points at one of our SSH servers: connect through it
      const server = sshServerFor(r.db.host)
      found.push({
        ...r.db,
        ...(server && { host: '127.0.0.1', sshConnectionId: server.id }),
        name: `${r.db.database ?? label} (${label})`,
        source: 'env',
        origin: `${label}/${r.file}`
      })
    })
  )
  // Same database used by several projects: keep one entry
  const unique = new Map<string, Found>()
  for (const f of found) {
    const k = `${f.type}|${f.host}|${f.port}|${f.database}|${f.user}`
    const prev = unique.get(k)
    unique.set(k, prev ? { ...prev, origin: `${prev.origin}, ${f.origin}` } : f)
  }
  return publish([...unique.values()].sort((a, b) => a.name.localeCompare(b.name)))
}
