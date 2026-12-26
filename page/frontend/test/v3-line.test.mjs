import assert from 'node:assert/strict'
import { after, before, mock, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { identityToken, station, until } from '../../../game/test/fake-cf.mjs'
import { createServer } from 'vite'

// 真的 api.ts 连真的 MineObject（fake-cf.mjs 只顶替平台）：在实时连接上挖，断了、没回答就走 HTTP，只办一次；
// 数进房间的请求。
let server
let api
let game
let sockets
let blocked = false
before(async () => {
  globalThis.window = { location: { href: 'https://game.test/v3/' } }
  globalThis.__API_BASE__ = '/v3/api/'
  globalThis.hb = { identity: async ({ nonce }) => ({ identified: true, token: await identityToken(nonce) }) }
  const outside = globalThis.fetch
  globalThis.fetch = (url, init = {}) => {
    const at = new URL(url)
    return at.hostname === 'game.test' ? game.fetch(at.pathname.slice('/v3/api/'.length) + at.search, init) : outside(url, init)
  }
  globalThis.WebSocket = class {
    readyState = 0
    said = []
    constructor(url) {
      sockets.push(this)
      url = new URL(url)
      if (blocked) return void setImmediate(() => this.onclose?.({ code: 1006 }))
      void game.fetch(`live${url.search}`, { headers: { Upgrade: 'websocket' } }).then(response => {
        this.end = response.webSocket
        this.readyState = 1
        this.onopen?.()
        // 房间接上时就说的（ready）排在 onopen 后面到
        const hear = text => { if (!this.deaf) { this.onmessage?.({ data: text }); this.said.push(text) } }
        for (const text of this.end.heard.splice(0)) hear(text)
        this.end.onHear = hear
        this.end.onClose = code => { this.readyState = 3; this.onclose?.({ code }) }
      })
    }
    send(text) { this.end.send(text) }
    close() { this.end?.close(1000); this.readyState = 3; this.onclose?.({ code: 1000 }) }
  }
  server = await createServer({ root: fileURLToPath(new URL('../', import.meta.url)), configFile: false, server: { middlewareMode: true, watch: null }, appType: 'custom', logLevel: 'silent' })
  api = await server.ssrLoadModule('/v3/src/api.ts')
})
after(() => server.close())

async function opened() {
  sockets = []
  game = await station()
  const mine = new api.GameApi('hb1')
  const state = await mine.hello()
  let caught = 0
  let seq = state.game.seq
  const stop = mine.live(message => { if (message.seq) seq = Math.max(seq, message.seq) }, () => { caught += 1 }, { seq: () => seq })
  await until(() => blocked ? sockets.length > 0 : ready(sockets.at(-1)))
  return { mine, stop, caught: () => caught, bill: () => ({ ...game.count, paths: [...game.count.paths] }) }
}
/** 这条连接收到 ready 了 */
const ready = socket => socket?.said?.some(text => text.includes('"ready"')) ?? false
const digs = () => game.map.get('player:10001')?.digs ?? 0

test('打开到挖一格：进房间的只有 hello、live 两次 HTTP 和一条消息；nonce、连上时补漏不进', async () => {
  const { mine, stop, caught } = await opened()
  assert.deepEqual(game.count.paths, ['hello', 'live'])
  const answer = await mine.dig(1, 0)
  assert.equal(answer.ok, true)
  assert.equal(answer.update.type, 'cell')
  assert.deepEqual([game.count.http, game.count.messages, caught(), digs()], [2, 1, 0, 1])
  stop()
})

test('回答丢在路上（连接看着还开着）：等 4 秒，断开重连，拿同一把钥匙走 HTTP，只挖一次、拿到同一个结果', async () => {
  const { mine, stop } = await opened()
  sockets.at(-1).deaf = true
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const asked = mine.dig(1, 1)
    await until(() => digs() === 1)
    mock.timers.tick(api.ANSWER_WAIT_MS)
    const answer = await asked
    assert.deepEqual([answer.ok, answer.again, answer.result.index], [true, true, 1])
    assert.deepEqual([digs(), game.count.paths.filter(path => path === 'dig').length], [1, 1])
    // 断开以后照常重连，接着在新的连接上挖
    mock.timers.tick(1000)
    await until(() => sockets.length === 2 && ready(sockets[1]))
    const { http } = game.count
    assert.equal((await mine.summary()).me.digs, 1)
    assert.equal(game.count.http, http)
  } finally {
    mock.timers.reset()
  }
  stop()
})

test('说出去以后连接马上断了：不等 4 秒，马上走 HTTP，只挖一次', async () => {
  const { mine, stop } = await opened()
  const socket = sockets.at(-1)
  socket.deaf = true
  const startedAt = Date.now()
  const asked = mine.dig(1, 2)
  socket.end.peer.close(1006)
  assert.equal((await asked).ok, true)
  assert.ok(Date.now() - startedAt < api.ANSWER_WAIT_MS / 2)
  assert.equal(game.count.paths.filter(path => path === 'dig').length, 1)
  assert.equal(digs(), 1)
  stop()
})

