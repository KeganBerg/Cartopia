// Soft, far-off songs of a few common backyard birds. Every note is a plain
// sine whistle gliding along a pitch path with a slow, rounded envelope: no
// buzzy trills, no triangle/saw/square tones and no fast chip runs. Those read
// as "techy" bleeps on phone speakers (Kegan, 12-13), so they're gone for good
// and src/lib/birdsong.test.ts keeps them out.
import type { Season } from '../scene/season'

export type Species = 'robin' | 'cardinal' | 'chickadee' | 'dove' | 'woodpecker'
export const SPECIES: Species[] = ['robin', 'cardinal', 'chickadee', 'dove', 'woodpecker']

// Birds sit in the background: this is the loudest a single note gets before
// distance, about 12 dB under the old chirps.
export const BIRD_PEAK = 0.012
// At most this many birds sing around town at once (spring mornings).
export const MAX_SINGERS = 2
// Seconds a bird rests between songs.
export const BIRD_REST: [number, number] = [10, 28]

// How common each bird is in each season (relative weights).
const BY_SEASON: Record<Season, Partial<Record<Species, number>>> = {
  spring: { robin: 3, cardinal: 3, chickadee: 1, dove: 2, woodpecker: 1 },
  summer: { robin: 2, cardinal: 3, chickadee: 1, dove: 3 },
  fall: { chickadee: 3, cardinal: 2, dove: 1, woodpecker: 1 },
  winter: { chickadee: 3, cardinal: 2, woodpecker: 1 },
}

export function pickSpecies(season: Season, r = Math.random()): Species {
  const list = Object.entries(BY_SEASON[season]) as [Species, number][]
  let x = r * list.reduce((n, [, w]) => n + w, 0)
  for (const [s, w] of list) if ((x -= w) < 0) return s
  return list[0][0]
}

const rand = (a: number, b: number) => a + Math.random() * (b - a)

type Path = [number, number][] // [fraction of the note, frequency]

// One note: a sine glide that swells in and fades out gently.
function note(ctx: BaseAudioContext, dest: AudioNode, t: number, dur: number, peak: number, path: Path, attack = 0.05) {
  const osc = ctx.createOscillator()
  const g = ctx.createGain()
  osc.type = 'sine'
  osc.frequency.setValueAtTime(path[0][1], t)
  for (const [f, hz] of path.slice(1)) osc.frequency.linearRampToValueAtTime(hz, t + f * dur)
  const a = Math.min(attack, dur * 0.4)
  g.gain.setValueAtTime(0, t)
  g.gain.linearRampToValueAtTime(peak, t + a)
  g.gain.setValueAtTime(peak, t + Math.max(a, dur * 0.5))
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur)
  osc.connect(g).connect(dest)
  osc.start(t)
  osc.stop(t + dur + 0.05)
}

// Schedules one song from time t and returns how long it lasts.
export function sing(ctx: BaseAudioContext, dest: AudioNode, kind: Species, t: number, peak: number, noise?: AudioBuffer): number {
  let s = t
  const n = (dur: number, p: number, path: Path, attack?: number) => note(ctx, dest, s, dur, peak * p, path, attack)
  switch (kind) {
    case 'cardinal': {
      // "cheer... cheer... cheer": a few slow, down-slurred whistles.
      const f = rand(2800, 3300)
      for (let i = Math.floor(rand(2, 4)); i > 0; i--) {
        n(0.3, 1, [[0, f], [0.3, f * 0.96], [1, f * 0.55]], 0.06)
        s += 0.5
      }
      break
    }
    case 'robin': {
      // "cheerily, cheer-up": one or two short phrases of smooth rising and falling carols.
      for (let ph = Math.floor(rand(1, 3)); ph > 0; ph--) {
        for (let i = Math.floor(rand(2, 4)); i > 0; i--) {
          const a = rand(2000, 2500)
          const b = rand(2400, 2900)
          const d = rand(0.22, 0.3)
          n(d, rand(0.75, 1), [[0, a], [0.45, b], [1, a * rand(0.9, 1)]], 0.05)
          s += d + rand(0.1, 0.16)
        }
        s += rand(0.6, 1)
      }
      break
    }
    case 'chickadee': {
      // "fee-bee": two clear, slow whistles, the second lower.
      const f = rand(3300, 3600)
      n(0.4, 1, [[0, f], [1, f * 0.99]], 0.08)
      s += 0.5
      n(0.36, 0.85, [[0, f * 0.87], [1, f * 0.84]], 0.07)
      s += 0.36
      break
    }
    case 'dove': {
      // "coo-OOO-oo... oo... oo": soft, low and hollow.
      const f = rand(480, 540)
      n(0.35, 0.7, [[0, f], [1, f * 1.15]], 0.08)
      s += 0.38
      n(0.5, 1, [[0, f * 1.18], [0.3, f * 1.22], [1, f * 1.0]], 0.08)
      s += 0.6
      n(0.4, 0.7, [[0, f], [1, f * 0.94]], 0.08)
      s += 0.9
      for (let i = 0; i < 3; i++) {
        n(0.5, 0.75, [[0, f * 0.98], [1, f * 0.92]], 0.08)
        s += 0.75
      }
      break
    }
    case 'woodpecker': {
      // A far-off drum roll on a hollow branch: soft knocks that fade.
      if (!noise) break
      const knocks = Math.floor(rand(10, 16))
      const rate = rand(14, 18)
      const body = ctx.createBiquadFilter()
      body.type = 'bandpass'
      body.frequency.value = rand(700, 1000)
      body.Q.value = 4
      body.connect(dest)
      for (let i = 0; i < knocks; i++) {
        const k = ctx.createBufferSource()
        const g = ctx.createGain()
        k.buffer = noise
        const at = s + i / rate
        g.gain.setValueAtTime(peak * 1.5 * (1 - (i / knocks) * 0.6), at)
        g.gain.exponentialRampToValueAtTime(0.0001, at + 0.025)
        k.connect(g).connect(body)
        k.start(at, Math.random())
        k.stop(at + 0.03)
      }
      s += knocks / rate
      break
    }
  }
  return s - t
}
