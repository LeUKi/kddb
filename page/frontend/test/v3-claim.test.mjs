import assert from 'node:assert/strict'
import { after, before, mock, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { identityToken, station, until } from '../../../game/test/fake-cf.mjs'
import { createServer } from 'vite'

// 真的 state.ts 和 api.ts 连真的 MineObject：自动领取没连上、过一会儿自己再来的那几次，什么时候不该再来
// （docs/PERF.md §3）；上一遍办成了、只知道“办过了”的回答怎么接上。
const sockets = []
const submits = []
/** 走 HTTP 的某个接口下几次：dead 没到游戏站 */
const plan = {}
let server
let state
let game
before(async () => {
  globalThis.window = {
    location: { href: 'https://game.test/v3/', origin: 'https://game.test' }, matchMedia: () => ({ matches: true }),
    setTimeout: (...all) => setTimeout(...all), clearTimeout: id => clearTimeout(id), setInterval: () => 0, clearInterval() {}, addEventListener() {}, removeEventListener() {},
  }
  globalThis.document = { baseURI: 'https://game.test/v3/', visibilityState: 'visible', hidden: false, querySelector: () => null, addEventListener() {}, removeEventListener() {} }
  globalThis.localStorage = { getItem: () => null, setItem() {} }
  globalThis.requestAnimationFrame = run => setTimeout(run, 16)
  globalThis.cancelAnimationFrame = id => clearTimeout(id)
  globalThis.__API_BASE__ = '/v3/api/'
  globalThis.hb = {
    ready: async () => ({ hongbao: { id: 'hb1', step: '0.01', unit: 'LDC', pool: '100.00', params: {} }, viewer: { signedIn: true, name: 'a', avatar: null } }),
    me: async () => ({ signedIn: true, open: true, claim: null }),
    on() {},
    now: () => Date.now(),
    identity: async ({ nonce }) => ({ identified: true, token: await identityToken(nonce) }),
    submit: async voucher => { submits.push(voucher); return { judged: false, reason: 'denied', message: '没允许' } },
    fill: async () => ({ filled: true }),
  }
  const outside = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const at = new URL(url)
    if (at.hostname !== 'game.test') return outside(url, init)
    const path = at.pathname.slice('/v3/api/'.length)
    if (plan[path]?.shift() === 'dead') throw new TypeError('Failed to fetch')
    return game.fetch(path + at.search, init)
  }
  globalThis.WebSocket = class {
    readyState = 0
    constructor(url) {
      sockets.push(this)
      const { search } = new URL(url)
      void game.fetch(`live${search}`, { headers: { Upgrade: 'websocket' } }).then(response => {
        this.end = response.webSocket
        this.readyState = 1
        this.onopen?.()
        const hear = text => { this.ready ||= text.includes('"ready"'); this.onmessage?.({ data: text }) }
        for (const text of this.end.heard.splice(0)) hear(text)
        this.end.onHear = hear
        this.end.onClose = code => { this.readyState = 3; this.onclose?.({ code }) }
      })
    }
    send(text) { this.end.send(text) }
    close() { this.end?.close(1000); this.readyState = 3; this.onclose?.({ code: 1000 }) }
  }
  server = await createServer({ root: fileURLToPath(new URL('../', import.meta.url)), configFile: false, server: { middlewareMode: true, watch: null, hmr: false, ws: false }, appType: 'custom', logLevel: 'silent' })
})
after(() => server.close())

const realTimeout = globalThis.setTimeout
/**
 * 假的钟往前拨 ms，拨一点就真的歇一下：签名、加密走真的时间，拨得太快，办一件事的时限会先到
 * （机器忙的时候更是）。ok 一满足就停。
 */
