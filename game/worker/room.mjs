// 一个红包一局（docs/V3_MAP.md §7）：地图、每人的分和机会、预算、动态。
// Durable Object 里只有一份，挖和领都在这里排队，不会两个人挖到同一格。
// 存储按键分开：game（不含卡的整局）、card:<id>、player:<uid>、log:<seq>（每一挖，
// 用来重放核对；2026-12-03 起带动态里那句公开的话 text、挖完奖池还剩多少 l，导播台用）、nonce:<nonce>（用过的 nonce）。存储接口是 Durable Object 的
// storage 那几个方法，测试里用一个 Map 顶替。

import {
  addRaise, amountOf, budgetLeft, claim, createGame, creeperBlast, dig, digBlocked, drainIdle, IDLE_EVERY_MS, idleDelayOf, idleNextAt,
  newPlayer, privatePlayer, publicCard, publicGame, publicNoise, publicTorches, resumeGame, rulesOf, summaryOf, topWith, totalOf, useItem,
} from "../shared/rules.mjs";
import { BOT_BASE, BOT_COUNT, pickCell } from "./bots.mjs";
import { REPLAY_FORMAT, replayOf } from "./replay.mjs";

/**
 * @typedef {{
 *   get(key: string): Promise<unknown>,
 *   put(entries: Record<string, unknown>): Promise<void>,
 *   list(options: { prefix: string }): Promise<Map<string, unknown>>,
 *   delete(keys: string[]): Promise<number>,
 * }} Storage
 */
/**
 * 红包信息（红包站 GET /api/hongbao/:id）里用到的几项。
 * @typedef {{
 *   id: string, status: 'active'|'ended'|'draft', paused?: boolean,
 *   params?: Record<string, unknown>, unit?: string, pool?: string,
 *   step?: string, units?: { pool: number, raised?: number|null, unclaimed: number|null },
 *   raises?: { n: number, username: string, units: number|null, at: string }[]|null,
 *   openedAt?: string, deadlineAt?: string|null,
 *   scope?: import("./scope.mjs").Scope|null,
 * }} Info
 * raises（docs/V3_ITEMS.md §30）：最近几笔加注；null 是这个红包不能加注，以前的红包站没有这一项。
 */
/** @typedef {import("../shared/rules.mjs").Game} Game */
/** @typedef {import("../shared/rules.mjs").Player} Player */
/** @typedef {import("../shared/rules.mjs").Card} Card */
/** @typedef {import("../shared/rules.mjs").CellOut} CellOut */

/**
 * 推送第 2 版：只说变了的那一格（网页自己把它放到卡上、减掉剩下的数、看挖完没有），
 * 一条两百字节左右；第 1 版每条带整张卡（谁挖的名字每格一份），挖满的 7×7 卡一条一千五。
 * 新局另有（docs/V3_ITEMS.md §4）：torches（这张卡插过火把时，亮着的那些，颜色按现在算）、
 * burned（这一挖让岩浆吞掉的格子）、noise / noiseAt / closed / wokeBy（深暗之域的卡，publicNoise）、
 * vaults（试炼密室的宝库还能开几次）、wave（打火石炸开的：第几个 TNT 炸的，网页一波一波放，§28）。
 * @typedef {{
 *   type: "cell", seq: number, cardId: number, index: number,
 *   cell: { kind: string, uid: number, name: string, at: number },
 *   newCard: ReturnType<typeof publicCard>|null, text: string,
 *   left: number, over: boolean, stats: Game["stats"],
 *   torches?: ReturnType<typeof publicTorches>, burned?: CellOut["burned"],
 *   noise?: number, noiseAt?: number, closed?: boolean, wokeBy?: { uid: number, name: string, amount: number, at: number },
 *   vaults?: Record<string, number>, wave?: number,
 * }} CellMessage
 */
/** 现在的奖池（含加注来的）、还剩多少、分完没有。 @typedef {{ type: "pool", seq: number, pool: number, left: number, over: boolean }} PoolMessage */
/** 内存里留最近这么多条第 2 版推送，网页漏了几条时按序号补（GET /since），不用重读整局。 */
export const RECENT_LIMIT = 2000;
/**
 * 每人记最近几件办成的事的钥匙。网页最多要二十几秒才把同一件事说完三遍，这中间他在手机、电脑上还能挖二十几格；
 * 记少了，喝药水、买东西的那把会被挤掉，再说一遍就又办一次。
 */
export const DONE_KEEP = 32;
/** 当时的回答只在内存里留最近几件（挤掉了就只说办过了）。 */
export const ANSWERS_KEEP = 4;
/** 结束后的导播台整份比这个短才存（Durable Object 一个值最多 2 MB，留点余量）。 */
export const REPLAY_KEEP_MAX = 1_800_000;

/** 奖池现在多少个最小单位，含加注来的。 */
const poolOf = (/** @type {Info} */ info) => info.units?.pool ?? amountOf(info.pool ?? "0");
/** 还可能有人加注：红包没结束时，奖池分完了也可能接着挖（§30）。 */
const raisable = (/** @type {Info} */ info) => Array.isArray(info.raises);
/** 这一局再也不会有人挖了：红包不在进行中，或者奖池分完了、又不会有人加注。 */
const closed = (/** @type {Info} */ info, /** @type {Game} */ game) => info.status !== "active" || (game.over && !raisable(info));

export class RoomError extends Error {
  constructor(/** @type {number} */ status, /** @type {string} */ message) {
    super(message);
    this.status = status;
  }
}

