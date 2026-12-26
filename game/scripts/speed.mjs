// 看匿名的速度统计（docs/PERF.md §8）：最近几天，按网页的版本、触屏还是鼠标，打开多久、挖一下多久。
//   CLOUDFLARE_API_TOKEN=…（要 Account Analytics Read） node game/scripts/speed.mjs [天数] [--staging]
// 没给令牌就用 wrangler 登录着的那个。只读。
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const game = fileURLToPath(new URL("..", import.meta.url));
const days = Math.min(90, Math.max(1, Number(process.argv.slice(2).find((word) => /^\d+$/.test(word)) ?? 7)));
const dataset = process.argv.includes("--staging") ? "kddb_speed_staging" : "kddb_speed";
const account = readFileSync(`${game}/wrangler.jsonc`, "utf8").match(/"account_id": "(\w+)"/)?.[1];
const token = process.env.CLOUDFLARE_API_TOKEN ?? execFileSync("npx", ["wrangler", "auth", "token"], { cwd: game, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n").at(-1);

async function ask(sql) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: sql });
  const text = await response.text();
  if (!response.ok) throw new Error(`${response.status} ${text.slice(0, 300)}`);
  return JSON.parse(text).data;
}
const from = `FROM ${dataset} WHERE timestamp > NOW() - INTERVAL '${days}' DAY`;
/** 一份里挖了几下 */
const DIGS = "toUInt32(double1 * _sample_interval)";
const mid = (value, weight = "_sample_interval", share = 0.5) => `round(quantileExactWeighted(${share})(${value}, ${weight}))`;

console.log(`最近 ${days} 天（${dataset}），毫秒；“打开”减掉了等红包站认人的时间；waited 是那段超过 2 秒，多半在等他点“允许”，这时后面的东西已经趁空下好了，会显得快`);
console.table(await ask(`SELECT blob2 AS version, blob3 AS pointer, blob4 AS cache, if(double2 < 2000, 'no', 'yes') AS waited, SUM(_sample_interval) AS times,
  ${mid("double1 - double2")} AS open_mid, ${mid("double1 - double2", "_sample_interval", 0.9)} AS open_p90
  ${from} AND blob1 = 'open' GROUP BY version, pointer, cache, waited ORDER BY times DESC LIMIT 40`));
// 网页发来的一份里已经是中位数和第九成，这里再按挖了几下加权取中间的那一份、最慢一成里最快的那一份
console.log("挖：answer / click 是中间那一份的中位数；slow_tenth 是最慢一成的份里的中位数；own_p90 是中间那一份自己的第九成");
console.table(await ask(`SELECT blob2 AS version, blob3 AS pointer, SUM(double1 * _sample_interval) AS digs,
  ${mid("double2", DIGS)} AS answer, ${mid("double2", DIGS, 0.9)} AS slow_tenth, ${mid("double3", DIGS)} AS own_p90,
  ${mid("double4", `toUInt32(if(double4 > 0, double1 * _sample_interval, 0.0))`)} AS click,
  SUM(double5 * _sample_interval) AS over_http, SUM(double6 * _sample_interval) AS retried, SUM(double7 * _sample_interval) AS dropped
  ${from} AND blob1 = 'dig' GROUP BY version, pointer ORDER BY digs DESC LIMIT 40`));
