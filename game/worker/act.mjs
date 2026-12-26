// 在实时连接（/live）上办事：挖、用道具这些，不再一次一个 HTTP 请求。进来的 WebSocket 消息按 20 条
// 算一次 Durable Object 请求。办的事和 HTTP 接口是同一段代码（index.mjs 的 act）；这里只管消息的
// 样子、说得太快的、票据到期。
//
// 网页连的时候带 rpc=1（和手上的序号 seq）。房间先把漏的推送发下来，最后一条是
//   { type: "ready", rpc: 1 }             收到它网页才在连接上办事；没收到（以前的游戏站）照旧走 HTTP
// 网页 → 房间  { id, k, do: "dig", in: { cardId, index } }   id：这条连接上的第几次；k：这件事的钥匙
// 房间 → 网页  { re: id, status, out }                        out 和 HTTP 接口的回答一模一样，没有 type，
//                                                              以前的网页看不懂就跳过
// 钥匙 k 管“只办一次”：没等到回答的，网页拿同一个 k 走 HTTP 再说一遍，办过了就给上次的回答（room.mjs once）。

/** 在连接上能办的事。票据到期前后都能说 auth：换上新的票据，不用重连。 */
export const ACTIONS = new Set(["dig", "use", "creeper", "claim", "summary", "since", "raised", "auth"]);
/** 一条消息最长多少字（最长的是换票据的那条，名字全是中文也不到 700） */
export const MESSAGE_MAX = 2000;
/** 每人一秒最多几条、最多攒几条：正常玩两次挖之间隔 1 秒以上；超出的不进牌局。 */
export const RATE_PER_S = 4;
export const RATE_BURST = 12;
/** 超出以后还接着说这么多条就断开。 */
export const RATE_CUT = 60;

const KEY = /^[A-Za-z0-9_-]{8,40}$/;
/** 这件事的钥匙；没有或样子不对就当没有（和以前的网页一样，不管重复）。 */
export const keyOf = (/** @type {unknown} */ k) => (typeof k === "string" && KEY.test(k) ? k : undefined);

/**
 * 网页说的一条；不是要办事的（以前的网页什么也不说，别的乱说的）是 null。
 * @returns {{ id: number, k: string|undefined, name: string, body: Record<string, unknown> }|null}
 */
export function readAsk(/** @type {unknown} */ text) {
  if (typeof text !== "string" || text.length > MESSAGE_MAX) return null;
  try {
    const data = JSON.parse(text);
    if (typeof data !== "object" || data === null || !Number.isSafeInteger(data.id) || !ACTIONS.has(data.do)) return null;
    const body = typeof data.in === "object" && data.in !== null && !Array.isArray(data.in) ? data.in : {};
    return { id: data.id, k: keyOf(data.k), name: data.do, body };
  } catch {
    return null;
  }
}

/** 每人说得多快（只在内存里：房间睡着就是没人说话，醒来从头算）。 */
export class Pace {
  /** @type {Map<number, { left: number, at: number, over: number }>} */
  seats = new Map();

  /** "ok"、"slow"（太快了，这条不办）、"cut"（一直太快，断开）。 */
  take(/** @type {number} */ uid, /** @type {number} */ now) {
    const seat = this.seats.get(uid) ?? { left: RATE_BURST, at: now, over: 0 };
    seat.left = Math.min(RATE_BURST, seat.left + Math.max(0, now - seat.at) / 1000 * RATE_PER_S);
    seat.at = now;
    if (this.seats.size > 2000) this.seats.clear();
    this.seats.set(uid, seat);
    if (seat.left >= 1) {
      seat.left -= 1;
      seat.over = 0;
      return "ok";
    }
    seat.over += 1;
    return seat.over > RATE_CUT ? "cut" : "slow";
  }
}
