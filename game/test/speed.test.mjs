import assert from "node:assert/strict";
import { test } from "node:test";
import { PAGE } from "./fake-cf.mjs";
import { speedPoints } from "../worker/speed.mjs";

const { default: site } = await import("../worker/index.mjs");

const OPEN = { v: "BZpyOHRz", touch: true, again: false, open: { all: 2360.4, ask: 410 } };
const DIG = { v: "BZpyOHRz", touch: false, again: true, dig: { n: 12, mid: 325, slow: 366, click: 980, http: 1, again: 0, lost: 0 } };

/** 只有统计那几样的环境：碰了房间就报错 */
const env = (kept) => ({
  PAGE_ORIGIN: PAGE, HB_ORIGIN: "https://hb.test",
  SPEED: { writeDataPoint: (point) => kept.push(point) },
  get MINE() { throw new Error("进了房间"); },
  get PRESENCE() { throw new Error("进了房间"); },
});
const send = (body, kept, init = {}, bindings = env(kept)) =>
  site.fetch(new Request(`${PAGE}/v3/api/speed`, { method: "POST", headers: { Origin: PAGE, ...init.headers }, body: typeof body === "string" ? body : JSON.stringify(body), ...(init.method ? { method: init.method, body: undefined } : {}) }), bindings);

test("一份统计变成几条：打开一条，挖一条，只有版本、宽窄、是不是缓存里的和几个数", () => {
  assert.deepEqual(speedPoints(JSON.stringify({ ...DIG, open: OPEN.open })), [
    { indexes: ["BZpyOHRz"], blobs: ["open", "BZpyOHRz", "mouse", "again"], doubles: [2360, 410] },
    { indexes: ["BZpyOHRz"], blobs: ["dig", "BZpyOHRz", "mouse", "again"], doubles: [12, 325, 366, 980, 1, 0, 0] },
  ]);
});

test("多塞的（名字、红包编号、票据）一样都不留", () => {
  const [point] = speedPoints(JSON.stringify({ ...OPEN, uid: 10001, name: "某某", hb: "abc", ticket: "t.t", open: { ...OPEN.open, hb: "abc" } }));
  assert.deepEqual(point, { indexes: ["BZpyOHRz"], blobs: ["open", "BZpyOHRz", "touch", "first"], doubles: [2360, 410] });
});

test("看不懂的、乱填的不记；太大的数当 10 分钟", () => {
  for (const bad of ["", "{", "null", "[]", "1", JSON.stringify({ ...OPEN, v: "../x y" }), JSON.stringify({ ...OPEN, v: 1 }), JSON.stringify({ ...OPEN, open: { all: "1", ask: 0 } }),
    JSON.stringify({ ...OPEN, open: { all: -1, ask: 0 } }), JSON.stringify({ ...DIG, dig: { n: 3 } })])
    assert.deepEqual(speedPoints(bad), [], bad.slice(0, 60));
  assert.deepEqual(speedPoints(JSON.stringify({ ...OPEN, open: { all: 9e9, ask: 0 } }))[0].doubles, [600_000, 0]);
});

test("一下都没挖成、只有重说和断线的也记", () => {
  const [point] = speedPoints(JSON.stringify({ ...DIG, dig: { n: 0, mid: 0, slow: 0, click: 0, http: 0, again: 3, lost: 1 } }));
  assert.deepEqual(point.doubles, [0, 0, 0, 0, 0, 3, 1]);
});

test("网页发来的写进数据集，不进房间，回 204、不留缓存", async () => {
  const kept = [];
  const answer = await send(OPEN, kept);
  assert.equal(answer.status, 204);
  assert.equal(answer.headers.get("cache-control"), "no-store");
  assert.deepEqual(kept, [{ indexes: ["BZpyOHRz"], blobs: ["open", "BZpyOHRz", "touch", "first"], doubles: [2360, 410] }]);
});

test("别的网站发的、没有来源的、GET 都不记，也不进房间", async () => {
  const kept = [];
  assert.equal((await send(OPEN, kept, { headers: { Origin: "https://else.test" } })).status, 204);
  assert.equal((await send(OPEN, kept, { method: "GET" })).status, 204);
  assert.deepEqual(kept, []);
});

test("太长的不读完，也不记", async () => {
  const kept = [];
  assert.equal((await send({ ...OPEN, more: "x".repeat(1000) }, kept)).status, 204);
  let pulled = 0;
  const endless = new ReadableStream({ pull(controller) { pulled++; controller.enqueue(new Uint8Array(400).fill(32)); } });
  const answer = await site.fetch(new Request(`${PAGE}/v3/api/speed`, { method: "POST", headers: { Origin: PAGE }, body: endless, duplex: "half" }), env(kept));
  assert.equal(answer.status, 204);
  assert.ok(pulled < 10);
  assert.deepEqual(kept, []);
});

test("没有这个数据集（自己部署的）、写的时候出错：照样回 204", async () => {
  assert.equal((await send(OPEN, [], {}, { PAGE_ORIGIN: PAGE })).status, 204);
  assert.equal((await send(OPEN, [], {}, { PAGE_ORIGIN: PAGE, SPEED: { writeDataPoint() { throw new Error("满了"); } } })).status, 204);
});
