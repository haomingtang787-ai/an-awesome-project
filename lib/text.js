/**
 * 诗句与检索词的共用整理。只去掉标点和空白，不改字。
 */

/**
 * 抽出汉字。平水韵与粘对都按字，不把标点算进位置。
 * @param {unknown} text
 * @returns {string[]}
 */
export function hanzi(text) {
  return [...String(text ?? "")].filter((ch) => /\p{Script=Han}/u.test(ch));
}

/**
 * 逐字取出汉字，并记下紧跟在每个字后面的标点。
 *
 * 格律按汉字算位置，标点不能进位置；但展示时要带上，否则卡片上的诗没有句读。
 * 每项的 punct 是「这个字之后、下一个汉字之前」的非汉字字符（已去掉空白）。
 * 句首的标点无处可挂，丢弃。
 *
 * @param {unknown} text
 * @returns {{ ch: string, punct: string }[]}
 */
export function hanziWithPunct(text) {
  /** @type {{ ch: string, punct: string }[]} */
  const out = [];
  let pending = "";
  const flush = () => {
    const tail = pending.replace(/\s+/g, "");
    pending = "";
    if (tail && out.length) out[out.length - 1].punct += tail;
  };
  for (const ch of [...String(text ?? "")]) {
    if (/\p{Script=Han}/u.test(ch)) {
      flush();
      out.push({ ch, punct: "" });
    } else {
      pending += ch;
    }
  }
  flush();
  return out;
}

/**
 * 把一段文字切成诗句，句末标点留在它所属的那一句后面。
 *
 * 早先按标点直接 split，标点本身就没了，卡片上的诗读起来没有句读。
 *
 * @param {unknown} text
 * @returns {string[]}
 */
export function splitVerse(text) {
  const out = [];
  for (const row of String(text ?? "").split(/[\r\n]+/)) {
    const parts = row.match(/[^，。！？；,.!?;]+[，。！？；,.!?;]*/g) || [];
    for (const part of parts) {
      const trimmed = part.trim();
      if (hanzi(trimmed).length) out.push(trimmed);
    }
  }
  return out;
}

/**
 * 作者、诗题、典故名的比对键。
 * @param {unknown} text
 * @returns {string}
 */
export function normKey(text) {
  return String(text ?? "")
    .replace(/[《》〈〉「」『』“”‘’"'·・\s，。！？、；：,.;!?()（）【】\-—]/g, "")
    .trim();
}
