// Kegan (12-13): the old synth birds sounded like "techy bit noise" and the
// chirps were far too loud. These checks keep the buzzy, bleepy birds from
// coming back and keep every song quiet and in the background.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { BIRD_PEAK, BIRD_REST, MAX_SINGERS, SPECIES, pickSpecies, sing } from './birdsong'

// Just enough of an AudioContext to see what a song builds.
function fakeCtx() {
  const oscTypes: string[] = []
  const peaks: number[] = []
  let paramLinks = 0
  const param = () => ({
    value: 0,
    setValueAtTime(v: number) { peaks.push(v); return this },
    linearRampToValueAtTime(v: number) { peaks.push(v); return this },
    exponentialRampToValueAtTime() { return this },
  })
  const node = (extra: object = {}) => {
    const n = {
      ...extra,
      connect(to: unknown) {
        // A node wired into an AudioParam (an LFO on a pitch or volume) is a trill or buzz.
        if (to && typeof to === 'object' && 'setValueAtTime' in to && !('connect' in to)) paramLinks++
        return to
      },
      start() {},
      stop() {},
    }
    return n
  }
  const ctx = {
    createOscillator() {
      const o = node({ frequency: { value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } }) as { type?: string }
      return new Proxy(o, { set(t, k, v) { if (k === 'type') oscTypes.push(v); (t as Record<string | symbol, unknown>)[k] = v; return true } })
    },
    createGain: () => node({ gain: param() }),
    createBiquadFilter: () => node({ frequency: { value: 0 }, Q: { value: 0 } }),
    createBufferSource: () => node(),
  } as unknown as BaseAudioContext
  return { ctx, oscTypes, peaks, links: () => paramLinks }
}

describe('birdsong', () => {
  it('only has soft whistling birds: no sparrow cheeps, finch twitter or jay squawks', () => {
    expect([...SPECIES].sort()).toEqual(['cardinal', 'chickadee', 'dove', 'robin', 'woodpecker'])
    for (const s of ['winter', 'spring', 'summer', 'fall'] as const)
      for (let r = 0; r < 1; r += 0.01) expect(SPECIES).toContain(pickSpecies(s, r))
  })

  it('sings plain sine whistles with no trill or buzz, never louder than the peak', () => {
    for (const kind of SPECIES) {
      for (let k = 0; k < 30; k++) {
        const f = fakeCtx()
        const noise = {} as AudioBuffer
        const len = sing(f.ctx, {} as AudioNode, kind, 0, BIRD_PEAK, noise)
        expect(len).toBeGreaterThan(0)
        expect(len).toBeLessThan(6)
        for (const t of f.oscTypes) expect(t).toBe('sine')
        expect(f.links()).toBe(0)
        expect(Math.max(...f.peaks)).toBeLessThanOrEqual(BIRD_PEAK * 1.5 + 1e-9)
      }
    }
  })

  it('keeps birds quiet, few and unhurried', () => {
    expect(BIRD_PEAK).toBeLessThanOrEqual(0.015)
    expect(MAX_SINGERS).toBeLessThanOrEqual(2)
    expect(BIRD_REST[0]).toBeGreaterThanOrEqual(8)
  })

  it('has no buzzy oscillator shapes or trills in the source', () => {
    const src = readFileSync('src/lib/birdsong.ts', 'utf8').replace(/\/\/.*$/gm, '')
    expect(src).not.toMatch(/sawtooth|square|triangle|trill|createPeriodicWave/)
    // The town sounds use the shared constants, not their own louder numbers.
    const amb = readFileSync('src/lib/ambience.ts', 'utf8')
    expect(amb).toMatch(/BIRD_PEAK \*/)
    expect(amb).toMatch(/MAX_SINGERS/)
  })
})
