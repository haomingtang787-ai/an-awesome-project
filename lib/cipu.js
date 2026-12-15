/**
 * 词谱核对。数据在 data/cipu.json，来自 hulbji/couyun 整理的钦定词谱与龙榆生《唐宋词格律》。
 * 平仄用平水韵，入声作仄。谱里的「中」是可平可仄，不判错。
 */

import { readFileSync } from "node:fs";
import { hanzi, hanziWithPunct, normKey } from "./text.js";
import { lookupChar, meterOptions } from "./pingshui.js";
import { lookupCiChar } from "./cilin.js";
import { dataFile as resolveData } from "./paths.js";

const dataFile = resolveData("cipu.json");

const BOOKS = {
  qin: "钦定词谱",
  long: "龙榆生《唐宋词格律》",
};

/** @type {{ tunes: object[], byName: Map<string, number[]> } | null} */
let table = null;

function load() {
  if (table) return;
  const raw = JSON.parse(readFileSync(dataFile, "utf8"));
  const byName = new Map();
  raw.tunes.forEach((tune, index) => {
    for (const name of tune.names || []) {
      const key = normKey(name);
      if (!key) continue;
      const list = byName.get(key) || [];
      if (!list.includes(index)) list.push(index);
      byName.set(key, list);
    }
  });
  table = { tunes: raw.tunes, byName };
}

/**
 * @param {unknown} value
 * @returns {"" | "qin" | "long"}
 */
function bookKey(value) {
  const text = String(value ?? "").replace(/\s/g, "");
  if (!text) return "";
  if (/龙榆生|唐宋词格律|龙谱/.test(text)) return "long";
  if (/钦定|钦谱/.test(text)) return "qin";
  return "unknown";
}

const SYMBOLS = new Set(["平", "仄", "中"]);
const LINE_BREAKS = new Set(["句", "读", "叠"]);
const NOTE_3 = ["换平韵", "换仄韵"];
const NOTE_2 = ["换韵", "换叶", "叶韵"];
const NOTE_IGNORED = new Set(["叶", "重"]);

/**
 * 谱面 marks 里除了平仄中符号，还夹着「句」「读」「叠」「韵」「叶」「换平韵」等标注。
 * 这里把标注剥掉，按句读拆成逐句符号；同时记住每句「韵」之前那个平/仄是不是冗余声调标注
 * （如「中平中仄平平仄仄韵」末尾的仄是标注而非谱字，要结合例词字数才能判断）。
 *
 * @param {string} mark
 * @returns {{ symbols: string[], toneBeforeYun: boolean }[]}
 */
function rawPieces(mark) {
  const text = String(mark ?? "");
  /** @type {{ symbols: string[], toneBeforeYun: boolean }[]} */
  const rows = [];
  let cur = [];
  let toneBeforeYun = false;
  const flush = () => {
    if (cur.length) rows.push({ symbols: cur, toneBeforeYun });
    cur = [];
    toneBeforeYun = false;
  };
  for (let i = 0; i < text.length; ) {
    const rest = text.slice(i);
    if (NOTE_3.some((note) => rest.startsWith(note))) {
      i += 3;
      continue;
    }
    if (NOTE_2.some((note) => rest.startsWith(note))) {
      i += 2;
      continue;
    }
    const ch = text[i];
    if (SYMBOLS.has(ch)) {
      cur.push(ch);
      i += 1;
      continue;
    }
    if (LINE_BREAKS.has(ch)) {
      flush();
      i += 1;
      continue;
    }
    if (ch === "韵") {
      if (cur.length > 1 && (cur[cur.length - 1] === "平" || cur[cur.length - 1] === "仄")) {
        toneBeforeYun = true;
      }
      i += 1;
      continue;
    }
    if (NOTE_IGNORED.has(ch)) {
      i += 1;
      continue;
    }
    i += 1;
  }
  flush();
  return rows;
}

