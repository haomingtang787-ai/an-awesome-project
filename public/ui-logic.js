/**
 * 前端共用的纯逻辑：不碰 DOM，浏览器里由 app.js 引入，node:test 也能直接测。
 * 放这里的都是容易回归的规则：流式解析与失败收尾、诗笺编辑状态、最终稿挑选、
 * 词谱韵脚映射、上下文裁剪、搜索、文件导出与删除确认。
 */

export const MAX_CONVERSATIONS = 40;

/** 删除按钮的两步确认：第一次只记下，第二次同一目标且未过期才真删。 */
export const DELETE_CONFIRM_MS = 4000;

/**
 * 统一 SSE 行尾为 \n。末尾单独一个 \r 可能是跨块 CRLF 的前半，先留着等下一块。
 * 与 lib/http.js 的规则保持一致。
 * @param {string} buffer
 * @returns {string}
 */
export function normalizeSseLineEndings(buffer) {
  let pendingCr = false;
  let text = String(buffer ?? "");
  if (text.endsWith("\r")) {
    pendingCr = true;
    text = text.slice(0, -1);
  }
  text = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return pendingCr ? `${text}\r` : text;
}

/**
 * 解析一个 SSE 事件块。多行 data: 按 \n 合并后整体 JSON.parse；坏 JSON 或 [DONE] 返回 null。
 * @param {string} chunk
 * @returns {{ event: string, data: unknown } | null}
 */
export function parseSseChunk(chunk) {
  let event = "message";
  const dataLines = [];
  for (const raw of String(chunk ?? "").split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
      continue;
    }
    if (line.startsWith("data:")) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }
  const text = dataLines.join("\n").trim();
  if (!text || text === "[DONE]") return null;
  try {
    return { event, data: JSON.parse(text) };
  } catch {
    return null;
  }
}

/**
 * 增量 SSE 解码器：跨块的 \r\n、事件分隔和残余 buffer 都在这里处理。
 * @returns {{ push: (chunk: string) => Array<{ event: string, data: unknown }>, flush: () => Array<{ event: string, data: unknown }> }}
 */
export function createSseDecoder() {
  let buffer = "";
  const parseBlocks = (text) => {
    const events = [];
    for (const block of text.split("\n\n")) {
      if (!block.trim()) continue;
      const parsed = parseSseChunk(block);
      if (parsed) events.push(parsed);
    }
    return events;
  };
  return {
    push(chunk) {
      buffer += String(chunk ?? "");
      buffer = normalizeSseLineEndings(buffer);
      const parts = buffer.split("\n\n");
      buffer = parts.pop() || "";
      return parseBlocks(parts.join("\n\n"));
    },
    flush() {
      const rest = normalizeSseLineEndings(buffer).replace(/\r$/, "\n");
      buffer = "";
      return parseBlocks(rest);
    },
  };
}

/**
 * 流中断/失败后的收尾决定：只要已经流出非空正文就保留为助手消息并给中断提示，
 * 不撤回用户提问；只有 partial 为空才整轮回滚。
 * @param {{ stopped?: boolean, partial?: string, message?: string }} input
 * @returns {{ action: "keep" | "rollback", partial: string, notice: string, error: string }}
 */
export function resolveStreamFailure({ stopped = false, partial = "", message = "" } = {}) {
  const text = String(partial ?? "");
  const reason = String(message ?? "").trim() || "页面与本地服务失去联系。";
  if (text.trim()) {
    return {
      action: "keep",
      partial: text,
      notice: stopped
        ? "已停止。上面是停下之前写出来的部分。"
        : "回答中断。上面是已经写出来的部分。",
      error: stopped ? "" : reason,
    };
  }
  return {
    action: "rollback",
    partial: "",
    notice: "",
    error: stopped ? "已停止。" : reason,
  };
}

/**
 * 当前正在看的对话应显示哪条流式正文；切到别的对话时不串台，切回来还能接上。
 * @param {string} activeId
 * @param {{ convId?: string, liveText?: string } | null} request
 */
export function liveTextFor(activeId, request) {
  if (!request || request.convId !== activeId) return "";
  return String(request.liveText || "");
}

/**
 * 失败回填草稿前先确认用户还停在发起请求的那则对话，不能覆盖别的对话草稿。
 */
export function shouldBackfillDraft(activeId, requestConvId) {
  return Boolean(activeId) && activeId === requestConvId;
}

/**
 * 正在生成回答的对话不能删，免得结果和停止入口一起消失。
 */
export function canRemoveConversation({ id, inFlight, liveConvId }) {
  return !(inFlight && id === liveConvId);
}

/**
 * 对话新建上限：到达上限时明确提示，不静默截掉旧对话。
 */
export function canCreateConversation(conversations) {
  return (Array.isArray(conversations) ? conversations.length : 0) < MAX_CONVERSATIONS;
}

/**
 * 当前对话最近一轮用量；切到别的对话不该继续显示上一则的用量。
 */
export function usageForActive(conversations, activeId) {
  const list = Array.isArray(conversations) ? conversations : [];
  const current = list.find((item) => item?.id === activeId);
  return current?.usage || null;
}

/* ───────── 诗笺编辑状态 ───────── */

export function emptyNotebookEditor() {
  return { open: false, editingId: "", title: "", text: "" };
}

export function newNotebookDraft({ text = "", title = "" } = {}) {
  return { open: true, editingId: "", title: String(title || ""), text: String(text || "") };
}