export class MineRoom {
  /** @type {Game|null} */
  game = null;
  /** @type {Map<number, Player>} */
  players = new Map();
  loaded = false;
  /**
   * 最近的第 2 版推送，序号连着（重启以后从空的开始，补不上的就给整局）。
   * @type {CellMessage[]}
   */
  recent = [];
  /** 下一个挖的机器人（Stage 压测） */
  botNext = 0;
  /**
   * 不领的人（docs/V3_ITEMS.md §9）：手上有分的人记一个 hold:<uid>（只在开始、不再有分时写），闹钟
   * 按它找人；holders 是内存里的那一份（null 是还没读），holdNext 是每人下一次该炸的时刻（算过的才有，
   * 闹钟醒来时没到点的不用读这个人）。alarmAt：定好的闹钟（undefined 是还没问过）。
   * @type {Set<number>|null}
   */
  holders = null;
  /** @type {Map<number, number>} */
  holdNext = new Map();
  /** @type {number|null|undefined} */
  alarmAt = undefined;
  /** 要推给大家、还没交出去的（不领的人被炸以后奖池变了）；游戏站每次处理完请求取走。 @type {Record<string, unknown>[]} */
  outbox = [];

  /**
   * @param {Storage} storage
   * @param {{
   *   sign: (fields: { openedAt: number, id: number, points: number }) => Promise<string>, seed: () => string,
   *   alarm?: { get: () => Promise<number|null>, set: (at: number) => Promise<void> },
   *   trial?: boolean,
   * }} tools trial：试玩环境（Stage 的 MERCHANT_TRIAL），新开的局摊子和打火石出得很多（rules.merchant: 2）
   */
  constructor(storage, tools) {
    this.storage = storage;
    this.tools = tools;
  }

  /**
   * 导播台（docs/V3_ITEMS.md §26）：每一挖（log:），第一次要时读一遍，之后存的时候跟着往后加；
   * finalReplay 是结束后算好的整份（也存在 replay:final），之后都给它。
   * @type {import("./replay.mjs").Log[]|null}
   */
  logs = null;
  /** @type {string|null} */
  finalReplay = null;

  async logList() {
    if (this.logs) return this.logs;
    // 读的这一会儿又挖了的先记在 noting，读完并进去：读到的那份里可能还没有它
    this.noting ??= [];
    const all = await this.storage.list({ prefix: "log:" });
    // 读的这一会儿别的事可能先读到、又往后加了：用那一份
    if (!this.logs) {
      const rows = [...all].map(([key, value]) => ({ ...(/** @type {Omit<import("./replay.mjs").Log, "seq">} */ (value)), seq: Number(key.slice(4)) }));
      this.logs = [...new Map([...rows, ...this.noting].map((row) => [row.seq, row])).values()].sort((a, b) => a.seq - b.seq);
      this.noting = null;
    }
    return this.logs;
  }

  /** 第一次读逐挖记录的这一会儿存下的 @type {import("./replay.mjs").Log[]|null} */
  noting = null;

  /** 存下的里面有 log: 的，读过一遍以后跟着加进内存那一份。 */
  noteLogs(/** @type {Record<string, unknown>} */ entries) {
    const to = this.logs ?? this.noting;
    if (!to) return;
    for (const [key, value] of Object.entries(entries))
      if (key.startsWith("log:")) to.push({ ...(/** @type {Omit<import("./replay.mjs").Log, "seq">} */ (value)), seq: Number(key.slice(4)) });
  }

  /**
   * 这一局对导播台算不算结束了：结束了才给底牌和种子。能加注的红包，奖池分完了还可能接着挖，等红包结束才算。
   */
  async ended(/** @type {Info} */ info) {
    return closed(info, await this.gameFor(info));
  }

  /**
   * 导播台的整局（JSON 文本）。进行中每次现拼（只有公开的）；结束后拼一次，加上底牌、每挖加减多少和种子，
   * 存进 replay:final:<格式>（太大就只留在内存），之后都给这一份；格式变了重拼。
   */
  async replay(/** @type {Info} */ info) {
    const game = await this.gameFor(info);
    if (!closed(info, game)) return JSON.stringify(replayOf(game, await this.logList(), null, raisable(info)));
    if (this.finalReplay) return this.finalReplay;
    const key = `replay:final:${REPLAY_FORMAT}`;
    const kept = /** @type {string|undefined} */ (await this.storage.get(key));
    if (kept) return (this.finalReplay = kept);
    const players = await this.storage.list({ prefix: "player:" });
    const byUid = new Map([...players.values()].map((player) => [/** @type {Player} */ (player).uid, /** @type {Player} */ (player)]));
    for (const [uid, player] of this.players) byUid.set(uid, player);
    const text = JSON.stringify(replayOf(game, await this.logList(), byUid, raisable(info)));
    if (text.length < REPLAY_KEEP_MAX) await this.storage.put({ [key]: text });
    // 以前格式的那份不要了
    await this.storage.delete(["replay:final", ...Array.from({ length: REPLAY_FORMAT - 1 }, (_, i) => `replay:final:${i + 1}`)]);
    this.finalReplay = text;
    return text;
  }

  /** @type {Promise<void>|null} 正在读的整局 */
  loading = null;

  /**
   * 从存储读回整局。同时来的共用这一次：各读各的会各拿一份，后读完的盖掉先读完的，先来的人挖的那一格就丢了
   * （docs/PERF.md §1）。
   */
  load() {
    if (this.loaded) return Promise.resolve();
    return (this.loading ??= this.readGame().finally(() => {
      this.loading = null;
    }));
  }

