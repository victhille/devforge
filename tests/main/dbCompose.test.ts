import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DbConnection } from '@shared/types'
import { dbEngineOf } from '@shared/lib/dbEngine'
import { tempDir } from '../helpers'

/** Docker answered by the test: the compose file says 5432, the running container is on `ps` */
const docker = vi.hoisted(() => ({ ps: '' }))
vi.mock('../../src/main/lib/exec', async original => ({
  ...(await original<typeof import('../../src/main/lib/exec')>()),
  runFile: async (_file: string, args: string[]) => ({
    ok: true,
    stderr: '',
    stdout: args.includes('config')
      ? JSON.stringify({
          name: 'shop',
          services: {
            db: {
              image: 'shop/db:local',
              environment: { POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'local-only', POSTGRES_DB: 'shop' },
              ports: [{ target: 5432, published: '5432' }]
            },
            setup: { image: 'shop/setup:local', environment: { POSTGRES_DB: 'shop' } }
          }
        })
      : docker.ps
  })
}))

const { detectLocal, findInCompose } = await import('../../src/main/services/database/dbDetect')
const { parsePublished } = await import('../../src/main/services/docker/composeProjects')
const { saveProject } = await import('../../src/main/services/projects/projectStorage')

/** A local database built by its project (image `shop/db`), in a folder of a group */
describe('Database of a compose project', () => {
  beforeEach(() => {
    const root = tempDir('compose-db')
    const db = join(root, 'db')
    mkdirSync(db, { recursive: true })
    writeFileSync(join(db, 'package.json'), '{}')
    writeFileSync(join(db, 'docker-compose.yml'), 'name: shop\n')
    saveProject({ id: 'shop', name: 'Shop', path: root, framework: 'group', packageManager: 'npm', createdAt: '', lastOpenedAt: null, favorite: false })
  })

  it('knows the engine from the image, else from its port and its variables together', () => {
    expect(dbEngineOf('postgis/postgis:16-3.4', [], [])).toBe('postgres')
    expect(dbEngineOf('mariadb:11', [], [])).toBe('mysql')
    expect(dbEngineOf('shop/db:local', [5432], ['POSTGRES_PASSWORD'])).toBe('postgres')
    expect(dbEngineOf('shop/db:local', [3306], ['MYSQL_ROOT_PASSWORD'])).toBe('mysql')
    // An API with the password, a proxy on the port: neither is a database
    expect(dbEngineOf('shop/api:local', [3000], ['POSTGRES_PASSWORD'])).toBeNull()
    expect(dbEngineOf('shop/proxy:local', [5432], ['PATH'])).toBeNull()
  })

  it('reads the published ports of the running containers', () => {
    const out = 'shop|db|127.0.0.1:5433->5432/tcp\nshop|web|0.0.0.0:8080->80/tcp, [::]:8080->80/tcp, 443/tcp\nblog|db|192.0.2.5:5434->5432/tcp\n'
    const ports = parsePublished(out)
    expect(ports.get('shop')?.get('db')?.get(5432)).toBe(5433)
    expect([...ports.get('shop')!.get('web')!]).toEqual([[80, 8080]])
    // Open on another address only: 127.0.0.1 there may be someone else
    expect(ports.get('blog')?.get('db')?.size).toBe(0)
  })

  it("gives the running container's port, the compose file's when it is stopped", async () => {
    docker.ps = 'shop|db|127.0.0.1:5433->5432/tcp'
    expect((await detectLocal()).map(d => [d.type, d.host, d.port, d.user, d.database, d.hasPassword])).toEqual([
      ['postgres', '127.0.0.1', 5433, 'postgres', 'shop', true]
    ])
    docker.ps = ''
    expect((await detectLocal()).map(d => d.port)).toEqual([5432])
  })

  it('finds the real port of a connection saved on 5432', async () => {
    docker.ps = 'shop|db|127.0.0.1:5433->5432/tcp'
    const saved = { id: 'x', name: 'x', color: '', type: 'postgres', host: '127.0.0.1', port: 5432, user: 'postgres', database: 'shop' } as DbConnection
    expect((await findInCompose(saved))?.port).toBe(5433)
    // Right port already: the problem is elsewhere, the connection is not moved
    expect(await findInCompose({ ...saved, port: 5433 })).toBeUndefined()
  })

  it('never moves a connection to another project whose database has the same name', async () => {
    docker.ps = 'shop|db|127.0.0.1:5433->5432/tcp'
    const other = tempDir('compose-other')
    writeFileSync(join(other, 'package.json'), '{}')
    writeFileSync(join(other, 'docker-compose.yml'), 'name: shop\n')
    saveProject({ id: 'other', name: 'Other', path: other, framework: 'nextjs', packageManager: 'npm', createdAt: '', lastOpenedAt: null, favorite: false })
    const saved = { id: 'x', name: 'x', color: '', type: 'postgres', host: '127.0.0.1', port: 5432, user: 'postgres', database: 'shop' } as DbConnection
    expect(await findInCompose(saved)).toBeUndefined()
  })
})