async function pass(ms, ok = null) {
  // 只是过时间、手上没有在办的事：一秒一秒拨
  const step = ok ? 50 : 1000
  for (let gone = 0; gone < ms; gone += step) {
    if (ok?.()) return
    mock.timers.tick(step)
    await new Promise(resolve => realTimeout(resolve, ok ? 5 : 20))
  }
  if (ok) assert.ok(ok(), `等不到：${ok}`)
}
/** 打开网页（每次都是新的一份 state.ts），他手上有 500 分 */
async function opened() {
  submits.length = 0
  game = await station({ digInterval: 1, creeper: 0 })
  server.moduleGraph.invalidateAll()
  state = await server.ssrLoadModule('/v3/src/state.ts')
  await state.start()
  await until(() => sockets.at(-1)?.ready)
  const { room } = game.object
  const player = room.players.get(10001)
  player.points = 500
  state.store.set(state.meAtom, { ...state.store.get(state.meAtom), points: 500 })
  mock.timers.enable({ apis: ['setTimeout'] })
  return { room, player, get: atom => state.store.get(atom) }
}
const close = () => {
  state.stop()
  mock.timers.reset()
}
/** 自动领取说了三遍都没到游戏站，等着过一会儿再来 */
async function missed(get) {
  plan.claim = ['dead', 'dead', 'dead']
  void state.claim(true)
  await pass(30_000, () => plan.claim.length === 0 && get(state.claimingAtom) === 'idle')
}

test('自动领取没连上，等着再来的时候有人加注：不再替他领，他接着挖', async () => {
  const { room, player, get } = await opened()
  try {
    room.game.used = room.game.pool - 1
    room.game.cards[1].deck = room.game.cards[1].deck.map(() => 'emerald')
    plan.claim = ['dead', 'dead', 'dead']
    const { broadcast, cell } = await room.dig(game.info, 10002, 'b', { cardId: 1, index: 0 }, Date.now())
    game.object.pushes.push(broadcast, cell)
    await pass(30_000, () => get(state.gameAtom).over && plan.claim.length === 0 && get(state.claimingAtom) === 'idle')
    Object.assign(game.info, { pool: '150.00', raises: [{ n: 1, username: 'c', units: 5000, at: new Date().toISOString() }] })
    await game.object.loadInfo('hb1')
    await pass(30_000, () => !get(state.gameAtom).over)
    assert.equal(get(state.blockedAtom), null)
    await pass(12_000)
    assert.deepEqual([player.status, submits.length], ['playing', 0])
  } finally {
    close()
  }
})

test('等着再来的时候他又能挖了（和商人换到了镐子）：不替他领；还是不能挖就照旧来', async () => {
  const { player, get } = await opened()
  try {
    state.store.set(state.blockedAtom, '镐子用完了')
    await missed(get)
    state.store.set(state.blockedAtom, null)
    await pass(12_000)
    assert.deepEqual([player.status, submits.length], ['playing', 0])
    state.store.set(state.blockedAtom, '镐子用完了')
    await missed(get)
    await pass(30_000, () => submits.length === 1)
    assert.equal(player.status, 'claimed')
  } finally {
    close()
  }
})

test('等着再来的时候他自己点了领取：凭证交过一次，不再自动交第二次', async () => {
  const { get } = await opened()
  try {
    state.store.set(state.blockedAtom, '镐子用完了')
    await missed(get)
    void state.claim()
    await pass(30_000, () => submits.length === 1)
    await pass(12_000)
    assert.equal(submits.length, 1)
  } finally {
    close()
  }
})

test('只知道“办过了”（房间中间重启过）：挖的那一格按序号补上，不当没挖成', async () => {
  const { get } = await opened()
  try {
    const { room } = game.object
    const real = room.dig.bind(room)
    // 办成了，回答里却什么都没有：和房间办完就重启、再说一遍时一样
    room.dig = async (...all) => {
      const out = await real(...all)
      return { answer: { ok: true, again: true, me: out.answer.me, claimNow: false, blocked: null }, broadcast: null, cell: null }
    }
    void state.dig(1, 7)
    await pass(30_000, () => get(state.gameAtom).cards[0].cells[7] !== null)
    assert.equal(get(state.meAtom).digs, 1)
    await pass(30_000, () => Object.keys(get(state.pendingAtom)).length === 0)
    assert.equal(get(state.toastAtom)?.tone === 'bad', false)
  } finally {
    close()
  }
})