  async readGame() {
    const meta = /** @type {Omit<Game, 'cards'>|undefined} */ (await this.storage.get("game"));
    if (meta) {
      const cards = await this.storage.list({ prefix: "card:" });
      this.game = /** @type {Game} */ ({ ...meta, cards: Object.fromEntries([...cards.values()].map((card) => [/** @type {{ id: number }} */ (card).id, card])) });
    }
    this.loaded = true;
  }

  /** 不读卡，只看一眼整局的数（房间刚醒、只要回一句“没有新的”时用）；读过整局的用内存里的。 @returns {Promise<Omit<Game, 'cards'>|null>} */
  async glance() {
    if (this.loaded) return this.game;
    const meta = /** @type {Omit<Game, 'cards'>|undefined} */ (await this.storage.get("game"));
    return this.loaded ? this.game : meta ?? null;
  }

  /** @type {Promise<Game>|null} 正在开的局 */
  opening = null;

  /** 第一次有人来、红包已经开放时开局；同时来的共用这一次，不会开出两局。 */
  async gameFor(/** @type {Info} */ info) {
    await this.load();
    if (this.game) return this.game;
    return (this.opening ??= this.openGame(info).finally(() => {
      this.opening = null;
    }));
  }

  /** 参数、预算、时间都取红包信息的。 */
  async openGame(/** @type {Info} */ info) {
    if (info.status === "draft" || !info.openedAt || !info.pool)
      throw new RoomError(409, "红包还没开放");
    // 记账按多少个最小单位（docs/V3_ITEMS.md §11）：红包信息的 units 就是这个数；LDC 和🐟的最小单位是 0.01，
    // 就是分，和 pool 换算出来的一样（没有 units 的旧红包站照旧按 pool 换算）。三方积分红包记下最小单位，写给人看的数照它写
    // 绿宝石的价按开放时的奖池算（发红包的人填表时看到的那个），开局以前就有人加注也一样（§30）
    const pool = poolOf(info) - (info.units?.raised ?? 0);
    const step = info.step && info.step !== "0.01" ? info.step : null;
    const rules = { ...rulesOf(info.params ?? {}, pool), ...(step ? { step } : {}) };
    if (this.tools.trial && rules.merchant) rules.merchant = 2;
    const game = createGame({
      seed: this.tools.seed(),
      rules,
      pool,
      openedAt: Date.parse(info.openedAt),
      deadlineAt: info.deadlineAt ? Date.parse(info.deadlineAt) : null,
    });
    this.grow(info, game);
    const { cards, ...meta } = game;
    /** @type {Record<string, unknown>} */
    const entries = { game: meta };
    for (const card of Object.values(cards)) entries[`card:${card.id}`] = card;
    await this.storage.put(entries);
    this.game = game;
    return game;
  }

  /**
   * 红包信息里的奖池比这一局的大：有人加注了（§30）。加了多少以奖池为准；是谁、一笔多少看 raises，对不上
   * （红包没公开数量、一下子加了太多笔）就记成一笔、不说是谁。只改内存里的，返回新加的几笔。
   */
  grow(/** @type {Info} */ info, /** @type {Game} */ game, now = Date.now()) {
    const grown = poolOf(info) - game.pool;
    if (!(grown > 0)) return [];
    const list = info.raises ?? [];
    const fresh = list.filter((raise) => raise.n > (game.raisedTo ?? 0));
    const added = fresh.reduce((sum, raise) => sum + (raise.units ?? 0), 0) === grown
      ? fresh.map((raise) => ({ name: raise.username, amount: raise.units ?? 0, at: Date.parse(raise.at) }))
      : [{ name: "", amount: grown, at: now }];
    for (const raise of added) addRaise(game, raise);
    game.raisedTo = Math.max(game.raisedTo ?? 0, ...list.map((raise) => raise.n));
    return added;
  }

  /**
   * 每次读到新的红包信息都来一下：有人加注就加进奖池、存下，一笔推一条 raise（seq 是加在第几挖之后）。分完了
   * 停下的局接着开（红包还在进行时），手里还有分的人重新排进“不领的人”。
   */
  async raised(/** @type {Info} */ info, /** @type {number} */ now) {
    if (info.status === "draft") return;
    // 没有人加注（几乎每次都是）：只看奖池那个数，不为它读全部的卡
    const seen = await this.glance();
    if (!seen || !(poolOf(info) > seen.pool)) return;
    await this.load();
    const game = this.game;
    if (!game) return;
    const added = this.grow(info, game, now);
    if (added.length === 0) return;
    const resumed = info.status === "active" && resumeGame(game, now);
    for (const { name, amount, at } of added)
      this.outbox.push({ type: "raise", seq: game.seq, name, amount, at, pool: game.pool, left: budgetLeft(game), over: game.over, ...(resumed ? { resumed: true } : {}) });
    const { cards: _cards, ...meta } = game;
    await this.storage.put({ game: meta });
    if (!resumed || (game.rules.items ?? 0) < 2) return;
    const holders = await this.holderSet();
    /** @type {Record<string, unknown>} */
    const entries = {};
    for (const value of (await this.storage.list({ prefix: "player:" })).values()) {
      const player = this.players.get(/** @type {Player} */ (value).uid) ?? /** @type {Player} */ (value);
      if (player.status !== "playing" || player.points <= 0) continue;
      entries[`hold:${player.uid}`] = 1;
      holders.add(player.uid);
      this.holdNext.delete(player.uid);
    }
    if (Object.keys(entries).length === 0) return;
    await this.storage.put(entries);
    await this.wake(game, now);
  }

