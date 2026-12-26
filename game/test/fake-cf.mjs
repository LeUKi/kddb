// 在 node 里跑真的 worker/index.mjs：把 cloudflare:workers、WebSocketPair、Durable Object 的 ctx 换成假的，
// 数清楚进房间的 HTTP 请求和 WebSocket 消息各有几次（计费按 20 条消息算 1 次）。
import { registerHooks } from "node:module";
import { makeTicket, toBase64url } from "../worker/auth.mjs";

registerHooks({
  resolve: (name, context, next) => (name === "cloudflare:workers" ? { url: "fake:cf", shortCircuit: true } : next(name, context)),
  load: (url, context, next) => (url === "fake:cf"
    ? { format: "module", shortCircuit: true, source: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }" }
    : next(url, context)),
});

const NativeResponse = globalThis.Response;
globalThis.Response = class extends NativeResponse {
  constructor(body, init = {}) {
    super(body, init.status === 101 ? { ...init, status: 200 } : init);
    if (init.status === 101) Object.defineProperties(this, { status: { value: 101 }, webSocket: { value: init.webSocket } });
  }
};

/** 一头：send 的到另一头的 heard 里；房间那头的 attachment 序列化存着，睡醒还在。 */
class End {
  heard = [];
  open = true;
  onHear = null;
  onClose = null;
  attachment = null;
  send(text) {
    if (!this.open) throw new Error("closed");
    this.peer.heard.push(text);
    this.peer.onHear?.(text);
  }
  serializeAttachment(value) { this.attachment = JSON.stringify(value); }
  deserializeAttachment() { return this.attachment === null ? null : JSON.parse(this.attachment); }
  close(code) {
    if (!this.open) return;
    this.open = this.peer.open = false;
    this.closed = this.peer.closed = code;
    this.peer.onClose?.(code);
  }
}
globalThis.WebSocketPair = class {
  constructor() {
    this[0] = new End();
    this[1] = new End();
    this[0].peer = this[1];
    this[1].peer = this[0];
  }
};
globalThis.WebSocketRequestResponsePair = class {};

export const SITE = "https://hb.test", PAGE = "https://game.test";
const encoder = new TextEncoder();
const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
/** 签领取凭证的钥匙：真的一把，签得出来（不然该拒绝没拒绝时报的是 500，看不出签了） */
const claimJwk = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "t1" };

/** 红包站签的令牌 */
export async function identityToken(nonce, sub = "10001") {
  const part = (value) => toBase64url(encoder.encode(JSON.stringify(value)));
  const text = `${part({ alg: "ES256", kid: "t1" })}.${part({ iss: SITE, aud: PAGE, sub, username: `p${sub}`, hongbao: "hb1", judge: "test", judgeVersion: 3, nonce, exp: Date.now() / 1000 + 600 })}`;
  return `${text}.${toBase64url(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, encoder.encode(text))))}`;
}

/** 一个红包的游戏站：count 是进房间的次数；wake 是房间重启（存储和连接还在，内存没了）。 */
export async function station(params = {}) {
  const { default: worker, MineObject } = await import("../worker/index.mjs");
  const info = {
    id: "hb1", status: "active", paused: false, unit: "LDC", pool: "100.00", params: { boardSpec: "5", smallReward: 10, initialChances: 30, ...params },
    openedAt: new Date(Date.now() - 3600_000).toISOString(), deadlineAt: new Date(Date.now() + 86400_000).toISOString(),
  };
  const outside = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const text = String(url);
    if (text === `${SITE}/api/hongbao/hb1`) {
      count.asks += 1;
      if (count.down) throw new TypeError("红包站不通");
      return new NativeResponse(JSON.stringify(info));
    }
    if (text === `${SITE}/api/page-identity/keys`) return new NativeResponse(JSON.stringify({ keys: [jwk] }));
    return outside(url, init);
  };
  const map = new Map();
  let alarm = null;
  const storage = {
    get: async (key) => structuredClone(map.get(key)),
    put: async (key, value) => { for (const [k, v] of typeof key === "string" ? [[key, value]] : Object.entries(key)) map.set(k, structuredClone(v)); },
    list: async ({ prefix }) => (count.lists.push(prefix), new Map([...map].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)]))),
    delete: async (keys) => [keys].flat().filter((k) => map.delete(k)).length,
    getAlarm: async () => alarm,
    setAlarm: async (at) => { alarm = at; },
  };
  const sockets = [];
  const ctx = {
    storage, waitUntil: () => {}, setWebSocketAutoResponse: () => {},
    acceptWebSocket: (socket, tags) => {
      sockets.push({ socket, tags });
      socket.onHear = (text) => {
        if (text === "ping") return void socket.send("pong");
        count.messages += 1;
        void game.object.webSocketMessage(socket, text);
      };
    },
    getWebSockets: () => sockets.filter((item) => item.socket.open).map((item) => item.socket),
    getTags: (socket) => sockets.find((item) => item.socket === socket).tags,
  };
  // asks 是问红包站的次数（down：红包站不通）；lists 是从存储成批读了哪些
  const count = { http: 0, messages: 0, paths: [], asks: 0, down: false, lists: [], get billed() { return this.http + this.messages / 20; } };
  const env = { HB_ORIGIN: SITE, PAGE_ORIGIN: PAGE, JUDGE_ID: "test", MIN_JUDGE_VERSION: "3", CLAIM_KID: "k1", CLAIM_KEY: claimJwk, TICKET_KEY: "k", LOCAL_SEED: "seed-ws" };
  const object = () => Object.assign(new MineObject(ctx, env), {});
  const game = { object: object(), map, count, sockets, info, env };
  env.MINE = { idFromName: (id) => id, get: () => ({ fetch: (request) => {
    count.http += 1;
    count.paths.push(new URL(request.url).pathname.slice(8));
    return game.object.fetch(request);
  } }) };
  return {
    ...game, get object() { return game.object; },
    wake: () => { game.object = object(); },
    fetch: (path, init = {}) => worker.fetch(new Request(new URL(path, `${PAGE}/v3/api/`), init), env),
    ticket: (uid = 10001, exp = Date.now() + 3600_000) => makeTicket("k", { uid, name: `p${uid}`, hongbao: "hb1", exp }),
    restore: () => { globalThis.fetch = outside; },
  };
}
/** 等手上的事办完：几十拍，中间排在别的加密后面（机器忙的时候加密要排队）。 */
export const settle = async (times = 30) => {
  for (let n = 0; n < times; n++) {
    if (n % 10 === 9) await crypto.subtle.digest("SHA-256", new Uint8Array(1));
    await new Promise((resolve) => setImmediate(resolve));
  }
};
/** 等到 ok() 为真（机器忙的时候加密要排队，数几拍不够）；一直不真就报错。 */
export async function until(ok, words = String(ok)) {
  const from = performance.now();
  while (!ok()) {
    if (performance.now() - from > 20_000) throw new Error(`等不到：${words}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}
