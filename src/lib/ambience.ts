// Ambient town sounds that follow the clock and the season, synthesised with
// Web Audio so the game still ships no audio files. Days bring traffic,
// distant chatter and birds (cicadas in summer, crows in winter); nights bring
// crickets, spring peepers and owls, and a muffled beat from an open nightclub.
import { audioContext, audioOut, hornJingles, iceCreamJingle, isMuted, onMuteChange } from './sound'
import { dayPhase, isNight, nightAmount } from '../game/clock'
import { SEASON, type Season } from '../scene/season'
import { onTownHold, townHeld } from '../scene/renderGate'
import { useGame } from '../game/store'
import { carDef, type Body } from '../game/data'
import { liveTraffic } from '../scene/traffic/live'
import type { Agent } from '../scene/traffic/sim'
import { toWorld } from '../scene/grid'
import { BIRD_PEAK, BIRD_REST, MAX_SINGERS, pickSpecies, sing, type Species } from './birdsong'
import { onThunder, weatherNow } from '../game/weather'
import { GROOVES, type BassTone, type Groove, type KickTone, type LeadTone, type Tone } from './clubGrooves'
import { deckAt, sixAt, sixteenthMs, wallOf, type Deck } from './clubSet'
import { DAY_MS } from '../game/clock'
import { clubHit, type CueKind } from './clubBeat'
import { technoOn } from '../game/techno'

// How much of each layer plays, 0 to 1, for how dark it is and the season.
export type Mix = {
  traffic: number
  chatter: number
  birds: number
  crows: number
  cicadas: number
  leaves: number
  wind: number
  crickets: number
  peepers: number
  owls: number
  yard: number // mowers and sprinklers
  dogs: number
  nightlife: number // far-off music and people out late
}

export function ambientMix(night: number, season: Season): Mix {
  const day = 1 - night
  const by = (v: Record<Season, number>) => v[season]
  return {
    traffic: day * 0.9 + night * 0.2,
    chatter: day * by({ winter: 0.45, spring: 0.9, summer: 1, fall: 0.8 }) + night * by({ winter: 0.12, spring: 0.22, summer: 0.3, fall: 0.22 }),
    birds: day * by({ winter: 0.1, spring: 1, summer: 0.75, fall: 0.35 }),
    crows: day * by({ winter: 0.8, spring: 0.15, summer: 0.1, fall: 0.5 }),
    cicadas: day * by({ winter: 0, spring: 0, summer: 0.85, fall: 0.15 }),
    leaves: (0.5 + 0.5 * day) * by({ winter: 0, spring: 0.25, summer: 0.3, fall: 0.85 }),
    wind: by({ winter: 0.75, spring: 0.3, summer: 0.15, fall: 0.5 }) + night * 0.1,
    crickets: night * by({ winter: 0, spring: 0.2, summer: 1, fall: 0.7 }),
    peepers: night * by({ winter: 0, spring: 1, summer: 0.3, fall: 0 }),
    owls: night * by({ winter: 0.7, spring: 0.4, summer: 0.4, fall: 0.7 }),
    yard: day * by({ winter: 0, spring: 0.6, summer: 1, fall: 0.25 }),
    dogs: day * 0.8 + night * 0.15,
    nightlife: night * by({ winter: 0.5, spring: 0.75, summer: 1, fall: 0.8 }),
  }
}

// The parts of the weather the sounds follow (see src/game/weather.ts), all 0..1.
export type Sky = { rain: number; snow: number; wind: number; wet: number }
export const CALM: Sky = { rain: 0, snow: 0, wind: 0, wet: 0 }

// Rain and snow send birds, bugs and people indoors.
export function weatherMix(m: Mix, sky: Sky): Mix {
  const wet = Math.max(sky.rain, sky.snow)
  return {
    ...m,
    birds: m.birds * (1 - 0.85 * wet),
    chatter: m.chatter * (1 - 0.6 * wet),
    yard: m.yard * (1 - wet),
    dogs: m.dogs * (1 - 0.5 * wet),
    cicadas: m.cicadas * (1 - sky.rain),
    crickets: m.crickets * (1 - 0.7 * sky.rain),
    traffic: m.traffic * (1 - 0.4 * sky.snow),
    leaves: Math.min(1, m.leaves + sky.wind * 0.5 * (m.leaves > 0 ? 1 : 0)),
    wind: Math.min(1, m.wind + sky.wind),
  }
}

const rand = (a: number, b: number) => a + Math.random() * (b - a)
const chance = (perSecond: number, dt: number) => Math.random() < perSecond * dt

// Noise and echo buffers, made once per audio context: they're read-only once playing, and
// building them (a few hundred thousand random samples) froze the page for a moment every time
// the town's sounds started again, as on leaving the Crate Depot.
const made = new WeakMap<BaseAudioContext, Map<string, AudioBuffer>>()
export function keptBuffer(ctx: BaseAudioContext, key: string, make: () => AudioBuffer) {
  let m = made.get(ctx)
  if (!m) made.set(ctx, (m = new Map()))
  let b = m.get(key)
  if (!b) m.set(key, (b = make()))
  return b
}

export function noiseBuffer(ctx: BaseAudioContext, seconds: number, brown: boolean) {
  const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * seconds), ctx.sampleRate)
  const d = buf.getChannelData(0)
  let last = 0
  for (let i = 0; i < d.length; i++) {
    const w = Math.random() * 2 - 1
    if (brown) {
      last = (last + 0.02 * w) / 1.02
      d[i] = last * 3.5
    } else d[i] = w
  }
  // Brown noise wanders, so its end and start don't meet: looped as a bed
  // (traffic, wind, rain) that jump thumps every few seconds. Tilt it so they do.
  if (brown) {
    const n = d.length - 1
    const step = d[n] - d[0]
    for (let i = 0; i <= n; i++) d[i] -= (step * i) / n
  }
  return buf
}

type Voice = { o: OscillatorNode; g: GainNode; next: number }
// An open nightclub in town: where it is on screen (-1 left .. 1 right), and
// how close it sounds (1 on screen, quieter the further off screen it is).
export type Club = { pan: number; near?: number }

// The club's kick and bass notes swell in over 30 ms, so they're heard about
// 27 ms after they start (measured on offline renders, scripts/clubav). The
// lights' cues are timed to that, and the clap's to its loudest burst.
const SWELL = 0.027
// Where a point in the town sits left to right on screen, -1..1, and how close
// it sounds, 0..1 (both set by the scene).
let ear = (x: number, z: number) => Math.max(-1, Math.min(1, (x - z) / 40))
let earNear = (_x: number, _z: number) => 1
export function setEar(f: (x: number, z: number) => number, near?: (x: number, z: number) => number) {
  ear = f
  if (near) earNear = near
}
// A bird singing from one spot, repeating its song now and then like a real one.
type Singer = { kind: Species; pan: number; dist: number; next: number }

// A short room-like echo tail (decaying stereo noise), so sounds sit in a space.
function echoTail(ctx: BaseAudioContext, seconds: number, random = Math.random) {
  const buf = ctx.createBuffer(2, Math.floor(ctx.sampleRate * seconds), ctx.sampleRate)
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c)
    let lp = 0
    // Plain multiplies, not Math.pow: this runs for every sample when the town's sounds first
    // start, often on a tap, and pow made that tap stall on a slow phone.
    const quiet = ctx.sampleRate * 0.012
    for (let i = 0; i < d.length; i++) {
      const q = 1 - i / d.length
      lp += 0.35 * (random() * 2 - 1 - lp) // soften the highs a little
      d[i] = i < quiet ? 0 : lp * q * q * q
    }
  }
  return buf
}