  async playerOf(/** @type {Game} */ game, /** @type {number} */ uid, /** @type {string} */ name) {
    const kept = await this.readPlayer(uid);
    // 第一次来的人：他的另一件事可能刚刚先记下了，也用那一份
    return kept ?? this.players.get(uid) ?? this.keepPlayer(newPlayer(game, uid, name));
  }

  /**
   * 内存里的这个人，没有就从存储读；都没有是 undefined。读的这一会儿他的另一件事（或闹钟）可能先读到了，
   * 要用同一份：各改各的，后存的会盖掉先存的，少记一挖（docs/PERF.md §1）。
   */
  async readPlayer(/** @type {number} */ uid) {
    const here = this.players.get(uid);
    if (here) return here;
    const kept = /** @type {Player|undefined} */ (await this.storage.get(`player:${uid}`));
    return this.players.get(uid) ?? (kept ? this.keepPlayer(kept) : undefined);
  }

  keepPlayer(/** @type {Player} */ player) {
    this.players.set(player.uid, player);
    return player;
  }

  /** 办成的事的回答，每人最近几件（只在内存里；钥匙记在这个人身上，跟着他一起存）。 @type {Map<number, { k: string, answer: Record<string, unknown> }[]>} */
  answers = new Map();

  /**
   * 这件事办过没有（网页没等到回答，拿同一把钥匙又说了一遍）：办过就给上次的回答，自己的那份按现在的给。
   * 房间中间重启过就只剩钥匙：说办过了（again），带上那张卡现在的样子（火把、宝库、摊子改了没有序号，按序号
   * 补不到），挖开的格子网页按序号补一次。还剩多少、结束没有也按现在的：中间有人加注、局又开了，照旧说“分完了”
   * 网页会马上替他领取，他就不能再挖了。没办过是 null。
   * @returns {Record<string, unknown>|null}
   */
  once(/** @type {Info} */ info, /** @type {Game} */ game, /** @type {Player} */ player, /** @type {string|undefined} */ k, /** @type {number} */ now, /** @type {number|undefined} */ cardId = undefined) {
    const done = /** @type {Player & { done?: string[] }} */ (player).done;
    if (!k || !done?.includes(k)) return null;
    const left = budgetLeft(game);
    const claimNow = player.status === "playing" && totalOf(player) > 0 && digBlocked(game, player, now, { cooling: false }) !== null;
    const mine = { again: true, me: this.me(info, game, player, now), blocked: this.blocked(info, game, player, now) };
    const kept = this.answers.get(player.uid)?.find((item) => item.k === k)?.answer;
    if (!kept) {
      const card = cardId === undefined ? undefined : game.cards[cardId];
      return { ok: true, left, ...(card ? { card: publicCard(card, game.rules) } : {}), claimNow, ...mine };
    }
    const today = (/** @type {object} */ step) => ({ ...step, left, over: game.over });
    return {
      ...kept,
      ...("left" in kept ? { left } : {}),
      ...("claimNow" in kept ? { claimNow } : {}),
      ...(kept.update ? { update: today(kept.update) } : {}),
      ...(Array.isArray(kept.updates) ? { updates: kept.updates.map(today) } : {}),
      ...mine,
    };
  }

  /** 办成了：记下钥匙（要在存这个人之前，和这件事一起落盘）；回答在内存里留着。 */
  done(/** @type {Player} */ player, /** @type {string|undefined} */ k) {
    if (!k) return;
    const mine = /** @type {Player & { done?: string[] }} */ (player);
    mine.done = [...(mine.done ?? []), k].slice(-DONE_KEEP);
  }

  /** @template {Record<string, unknown>} T @param {number} uid @param {string|undefined} k @param {T} answer @returns {T} */
  keepAnswer(uid, k, answer) {
    if (k) this.answers.set(uid, [...(this.answers.get(uid) ?? []), { k, answer }].slice(-ANSWERS_KEEP));
    return answer;
  }

  /** nonce 只能用一次；用过的记 15 分钟（比它的有效期长）。 */
  async takeNonce(/** @type {string} */ nonce, /** @type {number} */ now) {
    const key = `nonce:${nonce}`;
    if (await this.storage.get(key)) return false;
    await this.storage.put({ [key]: now });
    const used = await this.storage.list({ prefix: "nonce:" });
    const stale = [...used].filter(([, at]) => now - Number(at) > 15 * 60 * 1000).map(([name]) => name);
    if (stale.length > 0) await this.storage.delete(stale);
    return true;
  }

  /**
   * 整局和自己的。网页打开（hello、GET /state）时苦力怕重新计时（touch；只记在内存里，不为它
   * 写存储）；漏了推送补整局时不算（since 传 touch: false）。
   */
  async state(/** @type {Info} */ info, /** @type {number} */ uid, /** @type {string} */ name, /** @type {number} */ now, { touch = true } = {}) {
    const game = await this.gameFor(info);
    const player = await this.playerOf(game, uid, name);
    const drained = await this.settle(info, game, player, now);
    if (touch && game.rules.items) player.activeAt = now;
    return {
      game: publicGame(game), me: this.me(info, game, player, now), blocked: this.blocked(info, game, player, now),
      ...(drained > 0 ? { drained } : {}),
    };
  }

  /**
   * 不领的人回来了（或者来看一眼）：先把离开时该炸的几次算掉、存下，再做别的；红包结束、暂停时不算。
   * 炸掉的回到奖池，推一条 drain 给大家改奖池还剩多少。返回炸掉的分。
   */
  async settle(/** @type {Info} */ info, /** @type {Game} */ game, /** @type {Player} */ player, /** @type {number} */ now) {
    if (info.status !== "active" || info.paused) return 0;
    const lost = drainIdle(game, player, now);
    if (lost > 0) {
      const { cards: _cards, ...meta } = game;
      await this.save(game, player, { game: meta, [`player:${player.uid}`]: player }, now);
      this.outbox.push({ type: "drain", uids: [player.uid], left: game.pool - game.used, over: game.over });
    }
    return lost;
  }

