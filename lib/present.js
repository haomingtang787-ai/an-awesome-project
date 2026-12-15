/**
 * 把一轮工具结果收成前端能直接画的两种样子。
 * 格律工具有成功结果时做成卡片；赏析和闲聊保持普通文本。
 * 陪改与润色的回合，卡片先出、建议后随（answerAfterCard）；
 * 用户明确要新作时，诗作先出、终检卡片后随（answerBeforeCard）。
 */

import { hanzi, hanziWithPunct } from "./text.js";
import { lookupChar } from "./pingshui.js";
import { analyzeAoJiu, analyzeChongzi, analyzeNianDui } from "./meter.js";

const METER_TOOLS = new Set(["getPingZe", "checkNianDui", "findAoJiu", "checkYun", "checkCiYun", "checkCiPu"]);
const SEARCH_TOOLS = new Set(["searchPoemLines", "searchPoemMeaning"]);

/**
 * @param {Array<{ name: string, ok?: boolean, result?: object }>} trace
 * @param {{ task?: "create" | "polish" | "check" | "auto" }} [options]
 * @returns {object}
 */
export function presentTurn(trace, { task = "auto" } = {}) {
  const result = buildTurn(trace);
  if (result.type === "meter") {
    if (task === "create") result.answerBeforeCard = true;
    if (task === "polish") result.answerAfterCard = true;
  }
  if (result.type === "search") result.answerAfterCard = true;
  return result;
}

/**
 * @param {Array<{ name: string, ok?: boolean, result?: object }>} trace
 * @returns {object}
 */
function buildTurn(trace) {
  const rows = Array.isArray(trace) ? trace : [];
  const meter = rows.filter(
    (item) => item && item.ok && item.result && METER_TOOLS.has(item.name),
  );
  if (!meter.length) {
    // 查词牌谱面：单看一格或几格，单独成卡。
    const cipu = rows.filter((item) => item && item.ok && item.result && item.name === "getCiPu").at(-1);
    if (cipu) return cipuCard(cipu.result);

    const search = rows
      .filter((item) => item && item.ok && item.result && SEARCH_TOOLS.has(item.name))
      .at(-1);
    if (search) return searchCard(search.name, search.result);
    return { type: "prose" };
  }

  const ci = meter.find((item) => item.name === "checkCiPu");
  if (ci) return ciCard(ci.result, meter);

  const lines = poemLines(meter);
  if (lines.length) return poemCard(lines, meter);

  const chars = meter.filter((item) => item.name === "getPingZe");
  if (chars.length) {
    return {
      type: "meter",
      variant: "chars",
      rows: chars.map((item) => charRow(item.result)),
    };
  }

  const yun = meter.find((item) => item.name === "checkYun" || item.name === "checkCiYun");
  if (yun) return { type: "meter", variant: "rhyme", yun: yunView(yun.result) };
  return { type: "prose" };
}

/**
 * 词牌谱面卡片。只列谱，不判平仄。
 * @param {object} result
 */
function cipuCard(result) {
  const data = result && typeof result === "object" ? result : {};
  if (!data.found || !data.matched) {
    return {
      type: "meter",
      variant: "cipu",
      matched: false,
      form: data.cipai || "",
      aliases: Array.isArray(data.aliases) ? data.aliases : [],
      forms: [],
      detail: data.detail || "词谱未收录。",
    };
  }
  const forms = (Array.isArray(data.forms) ? data.forms : []).map((form) => ({
    book: form.book || "",
    variant: form.variant || 1,
    length: form.length || 0,
    feetCount: form.feetCount || 0,
    feet: Array.isArray(form.feet) ? form.feet : [],
    example: form.example || "",
    lines: (Array.isArray(form.lines) ? form.lines : []).map((line) => ({
      line: line.line,
      pattern: line.pattern || "",
      length: line.length || 0,
      endsOnRhyme: Boolean(line.endsOnRhyme),
    })),
  }));
  return {
    type: "meter",
    variant: "cipu",
    matched: true,
    form: data.cipai || "",
    aliases: Array.isArray(data.aliases) ? data.aliases : [],
    sizes: Array.isArray(data.sizes) ? data.sizes : [],
    forms,
    detail: data.detail || "",
  };
}

