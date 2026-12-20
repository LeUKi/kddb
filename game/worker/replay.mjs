// 导播台的整局数据（docs/V3_ITEMS.md §26）：每一挖按序号排好，卡只给不会变的样子（位置、大小、区块、
// 固定格子、铁轨），什么时候长出来（born：第几挖长出来的，第一张是 0）、岩浆吞掉的格子（什么时候）、
// 监守者什么时候关了这张卡。进行中只有公开的；结束后（ended）加每张卡的底牌、每一挖手上变了多少
// （a）和挖完手上多少（p，含末影箱）、种子。每挖的 log:<seq> 从 v3 第一天就有，所以以前的局都能放。

import { budgetLeft, publicShop, publicTorches } from "../shared/rules.mjs";

/** 整份的格式：改了里面有什么就加一（结束后存着的整份、边缘缓存都按它换新的）。2 已经被 x-hb-origin 那次的缓存键用过；3：火把；4：流浪商人的卡（shop）、打火石（v 是 flint、f）；5：加注（raises，§30） */
export const REPLAY_FORMAT = 5;

/** @typedef {import("../shared/rules.mjs").Game} Game */
/** @typedef {import("../shared/rules.mjs").Player} Player */
/** @typedef {import("../shared/rules.mjs").Kind} Kind */
/** 一挖的记录（room.mjs 存的 log:<seq>；text 是动态里那句公开的话，2026-12-03 起才有） @typedef {{ seq: number, uid: number, cardId: number, index: number, at: number, via?: string, text?: string, l?: number }} Log */
/**
 * 一挖：s 序号、u 谁、c 卡、i 格、k 挖出什么、t 时刻、v 用的道具（附魔镐）、x 动态里那句公开的话、l 挖完奖池还剩多少（这两样新局才有）；
 * 结束后 a、p（没有逐格记录的人没有）、b（盾牌挡住了）、f（打火石炸掉的危险，没伤到人）。
 * @typedef {{ s: number, u: number, c: number, i: number, k: Kind, t: number, v?: string, x?: string, l?: number, a?: number, p?: number, b?: 1, f?: 1 }} ReplayDig
 */

/** 不是挖一格的逐格记录：中毒算进下一挖，监守者算进上一挖，别的（苦力怕、末影箱、宝库、和流浪商人的买卖）不算哪一挖的。 */
const NOT_A_DIG = new Set(["creeper", "ender", "vault", "trade"]);

/**
 * @param {Game} game
 * @param {Log[]} logs 按序号排好的每一挖
 * @param {Map<number, Player>|null} players 结束后才给（算每挖加减多少用）；进行中是 null
 * @param {boolean} [raisable] 这个红包能不能加注（§30）：能的话 raises 一直在，没人加过是空的
 */
export function replayOf(game, logs, players, raisable = false) {
  const ended = players !== null;
  const cards = Object.values(game.cards).sort((a, b) => a.id - b.id);
  /** @type {Record<string, string>} */
  const names = {};
  /** @type {ReplayDig[]} */
  const digs = [];
  /** @type {Map<number, number>} */
  const firstDig = new Map();
  /** @type {Map<number, number>} */
  const lastAt = new Map();
  for (const log of logs) {
    const card = game.cards[log.cardId];
    const cell = card?.opened[log.index];
    if (!card || !cell) continue;
    names[log.uid] = cell.name;
    digs.push({
      s: log.seq, u: log.uid, c: log.cardId, i: log.index, k: card.deck[log.index], t: log.at,
      ...(log.via ? { v: log.via } : {}), ...(log.text ? { x: log.text } : {}), ...(log.l !== undefined ? { l: log.l } : {}),
    });
    if (!firstDig.has(log.cardId)) firstDig.set(log.cardId, log.seq);
    lastAt.set(log.cardId, log.at);
  }
  const born = bornOf(cards, digs, firstDig, game.seq);
  if (ended) amountsOf(digs, players);
  return {
    v: 1,
    over: ended,
    seq: game.seq,
    rules: game.rules,
    pool: game.pool,
    left: budgetLeft(game),
    // 一笔笔加注（§30）：加在第几挖之后（s）、谁、多少、什么时候；pool 是加完的，减掉它们就是开放时的。
    // 有这一项的局，进行中奖池分完了也不算结束（还可能有人加注），导播台看它
    ...(game.raises || raisable ? { raises: game.raises ?? [] } : {}),
    openedAt: game.openedAt,
    deadlineAt: game.deadlineAt,
    stats: game.stats,
    names,
    cards: cards.map((card) => {
      /** @type {[number, Kind, number][]} */
      const burned = [];
      card.opened.forEach((cell, index) => {
        if (cell?.burn) burned.push([index, card.deck[index], cell.at]);
      });
      // 火把（大家都看得见）：第 2 版插下就定了，全给（卡关了也给，导播台按时刻画）；第 1 版的颜色随挖开的变，
      // 只给最后亮着的。t 是什么时候插的（2026-12-03 起才有），没有的导播台只在最新一挖画
      const torches = [
        ...(card.torches ?? []).filter((torch) => torch.level !== undefined)
          .map((torch) => ({ at: torch.at, level: torch.level, name: torch.name, v: 2, ...(torch.t ? { t: torch.t } : {}) })),
        ...publicTorches(card).filter((torch) => !("v" in torch)),
      ];
      // 以前的深暗之域（wardenAt）关卡时没记时刻：算在这张卡最后一挖
      const closedAt = card.wokeBy?.at ?? (card.closed ? lastAt.get(card.id) : undefined);
      return {
        id: card.id, x: card.x, y: card.y, size: card.size,
        ...(card.kind ? { kind: card.kind } : {}),
        ...(card.fixed ? { fixed: card.fixed } : {}),
        ...(card.rails ? { rails: card.rails } : {}),
        ...(card.fromEye ? { fromEye: true } : {}),
        // 流浪商人的摊子：摆的什么、什么价（长出来就定了）；各还剩几份是最后的样子，买卖没有逐笔记录，导播台不放。
        // 结束后加每张刮刮卡里是什么
        ...(card.shop ? { shop: { ...publicShop(card.shop), ...(ended && card.shop.type === "scratch" ? { tickets: card.shop.tickets } : {}) } } : {}),
        born: born.get(card.id) ?? 0,
        ...(burned.length > 0 ? { burned } : {}),
        ...(closedAt !== undefined ? { closedAt } : {}),
        ...(torches.length > 0 ? { torches } : {}),
        ...(ended ? { deck: card.deck } : {}),
      };
    }),
    digs,
    ...(ended ? { seed: game.seed } : {}),
  };
}

