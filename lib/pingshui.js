/**
 * 平水韵查询。字表在 data/pingshui.json，第一次调用时读入。
 * 声调只作「平」「仄」「入」。近体诗的粘对、拗救另把「入」当作仄。
 */

import { readFileSync } from "node:fs";
import { normKey } from "./text.js";
import { dataFile as resolveData } from "./paths.js";

const dataFile = resolveData("pingshui.json");

/** @type {{ groups: object[], names: Record<string, number[]>, alias: Record<string, string> } | null} */
let table = null;
/** @type {Map<string, object[]> | null} */
let byChar = null;

function load() {
  if (table) return;
  table = JSON.parse(readFileSync(dataFile, "utf8"));
  byChar = new Map();
  table.groups.forEach((group, index) => {
    for (const ch of group.chars) {
      const list = byChar.get(ch) || [];
      list.push({
        tone: group.tone,
        rhyme: group.id,
        section: group.section,
        name: group.name,
        index,
      });
      byChar.set(ch, list);
    }
  });
}

/**
 * 一个字在平水韵中的全部读音。没有则空数组。
 * @param {string} ch
 * @returns {{ tone: string, rhyme: string, section: string, name: string }[]}
 */
export function lookupChar(ch) {
  load();
  const direct = byChar.get(ch);
  if (direct) return direct.map(stripIndex);
  const simplified = table.alias[ch];
  if (simplified && byChar.has(simplified)) {
    return byChar.get(simplified).map(stripIndex);
  }
  return [];
}

/**
 * @param {object} reading
 */
function stripIndex(reading) {
  return {
    tone: reading.tone,
    rhyme: reading.rhyme,
    section: reading.section,
    name: reading.name,
  };
}

/**
 * 近体诗用的平仄。入声并入仄。多音则 options 里同时有「平」和「仄」。
 * @param {string} ch
 * @returns {{ readings: object[], options: string[], unknown: boolean }}
 */
export function meterOptions(ch) {
  const readings = lookupChar(ch);
  const options = new Set();
  for (const reading of readings) {
    options.add(reading.tone === "平" ? "平" : "仄");
  }
  return {
    readings,
    options: [...options],
    unknown: readings.length === 0,
  };
}

/**
 * 按韵部名称找韵部。同一简称可能对应多部。
 * @param {string} name
 * @returns {object[]}
 */
export function findGroups(name) {
  load();
  const key = normKey(name);
  const indexes = table.names[key] || [];
  return indexes.map((index) => table.groups[index]);
}

/** 声调归并：平声含上平、下平；仄声含上声、去声、入声。 */
const TONE_SECTIONS = {
  平声: ["上平", "下平"],
  仄声: ["上声", "去声", "入声"],
  上平: ["上平"],
  下平: ["下平"],
  上声: ["上声"],
  去声: ["去声"],
  入声: ["入声"],
};

/**
 * 按声调列出平水韵韵部。用于「上声有哪些韵部」「仄声韵部」这类问题。
 * @param {string} tone
 * @returns {object[]}
 */
export function groupsOfTone(tone) {
  load();
  const key = normKey(tone);
  const sections = TONE_SECTIONS[key];
  if (!sections) return [];
  return table.groups.filter((group) => sections.includes(group.section));
}

/**
 * 校验若干韵脚字是否同属一个平水韵韵部。
 *
 * 多音字先求各字韵部的交集，不预先假定读音。
 * 未收录的字不作判，如实写明。
 *
 * @param {string[]} rhymeChars
 * @returns {object}
 */
export function checkYunChars(rhymeChars) {
  const options = rhymeChars.map((ch) => ({
    char: ch,
    rhymes: lookupChar(ch).map((item) => item.rhyme),
  }));
  const unknown = options.filter((item) => item.rhymes.length === 0).map((item) => item.char);
  if (unknown.length) {
    return {
      rhymeChars,
      sameRhyme: null,
      rhyme: null,
      options,
      detail: `「${unknown.join("、")}」平水韵未收，不得编造韵部。`,
    };
  }

  let common = new Set(options[0].rhymes);
  for (const item of options.slice(1)) {
    common = new Set([...common].filter((rhyme) => item.rhymes.includes(rhyme)));
  }
  const rhyme = [...common];
  return {
    rhymeChars,
    sameRhyme: rhyme.length > 0,
    rhyme: rhyme.length ? rhyme : null,
    options,
    detail: rhyme.length
      ? `可以同入：${rhyme.join("、")}。`
      : "这些字没有共同的平水韵韵部。邻韵不算同部。",
  };
}