export function editNotebookDraft(item) {
  const source = item && typeof item === "object" ? item : {};
  return {
    open: true,
    editingId: String(source.id || ""),
    title: String(source.title || ""),
    text: String(source.text || ""),
  };
}

/**
 * 保存诗笺。正在改哪条由显式 editor.editingId 决定，不再依赖 DOM dataset；
 * 取消/关闭/新建时把状态清掉，之后「存诗笺」就是新条目，不会覆盖上次编辑的旧作。
 * @param {Array<object>} notebook
 * @param {{ editingId?: string, title?: string, text?: string }} editor
 * @param {{ id?: string, savedAt?: number }} [options]
 */
export function saveNotebookEntry(notebook, editor, { id = "", savedAt = Date.now() } = {}) {
  const list = Array.isArray(notebook) ? notebook : [];
  const text = String(editor?.text ?? "").trim();
  const title = String(editor?.title ?? "").trim();
  if (!text) {
    return { ok: false, error: "先写上诗句。" };
  }
  const editingId = String(editor?.editingId || "");
  const next = [...list];
  if (editingId) {
    const index = next.findIndex((item) => item && item.id === editingId);
    if (index >= 0) {
      const updated = { ...next[index], title, text };
      next[index] = updated;
      return { ok: true, mode: "edit", item: updated, notebook: next, editor: emptyNotebookEditor() };
    }
  }
  const item = {
    id: String(id || `note-${savedAt}`),
    text,
    title,
    savedAt,
  };
  next.unshift(item);
  return { ok: true, mode: "create", item, notebook: next, editor: emptyNotebookEditor() };
}

/**
 * 本地日期 YYYY-MM-DD，不用 toISOString()，免得临近午夜时导出成 UTC 的前一天。
 * @param {Date} [date]
 */
export function localDateStamp(date = new Date()) {
  const value = date instanceof Date ? date : new Date(date);
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, "0");
  const day = String(value.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * @param {{ title?: string, date?: Date, single?: boolean }} [options]
 */
export function notebookExportFilename({ title = "", date = new Date(), single = false } = {}) {
  const stamp = localDateStamp(date);
  if (!single) return `诗笺-${stamp}.txt`;
  const safe = String(title || "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[\\/:*?"<>|\r\n]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24)
    .replace(/-+$/g, "");
  return safe ? `诗笺-${safe}-${stamp}.txt` : `诗笺-${stamp}.txt`;
}

/**
 * 导出内容的正文：单条直接给出，全部按空行分隔。
 * @param {Array<{ title?: string, text?: string }>} items
 */
export function notebookExportText(items) {
  const list = Array.isArray(items) ? items : [];
  return list
    .map((item) => (item?.title ? `《${item.title}》\n${item.text || ""}` : String(item?.text || "")))
    .join("\n\n");
}

/* ───────── 诗笺/最终稿识别 ───────── */

/**
 * 只有带诗卡/词卡（presentation.type === "meter" 且 variant 为 poem/ci 且有诗句）
 * 的回答才提供「存诗笺」；卡片原稿的句读形状是唯一权威。
 * 无卡自由文本（纯赏析、闲聊、检索、即使恰好是真实诗词）不猜是否成诗，直接返回 null。
 * 答文解析只做标签、块级引号、标题清理与按句读对齐，不设散文词表，也不做无卡启发式。
 */
const VERSE_CHAR_RE = /^[\p{Script=Han}，。、；：？！「」『』“”‘’…—·\s]+$/u;
const CLAUSE_SPLIT_RE = /[，。、；：？！]/;
const PUNCT_RE = /[，。、；：？！]/;
const QUOTE_PAIRS = [["「", "」"], ["『", "』"], ["“", "”"], ["‘", "’"]];
const OPEN_QUOTES = new Map(QUOTE_PAIRS);
const CLOSE_QUOTE_TO_OPEN = new Map(QUOTE_PAIRS.map(([open, close]) => [close, open]));

/**
 * 同行/整行引导语白名单：常见成稿与改写标签可带“如下”与中英文冒号。
 * 只剥开头的引导语，不碰词句自身的“人生如梦：一尊还酹江月。”。
 */
const VERSE_LABEL_WORDS = "修改稿|最终版|全诗|全词|全篇|定稿|改稿|新稿|改后|终稿|终版|成稿|诗稿|词稿|成诗|诗|词";
const VERSE_LABEL_RE = new RegExp(`^(?:${VERSE_LABEL_WORDS})(?:\\s*如下)?\\s*[:：]\\s*`, "u");
const VERSE_LABEL_ONLY_RE = new RegExp(
  `^(?:(?:${VERSE_LABEL_WORDS})(?:\\s*如下)?\\s*[:：]|(?:${VERSE_LABEL_WORDS})\\s*如下)\\s*$`,
  "u",
);
/** 标题标记行：《题》或“其一/其二……”；只做丢弃，不并入正文。 */
const TITLE_MARK_RE = /^(?:[《〈【][^》〉】]{1,24}[》〉】][。？！]?|其[一二三四五六七八九十百]+(?:\s*[:：、.．·]\s*[^，。？！；]{0,16})?)\s*$/u;

function hanziCount(text) {
  return (String(text || "").match(/\p{Script=Han}/gu) || []).length;
}

function lineClauseLengths(text) {
  return String(text)
    .split(CLAUSE_SPLIT_RE)
    .map((clause) => hanziCount(clause))
    .filter((count) => count > 0);
}

