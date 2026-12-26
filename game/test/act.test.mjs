import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { settle, station, until } from "./fake-cf.mjs";
import { MESSAGE_MAX, Pace, RATE_BURST, RATE_CUT, readAsk } from "../worker/act.mjs";

const stations = [];
const open = async (params) => { const s = await station(params); stations.push(s); return s; };
after(() => { for (const s of stations.reverse()) s.restore(); });

const KEY = "abcdefgh12345678";
/** 新网页连上：rpc=1，带手上的序号。 */
async function join(s, { uid = 10001, seq = 0, query = "&rpc=1", exp } = {}) {
  const response = await s.fetch(`live?hb=hb1&v=2&ticket=${await s.ticket(uid, exp)}${query}${seq === null ? "" : `&seq=${seq}`}`, { headers: { Upgrade: "websocket" } });
  assert.equal(response.status, 101);
  await settle();
  const socket = response.webSocket;
  let id = 0;
  return {
    socket,
    // 刚连上那一声 hi 不算
    frames: () => socket.heard.map((text) => JSON.parse(text)).filter((data) => data.type !== "hi"),
    say: async (name, body, k) => {
      const mine = ++id;
      socket.send(JSON.stringify({ id: mine, ...(k ? { k } : {}), do: name, in: body }));
      await settle();
      return socket.heard.map((text) => JSON.parse(text)).find((data) => data.re === mine);
    },
  };
}
const post = async (s, path, body, uid = 10001) => {
  const response = await s.fetch(`${path}?hb=hb1`, { method: "POST", headers: { authorization: `Ticket ${await s.ticket(uid)}` }, body: JSON.stringify(body) });
  return { status: response.status, out: await response.json() };
};
const stored = (s, uid = 10001) => s.map.get(`player:${uid}`);

