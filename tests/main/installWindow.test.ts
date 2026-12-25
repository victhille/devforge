import { existsSync, mkdtempSync, writeFileSync } from 'fs'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userData } from '../helpers'

/** `tasklist` answered by the test when it says so (`out`: its lines, or an error first) */
const tasklist = vi.hoisted(() => ({ answers: null as (string | Error)[] | null, calls: 0 }))
vi.mock('child_process', async original => {
  const real = await original<typeof import('child_process')>()
  const execFile = (file: string, args: string[], opts: object, done: (err: Error | null, out: string) => void) => {
    if (!tasklist.answers) return real.execFile(file, args, opts, (err, out) => done(err, String(out)))
    tasklist.calls++
    const a = tasklist.answers.shift() ?? ''
    done(a instanceof Error ? a : null, a instanceof Error ? '' : a)
  }
  return { ...real, execFile, default: { ...real, execFile } }
})
afterEach(() => {
  tasklist.answers = null
  tasklist.calls = 0
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const { closeInstallWindow, installPage } = await import('../../src/main/services/updates/installWindow')

/** The small window shown while the update installs silently (Windows' mshta) */
describe('install window', () => {
  it('is fixed text in DevForge colors, in the chosen language, that closes itself', () => {
    const fr = installPage('0.4.1', true)
    expect(fr).toContain('Installation de la mise à jour…')
    expect(fr).toContain('DevForge 0.4.1')
    expect(fr).toContain('<hta:application')
    expect(fr).toContain('caption="no"')
    // From IE 10 on, mshta ignores the line above and draws a white title bar; IE 9 has no CSS animation
    expect(fr).toContain('content="IE=9"')
    expect(fr).not.toContain('@keyframes')
    // It goes by itself after 2 minutes, whatever happens to the installer
    expect(fr).toContain('setTimeout(function () { window.close(); }, 120000)')
    expect(installPage('0.4.1', false)).toContain('Installing the update…')
    // Nothing from elsewhere: no address, no file, no other script
    expect(fr).not.toMatch(/https?:|file:|src=|ActiveXObject|WScript/i)
    expect(fr.match(/<script/g)).toHaveLength(1)
  })

  it('has a script that reads as code: without it, no animation, no place, no closing', () => {
    // Our own page, cut at its only script
    const script = installPage('0.4.1', true).split('<script>')[1].split('</script>')[0]
    expect(script).toContain('window.close()')
    expect(() => new Function(script)).not.toThrow()
    // IE 9 reads old syntax only
    expect(script).not.toMatch(/=>|\b(let|const)\b|`/)
  })

  it.runIf(process.platform === 'win32')('at startup, ends a window of 0.6.1, tried again when Windows is slow, and only a mshta', async () => {
    vi.useFakeTimers()
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
    const start = (answers: (string | Error)[]) => {
      tasklist.answers = answers
      writeFileSync(join(userData(), 'update-window.json'), JSON.stringify({ pid: 4242 }))
      closeInstallWindow()
    }
    start([new Error('timeout'), '"mshta.exe","4242","Console","1","46 000 Ko"'])
    expect(kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(kill).toHaveBeenCalledExactlyOnceWith(4242)

    kill.mockClear()
    start(['INFO: No tasks are running which match the specified criteria.'])
    await vi.advanceTimersByTimeAsync(5000)
    expect(kill).not.toHaveBeenCalled()

    tasklist.calls = 0
    start([new Error('1'), new Error('2'), new Error('3'), '"mshta.exe","4242"'])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(tasklist.calls).toBe(3)
    expect(kill).not.toHaveBeenCalled()
  })

  it('takes only a real version number', () => {
    const page = installPage('1.0.0"><script>alert(1)</script>', true)
    expect(page).not.toContain('alert(1)')
    expect(installPage('1.0.0-beta.1', true)).toContain('DevForge 1.0.0-beta.1')
  })

  it.runIf(process.platform === 'win32')('at startup, tells the window that DevForge is back: it closes by itself', () => {
    // The temporary folder of the tests is the profile's
    const dir = mkdtempSync(join(userData(), 'devforge-update-'))
    writeFileSync(join(userData(), 'update-window.json'), JSON.stringify({ pid: 0, dir }))
    closeInstallWindow()
    expect(existsSync(join(dir, 'done.gif'))).toBe(true)
    expect(installPage('0.4.1', true)).toContain("i.src = 'done.gif?'")
    // Never in a folder that is not the window's own: another name, or the right name elsewhere
    const elsewhere = mkdtempSync(join(userData(), 'elsewhere-'))
    for (const other of [elsewhere, mkdtempSync(join(elsewhere, 'devforge-update-'))]) {
      writeFileSync(join(userData(), 'update-window.json'), JSON.stringify({ pid: 0, dir: other }))
      closeInstallWindow()
      expect(existsSync(join(other, 'done.gif'))).toBe(false)
    }
  })

  it('at startup, forgets the window, and never kills a program that is not its mshta', async () => {
    // A pid that is not mshta's (this test itself): left alone, the state forgotten
    const stateFile = join(userData(), 'update-window.json')
    writeFileSync(stateFile, JSON.stringify({ pid: process.pid, dir: join(userData(), 'elsewhere') }))
    closeInstallWindow()
    expect(existsSync(stateFile)).toBe(process.platform !== 'win32')
    await new Promise(r => setTimeout(r, 2500))
    // Still running: this test was not killed
    expect(process.pid).toBeGreaterThan(0)
    // Nothing to do without the file, or with a broken one
    expect(() => closeInstallWindow()).not.toThrow()
    for (const broken of ['{not json', 'null']) {
      writeFileSync(stateFile, broken)
      expect(() => closeInstallWindow()).not.toThrow()
    }
  })
})