/**
 * @param {string} name
 * @param {object} result
 */
function searchCard(name, result) {
  const data = result && typeof result === "object" ? result : {};
  return {
    type: "search",
    variant: name === "searchPoemMeaning" ? "meaning" : "exact",
    query: data.query || "",
    found: data.found !== false,
    approximate: Boolean(data.approximate),
    themes: Array.isArray(data.themes) ? data.themes : [],
    count: Number(data.count) || 0,
    items: (Array.isArray(data.items) ? data.items : []).map((item) => ({
      line: item.line || "",
      author: item.author || "",
      title: item.title || "",
      source: item.source || "",
      before: item.before || "",
      after: item.after || "",
      score: item.score ?? null,
      cues: Array.isArray(item.cues) ? item.cues : [],
      match: item.match || "line",
    })),
    detail: data.detail || "",
  };
}

/**
 * @param {object} result
 */
function ciCard(result, meter = []) {
  const data = result && typeof result === "object" ? result : {};
  if (!data.found || !data.matched) {
    return {
      type: "meter",
      variant: "ci",
      matched: false,
      form: data.cipai || "",
      detail: data.detail || "词谱未收录。",
    };
  }
  return {
    type: "meter",
    variant: "ci",
    matched: true,
    form: data.cipai ? `${data.cipai} · ${data.book} · 第${data.variant}格` : data.book,
    lines: (data.lines || []).map((line) => line.map((item) => ({
      ch: item.ch,
      punct: item.punct || "",
      tone: item.tone,
      title: item.title,
      ao: item.status === "bad",
      jiu: false,
    }))),
    latestLines: latestCiLines(meter),
    unknownChars: data.unknown || [],
    aoLabel: "朱色为不合谱",
    issues: data.issues || [],
    rhymeGroups: data.rhyme || [],
    detail: data.detail || "",
  };
}

/**
 * 取这一轮最先检查的那一版。陪改时模型会先查原稿、再验证候选改法，
 * 卡片应当停在原稿上，红字才对得上正文所说的问题。
 * @param {Array<{ name: string, result: object }>} meter
 * @returns {string[]}
 */
function linesFromResult(item) {
  const result = item?.result;
  // 优先取带标点的原句：卡片要显示句读，格律仍按汉字算。
  const lines = Array.isArray(result?.rawLines) && result.rawLines.length
    ? result.rawLines
    : result?.lines;
  if (Array.isArray(lines) && lines.some((line) => hanzi(line).length > 0)) {
    return lines.map((line) => String(line));
  }
  return [];
}

/**
 * 卡片展示的初检基准：取轨迹中第一条格律检查（findAoJiu/checkNianDui 中先出现者），
 * 并记下它在 meter 里的位置。后续改稿证据都以这条基准为准。
 * @param {Array<{ name: string, result: object }>} meter
 */
function poemBaseline(meter) {
  for (let index = 0; index < meter.length; index += 1) {
    const item = meter[index];
    if (!item || (item.name !== "findAoJiu" && item.name !== "checkNianDui")) continue;
    const lines = linesFromResult(item);
    if (lines.length) return { index, lines };
  }
  return { index: -1, lines: [] };
}

function poemLines(meter) {
  return poemBaseline(meter).lines;
}

/**
 * 同一首诗的句数与每句汉字数（标点不计）。
 * @param {string[]} lines
 */
function lineShape(lines) {
  return lines.map((line) => hanzi(line).length);
}

function hanziSequence(lines) {
  return lines.map((line) => hanzi(line).join("")).join("");
}

function sameShape(a, b) {
  if (a.length !== b.length || !a.length) return false;
  if (!a.every((count) => count > 0)) return false;
  return a.every((count, index) => count === b[index]);
}

/**
 * 取第一条展示检查之后、覆盖全篇且有实际改动的最后一条复核结果。
 * 半首、少句、字数变了的不认；与初检稿同文的复查（含另一工具对原稿的初检、
 * 末尾再查原稿）也不算终稿，必须有改稿证据。
 * 改稿证据还要求该复核工具在轨迹中此前出现过（同一工具对改稿的复核）：
 * 另一工具第一次出现时对原稿的初检不会被当成改稿终稿。
 * @param {Array<{ name: string, result: object }>} meter
 * @returns {string[]}
 */
