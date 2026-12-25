import { describe, expect, it } from 'vitest'
import { installPage } from '../../src/main/services/updates/installWindow'
import { sceneSvg } from '../../src/main/services/updates/forgeScene'
import { splashPage } from '../../src/main/services/updates/splash'

/** The window shown after an update, while DevForge opens again */
describe('update splash', () => {
  it('says DevForge opens, in its language, with its version', () => {
    const fr = splashPage('0.3.0', true)
    expect(fr).toContain('Ouverture de DevForge…')
    expect(fr).toContain('DevForge 0.3.0')
    expect(fr).toContain('lang="fr"')
    expect(splashPage('0.3.0', false)).toContain('Opening DevForge…')
  })

  it('runs nothing: no script, and a policy that allows none', () => {
    const page = splashPage('0.3.0', true)
    expect(page).not.toMatch(/<script/i)
    expect(page).toContain("default-src 'none'")
    // Motion stops for those who ask Windows for less of it
    expect(page).toContain('prefers-reduced-motion:reduce')
  })

  it('draws the same scene as the install window: one follows the other unseen', () => {
    expect(splashPage('0.3.0', true)).toContain(sceneSvg)
    expect(installPage('0.3.0', true)).toContain(sceneSvg)
  })
})