describe("在实时连接上办事", () => {
  it("nonce 在外层签，不进房间；房间照样认", async () => {
    const s = await open();
    const response = await s.fetch("nonce?hb=hb1");
    assert.match((await response.json()).nonce, /^[\w-]{16}\.\d+\.[\w-]{22}$/);
    assert.equal(s.count.http, 0);
  });

  it("挖一格：回答和 HTTP 的一样，存储一样，只算 1/20 次请求；别人收到推送", async () => {
    const s = await open(), h = await open();
    const other = await join(s, { uid: 10002, query: "", seq: null });
    const me = await join(s);
    const before = s.count.http;
    const { re, status, out } = await me.say("dig", { cardId: 1, index: 3 }, KEY);
    assert.deepEqual([re, status, out.ok, out.me.digs, out.update.type], [1, 200, true, 1, "cell"]);
    assert.equal(s.count.http, before);
    assert.equal(s.count.messages, 1);
    const http = await post(h, "dig", { cardId: 1, index: 3, v: 2 });
    const plain = (value) => JSON.parse(JSON.stringify(value, (key, item) => (["at", "coolingMs", "creeperMs", "noiseAt"].includes(key) ? 0 : item)));
    assert.deepEqual(plain(out), plain(http.out));
    s.object.pushes.flush();
    assert.ok(other.frames().flat().some((message) => message.type === "cell" && message.index === 3));
  });

  it("以前的网页（没带 rpc）：不多收东西，说什么都不理", async () => {
    const s = await open();
    const old = await join(s, { query: "", seq: null });
    assert.equal(await old.say("dig", { cardId: 1, index: 0 }, KEY), undefined);
    assert.deepEqual(old.frames(), []);
    assert.equal(s.map.get("player:10001"), undefined);
  });

  it("没等到回答、同一把钥匙走 HTTP 再说一遍：给上次的回答，机会只扣一次，奖励只发一次", async () => {
    const s = await open();
    const me = await join(s);
    const first = (await me.say("dig", { cardId: 1, index: 4 }, KEY)).out;
    const { chances, points } = stored(s);
    const again = (await post(s, "dig", { cardId: 1, index: 4, v: 2, k: KEY })).out;
    assert.deepEqual([again.ok, again.again, again.result, again.update], [true, true, first.result, first.update]);
    assert.deepEqual([stored(s).chances, stored(s).points, stored(s).digs, s.map.get("game").seq], [chances, points, 1, 1]);
    // 换一把钥匙是另一件事：这一格已经挖开了
    assert.equal((await post(s, "dig", { cardId: 1, index: 4, v: 2, k: `${KEY}2` })).out.ok, false);
  });

  it("两条路同时到（钥匙一样）：也只办一次", async () => {
    const s = await open();
    await join(s);
    s.object.room.players.clear();
    const both = await Promise.all([1, 2, 3].map(() => post(s, "dig", { cardId: 1, index: 5, v: 2, k: KEY })));
    assert.deepEqual(both.map(({ out }) => out.ok), [true, true, true]);
    assert.equal(stored(s).digs, 1);
    assert.equal(s.map.get("game").seq, 1);
  });

  it("用道具不是天生只做一次的（火把）：同一把钥匙说三遍只用掉一个", async () => {
    const s = await open();
    const me = await join(s);
    await me.say("summary", {});
    const player = await s.object.room.playerOf(s.object.room.game, 10001, "p10001");
    player.items.potion = 3;
    const first = (await me.say("use", { item: "potion" }, KEY)).out;
    assert.equal(first.ok, true, first.message);
    await Promise.all([post(s, "use", { item: "potion", k: KEY }), me.say("use", { item: "potion" }, KEY)]);
    assert.equal(stored(s).items.potion, 2);
    await me.say("use", { item: "potion" }, `${KEY}2`);
    assert.equal(stored(s).items.potion, 1);
  });

  it("同一拍到的两遍（房间层面）：动手前再看一次，药水只喝一瓶", async () => {
    const s = await open();
    await post(s, "dig", { cardId: 1, index: 0, v: 2 });
    const { room } = s.object;
    const player = room.players.get(10001);
    player.items.potion = 3;
    const both = await Promise.all([1, 2].map(() => room.use(s.info, 10001, "p10001", { item: "potion" }, Date.now(), { k: KEY })));
    assert.deepEqual(both.map(({ answer }) => answer.ok), [true, true]);
    assert.equal(player.items.potion, 2);
  });

  it("房间刚睡醒，同一个人的两件事同一拍到：用同一份人，不互相覆盖", async () => {
    const s = await open();
    await post(s, "dig", { cardId: 1, index: 0, v: 2 });
    s.wake();
    const { room } = s.object;
    await room.load();
    const later = Date.now() + 5000;
    await Promise.all([room.dig(s.info, 10001, "p10001", { cardId: 1, index: 1 }, later), room.summary(s.info, 10001, "p10001")]);
    await room.dig(s.info, 10001, "p10001", { cardId: 1, index: 2 }, later + 5000);
    assert.equal(stored(s).digs, 3);
  });

  it("办完、没来得及回答房间就重启了：钥匙和这一挖一起存着，再说一遍不会再挖", async () => {
    const s = await open();
    const me = await join(s);
    await me.say("dig", { cardId: 1, index: 6 }, KEY);
    s.wake();
    const { out } = await me.say("dig", { cardId: 1, index: 6 }, KEY);
    assert.deepEqual([out.ok, out.again, out.result, out.me.digs], [true, true, undefined, 1]);
    assert.equal(stored(s).digs, 1);
  });

  it("房间睡醒（内存没了、连接还在）：照样认得是谁，接着挖", async () => {
    const s = await open({ digInterval: 1 });
    const me = await join(s);
    s.wake();
    const { status, out } = await me.say("dig", { cardId: 1, index: 7 }, KEY);
    assert.deepEqual([status, out.ok], [200, true]);
    assert.equal(stored(s).name, "p10001");
  });

  it("票据到期：401，不办；auth 换上同一个人的新票据接着办，别人的不行", async () => {
    const s = await open();
    const me = await join(s);
    const seat = s.sockets[0].socket;
    seat.serializeAttachment({ ...seat.deserializeAttachment(), exp: Date.now() - 1 });
    assert.equal((await me.say("dig", { cardId: 1, index: 0 }, KEY)).status, 401);
    assert.equal(s.map.get("player:10001"), undefined);
    assert.equal((await me.say("auth", { ticket: await s.ticket(10002) })).status, 401);
    assert.equal((await me.say("auth", { ticket: await s.ticket() })).status, 200);
    assert.equal((await me.say("dig", { cardId: 1, index: 0 }, KEY)).out.ok, true);
  });

  it("连的时候带序号：漏的几条直接发下来，最后一条是 ready；不漏只有 ready；房间重启过给整局", async () => {
    const s = await open();
    const me = await join(s);
    assert.deepEqual(me.frames(), [[{ type: "ready", rpc: 1 }]]);
    for (const index of [0, 1]) await post(s, "dig", { cardId: 1, index, v: 2 }, 10003 + index);
    const late = await join(s, { uid: 10002, seq: 1 });
    assert.deepEqual(late.frames()[0].map((message) => [message.type, message.seq]), [["cell", 2], ["ready", undefined]]);
    s.wake();
    const lost = await join(s, { uid: 10002, seq: 1 });
    assert.deepEqual(lost.frames()[0].map((message) => message.type), ["state", "ready"]);
    assert.equal(lost.frames()[0][0].state.game.seq, 2);
    assert.equal(s.count.paths.filter((path) => path === "since").length, 0);
  });

  it("刚连上先说一声 hi，不等补漏读完", async () => {
    const s = await open();
    let go = () => {};
    s.object.room.since = async () => { await new Promise((resolve) => { go = () => resolve(undefined); }); return { messages: [] }; };
    const me = await join(s);
    assert.deepEqual(me.socket.heard.map((text) => JSON.parse(text)), [{ type: "hi", rpc: 1 }]);
    go();
    await until(() => me.socket.heard.length === 2);
    assert.deepEqual(JSON.parse(me.socket.heard[1]), [{ type: "ready", rpc: 1 }]);
  });

  it("手机上那一件没等到回答，电脑上又办成了二十件：再说一遍还是只办一次", async () => {
    const s = await open();
    await post(s, "dig", { cardId: 1, index: 0, v: 2 });
    const player = s.object.room.players.get(10001);
    player.items.potion = 3;
    await post(s, "use", { item: "potion", k: KEY });
    for (let i = 0; i < 20; i++) s.object.room.done(player, `computer-dig-${i}`);
    const { out } = await post(s, "use", { item: "potion", k: KEY });
    assert.deepEqual([out.again, player.items.potion], [true, 2]);
  });

  it("苦力怕说两遍：只炸一次", async () => {
    const s = await open({ creeper: 60 });
    await post(s, "dig", { cardId: 1, index: 0, v: 2 });
    const player = s.object.room.players.get(10001);
    Object.assign(player, { points: 1000, activeAt: Date.now() - 120_000, lastDigAt: Date.now() - 120_000 });
    const { room } = s.object;
    const now = Date.now();
    const both = await Promise.all([1, 2].map(() => room.creeper(s.info, 10001, "p10001", now, { k: KEY })));
    assert.deepEqual(both.map((out) => out.ok), [true, true]);
    assert.equal(player.points, 1000 - both[0].lost);
    assert.ok(both[0].lost > 0);
    assert.equal((await room.creeper(s.info, 10001, "p10001", now, { k: KEY })).again, true);
  });

  it("回答丢了、再说一遍以前有人加注：还剩多少、结束没有按现在的，不叫他领取", async () => {
    const s = await open({ digInterval: 1 });
    Object.assign(s.info, { units: { pool: 10000, raised: 0, unclaimed: 10000 }, raises: [] });
    const me = await join(s);
    await me.say("summary", {});
    const { game } = s.object.room;
    game.cards[1].deck = game.cards[1].deck.map(() => "emerald");
    game.used = game.pool - 1;
    const first = (await me.say("dig", { cardId: 1, index: 0 }, KEY)).out;
    assert.deepEqual([first.update.over, first.claimNow], [true, true]);
    Object.assign(s.info, { pool: "150.00", units: { pool: 15000, raised: 5000, unclaimed: 15000 }, raises: [{ n: 1, username: "r", units: 5000, at: new Date().toISOString() }] });
    await s.object.loadInfo("hb1");
    const { out } = await post(s, "dig", { cardId: 1, index: 0, v: 2, k: KEY });
    assert.deepEqual([out.again, out.update.over, out.update.left, out.claimNow, out.blocked], [true, false, 5000, false, null]);
  });

  it("补漏时炸掉的：马上推给别人", async () => {
    const s = await open({ digInterval: 1 });
    await post(s, "dig", { cardId: 1, index: 0, v: 2 });
    await post(s, "dig", { cardId: 1, index: 1, v: 2 }, 10003);
    const player = stored(s);
    s.map.set("player:10001", { ...player, points: player.points + 100, activeAt: Date.now() - 20 * 60_000 });
    s.map.set("game", { ...s.map.get("game"), used: s.map.get("game").used + 100 });
    s.wake();
    const other = await join(s, { uid: 10002, seq: 2 });
    await join(s, { seq: 0 });
    s.object.pushes.flush();
    assert.equal(other.frames().flat().filter((message) => message.type === "drain").length, 1);
  });

  it("连接上说得太快：先回 429、不进牌局，一直太快就断开（1008）", async () => {
    const s = await open();
    const me = await join(s);
    for (let id = 1; id <= RATE_BURST + RATE_CUT + 1; id++) if (me.socket.open) me.socket.send(JSON.stringify({ id, do: "summary", in: {} }));
    await settle();
    const words = me.frames().filter((data) => data.re).map((data) => data.status);
    assert.ok(words.filter((status) => status === 200).length <= RATE_BURST + 1);
    assert.ok(words.filter((status) => status === 429).length >= RATE_CUT - 1);
    assert.equal(me.socket.closed, 1008);
  });

  it("again/ 是再说的那一遍：照原来的接口办", async () => {
    const s = await open();
    assert.equal((await post(s, "again/dig", { cardId: 1, index: 0, v: 2, k: KEY })).out.ok, true);
    assert.equal((await post(s, "again/nothing", {})).status, 404);
  });

  it("没有的文件：404 不留缓存；有的照旧", async () => {
    const s = await open();
    const year = "public, max-age=31536000, immutable";
    s.env.ASSETS = { fetch: async (request) => new Response(null, { status: request.url.endsWith("GONE.js") ? 404 : 200, headers: { "cache-control": year } }) };
    const gone = await s.fetch("../assets/main-GONE.js");
    assert.deepEqual([gone.status, gone.headers.get("cache-control")], [404, "no-store"]);
    assert.equal((await s.fetch("../assets/main-NEW.js")).headers.get("cache-control"), year);
  });

  it("说得太快：超出的不进牌局（429），一直太快就断开；乱说的不理", async () => {
    const pace = new Pace();
    const said = Array.from({ length: RATE_BURST + RATE_CUT + 1 }, () => pace.take(1, 1000));
    assert.equal(said.filter((word) => word === "ok").length, RATE_BURST);
    assert.equal(said.at(-1), "cut");
    assert.equal(pace.take(2, 1000), "ok");
    assert.equal(pace.take(1, 2000), "ok");
    for (const text of ["", "ping", "[]", "{}", '{"id":1,"do":"bots"}', '{"id":"1","do":"dig"}', "x".repeat(MESSAGE_MAX + 1), new ArrayBuffer(4)]) assert.equal(readAsk(text), null);
    assert.deepEqual(readAsk('{"id":1,"do":"dig","k":"短","in":[1]}'), { id: 1, k: undefined, name: "dig", body: {} });
  });
});