function latestPoemLines(meter) {
  const baseline = poemBaseline(meter);
  if (baseline.index < 0 || !baseline.lines.length) return [];
  const expected = lineShape(baseline.lines);
  const original = hanziSequence(baseline.lines);
  for (let index = meter.length - 1; index > baseline.index; index -= 1) {
    const item = meter[index];
    if (!item || (item.name !== "findAoJiu" && item.name !== "checkNianDui")) continue;
    const toolSeenBefore = meter.slice(0, index).some((prev) => prev && prev.name === item.name);
    if (!toolSeenBefore) continue;
    const lines = linesFromResult(item);
    if (!sameShape(lineShape(lines), expected)) continue;
    if (hanziSequence(lines) === original) continue;
    return lines;
  }
  return [];
}

/**
 * 词卡检查结果里的谱句行转成字符串行（与 linesToText 兼容）。
 * @param {object} item
 * @returns {string[]}
 */
function ciLinesFromResult(item) {
  const rows = item?.result?.lines;
  if (!Array.isArray(rows) || !rows.length) return [];
  const lines = rows.map((row) => {
    if (Array.isArray(row)) {
      return row.map((cell) => (typeof cell === "string" ? cell : `${cell?.ch ?? ""}${cell?.punct ?? ""}`)).join("");
    }
    return String(row ?? "").trim();
  }).filter((line) => hanzi(line).length > 0);
  return lines;
}

/**
 * 词卡同样只在初检之后、整阕覆盖且内容确有改动的 checkCiPu 复核里取最后一条。
 * @param {Array<{ name: string, result: object }>} meter
 * @returns {string[]}
 */
function latestCiLines(meter) {
  const firstIndex = meter.findIndex((item) => item && item.name === "checkCiPu");
  if (firstIndex < 0) return [];
  const baseline = ciLinesFromResult(meter[firstIndex]);
  if (!baseline.length) return [];
  const expected = lineShape(baseline);
  const original = hanziSequence(baseline);
  for (let index = meter.length - 1; index > firstIndex; index -= 1) {
    const item = meter[index];
    if (!item || item.name !== "checkCiPu") continue;
    const toolSeenBefore = meter.slice(0, index).some((prev) => prev && prev.name === item.name);
    if (!toolSeenBefore) continue;
    const lines = ciLinesFromResult(item);
    if (!sameShape(lineShape(lines), expected)) continue;
    if (hanziSequence(lines) === original) continue;
    return lines;
  }
  return [];
}

/**
 * @param {string[]} lines
 * @param {Array<{ name: string, result: object }>} meter
 */
function poemCard(lines, meter) {
  const ao = analyzeAoJiu(lines);
  const pairs = analyzeNianDui(lines);
  const marks = aoMarks(ao);
  const yunCall = meter.find((item) => item.name === "checkYun");
  // 重字不必等模型来查，拿到句子就能算，直接放进卡片。
  const chongzi = analyzeChongzi(lines);

  return {
    type: "meter",
    variant: "poem",
    form: prettyForm(ao.form),
    rhymeDecision: ao.rhymeDecision,
    unknownChars: ao.unknownChars,
    chongzi,
    lines: ao.lines.map((line, lineIndex) => {
      // 标点挂在它前面的那个字上，跟着字一起走到前端。
      const puncts = Array.isArray(ao.puncts?.[lineIndex])
        ? ao.puncts[lineIndex]
        : hanziWithPunct(lines[lineIndex] ?? line).map((item) => item.punct);
      return hanzi(line).map((ch, index) => {
        const tone = toneOf(ch);
        const key = `${lineIndex + 1}:${index + 1}`;
        return {
          ch,
          punct: puncts[index] || "",
          tone: tone.label,
          title: tone.title,
          ao: marks.ao.has(key),
          jiu: marks.jiu.has(key),
        };
      });
    }),
    latestLines: latestPoemLines(meter),
    pairs: [...pairs.dui, ...pairs.nian].map((item) => ({
      kind: item.kind,
      upper: item.upper,
      lower: item.lower,
      upperChar: item.upperChar,
      lowerChar: item.lowerChar,
      result: item.result,
      detail: item.detail,
    })),
    issues: issueRows(ao),
    yun: yunCall ? yunView(yunCall.result) : null,
  };
}