/**
 * 校验整块引号：允许一整对引号跨行包住整块，也允许每行各自成对外包。
 * 行内成对引号（如强调字）不当作整块包裹，原样留在文本里。
 * @param {string[]} lines
 * @returns {{ balanced: boolean, mode: "block" | "lines" | "" }}
 */
function blockQuoteState(lines) {
  const text = lines.join("\n");
  const stack = [];
  let balanced = true;
  let firstOpenPos = -1;
  let firstClosePos = -1;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (OPEN_QUOTES.has(ch)) {
      if (!stack.length && firstOpenPos < 0) firstOpenPos = index;
      stack.push(ch);
    } else if (CLOSE_QUOTE_TO_OPEN.has(ch)) {
      const open = CLOSE_QUOTE_TO_OPEN.get(ch);
      if (!stack.length || stack[stack.length - 1] !== open) {
        balanced = false;
        break;
      }
      stack.pop();
      if (!stack.length && firstOpenPos >= 0 && firstClosePos < 0) firstClosePos = index;
    }
  }
  if (stack.length) balanced = false;
  if (!balanced) return { balanced: false, mode: "" };

  const start = text.search(/\S/);
  let end = text.length - 1;
  while (end >= 0 && /\s/.test(text[end])) end -= 1;
  const blockWrapped = start >= 0
    && end > start
    && firstOpenPos === start
    && firstClosePos === end
    && OPEN_QUOTES.has(text[start]);
  if (blockWrapped) return { balanced: true, mode: "block" };

  let everyWrapped = lines.length > 0;
  for (const raw of lines) {
    const line = String(raw || "").trim();
    if (!line) {
      everyWrapped = false;
      break;
    }
    const open = line[0];
    const close = line[line.length - 1];
    if (!OPEN_QUOTES.has(open) || OPEN_QUOTES.get(open) !== close) {
      everyWrapped = false;
      break;
    }
    let depth = 0;
    for (let index = 0; index < line.length; index += 1) {
      const ch = line[index];
      if (OPEN_QUOTES.has(ch)) depth += 1;
      else if (CLOSE_QUOTE_TO_OPEN.has(ch)) {
        depth -= 1;
        if (depth < 0 || (depth === 0 && index < line.length - 1)) {
          everyWrapped = false;
          break;
        }
      }
    }
    if (!everyWrapped || depth !== 0) {
      everyWrapped = false;
      break;
    }
  }
  return { balanced: true, mode: everyWrapped ? "lines" : "" };
}

function stripBlockQuotes(lines, mode) {
  if (mode === "block") {
    const copy = lines.slice();
    copy[0] = copy[0].slice(1).trim();
    const last = copy.length - 1;
    copy[last] = copy[last].slice(0, -1).trim();
    return copy;
  }
  if (mode === "lines") {
    return lines.map((line) => line.slice(1, -1).trim());
  }
  return lines;
}

/**
 * 解析一行候选诗句：只剥行首标签，校验汉字/句读字符与句读形状；
 * 不因任何词语整行拒绝。
 * @param {string} line
 */
function parseVerseLine(line) {
  const raw = String(line || "").trim();
  if (!raw) return null;
  const labelMatch = raw.match(VERSE_LABEL_RE);
  const text = (labelMatch ? raw.slice(labelMatch[0].length) : raw).trim();
  if (!text) return null;
  if (!VERSE_CHAR_RE.test(text)) return null;
  if (/[：:]$/.test(text)) return null;
  if (!/\p{Script=Han}/u.test(text)) return null;
  const lengths = lineClauseLengths(text);
  if (!lengths.length) return null;
  return {
    text,
    lengths,
    clauseCount: lengths.length,
    total: lengths.reduce((sum, count) => sum + count, 0),
  };
}

function sameNumberArray(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => value === b[index]);
}

function isContiguousSlice(part, full) {
  if (!Array.isArray(part) || !Array.isArray(full)) return false;
  if (part.length < 2 || part.length > full.length) return false;
  for (let start = 0; start + part.length <= full.length; start += 1) {
    if (sameNumberArray(part, full.slice(start, start + part.length))) return true;
  }
  return false;
}

/**
 * 把一个连续行的块做成候选诗块。
 * - 块级引号不配平则丢弃；
 * - 整块外包引号/逐行引号剥离后再算句读；
 * - 首行短题只在“去掉它后剩余句读与卡片 target 完全一致”时剥离，
 *   因此《将进酒》首句“君不见”在 target 包含它时不会被误剥。
 */
function finalizeBlock(parsedLines, { target = null, afterBlank = false } = {}) {
  if (!parsedLines.length) return null;
  const quoteState = blockQuoteState(parsedLines.map((line) => line.text));
  if (!quoteState.balanced) return null;
  let lines = stripBlockQuotes(parsedLines.map((line) => line.text), quoteState.mode);
  if (!lines.length || lines.some((line) => !line)) return null;

  if (target && lines.length >= 2) {
    const first = lines[0];
    const firstLengths = lineClauseLengths(first);
    const firstHanzi = hanziCount(first);
    const shortTitle = !PUNCT_RE.test(first)
      && !/[「」『』“”‘’]/u.test(first)
      && firstLengths.length === 1
      && firstHanzi >= 2
      && firstHanzi <= 4;
    if (shortTitle) {
      const restLengths = lines.slice(1).flatMap((line) => lineClauseLengths(line));
      if (sameNumberArray(restLengths, target.clauseLengths)) {
        lines = lines.slice(1);
      }
    }
  }

  const clauseLengths = lines.flatMap((line) => lineClauseLengths(line));
  if (!clauseLengths.length) return null;
  const clauseCount = clauseLengths.length;
  const total = clauseLengths.reduce((sum, count) => sum + count, 0);
  const text = lines.join("\n");
  return {
    lines,
    text,
    clauseLengths,
    clauseCount,
    total,
    afterBlank,
    key: text.replace(/[^\p{Script=Han}]/gu, ""),
  };
}

