// 匿名的速度统计（docs/PERF.md §8）：网页离开时发来几个数，写进 Cloudflare 的 Analytics Engine（不进房间，不碰存储）。
// 只记下面这几样：不记是谁、哪个红包、IP、浏览器。读的办法在 game/scripts/speed.mjs。

/** 网页发来的不过几百字节 */
const MOST_BYTES = 1000
/** 再大的数当 10 分钟（挂着的网页、乱填的） */
const MOST_MS = 600_000

const number = (/** @type {unknown} */ value, most = MOST_MS) => (typeof value === "number" && value >= 0 ? Math.min(most, Math.round(value)) : null);

/**
 * 发来的一份变成要写的几条；看不懂的一条都没有。
 * blobs：open / dig、网页是哪一版、touch / mouse、first / again（脚本是不是缓存里的）。
 * doubles：open 是 [全部, 其中等红包站认人]；dig 是 [几下, 回答的中位数, 第九成, 点下去到翻开的中位数, 走 HTTP 的几下,
 * 又说了一遍的几次, 断线几次]。单位毫秒。
 * @param {string} text
 * @returns {{ indexes: [string], blobs: string[], doubles: number[] }[]}
 */
export function speedPoints(text) {
  /** @type {any} */
  let said;
  try {
    said = JSON.parse(text);
  } catch {
    return [];
  }
  if (!said || typeof said.v !== "string" || !/^[\w-]{4,16}$/.test(said.v)) return [];
  const about = [said.v, said.touch === true ? "touch" : "mouse", said.again === true ? "again" : "first"];
  const points = [];
  const add = (/** @type {string} */ kind, /** @type {(number|null)[]} */ doubles) => {
    if (doubles.every((value) => value !== null)) points.push({ indexes: /** @type {[string]} */ ([said.v]), blobs: [kind, ...about], doubles: /** @type {number[]} */ (doubles) });
  };
  if (said.open) add("open", [number(said.open.all), number(said.open.ask)]);
  if (said.dig && said.dig.n > 0)
    add("dig", [number(said.dig.n, 10_000), number(said.dig.mid), number(said.dig.slow), number(said.dig.click), number(said.dig.http, 10_000), number(said.dig.again, 10_000), number(said.dig.lost, 10_000)]);
  return points;
}

/** 读请求的正文；超过上限就不读了，当空的。 @param {Request} request */
async function shortText(request) {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "", size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MOST_BYTES) {
      await reader.cancel();
      return "";
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * POST /v3/api/speed：只收自己网页发的；不管收没收都回 204（网页不看回答）。
 * @param {Request} request @param {{ SPEED?: { writeDataPoint: (point: object) => void }, PAGE_ORIGIN: string }} env
 */
export async function keepSpeed(request, env) {
  if (request.method === "POST" && env.SPEED && request.headers.get("Origin") === env.PAGE_ORIGIN) {
    try {
      for (const point of speedPoints(await shortText(request))) env.SPEED.writeDataPoint(point);
    } catch {
      // 统计写不进就算了，不碍玩
    }
  }
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}
