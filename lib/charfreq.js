/**
 * 诗集字频。数据在 data/charfreq.json，由 scripts/build-charfreq.mjs 生成。
 *
 * 换字候选靠它排序：韵书里同韵同调的字常有几百个，大半是生僻字。
 * 按诗集里出现的次数排，前面的才是诗人真会用的字。
 */

import { readFileSync } from "node:fs";
import { dataFile as resolveData } from "./paths.js";

const dataFile = resolveData("charfreq.json");

/** @type {{ rank: Map<string, number>, count: Map<string, number>, size: number } | null} */
let table = null;

function load() {
  if (table) return;
  const rank = new Map();
  const count = new Map();
  let size = 0;
  try {
    const raw = JSON.parse(readFileSync(dataFile, "utf8"));
    const chars = [...String(raw.chars || "")];
    const counts = Array.isArray(raw.counts) ? raw.counts : [];
    chars.forEach((ch, index) => {
      if (rank.has(ch)) return;
      rank.set(ch, index);
      count.set(ch, Number(counts[index]) || 0);
    });
    size = rank.size;
  } catch {
    // 没有字频表时照常工作，只是候选不排序。
  }
  table = { rank, count, size };
}

/**
 * 这个字在诗集里的名次，越小越常用。不在表里返回 Infinity。
 * @param {string} ch
 * @returns {number}
 */
export function rankOf(ch) {
  load();
  const value = table.rank.get(ch);
  return value === undefined ? Infinity : value;
}

/**
 * 这个字在诗集里出现过多少次。不在表里返回 0。
 * @param {string} ch
 * @returns {number}
 */
export function countOf(ch) {
  load();
  return table.count.get(ch) || 0;
}

/**
 * 诗集里是否出现过这个字。用来滤掉生僻字。
 * @param {string} ch
 * @returns {boolean}
 */
export function isKnown(ch) {
  load();
  return table.rank.has(ch);
}

/**
 * 字频表收了多少字。0 表示没有这份数据。
 * @returns {number}
 */
export function freqSize() {
  load();
  return table.size;
}
