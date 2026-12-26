// 矿洞夺宝的游戏站（docs/V3_MAP.md §7）：hbweb-kddb.lafi.sh。
// 根路径照旧是 v2 的网页（开着的红包还在用），v3 的网页在 /v3/，接口在 /v3/api/，
// 和网页同源。每个红包一个 Durable Object（按红包编号起名，放亚太）；指针、谁在看、表情另开一个
// （PresenceObject，docs/V3_ITEMS.md §20），挖格子的房间不受影响。
//
// 环境变量：HB_ORIGIN（红包站，本地是开发包模拟器 http://127.0.0.1:8730）、
// PAGE_ORIGIN（这个网页的来源，令牌的 aud）、JUDGE_ID、MIN_JUDGE_VERSION（只认 v3
// 起的判定器版本）、CLAIM_KID。Secrets：CLAIM_KEY（签凭证的私钥 JWK）、TICKET_KEY（票据和
// nonce 的 HMAC 密钥），BOT_KEY（只在 Stage：压测机器人的钥匙，见 bots.mjs）。
// SPEED（可以没有）：匿名的速度统计写进哪个 Analytics Engine 数据集（speed.mjs）。

import { DurableObject } from "cloudflare:workers";
import { signVoucher } from "../shared/voucher.mjs";
import { keyOf, Pace, readAsk } from "./act.mjs";
import { makeNonce, makeTicket, nonceValid, PAGE_NONCE, readTicket, TICKET_TTL_MS, verifyIdentity } from "./auth.mjs";
import { pageFrom, withPageNonce } from "./page.mjs";
import { BOT_BASE, BOT_DIGS_MAX, botKeyValid } from "./bots.mjs";
import { PresenceRoom, SWEEP_QUIET_MS } from "./presence.mjs";
import { LivePushes } from "./push.mjs";
import { REPLAY_FORMAT } from "./replay.mjs";
import { MineRoom, RoomError } from "./room.mjs";
import { inScope, outOfScope } from "./scope.mjs";
import { keepSpeed } from "./speed.mjs";

/**
 * @typedef {{
 *   HB_ORIGIN: string, PAGE_ORIGIN: string, JUDGE_ID: string, MIN_JUDGE_VERSION: string,
 *   CLAIM_KID: string, CLAIM_KEY: string, TICKET_KEY: string, LOCAL_SEED?: string, BOT_KEY?: string, MERCHANT_TRIAL?: string,
 *   SPEED?: AnalyticsEngineDataset,
 *   MINE: DurableObjectNamespace<MineObject>, PRESENCE: DurableObjectNamespace<PresenceObject>, ASSETS: Fetcher,
 * }} Env
 */

const HONGBAO_ID = /^[A-Za-z0-9_-]{1,64}$/;
const INFO_TTL_MS = 30_000;
/** 过了 30 秒、还不到 5 分钟的红包信息：先用着，后台去读新的（挖的人不等红包站） */
const INFO_STALE_MS = 5 * 60_000;
/** 红包信息没变时隔多久存一次；太长的不存 */
const INFO_SAVE_MS = 60_000;
const INFO_SAVE_MAX = 60_000;
/** 网页说有人加注了（POST /raised）：马上重新读红包信息，但离上一次读至少隔这么久，再多的人来说也是这样。 */
const NUDGE_GAP_MS = 2000;
/** rpc 的网页刚连上就说的一声（greet） */
const HI = JSON.stringify({ type: "hi", rpc: 1 });

/** 结束后的导播台整份在边缘缓存多久（秒）；它不会再变，缓存过期只是再问一次房间 */
const REPLAY_CACHE_S = 3600;