test('WebSocket 连不上的网络：一直走 HTTP，和以前一样', async () => {
  blocked = true
  const { mine, stop } = await opened()
  assert.equal((await mine.dig(1, 3)).ok, true)
  assert.deepEqual([game.count.messages, game.count.paths], [0, ['hello', 'dig']])
  stop()
  blocked = false
})

test('以前的游戏站（不说 ready）：2.5 秒后自己补漏，挖走 HTTP', async () => {
  const { mine, stop: stopFirst } = await opened()
  stopFirst()
  const greet = Object.getPrototypeOf(game.object).greet
  Object.getPrototypeOf(game.object).greet = async () => {}
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    let caught = 0
    const stop = mine.live(() => {}, () => { caught += 1 }, { seq: () => 0 })
    await until(() => sockets.at(-1).readyState === 1)
    assert.equal(caught, 0)
    mock.timers.tick(api.READY_WAIT_MS)
    assert.equal(caught, 1)
    const { http } = game.count
    assert.equal((await mine.dig(1, 4)).ok, true)
    assert.deepEqual([game.count.http - http, game.count.messages], [1, 0])
    // hello 时认钥匙、现在退回了不认的那一版：道具没等到回答也不说第二遍
    flaky('use', ['lost', 'lost'])
    await assert.rejects(patiently(mine.use({ item: 'potion' })), /连不上矿洞/)
    assert.equal(game.count.paths.filter(path => path === 'use').length, 1)
    stop()
  } finally {
    mock.timers.reset()
    Object.getPrototypeOf(game.object).greet = greet
  }
})

test('票据到期：这一次走 HTTP（重新认人），新票据告诉连接，下一次又在连接上', async () => {
  const { mine, stop } = await opened()
  const seat = game.sockets[0].socket
  seat.serializeAttachment({ ...seat.deserializeAttachment(), exp: 1 })
  mine.ticket = await game.ticket(10001, Date.now() - 1)
  assert.equal((await mine.dig(1, 5)).ok, true)
  await until(() => seat.deserializeAttachment().exp > 1)
  assert.equal(digs(), 1)
  const { http } = game.count
  assert.equal((await mine.summary()).me.digs, 1)
  assert.equal(game.count.http, http)
  stop()
})

test('闲着被掐断过的连接，以后才发心跳', async () => {
  const { stop } = await opened()
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() })
  try {
    const pings = []
    // 刚说过话就断的（网络不稳、游戏站发版）：重连，不发心跳
    sockets.at(-1).end.peer.close(1006)
    mock.timers.tick(1000)
    await until(() => sockets.length === 2 && ready(sockets[1]))
    sockets.at(-1).end.peer.onHear = text => pings.push(text)
    mock.timers.tick(170_000)
    assert.deepEqual(pings, [])
    // 闲了将近 3 分钟才断的
    sockets.at(-1).end.peer.close(1006)
    mock.timers.tick(1000)
    await until(() => sockets.length === 3 && ready(sockets[2]))
    sockets.at(-1).end.peer.onHear = text => pings.push(text)
    mock.timers.tick(170_000)
    assert.deepEqual(pings, ['ping', 'ping', 'ping'])
  } finally {
    mock.timers.reset()
  }
  stop()
})

/** 走 HTTP 的下几次 which：lost 办成了但回答丢了，dead 没到游戏站，half 回答只收到一半，hang 一直没声音 */
function flaky(which, plan) {
  const real = game.fetch
  game.fetch = async (path, init) => {
    if (!path.startsWith(which) || plan.length === 0) return real(path, init)
    const how = plan.shift()
    if (how === 'dead') throw new TypeError('Failed to fetch')
    if (how === 'hang') return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))))
    await real(path, init)
    if (how === 'half') return new Response('{"ok":tr', { status: 200 })
    throw new TypeError('Failed to fetch')
  }
}
/** 一边放假的钟往前走，一边等 */
async function patiently(promise, step = 500) {
  let done = false
  promise.then(() => { done = true }, () => { done = true })
  await until(() => {
    if (!done) mock.timers.tick(step)
    return done
  })
  return promise
}

