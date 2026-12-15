/**
 * 换字候选：只做格律校验。
 *
 * 陪改时最费事的一步是：某字该平而用了仄，要找一个同韵同调、意思又接得上的字。
 *
 * 分工（这是本模块的设计前提）：
 *   - **该换什么字，交给模型**：要看整句整诗——承接、意象、情感、用典。
 *     单独一个字没有「近义」：字的意思只在语境里才成立。
 *     本地统计出来的相似度、共现强度、情感坐标都是伪精度——
 *     模型读诗要的是整体感受，给它一堆小数点后三位的分数只会误导它。
 *   - **合不合律，交给本地**：平仄、韵部、避重字必须精确，模型会算错。
 *
 * 所以本模块只有两种用法：
 *   1. 模型先按语境想出候选字，用 `candidates` 传进来，这里逐个校验格律。
 *   2. 模型实在想不出时，不带 `candidates` 调用，这里列出该韵部的字表——
 *      **只是韵书的收字清单，按诗集常用度排，不是推荐**。
 */

import { findGroups, groupsOfTone, lookupChar } from "./pingshui.js";
import { findCiGroups, ciGroupsOfTone, lookupCiChar } from "./cilin.js";
import { isKnown, rankOf, countOf, freqSize } from "./charfreq.js";
import { hanzi } from "./text.js";

/** 近体诗里入声作仄，所以要「仄」时入声字也算数。 */
const TONE_ALIASES = {
  平: ["平"],
  仄: ["仄", "入"],
  入: ["入"],
  上: ["仄"],
  去: ["仄"],
};

/**
 * 把用户写的声调收成韵书里实际的声调集合。
 * @param {unknown} value
 * @returns {string[]}
 */
function tonesOf(value) {
  const key = String(value ?? "").trim().replace(/声$/, "");
  if (!key) return [];
  return TONE_ALIASES[key] || TONE_ALIASES[key.slice(0, 1)] || [];
}

/**
 * 取出要扫描的韵部。指定韵部就只扫那一部，否则扫全部。
 * @param {string} rhymeName
 * @param {"pingshui" | "cilin"} book
 * @returns {object[]}
 */
function groupsFor(rhymeName, book) {
  const name = String(rhymeName ?? "").trim();
  if (book === "cilin") {
    const byName = name ? findCiGroups(name) : [];
    if (byName.length) return byName;
    if (!name) return ciGroupsOfTone("平声").concat(ciGroupsOfTone("仄声"), ciGroupsOfTone("入声"));
    return [];
  }
  const byName = name ? findGroups(name) : [];
  if (byName.length) return byName;
  // 平声 + 仄声已经是全部 106 部，仄声里含上声、去声、入声。
  if (!name) return groupsOfTone("平声").concat(groupsOfTone("仄声"));
  return [];
}

/**
 * 候选字在这部韵书里的格律信息。
 * @param {string} ch
 * @param {object[]} groups
 * @param {string[]} tones
 * @returns {{ tones: string[], rhymes: string[], ok: boolean }}
 */
function meterOf(ch, groups, tones) {
  const hitTones = new Set();
  const hitRhymes = new Set();
  for (const group of groups) {
    if (!group.chars.includes(ch)) continue;
    hitTones.add(group.tone);
    hitRhymes.add(group.id);
  }
  return {
    tones: [...hitTones],
    rhymes: [...hitRhymes],
    ok: tones.some((t) => hitTones.has(t)),
  };
}

/**
 * @param {object} args
 * @param {string} args.tone 需要的声调：平 / 仄 / 入。近体诗里入声算仄。
 * @param {string} [args.rhyme] 限定的韵部，如「下平十一尤」「第一部」。留空则不限韵部。
 * @param {string} [args.book] 「平水韵」（默认）或「词林正韵」。
 * @param {string|string[]} [args.candidates] 模型按语境想出的候选字。传了就逐个校验格律。
 * @param {string|string[]} [args.avoid] 诗里已有的字，避开以免重字。
 * @param {number} [args.limit] 不传 candidates 时字表最多几条，默认 30。
 * @param {boolean} [args.includeRare] 是否保留诗集里没出现过的生僻字，默认否。
 * @returns {object}
 */
