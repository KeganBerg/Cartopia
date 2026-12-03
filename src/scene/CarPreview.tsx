import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ComponentRef } from 'react'
import { createPortal } from 'react-dom'
import { useFrame, useThree } from '@react-three/fiber'
import { OrbitControls } from '@react-three/drei'
import { MOUSE, TOUCH, Vector3, type Group, type PerspectiveCamera } from 'three'
import type { Body, Finish, SkinnedSlot, Panels } from '../game/data'
import { CarModel, carFrame } from './CarModel'
import type { HatFit } from '../game/hats'
import { frame, seat, type Bounds } from './fit'
import { SkyEnv } from './SkyEnv'
import type { Trim } from '../game/trim'
import { BACKDROPS, FILTERS, backdrop, compose, photoFilter, savePhoto, type Backdrop } from './photo'
import { useGame } from '../game/store'
import { Preview } from './Stage'
import { CAM_REACH, CAM_TOP, DOOR_AT, DOOR_IN, Showroom, ShowroomLights, TT_R, contactTex, discTex } from './Showroom'
import { decal } from './layers'
import { DOOR_FLY, doorTrip } from './doorTrip'
import { pauseTownDraw } from './renderGate'

type Look = { body: Body; model?: string; color: string; finish?: Finish | null; skin?: string | null; modSkin?: Partial<Record<SkinnedSlot, string>> | null; panels?: Panels | null; stripe?: string | null; mods?: string[] | null; trim?: Trim | null; hat?: HatFit | null }

// How big the car's bounding sphere is made, so long trucks and tiny bubble cars both fill the view.
const FIT = 1.05
const VIEW = new Vector3(2.7, 1.9, 2.7)
// In the Showroom the camera sits lower, so the room shows behind the car.
const ROOM_VIEW = new Vector3(2.9, 1.15, 2.9)
// Drawn in the shared turntable canvas (scene/Stage.tsx): a canvas of its own meant a new
// WebGL context, and every car shader compiled again, each time the garage opened.
const CAM = { position: VIEW.toArray(), fov: 35, near: 0.1, far: 1000 }
const BIG_CAM = { ...CAM, dpr: 2 }
const SPIN = 0.6
// How far the player can zoom, as a share of the distance that fits the whole car.
const NEAR = 0.3
const FAR = 1.6

const TOUCHY = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches
const HINT = TOUCHY ? 'Drag to spin · pinch to zoom · two fingers to move' : 'Drag to spin · scroll to zoom · right-drag to move'

// Live readings from a dyno run, written each frame by whoever drives it.
export type DynoFeed = { rpm: number; speed: number }
// On the dyno the car turns side-on to the camera and the floor drops by a roller's height.
const SIDE_ON = -Math.PI / 4

// Standing just inside the door, looking out through it.
const DOOR_CAM = DOOR_AT.clone().addScaledVector(DOOR_IN, 1.3).setY(DOOR_AT.y * 1.25)
type Fly = { dir: 'out' | 'back'; p: number; fromP: Vector3; fromT: Vector3; toP: Vector3; toT: Vector3 }

type Orbit = ComponentRef<typeof OrbitControls>
type Frame = React.RefObject<HTMLElement | null>
type Handle = { reset: () => void }