test('只有 HTTP 的网络，回答丢了、只收到一半：自己再说一遍，只挖一次；游戏站不认钥匙的，道具只说一遍', async () => {
  blocked = true
  try {
    const { mine, stop } = await opened()
    stop()
    let slow = 0
    mine.onSlow = () => { slow += 1 }
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      flaky('dig', ['lost', 'half'])
      const answer = await patiently(mine.dig(1, 6))
      assert.deepEqual([answer.ok, answer.again, answer.result.index, digs(), slow], [true, true, 6, 1, 2])
      flaky('dig', ['dead', 'dead', 'dead'])
      await assert.rejects(patiently(mine.dig(1, 7)), /连不上矿洞/)
      assert.equal(digs(), 1)
      flaky('use', ['lost'])
      assert.equal((await patiently(mine.use({ item: 'potion' }))).ok, false)
      mine.keyed = false
      flaky('use', ['lost', 'lost'])
      await assert.rejects(patiently(mine.use({ item: 'potion' })), /连不上矿洞/)
    } finally {
      mock.timers.reset()
    }
  } finally {
    blocked = false
  }
})

test('一直没声音的：到点就不等了，再说一遍；带整局的不设时限', async () => {
  blocked = true
  try {
    const { mine, stop } = await opened()
    stop()
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      flaky('dig', ['hang'])
      assert.equal((await patiently(mine.dig(1, 8))).ok, true)
      let signal = 'none'
      const real = game.fetch
      game.fetch = (path, init) => { signal = init.signal; return real(path, init) }
      await mine.state()
      assert.equal(signal, undefined)
      signal = 'none'
      await mine.since(0)
      assert.equal(signal, undefined)
    } finally {
      mock.timers.reset()
    }
  } finally {
    blocked = false
  }
})

test('网络恢复、回到前台：正等着重连的马上连；认人失败在等 5 分钟的不提前', async () => {
  const listeners = {}
  const { addEventListener, removeEventListener } = globalThis
  globalThis.addEventListener = (type, run) => { listeners[type] = run }
  globalThis.removeEventListener = type => { delete listeners[type] }
  const { identity } = globalThis.hb
  const beats = async () => { for (let n = 0; n < 50; n++) await new Promise(resolve => setImmediate(resolve)) }
  try {
    const { mine, stop } = await opened()
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      sockets.at(-1).end.peer.close(1006)
      assert.equal(sockets.length, 1)
      listeners.online()
      await until(() => sockets.length === 2 && ready(sockets[1]))
      listeners.online()
      assert.equal(sockets.length, 2)
      // 票据旧了、又认不出人
      let asked = 0
      globalThis.hb.identity = async () => { asked += 1; return { identified: false, reason: 'denied' } }
      mine.ticketAt = 1
      sockets.at(-1).end.peer.close(1006)
      mock.timers.tick(1000)
      await until(() => asked === 1)
      await beats()
      listeners.online()
      await beats()
      assert.equal(asked, 1)
    } finally {
      mock.timers.reset()
    }
    stop()
    assert.deepEqual(Object.keys(listeners), [])
  } finally {
    globalThis.hb.identity = identity
    Object.assign(globalThis, { addEventListener, removeEventListener })
  }
})

test('断了 4 秒还没接上才说断线，接上了就收回；从来没连上过的不说', async () => {
  const { mine, stop } = await opened()
  const said = []
  mine.onLost = lost => said.push(lost)
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    // 发版那种断一下：一秒内接上，不说
    sockets.at(-1).end.peer.close(1006)
    mock.timers.tick(1000)
    await until(() => sockets.length === 2 && ready(sockets[1]))
    mock.timers.tick(api.LOST_AFTER_MS)
    assert.equal(said.includes(true), false)
    blocked = true
    sockets.at(-1).end.peer.close(1006)
    for (let n = 0; n < 5; n++) {
      mock.timers.tick(1000)
      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.equal(said.at(-1), true)
    assert.equal(said.filter(Boolean).length, 1)
    blocked = false
    const { length } = sockets
    mock.timers.tick(30_000)
    await until(() => sockets.length > length && ready(sockets.at(-1)))
    assert.equal(said.at(-1), false)
    stop()
    // 不让用 WebSocket 的网络
    blocked = true
    const never = mine.live(() => {}, () => {})
    said.length = 0
    for (let n = 0; n < 10; n++) {
      mock.timers.tick(1000)
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.equal(said.includes(true), false)
    never()
  } finally {
    blocked = false
    mock.timers.reset()
  }
})

test('网页自带 nonce：打开时不再单独要；同一个再用一次不认，自己换一个，不多问红包站以外的事', async () => {
  sockets = []
  game = await station()
  const html = '<head><title>矿洞夺宝</title></head>'
  game.env.ASSETS = { fetch: async () => new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', etag: '"a"' } }) }
  const page = await game.fetch('../')
  assert.equal(page.headers.get('cache-control'), 'no-store')
  const nonce = /name="kddb-nonce" content="([^"]+)"/.exec(await page.text())[1]
  const asked = []
  const real = game.fetch
  game.fetch = (path, init) => { asked.push(path.split('?')[0]); return real(path, init) }
  let metas = 0
  globalThis.document = { querySelector: () => { metas += 1; return { content: nonce, remove() {} } } }
  try {
    const mine = new api.GameApi('hb1')
    await mine.hello()
    assert.deepEqual(asked, ['hello'])
    assert.equal(mine.uid, 10001)
    asked.length = 0
    await new api.GameApi('hb1').hello()
    assert.deepEqual(asked, ['hello', 'nonce', 'hello'])
    assert.equal(metas, 2)
  } finally {
    delete globalThis.document
  }
})

