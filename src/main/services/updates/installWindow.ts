import { execFile, spawn } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { basename, dirname, join, resolve } from 'path'
import { app } from 'electron'
import { log } from '../../lib/log'
import { SCENE, sceneMotionScript, sceneStyle, sceneSvg } from './forgeScene'

/**
 * While the installer replaces DevForge's files, DevForge itself cannot run. The update installs
 * silently, and this small window (Windows' own mshta, outside DevForge's folder) says what is going
 * on, in DevForge's colors, until the new version starts or 2 minutes pass. The new version drops a
 * picture next to the page: the window sees it and closes itself, whatever the state of the PC.
 * The page is fixed text: its only script draws the scene, places the window and closes it.
 */

const SECONDS = 120
const VERSION_RE = /^[0-9A-Za-z.+-]{1,40}$/
/** Its presence says « DevForge is back ». A picture, not a script: the page runs nothing it finds */
const DONE = 'done.gif'
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')

const stateFile = () => join(app.getPath('userData'), 'update-window.json')

/**
 * The window's page (HTA): fixed words, the version checked, no data from elsewhere (tested).
 * IE=9, not more: from IE 10 on, mshta ignores <hta:application> and gives the window a white title bar.
 */
export function installPage(version: string, fr: boolean): string {
  const v = VERSION_RE.test(version) ? version : ''
  const line = fr ? 'Installation de la mise à jour…' : 'Installing the update…'
  return `<!doctype html>
<html lang="${fr ? 'fr' : 'en'}"><head>
<meta http-equiv="X-UA-Compatible" content="IE=9">
<meta charset="utf-8">
<hta:application id="devforge" applicationname="DevForge" border="none" caption="no" innerborder="no" scroll="no" selection="no" contextmenu="no" showintaskbar="yes" singleinstance="yes" maximizebutton="no" minimizebutton="no" sysmenu="no" />
<title>DevForge</title>
<style>
${sceneStyle}
</style>
<script>
var W = ${SCENE.width}, H = ${SCENE.height};
window.resizeTo(W, H);
window.moveTo((screen.availWidth - W) / 2, (screen.availHeight - H) / 2);
${sceneMotionScript}
function back() {
  var i = new Image();
  i.onload = function () { window.close(); };
  i.src = '${DONE}?' + new Date().getTime();
}
window.onload = function () { setInterval(frame, 16); setInterval(back, 250); };
setTimeout(function () { window.close(); }, ${SECONDS * 1000});
</script>
</head><body><div class="box">
${sceneSvg}
<p>${line}</p><small>DevForge ${v}</small>
</div></body></html>`
}

const system32 = (exe: string) => join(process.env.SystemRoot || 'C:\\Windows', 'System32', exe)

/** Opens the window just before DevForge quits for the installer; nothing happens where mshta is missing */
export function showInstallWindow(version: string, fr: boolean): void {
  // Only the installed app updates (and the tests never open it)
  if (process.platform !== 'win32' || !app.isPackaged) return
  try {
    const mshta = system32('mshta.exe')
    if (!existsSync(mshta)) return
    // A folder of its own, with a name nobody can guess, and a page written only if it is new
    const dir = mkdtempSync(join(app.getPath('temp'), 'devforge-update-'))
    const page = join(dir, 'devforge-update.hta')
    writeFileSync(page, installPage(version, fr), { encoding: 'utf-8', flag: 'wx' })
    const child = spawn(mshta, [page], { detached: true, stdio: 'ignore', windowsHide: false })
    child.on('error', () => {})
    if (child.pid) writeFileSync(stateFile(), JSON.stringify({ pid: child.pid, dir }))
    child.unref()
  } catch (err) {
    log('warn', 'updates', `Install window: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** The window's own folder, as made by showInstallWindow: right in the temporary folder, nowhere else */
function ownDir(dir: unknown): string | null {
  if (typeof dir !== 'string' || !/^devforge-update-[^\\/]+$/.test(basename(dir))) return null
  if (dirname(resolve(dir)).toLowerCase() !== resolve(app.getPath('temp')).toLowerCase()) return null
  return existsSync(dir) ? dir : null
}

/** At startup: the new version is here, the window goes (and its files), without making the start wait */
export function closeInstallWindow(): void {
  if (process.platform !== 'win32' || !existsSync(stateFile())) return
  let state: { pid?: unknown; dir?: unknown } = {}
  try {
    state = JSON.parse(readFileSync(stateFile(), 'utf-8')) ?? {}
  } catch {
    /* unreadable: only the file goes */
  }
  try {
    rmSync(stateFile(), { force: true })
  } catch {
    /* held by an antivirus: DevForge starts all the same */
  }
  const pid = Number(state.pid)
  const dir = ownDir(state.dir)
  if (dir) {
    try {
      writeFileSync(join(dir, DONE), PIXEL, { flag: 'wx' })
    } catch {
      /* closed by its pid below */
    }
  }
  // Removed a little later: mshta may still hold the page for a moment
  const clean = () =>
    dir &&
    setTimeout(() => {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        /* still held: a few kilobytes left in the temporary folder */
      }
    }, 3000)
  if (!Number.isInteger(pid) || pid <= 0) return void clean()
  // A window of 0.6.1 or older does not look for the picture. Still mshta's pid? (it is reused once its
  // program ends). Windows can be slow just after an install (antivirus): time is given, and tried again
  const end = (left: number) =>
    execFile(
      system32('tasklist.exe'),
      ['/FI', `PID eq ${pid}`, '/FI', 'IMAGENAME eq mshta.exe', '/FO', 'CSV', '/NH'],
      { windowsHide: true, timeout: 20_000 },
      (err, out) => {
        if (err && left > 1) return void setTimeout(() => end(left - 1), 1000)
        if (!err && String(out).toLowerCase().includes('"mshta.exe"')) {
          try {
            process.kill(pid)
          } catch {
            /* closed meanwhile */
          }
        }
        clean()
      }
    )
  end(3)
}