/**
 * 每张卡第几挖长出来的。新局长卡时记了 born；以前的局没记：第一张是 0，别的按编号顺序配给挖到末影珍珠、
 * 末影之眼的那几挖（一挖长一张），配不上的（珍珠挖完以后旁边自己长的）算在它第一次被挖的那一挖。
 * @param {import("../shared/rules.mjs").Card[]} cards 按编号排好
 * @param {ReplayDig[]} digs @param {Map<number, number>} firstDig @param {number} seq
 */
export function bornOf(cards, digs, firstDig, seq) {
  /** @type {Map<number, number>} */
  const born = new Map();
  const growth = digs.filter((dig) => dig.k === "pearl" || dig.k === "eye").map((dig) => dig.s);
  let next = 0;
  let last = 0;
  for (const card of cards) {
    const kept = /** @type {{ born?: number }} */ (card).born;
    if (kept !== undefined) {
      born.set(card.id, kept);
      continue;
    }
    if (card.id === 1) {
      born.set(card.id, 0);
      continue;
    }
    const first = firstDig.get(card.id) ?? seq + 1;
    while (next < growth.length && growth[next] <= last) next += 1;
    let at;
    if (next < growth.length && growth[next] < first) {
      at = growth[next];
      next += 1;
    } else at = Math.max(last, Math.min(first, seq));
    born.set(card.id, at);
    last = at;
  }
  return born;
}

/**
 * 每挖加减多少（a）、挖完手上多少（p）：按每人的逐格记录（trail）顺序对上他的每一挖。中毒（挖之前扣的）
 * 算进那一挖，监守者（挖完扣的）算进刚才那一挖。对不上（挖出的东西不一样）的人整个不写，宁可空着。
 * @param {ReplayDig[]} digs @param {Map<number, Player>} players
 */
export function amountsOf(digs, players) {
  /** @type {Map<number, ReplayDig[]>} */
  const mine = new Map();
  for (const dig of digs) {
    const list = mine.get(dig.u);
    if (list) list.push(dig);
    else mine.set(dig.u, [dig]);
  }
  for (const [uid, list] of mine) {
    const trail = players.get(uid)?.trail;
    if (!trail) continue;
    let pending = 0;
    let at = 0;
    let ok = true;
    for (const step of trail) {
      if (step.k === "poison") {
        pending += step.a;
        continue;
      }
      if (step.k === "warden") {
        const previous = list[at - 1];
        if (previous && previous.a !== undefined) {
          previous.a += step.a;
          previous.p = step.p;
        }
        continue;
      }
      const dig = list[at];
      // ender 既是挖出来的格子（末影箱），也是存进末影箱那一步：正好对上他下一挖的才算挖
      if (NOT_A_DIG.has(step.k) && dig?.k !== step.k) continue;
      if (!dig || dig.k !== step.k) {
        ok = false;
        break;
      }
      dig.a = pending + step.a;
      dig.p = step.p;
      if (step.b) dig.b = 1;
      if (step.f) dig.f = 1;
      pending = 0;
      at += 1;
    }
    if (!ok)
      for (const dig of list) {
        delete dig.a;
        delete dig.p;
        delete dig.b;
      }
  }
}
