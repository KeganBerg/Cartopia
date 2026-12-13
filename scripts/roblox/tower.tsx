// Renders the Vanguard Tower landmark with the game's own code and packs it as one
// .glb for Roblox Studio's 3D Importer (scripts/roblox/tower.mjs drives it).
// Every visible mesh is baked into world space and merged by colour/texture, so each
// Roblox MeshPart has one look; the Skyhopper (userData.air) is its own model.
import { createRoot } from 'react-dom/client'
import { useEffect, useRef } from 'react'
import { Canvas, useThree } from '@react-three/fiber'
import { BufferAttribute, BufferGeometry, Color, Float32BufferAttribute, Group as G3, InstancedMesh, Matrix3, Matrix4, Mesh, MeshStandardMaterial, Scene, Vector2, Vector3, type Group, type Material, type Texture } from 'three'
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js'
import { VanguardTower } from '../../src/scene/Landmark'
import { SharedShapes } from '../../src/scene/sharedShapes'

type W = Window & Record<string, unknown>
const w = window as unknown as W
const STUDS = 5.5 // 1 web unit = 5.5 studs (HANDOFF.md)
const MAX_TRIS = 9000

type Look = { color: Color; map: Texture | null; opacity: number; metal: number }
type Bucket = { look: Look; p: number[]; n: number[]; u: number[] }

function lookOf(m: Material & Partial<MeshStandardMaterial>): Look {
  const glow = m.type === 'MeshBasicMaterial'
  let color = m.color ? m.color.clone() : new Color(1, 1, 1)
  // Lit glows (emissive on a dark base) keep their light colour.
  if (!glow && m.emissive && (m.emissiveIntensity ?? 0) > 0.3 && m.emissive.getHex() && color.getHSL({ h: 0, s: 0, l: 0 }).l < 0.15) color = m.emissive.clone()
  return { color, map: m.map ?? null, opacity: m.transparent || (m.opacity ?? 1) < 1 ? Math.max(0.25, m.opacity ?? 1) : 1, metal: m.metalness ?? 0 }
}

function collect(root: Group, skip: (o: unknown) => boolean) {
  root.updateWorldMatrix(true, true)
  const inv = new Matrix4().copy(root.matrixWorld).invert()
  const buckets = new Map<string, Bucket>()
  const tmp = new Matrix4()
  const ic = new Color()
  const a = new Vector3(), nv = new Vector3(), uv = new Vector2()
  const add = (o: Mesh) => {
    const g = o.geometry as BufferGeometry
    const pos = g.getAttribute('position')
    if (!pos) return
    const nrm = g.getAttribute('normal')
    const uva = g.getAttribute('uv')
    const col = g.getAttribute('color')
    const idx = g.getIndex()
    const base = new Matrix4().multiplyMatrices(inv, o.matrixWorld)
    const list: { m: Matrix4; tint?: Color }[] = []
    if (o instanceof InstancedMesh) for (let i = 0; i < o.count; i++) {
      o.getMatrixAt(i, tmp)
      const m = new Matrix4().multiplyMatrices(base, tmp)
      if (Math.abs(m.determinant()) < 1e-9) continue // hidden puffs
      if (o.instanceColor) o.getColorAt(i, ic)
      list.push({ m, tint: o.instanceColor ? ic.clone() : undefined })
    }
    else list.push({ m: base })
    const mats = Array.isArray(o.material) ? o.material : [o.material]
    const groups = Array.isArray(o.material) && g.groups.length ? g.groups : [{ start: 0, count: idx ? idx.count : pos.count, materialIndex: 0 }]
    for (const { m, tint } of list) {
      const flip = m.determinant() < 0
      const nm = new Matrix3().getNormalMatrix(m)
      for (const gr of groups) {
        const mat = mats[gr.materialIndex ?? 0] as Material & Partial<MeshStandardMaterial>
        if (!mat || mat.visible === false) continue
        if (mat.opacity !== undefined && mat.transparent && mat.opacity < 0.05) continue
        const lk = lookOf(mat)
        const rep = lk.map ? [lk.map.repeat.x, lk.map.repeat.y, lk.map.offset.x, lk.map.offset.y] : [1, 1, 0, 0]
        const end = Math.min(gr.start + gr.count, idx ? idx.count : pos.count)
        for (let t = gr.start; t + 2 < end; t += 3) {
          const vs = [0, 1, 2].map((j) => (idx ? idx.getX(t + j) : t + j))
          if (flip) [vs[1], vs[2]] = [vs[2], vs[1]]
          const c = lk.color.clone()
          if (col && mat.vertexColors) c.multiply(new Color(col.getX(vs[0]), col.getY(vs[0]), col.getZ(vs[0])))
          if (tint) c.multiply(tint)
          const key = `${c.getHexString()}|${lk.map?.uuid ?? ''}|${lk.opacity.toFixed(2)}|${lk.metal > 0.45 ? 1 : 0}`
          let b = buckets.get(key)
          if (!b) buckets.set(key, (b = { look: { ...lk, color: c }, p: [], n: [], u: [] }))
          for (const v of vs) {
            a.fromBufferAttribute(pos, v).applyMatrix4(m).multiplyScalar(STUDS)
            b.p.push(a.x, a.y, a.z)
            if (nrm) { nv.fromBufferAttribute(nrm, v).applyMatrix3(nm).normalize(); b.n.push(nv.x, nv.y, nv.z) }
            else b.n.push(0, 1, 0)
            if (uva) { uv.fromBufferAttribute(uva as BufferAttribute, v); b.u.push(uv.x * rep[0] + rep[2], uv.y * rep[1] + rep[3]) }
            else b.u.push(0, 0)
          }
        }
      }
    }
  }
  const walk = (o: import('three').Object3D) => {
    if (!o.visible || skip(o)) return
    if (o instanceof Mesh) add(o)
    o.children.forEach(walk)
  }
  walk(root)
  return [...buckets.values()]
}