/**
 * 把回答切成候选诗块：空行、非诗句行、整行标签、标题行都会切块。
 * 只在块构建阶段记录 afterBlank（空行直接分隔），不在解析层合并。
 * @param {string} text
 * @param {{ clauseLengths: number[], clauseCount: number, total: number } | null} target
 */
function verseBlocks(text, target) {
  const blocks = [];
  let current = [];
  let currentAfterBlank = false;
  let pendingBlank = false;
  let barrier = false;
  const flush = () => {
    if (!current.length) return;
    const block = finalizeBlock(current, { target, afterBlank: currentAfterBlank });
    current = [];
    currentAfterBlank = false;
    if (block) blocks.push(block);
    else barrier = true;
  };
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      flush();
      pendingBlank = true;
      continue;
    }
    if (VERSE_LABEL_ONLY_RE.test(line)) {
      flush();
      barrier = true;
      pendingBlank = false;
      continue;
    }
    if (TITLE_MARK_RE.test(line)) {
      flush();
      barrier = true;
      pendingBlank = false;
      continue;
    }
    const parsed = parseVerseLine(line);
    if (!parsed) {
      flush();
      barrier = true;
      pendingBlank = false;
      continue;
    }
    if (!current.length) {
      currentAfterBlank = pendingBlank && !barrier;
    }
    current.push(parsed);
    barrier = false;
    pendingBlank = false;
  }
  flush();
  return blocks;
}

/**
 * 卡片原稿的句读形状：按句读拆成句，记录每句汉字数与总字数。
 * @param {object} card
 */
function cardVerseShape(card) {
  const original = cardVerseText(card);
  if (!original) return null;
  const clauseLengths = [];
  for (const line of original.split(/\r?\n/)) {
    for (const count of lineClauseLengths(line)) clauseLengths.push(count);
  }
  const total = clauseLengths.reduce((sum, count) => sum + count, 0);
  if (!total) return null;
  return { clauseLengths, clauseCount: clauseLengths.length, total };
}

function blockMatchesTargetCount(block, target) {
  return Boolean(target) && block.total === target.total && block.clauseCount === target.clauseCount;
}

function blockMatchesTargetShape(block, target) {
  return Boolean(target) && sameNumberArray(block.clauseLengths, target.clauseLengths);
}

/**
 * 计入“不一致候选”的块：与 target 同形、是 target 连续切片且至少 2 句
 * （如末联引用）、或明显诗形（全 5/全 7 且至少 4 句）。
 * 行内引句评语、短评行等不在此列，不会触发 ambiguous。
 */
function isCandidateBlock(block, target) {
  if (!block || !target) return false;
  if (blockMatchesTargetShape(block, target)) return true;
  if (isContiguousSlice(block.clauseLengths, target.clauseLengths)) return true;
  if (block.clauseLengths.length < 4) return false;
  return block.clauseLengths.every((count) => count === 5)
    || block.clauseLengths.every((count) => count === 7);
}

function hasDistinctCandidate(all, target, selectedIndices, selectedBlock) {
  for (let index = 0; index < all.length; index += 1) {
    if (selectedIndices.has(index)) continue;
    const block = all[index];
    if (!isCandidateBlock(block, target)) continue;
    if (block.key !== selectedBlock.key) return true;
  }
  return false;
}

const PHRASE_SPLIT_RE = /[\r\n，。、；：？！]+/;

/** 按行与句读切成整句，只保留汉字用于与原稿比照延续性（不做语义判断）。 */
function versePhrases(text) {
  return String(text || "")
    .split(PHRASE_SPLIT_RE)
    .map((phrase) => phrase.replace(/[^\p{Script=Han}]/gu, ""))
    .filter(Boolean);
}

function buildReferenceBags(referenceTexts) {
  const bags = [];
  for (const text of referenceTexts || []) {
    const bag = new Map();
    for (const phrase of versePhrases(text)) bag.set(phrase, (bag.get(phrase) || 0) + 1);
    if (bag.size) bags.push(bag);
  }
  return bags;
}

/** 候选稿与参照稿（卡片原稿/复核稿）共有的整句汉字数。 */
function sharedPhraseHanzi(candidateText, referenceBag) {
  let score = 0;
  const used = new Map();
  for (const phrase of versePhrases(candidateText)) {
    const available = referenceBag.get(phrase) || 0;
    const count = (used.get(phrase) || 0) + 1;
    used.set(phrase, count);
    if (count <= available) score += hanziCount(phrase);
  }
  return score;
}

function scoreBlockAgainstReferences(block, referenceBags) {
  let best = 0;
  for (const bag of referenceBags) {
    const score = sharedPhraseHanzi(block.text, bag);
    if (score > best) best = score;
  }
  return best;
}

function scoreCandidates(candidates, referenceBags) {
  const scored = candidates.map((candidate) => ({
    ...candidate,
    score: scoreBlockAgainstReferences(candidate.block, referenceBags),
  }));
  let best = -1;
  for (const item of scored) if (item.score > best) best = item.score;
  const winners = scored.filter((item) => item.score === best);
  return { best, winners };
}