// The dyno: a deck with a roller under each axle, in the car's own units.
function Rollers({ body, roll }: { body: Body; roll: React.RefObject<Group | null> }) {
  const f = carFrame(body)
  const r = f.wheel * 0.5
  const len = f.wx ? f.wx * 2 + f.wheel * 1.6 : f.wheel * 1.8
  const deck = f.wz * 2 + r * 6
  return (
    <group ref={roll} userData={{ noFit: true }} visible={false}>
      {/* The deck the rollers sit in, half sunk, with a hazard stripe down each side. */}
      <mesh position={[0, -r * 1.5, 0]}>
        <boxGeometry args={[len + 0.12, r, deck]} />
        <meshStandardMaterial color="#455a64" />
      </mesh>
      {[1, -1].map((x) => (
        <mesh key={x} position={[x * (len / 2 + 0.061), -r * 1.5, 0]}>
          <boxGeometry args={[0.004, r * 0.4, deck]} />
          <meshStandardMaterial color="#ffca28" />
        </mesh>
      ))}
      {[f.wz, -f.wz].map((z) => (
        <group key={z} position={[0, -r, z]}>
          <mesh rotation-z={Math.PI / 2}>
            <cylinderGeometry args={[r, r, len, 20]} />
            <meshStandardMaterial color="#b0bec5" metalness={0.6} roughness={0.35} />
          </mesh>
          {/* Painted stripes so the spin shows. */}
          {[0, 1, 2].map((i) => (
            <mesh key={i} rotation-x={(i * Math.PI * 2) / 3}>
              <boxGeometry args={[len * 0.96, r * 0.32, r * 2.02]} />
              <meshStandardMaterial color="#ffca28" />
            </mesh>
          ))}
        </group>
      ))}
    </group>
  )
}

// The soft shadow under the car, in the car's own units so it turns and sizes with it.
function Contact({ body }: { body: Body }) {
  const f = carFrame(body)
  return (
    <mesh rotation-x={-Math.PI / 2} position-y={0.004} userData={{ noFit: true }} renderOrder={1}>
      <planeGeometry args={[f.wid * 1.5, f.len * 1.25]} />
      <meshBasicMaterial map={contactTex()} transparent depthWrite={false} {...decal(2)} />
    </mesh>
  )
}