  /** 存一个人（和同一次要存的别的）：手上有分的第 2 版局记进 hold:，不再有分时删掉，并确保有闹钟。 */
  async save(/** @type {Game} */ game, /** @type {Player} */ player, /** @type {Record<string, unknown>} */ entries, /** @type {number} */ now) {
    if ((game.rules.items ?? 0) < 2) {
      this.noteLogs(entries);
      await this.storage.put(entries);
      return;
    }
    const holders = await this.holderSet();
    const key = `hold:${player.uid}`;
    const holding = player.status === "playing" && player.points > 0;
    if (holding && !holders.has(player.uid)) {
      entries[key] = 1;
      holders.add(player.uid);
    }
    // 上面等的这一会儿别的事可能已经存过更新的整局：到存的这一刻再抄一份，旧的不盖新的
    if (entries.game) {
      const { cards: _cards, ...meta } = game;
      entries.game = meta;
    }
    this.noteLogs(entries);
    await this.storage.put(entries);
    if (!holding && holders.has(player.uid)) {
      holders.delete(player.uid);
      this.holdNext.delete(player.uid);
      await this.storage.delete([key]);
    }
    if (!holding) return;
    const next = idleNextAt(game, player, now);
    if (next === null) this.holdNext.delete(player.uid);
    else this.holdNext.set(player.uid, next);
    await this.wake(game, now);
  }

  /** hold: 的那些人（第一次要时读一遍）。 */
  async holderSet() {
    if (this.holders) return this.holders;
    const keys = await this.storage.list({ prefix: "hold:" });
    // 读的这一会儿别的事可能先读到、又加了人：用那一份
    return (this.holders ??= new Set([...keys.keys()].map((key) => Number(key.slice(5)))));
  }

  /** 有人手上有分时确保有闹钟：没有定好的，就定在最早可能该炸的时候（现在加 5 分钟）。 */
  async wake(/** @type {Game} */ game, /** @type {number} */ now) {
    const alarm = this.tools.alarm;
    if (!alarm) return;
    if (this.alarmAt === undefined) this.alarmAt = await alarm.get();
    if (this.alarmAt !== null && this.alarmAt !== undefined && this.alarmAt >= now - IDLE_EVERY_MS) return;
    this.alarmAt = now + idleDelayOf(game.rules);
    await alarm.set(this.alarmAt);
  }

  /**
   * 闹钟（每个红包一个，只在有人手上有分时定，最多一分钟醒一次）：把到点的不领的人该炸的几次算掉、
   * 存下，推一条 drain；再按最早的下一次定闹钟。红包结束了就不再定；暂停时 5 分钟后再看。
   * @returns {Promise<{ drained: number[], left: number, over: boolean }>}
   */
  async alarm(/** @type {Info} */ info, /** @type {number} */ now) {
    this.alarmAt = null;
    await this.load();
    const game = this.game;
    if (!game || info.status !== "active") return { drained: [], left: 0, over: true };
    const set = async (/** @type {number} */ at) => {
      this.alarmAt = Math.max(at, now + IDLE_EVERY_MS);
      await this.tools.alarm?.set(this.alarmAt);
    };
    if (info.paused) {
      await set(now + 5 * IDLE_EVERY_MS);
      return { drained: [], left: game.pool - game.used, over: game.over };
    }
    const holders = await this.holderSet();
    /** @type {number[]} */
    const drained = [];
    /** @type {Record<string, unknown>} */
    const entries = {};
    /** @type {string[]} */
    const gone = [];
    let next = Infinity;
    for (const uid of [...holders]) {
      const known = this.holdNext.get(uid);
      if (known !== undefined && known > now) {
        next = Math.min(next, known);
        continue;
      }
      const player = await this.readPlayer(uid);
      if (!player) {
        gone.push(`hold:${uid}`);
        holders.delete(uid);
        continue;
      }
      if (drainIdle(game, player, now) > 0) {
        drained.push(uid);
        entries[`player:${uid}`] = player;
      }
      const at = player.status === "playing" && player.points > 0 ? idleNextAt(game, player, now) : null;
      if (at === null) {
        gone.push(`hold:${uid}`);
        holders.delete(uid);
        this.holdNext.delete(uid);
      } else {
        this.holdNext.set(uid, at);
        next = Math.min(next, at);
      }
    }
    if (drained.length > 0) {
      const { cards: _cards, ...meta } = game;
      entries.game = meta;
      await this.storage.put(entries);
    }
    if (gone.length > 0) await this.storage.delete(gone);
    if (next !== Infinity) await set(next);
    return { drained, left: game.pool - game.used, over: game.over };
  }

  /** 攒着要推的，取走。 */
  takeOutbox() {
    const out = this.outbox;
    this.outbox = [];
    return out;
  }

  /**
   * 给本人看的（privatePlayer）：红包结束、暂停时苦力怕不来（creeperMs 是 null），暂停期间他来问一次
   * 就从这一刻重新计时，恢复以后不会马上炸（审查发现：暂停时照样倒数，恢复后一秒就扣）。
   */
  me(/** @type {Info} */ info, /** @type {Game} */ game, /** @type {Player} */ player, /** @type {number} */ now) {
    const mine = privatePlayer(player, game, now);
    if (info.status === "active" && !info.paused) return mine;
    if (game.rules.items && info.paused) player.activeAt = now;
    return { ...mine, ...("creeperMs" in mine ? { creeperMs: null } : {}) };
  }