// The sound graph and its scheduler. step() is called a few times a second
// and schedules a little ahead, so it also drives an offline render in tests.
export class Soundscape {
  private ctx: BaseAudioContext
  private out: GainNode
  private white: AudioBuffer
  private brown: AudioBuffer
  private sources: AudioScheduledSourceNode[] = []
  private traffic: GainNode
  private trafficTone: BiquadFilterNode
  private wind: GainNode
  private murmur: GainNode
  private music: GainNode
  private wall: BiquadFilterNode
  private thump: GainNode
  private gritTone: BiquadFilterNode
  private musicPan: StereoPannerNode | null
  private keys: BiquadFilterNode
  private hats: GainNode
  private duck: GainNode
  private verb: GainNode
  private crush: WaveShaperNode
  private doorUntil = 0
  // The next sixteenth of the club's track to schedule (-1: start afresh), the
  // night it belongs to, and where the wall clock sits against the audio clock
  // (ms at audio time 0).
  private nextSix = -1
  private night = 0
  private wallOff = NaN
  // The wall clock at an audio time (ms), which the club's set runs on.
  // Offline renders replace it to film any moment of the set.
  wallAt = (t: number) => Date.now() + (t - this.ctx.currentTime) * 1000
  // Told of every club note as it's scheduled, for the club's lights: when it
  // will be heard (t in the audio clock), which part, how strongly, which groove.
  onHit: ((t: number, kind: CueKind, amt: number, groove: number) => void) | null = null
  // The Techno Night track is playing, so the club's own music stops.
  techno = false
  private vowels: BiquadFilterNode[]
  private howl: GainNode
  private howlTone: BiquadFilterNode
  private rain: GainNode
  private downpour: GainNode
  private wet = 0
  private windTone: BiquadFilterNode
  private leaves: GainNode
  private cicada: GainNode
  private chorus: GainNode
  private crickets: Voice[]
  private peepers: Voice[]
  private gustAt = 0
  private cicadaAt = 0
  private cicadaOn = false
  private last = -1
  private room: ConvolverNode
  private singers: Singer[] = []

  constructor(ctx: BaseAudioContext, dest: AudioNode) {
    this.ctx = ctx
    this.out = ctx.createGain()
    this.out.gain.value = 0
    this.out.connect(dest)
    this.white = keptBuffer(ctx, 'white', () => noiseBuffer(ctx, 2, false))
    this.brown = keptBuffer(ctx, 'brown', () => noiseBuffer(ctx, 4, true))
    this.room = ctx.createConvolver()
    this.room.buffer = keptBuffer(ctx, 'room', () => echoTail(ctx, 1.6))
    this.room.connect(this.out)

    // Beds: looping noise shaped into a steady layer, faded in and out by step().
    this.trafficTone = this.filter('lowpass', SEASON === 'winter' ? 170 : 300) // snow muffles the town
    this.traffic = this.bed(this.brown, this.trafficTone)
    // Wind loses its sub-bass rumble: phones can't play it, and it only ate headroom.
    this.wind = ctx.createGain()
    this.windTone = this.filter('lowpass', 400)
    this.windTone.connect(this.filter('highpass', 110, this.wind))
    this.bed(this.brown, this.windTone, this.wind)
    // People out and about: a soft hubbub of breath-like voices, too far off to
    // make out words, made from noise through moving vowel-like bands.
    this.murmur = ctx.createGain()
    const voice = this.filter('lowpass', 1800, this.murmur)
    this.vowels = [420, 1100, 650].map((f, i) => this.filter('bandpass', f, voice, i === 1 ? 5 : 7))
    const split = ctx.createGain()
    this.vowels.forEach((v) => split.connect(v))
    this.bed(this.white, split, this.murmur)
    // Club music heard through the walls: everything but the bass is soaked up.
    this.music = ctx.createGain()
    this.music.gain.value = 0
    this.musicPan = ctx.createStereoPanner ? ctx.createStereoPanner() : null
    this.wall = this.filter('lowpass', 400, this.music)
    if (this.musicPan) this.music.connect(this.musicPan).connect(this.out)
    else this.music.connect(this.out)
    // Phone speakers can't play deep bass, so the kick and bassline also go
    // through a little overdrive whose upper-bass harmonics they can play.
    this.thump = ctx.createGain()
    this.thump.connect(this.wall)
    const drive = ctx.createWaveShaper()
    const curve = new Float32Array(1024)
    for (let i = 0; i < curve.length; i++) curve[i] = Math.tanh(((i / (curve.length - 1)) * 2 - 1) * 5)
    drive.curve = curve
    this.gritTone = this.filter('lowpass', 900, this.music)
    const grit = ctx.createGain()
    grit.gain.value = 0.5
    this.thump.connect(drive).connect(this.filter('highpass', 160)).connect(grit).connect(this.gritTone)
    // Chord stabs come through the walls a little brighter than the bass, and
    // the hi-hats only leak out when you're close (or someone opens the door).
    // The chords, pads and hooks duck under every kick (sidechain pumping),
    // and the hooks get a long hall reverb that pumps with them.
    this.duck = ctx.createGain()
    this.duck.connect(this.music)
    this.keys = this.filter('lowpass', 900, this.duck)
    this.verb = ctx.createGain()
    this.verb.gain.value = 0.35
    const hall = ctx.createConvolver()
    // Its own fixed noise, so building it doesn't disturb the town's random sounds.
    let seed = 7
    hall.buffer = keptBuffer(ctx, 'hall', () => echoTail(ctx, 2.6, () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646))
    this.verb.connect(this.filter('highpass', 250, hall))
    hall.connect(this.keys)
    this.hats = ctx.createGain()
    this.hats.gain.value = 0
    this.hats.connect(this.music)
    // A hardstyle kick's distorted, pitched tail: driven hard, its mids get
    // through the walls.
    this.crush = ctx.createWaveShaper()
    const hard = new Float32Array(1024)
    for (let i = 0; i < hard.length; i++) hard[i] = Math.tanh(((i / (hard.length - 1)) * 2 - 1) * 14)
    this.crush.curve = hard
    const crushGain = ctx.createGain()
    crushGain.gain.value = 0.05
    this.crush.connect(this.filter('lowpass', 1400)).connect(crushGain).connect(this.wall)
    const echo = ctx.createGain()
    echo.gain.value = 0.3
    this.music.connect(echo).connect(this.room)
    // Strong wind whistles round corners: a narrow band that slides with the gusts.
    this.howlTone = this.filter('bandpass', 600, undefined, 10)
    this.howl = this.bed(this.white, this.howlTone)
    // Rain: a bright hiss of drops, and a low roar when it pours.
    this.rain = ctx.createGain()
    const drops = this.filter('highpass', 900)
    drops.connect(this.filter('lowpass', 7500, this.rain))
    this.bed(this.white, drops, this.rain)
    this.downpour = this.bed(this.brown, this.filter('lowpass', 600))
    this.leaves = ctx.createGain()
    const hiss = this.filter('highpass', 2800)
    hiss.connect(this.filter('lowpass', 7000, this.leaves))
    this.bed(this.white, hiss, this.leaves)
    // Cicadas and a far-off cricket chorus: narrow noise bands, pulsed fast.
    this.cicada = this.pulsed(5200, 5, 150)
    this.chorus = this.pulsed(4600, 22, 26)
    this.crickets = [0, 1, 2].map((i) => this.voice(rand(4300, 4900), [-0.6, 0.5, 0.1][i]))
    this.peepers = [0, 1, 2].map((i) => this.voice(2800, [0.55, -0.4, -0.05][i]))
  }

  private filter(type: BiquadFilterType, freq: number, to?: AudioNode, q = 0.7) {
    const f = this.ctx.createBiquadFilter()
    f.type = type
    f.frequency.value = freq
    f.Q.value = q
    if (to) f.connect(to)
    return f
  }

  // Where a one-off sound plays from: a stereo position, plus some echo.
  private pan(p: number, wet = 0.2): AudioNode {
    const s: AudioNode = this.ctx.createStereoPanner ? this.ctx.createStereoPanner() : this.ctx.createGain()
    if ('pan' in s) (s as StereoPannerNode).pan.value = p
    s.connect(this.out)
    const w = this.ctx.createGain()
    w.gain.value = wet
    s.connect(w).connect(this.room)
    return s
  }

  // Far-off sounds are duller, quieter and echoier (dist 0 near, 1 far).
  private spot(p: number, dist: number) {
    return this.filter('lowpass', 9000 - dist * 6000, this.pan(p, 0.15 + dist * 0.4))
  }