// `room`: the car stands on the Showroom's turntable (scene/Showroom.tsx), else on a plain disc
// for photo mode's coloured backdrops.
// `frameIn`: an element over the canvas whose box the car is framed in (the open part of a menu
// laid over a full-screen view), instead of the whole canvas.
function Viewer({ look, handle, onTouch, dyno, floorSize, photo, room, frameIn }: { look: Look; handle: React.RefObject<Handle | null>; onTouch: (on: boolean) => void; dyno?: DynoFeed | null; floorSize: number; photo?: Backdrop | null; room: boolean; frameIn?: Frame }) {
  const turn = useRef<Group>(null)
  const floor = useRef<Group>(null)
  const roll = useRef<Group>(null)
  const onDyno = useRef(false)
  const contact = useRef<Group>(null)
  const inner = useRef<Group>(null)
  const orbit = useRef<Orbit>(null)
  const bounds = useRef<Bounds>({ r: 1, h: 1 })
  const spinning = useRef(true)
  const fly = useRef<Fly | null>(null)
  const camera = useThree((s) => s.camera as PerspectiveCamera)
  const size = useThree((s) => s.size)
  const gl = useThree((s) => s.gl)
  const modKey = (look.mods ?? []).join(',') + (look.hat ? `|${look.hat.id}` : '')

  // Seat the car on the turntable and fit the camera to it. A new body or a
  // resized view starts the view over; trying a part on keeps the player's angle.
  const fitView = () => {
    const g = inner.current
    const t = turn.current
    const c = orbit.current
    if (!g || !t || !c) return
    t.rotation.y = 0
    bounds.current = seat(g, t, (b) => FIT / Math.max(0.05, Math.hypot(b.r, b.h / 2)))
    // Framed in part of the canvas: the camera sees that box as its whole view, and the
    // canvas around it as more of the same picture (a view offset reaching past the box).
    const box = frameIn?.current?.getBoundingClientRect()
    const can = gl.domElement.getBoundingClientRect()
    const fx = box && can.width > 0 ? Math.max(box.left, can.left) - can.left : 0
    const fy = box && can.height > 0 ? Math.max(box.top, can.top) - can.top : 0
    const fw = box ? Math.min(box.right, can.right) - can.left - fx : 0
    const fh = box ? Math.min(box.bottom, can.bottom) - can.top - fy : 0
    if (fw > 40 && fh > 40) {
      camera.aspect = fw / fh
      camera.setViewOffset(fw, fh, -fx, -fy, can.width, can.height)
    } else {
      camera.clearViewOffset()
      camera.aspect = size.width / Math.max(1, size.height)
    }
    const at = frame(camera, bounds.current, room ? ROOM_VIEW : VIEW, { pad: 0.1 })
    const d = camera.position.distanceTo(at)
    c.target.copy(at)
    c.minDistance = d * NEAR
    c.maxDistance = d * FAR
    // Zoomed right in, the near plane must not slice the car.
    camera.near = Math.min(camera.near, d * NEAR * 0.25)
    // In the Showroom the camera must see the far walls, not just the car.
    camera.far = Math.max(camera.far, d * FAR + 4, room ? 40 : 0)
    camera.updateProjectionMatrix()
    c.update()
    c.saveState()
    spinning.current = true
    // Back in from the Crate Depot: start at the door (walk() flies in to here).
    if (room && doorTrip.go === 'back') {
      camera.position.copy(DOOR_CAM)
      c.target.copy(DOOR_AT)
      camera.lookAt(DOOR_AT)
    }
  }
  useLayoutEffect(fitView, [look.body, size.width, size.height, room])
  // The framing box can change size on its own (a menu growing beside it); the shared camera
  // never keeps this view's offset once it has gone.
  useEffect(() => {
    const el = frameIn?.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let w = 0, h = 0
    const ro = new ResizeObserver(([e]) => {
      const r = e.contentRect
      if (Math.abs(r.width - w) < 1 && Math.abs(r.height - h) < 1) return
      const first = !w
      w = r.width
      h = r.height
      if (!first) fitView()
    })
    ro.observe(el)
    return () => ro.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frameIn])
  useEffect(() => () => {
    camera.clearViewOffset()
    const c = gl.domElement
    camera.aspect = c.clientWidth / Math.max(1, c.clientHeight)
    camera.updateProjectionMatrix()
  }, [camera, gl])
  // Re-centre for a fitted or tried part without moving the camera.
  useLayoutEffect(() => {
    const g = inner.current
    const t = turn.current
    if (!g || !t) return
    const k = g.scale.x
    seat(g, t, () => k)
  }, [modKey])

  useImperativeHandle(handle, () => ({
    reset: () => {
      orbit.current?.reset()
      if (turn.current) turn.current.rotation.y = 0
      spinning.current = true
      onTouch(false)
    },
  }), [onTouch])

  // The walk to or from the roller door: the player's controls are off until it ends.
  const walk = (dt: number) => {
    const c = orbit.current
    if (!c || !room) return
    if (doorTrip.go === 'out' && fly.current?.dir !== 'out') {
      fly.current = { dir: 'out', p: 0, fromP: camera.position.clone(), fromT: c.target.clone(), toP: DOOR_CAM, toT: DOOR_AT }
      c.enabled = false
    } else if (doorTrip.go === 'back') {
      // From wherever the camera is (the door, or part way there) back to the fitted view.
      doorTrip.go = null
      // To the fitted view as it is each frame: the view can refit (the canvas settling into
      // its new place) while the camera is on its way.
      fly.current = { dir: 'back', p: 0, fromP: camera.position.clone(), fromT: c.target.clone(), toP: c.position0, toT: c.target0 }
      c.enabled = false
      doorTrip.on?.('back')
    }
    const f = fly.current
    if (!f) return
    if (f.p >= 1) return
    f.p = Math.min(1, f.p + dt / DOOR_FLY)
    // Out: a smooth walk up to the door. Back: in quick from the door, settling gently at the car.
    const e = f.dir === 'out' ? f.p * f.p * (3 - 2 * f.p) : 1 - (1 - f.p) ** 3
    camera.position.lerpVectors(f.fromP, f.toP, e)
    c.target.lerpVectors(f.fromT, f.toT, e)
    camera.lookAt(c.target)
    if (f.p < 1) return
    if (f.dir === 'out') doorTrip.on?.('there')
    else {
      fly.current = null
      c.enabled = true
      c.update()
    }
  }

  useFrame((state, dt) => {
    walk(Math.min(dt, 1 / 20))
    const t = turn.current
    if (!t) return
    if (dyno && !onDyno.current) {
      // Run starts: square the camera up and swing the car side-on by the shortest way.
      onDyno.current = true
      orbit.current?.reset()
      spinning.current = false
      const full = Math.PI * 2
      t.rotation.y = ((((t.rotation.y - SIDE_ON) % full) + full * 1.5) % full) - full / 2 + SIDE_ON
    } else if (!dyno && onDyno.current) {
      onDyno.current = false
      spinning.current = true
      t.position.y = 0
    }
    const g = inner.current
    const drop = dyno && g ? g.scale.x * carFrame(look.body).wheel : 0
    if (floor.current) {
      floor.current.position.y += (-drop - floor.current.position.y) * Math.min(1, dt * 10)
      // The turntable turns with the car.
      if (room) floor.current.rotation.y = t.rotation.y
    }
    if (contact.current) contact.current.visible = !dyno && (floor.current?.position.y ?? 0) > -0.01
    if (roll.current) roll.current.visible = !!dyno || (floor.current?.position.y ?? 0) < -0.01
    if (dyno) {
      t.rotation.y += (SIDE_ON - t.rotation.y) * Math.min(1, dt * 6)
      // A little shudder that grows with the revs.
      t.position.y = Math.sin(state.clock.elapsedTime * 70) * 0.004 * dyno.rpm
      roll.current?.children.forEach((c) => { if (c.type === 'Group') c.rotation.x += dyno.speed * dt * 0.6 })
    } else if (spinning.current && !photo) t.rotation.y += dt * SPIN
  })

  // Keep the aim on the car, so panning can never lose it off screen.
  const clamp = () => {
    const c = orbit.current
    // Not while walking to or from the door (nor waiting at it to walk back in).
    if (!c || fly.current || doorTrip.go) return
    const { r, h } = bounds.current
    const t = c.target
    const want = new Vector3()
    const flat = Math.hypot(t.x, t.z)
    const k = flat > r * 0.7 ? (r * 0.7) / flat : 1
    want.set(t.x * k, Math.min(Math.max(t.y, 0), h * 1.1), t.z * k)
    if (want.distanceToSquared(t) >= 1e-10) {
      const shift = want.sub(t)
      t.add(shift)
      c.object.position.add(shift)
    }
    // In the Showroom, pull the camera in before it reaches the walls, a prop or the ceiling.
    if (!room) return
    const p = c.object.position
    const off = p.clone().sub(t)
    let pull = 1
    if (off.y > 0 && t.y + off.y > CAM_TOP) pull = Math.min(pull, (CAM_TOP - t.y) / off.y)
    if (Math.hypot(p.x, p.z) > CAM_REACH) pull = Math.min(pull, (CAM_REACH - Math.hypot(t.x, t.z)) / Math.max(1e-6, Math.hypot(off.x, off.z)))
    if (pull < 1) p.copy(t).addScaledVector(off, Math.max(pull, 0.2))
  }

  return (
    <>
      <OrbitControls
        ref={orbit}
        makeDefault
        enableDamping
        dampingFactor={0.12}
        rotateSpeed={0.8}
        zoomSpeed={0.9}
        panSpeed={0.8}
        screenSpacePanning
        minPolarAngle={0.12}
        maxPolarAngle={Math.PI / 2 - 0.06}
        mouseButtons={{ LEFT: MOUSE.ROTATE, MIDDLE: MOUSE.DOLLY, RIGHT: MOUSE.PAN }}
        touches={{ ONE: TOUCH.ROTATE, TWO: TOUCH.DOLLY_PAN }}
        onStart={() => { spinning.current = false; onTouch(true) }}
        onChange={clamp}
      />
      <group ref={floor}>
        {room ? (
          <>
            <mesh rotation-x={-Math.PI / 2}>
              <circleGeometry args={[TT_R, 64]} />
              <meshStandardMaterial map={discTex()} color="#79838f" metalness={0.5} roughness={0.45} envMapIntensity={0.5} />
            </mesh>
            {/* The disc's edge, seen as it sinks into the pit. */}
            <mesh position-y={-0.06}>
              <cylinderGeometry args={[TT_R - 0.004, TT_R - 0.004, 0.12, 64, 1, true]} />
              <meshStandardMaterial color="#4a535d" metalness={0.6} roughness={0.4} />
            </mesh>
          </>
        ) : (
          <mesh rotation-x={-Math.PI / 2}>
            <circleGeometry args={[floorSize, 48]} />
            <meshStandardMaterial color={photo?.floor ?? '#cfd8dc'} />
          </mesh>
        )}
      </group>
      {room && <Showroom />}
      <group ref={turn}>
        <group ref={inner}>
          {room && <group ref={contact}><Contact body={look.body} /></group>}
          <CarModel {...look} beams={!!photo?.beams} />
          <Rollers body={look.body} roll={roll} />
        </group>
      </group>
    </>
  )
}

