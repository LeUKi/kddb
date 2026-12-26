// 拼游戏站的发布目录 game/dist/：v2 的网页放根上（开着的红包还在用），
// v3 的网页放 v3/ 下。先各自构建：page/frontend 的 npm run build（v2）
// 和 npm run build:v3（v3，输出 page/frontend/dist-v3/）。
import { cp, mkdir, rm, stat, writeFile } from "node:fs/promises";

const HEADERS = `/v3/assets/main-*
  Cache-Control: public, max-age=31536000, immutable
/v3/assets/thumb-*
  Cache-Control: public, max-age=31536000, immutable
/v3/assets/director-*
  Cache-Control: public, max-age=31536000, immutable
/v3/assets/minecraft/1.21.4/*
  Cache-Control: public, max-age=2592000, stale-while-revalidate=31536000
`;

const root = new URL("../", import.meta.url);
const out = new URL("game/dist/", root);
const v2 = new URL("page/frontend/dist/", root);
const v3 = new URL("page/frontend/dist-v3/", root);

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await cp(v2, out, { recursive: true });
if (await stat(v3).catch(() => null)) await cp(v3, new URL("v3/", out), { recursive: true });
else console.log("还没有 v3 的构建（page/frontend/dist-v3/），只放了 v2");
// 静态文件的缓存（Workers 静态资源认根上的 _headers）：带散列的 JS、CSS 永远不变；1.21.4 目录下的贴图、
// 音效名字里没有散列，给 30 天（换内容时要换目录名）。以前全是 max-age=0，每次打开都重新核对八十来个文件。
// 平台只看路径，没有的文件（404）也带这些头：game/worker/index.mjs 的 unkept 把 404 改成 no-store
await writeFile(new URL("_headers", out), HEADERS);
console.log("游戏站发布目录：game/dist/");