/**
 * 例词按句读切开后的每句字数。例词偶尔夹着非汉字（如「六ㄠ声里」的ㄠ），也要算进去。
 * @param {string} example
 * @returns {number[]}
 */
function exampleLineLengths(example) {
  return String(example ?? "")
    .split(/[，。！？、；：,.;!?]+/)
    .map((part) => part.replace(/\s+/g, ""))
    .filter(Boolean)
    .map((part) => [...part].length);
}

/** @type {WeakMap<object, string[][]>} */
const piecesCache = new WeakMap();

/**
 * 解析一格词谱的逐句平仄。谱面符号数与例词句数、字数对不上时退回纯标注剥离的结果；
 * 四格原始数据本身有缺损（见 test/cipu.test.mjs 的例外清单），不强行对齐。
 * @param {object} form
 * @returns {string[][]}
 */
function resolveForm(form) {
  const cached = piecesCache.get(form);
  if (cached) return cached;

  const rawRows = [];
  for (const mark of form.marks || []) rawRows.push(...rawPieces(mark));

  const expected = exampleLineLengths(form.example);
  let pieces = rawRows.map((row) => row.symbols);
  if (expected.length === rawRows.length) {
    const aligned = [];
    let ok = true;
    for (let i = 0; i < rawRows.length; i += 1) {
      const row = rawRows[i];
      const length = row.symbols.length;
      if (length === expected[i]) {
        aligned.push(row.symbols);
      } else if (length === expected[i] + 1 && row.toneBeforeYun) {
        aligned.push(row.symbols.slice(0, -1));
      } else {
        ok = false;
        break;
      }
    }
    if (ok && aligned.every((row) => row.length)) pieces = aligned;
  }

  const out = pieces.filter((row) => row.length);
  piecesCache.set(form, out);
  return out;
}

/**
 * 供数据不变量测试使用：返回一格词谱解析后的逐句平仄。
 * @param {object} form
 * @returns {string[][]}
 */
export function parseCipuFormPieces(form) {
  return resolveForm(form);
}

/**
 * 句读落在第几个字上（从 0 起），用来在字数相同的各格里选更接近的一格。
 * @param {string} text
 * @returns {Set<number>}
 */
function breakPositions(text) {
  const marks = new Set("，。！？、；：,.;!?:　 \n\r");
  const positions = new Set();
  let count = 0;
  let pending = false;
  for (const ch of String(text ?? "")) {
    if (marks.has(ch)) {
      if (!pending && count > 0) positions.add(count - 1);
      pending = true;
      continue;
    }
    if (/\p{Script=Han}/u.test(ch)) {
      count += 1;
      pending = false;
    }
  }
  return positions;
}

/**
 * @param {string} ch
 */
function toneLabel(ch) {
  const readings = lookupChar(ch);
  if (!readings.length) return { label: "未", title: "平水韵未收" };
  const tones = [...new Set(readings.map((item) => item.tone))];
  return {
    label: tones.join("/"),
    title: readings.map((item) => `${item.tone} · ${item.rhyme}`).join("；"),
  };
}

/**
 * @param {string[]} chars
 * @param {number[][]} groups
 */
function rhymeReport(chars, groups) {
  return (groups || []).map((positions, index) => {
    const feet = positions.map((pos) => {
      const at = Math.abs(pos);
      const ch = chars[at] || "";
      const readings = lookupChar(ch);
      const ciReadings = lookupCiChar(ch);
      return {
        char: ch,
        xie: pos < 0,
        rhymes: [...new Set(readings.map((item) => item.rhyme))],
        ciRhymes: [...new Set(ciReadings.map((item) => item.rhyme))],
      };
    });
    const known = feet.filter((item) => item.rhymes.length);
    let same = null;
    if (known.length >= 2) {
      let shared = new Set(known[0].rhymes);
      for (const item of known.slice(1)) {
        shared = new Set([...shared].filter((rhyme) => item.rhymes.includes(rhyme)));
      }
      same = shared.size > 0;
    }

    const knownCi = feet.filter((item) => item.ciRhymes.length);
    let sameCi = null;
    if (knownCi.length >= 2) {
      let shared = new Set(knownCi[0].ciRhymes);
      for (const item of knownCi.slice(1)) {
        shared = new Set([...shared].filter((rhyme) => item.ciRhymes.includes(rhyme)));
      }
      sameCi = shared.size > 0;
    }
    return { label: `第${index + 1}组`, feet, same, sameCi };
  });
}