// Hands the stage a way to grab the frame as it is now: a fresh render read straight back.
function Snapper({ snap }: { snap: React.RefObject<(() => HTMLCanvasElement) | null> }) {
  const gl = useThree((s) => s.gl)
  const scene = useThree((s) => s.scene)
  const camera = useThree((s) => s.camera)
  useEffect(() => {
    snap.current = () => {
      gl.render(scene, camera)
      return gl.domElement
    }
    return () => void (snap.current = null)
  }, [gl, scene, camera, snap])
  return null
}

// A tap that works on iPhones too: Safari sometimes never turns a touch on these buttons into a
// click (they sit over a live 3D canvas in a touch-scrolled sheet), so a touch that ends where it
// started counts on its own, and the click that may follow is cancelled.
function tapProps(go: () => void) {
  let at: { x: number; y: number } | null = null
  return {
    onClick: go,
    onTouchStart: (e: React.TouchEvent) => { const t = e.touches[0]; at = t ? { x: t.clientX, y: t.clientY } : null },
    onTouchEnd: (e: React.TouchEvent) => {
      const t = e.changedTouches[0]
      const was = at
      at = null
      if (!was || !t || Math.hypot(t.clientX - was.x, t.clientY - was.y) > 12) return
      e.preventDefault()
      go()
    },
  }
}