export function suggestChars(args = {}) {
  const tones = tonesOf(args.tone);
  if (!tones.length) {
    throw new Error("suggestChars 需要 tone：填「平」「仄」或「入」。近体诗里入声算仄。");
  }

  const bookText = String(args.book ?? "").trim();
  const book = /词林|词韵/.test(bookText) ? "cilin" : "pingshui";
  const bookName = book === "cilin" ? "《词林正韵》" : "《平水韵》";
  const rhymeName = String(args.rhyme ?? "").trim();
  const groups = groupsFor(rhymeName, book);

  const base = {
    tone: String(args.tone ?? ""),
    rhyme: rhymeName,
    book: bookName,
  };

  if (!groups.length) {
    return {
      ...base,
      found: false,
      items: [],
      detail: book === "cilin"
        ? "《词林正韵》没有这个韵部。可填「第一部」到「第十九部」。"
        : "平水韵没有这个韵部。可填「下平十一尤」「上声三讲」这样的全名或简称。",
    };
  }

  const wanted = groups.filter((group) => tones.includes(group.tone));
  if (!wanted.length) {
    const have = [...new Set(groups.map((group) => group.tone))].join("、");
    return {
      ...base,
      found: false,
      items: [],
      detail: `${rhymeName || "这部韵书"}里没有${tones.join("/")}声，只有${have}声。`,
    };
  }

  const avoid = new Set(hanzi(Array.isArray(args.avoid) ? args.avoid.join("") : args.avoid));

  // ---------- 用法一：模型给了候选字，逐个校验 ----------
  const modelCands = hanzi(Array.isArray(args.candidates) ? args.candidates.join("") : args.candidates);
  if (modelCands.length) {
    const seen = new Set();
    const items = [];
    const rejected = [];

    for (const ch of modelCands) {
      if (seen.has(ch)) continue;
      seen.add(ch);

      if (avoid.has(ch)) {
        rejected.push({ char: ch, reason: "诗中已有这个字，换了会成重字。" });
        continue;
      }

      const meter = meterOf(ch, groups, tones);
      if (!meter.ok) {
        // 拒绝时把这个字在韵书里的实际读音一并给出，模型才知道差在哪、能不能调整。
        const readings = book === "cilin" ? lookupCiChar(ch) : lookupChar(ch);
        const actual = readings.length
          ? readings.map((r) => `${r.tone}声${r.name || r.rhyme || ""}`).join("、")
          : "";
        rejected.push({
          char: ch,
          reason: actual
            ? `是${actual}，不是${tones.join("/")}声${rhymeName ? `，也不在${rhymeName}` : ""}。`
            : `${bookName}不收这个字（可能是生僻字或别体）。`,
          readings: readings.map((r) => ({ tone: r.tone, rhyme: r.rhyme, name: r.name })),
        });
        continue;
      }

      items.push({
        char: ch,
        tones: meter.tones,
        rhymes: meter.rhymes,
        rank: rankOf(ch),
        count: countOf(ch),
      });
    }

    const where = rhymeName ? `${bookName}${rhymeName}` : bookName;
    return {
      ...base,
      found: items.length > 0,
      mode: "verify",
      items,
      rejected,
      detail: items.length
        ? `你提的 ${seen.size} 个字里，${items.length} 个合乎${where}的${tones.join("/")}声格律`
          + `${rejected.length ? `，${rejected.length} 个不合（已注明实际读音）` : ""}。`
          + "这里只校验格律——意思贴不贴、情感合不合，由你按整句整诗判断。"
        : `你提的 ${seen.size} 个字都不合${where}的${tones.join("/")}声格律。`
          + `${rejected.length ? `例如「${rejected[0].char}」${rejected[0].reason}` : ""}`
          + "两个办法：改用不带 rhyme 的调用（只看声调、放开韵部），"
          + "或换个思路想新的字（用 candidates 传回来再验）。",
    };
  }

  // ---------- 用法二：模型没给候选，列出该韵部的字表 ----------
  const limit = Math.min(60, Math.max(1, Number(args.limit) || 30));
  const includeRare = args.includeRare === true;
  const hasFreq = freqSize() > 0;

  /** @type {Map<string, { char: string, tones: Set<string>, rhymes: Set<string> }>} */
  const pool = new Map();
  for (const group of wanted) {
    for (const ch of group.chars) {
      if (avoid.has(ch)) continue;
      if (!includeRare && hasFreq && !isKnown(ch)) continue;
      const slot = pool.get(ch) || { char: ch, tones: new Set(), rhymes: new Set() };
      slot.tones.add(group.tone);
      slot.rhymes.add(group.id);
      pool.set(ch, slot);
    }
  }

  const total = pool.size;
  const items = [...pool.values()]
    .map((slot) => ({
      char: slot.char,
      tones: [...slot.tones],
      rhymes: [...slot.rhymes],
      rank: rankOf(slot.char),
      count: countOf(slot.char),
    }))
    .sort((a, b) => a.rank - b.rank || a.char.localeCompare(b.char, "zh"))
    .slice(0, limit);

  const where = rhymeName ? `${bookName}${rhymeName}` : bookName;
  return {
    ...base,
    found: items.length > 0,
    mode: "pool",
    total,
    items,
    detail: items.length
      ? `${where}里${tones.join("/")}声共 ${total} 字${total > items.length ? `，列出前 ${items.length} 个` : ""}。`
        + `${avoid.size ? "已避开诗中现有的字。" : ""}`
        + "这是韵书的收字清单，按诗集常用度排——**不是按意思排的**，"
        + "不能照搬。最好还是你自己按整句整诗想出候选字，用 candidates 传回来校验。"
      : avoid.size
        ? `${where}里合用的字都已在诗中，换个说法或放宽条件再试。`
        : `${where}里没有合用的字。`,
  };
}