/**
 * @param {object} form
 * @param {string[]} chars
 * @param {Set<number>} breaks
 */
function scoreForm(form, chars, breaks) {
  const pieces = resolveForm(form);
  const symbols = pieces.flat();
  const lengthDiff = Math.abs(symbols.length - chars.length);
  let bad = 0;
  let unknown = 0;
  if (lengthDiff === 0) {
    symbols.forEach((expect, index) => {
      if (expect === "中") return;
      const meter = meterOptions(chars[index]);
      if (meter.unknown) unknown += 1;
      else if (!meter.options.includes(expect)) bad += 1;
    });
  }
  let overlap = 0;
  if (lengthDiff === 0 && breaks.size) {
    let cursor = 0;
    for (const row of pieces) {
      cursor += row.length;
      if (breaks.has(cursor - 1)) overlap += 1;
    }
  }
  return { lengthDiff, bad, unknown, overlap, symbols, pieces };
}

/**
 * @param {object} tune
 * @param {string} book
 * @param {object} form
 * @param {number} variantIndex
 * @param {string[]} chars
 * @param {ReturnType<typeof scoreForm>} score
 * @param {string[]} [puncts] 与 chars 逐字对齐的标点
 */
function reportForm(tune, book, form, variantIndex, chars, score, puncts = []) {
  const lines = [];
  const issues = [];
  const unknown = [];
  let cursor = 0;
  score.pieces.forEach((row, lineIndex) => {
    const line = row.map((expect, offset) => {
      const ch = chars[cursor];
      const punct = puncts[cursor] || "";
      cursor += 1;
      const tone = toneLabel(ch);
      const meter = meterOptions(ch);
      let status = "ok";
      if (expect === "中") status = "free";
      else if (meter.unknown) status = "unknown";
      else if (!meter.options.includes(expect)) status = "bad";
      if (status === "unknown") unknown.push(ch);
      if (status === "bad") {
        issues.push({
          line: lineIndex + 1,
          position: offset + 1,
          ch,
          expect,
          actual: tone.label,
        });
      }
      const expectText = expect === "中" ? "可平可仄" : `宜${expect}`;
      return {
        ch,
        punct,
        tone: tone.label,
        expect,
        status,
        title: `${tone.title}。谱：${expectText}`,
      };
    });
    lines.push(line);
  });

  const name = tune.names[0];
  const bookName = BOOKS[book];
  const variant = variantIndex + 1;
  const head = `${bookName} · ${name} · 第${variant}格，共 ${chars.length} 字。`;
  const body = issues.length
    ? `有 ${issues.length} 处不合谱。`
    : unknown.length
      ? "已收字的平仄相合。未收字不作判。"
      : "平仄相合。";

  return {
    found: true,
    matched: true,
    cipai: name,
    book: bookName,
    variant,
    variantCount: (tune[book] || []).length,
    badCount: issues.length,
    unknownCount: unknown.length,
    marks: form.marks || [],
    example: form.example || "",
    lines,
    issues,
    unknown: [...new Set(unknown)],
    rhyme: rhymeReport(chars, form.groups),
    detail: `${head}${body}`,
    note: "声调依平水韵，入声作仄。谱中「中」为可平可仄。韵脚并列平水韵与《词林正韵》；词韵同部可通押，平仄混押须看词牌是否允许转韵。",
  };
}