  private noiseHit(t: number, dur: number, peak: number, dest: AudioNode, buf = this.white) {
    const src = this.ctx.createBufferSource()
    const g = this.ctx.createGain()
    src.buffer = buf
    g.gain.setValueAtTime(peak, t)
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur)
    src.connect(g).connect(dest)
    src.start(t, rand(0, 1))
    src.stop(t + dur + 0.02)
  }

  private bed(buf: AudioBuffer, into: AudioNode, gain?: GainNode) {
    const g = gain ?? this.ctx.createGain()
    g.gain.value = 0
    const src = this.ctx.createBufferSource()
    src.buffer = buf
    src.loop = true
    src.connect(into)
    if (!gain) into.connect(g)
    g.connect(this.out)
    src.start(0, rand(0, buf.duration))
    this.sources.push(src)
    return g
  }

  private pulsed(freq: number, q: number, rate: number) {
    const band = this.filter('bandpass', freq, undefined, q)
    const am = this.ctx.createGain()
    am.gain.value = 0.5
    const lfo = this.ctx.createOscillator()
    const depth = this.ctx.createGain()
    lfo.frequency.value = rate
    depth.gain.value = 0.5
    lfo.connect(depth).connect(am.gain)
    lfo.start()
    this.sources.push(lfo)
    const g = this.ctx.createGain()
    band.connect(am).connect(g)
    return this.bed(this.white, band, g)
  }

  private voice(freq: number, p: number): Voice {
    const o = this.ctx.createOscillator()
    const g = this.ctx.createGain()
    o.frequency.value = freq
    g.gain.value = 0
    o.connect(g).connect(this.pan(p))
    o.start()
    this.sources.push(o)
    return { o, g, next: 0 }
  }

  // A one-off tone: an oscillator with a quick envelope, cleaned up after.
  private blip(t: number, dur: number, peak: number, p: number | null, setup: (o: OscillatorNode) => void, through?: (n: AudioNode) => AudioNode) {
    const o = this.ctx.createOscillator()
    const g = this.ctx.createGain()
    setup(o)
    g.gain.setValueAtTime(0.0001, t)
    g.gain.exponentialRampToValueAtTime(peak, t + Math.min(0.03, dur / 3))
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur)
    const dest = p === null ? this.out : this.pan(p)
    o.connect(g).connect(through ? through(dest) : dest)
    o.start(t)
    o.stop(t + dur + 0.05)
  }

  stop() {
    for (const s of this.sources) {
      try {
        s.stop()
      } catch {
        /* never started */
      }
    }
    this.out.disconnect()
  }

  // Fade the whole soundscape to a volume (0 silences it).
  level(v: number, t: number, fade = 0.6) {
    this.out.gain.setTargetAtTime(v, t, fade)
  }

  step(t: number, night: number, season: Season, club: Club | boolean | null, sky: Sky = CALM) {
    const dt = this.last < 0 ? 0.2 : Math.min(1, t - this.last)
    this.last = t
    const m = weatherMix(ambientMix(night, season), sky)
    const fade = (g: GainNode, v: number) => g.gain.setTargetAtTime(v, t, 1.5)
    this.wet = sky.wet

    fade(this.rain, sky.rain * 0.05)
    fade(this.downpour, sky.rain * sky.rain * 0.08)
    // Water dripping off gutters and leaves after (and during) rain.
    if (chance(sky.wet * 2.5, dt)) this.drip(t + rand(0, 0.2))

    fade(this.traffic, m.traffic * 0.09)
    // The hubbub swells and dips as voices come and go.
    this.vowels.forEach((v, i) => v.frequency.setTargetAtTime([rand(300, 750), rand(900, 1900), rand(500, 900)][i], t, 0.08))
    // Outside an open club there's a little crowd hanging about.
    const crowd = m.chatter + (club ? 0.3 * m.nightlife : 0)
    this.murmur.gain.setTargetAtTime(crowd * rand(0.4, 1) * 0.045, t, 0.12)
    fade(this.chorus, m.crickets * 0.07 + m.peepers * 0.02)
    // Wind comes in gusts, and leaves rustle with it.
    if (t >= this.gustAt) {
      const gust = Math.random()
      this.gustAt = t + rand(2, 6)
      this.windTone.frequency.setTargetAtTime(300 + gust * 600, t, 1.2)
      if (gust > 0.75 && season !== 'summer') this.chimes(t + 0.5, m.wind)
      fade(this.wind, m.wind * (0.03 + gust * 0.08))
      this.howlTone.frequency.setTargetAtTime(450 + gust * 500, t, 0.8)
      fade(this.howl, sky.wind * sky.wind * gust * 0.07)
      fade(this.leaves, m.leaves * (0.004 + gust * gust * 0.03))
    }
    // Cicadas swell for a while, then rest.
    if (t >= this.cicadaAt) {
      this.cicadaOn = !this.cicadaOn && Math.random() < 0.8
      this.cicadaAt = t + (this.cicadaOn ? rand(8, 14) : rand(6, 16))
      this.cicada.gain.setTargetAtTime(this.cicadaOn ? m.cicadas * 0.05 : 0, t, this.cicadaOn ? 2.5 : 1.8)
    }

    // Crickets chirp in threes; more of them join as the night deepens.
    this.crickets.forEach((c, i) => {
      const on = m.crickets > [0.1, 0.4, 0.7][i]
      while (on && c.next < t + 0.4) {
        const at = Math.max(c.next, t)
        for (let k = 0; k < 3; k++) {
          const s = at + k * 0.04
          c.g.gain.setValueAtTime(0, s)
          c.g.gain.linearRampToValueAtTime(0.04 * m.crickets, s + 0.006)
          c.g.gain.linearRampToValueAtTime(0, s + 0.022)
        }
        c.next = at + rand(0.55, 0.85) + (Math.random() < 0.08 ? rand(1.5, 4) : 0)
      }
      if (!on) c.next = t
    })
    // Spring peepers: short rising whistles.
    this.peepers.forEach((c, i) => {
      const on = m.peepers > [0.1, 0.35, 0.6][i]
      while (on && c.next < t + 0.4) {
        const at = Math.max(c.next, t)
        const f = rand(2700, 3000)
        c.o.frequency.setValueAtTime(f * 0.88, at)
        c.o.frequency.linearRampToValueAtTime(f * 1.06, at + 0.11)
        c.g.gain.setValueAtTime(0, at)
        c.g.gain.linearRampToValueAtTime(0.03 * m.peepers, at + 0.03)
        c.g.gain.linearRampToValueAtTime(0, at + 0.13)
        c.next = at + rand(0.9, 1.5) + (Math.random() < 0.1 ? rand(1, 3) : 0)
      }
      if (!on) c.next = t
    })

    const at = t + rand(0.05, 0.3)
    if (chance(0.11 * m.traffic, dt)) this.carPass(at)
    if (chance(0.006 * m.traffic * (1 - night), dt)) this.horn(at)
    this.birds(t, m.birds, season)
    if (chance(0.025 * m.dogs, dt)) this.dog(at)
    if (chance(0.03 * m.traffic * (1 - night), dt)) this.door(at)
    if (season !== 'winter' && chance(0.008 * m.chatter, dt)) this.bell(at)
    if (chance(0.004 * (1 - night), dt)) this.plane(at)
    if (chance(0.006 * m.yard, dt)) this.mower(at)
    if (chance(0.004 * m.yard, dt)) this.sprinkler(at)
    if (chance(0.004 * (1 - night) * (season === 'winter' ? 0.3 : 1), dt)) this.hammer(at)
    if (chance(0.02 * m.crows, dt)) this.crow(at)
    if (chance(0.022 * m.owls, dt)) this.owl(at)

    this.clubMusic(t, club)
  }

  // Night music: dance music thumping through the walls of your own nightclub
  // while it's open. Every night it plays a different track (clubSet.ts,
  // clubGrooves.ts), on the wall clock so every town hears the same moment of
  // it. Every so often someone opens the door and the music spills out bright.
  private clubMusic(t: number, club: Club | boolean | null) {
    // Only a town with its own nightclub hears it, louder the closer it is.
    // During Techno Night the event track takes over and the club falls quiet.
    const near = !club || this.techno ? 0 : typeof club === 'object' ? (club.near ?? 1) : 1
    // (0.44: the hall reverb makes the music stereo, so the panner no longer
    // takes 3 dB off it as it does a mono sound.)
    const level = 0.44 * near
    if (near > 0.6 && t > this.doorUntil + 4 && Math.random() < 0.025) this.doorUntil = t + rand(1.8, 3)
    const door = near > 0.6 && t < this.doorUntil ? 1 : 0
    this.music.gain.setTargetAtTime(level * (1 + door * 0.25), t, door ? 0.15 : 2)
    // Further off, the walls and distance soak up more of the top end. Up
    // close the hook and chords come through clearly enough to tell the
    // night's track from the last.
    this.wall.frequency.setTargetAtTime(door ? 1600 : 260 + 440 * near, t, door ? 0.15 : 1)
    this.keys.frequency.setTargetAtTime(door ? 3200 : 450 + 1250 * near, t, door ? 0.15 : 1)
    this.hats.gain.setTargetAtTime(door ? 0.5 : 0.14 * near * near, t, door ? 0.15 : 1)
    this.gritTone.frequency.setTargetAtTime(650 + 450 * near, t, 1)
    if (this.musicPan) this.musicPan.pan.setTargetAtTime(typeof club === 'object' && club ? club.pan * 0.8 : 0.4, t, 0.5)
    if (level < 0.01) {
      this.nextSix = -1
      return
    }
    // Keep one steady mapping from the wall clock to the audio clock, so the
    // notes don't jitter with each reading; only re-sync if it drifts.
    const off = this.wallAt(t) - t * 1000
    if (!(Math.abs(off - this.wallOff) < 30)) {
      this.wallOff = off
      this.nextSix = -1
    }
    const audioAt = (night: number, n: number) => (wallOf(night, n) - this.wallOff) / 1000
    if (this.nextSix < 0 || audioAt(this.night, this.nextSix) < t) {
      const p = sixAt((t + 0.1) * 1000 + this.wallOff)
      this.night = p.night
      this.nextSix = p.n + 1
    }
    for (;;) {
      // When a new night starts (only while a live event holds the club open
      // through it), its track takes over on the very next sixteenth: no gap.
      if (wallOf(this.night, this.nextSix) >= (this.night + 1) * DAY_MS) {
        this.night++
        this.nextSix = 0
      }
      const at = audioAt(this.night, this.nextSix)
      if (at >= t + 0.5) break
      const n = this.nextSix++
      const d = deckAt(this.night, n)
      // The dancers keep the beat even through a breakdown.
      if (n % 4 === 0) this.onHit?.(at + SWELL, 'beat', 0, d.groove)
      this.playDeck(d, at)
    }
  }

  // One sixteenth of the night's track.
  private playDeck(d: Deck, at: number) {
    const g = GROOVES[d.groove]
    const sixteenth = sixteenthMs(d.groove) / 1000
    const k = d.k
    // A shuffle: the in-between sixteenths land a touch late.
    const b = at + (k % 2 ? sixteenth * g.swing : 0)
    const chord = g.loop[d.bar % g.loop.length]
    // Sweeping tracks open the chord filter over eight bars and close it
    // again; the breakdown closes it further.
    const sweep = (g.sweep ? 0.35 + 0.65 * (0.5 - 0.5 * Math.cos((((d.bar % 8) * 16 + k) / 128) * Math.PI * 2)) : 1) * d.bright
    const vol = d.highs
    // Each cue is timed to when its note is heard, not when it starts (SWELL).
    const cue = (kind: CueKind, late: number, amt = 1) => this.onHit?.(b + late, kind, amt, d.groove)
    const kicks = g.kick ?? [0, 4, 8, 12]
    if (d.kick) {
      cue('kick', SWELL)
      this.kick(b, g.kickTone ?? 'house', g.gain)
      // Sidechain: everything melodic dips on the kick and swells back.
      const pump = g.pump ?? 0.25
      this.duck.gain.setValueAtTime(1, b)
      this.duck.gain.linearRampToValueAtTime(1 - pump, b + 0.015)
      this.duck.gain.setTargetAtTime(1, b + 0.015, 0.075)
    }
    // The second half's bass line jumps up an octave now and then.
    const note = g.bass[k] * (d.variant && k % 8 === 6 && g.bass[k] ? 2 : 1)
    if (d.bass && note) {
      if (!kicks.includes(k)) cue('bass', SWELL, Math.min(1, note))
      const last = k === 14 && note >= 2
      this.bassNote(b, chord.root * note, sixteenth * (last ? 1.2 : g.bassLen), (last ? 0.11 : 0.16) * g.gain, g, d.variant)
    }
    const hits = g.stabs[d.bar % g.stabs.length]
    if (d.stabs && hits.includes(k)) {
      cue('stab', g.tone === 'piano' ? 0.004 : g.tone === 'pad' ? 0.15 : 0.007, sweep * vol * (g.tone === 'pad' ? 0.5 : 1))
      const long = d.bar % g.loop.length === g.loop.length - 1 && k === hits[hits.length - 1] && g.tone !== 'chop' && g.tone !== 'pad'
      this.stab(b, chord.notes, sixteenth * (long ? 4 : g.stabLen), g.tone, g.gain * vol, Math.max(0.05, sweep))
    }
    const step = g.acid?.notes[k]
    if (g.acid && step !== null && step !== undefined) {
      const accent = g.acid.accents.includes(k)
      cue('acid', 0.004, (accent ? 1 : 0.15 + 0.45 * sweep) * vol)
      this.acid(b, chord.root * 2 * 2 ** (step / 12), sixteenth, accent, sweep, g.gain * vol)
    }
    const tune = g.lead
    const pitch = d.lead && tune ? tune.notes[(d.bar * 16 + k) % tune.notes.length] : null
    if (tune && pitch !== null && pitch !== undefined) {
      cue('lead', 0.01, Math.max(0.3, sweep) * vol)
      const hz = tune.root * 2 ** (pitch / 12)
      // A stutter edit: the note chopped into two quick repeats.
      if (tune.stutter?.includes((d.bar * 16 + k) % tune.notes.length)) {
        for (const at of [b, b + sixteenth / 2]) this.lead(at, hz, sixteenth * 0.4, tune.tone, g.gain * vol, Math.max(0.15, sweep))
      } else this.lead(b, hz, sixteenth * tune.len, tune.tone, g.gain * vol, Math.max(0.15, sweep))
    }
    if (d.lows && g.perc?.includes(k)) {
      cue('perc', 0.005, vol)
      this.conga(b, k % 4 === 3 || k === 14, vol)
    }
    const clap = (d.claps && g.claps.includes(k)) || d.roll > 0
    const open = g.openHats.includes(k)
    const closed = d.closedHats && (g.closedHats === 'all' ? k % 4 !== 0 : g.closedHats === 'eighths' ? k % 2 === 0 : k % 2)
    if (clap) cue('clap', 0.023, d.roll || vol)
    if (open) cue('open', 0, vol)
    else if (closed) cue('hat', 0, 0.6 * vol)
    if (d.crash) cue('open', 0, 1)
    if (d.riser && k % 4 === 0) this.riser(b, sixteenth * 4, d.riser * vol)
    if (clap) this.snare(b, d.roll ? 'snare' : (g.snare ?? 'clap'), d.roll ? 0.4 + 0.6 * d.roll : vol)
    if (open) this.noiseHit(b, 0.16, 0.09 * vol, this.filter('highpass', 7000, this.hats))
    else if (closed) this.noiseHit(b, 0.03, (k % 2 ? 0.035 : 0.025) * vol, this.filter('highpass', 9000, this.hats))
    if (d.crash) this.noiseHit(b, 1.4, 0.12, this.filter('highpass', 5000, this.hats))
  }

  // A kick drum. House: a round thump. Punch: tighter and snappier. Boom: a
  // long deep 808. Hard: a hardstyle kick, a punch with a distorted pitched tail.
  private kick(b: number, tone: KickTone, gain: number) {
    const sweep = (from: number, to: number, over: number) => (o: OscillatorNode) => {
      o.frequency.setValueAtTime(from, b)
      o.frequency.exponentialRampToValueAtTime(to, b + over)
    }
    if (tone === 'house') this.blip(b, 0.32, 0.7 * gain, null, sweep(160, 46, 0.12), () => this.thump)
    else if (tone === 'punch') this.blip(b, 0.26, 0.75 * gain, null, sweep(210, 50, 0.06), () => this.thump)
    else if (tone === 'boom') this.blip(b, 0.75, 0.65 * gain, null, sweep(130, 42, 0.16), () => this.thump)
    else {
      this.blip(b, 0.36, 0.6 * gain, null, sweep(300, 52, 0.05), () => this.thump)
      this.blip(b, 0.34, gain, null, sweep(240, 62, 0.07), () => this.crush)
    }
  }

  // One bass note: a saw, a hollow square, a deep sine, a growling reese (two
  // detuned saws through a low filter), a wobble (a filter swinging on the
  // beat) or a log drum.
  private bassNote(b: number, f: number, dur: number, peak: number, g: Groove, variant: boolean) {
    const tone: BassTone = g.bassTone ?? 'saw'
    if (tone === 'log') {
      // Amapiano's log drum: a pitched drum hit that drops onto its note, with
      // a woody knock on top that gets through the walls.
      const drop = (x: number) => (o: OscillatorNode) => {
        o.frequency.setValueAtTime(f * x * 1.8, b)
        o.frequency.exponentialRampToValueAtTime(f * x, b + 0.035)
      }
      this.blip(b, Math.min(dur, 0.45), peak * 1.8, null, drop(1), () => this.thump)
      this.blip(b, 0.16, peak * 0.5, null, (o) => {
        o.type = 'triangle'
        drop(4)(o)
      }, () => this.keys)
      return
    }
    if (tone === 'saw' || tone === 'square' || tone === 'sub') {
      this.blip(b, dur, peak * (tone === 'sub' ? 1.7 : tone === 'square' ? 0.75 : 1), null, (o) => {
        o.type = tone === 'sub' ? 'sine' : tone === 'square' ? 'square' : 'sawtooth'
        o.frequency.value = f
      }, () => this.thump)
      return
    }
    const env = this.ctx.createGain()
    // Long held notes through a resonant filter carry far more energy than a
    // short saw note, so they sit lower to match.
    peak *= tone === 'reese' ? 0.4 : 0.22
    env.gain.setValueAtTime(0.0001, b)
    env.gain.exponentialRampToValueAtTime(peak, b + 0.03)
    env.gain.setValueAtTime(peak, b + dur * 0.8)
    env.gain.exponentialRampToValueAtTime(0.0001, b + dur)
    const lp = this.filter('lowpass', tone === 'reese' ? 420 : 500, undefined, tone === 'reese' ? 1 : 7)
    lp.connect(env).connect(this.thump)
    if (tone === 'wobble') {
      // Some of the wobble's wah gets through the walls with the chords.
      const leak = this.ctx.createGain()
      leak.gain.value = 0.35
      env.connect(leak).connect(this.keys)
      const lfo = this.ctx.createOscillator()
      const depth = this.ctx.createGain()
      lfo.frequency.value = (g.bpm / 60) * (g.wobble ?? 2) * (variant ? 2 : 1)
      depth.gain.value = 480
      lfo.connect(depth).connect(lp.frequency)
      lfo.start(b)
      lfo.stop(b + dur + 0.05)
    }
    for (const x of tone === 'reese' ? [0.993, 1.007] : [1, 1.003]) {
      const o = this.ctx.createOscillator()
      o.type = tone === 'wobble' && x !== 1 ? 'square' : 'sawtooth'
      o.frequency.value = f * x
      o.connect(lp)
      o.start(b)
      o.stop(b + dur + 0.05)
    }
  }

  // One note of the hook. Supersaw: a wide stack of detuned saws. Pluck: a
  // quick bright note that dies away. Square: a hollow chiptune-ish tone.
  // Bell: a kalimba-like ping. Brass: saws whose filter swells open. Marimba:
  // a woody struck tone. Vox: a chopped-up vocal "ah".
  private lead(t: number, f: number, dur: number, tone: LeadTone, gain: number, bright: number) {
    const lp = this.filter('lowpass', 400 + 3600 * bright * bright, this.keys, tone === 'pluck' ? 2 : 0.8)
    const g = this.ctx.createGain()
    g.connect(lp)
    lp.connect(this.verb)
    const peak = { supersaw: 0.03, pluck: 0.085, square: 0.03, bell: 0.06, brass: 0.04, marimba: 0.08, vox: 0.2 }[tone] * gain
    const ring = tone === 'bell' ? 0.6 : tone === 'pluck' || tone === 'vox' ? 0.25 : tone === 'marimba' ? 0.35 : 0.07
    g.gain.setValueAtTime(0.0001, t)
    g.gain.exponentialRampToValueAtTime(peak, t + (tone === 'brass' ? 0.03 : 0.005))
    if (tone === 'bell' || tone === 'pluck' || tone === 'marimba') g.gain.exponentialRampToValueAtTime(0.0001, t + Math.min(dur, 0.12) + ring)
    else {
      g.gain.setValueAtTime(peak, t + dur)
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur + ring)
    }
    if (tone === 'pluck' || tone === 'brass') {
      const top = lp.frequency.value
      lp.frequency.setValueAtTime(tone === 'pluck' ? top : top * 0.25, t)
      lp.frequency.exponentialRampToValueAtTime(tone === 'pluck' ? Math.max(300, top * 0.15) : top, t + (tone === 'pluck' ? 0.16 : 0.07))
    }
    // A vocal chop: a buzzy voice through the two resonances of a vowel
    // ("ah", "oh" or "eh", picked by the note), cut short.
    let into: AudioNode = g
    if (tone === 'vox') {
      const [f1, f2] = [[730, 1090], [570, 840], [530, 1840]][Math.round(f) % 3]
      into = this.ctx.createGain()
      for (const [fq, amp] of [[f1, 1], [f2, 0.6]]) {
        const a = this.ctx.createGain()
        a.gain.value = amp
        into.connect(this.filter('bandpass', fq, a, 6))
        a.connect(g)
      }
    }
    const parts: [OscillatorType, number, number][] =
      tone === 'vox' ? [['sawtooth', 1, 1], ['sawtooth', 1.006, 1]]
      : tone === 'marimba' ? [['sine', 1, 1], ['sine', 4, 0.25], ['sine', 9.2, 0.08]]
      : tone === 'supersaw' ? [['sawtooth', 0.99, 1], ['sawtooth', 1, 1], ['sawtooth', 1.01, 1]]
      : tone === 'pluck' ? [['sawtooth', 1, 0.7], ['triangle', 1, 1]]
      : tone === 'square' ? [['square', 1, 1], ['square', 0.5, 0.4]]
      : tone === 'bell' ? [['sine', 1, 1], ['sine', 2.76, 0.35], ['sine', 5.4, 0.12]]
      : [['sawtooth', 0.996, 1], ['sawtooth', 1.004, 1]]
    for (const [type, x, amp] of parts) {
      const o = this.ctx.createOscillator()
      o.type = type
      o.frequency.value = f * x
      if (amp === 1) o.connect(into)
      else {
        const a = this.ctx.createGain()
        a.gain.value = amp
        // A bell's or marimba's upper partials die away first.
        if (tone === 'bell' || tone === 'marimba') {
          a.gain.setValueAtTime(amp, t)
          a.gain.exponentialRampToValueAtTime(0.0001, t + (tone === 'marimba' ? 0.04 : 0.12) / x + 0.05)
        }
        o.connect(a).connect(into)
      }
      o.start(t)
      o.stop(t + dur + ring + 0.05)
    }
  }

  // A hand drum: a quick pitched slap, high or low.
  private conga(t: number, high: boolean, vol: number) {
    const f = high ? 360 : 230
    this.blip(t, high ? 0.14 : 0.2, 0.09 * vol, null, (o) => {
      o.frequency.setValueAtTime(f * 1.25, t)
      o.frequency.exponentialRampToValueAtTime(f, t + 0.03)
    }, () => this.keys)
  }

  // What plays on the backbeat: a hand clap, a snare (a crack of noise over a
  // drum body) or a rim click.
  private snare(t: number, tone: 'clap' | 'snare' | 'rim', vol: number) {
    if (tone === 'clap') return this.clap(t, vol)
    if (tone === 'rim') {
      this.blip(t, 0.05, 0.05 * vol, null, (o) => {
        o.type = 'triangle'
        o.frequency.value = 520
      }, () => this.keys)
      this.noiseHit(t, 0.03, 0.05 * vol, this.filter('bandpass', 2500, this.hats, 1.5))
      return
    }
    this.blip(t, 0.13, 0.12 * vol, null, (o) => {
      o.type = 'triangle'
      o.frequency.setValueAtTime(230, t)
      o.frequency.exponentialRampToValueAtTime(175, t + 0.06)
    }, () => this.wall)
    this.noiseHit(t, 0.18, 0.12 * vol, this.filter('bandpass', 1500, this.wall, 0.8))
    this.noiseHit(t, 0.14, 0.05 * vol, this.filter('highpass', 3500, this.hats))
  }

  // A rising whoosh into the drop: noise through a band that climbs, one beat at a time.
  private riser(t: number, dur: number, x: number) {
    const band = this.filter('bandpass', 500 + 4000 * x, this.keys, 2)
    band.frequency.setValueAtTime(500 + 4000 * x, t)
    band.frequency.linearRampToValueAtTime(500 + 4000 * Math.min(1, x + 0.25), t + dur)
    this.noiseHit(t, dur * 1.05, 0.03 + 0.05 * x, band)
  }

  // A chord stab. Organ: soft detuned saws, short and plucky. Piano: bright
  // struck tones that ring out. Chop: a tight funky hit through a filter that
  // the groove sweeps open and shut. Pad: soft saws held under the whole bar.
  private stab(t: number, notes: number[], dur: number, tone: Tone, gain: number, sweep: number) {
    const g = this.ctx.createGain()
    let dest: AudioNode = this.keys
    if (tone === 'pad') dest = this.filter('lowpass', 500 + 1300 * sweep, this.keys)
    else if (sweep < 1) dest = this.filter('lowpass', 300 + 2600 * sweep * sweep, this.keys, tone === 'chop' ? 3 : 1)
    g.connect(dest)
    const peak = (tone === 'piano' ? 0.06 : tone === 'chop' ? 0.06 : tone === 'pad' ? 0.022 : 0.05) * gain
    const ring = tone === 'piano' ? 0.5 : tone === 'chop' ? 0.04 : tone === 'pad' ? 0.5 : 0.12
    g.gain.setValueAtTime(0.0001, t)
    if (tone === 'pad') {
      // A pad swells in and holds the whole bar.
      g.gain.exponentialRampToValueAtTime(peak, t + Math.min(0.25, dur / 3))
      g.gain.setValueAtTime(peak, t + dur)
    } else {
      g.gain.exponentialRampToValueAtTime(peak, t + (tone === 'piano' ? 0.004 : 0.008))
      g.gain.exponentialRampToValueAtTime(peak * (tone === 'piano' ? 0.3 : 0.44), t + dur * 0.5)
    }
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur + ring)
    for (const f of notes) {
      const parts: [OscillatorType, number, number][] =
        tone === 'piano' ? [['triangle', f, 1], ['sine', f * 2, 0.35], ['sine', f * 3, 0.12]] : [['sawtooth', f * 0.996, 1], ['sawtooth', f * 1.004, 1]]
      for (const [type, hz, amp] of parts) {
        const o = this.ctx.createOscillator()
        o.type = type
        o.frequency.value = hz
        if (amp === 1) o.connect(g)
        else {
          const a = this.ctx.createGain()
          a.gain.value = amp
          o.connect(a).connect(g)
        }
        o.start(t)
        o.stop(t + dur + ring + 0.05)
      }
    }
  }

  // One note of an acid bassline: a saw through a resonant filter that snaps
  // shut, brighter and louder on accented steps.
  private acid(t: number, f: number, sixteenth: number, accent: boolean, sweep: number, gain: number) {
    const o = this.ctx.createOscillator()
    o.type = 'sawtooth'
    o.frequency.value = f
    const lp = this.filter('lowpass', 200, undefined, 12)
    const top = 250 + 1500 * sweep * (accent ? 1.5 : 1)
    lp.frequency.setValueAtTime(top, t)
    lp.frequency.exponentialRampToValueAtTime(180, t + sixteenth * 1.4)
    const g = this.ctx.createGain()
    const peak = (accent ? 0.075 : 0.045) * gain
    g.gain.setValueAtTime(0.0001, t)
    g.gain.exponentialRampToValueAtTime(peak, t + 0.005)
    g.gain.setValueAtTime(peak, t + sixteenth * 0.8)
    g.gain.exponentialRampToValueAtTime(0.0001, t + sixteenth * 1.1)
    o.connect(lp).connect(g).connect(this.keys)
    o.start(t)
    o.stop(t + sixteenth * 1.2)
  }

  // A hand clap: three quick slaps of noise and a short room tail.
  private clap(t: number, vol = 1) {
    const band = this.filter('bandpass', 1300, this.wall, 0.9)
    for (const [at, peak, dur] of [[0, 0.07, 0.02], [0.011, 0.07, 0.02], [0.023, 0.1, 0.13]]) this.noiseHit(t + at, dur, peak * vol, band)
  }

  // A car horn: a tap, a double toot or a long lean on it when someone's stuck.
  honk(t: number, pan: number, mood: number) {
    const pairs = [[415, 523], [349, 440], [392, 494], [311, 392]]
    const [f1, f2] = pairs[Math.floor(Math.random() * pairs.length)]
    const parts = mood < 0.4 ? [[0, 0.13]] : mood < 0.8 ? [[0, 0.1], [0.18, 0.16]] : [[0, rand(0.6, 0.95)]]
    const dest = this.pan(pan, 0.25)
    const tone = this.filter('lowpass', 2200, this.filter('peaking', 900, dest, 1))
    for (const [at, dur] of parts) {
      const s0 = t + at
      for (const f of [f1, f2]) {
        const o = this.ctx.createOscillator()
        const g = this.ctx.createGain()
        o.type = 'sawtooth'
        o.frequency.setValueAtTime(f * rand(0.995, 1.005), s0)
        o.frequency.linearRampToValueAtTime(f * 0.97, s0 + dur + 0.04)
        g.gain.setValueAtTime(0, s0)
        g.gain.linearRampToValueAtTime(0.05, s0 + 0.015)
        g.gain.setValueAtTime(0.05, s0 + dur)
        g.gain.linearRampToValueAtTime(0, s0 + dur + 0.04)
        o.connect(g).connect(tone)
        o.start(s0)
        o.stop(s0 + dur + 0.06)
      }
    }
  }

  // The ice cream truck's horn: its jingle, from where it is.
  jingle(t: number, pan: number) {
    iceCreamJingle({ ctx: this.ctx, out: this.pan(pan, 0.25) }, t, 0.8)
  }

  // A car driving past: road rumble, engine hum that drops in pitch as it
  // passes (Doppler) and tyre hiss, panning across. Some are trucks or scooters.
  private carPass(t: number) {
    const kind = Math.random()
    const truck = kind < 0.15
    const scooter = kind > 0.92
    const dur = truck ? rand(5, 7) : scooter ? rand(2.5, 3.5) : rand(3, 5.5)
    const mid = t + dur * 0.5
    const near = rand(0.4, 1)
    const g = this.ctx.createGain()
    const from = Math.random() < 0.5 ? -0.9 : 0.9
    g.gain.setValueAtTime(0.0001, t)
    g.gain.exponentialRampToValueAtTime(near, mid)
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur)
    const p = this.ctx.createStereoPanner?.()
    if (p) {
      p.pan.setValueAtTime(from, t)
      p.pan.linearRampToValueAtTime(-from, t + dur)
      g.connect(p)
    }
    const dest = p ?? g
    dest.connect(this.out)
    const w = this.ctx.createGain()
    w.gain.value = 0.15
    dest.connect(w).connect(this.room)

    const rumble = this.ctx.createBufferSource()
    rumble.buffer = this.brown
    const f = this.filter('bandpass', 300, g, 1.2)
    f.frequency.setValueAtTime(260, t)
    f.frequency.linearRampToValueAtTime(rand(550, 800), mid)
    f.frequency.linearRampToValueAtTime(220, t + dur)
    const rg = this.ctx.createGain()
    rg.gain.value = truck ? 0.22 : 0.14
    rumble.connect(rg).connect(f)
    rumble.start(t, rand(0, 3))
    rumble.stop(t + dur + 0.1)

    const hiss = this.ctx.createBufferSource()
    hiss.buffer = this.white
    hiss.loop = true
    const hg = this.ctx.createGain()
    // Wet roads turn tyre noise into a long spray.
    hg.gain.value = (scooter ? 0.004 : 0.012) * (1 + this.wet * 5)
    hiss.connect(this.filter('bandpass', 1400 + this.wet * 1600, undefined, 0.6)).connect(hg).connect(g)
    hiss.start(t)
    hiss.stop(t + dur + 0.1)

    const hum = this.ctx.createOscillator()
    hum.type = 'sawtooth'
    const hz = truck ? rand(40, 55) : scooter ? rand(130, 170) : rand(65, 100)
    hum.frequency.setValueAtTime(hz * 1.04, t)
    hum.frequency.setValueAtTime(hz * 1.04, mid - 0.25)
    hum.frequency.linearRampToValueAtTime(hz * 0.95, mid + 0.25)
    const eg = this.ctx.createGain()
    eg.gain.value = truck ? 0.05 : scooter ? 0.025 : 0.03
    hum.connect(this.filter('lowpass', scooter ? 1200 : 450)).connect(eg).connect(g)
    hum.start(t)
    hum.stop(t + dur + 0.1)
  }

  private horn(t: number) {
    const p = rand(-0.8, 0.8)
    const dur = Math.random() < 0.5 ? 0.25 : 0.5
    for (const fr of [370, 466]) this.blip(t, dur, 0.015, p, (o) => { o.type = 'sawtooth'; o.frequency.value = fr }, (d) => this.filter('lowpass', 700, d))
  }

  // One or two birds sing from far-off spots around town, quietly, with long
  // rests between songs; now and then one flies off and another arrives. They
  // are background, never up front: see BIRD_PEAK / MAX_SINGERS in birdsong.ts.
  private birds(t: number, level: number, season: Season) {
    const want = level > 0.05 ? Math.max(1, Math.round(level * MAX_SINGERS)) : 0
    const fresh = (next: number): Singer => ({ kind: pickSpecies(season), pan: rand(-0.95, 0.95), dist: rand(0.5, 1), next })
    while (this.singers.length < want) this.singers.push(fresh(t + rand(2, BIRD_REST[1])))
    if (this.singers.length > want) this.singers.length = want
    this.singers.forEach((b, i) => {
      if (b.next > t + 0.4) return
      if (Math.random() < 0.15) {
        this.singers[i] = fresh(t + rand(...BIRD_REST))
        return
      }
      const at = Math.max(b.next, t)
      const peak = BIRD_PEAK * (1 - b.dist * 0.4) * (b.kind === 'dove' ? 1.5 : 1)
      const len = sing(this.ctx, this.birdBus(b.pan, b.dist), b.kind, at, peak, this.white)
      b.next = at + len + rand(...BIRD_REST)
    })
  }

  // Birds go through a softer spot: duller highs (nothing shrill on phone
  // speakers) and a little more of the room, so they sit behind the town.
  private birdBus(p: number, dist: number) {
    return this.filter('lowpass', 4200 - dist * 1200, this.pan(p, 0.3 + dist * 0.35))
  }

  // A dog a few yards away: one to three barks. Each bark is a rough, breathy
  // voice through the two resonances of a dog's mouth, not a bare buzz.
  private dog(t: number) {
    const p = rand(-0.9, 0.9)
    const dist = rand(0.3, 1)
    const big = Math.random() < 0.5
    const f = big ? rand(280, 360) : rand(500, 650)
    const dest = this.spot(p, dist)
    const mouth = this.ctx.createGain()
    mouth.gain.value = 0.35 * (1 - dist * 0.5)
    for (const [ff, q, v] of big ? [[700, 3, 1], [1600, 4, 0.5]] : [[1200, 3, 1], [2600, 4, 0.45]]) {
      const bp = this.filter('bandpass', ff, undefined, q)
      const bg = this.ctx.createGain()
      bg.gain.value = v
      mouth.connect(bp).connect(bg).connect(dest)
    }
    for (let i = Math.floor(rand(1, 4)); i > 0; i--) {
      const at = t
      const len = rand(0.11, 0.16)
      // A growly flutter in the throat.
      const rough = this.ctx.createGain()
      rough.gain.value = 0.6
      const lfo = this.ctx.createOscillator()
      const depth = this.ctx.createGain()
      lfo.frequency.value = rand(35, 55)
      depth.gain.value = 0.4
      lfo.connect(depth).connect(rough.gain)
      rough.connect(mouth)
      lfo.start(at)
      lfo.stop(at + len + 0.05)
      this.blip(at, len, 1, null, (o) => {
        o.type = 'sawtooth'
        o.frequency.setValueAtTime(f, at)
        o.frequency.linearRampToValueAtTime(f * 1.3, at + 0.03)
        o.frequency.exponentialRampToValueAtTime(f * 0.65, at + len)
      }, () => rough)
      this.noiseHit(at, len * 0.7, 0.12 * (1 - dist * 0.5), mouth)
      t += rand(0.3, 0.6)
    }
  }

  // A car door or trunk shutting down the street.
  private door(t: number) {
    const dest = this.filter('lowpass', 500, this.spot(rand(-0.9, 0.9), rand(0.3, 1)))
    this.noiseHit(t, 0.12, 0.35, dest, this.brown)
    this.noiseHit(t, 0.03, 0.04, dest)
  }

  // "Ding ding": a bicycle bell.
  private bell(t: number) {
    const p = rand(-0.8, 0.8)
    const f = rand(2100, 2500)
    for (const at of [t, t + 0.22]) for (const [mult, v] of [[1, 0.03], [2.76, 0.012], [5.4, 0.006]]) this.blip(at, 0.7, v, p, (o) => { o.frequency.value = f * mult })
  }

  // A plane high overhead: a slow, wide whoosh.
  private plane(t: number) {
    const dur = rand(18, 26)
    const src = this.ctx.createBufferSource()
    src.buffer = this.brown
    src.loop = true
    const f = this.filter('bandpass', 350, undefined, 0.8)
    f.frequency.setValueAtTime(250, t)
    f.frequency.linearRampToValueAtTime(600, t + dur * 0.45)
    f.frequency.linearRampToValueAtTime(200, t + dur)
    const g = this.ctx.createGain()
    g.gain.setValueAtTime(0.0001, t)
    g.gain.exponentialRampToValueAtTime(0.18, t + dur * 0.45)
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur)
    src.connect(f).connect(g).connect(this.pan(rand(-0.5, 0.5), 0.3))
    src.start(t)
    src.stop(t + dur + 0.1)
  }

  // A lawn mower in a back yard, coming and going as it does its rows.
  private mower(t: number) {
    const dur = rand(20, 35)
    const o = this.ctx.createOscillator()
    o.type = 'sawtooth'
    o.frequency.value = rand(26, 32)
    const g = this.ctx.createGain()
    g.gain.setValueAtTime(0.0001, t)
    for (let s = 0; s < dur; s += 4) g.gain.linearRampToValueAtTime(rand(0.008, 0.03), t + s + 2)
    g.gain.linearRampToValueAtTime(0, t + dur)
    o.connect(this.filter('bandpass', 350, undefined, 0.9)).connect(g).connect(this.spot(rand(-0.9, 0.9), rand(0.5, 1)))
    o.start(t)
    o.stop(t + dur + 0.1)
  }

  // A lawn sprinkler ticking round.
  private sprinkler(t: number) {
    const dest = this.filter('highpass', 3000, this.spot(rand(-0.9, 0.9), rand(0.2, 0.8)))
    const n = Math.floor(rand(30, 60))
    for (let i = 0; i < n; i++) this.noiseHit(t + i * 0.14, 0.05, 0.05, dest)
  }

  // Someone hammering on a project down the block.
  private hammer(t: number) {
    const dest = this.filter('bandpass', rand(600, 1100), this.spot(rand(-0.9, 0.9), rand(0.5, 1)), 3)
    let s = t
    for (let i = Math.floor(rand(4, 10)); i > 0; i--) {
      this.noiseHit(s, 0.05, 0.4, dest)
      s += rand(0.45, 0.7)
    }
  }

  // A drop falling into a puddle or off a gutter.
  private drip(t: number) {
    const f = rand(1200, 2600)
    this.blip(t, 0.06, rand(0.004, 0.012), rand(-0.9, 0.9), (o) => {
      o.frequency.setValueAtTime(f, t)
      o.frequency.exponentialRampToValueAtTime(f * 1.6, t + 0.05)
    })
  }

  // Thunder: a crack when close, then a long rolling rumble.
  thunder(t: number, loud: number) {
    const near = loud > 0.6
    const p = rand(-0.7, 0.7)
    if (near) this.noiseHit(t, 0.35, 0.25 * loud, this.filter('highpass', 800, this.pan(p, 0.5)))
    const dur = rand(3.5, 7)
    const src = this.ctx.createBufferSource()
    src.buffer = this.brown
    src.loop = true
    const g = this.ctx.createGain()
    g.gain.setValueAtTime(0.0001, t)
    // A few rolling swells, each fainter than the last.
    let s = t
    for (let i = 0; i < 4 && s < t + dur - 0.6; i++) {
      g.gain.exponentialRampToValueAtTime((0.25 + 0.3 * loud) * (1 - i * 0.2), s + rand(0.08, near ? 0.15 : 0.5))
      s += rand(0.6, 1.6)
      g.gain.exponentialRampToValueAtTime(0.15 * (1 - i * 0.2), s)
    }
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur)
    src.connect(this.filter('lowpass', near ? 400 : 220)).connect(g).connect(this.pan(p, 0.5))
    src.start(t, rand(0, 3))
    src.stop(t + dur + 0.1)
  }

  // Wind chimes on a porch, rung by a gust.
  private chimes(t: number, wind: number) {
    const scale = [1, 9 / 8, 5 / 4, 3 / 2, 5 / 3, 2]
    const p = rand(-0.6, 0.6)
    const root = rand(880, 1100)
    for (let i = Math.floor(rand(2, 6)); i > 0; i--) {
      const f = root * scale[Math.floor(Math.random() * scale.length)]
      const at = t + rand(0, 1.5)
      this.blip(at, 2.2, 0.008 * wind, p, (o) => { o.frequency.value = f })
      this.blip(at, 1.2, 0.003 * wind, p, (o) => { o.frequency.value = f * 2.76 })
    }
  }

  // A crow's "caw caw": a hoarse, raspy call with some breath in it.
  // Kept far off and soft, like the songbirds (Kegan 12-13: birds stay in the background).
  private crow(t: number) {
    const p = rand(-0.9, 0.9)
    const dest = this.spot(p, rand(0.6, 1))
    for (let i = 0; i < Math.floor(rand(2, 4)); i++) {
      const s = t + i * rand(0.42, 0.58)
      const rasp = this.ctx.createGain()
      rasp.gain.value = 0.55
      const lfo = this.ctx.createOscillator()
      const depth = this.ctx.createGain()
      lfo.frequency.value = rand(70, 95)
      depth.gain.value = 0.45
      lfo.connect(depth).connect(rasp.gain)
      lfo.start(s)
      lfo.stop(s + 0.35)
      const tone = this.filter('bandpass', 1250, dest, 1.6)
      rasp.connect(tone)
      this.blip(s, 0.28, 0.035, null, (o) => { o.type = 'sawtooth'; o.frequency.setValueAtTime(rand(540, 600), s); o.frequency.linearRampToValueAtTime(430, s + 0.28) }, () => rasp)
      this.noiseHit(s, 0.22, 0.012, tone)
    }
  }

  // A great horned owl's "hoo, hoo-hoo, hoo, hoo".
  private owl(t: number) {
    const p = rand(-0.8, 0.8)
    const f = rand(330, 380)
    let s = t
    for (const [d, gap] of [[0.4, 0.3], [0.16, 0.06], [0.2, 0.35], [0.5, 0.3], [0.45, 0]]) {
      const at = s
      this.blip(at, d, 0.08, p, (o) => { o.frequency.setValueAtTime(f, at); o.frequency.linearRampToValueAtTime(f * 0.93, at + d) }, (dd) => this.filter('lowpass', 700, dd))
      s += d + gap
    }
  }
}

