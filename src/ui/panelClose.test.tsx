// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Menus pulls in the town's canvas-drawn textures; jsdom has no 2D canvas.
const ctx: unknown = new Proxy(() => ctx, { get: (_, k) => (k === 'canvas' ? document.createElement('canvas') : ctx), apply: () => ctx })
HTMLCanvasElement.prototype.getContext = (() => ctx) as unknown as HTMLCanvasElement['getContext']
vi.mock('../game/fx', async (orig) => ({ ...(await orig<typeof import('../game/fx')>()), reducedMotion: () => false }))
const { Panel, CLOSE_LIMIT } = await import('./Menus')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function slideEnd(el: Element, name: string) {
  const e = new Event('animationend', { bubbles: true }) as Event & { animationName: string }
  Object.defineProperty(e, 'animationName', { value: name })
  act(() => void el.dispatchEvent(e))
}

afterEach(() => vi.useRealTimers())

// The X used to take the menu away 170 ms after the tap, but the slide-out only starts once the
// phone draws the closing frame, so the menu vanished part way down the screen.
describe('Panel close', () => {
  function open() {
    vi.useFakeTimers()
    const onClose = vi.fn()
    const host = document.createElement('div')
    document.body.appendChild(host)
    act(() => createRoot(host).render(<Panel title="Shop" onClose={onClose}><p>hi</p></Panel>))
    act(() => host.querySelector<HTMLButtonElement>('.close')!.click())
    return { host, onClose, panel: host.querySelector('.panel')! }
  }

  it('stays until its slide-out has played to the end', () => {
    const { host, onClose, panel } = open()
    expect(host.querySelector('.overlay')!.className).toContain('closing')
    act(() => void vi.advanceTimersByTime(300))
    expect(onClose).not.toHaveBeenCalled()
    // A child's own animation ending doesn't count.
    slideEnd(host.querySelector('p')!, 'sheet-out')
    slideEnd(panel, 'panel-in')
    expect(onClose).not.toHaveBeenCalled()
    slideEnd(panel, 'sheet-out')
    expect(onClose).toHaveBeenCalledTimes(1)
    act(() => void vi.advanceTimersByTime(CLOSE_LIMIT))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('still closes when the slide never reports back', () => {
    const { onClose } = open()
    act(() => void vi.advanceTimersByTime(CLOSE_LIMIT))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
