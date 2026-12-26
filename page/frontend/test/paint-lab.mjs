// 数地图画布画了几帧、每帧发多少条指令：真的 MapPaint.tsx、MapCanvas.tsx、paint.ts，配假画布、虚拟时钟、最小的 react 钩子。
// 和电脑忙不忙无关。只给 v3-paint.test.mjs 用（一个进程里装一次）。
import { createRequire, registerHooks } from 'node:module'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ts = createRequire(import.meta.url)('typescript')
const STUB = {
  react: `let cells = [], at = 0, dirty = false; const effects = []
    export const __begin = own => { cells = own; at = 0; dirty = false; effects.length = 0 }
    export const __dirty = () => dirty
    export const __effects = () => { for (const run of effects.splice(0)) run() }
    export const useRef = value => (cells[at] ??= { current: value }, cells[at++])
    export const useEffect = (run, deps) => { const k = at++, last = cells[k]; if (!last || !deps || deps.some((dep, i) => dep !== last.deps[i])) { cells[k] = { deps }; effects.push(run) } }
    export const useState = first => { const own = cells, k = at++; own[k] ??= { value: first }; return [own[k].value, next => { if (own[k].value !== next) { own[k].value = next; dirty = true } }] }
    export const useLayoutEffect = useEffect, memo = part => part, useMemo = make => make(), useCallback = run => run`,
  'react/jsx-runtime': 'export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx, Fragment = 0',
  jotai: `export * from 'jotai/vanilla'; export const useAtom = () => [], useAtomValue = atom => globalThis.paintLabStore?.get(atom), useSetAtom = () => () => {}`,
  // state.ts 顺着引进来的组件要的，这里不画它们
  'motion/react': 'export const motion = {}, AnimatePresence = 0, animate = () => {}, useMotionValue = value => value, useReducedMotion = () => false, useTransform = () => {}',
}
registerHooks({
  resolve(name, context, next) {
    if (STUB[name]) return { url: `stub:${name}`, shortCircuit: true }
    if (context.parentURL === 'stub:jotai') return next(name, { ...context, parentURL: import.meta.url })
    if (name.startsWith('.') && context.parentURL?.startsWith('file:')) {
      const base = fileURLToPath(new URL(name, context.parentURL))
      if (existsSync(base) && statSync(base).isFile()) return next(name, context)
      for (const end of ['.ts', '.tsx']) if (existsSync(base + end)) return { url: pathToFileURL(base + end).href, shortCircuit: true }
    }
    return next(name, context)
  },
  load(url, context, next) {
    if (url.startsWith('stub:')) return { format: 'module', source: STUB[url.slice(5)], shortCircuit: true }
    if (!/\.tsx?$/.test(url)) return next(url, context)
    const source = ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), { compilerOptions: { target: 'ES2022', module: 'ESNext', jsx: 'react-jsx', verbatimModuleSyntax: true }, fileName: url }).outputText
    return { format: 'module', source, shortCircuit: true }
  },
})

const START = 1_800_000_000_000
const clock = { now: START, frames: [], timers: [], id: 1 }
Date.now = () => Math.round(clock.now)
performance.now = () => clock.now - START + 1000
globalThis.requestAnimationFrame = run => { clock.frames.push([clock.id, run]); return clock.id++ }
globalThis.cancelAnimationFrame = id => { clock.frames = clock.frames.filter(item => item[0] !== id) }
globalThis.setTimeout = (run, ms = 0) => { clock.timers.push([clock.id, clock.now + ms, run]); return clock.id++ }
globalThis.clearTimeout = id => { clock.timers = clock.timers.filter(item => item[0] !== id) }
globalThis.window = globalThis
globalThis.location = { href: 'https://game.test/v3/' }
globalThis.__API_BASE__ = '/v3/api/'
globalThis.devicePixelRatio = 2
globalThis.hb = { now: () => Date.now() }
let ops = 0
class Context {
  measureText(text) { ops += 1; return { width: [...String(text)].length * 9 } }
}
for (const name of ['save', 'restore', 'translate', 'scale', 'rotate', 'setTransform', 'beginPath', 'rect', 'roundRect', 'ellipse', 'arc', 'moveTo', 'lineTo', 'closePath', 'clip', 'fill', 'stroke', 'fillRect', 'strokeRect', 'clearRect', 'drawImage', 'fillText', 'setLineDash'])
  Context.prototype[name] = () => { ops += 1 }
for (const name of ['createLinearGradient', 'createRadialGradient']) Context.prototype[name] = () => { ops += 1; return { addColorStop() {} } }
class Canvas {
  width = 300
  height = 150
  getContext() { return (this.context ??= new Context()) }
}
globalThis.Path2D = class { roundRect() {} rect() {} addPath() {} }
globalThis.document = { createElement: () => new Canvas(), baseURI: 'https://game.test/v3/', visibilityState: 'visible', addEventListener() {}, removeEventListener() {}, documentElement: { style: { setProperty() {} } } }
/** 要过的贴图；arrive 是到了，lose 是没下到 */
export const images = []
globalThis.Image = class {
  complete = false
  naturalWidth = 0
  constructor() { images.push(this) }
  arrive() { this.complete = true; this.naturalWidth = 16; this.onload?.() }
  lose() { this.complete = true; this.onerror?.() }
}

/** 走 count 帧，返回画了的那些帧各发了多少条指令 */
export function run(count) {
  const drawn = []
  for (let n = 0; n < count; n++) {
    clock.now += 1000 / 60
    for (const [id, at, act] of [...clock.timers].sort((a, b) => a[1] - b[1])) if (at <= clock.now && clock.timers.some(item => item[0] === id)) {
      clearTimeout(id)
      act()
    }
    const frames = clock.frames.splice(0)
    if (frames.length === 0) continue
    ops = 0
    for (const [, act] of frames) act(performance.now())
    drawn.push(ops)
  }
  return drawn
}

const react = await import('react')
const { MapPaint } = await import('../v3/src/MapPaint.tsx')
export const camera = await import('../v3/src/camera.ts')
export const state = await import('../v3/src/state.ts')
globalThis.paintLabStore = state.store

/** 一个只有钩子的组件：重算一次，画完隔 commitMs 再跑它的 effect（浏览器先画、后跑）。 */
export function hook(use) {
  const cells = []
  return {
    dirty: () => react.__dirty(),
    render(commitMs = 0) {
      react.__begin(cells)
      const out = use()
      clock.now += commitMs
      react.__effects()
      return out
    },
  }
}

const value = at => {
  const listeners = []
  return { get: () => at, set: next => { at = next; for (const run of listeners) run(next) }, on: (_, run) => { listeners.push(run); return () => {} } }
}
/** 挂好的地图画布；show 换输入（和 React 重算一次一样），look 挪镜头 */
export function mount(input) {
  const x = value(0), y = value(0), scale = value(1)
  const pointed = { current: { hover: null, pressed: null } }
  const repaint = { current() {} }
  const element = new Canvas()
  const cells = []
  const show = change => {
    input = { ...input, ...change }
    react.__begin(cells)
    MapPaint({ input, pointed, repaint, x, y, scale, onClick() {}, onPointerMove() {}, onPointerLeave() {} }).props.ref.current = element
    react.__effects()
  }
  return { show, pointed, repaint, look: to => { x.set(to.x); y.set(to.y); scale.set(to.scale) } }
}
