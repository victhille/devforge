/** The port each engine listens on inside its container */
export const ENGINE_PORT = { postgres: 5432, mysql: 3306 } as const

/**
 * The database engine a container runs, MariaDB counted as MySQL (tested). Its image's name says it;
 * an image built by the project (`shop/db:local`) does not, so then the engine's own port, with a
 * variable its official image reads. Both are needed: an API also holds a POSTGRES_PASSWORD.
 */
export function dbEngineOf(image: string, ports: number[], envNames: string[]): 'postgres' | 'mysql' | null {
  if (/postgres|postgis|timescale/i.test(image)) return 'postgres'
  if (/mysql|mariadb|percona/i.test(image)) return 'mysql'
  if (ports.includes(ENGINE_PORT.postgres) && envNames.some(n => /^POSTGRES_(USER|PASSWORD|DB)(_FILE)?$|^PGDATA$/.test(n))) return 'postgres'
  if (ports.includes(ENGINE_PORT.mysql) && envNames.some(n => /^(MYSQL|MARIADB)_(ROOT_PASSWORD|USER|PASSWORD|DATABASE)(_FILE)?$/.test(n))) return 'mysql'
  return null
}