// Player settings: on by default and fairly quiet.
type Settings = { on: boolean; volume: number }
const KEY = 'cartopia-ambience'
let settings: Settings = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null')
    if (v && typeof v.on === 'boolean' && typeof v.volume === 'number') return { on: v.on, volume: Math.min(1, Math.max(0, v.volume)) }
  } catch {
    /* storage unavailable */
  }
  return { on: true, volume: 0.7 }
})()
const listeners = new Set<() => void>()
export const ambienceSettings = () => settings
export function setAmbience(p: Partial<Settings>) {
  settings = { ...settings, ...p }
  try {
    localStorage.setItem(KEY, JSON.stringify(settings))
  } catch {
    /* storage unavailable */
  }
  listeners.forEach((l) => l())
  wake()
}
export function onAmbienceChange(l: () => void) {
  listeners.add(l)
  return () => listeners.delete(l)
}

// Running it: start on the first tap (iOS only allows audio after one), fall
// silent while muted, during races and when the tab is hidden.
let ctx: AudioContext | null = null
let scape: Soundscape | null = null
let timer: ReturnType<typeof setInterval> | null = null
let quietSince = 0

// Techno Night turns the town down a little under the music.
const target = () => (settings.on && !isMuted() && !townHeld() && !document.hidden ? settings.volume * (technoOn() ? 0.5 : 1) : 0)