/**
 * 查一个词牌的谱面：逐句平仄、字数、韵脚位置、例词。
 * 写词之前先看谱，不用先有一首词。
 *
 * @param {object} args
 * @param {string} args.cipai 词牌名，别名亦可
 * @param {string} [args.book] 钦定词谱 / 龙榆生。留空两部都列。
 * @param {number} [args.variant] 第几格。留空全部列出。
 * @returns {object}
 */
export function getCiPu(args = {}) {
  load();
  const cipai = String(args.cipai ?? "").trim();
  if (!cipai) throw new Error("getCiPu 需要词牌名。");

  const book = bookKey(args.book);
  if (book === "unknown") {
    return {
      found: false,
      matched: false,
      cipai,
      detail: "只收录两部词谱：钦定词谱，以及龙榆生《唐宋词格律》。请指定其中一部，或留空两部都列。",
    };
  }

  const ids = table.byName.get(normKey(cipai)) || [];
  if (!ids.length) {
    return {
      found: false,
      matched: false,
      cipai,
      detail: "词谱未收录此词牌。不得凭记忆编造格律。可换个常见别名再查。",
    };
  }

  const wantVariant = Number(args.variant);
  const onlyVariant = Number.isInteger(wantVariant) && wantVariant > 0;
  const books = book ? [book] : ["qin", "long"];
  /** @type {object[]} */
  const forms = [];
  let names = [];

  for (const id of ids) {
    const tune = table.tunes[id];
    if (!names.length) names = tune.names;
    for (const key of books) {
      (tune[key] || []).forEach((form, index) => {
        if (onlyVariant && index !== wantVariant - 1) return;
        forms.push(describeForm(tune, key, form, index));
      });
    }
  }

  if (!forms.length) {
    return {
      found: true,
      matched: false,
      cipai: names[0] || cipai,
      aliases: names,
      forms: [],
      detail: onlyVariant
        ? `没有第 ${wantVariant} 格。`
        : book === "long"
          ? `龙榆生《唐宋词格律》未收「${names[0] || cipai}」。`
          : "没有可列的词谱格式。",
    };
  }

  const sizes = [...new Set(forms.map((form) => form.length))].sort((a, b) => a - b);
  return {
    found: true,
    matched: true,
    cipai: names[0] || cipai,
    aliases: names,
    formCount: forms.length,
    sizes,
    forms,
    detail: `「${names[0] || cipai}」共 ${forms.length} 格${sizes.length > 1 ? `，${sizes.join(" 字、")} 字` : `，${sizes[0]} 字`}。谱中「中」为可平可仄，入声作仄。写好后用 checkCiPu 传全词复核。`,
  };
}

/**
 * 把一格词谱整理成可读的形状。
 * @param {object} tune
 * @param {string} book
 * @param {object} form
 * @param {number} index
 */
function describeForm(tune, book, form, index) {
  const pieces = resolveForm(form);
  const symbols = pieces.flat();
  const groups = form.groups || [];
  /** 韵脚位置在数据里是从 0 起的下标，负数表示协韵。 */
  const feet = groups.flat().map((pos) => ({ at: Math.abs(pos), xie: pos < 0 }));
  const footAt = new Set(feet.map((foot) => foot.at));

  let cursor = 0;
  const lines = pieces.map((row, lineIndex) => {
    const lastIndex = cursor + row.length - 1;
    const line = {
      line: lineIndex + 1,
      pattern: row.join(""),
      length: row.length,
      // 这一句的末字是不是韵脚。
      endsOnRhyme: footAt.has(lastIndex),
    };
    cursor += row.length;
    return line;
  });

  return {
    book: BOOKS[book],
    variant: index + 1,
    length: symbols.length,
    lines,
    pattern: pieces.map((row) => row.join("")).join(" / "),
    /** 韵脚落在全词第几个字（从 1 起）。 */
    feet: feet.map((foot) => ({ at: foot.at + 1, xie: foot.xie })),
    feetCount: feet.length,
    example: form.example || "",
  };
}

