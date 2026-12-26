import assert from 'node:assert/strict'
import { test } from 'node:test'
import { camera, hook, images, mount, run, state } from './paint-lab.mjs'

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

test('冷却的样子：等完了一定收起，画完时已经等完的也收；只重算两次', async () => {
  const { useIsCooling } = await import('../v3/src/Hud.tsx')
  const { store } = state
  store.set(state.gameAtom, { seq: 1, cards: [], rules: { digInterval: 3, items: 2 } })
  // 还剩多少毫秒、画完隔多久才跑 effect
  for (const [left, late] of [[2000, 5], [20, 5], [20, 30], [3, 5]]) {
    store.set(state.readyAtAtom, Date.now() + left)
    const part = hook(useIsCooling)
    let cooling = part.render(late), renders = 1
    assert.equal(cooling, true)
    for (let frame = 0; frame < 200; frame++) {
      run(1)
      if (part.dirty()) cooling = part.render(late), renders += 1
    }
    assert.deepEqual([cooling, renders], [false, 2], `还剩 ${left} 毫秒，晚 ${late} 毫秒`)
  }
  store.set(state.gameAtom, null)
})

test('从挖卡那一级缩小：第一帧就有当前卡清楚的那张（不闪一下糊的、不闪以前的样子）', () => {
  go(2)
  run(400)
  map.show({ level: 1 })
  const [first, second] = run(2)
  // 当前卡在换级那一帧就画好存着，下一帧只贴
  assert.ok(first > second + 300, `第一帧 ${first} 条，第二帧 ${second} 条`)
  go(1)
})

test('用道具等回答时，点的那一格多一圈金边：没挖开的、挖开的都有', () => {
  go(2)
  for (const [held, index] of [['spyglass', 1], ['torch', 12]]) {
    map.show({ held, preview: { cells: [index], skip: [], ok: true, words: '', at: index } })
    run(5)
    map.repaint.current()
    const [idle] = run(1)
    state.store.set(state.workingAtom, { item: held, cardId: focus.id, index })
    const [waiting] = run(1)
    assert.ok(waiting > idle, `${held}：${idle} → ${waiting}`)
    state.store.set(state.workingAtom, null)
    run(1)
  }
  map.show({ held: null, preview: null })
})

test('绿色火把的贴图最后才到：存着的那张卡补画', () => {
  const lit = cards.map(card => card.id === focus.id + 1 ? { ...card, torches: [{ at: 12, level: 0, v: 2 }] } : card)
  const copper = images.find(image => /copper_torch/.test(image.src))
  if (copper) Object.assign(copper, { complete: false, naturalWidth: 0 })
  map.show({ cards: lit })
  go(1)
  const late = images.find(image => /copper_torch/.test(image.src))
  map.repaint.current()
  const [still] = run(1)
  late.arrive()
  assert.ok(Math.max(0, ...run(10)) > still + 300)
})

test('望远镜还没回答就放下：别的格子照样能挖', async () => {
  const me = { points: 0, chances: 9, digs: 1, status: 'playing', items: {}, peeks: [], coolingMs: 0 }
  const game = { seq: 1, cards: [{ ...focus, cells: Array(25).fill(null) }], feed: [], rules: { digInterval: 1, items: 2, step: '0.01' }, left: 100, pool: 100, over: null, stats: {} }
  const asked = []
  const says = { nonce: { nonce: 'n' }, hello: { ticket: 't', uid: 7, keyed: true, game, me, blocked: null }, dig: { ok: false, message: '', me } }
  globalThis.fetch = async url => {
    const path = new URL(url).pathname.split('/').pop()
    asked.push(path)
    if (path === 'use') await new Promise(() => {})
    return new Response(JSON.stringify(says[path] ?? {}))
  }
  globalThis.WebSocket = class { close() {} }
  document.querySelector = () => null
  globalThis.setInterval = () => 0
  globalThis.hb = { now: () => Date.now(), on() {}, ready: async () => ({ hongbao: { id: 'hb1', step: '0.01' }, viewer: {} }), me: async () => ({ signedIn: true, open: true }), identity: async () => ({ identified: true, token: 'x' }) }
  const settle = async () => { for (let n = 0; n < 40; n++) await new Promise(setImmediate) }
  await state.start()
  state.store.set(state.heldAtom, 'spyglass')
  void state.applyItem('spyglass', { cardId: focus.id, index: 3 })
  await settle()
  state.putDown()
  void state.dig(focus.id, 20)
  await settle()
  assert.deepEqual(asked, ['nonce', 'hello', 'use', 'dig'])
})
