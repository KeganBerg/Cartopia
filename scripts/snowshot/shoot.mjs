// node scripts/snowshot/shoot.mjs <outDir>   (needs vite on :5173). Winter town in clear, snow and blizzard, phone + desktop.
import { createRequire } from 'node:module'
const { chromium } = createRequire('/opt/node-tools/node_modules/')('playwright')
const [, , out = 'snow-out'] = process.argv
const b = await chromium.launch({ executablePath: process.env.CHROME ?? '/opt/pw-browsers/chromium', args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] })
for (const [form, size] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]]) {
  for (const kind of ['clear', 'snow', 'blizzard']) {
    const p = await b.newPage({ viewport: size, deviceScaleFactor: form === 'phone' ? 2 : 1, hasTouch: form === 'phone' })
    p.on('pageerror', (e) => console.log('error', e.message))
    await p.addInitScript(() => {
      localStorage.setItem('cartopia-flash-warning-hide', '1')
      localStorage.setItem('cartopia.tips', JSON.stringify(['gems', 'goals', 'garage', 'taptip', 'fuel', 'tires', 'crates', 'crew', 'arcade']))
    })
    await p.goto(`http://localhost:5174/?time=0.1&season=winter&weather=${kind}`)
    await p.waitForFunction(() => window.__game, null, { timeout: 90000 })
    await p.locator('#splash button.ld').click({ timeout: 60000 }).catch(() => {})
    await p.waitForSelector('#splash', { state: 'detached', timeout: 20000 }).catch(() => {})
    await p.waitForTimeout(2000)
    await p.evaluate(() => window.__game.setState({ tutorial: 99, panel: null }))
    await p.waitForTimeout(5000)
    await p.evaluate(() => window.__game.setState({ panel: null }))
    await p.waitForTimeout(1500)
    await p.screenshot({ path: `${out}/${form}-${kind}.png` })
    // The free view, zoomed all the way out (the view in Kegan's screenshot).
    await p.evaluate(async () => { const m = await import('/src/scene/freeCam.ts'); m.setFreeCam(true) })
    await p.waitForTimeout(4000)
    await p.evaluate(() => {
      const el = document.querySelector('canvas')
      for (let i = 0; i < 40; i++) el.dispatchEvent(new WheelEvent('wheel', { deltaY: 200, bubbles: true, cancelable: true, clientX: 200, clientY: 300 }))
    })
    await p.waitForTimeout(5000)
    await p.screenshot({ path: `${out}/${form}-${kind}-far.png` })
    await p.close()
  }
}
await b.close()