describe("房间睡醒：红包信息和整局（docs/PERF.md §2）", () => {
  const read = async (s, path, uid = 10001) => {
    const response = await s.fetch(`${path}${path.includes("?") ? "&" : "?"}hb=hb1`, { headers: { authorization: `Ticket ${await s.ticket(uid)}` } });
    return { status: response.status, out: await response.json() };
  };
  /** 睡着了：内存没了，存下的红包信息是 ago 毫秒以前读的。 */
  const sleep = (s, ago) => {
    if (ago !== undefined) s.map.set("info", { ...s.map.get("info"), at: Date.now() - ago });
    s.wake();
    s.count.asks = 0;
    s.count.lists.length = 0;
  };

  it("用睡前存下的，不等红包站：30 秒内的不问，再旧的后台问；超过 5 分钟的要等", async () => {
    const s = await open();
    assert.equal((await read(s, "state")).status, 200);
    assert.equal(s.count.asks, 1);
    sleep(s, 1000);
    assert.equal((await post(s, "dig", { cardId: 1, index: 0, v: 2 })).out.ok, true);
    assert.equal(s.count.asks, 0);
    sleep(s, 100_000);
    s.count.down = true;
    assert.equal((await read(s, "state")).status, 200);
    assert.equal(s.count.asks, 1);
    sleep(s, 400_000);
    s.count.down = false;
    s.info.status = "ended";
    assert.match((await post(s, "dig", { cardId: 1, index: 1, v: 2 })).out.message, /已经结束/);
  });

  it("存下的是还没开放、暂停着的：不用，问过红包站再说", async () => {
    const s = await open();
    s.info.status = "draft";
    assert.equal((await read(s, "state")).status, 409);
    s.info.status = "active";
    sleep(s, 1000);
    assert.equal((await read(s, "state")).status, 200);
    s.info.paused = true;
    sleep(s, 100_000);
    await read(s, "state");
    await settle();
    s.info.paused = false;
    sleep(s, 1000);
    assert.equal((await post(s, "dig", { cardId: 1, index: 0, v: 2 })).out.ok, true);
  });

  it("领取要新的：存下的说还在进行、其实刚结束，不签凭证；挖格子最多晚一次知道", async () => {
    const s = await open();
    await post(s, "dig", { cardId: 1, index: 0, v: 2 });
    s.map.set("player:10001", { ...stored(s), points: 500 });
    s.info.status = "ended";
    sleep(s, 40_000);
    const { out: answer } = await post(s, "claim", {});
    assert.deepEqual([answer.ok, answer.voucher, stored(s).status], [false, undefined, "playing"]);
    assert.match(answer.message, /已经结束/);
  });

  it("红包站不通、存下的超过 5 分钟：不签凭证、不让挖", async () => {
    const s = await open({ digInterval: 1 });
    await post(s, "dig", { cardId: 1, index: 0, v: 2 });
    s.map.set("player:10001", { ...stored(s), points: 500, lastDigAt: 0 });
    sleep(s, 6 * 60_000);
    s.count.down = true;
    assert.deepEqual([(await post(s, "claim", {})).status, (await post(s, "dig", { cardId: 1, index: 5, v: 2 })).status], [503, 503]);
    assert.deepEqual([stored(s).status, stored(s).digs], ["playing", 1]);
  });

  /** 能加注的局，奖池刚分完；红包站上已经有人加了 50，还没人告诉游戏站 */
  async function raisedBehind() {
    const s = await open({ digInterval: 1 });
    Object.assign(s.info, { units: { pool: 10000, raised: 0, unclaimed: 10000 }, raises: [] });
    await post(s, "dig", { cardId: 1, index: 0, v: 2 });
    await post(s, "dig", { cardId: 1, index: 1, v: 2 }, 10002);
    const slow = globalThis.fetch;
    // 红包站答得慢：答得快的话，后台那一次赶在回答前面，看不出等没等
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("/api/hongbao/")) await new Promise((resolve) => setTimeout(resolve, 50));
      return slow(url, init);
    };
    const raise = () => Object.assign(s.info, { pool: "150.00", units: { pool: 15000, raised: 5000, unclaimed: 15000 }, raises: [{ n: 1, username: "r", units: 5000, at: new Date().toISOString() }] });
    return { s, raise, done: () => { globalThis.fetch = slow; } };
  }

  it("分完了、能加注的局：房间睡醒先问红包站，不拿睡前那份说“分完了”（网页会马上替他领取）", async () => {
    const { s, raise, done } = await raisedBehind();
    try {
      s.map.set("game", { ...s.map.get("game"), used: 10000, over: true });
      sleep(s, 60_000);
      raise();
      const me = await join(s, { seq: 1 });
      await until(() => me.frames().length > 0);
      const { state } = me.frames().flat().find((message) => message.type === "state");
      assert.deepEqual([state.game.over, state.game.pool, state.blocked], [false, 15000, null]);
    } finally {
      done();
    }
  });

  it("分完了、能加注的局：房间醒着也一样", async () => {
    const { s, raise, done } = await raisedBehind();
    try {
      Object.assign(s.object.room.game, { used: 10000, over: true });
      s.object.infoKept.at -= 60_000;
      raise();
      const { out } = await read(s, "state");
      assert.deepEqual([out.game.over, out.game.pool, out.blocked], [false, 15000, null]);
    } finally {
      done();
    }
  });

  it("闹钟要新的：存下的说还在进行、其实暂停了，不炸", async () => {
    const s = await open({ creeper: 60 });
    await post(s, "dig", { cardId: 1, index: 0, v: 2 });
    s.map.set("player:10001", { ...stored(s), points: 1000, activeAt: Date.now() - 20 * 60_000 });
    s.map.set("game", { ...s.map.get("game"), used: 1000 });
    s.map.set("hold:10001", 1);
    s.map.set("hongbao", "hb1");
    s.info.paused = true;
    sleep(s, 60_000);
    await s.object.alarm();
    assert.equal(stored(s).points, 1000);
    s.info.paused = false;
    sleep(s, 60_000);
    await s.object.alarm();
    assert.ok(stored(s).points < 1000);
  });

  it("导播台要新的：局刚结束、存下的还说在进行，第一次打开就是结束后的整份", async () => {
    const s = await open();
    await post(s, "dig", { cardId: 1, index: 0, v: 2 });
    s.info.status = "ended";
    sleep(s, 60_000);
    const response = await s.fetch("replay?hb=hb1");
    assert.deepEqual([response.status, (await response.json()).over], [200, true]);
  });

  it("没有变的红包信息一分钟最多存一次，变了马上存", async () => {
    const s = await open();
    await read(s, "state");
    const first = s.map.get("info").at;
    const mine = s.object;
    await mine.loadInfo("hb1");
    assert.equal(s.map.get("info").at, first);
    s.info.pool = "120.00";
    await mine.loadInfo("hb1");
    assert.equal(s.map.get("info").info.pool, "120.00");
  });

  it("重连的人没漏：睡醒的房间不读卡；有人加注、真的漏了才读", async () => {
    const s = await open();
    await post(s, "dig", { cardId: 1, index: 0, v: 2 });
    s.object.pushes.flush();
    sleep(s, 100_000);
    const quiet = await join(s, { seq: 1 });
    assert.deepEqual(quiet.frames(), [[{ type: "ready", rpc: 1 }]]);
    assert.deepEqual(s.count.lists, []);
    sleep(s, 1000);
    const behind = await join(s, { seq: 0 });
    assert.equal(behind.frames()[0][0].type, "state");
    assert.ok(s.count.lists.includes("card:"));
    s.info.pool = "150.00";
    sleep(s, 100_000);
    await read(s, "state");
    await settle();
    assert.equal(s.object.room.game.pool, 15000);
  });

  it("整局里的格子不带什么时候挖的，推送里照旧带", async () => {
    const s = await open();
    const { update } = (await post(s, "dig", { cardId: 1, index: 0, v: 2 })).out;
    const { out } = await read(s, "state");
    assert.equal(typeof update.cell.at, "number");
    assert.equal(out.game.cards[0].cells[0].kind, update.cell.kind);
    assert.equal("at" in out.game.cards[0].cells[0], false);
    assert.equal(typeof out.game.feed[0].at, "number");
  });
});