/**
 * 按钦定词谱或龙榆生《唐宋词格律》核对一首词。
 * @param {object} args
 * @param {string} args.cipai
 * @param {string} args.text
 * @param {string} [args.book]
 * @param {number} [args.variant]
 */
export function checkCi(args) {
  load();
  const cipai = String(args.cipai ?? "").trim();
  let text = String(args.text ?? "").trim();
  if (!cipai || !text) {
    throw new Error("checkCiPu 需要词牌名和词正文。");
  }

  const book = bookKey(args.book);
  if (book === "unknown") {
    return {
      found: false,
      matched: false,
      detail: "只收录两部词谱：钦定词谱，以及龙榆生《唐宋词格律》。请指定其中一部，或留空由程序自选。",
    };
  }

  const rows = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (rows.length > 1 && normKey(rows[0]) === normKey(cipai)) {
    text = rows.slice(1).join("\n");
  }
  const chars = hanzi(text);
  // 标点不进谱面位置，但要跟着字走到卡片上。
  const puncts = hanziWithPunct(text).map((item) => item.punct);
  if (!chars.length) {
    throw new Error("checkCiPu 的正文里没有汉字。");
  }

  const ids = table.byName.get(normKey(cipai)) || [];
  if (!ids.length) {
    return {
      found: false,
      matched: false,
      cipai,
      detail: "词谱未收录此词牌。不得凭记忆编造格律。",
    };
  }

  const variant = Number(args.variant);
  const wantVariant = Number.isInteger(variant) && variant > 0;
  const breaks = breakPositions(text);
  /** @type {object[]} */
  const pool = [];

  for (const id of ids) {
    const tune = table.tunes[id];
    const books = book ? [book] : ["qin", "long"];
    for (const key of books) {
      const forms = tune[key] || [];
      if (!forms.length) continue;
      forms.forEach((form, index) => {
        if (wantVariant && index !== variant - 1) return;
        pool.push({ tune, book: key, form, index });
      });
    }
  }

  if (!pool.length) {
    const tune = table.tunes[ids[0]];
    if (book === "long" && !(tune.long || []).length) {
      return {
        found: true,
        matched: false,
        cipai: tune.names[0],
        detail: `龙榆生《唐宋词格律》未收「${tune.names[0]}」。钦定词谱收有此调。`,
      };
    }
    return {
      found: true,
      matched: false,
      cipai: tune.names[0],
      detail: wantVariant ? `没有第 ${variant} 格。` : "没有可核对的词谱格式。",
    };
  }

  const ranked = pool.map((item) => ({
    ...item,
    score: scoreForm(item.form, chars, breaks),
  }));
  const fitting = ranked.filter((item) => item.score.lengthDiff === 0);
  if (!fitting.length) {
    const sizes = ranked.map((item) => `${BOOKS[item.book]}第${item.index + 1}格 ${item.score.symbols.length} 字`);
    return {
      found: true,
      matched: false,
      cipai: ranked[0].tune.names[0],
      detail: `来稿 ${chars.length} 字，与各格字数都不合，未判平仄。各格为：${sizes.join("、")}。`,
    };
  }

  fitting.sort((a, b) => {
    if (a.score.bad !== b.score.bad) return a.score.bad - b.score.bad;
    if (a.score.unknown !== b.score.unknown) return a.score.unknown - b.score.unknown;
    if (a.score.overlap !== b.score.overlap) return b.score.overlap - a.score.overlap;
    if (!book && a.book !== b.book) return a.book === "qin" ? -1 : 1;
    return a.index - b.index;
  });

  const best = fitting[0];
  return reportForm(best.tune, best.book, best.form, best.index, chars, best.score, puncts);
}