export function clubOpen(): Club | null {
  if (!isNight()) return null
  const s = useGame.getState()
  const buildings = s.visiting ? s.visiting.buildings : s.buildings
  const c = buildings.find((b) => b.def === 'club')
  if (!c) return null
  const [x, z] = toWorld(c.x, c.z)
  return { pan: ear(x, z), near: earNear(x, z) }
}

// Drivers stuck behind someone lose patience and honk: behind a car pulled up
// or broken down, or after a long wait in a jam. Each waits its own while
// first, honks at most once per hold-up, and the town keeps it to one honk at a time.
export class HonkWatch {
  private patience = new Map<string, { after: number; done: boolean }>()
  private last = -Infinity
  private random: () => number
  constructor(random = Math.random) {
    this.random = random
  }

  // The cars that honk now (t in seconds).
  check(cars: Map<string, Agent>, t: number): Agent[] {
    const out: Agent[] = []
    for (const uid of this.patience.keys()) if (!cars.has(uid)) this.patience.delete(uid)
    for (const a of cars.values()) {
      let p = this.patience.get(a.uid)
      if (!p || a.wait < 0.1) {
        p = { after: 2.5 + this.random() * 3.5, done: false }
        this.patience.set(a.uid, p)
      }
      if (p.done || a.parked || a.stalled || a.leaving || a.tow || !a.gapTo || a.gap > 1.6) continue
      const o = cars.get(a.gapTo)
      const blocked = !!o && (o.parked > 0 || o.stalled)
      if (!(blocked ? a.wait > p.after : a.wait > p.after + 5)) continue
      p.done = true
      if (t - this.last < 2.5 || this.random() < 0.25) continue
      this.last = t
      out.push(a)
    }
    return out
  }
}