test('网络不通时换票据失败：网络一恢复就重连，不等 5 分钟', async () => {
  const listeners = {}
  const { addEventListener, removeEventListener } = globalThis
  globalThis.addEventListener = (type, run) => { listeners[type] = run }
  globalThis.removeEventListener = type => { delete listeners[type] }
  const beats = async () => { for (let n = 0; n < 50; n++) await new Promise(resolve => setImmediate(resolve)) }
  try {
    const { mine, stop } = await opened()
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      mine.ticketAt = 1
      flaky('nonce', ['dead'])
      sockets.at(-1).end.peer.close(1006)
      mock.timers.tick(1000)
      await beats()
      assert.equal(sockets.length, 1)
      listeners.online()
      for (let n = 0; n < 20 && sockets.length < 2; n++) { await beats(); await new Promise(resolve => setImmediate(resolve)) }
      assert.equal(sockets.length, 2)
    } finally { mock.timers.reset() }
    stop()
  } finally { Object.assign(globalThis, { addEventListener, removeEventListener }) }
})

test('道具再说的那一遍走 again/use：以前的游戏站回 404，不会再用一次；挖格子照旧', async () => {
  blocked = true
  try {
    const { mine, stop } = await opened()
    stop()
    const asked = []
    const real = game.fetch
    game.fetch = (path, init) => {
      asked.push(path.split('?')[0])
      if (path.startsWith('again/')) return Promise.resolve(new Response('{"message":"没有这个接口"}', { status: 404 }))
      return real(path, init)
    }
    flaky('use', ['lost'])
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      await assert.rejects(patiently(mine.use({ item: 'potion' })), /连不上矿洞/)
      assert.deepEqual(asked, ['use', 'again/use'])
      asked.length = 0
      flaky('dig', ['lost'])
      assert.equal((await patiently(mine.dig(1, 9))).ok, true)
      assert.deepEqual(asked, ['dig', 'dig'])
    } finally { mock.timers.reset() }
  } finally { blocked = false }
})

test('漏的多、网又慢：说过 hi 就等着，不自己再要一份整局；一直没下文才去补漏', async () => {
  sockets = []
  game = await station()
  const { greet } = Object.getPrototypeOf(game.object)
  // 只说 hi，漏的还在路上
  Object.getPrototypeOf(game.object).greet = async socket => { socket.send('{"type":"hi","rpc":1}') }
  const mine = new api.GameApi('hb1')
  await mine.hello()
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    let caught = 0
    const stop = mine.live(() => {}, () => { caught += 1 }, { seq: () => 0 })
    await until(() => sockets.at(-1)?.said.length === 1)
    mock.timers.tick(api.READY_WAIT_MS * 2)
    assert.equal(caught, 0)
    mock.timers.tick(api.READY_LONG_MS)
    assert.equal(caught, 1)
    stop()
  } finally {
    mock.timers.reset()
    Object.getPrototypeOf(game.object).greet = greet
  }
})

test('补漏带着整局，等得比办事久：4 秒没下完不断开', async () => {
  const { mine, stop } = await opened()
  sockets.at(-1).deaf = true
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const asked = mine.since(0)
    await until(() => game.count.messages === 1)
    mock.timers.tick(api.ANSWER_WAIT_MS * 2)
    assert.equal(sockets.length, 1)
    assert.equal(sockets[0].readyState, 1)
    mock.timers.tick(api.SINCE_WAIT_MS)
    assert.ok((await asked).messages || (await asked).state)
  } finally {
    mock.timers.reset()
  }
  stop()
})

test('学会发心跳以后退回不回心跳的那一版：好好的连接不断开', async () => {
  const { stop } = await opened()
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() })
  try {
    mock.timers.tick(170_000)
    sockets.at(-1).end.peer.close(1006)
    mock.timers.tick(1000)
    await until(() => sockets.length === 2 && ready(sockets[1]))
    mock.timers.tick(51_000)
    assert.ok(sockets[1].said.includes('pong'))
    sockets.at(-1).end.peer.close(1006)
    mock.timers.tick(1000)
    await until(() => sockets.length === 3 && ready(sockets[2]))
    sockets.at(-1).end.peer.onHear = () => {}
    for (let n = 0; n < 20; n++) {
      mock.timers.tick(30_000)
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.equal(sockets.length, 3)
  } finally {
    mock.timers.reset()
  }
  stop()
})
