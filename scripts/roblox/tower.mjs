// Exports the Vanguard Tower landmark (four merged level-10 houses) as a .glb for
// Roblox Studio's 3D Importer: one model "VanguardTower" plus the "Skyhopper" flying
// car on its pad, 1 unit = 1 stud (1 web unit = 5.5 studs).
//   node scripts/roblox/tower.mjs [outDir]     (default roblox-export/Models/landmarks)
import { createRequire } from 'node:module'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createServer } from 'vite'

const out = resolve(process.argv[2] ?? 'roblox-export/Models/landmarks')
mkdirSync(out, { recursive: true })
const server = await createServer({ server: { port: 5199, strictPort: true }, logLevel: 'error' })
await server.listen()
const { chromium } = createRequire(import.meta.url)('playwright')
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? undefined, args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] })
const page = await browser.newPage()
page.on('pageerror', (e) => console.log('page error', e.message))
await page.goto('http://localhost:5199/scripts/roblox/tower.html')
await page.waitForFunction(() => window.ready, null, { timeout: 180000 })
console.log(JSON.stringify(await page.evaluate(() => window.stats)))
for (const [file, which] of [['vanguard-tower.glb', undefined], ['vanguard-tower-only.glb', 'VanguardTower'], ['skyhopper.glb', 'Skyhopper']]) {
  const b64 = await page.evaluate((w) => window.exportGlb(w), which)
  writeFileSync(join(out, file), Buffer.from(b64, 'base64'))
  console.log(file, Math.round(Buffer.from(b64, 'base64').length / 1024), 'KB')
}
await browser.close()
await server.close()