/** 同一汉字序列（block.key）视为同一稿，保留首次出现的候选与 indices。 */
function dedupeCandidates(candidates) {
  const seen = new Set();
  const unique = [];
  for (const candidate of candidates) {
    const key = candidate?.block?.key ?? "";
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  return unique;
}

/**
 * 在整体形状不等于 target 的块内扫描所有按行起点的精确窗口（允许窗口互相重叠）。
 * 每行句读长度先预计算；累计句数或总字数超过 target 立即 break。
 */
function allExactWindows(block, target) {
  const windows = [];
  if (!block || !target) return windows;
  const lineLengths = block.lines.map((line) => lineClauseLengths(line));
  for (let start = 0; start < lineLengths.length; start += 1) {
    const clauses = [];
    let total = 0;
    for (let end = start; end < lineLengths.length; end += 1) {
      for (const count of lineLengths[end]) {
        clauses.push(count);
        total += count;
      }
      if (clauses.length > target.clauseCount || total > target.total) break;
      if (sameNumberArray(clauses, target.clauseLengths)) {
        const lines = block.lines.slice(start, end + 1);
        const text = lines.join("\n");
        windows.push({
          block: {
            lines,
            text,
            clauseLengths: clauses.slice(),
            clauseCount: clauses.length,
            total,
            afterBlank: block.afterBlank,
            key: text.replace(/[^\p{Script=Han}]/gu, ""),
          },
          startLine: start,
          endLine: end,
        });
        break;
      }
    }
  }
  return windows;
}

/** 块首前缀胜出且其余候选只是同块重叠尾窗时，仍按多余内容提示；有独立同形窗则算歧义。 */
function isPrefixWithOnlyOverlappingWindows(selected, candidates) {
  if (!selected?.extraLines || selected.windowStart !== 0 || !Number.isInteger(selected.windowEnd)) return false;
  if (selected.indices?.size !== 1) return false;
  const selectedIndex = selected.indices.values().next().value;
  for (const other of candidates) {
    if (other === selected) continue;
    if (!other.extraLines || !Number.isInteger(other.windowStart)) return false;
    if (other.indices?.size !== 1 || other.indices.values().next().value !== selectedIndex) return false;
    if (other.windowStart > selected.windowEnd) return false;
  }
  return true;
}

/**
 * 词卡专用：在连续块区间内找空行分隔、且合并后句读与 target 完全一致的精确分片。
 * 只允许后一块 afterBlank 为真（中间没有非诗句/标签/标题屏障）的连续区间；
 * 增量累加并在超出 target 总量/句数时立即截止，只生成精确匹配。
 */
function findMergedMatches(all, target) {
  const matches = [];
  if (!target) return matches;
  for (let start = 0; start < all.length - 1; start += 1) {
    const first = all[start];
    if (first.total > target.total || first.clauseCount > target.clauseCount) continue;
    const lines = first.lines.slice();
    const clauseLengths = first.clauseLengths.slice();
    let total = first.total;
    let clauseCount = first.clauseCount;
    const textParts = [first.text];
    const keyParts = [first.key];
    for (let end = start + 1; end < all.length; end += 1) {
      const next = all[end];
      if (!next.afterBlank) break;
      total += next.total;
      clauseCount += next.clauseCount;
      if (total > target.total || clauseCount > target.clauseCount) break;
      for (const line of next.lines) lines.push(line);
      for (const count of next.clauseLengths) clauseLengths.push(count);
      textParts.push(next.text);
      keyParts.push(next.key);
      if (sameNumberArray(clauseLengths, target.clauseLengths)) {
        const indices = new Set();
        for (let index = start; index <= end; index += 1) indices.add(index);
        matches.push({
          block: {
            lines: lines.slice(),
            text: textParts.join("\n\n"),
            clauseLengths: clauseLengths.slice(),
            clauseCount,
            total,
            afterBlank: false,
            merged: true,
            key: keyParts.join(""),
          },
          indices,
          exact: true,
        });
        break;
      }
    }
  }
  return matches;
}

function matchedResult(block, needsConfirm, confirmReason, indices) {
  return {
    block,
    indices: indices || new Set(),
    matched: true,
    incomplete: false,
    ambiguous: false,
    needsConfirm,
    confirmReason: needsConfirm ? confirmReason : "",
  };
}

function ambiguousFallback() {
  return {
    block: null,
    indices: new Set(),
    matched: false,
    incomplete: false,
    ambiguous: true,
    needsConfirm: true,
    confirmReason: "ambiguous-blocks",
  };
}

function selectExactCandidate(candidates, all, target, referenceBags) {
  const unique = dedupeCandidates(candidates);
  if (!unique.length) return null;
  if (unique.length === 1) {
    const only = unique[0];
    const distinct = hasDistinctCandidate(all, target, only.indices, only.block);
    if (distinct) return matchedResult(only.block, true, "ambiguous-blocks", only.indices);
    if (only.extraLines) return matchedResult(only.block, true, "extra-lines", only.indices);
    if (scoreBlockAgainstReferences(only.block, referenceBags) <= 0) {
      return matchedResult(only.block, true, "different-verse", only.indices);
    }
    return matchedResult(only.block, false, "", only.indices);
  }
  const { best, winners } = scoreCandidates(unique, referenceBags);
  if (best <= 0) return ambiguousFallback();
  let selected = winners.length === 1 ? winners[0] : null;
  if (!selected) {
    const keyCounts = new Map();
    for (const candidate of candidates) {
      const key = candidate?.block?.key ?? "";
      keyCounts.set(key, (keyCounts.get(key) || 0) + 1);
    }
    const repeated = winners.filter((candidate) => keyCounts.get(candidate.block.key) > 1
      && isPrefixWithOnlyOverlappingWindows(candidate, unique));
    if (repeated.length === 1) selected = repeated[0];
  }
  if (!selected) return ambiguousFallback();
  const confirmReason = isPrefixWithOnlyOverlappingWindows(selected, unique)
    ? "extra-lines"
    : "ambiguous-blocks";
  return matchedResult(selected.block, true, confirmReason, selected.indices);
}

/**
 * 在候选诗块里按卡片 target 挑选：诗卡不合并空行块，词卡只在连续块区间内做精确合并。
 * 多个同形候选按与卡片原稿/复核稿的共有整句汉字数选延续性唯一最高者；
 * 无精确匹配时回落；只有存在相关诗块（切片/诗形/同字数句数）才记 incomplete。
 */
function pickVerseBlock(text, target, variant, referenceTexts = []) {
  const all = verseBlocks(text, target);
  if (!all.length) return null;
  const referenceBags = buildReferenceBags(referenceTexts);

  const exactCandidates = [];
  for (let index = 0; index < all.length; index += 1) {
    const block = all[index];
    if (blockMatchesTargetShape(block, target)) {
      exactCandidates.push({ block, indices: new Set([index]), extraLines: false });
      continue;
    }
    for (const window of allExactWindows(block, target)) {
      exactCandidates.push({
        block: window.block,
        indices: new Set([index]),
        extraLines: true,
        windowStart: window.startLine,
        windowEnd: window.endLine,
      });
    }
  }
  if (exactCandidates.length) {
    return selectExactCandidate(exactCandidates, all, target, referenceBags);
  }

  if (variant === "ci") {
    const merges = findMergedMatches(all, target);
    if (merges.length) {
      const mergeCandidates = merges.map((item) => ({
        block: item.block,
        indices: item.indices,
        extraLines: false,
      }));
      return selectExactCandidate(mergeCandidates, all, target, referenceBags);
    }
  }

  const countSingles = [];
  for (let index = 0; index < all.length; index += 1) {
    const block = all[index];
    if (blockMatchesTargetCount(block, target)) {
      countSingles.push({ block, indices: new Set([index]), extraLines: false });
    }
  }
  if (countSingles.length) {
    const uniqueCountSingles = dedupeCandidates(countSingles);
    if (uniqueCountSingles.length === 1) {
      const only = uniqueCountSingles[0];
      const distinct = hasDistinctCandidate(all, target, only.indices, only.block);
      return matchedResult(only.block, true, distinct ? "ambiguous-blocks" : "shape-mismatch", only.indices);
    }
    const { best, winners } = scoreCandidates(uniqueCountSingles, referenceBags);
    if (best <= 0 || winners.length !== 1) return ambiguousFallback();
    const selected = winners[0];
    return matchedResult(selected.block, true, "ambiguous-blocks", selected.indices);
  }

  const related = all.some((block) => isCandidateBlock(block, target) || blockMatchesTargetCount(block, target));
  return related ? { block: null, matched: false, incomplete: true, ambiguous: false, needsConfirm: true, confirmReason: "incomplete" } : null;
}

/**
 * @param {unknown} lines
 */
function linesToText(lines) {
  if (!Array.isArray(lines) || !lines.length) return "";
  return lines
    .map((line) => {
      if (Array.isArray(line)) {
        return line.map((item) => `${item?.ch ?? ""}${item?.punct ?? ""}`).join("");
      }
      return String(line ?? "").trim();
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * 从卡片里的诗句字段取文本。
 * @param {object} card
 */
export function cardVerseText(card) {
  if (!card || typeof card !== "object") return "";
  return linesToText(card.lines);
}

/**
 * 卡片可复制的文本：诗词卡给诗句，词谱卡给词牌与各格谱面。
 * @param {object} card
 */
export function cardCopyText(card) {
  if (!card || typeof card !== "object" || card.type !== "meter") return "";
  if (card.variant === "poem" || card.variant === "ci") {
    return cardVerseText(card);
  }
  if (card.variant === "cipu") {
    const name = String(card.form || "").trim();
    const forms = Array.isArray(card.forms) ? card.forms : [];
    if (!forms.length) return name;
    return forms.map((form) => {
      const view = layoutCipuForm(form);
      const header = [name || "词谱", view.title, view.meta].filter(Boolean).join(" · ");
      return [header, ...view.lines.map((line) => line.pattern)].filter(Boolean).join("\n");
    }).join("\n\n");
  }
  return String(card.detail || "");
}

/**
 * 消息的复制文本：有回答正文就复制正文，正文为空时退回卡片文本，
 * 本地查律/查谱卡片也能复制出有用内容。
 * @param {object} message
 */
export function copyTextForMessage(message) {
  const content = String(message?.content || "");
  if (content.trim()) return content;
  return cardCopyText(message?.presentation).trim();
}

function isNotebookCard(card) {
  return Boolean(
    card
    && card.type === "meter"
    && (card.variant === "poem" || card.variant === "ci")
    && Array.isArray(card.lines)
    && card.lines.length,
  );
}

/**
 * 一轮回答该把哪一版存进诗笺。
 * 只有带诗卡/词卡的回答才会返回结果；无卡（无 presentation、检索/词谱/韵部/字表等卡、
 * lines 为空）一律返回 null。有卡时以原稿句读形状为权威：单块精确匹配（诗稿前后紧邻余行取精确窗口）、
 * 词卡只在连续空行块区间内做精确合并；多个同形候选以卡片原稿/复核稿为参照选延续性最高者；
 * 再回落到最新整篇复核或初检稿。
 * @param {object} message
 * @returns {{ text: string, source: "answer" | "recheck" | "card", needsConfirm: boolean, confirmReason: string } | null}
 */
export function chooseNotebookVerse(message) {
  const card = message?.presentation;
  if (!isNotebookCard(card)) return null;
  const original = cardVerseText(card);
  if (!original) return null;
  if (message.local) {
    return { text: original, source: "card", needsConfirm: false, confirmReason: "" };
  }
  const target = cardVerseShape(card);
  if (!target) return null;
  const latest = linesToText(card.latestLines);
  const references = latest ? [original, latest] : [original];
  const picked = pickVerseBlock(String(message?.content || ""), target, card.variant, references);
  if (picked?.matched) {
    return {
      text: picked.block.text,
      source: "answer",
      needsConfirm: picked.needsConfirm,
      confirmReason: picked.needsConfirm ? picked.confirmReason : "",
    };
  }
  const ambiguous = Boolean(picked?.ambiguous);
  if (latest) {
    return {
      text: latest,
      source: "recheck",
      needsConfirm: ambiguous,
      confirmReason: ambiguous ? "ambiguous-blocks" : "",
    };
  }
  const needsConfirm = ambiguous || Boolean(card.answerAfterCard);
  return {
    // 回答里没有覆盖全篇的成诗：不预填残句，回落到基准稿并提醒核对。
    text: original,
    source: "card",
    needsConfirm,
    confirmReason: needsConfirm
      ? (ambiguous ? "ambiguous-blocks" : (picked?.incomplete ? "incomplete" : "no-final"))
      : "",
  };
}

/* ───────── 词谱韵脚与折叠 ───────── */

/**
 * 把一格词谱摊成可渲染的数据：按全词汉字序号（从 1 起，标点不占位）把每个韵脚
 * 映射到具体某句某字，哪怕韵脚在句中也能标出来，并按谱字区分平/仄韵。
 * @param {object} form
 */
export function layoutCipuForm(form) {
  const source = form && typeof form === "object" ? form : {};
  const linesInput = Array.isArray(source.lines) ? source.lines : [];
  const feetInput = Array.isArray(source.feet) ? source.feet : [];
  const footAt = new Map();
  for (const foot of feetInput) {
    const at = Number(foot?.at);
    if (Number.isFinite(at)) footAt.set(at, foot);
  }

  let cursor = 0;
  const feet = [];
  const lines = linesInput.map((line, lineIndex) => {
    const pattern = String(line?.pattern || "");
    const chars = [];
    for (const ch of pattern) {
      cursor += 1;
      const foot = footAt.get(cursor);
      let footInfo = null;
      if (foot) {
        const tone = ch === "平" ? "平" : ch === "仄" ? "仄" : "中";
        const toneLabel = tone === "平" ? "平韵" : tone === "仄" ? "仄韵" : "韵脚";
        footInfo = {
          at: cursor,
          xie: Boolean(foot.xie),
          tone,
          toneLabel,
          order: feet.length + 1,
        };
        feet.push({
          ...footInfo,
          line: line?.line ?? lineIndex + 1,
          index: chars.length + 1,
          ch,
        });
      }
      chars.push({ ch, foot: footInfo });
    }
    return {
      line: line?.line ?? lineIndex + 1,
      pattern,
      chars,
      endsOnRhyme: Boolean(line?.endsOnRhyme),
    };
  });

  const toneCounts = {
    level: feet.filter((foot) => foot.tone === "平").length,
    oblique: feet.filter((foot) => foot.tone === "仄").length,
    unknown: feet.filter((foot) => foot.tone === "中").length,
  };
  const toneParts = [
    toneCounts.level ? `平韵 ${toneCounts.level}` : "",
    toneCounts.oblique ? `仄韵 ${toneCounts.oblique}` : "",
    toneCounts.unknown ? `韵脚 ${toneCounts.unknown}` : "",
  ].filter(Boolean);
  const length = Number(source.length) > 0 ? Number(source.length) : cursor;
  const feetCount = Number(source.feetCount) > 0 ? Number(source.feetCount) : feet.length;
  const book = String(source.book || "");
  const variant = Number(source.variant) > 0 ? Number(source.variant) : 1;
  return {
    book,
    variant,
    length,
    feetCount,
    title: book ? `${book} · 第${variant}格` : `第${variant}格`,
    meta: `${length} 字 · ${feetCount} 个韵脚${toneParts.length ? `（${toneParts.join("、")}）` : ""}`,
    example: typeof source.example === "string" ? source.example : "",
    toneCounts,
    lines,
    feet,
  };
}

/**
 * 多格词谱：默认只展开第一格，其余折叠，先看字数与韵脚数量再决定看哪格。
 * @param {object[]} forms
 */
export function cipuFormViews(forms) {
  const list = Array.isArray(forms) ? forms : [];
  return list.map((form, index) => ({
    ...layoutCipuForm(form),
    index,
    collapsed: index > 0,
  }));
}

/* ───────── 改一下 / 重新生成的上下文裁剪 ───────── */

/**
 * @param {Array<object>} list
 * @param {(item: object) => boolean} predicate
 */
function lastIndexWhere(list, predicate) {
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (predicate(list[index])) return index;
  }
  return -1;
}

/**
 * 只把 agentHistory 裁到与消息列表里最后一条真实用户提问对应处；
 * 本地查律消息不进上下文，也不能拿它去误裁上一轮真实上下文。
 * @param {Array<object>} messages
 * @param {Array<object>} agentHistory
 */
function trimToUser(messages, agentHistory, { requireAssistantLast = false } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) return null;
  const last = list[list.length - 1];
  if (requireAssistantLast && (!last || last.role !== "assistant" || last.local)) return null;
  const index = lastIndexWhere(list, (item) => item?.role === "user");
  if (index < 0) return null;
  const user = list[index];
  if (user.local) return null;
  const text = String(user.content || "");
  const history = Array.isArray(agentHistory) ? agentHistory : [];
  const historyIndex = lastIndexWhere(history, (item) => item?.role === "user");
  const historyMatched = historyIndex >= 0 && String(history[historyIndex]?.content || "") === text;
  return {
    text,
    index,
    historyIndex,
    historyMatched,
    messages: list.slice(0, index),
    agentHistory: historyMatched ? history.slice(0, historyIndex) : history,
  };
}

export function trimForEdit(messages, agentHistory) {
  return trimToUser(messages, agentHistory);
}

export function trimForRegenerate(messages, agentHistory) {
  return trimToUser(messages, agentHistory, { requireAssistantLast: true });
}

/* ───────── 侧栏搜索 ───────── */

function cardSearchText(card) {
  if (!card || typeof card !== "object") return "";
  const parts = [];
  if (card.form) parts.push(String(card.form));
  const lines = cardVerseText(card);
  if (lines) parts.push(lines);
  if (Array.isArray(card.forms)) {
    for (const form of card.forms) {
      if (!form || typeof form !== "object") continue;
      parts.push(`${form.book || ""} 第${form.variant || 1}格`);
      if (form.example) parts.push(String(form.example));
      if (Array.isArray(form.lines)) {
        parts.push(form.lines.map((line) => String(line?.pattern || "")).join(" "));
      }
    }
  }
  if (card.variant === "cipu" && card.detail) parts.push(String(card.detail));
  return parts.join(" ");
}

export function conversationSearchText(conversation) {
  const source = conversation && typeof conversation === "object" ? conversation : {};
  const parts = [String(source.title || "")];
  for (const message of Array.isArray(source.messages) ? source.messages : []) {
    if (!message) continue;
    parts.push(String(message.content || ""));
    if (message.presentation) parts.push(cardSearchText(message.presentation));
  }
  return parts.join("\n").toLowerCase();
}

export function conversationMatchesFilter(conversation, filter) {
  const needle = String(filter ?? "").trim().toLowerCase();
  if (!needle) return true;
  return conversationSearchText(conversation).includes(needle);
}

/* ───────── 本地查律与陪改入口 ───────── */

export function buildPolishPrompt(verse, { kind = "poem" } = {}) {
  const text = String(verse || "").trim();
  if (!text) return "";
  const noun = kind === "ci" ? "这首词" : "这首诗";
  return `先帮我查${noun}的平仄、粘对、拗救和韵脚，再陪我逐处改到合律，尽量保留原意。\n${text}`;
}

export function buildCipuPrompt(card) {
  const form = String(card?.form || "").trim() || "这个词牌";
  const first = Array.isArray(card?.forms) ? card.forms[0] : null;
  const meta = first
    ? `（${first.book || "词谱"} · 第${first.variant || 1}格 · ${first.length || "?"} 字）`
    : "";
  return `我想照着${form}${meta}的谱面填一首词：先帮我看清句读、平仄和韵脚，再陪我逐句推敲到合谱。`;
}

/* ───────── 服务未就绪/出错时的提示 ───────── */

/**
 * @param {{ ok?: boolean, status?: number, data?: object }} result
 * @returns {string} 需要显示时返回提示文字；正常就绪返回空串
 */
export function readyBannerText({ ok = true, status = 200, data = null } = {}) {
  const payload = data && typeof data === "object" ? data : {};
  if (!ok) {
    if (status === 401) {
      const reason = String(payload.error || "缺少访问令牌").replace(/[。.]$/, "");
      return `本地服务拒绝了请求：${reason}。请用启动时带 ?t= 的完整地址打开，或重新打开桌面窗。`;
    }
    return `本地服务返回错误（HTTP ${status || "未知"}）：${payload.error || "请稍后再试。"}`;
  }
  if (!payload.ready) return "接口还没配好。点这里填写 DeepSeek 密钥。";
  return "";
}

/* ───────── 删除二次确认 ───────── */

/**
 * @param {{ key: string, at: number } | null} armed
 * @param {string} key
 * @param {number} now
 * @param {number} [ttl]
 */
export function armDelete(armed, key, now, ttl = DELETE_CONFIRM_MS) {
  if (armed && armed.key === key && now - armed.at <= ttl) {
    return { action: "confirm", armed: null };
  }
  return { action: "arm", armed: { key, at: now } };
}

/* ───────── 弹窗 Tab 循环 ───────── */

/**
 * @param {number} count
 * @param {number} currentIndex
 * @param {boolean} shiftKey
 */
export function nextFocusIndex(count, currentIndex, shiftKey) {
  if (!Number.isFinite(count) || count <= 0) return -1;
  if (shiftKey) {
    if (currentIndex <= 0) return count - 1;
    return Math.min(currentIndex - 1, count - 1);
  }
  if (currentIndex < 0 || currentIndex >= count - 1) return 0;
  return currentIndex + 1;
}
