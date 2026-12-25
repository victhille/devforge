import { app, BrowserWindow } from 'electron'
import { SCENE, sceneMotionCss, sceneStyle, sceneSvg } from './forgeScene'

/**
 * After an update the installer starts DevForge with --updated: a small window says so (as Discord does) while
 * the main window loads, so the gap between the installer and the app never looks empty. A static page in a
 * data: URL, no script, no preload: nothing in it can reach the app.
 */
export const startedAfterUpdate = process.argv.includes('--updated')

const MIN_MS = 1200

/** The splash page: static, no script (tested); the scene of the install window, so that one follows the other unseen */
export function splashPage(version: string, fr: boolean): string {
  const line = fr ? 'Ouverture de DevForge…' : 'Opening DevForge…'
  return `<!doctype html><html lang="${fr ? 'fr' : 'en'}"><head><meta charset="utf-8"><title>DevForge</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
${sceneStyle}
html{-webkit-user-select:none;-webkit-app-region:drag}
${sceneMotionCss}
</style></head><body><div class="box">
${sceneSvg}
<p>${line}</p><small>DevForge ${version}</small>
</div></body></html>`
}

/** Shown at once; `closeWith` hides it when the main window is ready, never before MIN_MS (no flash) */
export function showUpdateSplash(fr: boolean): { closeWith: (main: BrowserWindow) => void } {
  const shownAt = Date.now()
  const splash = new BrowserWindow({
    width: SCENE.width,
    height: SCENE.height,
    frame: false,
    resizable: false,
    movable: true,
    skipTaskbar: true,
    show: false,
    backgroundColor: '#121110',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false }
  })
  splash.once('ready-to-show', () => splash.show())
  splash.webContents.on('will-navigate', e => e.preventDefault())
  splash.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(splashPage(app.getVersion(), fr))}`).catch(() => {})
  return {
    closeWith: main => {
      const close = () => setTimeout(() => !splash.isDestroyed() && splash.close(), Math.max(0, MIN_MS - (Date.now() - shownAt)))
      if (main.isVisible()) close()
      else main.once('show', close)
      // A main window that never shows (started hidden) must not leave the splash behind
      setTimeout(() => !splash.isDestroyed() && splash.close(), 15_000)
    }
  }
}