  /** 现在为什么不能挖（能挖时 null）：红包结束、暂停也算。 */
  blocked(/** @type {Info} */ info, /** @type {Game} */ game, /** @type {Player} */ player, /** @type {number} */ now) {
    if (info.status !== "active") return "红包已经结束了";
    if (info.paused) return "红包暂停了，稍后再试";
    return digBlocked(game, player, now, { cooling: false });
  }

  /**
   * 挖一格：回给挖的人的，和推给大家的（broadcast 是第 1 版，cell 是第 2 版）。
   * compact：网页认第 2 版推送（它回答里的 update 也用第 2 版）。没挖成时回答里带上
   * 那张卡现在的样子（格子被别人先挖了，网页只改这一张，不重读整局）和现在为什么不能挖。
   * @returns {Promise<{ answer: Record<string, unknown>, broadcast: Record<string, unknown>|null, cell: CellMessage|null }>}
   */
  async dig(/** @type {Info} */ info, /** @type {number} */ uid, /** @type {string} */ name, /** @type {{ cardId: number, index: number }} */ at, /** @type {number} */ now, { compact = false, k = /** @type {string|undefined} */ (undefined) } = {}) {
    const game = await this.gameFor(info);
    const player = await this.playerOf(game, uid, name);
    const before = this.once(info, game, player, k, now, at.cardId);
    if (before) return { answer: before, broadcast: null, cell: null };
    const refused = (/** @type {string} */ message) => {
      const card = game.cards[at.cardId];
      return {
        answer: {
          ok: false, message, me: this.me(info, game, player, now), blocked: this.blocked(info, game, player, now),
          ...(card ? { card: publicCard(card, game.rules) } : {}),
        },
        broadcast: null,
        cell: null,
      };
    };
    if (info.status !== "active") return refused("红包已经结束了");
    if (info.paused) return refused("红包暂停了，稍后再试");
    await this.settle(info, game, player, now);
    // 等存储的时候同一件事的另一遍可能先办了：动手前再看一次，之后到 this.done 没有 await
    const meanwhile = this.once(info, game, player, k, now, at.cardId);
    if (meanwhile) return { answer: meanwhile, broadcast: null, cell: null };
    const out = dig(game, player, { cardId: at.cardId, index: at.index, now });
    if (!out.ok) return refused(out.message);
    this.done(player, k);
    const { cards, ...meta } = game;
    /** @type {Record<string, unknown>} */
    const entries = {
      game: meta,
      [`card:${at.cardId}`]: cards[at.cardId],
      [`player:${uid}`]: player,
      [`log:${String(game.seq).padStart(9, "0")}`]: { uid, cardId: at.cardId, index: at.index, at: now, text: out.feed.text, l: game.pool - game.used },
    };
    if (out.newCard) entries[`card:${out.newCard.id}`] = out.newCard;
    await this.save(game, player, entries, now);
    const { broadcast, cell } = this.publish(game, player, out, { left: game.pool - game.used, over: game.over, stats: { ...game.stats } });
    // 挖的人直接拿到这次的变化（update），不等推送
    return {
      answer: this.keepAnswer(uid, k, {
        ok: true, result: out.result, me: this.me(info, game, player, now), claimNow: out.claimNow,
        blocked: this.blocked(info, game, player, now), update: compact ? cell : broadcast,
      }),
      broadcast,
      cell,
    };
  }

  /**
   * 挖开的一格要推的两版：第 1 版带整张卡（现在的样子），第 2 版只带这一格，记进 recent。
   * snapshot 是挖完这一格那一刻的预算、结束没有、统计（附魔镐一次挖几格，每格各是各的）。
   * @param {Game} game @param {Player} player @param {CellOut} out
   * @param {{ left: number, over: boolean, stats: Game["stats"] }} snapshot
   */
  publish(game, player, out, { left, over, stats }) {
    const { result, feed } = out;
    const card = game.cards[result.cardId];
    const newCard = out.newCard ? publicCard(out.newCard, game.rules) : null;
    const broadcast = { type: "dig", seq: feed.seq, card: publicCard(card, game.rules), newCard, feed, left, over, stats };
    /** @type {CellMessage} */
    const cell = {
      type: "cell",
      seq: feed.seq,
      cardId: result.cardId,
      index: result.index,
      cell: { kind: result.kind, uid: player.uid, name: player.name, at: feed.at },
      newCard,
      text: feed.text,
      left,
      over,
      stats,
      ...(card.torches && card.torches.length > 0 ? { torches: publicTorches(card) } : {}),
      ...(out.burned.length > 0 ? { burned: out.burned } : {}),
      ...publicNoise(card),
      // 宝库还能开几次：card 推送没有序号，漏了补不回来；这张卡上再挖一格就跟着改过来
      ...(card.vaults ? { vaults: { ...card.vaults } } : {}),
      ...(result.wave ? { wave: result.wave } : {}),
    };
    this.remember(cell);
    return { broadcast, cell };
  }