const watch = new HonkWatch()
// What a town car is, by its traffic id (the town's own cars; guests honk a plain horn).
function bodyOf(uid: string): Body | undefined {
  const s = useGame.getState()
  const car = (s.visiting ? s.visiting.cars : s.cars).find((c) => c.uid === uid)
  return car ? carDef(car.model).body : undefined
}
function honks(s: Soundscape, t: number) {
  for (const a of watch.check(liveTraffic.agents, t)) {
    if (hornJingles(bodyOf(a.uid))) s.jingle(t + rand(0, 0.2), ear(a.x, a.z))
    else s.honk(t + rand(0, 0.2), ear(a.x, a.z), Math.min(1, Math.random() * 0.8 + (a.wait > 12 ? 0.4 : 0)))
  }
}

function tick() {
  if (!ctx) return
  const v = target()
  const t = ctx.currentTime
  if (v > 0) {
    if (!scape) {
      const c = ctx
      scape = new Soundscape(c, audioOut() ?? c.destination)
      // Cues land on the page's clock when they'll actually come out of the
      // speakers: the output timestamp pairs a moment on the audio clock with
      // when it's heard, so it carries the device's output delay (Bluetooth
      // headphones included). Older browsers fall back to the reported latency.
      scape.onHit = (at, kind, amt, groove) => {
        const o = c.getOutputTimestamp?.()
        const heard = o?.contextTime && o.performanceTime ? o.performanceTime + (at - o.contextTime) * 1000 : performance.now() + (at - c.currentTime + (c.outputLatency || c.baseLatency || 0)) * 1000
        clubHit(heard, kind, amt, groove)
      }
    }
    quietSince = 0
    scape.level(v, t)
    scape.techno = technoOn()
    scape.step(t + 0.05, nightAmount(dayPhase()), SEASON, clubOpen(), weatherNow())
    honks(scape, t + 0.05)
  } else if (scape) {
    scape.level(0, t, 0.25)
    // Tear the graph down once it has faded, so nothing runs while silent.
    if (!quietSince) quietSince = t
    else if (t - quietSince > 1.5) {
      scape.stop()
      scape = null
    }
  }
  if (!scape && v === 0 && timer) {
    clearInterval(timer)
    timer = null
  }
}

function wake() {
  if (target() === 0) return void tick()
  ctx = audioContext()
  if (!ctx) return
  if (!timer) timer = setInterval(tick, 200)
  tick()
}

let started = false
export function startAmbience() {
  if (started || typeof window === 'undefined') return
  started = true
  const unlock = () => wake()
  for (const e of ['pointerdown', 'touchend', 'keydown']) window.addEventListener(e, unlock, { passive: true })
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && ctx?.state !== 'running') ctx?.resume().catch(() => {})
    wake()
  })
  onMuteChange(wake)
  onTownHold(wake)
  onThunder((delay, loud) => {
    if (ctx && scape && target() > 0) scape.thunder(ctx.currentTime + delay / 1000, loud)
  })
}
