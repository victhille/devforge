/**
 * The heavy libraries a session may never need, loaded the first time one is used. Imported at the top
 * of their services, they cost every start memory and time, databases and servers opened or not.
 * (`require` keeps them once loaded.)
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded on first use, not at startup
export const loadPg = () => require('pg') as typeof import('pg')
// eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded on first use, not at startup
export const loadMysql = () => require('mysql2/promise') as typeof import('mysql2/promise')
// eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded on first use, not at startup
export const loadSsh = () => require('ssh2') as typeof import('ssh2')