  /**
   * 用道具（新局的道具栏，docs/V3_ITEMS.md §3、§4）。附魔镐、打火石炸开的每一格推一条（第 1 版、第 2 版，
   * 序号连着），回答里的 updates 是这几条第 2 版；火把、宝库、和流浪商人的一笔买卖（item 是 trade、scratch，
   * §28）改了卡推一条 { type: "card", card }（没有序号，网页直接换掉那张卡）；别的只改自己的，不推送
   * （打火石没点中也是）。没用成时带上那张卡现在的样子（格子刚被别人挖开、那一份刚被别人买走），
   * 和现在为什么不能挖。
   * @returns {Promise<{ answer: Record<string, unknown>, pushes: [Record<string, unknown>, Record<string, unknown>|null][] }>}
   */
  async use(
    /** @type {Info} */ info, /** @type {number} */ uid, /** @type {string} */ name,
    /** @type {{ item: string, cardId?: number, index?: number, choice?: string }} */ at, /** @type {number} */ now,
    { k = /** @type {string|undefined} */ (undefined) } = {},
  ) {
    const game = await this.gameFor(info);
    const player = await this.playerOf(game, uid, name);
    const before = this.once(info, game, player, k, now, at.cardId);
    if (before) return { answer: before, pushes: [] };
    const refused = (/** @type {string} */ message) => {
      const card = at.cardId === undefined ? undefined : game.cards[at.cardId];
      return {
        answer: {
          ok: false, message, me: this.me(info, game, player, now), blocked: this.blocked(info, game, player, now),
          ...(card ? { card: publicCard(card, game.rules) } : {}),
        },
        pushes: [],
      };
    };
    if (info.status !== "active") return refused("红包已经结束了");
    if (info.paused) return refused("红包暂停了，稍后再试");
    await this.settle(info, game, player, now);
    const meanwhile = this.once(info, game, player, k, now, at.cardId);
    if (meanwhile) return { answer: meanwhile, pushes: [] };
    const out = useItem(game, player, { ...at, now });
    if (!out.ok) return refused(String(out.message));
    this.done(player, k);
    const { cards, ...meta } = game;
    /** @type {Record<string, unknown>} */
    const entries = { [`player:${uid}`]: player };
    /** @type {[Record<string, unknown>, Record<string, unknown>|null][]} */
    const pushes = [];
    /** @type {Record<string, unknown>} */
    let answer;
    if ("cells" in out) {
      const cells = /** @type {Extract<typeof out, { cells: unknown }>["cells"]} */ (out.cells);
      entries.game = meta;
      entries[`card:${cells[0].result.cardId}`] = cards[cells[0].result.cardId];
      /** @type {CellMessage[]} */
      const updates = [];
      for (const each of cells) {
        entries[`log:${String(each.feed.seq).padStart(9, "0")}`] = { uid, cardId: each.result.cardId, index: each.result.index, at: now, via: at.item, text: each.feed.text, l: each.left };
        if (each.newCard) entries[`card:${each.newCard.id}`] = each.newCard;
        const { broadcast, cell } = this.publish(game, player, each, each);
        pushes.push([broadcast, cell]);
        updates.push(cell);
      }
      answer = { ok: true, item: at.item, text: out.text, results: cells.map((each) => each.result), updates, claimNow: out.claimNow };
    } else {
      const { ok: _ok, card, budget, ...rest } = out;
      answer = { ok: true, item: at.item, ...rest };
      if (budget) entries.game = meta;
      if (card) {
        entries[`card:${card.id}`] = card;
        const shown = publicCard(card, game.rules);
        answer.card = shown;
        pushes.push([{ type: "card", card: shown, left: game.pool - game.used, over: game.over }, null]);
      }
    }
    await this.save(game, player, entries, now);
    // left：末影箱毁掉的、中毒扣的回到奖池，没有推送，网页从这里改奖池还剩多少
    return { answer: this.keepAnswer(uid, k, { ...answer, left: game.pool - game.used, me: this.me(info, game, player, now), blocked: this.blocked(info, game, player, now) }), pushes };
  }

  /**
   * 苦力怕（网页倒数到点时来）：游戏站核对时间再扣，扣掉的回到预算。只改自己的，不推送。
   * @returns {Promise<Record<string, unknown>>}
   */
  async creeper(/** @type {Info} */ info, /** @type {number} */ uid, /** @type {string} */ name, /** @type {number} */ now, { k = /** @type {string|undefined} */ (undefined) } = {}) {
    const game = await this.gameFor(info);
    const player = await this.playerOf(game, uid, name);
    const before = this.once(info, game, player, k, now);
    if (before) return { lost: 0, ...before };
    const refused = (/** @type {string} */ message) =>
      ({ ok: false, message, lost: 0, me: this.me(info, game, player, now), blocked: this.blocked(info, game, player, now) });
    if (info.status !== "active") return refused("红包已经结束了");
    if (info.paused) return refused("红包暂停了，稍后再试");
    await this.settle(info, game, player, now);
    const meanwhile = this.once(info, game, player, k, now);
    if (meanwhile) return { lost: 0, ...meanwhile };
    const out = creeperBlast(game, player, now);
    if (!out.ok) return refused(out.message);
    this.done(player, k);
    const { cards: _cards, ...meta } = game;
    await this.save(game, player, { game: meta, [`player:${uid}`]: player }, now);
    return this.keepAnswer(uid, k, { ok: true, lost: out.lost, text: out.text, left: game.pool - game.used, me: this.me(info, game, player, now), blocked: this.blocked(info, game, player, now) });
  }

