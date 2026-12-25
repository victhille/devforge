import { app, BrowserWindow, globalShortcut, screen } from 'electron'
import { join } from 'path'
import type { AppSettings, LauncherToMain } from '@shared/types'
import { guardNavigation } from './lib/windowGuards'
import { present, testOffscreen } from './lib/present'

/**
 * The global launcher: a floating search box over any application, opened by
 * a system shortcut (Ctrl+Alt+Space by default). Its window is a whole page of
 * its own (about 40 MB): made at the first opening, kept hidden so the next
 * ones are instant, and let go after a while unused. What it opens or runs
 * in DevForge goes to the main window.
 */

export const DEFAULT_LAUNCHER_SHORTCUT = 'CommandOrControl+Alt+Space'
const SIZE = { width: 680, height: 460 }
const KEEP_MS = 10 * 60_000

let win: BrowserWindow | null = null
let mainWin: BrowserWindow | null = null
let shortcut: string | null = null
/** The shortcut was asked for but another application owns it */
let shortcutTaken = false
/** Lets the window go once unused for KEEP_MS */
let idle: NodeJS.Timeout | undefined

const launcherWindow = () => (win && !win.isDestroyed() ? win : null)

function create(): BrowserWindow {
  const w = new BrowserWindow({
    ...SIZE,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    title: 'DevForge',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  win = w
  w.setAlwaysOnTop(true, 'pop-up-menu')
  guardNavigation(w)
  // Clicking elsewhere closes it, like Windows' own search
  w.on('blur', () => {
    if (!testOffscreen) hide()
  })
  w.on('closed', () => {
    if (win === w) win = null
  })
  const devUrl = !app.isPackaged && process.env['ELECTRON_RENDERER_URL']
  if (devUrl) w.loadURL(`${devUrl}/launcher.html`)
  else w.loadFile(join(__dirname, '../renderer/launcher.html'))
  return w
}

/** Centered on the display under the mouse, a third from the top */
function place(w: BrowserWindow): void {
  const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
  w.setBounds({ x: Math.round(wa.x + (wa.width - SIZE.width) / 2), y: Math.round(wa.y + wa.height / 5), ...SIZE })
}

export function showLauncher(): void {
  clearTimeout(idle)
  const w = launcherWindow()
  if (w) {
    place(w)
    w.webContents.send('launcher:shown')
    present(w)
    return
  }
  // The first time (or after a long while): shown as soon as it is drawn
  const made = create()
  made.once('ready-to-show', () => {
    place(made)
    present(made)
  })
}

export function hide(): void {
  const w = launcherWindow()
  if (!w?.isVisible()) return
  w.hide()
  clearTimeout(idle)
  idle = setTimeout(letGo, KEEP_MS)
}

function letGo(): void {
  clearTimeout(idle)
  launcherWindow()?.destroy()
  win = null
}

function toggle(): void {
  const w = launcherWindow()
  if (w?.isVisible()) hide()
  // Pressed again while it is being made: it is on its way
  else if (!w?.webContents.isLoading()) showLauncher()
}
// The tests cannot press a system shortcut
if (testOffscreen) app.on('devforge-test:launcher' as 'activate', toggle)

function unregister(): void {
  if (shortcut) globalShortcut.unregister(shortcut)
  shortcut = null
}

/** Applies the settings: shortcut taken, or nothing left of the launcher */
export function applyLauncher(settings: Pick<AppSettings, 'launcherEnabled' | 'launcherShortcut'>): void {
  unregister()
  shortcutTaken = false
  if (!settings.launcherEnabled) return letGo()
  const accel = settings.launcherShortcut || DEFAULT_LAUNCHER_SHORTCUT
  try {
    if (globalShortcut.register(accel, toggle)) shortcut = accel
    else shortcutTaken = true
  } catch {
    shortcutTaken = true
  }
}

export const launcherState = () => ({ shortcut: shortcut?.replace('CommandOrControl', 'Ctrl') ?? null, taken: shortcutTaken })

/** Something to do in the main window: it comes to the front first */
export function toMain(message: LauncherToMain): void {
  hide()
  const m = mainWin
  if (!m || m.isDestroyed()) return
  if (m.isMinimized()) m.restore()
  present(m)
  m.webContents.send('launcher:to-main', message)
}

export function initLauncher(main: BrowserWindow, settings: AppSettings): void {
  mainWin = main
  main.on('closed', () => {
    mainWin = null
    disposeLauncher()
  })
  applyLauncher(settings)
}

export function disposeLauncher(): void {
  unregister()
  letGo()
}