/**
 * 拗字进朱色，救字只记位置，不标成拗。
 * 三平调的句尾三字都算拗。
 * @param {object} ao
 */
function aoMarks(ao) {
  const aoSet = new Set();
  const jiuSet = new Set();

  for (const item of ao.violations) {
    if (!item.position) continue;
    aoSet.add(`${item.line}:${item.position}`);
    // 三平调、三仄尾都是句尾三字连着出问题，三个字都标出来。
    if (item.kind === "三平调" || item.kind === "三仄尾") {
      aoSet.add(`${item.line}:${item.position + 1}`);
      aoSet.add(`${item.line}:${item.position + 2}`);
    }
    if (item.kind === "犯孤平") {
      const length = hanzi(ao.lines[item.line - 1] || "").length;
      aoSet.add(`${item.line}:${length >= 7 ? 5 : 3}`);
    }
  }
  for (const item of ao.rescues) {
    const [aoPos, jiuPos] = item.positions || [];
    if (aoPos) aoSet.add(`${item.line}:${aoPos}`);
    if (jiuPos) jiuSet.add(`${item.line}:${jiuPos}`);
  }
  return { ao: aoSet, jiu: jiuSet };
}

/**
 * @param {object} ao
 */
function issueRows(ao) {
  const rows = [];
  for (const item of ao.violations) {
    rows.push({
      line: item.line,
      position: item.position || "",
      kind: item.kind,
      detail: item.detail,
      // 三仄尾这类旧例从宽的拗，标成建议而不是硬伤。
      fault: item.kind !== "非近体句" && !item.soft,
      soft: Boolean(item.soft),
    });
  }
  for (const item of ao.rescues) {
    rows.push({
      line: item.line,
      position: (item.positions || []).join("、"),
      kind: item.kind,
      detail: item.detail,
      fault: false,
      soft: false,
    });
  }
  rows.sort((a, b) => a.line - b.line || String(a.position).localeCompare(String(b.position), "zh"));
  return rows;
}

/**
 * @param {object} result
 */
function charRow(result) {
  const readings = Array.isArray(result.readings) ? result.readings : [];
  const tones = [...new Set(readings.map((item) => item.tone).filter(Boolean))];
  const ci = (Array.isArray(result.ciYun) ? result.ciYun : [])
    .map((item) => `${item.rhyme}（${item.section}）`)
    .join("；");
  const detail = result.detail || [
    readings.map((item) => `${item.tone} · ${item.rhyme}`).join("；"),
    ci ? `词林正韵：${ci}` : "",
  ].filter(Boolean).join("；");
  return {
    character: result.character || "",
    found: Boolean(result.found),
    label: result.found ? result.tone || tones.join("/") || "未" : "未收",
    detail,
  };
}

/**
 * @param {object} result
 */
function yunView(result) {
  const rhyme = Array.isArray(result.rhyme) ? result.rhyme : [];
  return {
    book: result.book || "平水韵",
    sameRhyme: result.sameRhyme ?? null,
    compatible: result.compatible ?? null,
    uniformTone: result.uniformTone ?? null,
    rhyme,
    detail: result.detail || "",
    feet: (result.options || []).map((item) => ({
      char: item.char,
      rhymes: item.rhymes || [],
      tones: item.tones || [],
    })),
  };
}

/**
 * @param {string} ch
 */
function toneOf(ch) {
  const readings = lookupChar(ch);
  if (!readings.length) return { label: "未", title: "平水韵未收" };
  const tones = [...new Set(readings.map((item) => item.tone))];
  return {
    label: tones.join("/"),
    title: readings.map((item) => `${item.tone} · ${item.rhyme}`).join("；"),
  };
}

/**
 * @param {string} form
 */
function prettyForm(form) {
  let text = String(form).replace(/^5言/, "五言").replace(/^7言/, "七言");
  text = text.replace("不入韵", "·不入韵");
  text = text.replace(/·不入韵|入韵/g, (part) => (part === "入韵" ? "·入韵" : part));
  return text;
}