function toGroup(name: string, buckets: Bucket[]) {
  const out = new G3()
  out.name = name
  let i = 0, tris = 0
  const sorted = buckets.sort((x, y) => y.p.length - x.p.length)
  for (const b of sorted) {
    const mat = new MeshStandardMaterial({ color: b.look.color, map: b.look.map, transparent: b.look.opacity < 1, opacity: b.look.opacity, metalness: b.look.metal > 0.45 ? 0.6 : 0, roughness: b.look.metal > 0.45 ? 0.3 : 0.8 })
    mat.name = `${name}-${b.look.color.getHexString()}${b.look.map ? '-tex' : ''}`
    const n = b.p.length / 9
    tris += n
    for (let s = 0; s < n; s += MAX_TRIS) {
      const e = Math.min(n, s + MAX_TRIS)
      const geo = new BufferGeometry()
      geo.setAttribute('position', new Float32BufferAttribute(b.p.slice(s * 9, e * 9), 3))
      geo.setAttribute('normal', new Float32BufferAttribute(b.n.slice(s * 9, e * 9), 3))
      geo.setAttribute('uv', new Float32BufferAttribute(b.u.slice(s * 6, e * 6), 2))
      const mesh = new Mesh(geo, mat)
      mesh.name = `${name}_${String(++i).padStart(3, '0')}`
      out.add(mesh)
    }
  }
  return { group: out, parts: i, tris }
}

function Scene0({ onReady }: { onReady: (g: Group) => void }) {
  const root = useRef<Group>(null)
  const { invalidate } = useThree()
  useEffect(() => {
    let n = 0
    const tick = () => {
      if (++n === 14) return onReady(root.current!)
      invalidate()
      setTimeout(tick, 40)
    }
    tick()
  }, [invalidate, onReady])
  return <group ref={root}><VanguardTower /></group>
}

const ready = (root: Group) => {
  let air: import('three').Object3D | null = null
  root.traverse((o) => { if (o.userData?.air && !air) air = o })
  const tower = toGroup('VanguardTower', collect(root, (o) => o === air))
  const hop = air ? toGroup('Skyhopper', collectOnly(root, air)) : null
  const scene = new Scene()
  scene.add(tower.group)
  if (hop) scene.add(hop.group)
  w.stats = { tower: { parts: tower.parts, tris: tower.tris }, skyhopper: hop && { parts: hop.parts, tris: hop.tris } }
  w.scene = scene
  w.ready = true
}

const isAncestor = (a: import('three').Object3D, b: import('three').Object3D) => { for (let p: import('three').Object3D | null = b; p; p = p.parent) if (p === a) return true; return false }

// The Skyhopper alone, still placed in the tower's frame so it sits on the pad.
function collectOnly(root: Group, air: import('three').Object3D) {
  const hidden: import('three').Object3D[] = []
  root.traverse((o) => { if (o !== root && o.visible && !isAncestor(o, air) && !isAncestor(air, o)) { o.visible = false; hidden.push(o) } })
  const res = collect(root, () => false)
  hidden.forEach((o) => (o.visible = true))
  return res
}

w.exportGlb = (which?: string) => new Promise((done, fail) => {
  const s = w.scene as Scene
  const target = which ? s.getObjectByName(which)! : s
  new GLTFExporter().parse(target, (r) => {
    const bytes = new Uint8Array(r as ArrayBuffer)
    let bin = ''
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    done(btoa(bin))
  }, fail, { binary: true, onlyVisible: true, maxTextureSize: 512 })
})

createRoot(document.getElementById('root')!).render(
  <Canvas frameloop="demand" dpr={1}>
    <SharedShapes />
    <Scene0 onReady={ready} />
  </Canvas>,
)
