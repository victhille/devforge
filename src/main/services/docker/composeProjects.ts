import { existsSync, readFileSync, readdirSync, statSync } from 'fs'
import { basename, dirname, join } from 'path'
import { loadProjects } from '../projects/projectStorage'
import { runFile } from '../../lib/exec'

/** Files `docker compose` picks up by itself (an override next to them is merged too) */
const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml']

export function composeFileIn(dir: string): string | null {
  return COMPOSE_FILES.map(f => join(dir, f)).find(existsSync) ?? null
}

/**
 * Folder holding the compose file of a project: the project itself, or its
 * parent when the project is one part of a monorepo (e.g. `app/backend`).
 */
export function composeDirFor(projectPath: string): string | null {
  for (const dir of [projectPath, dirname(projectPath)]) if (composeFileIn(dir)) return dir
  return null
}

/** Compose project name: top-level `name:`, else the folder name, normalized like compose does */
export function composeName(dir: string): string {
  const file = composeFileIn(dir)
  const declared = file ? readFileSync(file, 'utf-8').match(/^name:\s*["']?([\w.-]+)/m)?.[1] : undefined
  return (declared ?? basename(dir)).toLowerCase().replace(/[^a-z0-9_-]/g, '')
}

export interface LocalComposeProject {
  name: string
  dir: string
  projects: string[]
}

/** Compose projects found in the saved DevForge projects */
export function localComposeProjects(): LocalComposeProject[] {
  const byDir = new Map<string, LocalComposeProject>()
  for (const p of loadProjects()) {
    const dir = composeDirFor(p.path)
    if (!dir) continue
    const prev = byDir.get(dir)
    if (prev) prev.projects.push(p.name)
    else byDir.set(dir, { name: composeName(dir), dir, projects: [p.name] })
  }
  return [...byDir.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** Compose project → service → port inside → port on this PC */
export type PublishedPorts = Map<string, Map<string, Map<number, number>>>

/**
 * Where the running compose containers are really published on this PC: the file may say otherwise
 * (a variable given only at `up`, a file changed since). One call for every project.
 */
export async function publishedPorts(): Promise<PublishedPorts> {
  const format = '{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.service"}}|{{.Ports}}'
  const r = await runFile('docker', ['ps', '--filter', 'label=com.docker.compose.project', '--format', format], { timeout: 10_000 })
  return r.ok ? parsePublished(r.stdout) : new Map()
}

/** Lines "shop|db|127.0.0.1:5433->5432/tcp, 80/tcp"; a port open on another address only is left out (exported for tests) */
export function parsePublished(output: string): PublishedPorts {
  const out: PublishedPorts = new Map()
  for (const line of output.split('\n')) {
    const [project, service, ports = ''] = line.trim().split('|')
    if (!project || !service) continue
    const services = out.get(project) ?? new Map<string, Map<number, number>>()
    const map = services.get(service) ?? new Map<number, number>()
    for (const m of ports.matchAll(/(?:^|[\s,])(?:0\.0\.0\.0|127\.0\.0\.1|\[::1?\]|::1?):(\d+)->(\d+)\/tcp/g)) map.set(Number(m[2]), Number(m[1]))
    out.set(project, services.set(service, map))
  }
  return out
}

export interface ComposeService {
  image?: string
  ports?: { target: number; published?: string; host_ip?: string }[]
  environment?: Record<string, string | null>
}

type ComposeConfig = { name: string; services: Record<string, ComposeService> }

/** `docker compose config` takes ~0.3 s per project: reuse it until its files change */
const configCache = new Map<string, { signature: string; value: ComposeConfig | null }>()

/** Names and modification times of the files that shape the resolved config */
function configSignature(dir: string): string {
  try {
    return readdirSync(dir)
      .filter(f => /^(docker-)?compose(\.[\w-]+)*\.ya?ml$|^\.env$/i.test(f))
      .sort()
      .map(f => `${f}:${statSync(join(dir, f)).mtimeMs}`)
      .join('|')
  } catch {
    return ''
  }
}

/** Fully resolved config (override files, .env variables, !override tags) */
export async function composeConfig(dir: string): Promise<ComposeConfig | null> {
  const signature = configSignature(dir)
  const cached = configCache.get(dir)
  if (cached && signature && cached.signature === signature) return cached.value
  const r = await runFile('docker', ['compose', 'config', '--format', 'json'], { cwd: dir, timeout: 15_000 })
  let value: ComposeConfig | null = null
  if (r.ok) {
    try {
      value = JSON.parse(r.stdout) as ComposeConfig
    } catch {
      /* not JSON */
    }
  }
  // Failures are not cached: Docker may just not be started yet
  if (value) configCache.set(dir, { signature, value })
  return value
}