const json = (/** @type {unknown} */ body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

/**
 * 线上网页和接口同源，用不上跨域。本地联调时网页从开发包的模拟器
 * （http://localhost:8731）发出，接口在 wrangler dev 上：只对 PAGE_ORIGIN 放开。
 * @param {Request} request @param {Env} env @param {Response} response
 */
function withCors(request, env, response) {
  const origin = request.headers.get("Origin");
  if (!origin || origin !== env.PAGE_ORIGIN || origin === new URL(request.url).origin) return response;
  const out = new Response(response.body, response);
  out.headers.set("Access-Control-Allow-Origin", origin);
  out.headers.set("Vary", "Origin");
  return out;
}

/**
 * 没有的文件：404 不留缓存。Cloudflare 按路径加 _headers，不看有没有这个文件：发版那几秒网页是新的、脚本还没到，
 * 404 会带着一年的缓存留在他的浏览器里，重开也没用。有的文件平台直接回，不经过这里。
 * @param {Response} response
 */
function unkept(response) {
  if (response.status < 400) return response;
  const out = new Response(response.body, response);
  out.headers.set("cache-control", "no-store");
  return out;
}

export default {
  /** @param {Request} request @param {Env} env @param {ExecutionContext} [ctx] */
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/v3") return Response.redirect(`${url.origin}/v3/${url.search}`, 301);
    if (url.pathname === "/v3/")
      return withPageNonce(await pageFrom(await env.ASSETS.fetch(request), env.HB_ORIGIN), () => makeNonce(env.TICKET_KEY, PAGE_NONCE, Date.now()));
    if (!url.pathname.startsWith("/v3/api/")) return unkept(await env.ASSETS.fetch(request));
    if (request.method === "OPTIONS")
      return withCors(request, env, new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Methods": "GET, POST",
          "Access-Control-Allow-Headers": "Authorization, Content-Type",
          "Access-Control-Max-Age": "600",
        },
      }));
    // 匿名的速度统计：不带红包编号，不进房间（docs/PERF.md §8）
    if (url.pathname === "/v3/api/speed") return keepSpeed(request, env);
    const hongbao = url.searchParams.get("hb") ?? "";
    if (!HONGBAO_ID.test(hongbao)) return withCors(request, env, json({ message: "没有红包编号" }, 400));
    // 两条实时连接：票据先在这里验，验不过的不进房间（Cloudflare 的建议，省一次房间请求）
    if (url.pathname === "/v3/api/live" || url.pathname === "/v3/api/presence") {
      const who = await socketWho(request, url, env, hongbao);
      if (!who) return withCors(request, env, json({ message: "票据过期了" }, 401));
      if (request.headers.get("Upgrade") !== "websocket") return withCors(request, env, json({ message: "要用 WebSocket" }, 426));
      if (url.pathname === "/v3/api/presence") {
        const room = env.PRESENCE.get(env.PRESENCE.idFromName(hongbao), { locationHint: "apac" });
        // 只带验过的这几样进去：网页自己带的头一概不转
        return room.fetch(new Request(url, { headers: { Upgrade: "websocket", "X-Uid": String(who.uid), "X-Name": encodeURIComponent(who.name) } }));
      }
    }
    // nonce 只要密钥就签得出来，用没用过由房间在 hello 时记：不进房间（省一次房间请求，乱填的编号也不会建出房间）
    if (url.pathname === "/v3/api/nonce" && request.method === "GET")
      return withCors(request, env, json({ nonce: await makeNonce(env.TICKET_KEY, hongbao, Date.now()) }));
    const stub = env.MINE.get(env.MINE.idFromName(hongbao), { locationHint: "apac" });
    // 导播台：不带票据来要的、已经结束的局，边缘缓存里有就不进房间（大家同时打开一个链接时）
    const shared = url.pathname === "/v3/api/replay" && request.method === "GET" && !request.headers.has("Authorization") && typeof caches !== "undefined";
    if (shared) {
      // 键里带整份的格式：格式变了（多了火把这些）不用以前缓存的
      const key = new Request(`${url.origin}/v3/api/replay?hb=${hongbao}&c=${REPLAY_FORMAT}`);
      const hit = await caches.default.match(key);
      if (hit) return withCors(request, env, hit);
      const response = await stub.fetch(request);
      if (response.ok && response.headers.get("x-replay-ended") === "1") ctx?.waitUntil(caches.default.put(key, response.clone()));
      return withCors(request, env, response);
    }
    const response = await stub.fetch(request);
    return response.status === 101 ? response : withCors(request, env, response);
  },
};

/**
 * 实时连接是谁：票据里的人。Stage 上压测的机器人（带 BOT_KEY，只连 presence）是“机器人 N”。
 * @param {Request} request @param {URL} url @param {Env} env @param {string} hongbao
 * @returns {Promise<{ uid: number, name: string }|null>}
 */