function Turntable({ look, big, onExpand, dyno, photo, snap, frameIn }: { look: Look; big?: boolean; onExpand?: () => void; dyno?: DynoFeed | null; photo?: Backdrop | null; snap?: React.RefObject<(() => HTMLCanvasElement) | null>; frameIn?: Frame }) {
  const handle = useRef<Handle>(null)
  const [touched, setTouched] = useState(false)
  // In a menu, the buttons sit in the open part the car is framed in (the frame element), above
  // the sheets, rather than down in the 3D room behind them where iPhones lost the taps.
  const [host, setHost] = useState<HTMLElement | null>(null)
  useEffect(() => setHost(frameIn?.current ?? null), [frameIn])
  const bd = photo ?? BACKDROPS[0]
  const room = bd.id === 'showroom'
  return (
    <>
      <Preview.StageSlot cam={big ? BIG_CAM : CAM}>
        <SkyEnv />
        {room ? <ShowroomLights /> : (
          <>
            {bd.bg && <color attach="background" args={[bd.bg]} />}
            <hemisphereLight args={[bd.fill[0], bd.fill[1], bd.fill[2]]} />
            <directionalLight position={[3, 5, 2]} intensity={bd.key[1]} color={bd.key[0]} />
          </>
        )}
        <Viewer look={look} handle={handle} onTouch={setTouched} dyno={dyno} floorSize={big ? 3 : 1.5} photo={photo} room={room} frameIn={frameIn} />
        {snap && <Snapper snap={snap} />}
      </Preview.StageSlot>
      {photo || dyno || (frameIn && !host) ? null : (() => {
        const tools = (
          <div className="cp-tools">
            {touched && <button className="cp-btn" title="Reset view" aria-label="Reset view" {...tapProps(() => handle.current?.reset())}>↺</button>}
            {onExpand && <button className="cp-btn" title="Full screen" aria-label="Full screen" {...tapProps(onExpand)}>⛶</button>}
          </div>
        )
        return host ? createPortal(tools, host) : tools
      })()}
      {!touched && !dyno && !photo && <div className="cp-hint">{big ? HINT : TOUCHY ? 'Drag · pinch to zoom' : 'Drag · scroll to zoom'}</div>}
    </>
  )
}

