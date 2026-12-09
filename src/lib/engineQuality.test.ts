import { describe, expect, it } from 'vitest'
import { CARS, carDef } from '../game/data'
import { carQuality } from './engineAudio'

// Pack cars are bought with money and have no coin price, so they all sounded like a Pip.
describe('engine quality', () => {
  it('gives pack cars the engine of a coin car as quick as them', () => {
    expect(carQuality(carDef('pip'))).toBe(0)
    for (const c of CARS.filter((c) => c.pack)) expect(carQuality(c), c.id).toBeGreaterThan(0.5)
    expect(carQuality(carDef('vanta'))).toBe(1)
  })
})