async function socketWho(request, url, env, hongbao) {
  if (url.pathname === "/v3/api/presence" && botKeyValid(request.headers.get("X-Bot-Key"), env.BOT_KEY)) {
    const n = Math.floor(Number(url.searchParams.get("bot")));
    return Number.isSafeInteger(n) && n >= 0 && n < 100_000 ? { uid: BOT_BASE + n, name: `机器人 ${n}` } : null;
  }
  return readTicket(env.TICKET_KEY, url.searchParams.get("ticket") ?? "", hongbao, Date.now());
}

export class MineObject extends DurableObject {
  /** @type {{ info: import("./room.mjs").Info, at: number }|null} */
  infoKept = null;
  /** @type {Promise<import("./room.mjs").Info>|null} 正在读的红包信息（同时来的请求共用这一次） */
  infoLoading = null;
  /** 推给开着的网页的，攒 100 毫秒发一次 */
  pushes = new LivePushes((out) => this.sendLive(out));

  /** @param {DurableObjectState} ctx @param {Env} env */
  constructor(ctx, env) {
    super(ctx, env);
    /** @type {Env} */
    this.env = env;
    // 闲着就被中间的代理掐断的连接才发心跳（api.ts），平台自动回，不叫醒房间
    ctx.setWebSocketAutoResponse?.(new WebSocketRequestResponsePair("ping", "pong"));
    this.room = new MineRoom(/** @type {import("./room.mjs").Storage} */ (/** @type {unknown} */ (ctx.storage)), {
      // LOCAL_SEED 只在本地联调里有（wrangler.jsonc 的 env.local），线上每局随机
      seed: () => env.LOCAL_SEED || [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
      // MERCHANT_TRIAL 只在 Stage 有：新开的局流浪商人和打火石出得很多，一个人试也看得到（docs/V3_ITEMS.md §28）
      trial: Boolean(env.MERCHANT_TRIAL),
      sign: async (fields) => signVoucher({ ...fields, kid: env.CLAIM_KID }, JSON.parse(env.CLAIM_KEY)),
      // 不领的人的闹钟（docs/V3_ITEMS.md §9）：每个红包一个
      alarm: { get: () => ctx.storage.getAlarm(), set: (at) => ctx.storage.setAlarm(at) },
    });
  }

  /** 这个对象是哪个红包的（闹钟醒来时要读红包信息）：第一次知道时存下。 */
  hongbaoKept = "";

  async keepHongbao(/** @type {string} */ hongbao) {
    if (!hongbao || this.hongbaoKept === hongbao) return;
    if ((await this.ctx.storage.get("hongbao")) !== hongbao) await this.ctx.storage.put("hongbao", hongbao);
    this.hongbaoKept = hongbao;
  }

  /** 闹钟：把到点的不领的人该炸的算掉，奖池变了推给大家（room.alarm 自己定下一次）。 */
  async alarm() {
    const hongbao = /** @type {string|undefined} */ (await this.ctx.storage.get("hongbao"));
    if (!hongbao) return;
    try {
      // 要新的：存下的还说在进行、其实刚暂停，就不该炸（一分钟最多一次，读不到下面会晚点再来）
      const out = await this.room.alarm(await this.info(hongbao, { fresh: true }), Date.now());
      if (out.drained.length > 0) this.pushes.push({ type: "drain", uids: out.drained, left: out.left, over: out.over });
    } catch (error) {
      // 红包站读不到：5 分钟后再来
      console.error("mine_alarm", { error: String(error) });
      await this.ctx.storage.setAlarm(Date.now() + 5 * 60_000);
    }
  }

  /** @param {Request} request */
  async fetch(request) {
    const hongbao = new URL(request.url).searchParams.get("hb") ?? "";
    const response = await this.handle(request);
    // 不领的人回来时被炸了：奖池变了，推给大家
    for (const message of this.room.takeOutbox()) this.pushes.push(message);
    if (response.status < 400 && hongbao && !this.hongbaoKept) await this.keepHongbao(hongbao).catch(() => {});
    return response;
  }

  /**
   * 红包信息：30 秒内用上次的；30 秒到 5 分钟先用上次的、后台读新的；再旧的等读完。
   * 同时要的共用一次读（以前每 30 秒那一下，正在挖的人都要等红包站、各读一遍）。
   * fresh（领取、闹钟、导播台）：过了 30 秒就等新的，刚结束、刚暂停的不会照旧签凭证。能加注的局奖池分完了
   * 也等新的：可能刚有人加注，照旧说“分完了”，网页会马上替他领取，他就不能再挖了。
   */
  async info(/** @type {string} */ hongbao, { fresh = false } = {}) {
    await (this.infoWaking ??= this.wakeInfo());
    const kept = this.infoKept;
    const age = kept ? Date.now() - kept.at : Infinity;
    if (kept && age < INFO_TTL_MS) return kept.info;
    const loading = (this.infoLoading ??= this.loadInfo(hongbao).finally(() => {
      this.infoLoading = null;
    }));
    const reopens = this.room.game?.over && Array.isArray(kept?.info.raises);
    if (kept && age < INFO_STALE_MS && !fresh && !reopens) {
      this.ctx.waitUntil(loading.catch(() => {}));
      return kept.info;
    }
    return loading;
  }

  /** @type {Promise<void>|null} */
  infoWaking = null;

  /**
   * 房间刚醒：先用睡前存下的红包信息（照样按上面的 30 秒、5 分钟算），不用每次醒来都等红包站。只用进行中的：
   * 还没开放、暂停着的可能刚变，要问过红包站才算；超过 5 分钟的、能加注又分完了的也是（docs/PERF.md §2）。
   */
  async wakeInfo() {
    const saved = /** @type {{ info: import("./room.mjs").Info, at: number }|undefined} */ (await this.ctx.storage.get("info"));
    this.infoSaved ??= saved ?? null;
    if (!saved || saved.info.status !== "active" || saved.info.paused || Date.now() - saved.at >= INFO_STALE_MS) return;
    if (Array.isArray(saved.info.raises) && (await this.room.glance())?.over) return;
    this.infoKept ??= saved;
  }

  /** @type {{ info: import("./room.mjs").Info, at: number }|null} 上次存下的 */
  infoSaved = null;

  /** 存一份给下次醒来用：变了马上存，没变的隔一分钟存一次。 */
  async saveInfo(/** @type {{ info: import("./room.mjs").Info, at: number }} */ kept) {
    const last = this.infoSaved;
    const text = JSON.stringify(kept.info);
    if ((last && kept.at - last.at < INFO_SAVE_MS && JSON.stringify(last.info) === text) || text.length > INFO_SAVE_MAX) return;
    this.infoSaved = kept;
    await this.ctx.storage.put("info", kept);
  }

  /** @type {Promise<void>|null} 网页说有人加注了，正等着重新读的那一次（同时来说的共用） */
  nudging = null;

  /**
   * 网页看到红包的奖池变大了，来说一声（docs/V3_ITEMS.md §30）：不信它说的数，只是提早重新读一次红包信息。
   * 刚读过的等够间隔再读，免得读到的正是加注以前的那一份。
   */
  nudge(/** @type {string} */ hongbao) {
    this.nudging ??= (async () => {
      const wait = NUDGE_GAP_MS - (Date.now() - (this.infoKept?.at ?? 0));
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      await (this.infoLoading ??= this.loadInfo(hongbao).finally(() => {
        this.infoLoading = null;
      }));
    })().finally(() => {
      this.nudging = null;
    });
    return this.nudging;
  }

  /** 读一次红包信息，有人加注就加进这一局的奖池；读不到用上次的；从没读到过就请他稍后再试。 */
  async loadInfo(/** @type {string} */ hongbao) {
    const now = Date.now();
    try {
      const response = await fetch(`${this.env.HB_ORIGIN}/api/hongbao/${encodeURIComponent(hongbao)}`);
      if (response.ok) {
        const info = /** @type {import("./room.mjs").Info} */ (await response.json());
        this.infoKept = { info, at: now };
        await this.saveInfo(this.infoKept).catch(() => {});
        await this.room.raised(info, now);
        for (const message of this.room.takeOutbox()) this.pushes.push(message);
        return info;
      }
      if (response.status === 404 && !this.infoKept) throw new RoomError(404, "没有这个红包");
    } catch (error) {
      if (error instanceof RoomError) throw error;
    }
    if (this.infoKept) return this.infoKept.info;
    throw new RoomError(503, "红包站暂时读不到，稍后再试");
  }

  /** 票据里的人；没有或过期就是 null。 */
  async ticketOf(/** @type {string|null} */ text, /** @type {string} */ hongbao) {
    if (!text) return null;
    return readTicket(this.env.TICKET_KEY, text.replace(/^Ticket /, ""), hongbao, Date.now());
  }

  /** @param {Request} request */
  async handle(request) {
    const url = new URL(request.url);
    const hongbao = url.searchParams.get("hb") ?? "";
    // again/：网页没等到回答又说的一遍，照原来的接口办。以前的游戏站没有这个地址，回 404：它不认钥匙，道具会再用一次
    const path = url.pathname.slice("/v3/api/".length).replace(/^again\//, "");
    const route = `${request.method} /${path}`;
    try {
      if (route === "GET /nonce")
        return json({ nonce: await makeNonce(this.env.TICKET_KEY, hongbao, Date.now()) });

      if (route === "POST /hello") {
        const token = request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "";
        const now = Date.now();
        // 房间多半刚被这一下叫醒：红包信息和红包站的公钥一起读，不一个等一个
        const reading = this.info(hongbao);
        reading.catch(() => {});
        const identity = await verifyIdentity(token, {
          site: this.env.HB_ORIGIN,
          page: this.env.PAGE_ORIGIN,
          judgeId: this.env.JUDGE_ID,
          minJudgeVersion: Number(this.env.MIN_JUDGE_VERSION),
          hongbao,
          now,
        });
        if (!identity) return json({ message: "认不出你，请重新打开矿洞夺宝" }, 401);
        // 两种 nonce：GET /nonce 要的（写着红包），网页里带来的（PAGE_NONCE，发网页时还不知道是哪个红包）。
        // 令牌里本来就写着红包，每个红包各记用过的，所以网页带来的也只能在一个红包里换一次票据
        const known = identity.nonce && ((await nonceValid(this.env.TICKET_KEY, hongbao, identity.nonce, now)) || (await nonceValid(this.env.TICKET_KEY, PAGE_NONCE, identity.nonce, now)));
        if (!identity.nonce || !known || !(await this.room.takeNonce(identity.nonce, now)))
          return json({ message: "这次认人过期了，请重新打开矿洞夺宝" }, 401);
        const uid = Number(identity.sub);
        const name = identity.username;
        const info = await reading;
        // 不在领取范围的人不给票据：挖到的分领不了，还占奖池（网页也会先看 hb.me() 拦下）
        if (!inScope(info.scope, { username: identity.username, level: identity.level }))
          return json({ message: outOfScope(/** @type {import("./scope.mjs").Scope} */ (info.scope)), out: true }, 403);
        const ticket = await makeTicket(this.env.TICKET_KEY, { uid, name, hongbao, exp: now + TICKET_TTL_MS });
        // keyed：办事带钥匙的话只办一次，网页没等到回答可以放心再说一遍（docs/PERF.md §2）
        return json({ ticket, uid, keyed: true, ...(await this.room.state(info, uid, name, now)) });
      }

      if (route === "GET /live") {
        const who = await this.ticketOf(url.searchParams.get("ticket"), hongbao);
        if (!who) return json({ message: "票据过期了" }, 401);
        if (request.headers.get("Upgrade") !== "websocket") return json({ message: "要用 WebSocket" }, 426);
        const pair = new WebSocketPair();
        // v=2 的网页收第 2 版推送（只有变了的那一格），别的照旧收整张卡
        this.ctx.acceptWebSocket(pair[1], url.searchParams.get("v") === "2" ? [String(who.uid), "v2"] : [String(who.uid)]);
        // rpc=1 的网页在这条连接上办事：是谁、票据到什么时候跟着连接存（房间睡醒还在）；先接上再补漏的，不会漏
        if (url.searchParams.get("rpc") === "1") {
          pair[1].serializeAttachment({ uid: who.uid, name: who.name, exp: who.exp, hb: hongbao });
          this.ctx.waitUntil(this.greet(pair[1], hongbao, who, url.searchParams.get("seq")));
        }
        return new Response(null, { status: 101, webSocket: pair[0] });
      }

      // Stage 压测：机器人挖 count 格（只有设了 BOT_KEY 的环境有）
      if (route === "POST /bots") {
        if (!botKeyValid(request.headers.get("X-Bot-Key"), this.env.BOT_KEY)) return json({ message: "没有这个接口" }, 404);
        const body = /** @type {{ count?: unknown }} */ (await request.json().catch(() => ({})));
        const count = Math.min(BOT_DIGS_MAX, Math.max(1, Math.floor(Number(body.count)) || 1));
        const { pushes, ...out } = await this.room.botDigs(await this.info(hongbao), count, Date.now());
        for (const [broadcast, cell] of pushes) this.pushes.push(broadcast, cell);
        return json(out);
      }

      // 导播台（docs/V3_ITEMS.md §26）：结束后谁都能看（外层放进边缘缓存）；进行中要游戏里交过来的票据
      if (route === "GET /replay") {
        const info = await this.info(hongbao, { fresh: true });
        const ended = await this.room.ended(info);
        // x-hb-origin：红包站在哪（导播台拼“红包页”的链接；生产、Stage 不一样）
        if (!ended && !(await this.ticketOf(request.headers.get("Authorization"), hongbao)))
          return new Response(JSON.stringify({ message: "这一局还在进行，请从游戏里打开导播台", ticket: true }), {
            status: 401,
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-hb-origin": this.env.HB_ORIGIN },
          });
        return new Response(await this.room.replay(info), {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": ended ? `public, max-age=${REPLAY_CACHE_S}` : "no-store",
            "x-hb-origin": this.env.HB_ORIGIN,
            ...(ended ? { "x-replay-ended": "1" } : {}),
          },
        });
      }

      const who = await this.ticketOf(request.headers.get("Authorization"), hongbao);
      if (!who) return json({ message: "票据过期了，请重新打开矿洞夺宝" }, 401);

      const name = path;
      if (route === "GET /state") return json(await this.room.state(await this.info(hongbao), who.uid, who.name, Date.now()));
      if (["GET /summary", "POST /raised", "POST /dig", "POST /use", "POST /creeper", "POST /claim"].includes(route)) {
        const body = /** @type {Record<string, unknown>} */ (request.method === "POST" ? await request.json().catch(() => ({})) : {});
        const { status, out } = await this.act(name, hongbao, who, body ?? {}, keyOf(body?.k));
        return json(out, status);
      }
      if (route === "GET /since") {
        const { status, out } = await this.act("since", hongbao, who, { seq: Number(url.searchParams.get("seq")) }, undefined);
        return json(out, status);
      }

      return json({ message: "没有这个接口" }, 404);
    } catch (error) {
      if (error instanceof RoomError) return json({ message: error.message }, error.status);
      console.error("mine_error", { route, error: String(error) });
      return json({ message: "游戏站出了点问题，稍后再试" }, 500);
    }
  }

  /**
   * 替这个人办一件事：HTTP 接口和实时连接上说的都走这里，回答一样。出错由外面接（answerOf）。
   * @param {string} name @param {string} hongbao @param {{ uid: number, name: string }} who
   * @param {Record<string, unknown>} body @param {string|undefined} k
   * @returns {Promise<{ status: number, out: unknown }>}
   */
  async act(name, hongbao, who, body, k) {
    const ok = (/** @type {unknown} */ out) => ({ status: 200, out });
    const wrong = (/** @type {string} */ message) => ({ status: 400, out: { message } });
    // 网页看到有人加注了（docs/V3_ITEMS.md §30）：重新读一次红包信息，回现在的奖池
    if (name === "raised") {
      await this.nudge(hongbao);
      // 是谁加的在推送里：先发出去，别让这个回答抢在前面
      this.pushes.flush();
      return ok(this.room.poolNow(await this.room.gameFor(await this.info(hongbao))));
    }
    const info = await this.info(hongbao, { fresh: name === "claim" });
    if (name === "summary") return ok(await this.room.summary(info, who.uid, who.name));
    // 漏了几条推送：按序号补（内存里没有了就给整局）
    if (name === "since") {
      const seq = Number(body.seq);
      if (!Number.isSafeInteger(seq) || seq < 0) return wrong("序号不对");
      return ok(await this.room.since(info, who.uid, who.name, seq, Date.now()));
    }
    if (name === "dig") {
      const cardId = Number(body.cardId);
      const index = Number(body.index);
      if (!Number.isSafeInteger(cardId) || !Number.isSafeInteger(index)) return wrong("格子不对");
      const { answer, broadcast, cell } = await this.room.dig(info, who.uid, who.name, { cardId, index }, Date.now(), { compact: body.v === 2, k });
      if (broadcast) this.pushes.push(broadcast, cell);
      return ok(answer);
    }
    // 用道具（新局的道具栏，docs/V3_ITEMS.md §4）：{ item, cardId?, index?, choice? }。附魔镐挖开的
    // 格子、火把和宝库改了的卡推给大家，别的只改自己的
    if (name === "use") {
      const number = (/** @type {unknown} */ value) => (value == null ? undefined : Number(value));
      const cardId = number(body.cardId);
      const index = number(body.index);
      if (typeof body.item !== "string" || [cardId, index].some((value) => value !== undefined && !Number.isSafeInteger(value))
        || (body.choice != null && typeof body.choice !== "string"))
        return wrong("道具或格子不对");
      const { answer, pushes } = await this.room.use(info, who.uid, who.name, {
        item: body.item, cardId, index, ...(typeof body.choice === "string" ? { choice: body.choice } : {}),
      }, Date.now(), { k });
      for (const [v1, v2] of pushes) this.pushes.push(v1, v2);
      return ok(answer);
    }
    // 苦力怕：网页倒数到点时发，游戏站核对时间再扣（docs/V3_ITEMS.md §3）
    if (name === "creeper") return ok(await this.room.creeper(info, who.uid, who.name, Date.now(), { k }));
    if (name === "claim") {
      const { answer, broadcast } = await this.room.claim(info, who.uid, who.name, Date.now());
      if (broadcast) this.pushes.push(broadcast);
      return ok(answer);
    }
    return { status: 404, out: { message: "没有这个接口" } };
  }

  /** 每人在连接上说得多快 */
  pace = new Pace();

  /**
   * 刚连上的 rpc 网页：把它手上的序号以后漏的推送发给它，再说可以在连接上办事了。补不了（红包站读不到）
   * 也说，behind 让网页自己再来问一次。先说一声 hi：漏的多、网又慢时要下好几秒，网页知道在发，不会自己再要一份。
   */
  async greet(/** @type {WebSocket} */ socket, /** @type {string} */ hongbao, /** @type {{ uid: number, name: string }} */ who, /** @type {string|null} */ seq) {
    try {
      socket.send(HI);
    } catch {
      return;
    }
    /** @type {unknown[]} */
    let missed = [];
    let behind = false;
    if (seq !== null) {
      try {
        const { status, out } = await this.act("since", hongbao, who, { seq: Number(seq) }, undefined);
        if (status !== 200) behind = true;
        else if ("state" in /** @type {object} */ (out)) missed = [{ type: "state", .../** @type {object} */ (out) }];
        else missed = /** @type {{ messages: unknown[] }} */ (out).messages;
      } catch {
        behind = true;
      }
    }
    try {
      socket.send(JSON.stringify([...missed, { type: "ready", rpc: 1, ...(behind ? { behind: true } : {}) }]));
    } catch {
      // 已经断了
    }
    // 补漏时炸掉的：fetch 早就发完了，这里要自己推给大家
    for (const out of this.room.takeOutbox()) this.pushes.push(out);
  }

  /**
   * 攒下的推送发给所有开着的网页：带 v2 标记的收一个数组（一次 send），别的一条一条收第 1 版。
   * @param {{ v1: Record<string, unknown>[], v2: Record<string, unknown>[] }} out
   */
  sendLive(out) {
    /** @type {string|undefined} */
    let batch;
    /** @type {string[]|undefined} */
    let singles;
    for (const socket of this.ctx.getWebSockets()) {
      try {
        if (this.ctx.getTags(socket).includes("v2")) socket.send((batch ??= JSON.stringify(out.v2)));
        else for (const text of (singles ??= out.v1.map((message) => JSON.stringify(message)))) socket.send(text);
      } catch {
        // 已经断了，网页会重连、补上漏的
      }
    }
  }

  /**
   * rpc 的网页在连接上办事（act.mjs）：是谁看连接上存的，票据到期了一律 401（网页换一张，说一声 auth 接着用）。
   * 以前的网页只听不说；没带 rpc 连的说什么都不理。
   */
  async webSocketMessage(/** @type {WebSocket} */ socket, /** @type {string|ArrayBuffer} */ message) {
    const who = /** @type {{ uid: number, name: string, exp: number, hb: string }|null} */ (socket.deserializeAttachment());
    if (!who) return;
    const now = Date.now();
    const pace = this.pace.take(who.uid, now);
    if (pace === "cut") return socket.close(1008, "too fast");
    const ask = readAsk(message);
    if (!ask) return;
    const answer = (/** @type {number} */ status, /** @type {unknown} */ out) => {
      try {
        socket.send(JSON.stringify({ re: ask.id, status, out }));
      } catch {
        // 办完时已经断了：网页拿同一把钥匙走 HTTP 再问
      }
    };
    if (pace === "slow") return answer(429, { message: "点得太快了，稍等一下" });
    if (ask.name === "auth") {
      const next = await readTicket(this.env.TICKET_KEY, String(ask.body.ticket ?? ""), who.hb, now);
      if (!next || next.uid !== who.uid) return answer(401, { message: "票据过期了" });
      socket.serializeAttachment({ ...who, name: next.name, exp: next.exp });
      return answer(200, { ok: true });
    }
    if (who.exp <= now) return answer(401, { message: "票据过期了，请重新打开矿洞夺宝" });
    try {
      const { status, out } = await this.act(ask.name, who.hb, who, ask.name === "dig" ? { ...ask.body, v: 2 } : ask.body, ask.k);
      answer(status, out);
    } catch (error) {
      if (!(error instanceof RoomError)) console.error("mine_error", { route: `ws ${ask.name}`, error: String(error) });
      if (error instanceof RoomError) answer(error.status, { message: error.message });
      else answer(500, { message: "游戏站出了点问题，稍后再试" });
    }
    for (const out of this.room.takeOutbox()) this.pushes.push(out);
  }

  async webSocketClose(/** @type {WebSocket} */ socket, /** @type {number} */ code) {
    try {
      socket.close(code, "bye");
    } catch {
      // 已经关了
    }
  }
}

/**
 * 在场的房间（docs/V3_ITEMS.md §20）：别人的指针、谁在看哪张卡、表情。逻辑在 presence.mjs；这里收发、
 * 睡醒时把连接上存的座位找回来、查心跳没了的人（有人说话时顺手查，最多一分钟一次；没人说话时闹钟十分钟一次）。
 * 网页的心跳 "ping" 由平台自动回 "pong"，不叫醒房间；没人说话时房间睡着，不收时长费。
 */
export class PresenceObject extends DurableObject {
  /** @param {DurableObjectState} ctx @param {Env} env */
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.room = new PresenceRoom({ save: (conn, seat) => /** @type {WebSocket} */ (/** @type {unknown} */ (conn)).serializeAttachment(seat) });
    for (const socket of ctx.getWebSockets()) {
      const seat = socket.deserializeAttachment();
      if (seat) this.room.restore(socket, seat);
    }
  }