  /**
   * Stage 压测（bots.mjs）：机器人挖 count 格，每格挑没挖完的卡上随便一格，轮着换机器人
   * （机会用完、间隔没到的换下一个）。挖不动了（结束、快截止、都挖完）就停。
   * @returns {Promise<{ pushes: [Record<string, unknown>, CellMessage][], dug: number, cards: number, seq: number, over: boolean }>}
   */
  async botDigs(/** @type {Info} */ info, /** @type {number} */ count, /** @type {number} */ now, random = Math.random) {
    const game = await this.gameFor(info);
    /** @type {[Record<string, unknown>, CellMessage][]} */
    const pushes = [];
    for (let i = 0; i < count && !game.over; i++) {
      const at = pickCell(game, random);
      if (!at) break;
      let dug = false;
      for (let tries = 0; tries < 20 && !dug; tries++) {
        const k = this.botNext++ % BOT_COUNT;
        const { broadcast, cell } = await this.dig(info, BOT_BASE + k, `机器人 ${k + 1}`, at, now);
        if (broadcast && cell) {
          pushes.push([broadcast, cell]);
          dug = true;
        }
      }
      if (!dug) break;
    }
    return { pushes, dug: pushes.length, cards: Object.keys(game.cards).length, seq: game.seq, over: game.over };
  }

  /** 记下一条第 2 版推送；序号接不上（不该有）就从这条重新记。 */
  remember(/** @type {CellMessage} */ message) {
    const last = this.recent.at(-1);
    if (last && last.seq + 1 !== message.seq) this.recent = [];
    this.recent.push(message);
    if (this.recent.length > RECENT_LIMIT) this.recent.splice(0, this.recent.length - RECENT_LIMIT);
  }

  /**
   * 网页手上到第 seq 条，后面漏了：内存里还有就给这几条，没有（刚重启、漏得太多）就给整局。
   * 断开的时候可能漏了加注：加注没有序号，有过加注的局另带一条 pool，说现在的奖池（§30）。
   * @returns {Promise<{ messages: (CellMessage|PoolMessage)[] } | { state: Awaited<ReturnType<MineRoom["state"]>> }>}
   */
  async since(/** @type {Info} */ info, /** @type {number} */ uid, /** @type {string} */ name, /** @type {number} */ seq, /** @type {number} */ now) {
    // 房间刚醒、他也没漏（安静的局里重连的多半是这样）：不读卡
    const seen = this.loaded ? null : await this.glance();
    if (seen && seq >= seen.seq) return { messages: seen.raises ? [this.poolNow(/** @type {Game} */ (seen))] : [] };
    const game = await this.gameFor(info);
    const pool = game.raises ? [this.poolNow(game)] : [];
    if (seq >= game.seq) return { messages: pool };
    const first = this.recent[0];
    if (first && seq >= 0 && first.seq <= seq + 1 && this.recent.at(-1)?.seq === game.seq)
      return { messages: [...this.recent.slice(seq + 1 - first.seq), ...pool] };
    return { state: await this.state(info, uid, name, now, { touch: false }) };
  }

  /** 现在的奖池：补漏的时候、网页来说有人加注了的时候给它（§30）。 @returns {PoolMessage} */
  poolNow(/** @type {Game} */ game) {
    return { type: "pool", seq: game.seq, pool: game.pool, left: budgetLeft(game), over: game.over };
  }

  /** 收益卡：自己的逐格记录和数，全场前几名。 */
  async summary(/** @type {Info} */ info, /** @type {number} */ uid, /** @type {string} */ name) {
    const game = await this.gameFor(info);
    const player = await this.playerOf(game, uid, name);
    await this.settle(info, game, player, Date.now());
    await this.topOf(game);
    return summaryOf(game, player);
  }

  /**
   * 前几名：新开的局一直记着；记录以前开的局第一次要时从所有领过的人里算一遍，存下来，
   * 之后每领一个人更新。
   */
  async topOf(/** @type {Game} */ game) {
    if (game.top) return game.top;
    const players = await this.storage.list({ prefix: "player:" });
    /** @type {import("../shared/rules.mjs").TopEntry[]} */
    let top = [];
    for (const value of players.values()) {
      const player = /** @type {Player} */ (value);
      const latest = this.players.get(player.uid) ?? player;
      if (latest.status === "claimed") top = topWith(top, latest);
    }
    game.top = top;
    const { cards: _cards, ...meta } = game;
    await this.storage.put({ game: meta });
    return top;
  }

  /**
   * 领取：分（手上加末影箱）定下来，签一张凭证；再要一次还是同一张。
   * @returns {Promise<{ answer: Record<string, unknown>, broadcast: Record<string, unknown>|null }>}
   */
  async claim(/** @type {Info} */ info, /** @type {number} */ uid, /** @type {string} */ name, now = Date.now()) {
    const game = await this.gameFor(info);
    const player = await this.playerOf(game, uid, name);
    if (info.status !== "active" && player.status !== "claimed")
      return { answer: { ok: false, message: "红包已经结束了，没领的奖励作废", me: this.me(info, game, player, now) }, broadcast: null };
    await this.settle(info, game, player, now);
    // 手里没有分（手上加末影箱）：不签凭证（交上去只会在红包里记一笔“领取 0.00”）
    if (player.status !== "claimed" && totalOf(player) <= 0)
      return { answer: { ok: false, message: "手里还没有奖励，不用领取", me: this.me(info, game, player, now) }, broadcast: null };
    await this.topOf(game);
    const first = player.status !== "claimed";
    // 领的是手上加末影箱
    const points = claim(game, player, now);
    // ECDSA 每次签出来不一样：第一次签的存下来，再要还是这一张
    const kept = /** @type {Player & { voucher?: string }} */ (player);
    kept.voucher ??= await this.tools.sign({ openedAt: game.openedAt, id: uid, points });
    const { voucher } = kept;
    if (first) {
      const { cards: _cards, ...meta } = game;
      await this.save(game, player, { game: meta, [`player:${uid}`]: player }, now);
    }
    return {
      answer: { ok: true, voucher, points, me: this.me(info, game, player, now) },
      broadcast: first ? { type: "claim", name: player.name, points, stats: game.stats } : null,
    };
  }
}