// Full-screen look at a car: spin, zoom and pan to see what paint and parts do. The 📸 button
// opens photo mode (scene/photo.ts): pick a backdrop and a filter, line the car up, and snap.
export function CarInspect({ title, onClose, ...look }: Look & { title: string; onClose: () => void }) {
  const [photo, setPhoto] = useState(false)
  const [bd, setBd] = useState('showroom')
  const [fl, setFl] = useState('none')
  const [flash, setFlash] = useState(0)
  const snap = useRef<(() => HTMLCanvasElement) | null>(null)
  // Covers the whole screen, so the town needn't draw behind it.
  useEffect(() => pauseTownDraw(), [])
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') (photo ? setPhoto(false) : onClose()) }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [onClose, photo])
  const shoot = async () => {
    const shot = snap.current?.()
    const pic = shot && compose(shot, backdrop(bd), photoFilter(fl))
    if (!pic) return
    setFlash((n) => n + 1)
    if (await savePhoto(pic, title)) useGame.getState().toast('📸 Photo saved!')
  }
  return createPortal(
    <div className={photo ? 'car-inspect photo' : 'car-inspect'} onClick={(e) => e.stopPropagation()}>
      <div className="ci-head">
        <h2>{photo ? '📸 Photo mode' : title}</h2>
        {!photo && <button className="cp-btn ci-photo" aria-label="Photo mode" title="Photo mode" onClick={() => setPhoto(true)}>📸</button>}
        <button className="close" aria-label={photo ? 'Leave photo mode' : 'Close'} onClick={photo ? () => setPhoto(false) : onClose}>✕</button>
      </div>
      <div className="ci-view car-preview" style={photo ? { filter: photoFilter(fl).css } : undefined}>
        <Turntable look={look} big photo={photo ? backdrop(bd) : null} snap={snap} />
        {flash > 0 && <div key={flash} className="ci-flash" aria-hidden />}
      </div>
      {photo && (
        <div className="ci-photo-bar">
          <div className="ci-chips" role="radiogroup" aria-label="Backdrop">
            {BACKDROPS.map((b) => (
              <button key={b.id} role="radio" aria-checked={bd === b.id} className={bd === b.id ? 'sel' : ''} onClick={() => setBd(b.id)}>{b.icon} {b.name}</button>
            ))}
          </div>
          <div className="ci-chips" role="radiogroup" aria-label="Filter">
            {FILTERS.map((f) => (
              <button key={f.id} role="radio" aria-checked={fl === f.id} className={fl === f.id ? 'sel' : ''} onClick={() => setFl(f.id)}>{f.name}</button>
            ))}
          </div>
          <button className="ci-shutter" aria-label="Take photo" onClick={() => void shoot()} />
        </div>
      )}
    </div>,
    document.body,
  )
}

// Turntable view of a car, used in the garage and when a restored car rolls out.
// Drag to orbit, pinch or scroll to zoom; `onExpand` adds a full-screen button.
// With `dyno` the car sits side-on on spinning rollers, and `children` draw over it.
export function CarPreview({ onExpand, dyno, children, frameIn, ...look }: Look & { onExpand?: () => void; dyno?: DynoFeed | null; children?: React.ReactNode; frameIn?: Frame }) {
  return (
    <div className="car-preview">
      <Turntable look={look} onExpand={onExpand} dyno={dyno} frameIn={frameIn} />
      {children}
    </div>
  )
}