  /** 只从上面的 Worker 进来（验过票据，带着 X-Uid、X-Name）。 */
  async fetch(/** @type {Request} */ request) {
    if (request.headers.get("Upgrade") !== "websocket") return json({ message: "要用 WebSocket" }, 426);
    const uid = Number(request.headers.get("X-Uid"));
    const name = decodeURIComponent(request.headers.get("X-Name") ?? "");
    if (!Number.isSafeInteger(uid) || !name) return json({ message: "不认识你" }, 400);
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    this.room.join(pair[1], { uid, name }, Date.now());
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + SWEEP_QUIET_MS);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(/** @type {WebSocket} */ socket, /** @type {string|ArrayBuffer} */ message) {
    const now = Date.now();
    this.room.message(socket, typeof message === "string" ? message : "", now);
    this.room.sweepSometimes(now, this.lastAlive);
  }

  /** 平台最后一次替这条连接自动回心跳的时刻（没有是 0）。 */
  lastAlive = (/** @type {import("./presence.mjs").Conn} */ conn) =>
    this.ctx.getWebSocketAutoResponseTimestamp(/** @type {WebSocket} */ (/** @type {unknown} */ (conn)))?.getTime() ?? 0;

  async webSocketClose(/** @type {WebSocket} */ socket, /** @type {number} */ code) {
    this.room.leave(socket);
    try {
      socket.close(code, "bye");
    } catch {
      // 已经关了
    }
  }

  async webSocketError(/** @type {WebSocket} */ socket) {
    this.room.leave(socket);
  }

  /** 没人说话时的兜底（十分钟一次）：心跳没了的人当作走了；还有人就再定一次。 */
  async alarm() {
    const now = Date.now();
    this.room.sweep(now, this.lastAlive);
    if (this.room.seats.size > 0) await this.ctx.storage.setAlarm(now + SWEEP_QUIET_MS);
  }
}
