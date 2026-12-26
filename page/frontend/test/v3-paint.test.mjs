import assert from 'node:assert/strict'
import { test } from 'node:test'
import { camera, images, mount, run, state } from './paint-lab.mjs'

// 地图画布什么时候画、画多少（docs/PERF.md §5）。8×8 张 5×5 的卡，每张挖开一半。
const cards = Array.from({ length: 64 }, (_, n) => ({
  id: n + 1, x: n % 8, y: Math.floor(n / 8), size: 5, composition: { emerald: 10, stone: 15 }, finished: false,
  cells: Array.from({ length: 25 }, (_, index) => index % 2 ? null : { kind: 'emerald', uid: 9, name: '别人' }),
}))
const view = camera.withToolbar(1280, 680)
const focus = cards[27]
const map = mount({
  cards, rich: new Map(), eyes: new Set(), view, level: 1, focusId: focus.id, uid: 7, version: 2, reduced: false,
  peeks: new Map(), opened: new Map(), fresh: {}, diggable: true, cooling: false, held: null, preview: null,
  peeked: null, fizzle: null, entrance: null, hoverCard: null, hbNow: () => Date.now(),
})
const go = level => {
  map.look(camera.cameraAt(camera.centerOf(focus), camera.scaleOf(level, view, cards), view))
  map.show({ level })
  run(240)
}
/** 停着的时候还画几帧（隔一会儿来扔掉没用的卡，允许一两帧） */
const idle = () => run(300).length

test('有一张贴图一直下不到：别的到齐以后就停下，不一直重画；到了再补画', () => {
  go(1)
  assert.ok(images.length > 1)
  const [missing] = images
  for (const image of images) if (image !== missing) image.arrive()
  missing.lose()
  run(1200)
  for (const image of images) if (image !== missing && !image.complete) image.arrive()
  run(240)
  assert.ok(idle() <= 2, '附近那一级')
  go(2)
  for (const image of images) if (image !== missing && !image.complete) image.arrive()
  run(240)
  assert.ok(idle() <= 2, '挖卡那一级')
  missing.arrive()
  assert.ok(run(60).length > 0)
  run(240)
  assert.ok(idle() <= 2)
})

test('别人挖开的格子：只在上面多画一圈光，不每帧重画整张卡；光没了就停下', () => {
  go(1)
  // 整屏的卡都从存着的贴，一帧多少条
  map.repaint.current()
  const [still] = run(1)
  const fresh = Object.fromEntries(cards.map(card => [`${card.id}:0`, { mine: false, at: Date.now() }]))
  map.show({ fresh })
  const frames = run(60)
  assert.ok(frames.length > 50)
  // 64 张卡上各有一格在闪：每张多十几条；以前每张卡整张现画，一帧上万条
  assert.ok(Math.max(...frames) < still + 64 * 25, `一帧 ${Math.max(...frames)} 条，平时 ${still} 条`)
  run(60)
  assert.ok(idle() <= 2)
})

test('点下去的那一格：画布自己听着，不用整个地图重算', () => {
  go(2)
  assert.ok(idle() <= 2)
  state.store.set(state.pendingAtom, { [`${focus.id}:1`]: true })
  assert.ok(run(30).length >= 29)
  state.store.set(state.pendingAtom, {})
  run(5)
  assert.ok(idle() <= 2)
})
