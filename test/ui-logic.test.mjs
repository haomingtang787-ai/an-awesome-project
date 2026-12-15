/**
 * 前端纯逻辑回归测试：SSE 解码、流失败收尾、诗笺编辑与导出、最终稿挑选、
 * 词谱韵脚映射与折叠、上下文裁剪、侧栏搜索、删除确认与焦点循环。
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { checkCi, getCiPu } from "../lib/cipu.js";
import { analyzeAoJiu, analyzeNianDui } from "../lib/meter.js";
import { presentTurn } from "../lib/present.js";
import * as uiLogic from "../public/ui-logic.js";
import {
  MAX_CONVERSATIONS,
  armDelete,
  buildCipuPrompt,
  buildPolishPrompt,
  canCreateConversation,
  canRemoveConversation,
  cardCopyText,
  cardVerseText,
  chooseNotebookVerse,
  cipuFormViews,
  copyTextForMessage,
  conversationMatchesFilter,
  createSseDecoder,
  editNotebookDraft,
  emptyNotebookEditor,
  layoutCipuForm,
  liveTextFor,
  localDateStamp,
  newNotebookDraft,
  nextFocusIndex,
  notebookExportFilename,
  notebookExportText,
  normalizeSseLineEndings,
  parseSseChunk,
  readyBannerText,
  resolveStreamFailure,
  saveNotebookEntry,
  shouldBackfillDraft,
  trimForEdit,
  trimForRegenerate,
  usageForActive,
} from "../public/ui-logic.js";

/* ───────── 代码 P2-6：SSE 解码 ───────── */

test("SSE：CRLF 与跨块行尾能正常拆事件", () => {
  const decoder = createSseDecoder();
  assert.deepEqual(
    decoder.push('event: delta\r\ndata: {"text":"夜'),
    [],
    "半帧先留在 buffer 里",
  );
  const events = decoder.push('雨"}\r\n\r\nevent: done\r\ndata: {"answer":"夜雨"}\r\n\r\n');
  assert.deepEqual(events, [
    { event: "delta", data: { text: "夜雨" } },
    { event: "done", data: { answer: "夜雨" } },
  ]);

  const split = createSseDecoder();
  assert.deepEqual(split.push('data: {"a":1}\r\n\r'), [], "单独的 \\r 可能是跨块 CRLF 前半");
  assert.deepEqual(split.push("\n"), [{ event: "message", data: { a: 1 } }]);
});

test("SSE：多行 data 合并，坏 JSON 与 [DONE] 不抛错", () => {
  const decoder = createSseDecoder();
  const multi = decoder.push('event: done\ndata: {"answer":\ndata: "你好"}\n\n');
  assert.deepEqual(multi, [{ event: "done", data: { answer: "你好" } }]);
  assert.deepEqual(decoder.push("data: {这不是 JSON}\n\n"), []);
  assert.deepEqual(decoder.push("data: [DONE]\n\n"), []);
  assert.equal(parseSseChunk("data: {坏"), null);
  assert.equal(normalizeSseLineEndings("a\r\nb\rc\r"), "a\nb\nc\r");
});

test("SSE：尾部没带空行的残余帧在 flush 时补出", () => {
  const decoder = createSseDecoder();
  assert.deepEqual(decoder.push('event: delta\ndata: {"text":"尾句"}'), []);
  assert.deepEqual(decoder.flush(), [{ event: "delta", data: { text: "尾句" } }]);
  assert.deepEqual(decoder.flush(), [], "flush 后不重复给帧");
});

/* ───────── 代码 P1-2：中断时保留半成品 ───────── */

test("流失败：非用户停止但已有半成品时保留，不撤回提问", () => {
  const kept = resolveStreamFailure({ stopped: false, partial: "第一句还没写完", message: "网络断开了。" });
  assert.equal(kept.action, "keep");
  assert.equal(kept.partial, "第一句还没写完");
  assert.match(kept.notice, /中断/);
  assert.equal(kept.error, "网络断开了。");
});

test("流失败：没收到 done 就断流，liveText 非空也保留", () => {
  const kept = resolveStreamFailure({
    stopped: false,
    partial: "夜雨打窗急，孤灯照",
    message: "这次没有得到回答。",
  });
  assert.equal(kept.action, "keep");
  assert.equal(kept.partial, "夜雨打窗急，孤灯照");
  assert.match(kept.notice, /已经写出来的部分/);
});

test("流失败：用户停止且有半成品保留并标已停止；半成品为空才回滚", () => {
  const stoppedKept = resolveStreamFailure({ stopped: true, partial: "写了一半" });
  assert.equal(stoppedKept.action, "keep");
  assert.match(stoppedKept.notice, /已停止/);
  assert.equal(stoppedKept.error, "");

  const stoppedEmpty = resolveStreamFailure({ stopped: true, partial: "" });
  assert.equal(stoppedEmpty.action, "rollback");
  assert.equal(stoppedEmpty.error, "已停止。");

  const failedEmpty = resolveStreamFailure({ stopped: false, partial: "  ", message: "HTTP 500" });
  assert.equal(failedEmpty.action, "rollback");
  assert.equal(failedEmpty.error, "HTTP 500");
});

/* ───────── 产品 P1-1：流式状态与切换 ───────── */

test("流式状态：切到别的对话不显示 A 的实时正文，切回 A 仍在", () => {
  const request = { convId: "A", liveText: "夜雨打窗急" };
  assert.equal(liveTextFor("B", request), "");
  assert.equal(liveTextFor("A", request), "夜雨打窗急");
  assert.equal(liveTextFor("A", null), "");
});

test("流式状态：错误只回填发起请求的对话；生成中的对话不能删除", () => {
  assert.equal(shouldBackfillDraft("B", "A"), false);
  assert.equal(shouldBackfillDraft("A", "A"), true);
  assert.equal(shouldBackfillDraft(null, "A"), false);

  assert.equal(canRemoveConversation({ id: "A", inFlight: true, liveConvId: "A" }), false);
  assert.equal(canRemoveConversation({ id: "B", inFlight: true, liveConvId: "A" }), true);
  assert.equal(canRemoveConversation({ id: "A", inFlight: false, liveConvId: "A" }), true);
});

/* ───────── 产品 P1-5：对话上限与删除确认 ───────── */

test("对话上限：满 40 条时不再允许新建，也不再静默截掉旧对话", () => {
  assert.equal(MAX_CONVERSATIONS, 40);
  assert.equal(canCreateConversation(Array.from({ length: 39 }, (_, i) => ({ id: String(i) }))), true);
  assert.equal(canCreateConversation(Array.from({ length: 40 }, (_, i) => ({ id: String(i) }))), false);
  assert.equal(canCreateConversation([]), true);
});

test("删除二次确认：第一次只准备，同目标限时内第二次才确认，过期或换目标重新准备", () => {
  const first = armDelete(null, "conv:a", 1000);
  assert.equal(first.action, "arm");
  assert.deepEqual(first.armed, { key: "conv:a", at: 1000 });

  const second = armDelete(first.armed, "conv:a", 2500);
  assert.equal(second.action, "confirm");
  assert.equal(second.armed, null);

  const expired = armDelete(first.armed, "conv:a", 1000 + 4001);
  assert.equal(expired.action, "arm");

  const other = armDelete(first.armed, "conv:b", 1200);
  assert.equal(other.action, "arm");
  assert.equal(other.armed.key, "conv:b");
});

/* ───────── 产品 P2-1：用量按对话隔离 ───────── */

test("用量提示：只看当前对话自己的上一轮用量，新对话不继承别的对话", () => {
  const conversations = [
    { id: "a", usage: { total_tokens: 120 } },
    { id: "b" },
  ];
  assert.deepEqual(usageForActive(conversations, "a"), { total_tokens: 120 });
  assert.equal(usageForActive(conversations, "b"), null);
  assert.equal(usageForActive(conversations, "missing"), null);
});

/* ───────── 产品 P0-2 / P0-3 / P2-5：诗笺状态、导出 ───────── */

test("诗笺：改到一半点取消或关闭弹窗，之后存诗笺只新增一条，旧条不被覆盖", () => {
  const original = { id: "old-1", title: "旧题", text: "旧诗一句，旧诗二句。", savedAt: 100 };
  const notebook = [original];

  for (const close of ["cancel", "close"]) {
    let editor = editNotebookDraft(original);
    assert.equal(editor.editingId, "old-1");
    // 点取消或直接关弹窗，清掉编辑状态；即使输入框里还留着上次编辑的文字也不该算在改旧条。
    editor = emptyNotebookEditor();
    assert.equal(editor.editingId, "");
    assert.equal(editor.open, false);

    editor = newNotebookDraft({ text: "夜雨打窗急，孤灯照客愁。\n家书久未至，梦里到江楼。", title: "新题" });
    const saved = saveNotebookEntry(notebook, editor, { id: `new-${close}`, savedAt: 200 });
    assert.equal(saved.ok, true);
    assert.equal(saved.mode, "create", `${close} 后应新建而非改旧条`);
    assert.equal(saved.notebook.length, 2);
    assert.equal(saved.notebook.find((item) => item.id === "old-1").text, original.text);
    assert.equal(saved.notebook.find((item) => item.id === "old-1").title, original.title);
    assert.equal(saved.notebook[0].text, editor.text);
    assert.equal(saved.editor.open, false);
    assert.equal(saved.editor.editingId, "");
  }
});

test("诗笺：明确点「改」再存才更新指定条目，题目一并回写", () => {
  const notebook = [
    { id: "old-1", title: "旧题", text: "旧诗", savedAt: 100 },
    { id: "other", title: "", text: "另一首", savedAt: 90 },
  ];
  let editor = editNotebookDraft(notebook[0]);
  editor = { ...editor, title: "新题", text: "改后的诗" };
  const saved = saveNotebookEntry(notebook, editor, { id: "unused", savedAt: 300 });
  assert.equal(saved.ok, true);
  assert.equal(saved.mode, "edit");
  assert.equal(saved.notebook.find((item) => item.id === "old-1").title, "新题");
  assert.equal(saved.notebook.find((item) => item.id === "old-1").text, "改后的诗");
  assert.equal(saved.notebook.find((item) => item.id === "other").text, "另一首");
  assert.equal(saved.editor.editingId, "");
});

test("诗笺：空正文拒绝保存", () => {
  const result = saveNotebookEntry([], newNotebookDraft({ text: "   " }), { id: "x" });
  assert.equal(result.ok, false);
  assert.match(result.error, /诗句/);
});

test("诗笺导出：用本地日期，单条带题目，全部按空行分开", () => {
  const date = new Date(2026, 0, 2, 0, 30);
  assert.equal(localDateStamp(date), "2026-01-02");
  assert.equal(notebookExportFilename({ date }), "诗笺-2026-01-02.txt");
  assert.equal(
    notebookExportFilename({ title: "秋夜/听雨", date, single: true }),
    "诗笺-秋夜-听雨-2026-01-02.txt",
  );
  assert.equal(notebookExportFilename({ title: "", date, single: true }), "诗笺-2026-01-02.txt");
  assert.equal(
    notebookExportText([
      { title: "秋夜", text: "夜雨打窗急。" },
      { title: "", text: "白日依山尽。" },
    ]),
    "《秋夜》\n夜雨打窗急。\n\n白日依山尽。",
  );
});

/* ───────── 产品 P0-4：最终稿存诗笺 ───────── */

const ORIGINAL = ["夜雨打窗急", "孤灯照客愁", "家书久未至", "梦里到江楼"];
const CANDIDATE = ["夜雨打窗急", "孤灯照客愁", "家书久难至", "梦里到江楼"];
const YUN = {
  rhymeChars: ["愁", "楼"],
  sameRhyme: true,
  rhyme: ["下平十一尤"],
  options: [
    { char: "愁", rhymes: ["下平十一尤"] },
    { char: "楼", rhymes: ["下平十一尤"] },
  ],
  detail: "可以同入：下平十一尤。",
};

function polishTrace() {
  return [
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
    { name: "checkYun", ok: true, result: YUN },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(CANDIDATE) },
  ];
}

test("卡片仍显示初检原稿，同时保留最后一次复核的终稿版本", () => {
  const card = presentTurn(polishTrace(), { task: "polish" });
  const cardText = card.lines.map((line) => line.map((item) => item.ch).join("")).join("/");
  assert.equal(cardText, ORIGINAL.join("/"));
  assert.deepEqual(card.latestLines, CANDIDATE);
});

test("陪改存诗笺：优先取回答里的最终成诗，而不是卡片上的初检原稿", () => {
  const card = presentTurn(polishTrace(), { task: "polish" });
  const message = {
    role: "assistant",
    content: "改稿如下：\n\n夜雨打窗急，孤灯照客愁。\n家书久难至，梦里到江楼。\n\n第三句换字后合律。",
    presentation: card,
  };
  const chosen = chooseNotebookVerse(message);
  assert.ok(chosen);
  assert.equal(chosen.source, "answer");
  assert.equal(chosen.needsConfirm, false);
  assert.equal(chosen.text, "夜雨打窗急，孤灯照客愁。\n家书久难至，梦里到江楼。");
  assert.ok(!chosen.text.includes("家书久未至"));
});

test("陪改存诗笺：回答里挑不出成诗时，用最后一次完整复核版本", () => {
  const card = presentTurn(polishTrace(), { task: "polish" });
  const chosen = chooseNotebookVerse({
    role: "assistant",
    content: "已把第三句的「未」改成「难」，格律复核通过。",
    presentation: card,
  });
  assert.ok(chosen);
  assert.equal(chosen.source, "recheck");
  assert.equal(chosen.needsConfirm, false);
  assert.match(chosen.text, /家书久难至/);
  assert.ok(!chosen.text.includes("家书久未至"));
});

test("陪改存诗笺：初检稿之外没有可靠终稿时只预填编辑器让用户确认，不静默当终稿", () => {
  const card = presentTurn(
    [
      { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
      { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
    ],
    { task: "polish" },
  );
  assert.deepEqual(card.latestLines, [], "只有初检时 latestLines 就是空的，不靠测试注入");
  const chosen = chooseNotebookVerse({
    role: "assistant",
    content: "第三句还可以再推敲，不妨想想别的字。",
    presentation: card,
  });
  assert.ok(chosen);
  assert.equal(chosen.needsConfirm, true);
  assert.equal(chosen.source, "card");
  assert.equal(chosen.confirmReason, "no-final");
  assert.match(chosen.text, /家书久未至/);
});

test("陪改存诗笺：半首复核不算终稿，初检稿仍需用户确认", () => {
  const card = presentTurn(
    [
      { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
      { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
      { name: "findAoJiu", ok: true, result: analyzeAoJiu(CANDIDATE.slice(0, 2)) },
    ],
    { task: "polish" },
  );
  assert.deepEqual(card.latestLines, []);
  const chosen = chooseNotebookVerse({
    role: "assistant",
    content: "只复核了后两句，第三句再琢磨。",
    presentation: card,
  });
  assert.ok(chosen);
  assert.equal(chosen.source, "card");
  assert.equal(chosen.needsConfirm, true);
  assert.match(chosen.text, /家书久未至/);
});

test("陪改存诗笺：全篇复核作终稿，后面的半首复核不覆盖，也不误用回答残句", () => {
  const card = presentTurn(
    [
      ...polishTrace(),
      { name: "findAoJiu", ok: true, result: analyzeAoJiu(CANDIDATE.slice(0, 2)) },
    ],
    { task: "polish" },
  );
  assert.deepEqual(card.latestLines, CANDIDATE);
  const chosen = chooseNotebookVerse({
    role: "assistant",
    content: "格律已复核通过，改动都在上面。",
    presentation: card,
  });
  assert.ok(chosen);
  assert.equal(chosen.source, "recheck");
  assert.equal(chosen.needsConfirm, false);
  assert.match(chosen.text, /家书久难至/);
  assert.ok(!chosen.text.includes("家书久未至"));
});

test("陪改存诗笺：全篇定稿后附末联引用时取全篇，不把最后一块当终稿", () => {
  const card = presentTurn(polishTrace(), { task: "polish" });
  const content = [
    "定稿：",
    "夜雨打窗急，孤灯照客愁。",
    "家书久难至，梦里到江楼。",
    "",
    "末联最好：",
    "家书久难至，",
    "梦里到江楼。",
  ].join("\n");
  const full = "夜雨打窗急，孤灯照客愁。\n家书久难至，梦里到江楼。";
  const chosen = chooseNotebookVerse({ role: "assistant", content, presentation: card });
  assert.ok(chosen);
  assert.equal(chosen.source, "answer");
  assert.equal(chosen.needsConfirm, true, "多个不一致的诗块应提示核对");
  assert.equal(chosen.confirmReason, "ambiguous-blocks");
  assert.equal(chosen.text, full);
  assert.ok(!chosen.text.startsWith("家书久难至"));
});

test("陪改存诗笺：回答只引末联残句时回落到初检稿并提示核对", () => {
  const card = presentTurn(
    [
      { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
      { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
    ],
    { task: "polish" },
  );
  const chosen = chooseNotebookVerse({
    role: "assistant",
    content: "改稿如下：\n\n家书久难至，\n梦里到江楼。",
    presentation: card,
  });
  assert.ok(chosen);
  assert.equal(chosen.source, "card");
  assert.equal(chosen.needsConfirm, true);
  assert.equal(chosen.confirmReason, "incomplete");
  assert.match(chosen.text, /家书久未至/);
  assert.ok(!chosen.text.includes("家书久难至"), "不把残句当成终稿预填");
});

const CI_TEXT = "箫声咽，秦娥梦断秦楼月。秦楼月，年年柳色，灞陵伤别。乐游原上清秋节，咸阳古道音尘绝。音尘绝，西风残照，汉家陵阙。";
const CI_REVISED = CI_TEXT.replace("清秋节", "清秋夜");

test("陪改存诗笺：词卡初检后整阕复核作终稿，只有初检时需确认", () => {
  const original = checkCi({ cipai: "忆秦娥", text: CI_TEXT });
  const revised = checkCi({ cipai: "忆秦娥", text: CI_REVISED });
  const initial = presentTurn([{ name: "checkCiPu", ok: true, result: original }], { task: "polish" });
  assert.deepEqual(initial.latestLines, []);
  const noFinal = chooseNotebookVerse({
    role: "assistant",
    content: "先看这几处，再斟酌。",
    presentation: initial,
  });
  assert.ok(noFinal);
  assert.equal(noFinal.source, "card");
  assert.equal(noFinal.needsConfirm, true);
  assert.match(noFinal.text, /清秋节/);

  const card = presentTurn(
    [
      { name: "checkCiPu", ok: true, result: original },
      { name: "checkCiPu", ok: true, result: revised },
    ],
    { task: "polish" },
  );
  assert.equal(card.latestLines.length, 10);
  const chosen = chooseNotebookVerse({
    role: "assistant",
    content: "格律已复核通过，改动都在上面。",
    presentation: card,
  });
  assert.ok(chosen);
  assert.equal(chosen.source, "recheck");
  assert.equal(chosen.needsConfirm, false);
  assert.match(chosen.text, /乐游原上清秋夜/);
  assert.ok(!chosen.text.includes("清秋节"));
});

test("陪改存诗笺：词卡单行整阕回答也能识别为完整终稿", () => {
  const original = checkCi({ cipai: "忆秦娥", text: CI_TEXT });
  const card = presentTurn([{ name: "checkCiPu", ok: true, result: original }], { task: "polish" });
  const chosen = chooseNotebookVerse({
    role: "assistant",
    content: CI_REVISED,
    presentation: card,
  });
  assert.ok(chosen);
  assert.equal(chosen.source, "answer");
  assert.equal(chosen.needsConfirm, false);
  assert.equal(chosen.text, CI_REVISED);
});

test("陪改存诗笺：词卡逐句分行整阕回答可识别；只引末两句不静默保存残句", () => {
  const original = checkCi({ cipai: "忆秦娥", text: CI_TEXT });
  const card = presentTurn([{ name: "checkCiPu", ok: true, result: original }], { task: "polish" });
  const multiline = [
    "箫声咽，",
    "秦娥梦断秦楼月。",
    "秦楼月，",
    "年年柳色，",
    "灞陵伤别。",
    "乐游原上清秋夜，",
    "咸阳古道音尘绝。",
    "音尘绝，",
    "西风残照，",
    "汉家陵阙。",
  ].join("\n");
  const full = chooseNotebookVerse({ role: "assistant", content: multiline, presentation: card });
  assert.ok(full);
  assert.equal(full.source, "answer");
  assert.equal(full.needsConfirm, false);
  assert.match(full.text, /乐游原上清秋夜/);

  const excerpt = chooseNotebookVerse({
    role: "assistant",
    content: "改稿如下：\n\n西风残照，\n汉家陵阙。",
    presentation: card,
  });
  assert.ok(excerpt);
  assert.equal(excerpt.source, "card");
  assert.equal(excerpt.needsConfirm, true);
  assert.ok(excerpt.text.startsWith("箫声咽"));
  assert.ok(!excerpt.text.startsWith("西风残照"), "不把末两句残句静默当终稿");
});

test("陪改存诗笺：反向工具顺序的初检不当终稿，半首改稿与末尾原稿复查不覆盖全篇", () => {
  const aoFirst = presentTurn([
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
  ], { task: "polish" });
  assert.deepEqual(aoFirst.latestLines, []);
  const noFinal = chooseNotebookVerse({
    role: "assistant",
    content: "第三句还可以再推敲，不妨想想别的字。",
    presentation: aoFirst,
  });
  assert.ok(noFinal);
  assert.equal(noFinal.source, "card");
  assert.equal(noFinal.needsConfirm, true);
  assert.equal(noFinal.confirmReason, "no-final");
  assert.match(noFinal.text, /家书久未至/);

  const halfOnly = presentTurn([
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(CANDIDATE.slice(0, 2)) },
  ], { task: "polish" });
  assert.deepEqual(halfOnly.latestLines, []);
  const halfChosen = chooseNotebookVerse({
    role: "assistant",
    content: "第三句已换成「难」，前两句复核合律。",
    presentation: halfOnly,
  });
  assert.ok(halfChosen);
  assert.equal(halfChosen.source, "card");
  assert.equal(halfChosen.needsConfirm, true);
  assert.equal(halfChosen.confirmReason, "no-final");
  assert.match(halfChosen.text, /家书久未至/);
  assert.ok(!halfChosen.text.includes("家书久难至"), "半首改稿不能当终稿预填");

  const trailingOriginal = presentTurn([
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(CANDIDATE) },
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
  ], { task: "polish" });
  assert.deepEqual(trailingOriginal.latestLines, CANDIDATE);
  const recheckChosen = chooseNotebookVerse({
    role: "assistant",
    content: "格律已复核通过，改动都在上面。",
    presentation: trailingOriginal,
  });
  assert.ok(recheckChosen);
  assert.equal(recheckChosen.source, "recheck");
  assert.equal(recheckChosen.needsConfirm, false);
  assert.equal(recheckChosen.confirmReason, "");
  assert.match(recheckChosen.text, /家书久难至/);
  assert.ok(!recheckChosen.text.includes("家书久未至"));
});

test("陪改存诗笺：反向轨迹以首条格律检查为基准，另一工具首次初检不算改稿终稿", () => {
  const card = presentTurn([
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(CANDIDATE) },
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
  ], { task: "polish" });
  assert.deepEqual(card.latestLines, []);
  const chosen = chooseNotebookVerse({
    role: "assistant",
    content: "第三句还可以再推敲，不妨想想别的字。",
    presentation: card,
  });
  assert.ok(chosen);
  assert.equal(chosen.source, "card");
  assert.equal(chosen.needsConfirm, true);
  assert.equal(chosen.confirmReason, "no-final");
  assert.match(chosen.text, /家书久难至/);
  assert.ok(!chosen.text.includes("家书久未至"), "不静默把旧稿当改稿终稿");
});

test("陪改存诗笺：词卡连续原稿检查不算终稿，整阕改稿后再查原稿仍取改稿", () => {
  const original = checkCi({ cipai: "忆秦娥", text: CI_TEXT });
  const revised = checkCi({ cipai: "忆秦娥", text: CI_REVISED });
  const repeated = presentTurn([
    { name: "checkCiPu", ok: true, result: original },
    { name: "checkCiPu", ok: true, result: original },
  ], { task: "polish" });
  assert.deepEqual(repeated.latestLines, []);
  const noFinal = chooseNotebookVerse({
    role: "assistant",
    content: "先看这几处，再斟酌。",
    presentation: repeated,
  });
  assert.ok(noFinal);
  assert.equal(noFinal.source, "card");
  assert.equal(noFinal.needsConfirm, true);
  assert.equal(noFinal.confirmReason, "no-final");
  assert.match(noFinal.text, /清秋节/);

  const trailing = presentTurn([
    { name: "checkCiPu", ok: true, result: original },
    { name: "checkCiPu", ok: true, result: revised },
    { name: "checkCiPu", ok: true, result: original },
  ], { task: "polish" });
  assert.equal(trailing.latestLines.length, 10);
  assert.ok(trailing.latestLines.some((line) => line.includes("清秋夜")));
  const chosen = chooseNotebookVerse({
    role: "assistant",
    content: "格律已复核通过，改动都在上面。",
    presentation: trailing,
  });
  assert.ok(chosen);
  assert.equal(chosen.source, "recheck");
  assert.equal(chosen.needsConfirm, false);
  assert.match(chosen.text, /乐游原上清秋夜/);
  assert.ok(!chosen.text.includes("清秋节"));
});

const FULL_REVISED_POEM = "夜雨打窗急，孤灯照客愁。\n家书久难至，梦里到江楼。";

// 构造带目标句读形状的卡片（只用到 chooseNotebookVerse 依赖的 meter 卡片字段）。
function cardFromVerse(text, variant = "poem") {
  return {
    type: "meter",
    variant,
    lines: String(text).split(/\r?\n/).filter(Boolean),
    latestLines: [],
    answerAfterCard: true,
  };
}

test("答文提取：不再导出 extractVerse 与 PROSE_CUE_RE", () => {
  assert.equal("extractVerse" in uiLogic, false);
  assert.equal("PROSE_CUE_RE" in uiLogic, false);
});

test("无卡一律不给存诗笺：纯品鉴、表 A 30 条与 D3 5 条", () => {
  const appreciations = [
    "这首小诗写夜雨孤灯，意境清幽。前两句以声衬静，后两句转入思乡，情味悠长。",
    "从炼字看，「急」字写雨势，「愁」字点客心；末句以梦收束，含不尽之意。",
    "这首诗意境清幽，语言凝练。",
    "你好，有什么可以帮你？",
    "前两句写景，后两句抒情，情景交融。",
    "全诗语言清新，意境优美，读来朗朗上口。",
    "这首诗的妙处：前两句写景，后两句抒情。",
    "上阕写景，下阕抒情。\n情景交融，非常动人。",
    "以上供参考。",
    "已改第三句。",
    "请核对。",
  ];
  const tableA = [
    "可以呀，没问题！", "别着急，慢慢来。", "放心吧，没事的。", "不客气，应该的。", "没问题，交给我。",
    "这个问题，我想了很久？", "你吃饭了吗，要不要一起？", "这道题好难，你能帮我看看吗？",
    "有点累，晚上想早点休息。", "好困啊，现在就想睡觉了。",
    "别急，慢慢来，总会有办法。", "没关系，慢慢来，下次再努力。", "先吃饭，再洗澡，然后早点睡。",
    "等一下，我马上过去，你先开门。", "记得按时吃饭，别熬夜，早点休息。",
    "周末去爬山\n顺便看风景", "等下一起吃饭吗\n我请客去那家店",
    "下午三点开会，讨论方案。\n晚上还要加班，写完报告。",
    "周末阳光正好，适合出门。\n要不要一起去公园，散散步。",
    "画面感很强，节奏明快。\n结尾有点突然，但还算完整。",
    "开头气氛很热闹，细节丰富。\n后面收得太快，有些可惜。",
    "上班工作很累，想早点休息。\n早上还要早起，先睡了晚安。",
    "通篇一气呵成，颇见功力。\n读罢令人回味，久久难忘。",
    "这个问题不好办，大家再商量商量。",
    "今天真的辛苦啦，早点回去休息吧！",
    "好诗！", "写得真好！", "多喝热水，早点睡觉，别想太多。",
    "你觉得这个方案怎么样，要不要再改改？",
    "晚上有空一起吃饭吗\n我知道一家不错的店",
  ];
  const d3 = [
    "不客气，还有别的问题吗？",
    "没关系，我再想想办法吧。",
    "没问题，我这就去处理一下。",
    "可以啊，那就按这个来办。",
    "改好了，你看看。",
  ];
  for (const content of [...appreciations, ...tableA, ...d3]) {
    assert.equal(
      chooseNotebookVerse({ role: "assistant", content }),
      null,
      `无卡不应出现存诗笺：${content}`,
    );
  }
});

test("无卡一律不给存诗笺：r4 15 条命中样例与真实诗词/清平乐分片", () => {
  const r4Hits = [
    "今晚去吃饭，明天再逛街。",
    "今天好累啊，想早点回家。",
    "你先把报告写完，明天我们再讨论。",
    "你要是觉得可以，我们就这么定了。",
    "我来做晚饭，你来洗碗吧，饭后走一走，早点回家睡。",
    "你先把报告写完，明天我们再讨论，晚上如果有时间，一起出去吃个饭。",
    "今天很开心，一起去吃饭。\n晚上看电影，回家再休息。",
    "你先准备材料，我来联系客户。\n下午一起开会，把方案定下来。",
    "今天天气很差，不想出门上班。\n可是生活所迫，还是得爬起来。",
    "真烦人，想出去走走。\n你陪我，买杯奶茶喝。",
    "早上要早起\n先去买早餐\n然后去上班\n中午点外卖\n下班逛超市\n回家休息。",
    "先打开电脑，再输入密码，然后点开设置，最后更新系统，重启就可以。",
    "今晚吃什么，你想好了吗，要不吃火锅，或者点外卖，你决定吧。",
    "周末咱们去爬山，顺便带点零食，再叫上朋友，大家一起热闹，晚上回家吃饭。",
    "我先去买菜，你接孩子，然后一起做饭，吃完洗碗，最后赶紧睡觉。",
  ];
  const extraD4 = [
    "生活很美好，未来很期待。",
    "好的。\n明白了。\n我这就办。\n你放心。",
    "好的，我明白了，这件事我来处理，你放心，交给我。",
  ];
  const realVerse = [
    "床前明月光，疑是地上霜。举头望明月，低头思故乡。",
    "白日依山尽，黄河入海流。欲穷千里目，更上一层楼。",
    "海内存知己，天涯若比邻。",
    CI_TEXT,
    "茅檐低小，溪上青青草。醉里吴音相媚好，白发谁家翁媪？\n\n大儿锄豆溪东，中儿正织鸡笼。最喜小儿亡赖，溪头卧剥莲蓬。",
    "茅檐低小，溪上青青草。醉里吴音相媚好，白发谁家翁媪？",
    "大儿锄豆溪东，中儿正织鸡笼。最喜小儿亡赖，溪头卧剥莲蓬。",
    `${CI_TEXT}\n\n${CI_REVISED}`,
  ];
  for (const content of [...r4Hits, ...extraD4, ...realVerse]) {
    assert.equal(
      chooseNotebookVerse({ role: "assistant", content }),
      null,
      `无卡即使内容是诗词也不显示存诗笺：${content}`,
    );
  }
});

test("无卡或非诗卡/词卡不显示存诗笺：空 lines、韵部、字表、词谱、检索、散文卡", () => {
  const content = FULL_REVISED_POEM;
  const cases = [
    { role: "assistant", content },
    { role: "assistant", content, presentation: null },
    { role: "assistant", content, presentation: { type: "meter", variant: "poem", lines: [], latestLines: [] } },
    { role: "assistant", content, presentation: { type: "meter", variant: "poem", lines: ["，。"], latestLines: [] } },
    { role: "assistant", content, presentation: { type: "meter", variant: "rhyme", lines: [["东"]], latestLines: [] } },
    { role: "assistant", content, presentation: { type: "meter", variant: "chars", lines: [["东"]], latestLines: [] } },
    { role: "assistant", content, presentation: { type: "meter", variant: "cipu", lines: [["第", "一", "格"]], forms: [] } },
    { role: "assistant", content, presentation: { type: "search", items: [{ line: content }] } },
    { role: "assistant", content, presentation: { type: "prose", text: content } },
  ];
  for (const message of cases) {
    assert.equal(chooseNotebookVerse(message), null, JSON.stringify(message.presentation));
  }
});

test("有卡答文：标签白名单剥离与词句自身冒号", () => {
  const labels = [
    "全诗", "全词", "全篇", "定稿", "改稿", "修改稿", "新稿", "改后",
    "终稿", "终版", "最终版", "成稿", "诗稿", "词稿", "成诗", "诗", "词",
  ];
  const poemCard = cardFromVerse(FULL_REVISED_POEM);
  for (const label of labels) {
    for (const content of [`${label}：${FULL_REVISED_POEM}`, `${label}如下：\n${FULL_REVISED_POEM}`]) {
      const chosen = chooseNotebookVerse({ role: "assistant", content, presentation: poemCard });
      assert.ok(chosen, content);
      assert.equal(chosen.source, "answer");
      assert.equal(chosen.text, FULL_REVISED_POEM);
      assert.equal(chosen.needsConfirm, false);
      assert.equal(chosen.confirmReason, "");
    }
  }
  for (const content of ["修改稿：\n\n", "最终版：\n", "全诗："]) {
    const chosen = chooseNotebookVerse({ role: "assistant", content, presentation: poemCard });
    assert.ok(chosen);
    assert.equal(chosen.source, "card");
    assert.equal(chosen.needsConfirm, true);
    assert.equal(chosen.confirmReason, "no-final");
    assert.equal(chosen.text, FULL_REVISED_POEM);
  }

  const colonVerse = "人生如梦：一尊还酹江月。";
  const colonCard = cardFromVerse(colonVerse);
  for (const content of [colonVerse, `全词：${colonVerse}`]) {
    const chosen = chooseNotebookVerse({ role: "assistant", content, presentation: colonCard });
    assert.ok(chosen, content);
    assert.equal(chosen.source, "answer");
    assert.equal(chosen.text, colonVerse);
    assert.equal(chosen.needsConfirm, false);
  }
  assert.equal(chooseNotebookVerse({ role: "assistant", content: colonVerse }), null);
});

test("有卡答文：跨行整对引号剥离、标题剥离与君不见保护", () => {
  const poemCard = cardFromVerse(FULL_REVISED_POEM);
  const quoted = [
    `“${FULL_REVISED_POEM}”`,
    "“夜雨打窗急，孤灯照客愁。”\n“家书久难至，梦里到江楼。”",
  ];
  for (const content of quoted) {
    const chosen = chooseNotebookVerse({ role: "assistant", content, presentation: poemCard });
    assert.ok(chosen, content);
    assert.equal(chosen.source, "answer");
    assert.equal(chosen.text, FULL_REVISED_POEM, "外包引号应剥离");
    assert.equal(chosen.needsConfirm, false);
  }
  const emphasis = "夜雨打窗「急」，孤灯照客愁。\n家书久难至，梦里到江楼。";
  const emphasisChosen = chooseNotebookVerse({ role: "assistant", content: emphasis, presentation: poemCard });
  assert.ok(emphasisChosen);
  assert.equal(emphasisChosen.source, "answer");
  assert.equal(emphasisChosen.text, emphasis, "行内引号保留");
  assert.equal(emphasisChosen.needsConfirm, false);
  const unbalanced = chooseNotebookVerse({
    role: "assistant",
    content: `“${FULL_REVISED_POEM}`,
    presentation: poemCard,
  });
  assert.ok(unbalanced);
  assert.equal(unbalanced.source, "card");
  assert.equal(unbalanced.needsConfirm, true);
  assert.equal(unbalanced.confirmReason, "no-final");

  const poemBody = "白日依山尽，黄河入海流。\n欲穷千里目，更上一层楼。";
  const bodyCard = cardFromVerse(poemBody);
  for (const content of [
    `其一\n${poemBody}`,
    `其一：\n${poemBody}`,
    `《登鹳雀楼》\n${poemBody}`,
    `夜雨\n${poemBody}`,
  ]) {
    const chosen = chooseNotebookVerse({ role: "assistant", content, presentation: bodyCard });
    assert.ok(chosen, content);
    assert.equal(chosen.source, "answer");
    assert.equal(chosen.text, poemBody, `标题行不并入正文：${content}`);
    assert.equal(chosen.needsConfirm, false);
  }
  const titledCard = cardFromVerse(`夜雨\n${poemBody}`);
  const keptTitle = chooseNotebookVerse({
    role: "assistant",
    content: `夜雨\n${poemBody}`,
    presentation: titledCard,
  });
  assert.ok(keptTitle);
  assert.equal(keptTitle.source, "answer");
  assert.equal(keptTitle.text, `夜雨\n${poemBody}`, "target 含首行时不当标题剥");

  const jin = "君不见\n黄河之水天上来，奔流到海不复回。\n高堂明镜悲白发，朝如青丝暮成雪。";
  const jinChosen = chooseNotebookVerse({
    role: "assistant",
    content: jin,
    presentation: cardFromVerse(jin),
  });
  assert.ok(jinChosen);
  assert.equal(jinChosen.source, "answer");
  assert.equal(jinChosen.text, jin, "《将进酒》首句君不见不被剥");
  assert.equal(jinChosen.needsConfirm, false);
});

test("有卡答文：真实诗常用子串藏在诗句里不截断", () => {
  const poem = "松下片云幽似画，毛公坛上片云闲。\n每被老元偷格律，旧章已改墨犹鲜。";
  const card = cardFromVerse(poem);
  const plain = chooseNotebookVerse({ role: "assistant", content: poem, presentation: card });
  assert.ok(plain);
  assert.equal(plain.source, "answer");
  assert.equal(plain.text, poem);
  assert.equal(plain.needsConfirm, false);
  assert.equal(plain.confirmReason, "");
  for (const token of ["松下片云幽", "毛公坛上片云闲", "每被老元偷格律", "已改"]) {
    assert.ok(plain.text.includes(token), `不得因常见子串截断：${token}`);
  }
  const withComment = chooseNotebookVerse({
    role: "assistant",
    content: `${poem}\n\n已改末句，格律更稳。`,
    presentation: card,
  });
  assert.ok(withComment);
  assert.equal(withComment.source, "answer");
  assert.equal(withComment.text, poem);
  assert.equal(withComment.needsConfirm, false);
  assert.equal(withComment.confirmReason, "");
});

test("有卡答文：全篇+末联引用提示核对，行内引句评语与短评不计", () => {
  const poemCard = cardFromVerse(FULL_REVISED_POEM);
  const commentContent = [
    FULL_REVISED_POEM,
    "其中「家书久难至，梦里到江楼」一联最见情味。",
    "以上供参考。",
    "已改第三句。",
  ].join("\n\n");
  const withComment = chooseNotebookVerse({
    role: "assistant",
    content: commentContent,
    presentation: poemCard,
  });
  assert.ok(withComment);
  assert.equal(withComment.source, "answer");
  assert.equal(withComment.text, FULL_REVISED_POEM);
  assert.equal(withComment.needsConfirm, false, "行内引句评语/短评不计入不一致候选");
  assert.equal(withComment.confirmReason, "");

  const withExcerpt = chooseNotebookVerse({
    role: "assistant",
    content: `${FULL_REVISED_POEM}\n\n家书久难至，\n梦里到江楼。`,
    presentation: poemCard,
  });
  assert.ok(withExcerpt);
  assert.equal(withExcerpt.source, "answer");
  assert.equal(withExcerpt.text, FULL_REVISED_POEM);
  assert.equal(withExcerpt.needsConfirm, true);
  assert.equal(withExcerpt.confirmReason, "ambiguous-blocks");

  const initialCard = presentTurn(
    [
      { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
      { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
    ],
    { task: "polish" },
  );
  const revisedWithExcerpt = chooseNotebookVerse({
    role: "assistant",
    content: `${FULL_REVISED_POEM}\n\n家书久难至，\n梦里到江楼。`,
    presentation: initialCard,
  });
  assert.ok(revisedWithExcerpt);
  assert.equal(revisedWithExcerpt.source, "answer");
  assert.equal(revisedWithExcerpt.text, FULL_REVISED_POEM);
  assert.ok(revisedWithExcerpt.text.includes("久难至"));
  assert.ok(!revisedWithExcerpt.text.includes("久未至"));
  assert.equal(revisedWithExcerpt.needsConfirm, true);
  assert.equal(revisedWithExcerpt.confirmReason, "ambiguous-blocks");
});

const HUANSHA_FULL = "一曲新词酒一杯，去年天气旧亭台。夕阳西下几时回？无可奈何花落去，似曾相识燕归来。小园香径独徘徊。";
const HUANSHA_SPLIT = "一曲新词酒一杯，去年天气旧亭台。夕阳西下几时回？\n\n无可奈何花落去，似曾相识燕归来。小园香径独徘徊。";
const SHENGZHA_FULL = "侍女动妆奁，故故惊人睡。那知本未眠，背面偷垂泪。懒卸凤头钗，羞入鸳鸯被。时复见残灯，和烟坠金穗。";
const SHENGZHA_SPLIT = "侍女动妆奁，故故惊人睡。\n那知本未眠，背面偷垂泪。\n\n懒卸凤头钗，羞入鸳鸯被。\n时复见残灯，和烟坠金穗。";
const YIQINE_FULL = "箫声咽，秦娥梦断秦楼月。秦楼月，年年柳色，灞陵伤别。乐游原上清秋节，咸阳古道音尘绝。音尘绝，西风残照，汉家陵阙。";
const YIQINE_SPLIT = "箫声咽，秦娥梦断秦楼月。秦楼月，年年柳色，灞陵伤别。\n\n乐游原上清秋节，咸阳古道音尘绝。音尘绝，西风残照，汉家陵阙。";
const XIFENFEI_FULL = "泪湿阑干花著露。愁到眉峰碧聚。此恨平分取。更无言语空相觑。断雨残云无意绪。寂寞朝朝暮暮。今夜山深处。断魂分付潮回去。";
const XIFENFEI_SPLIT = "泪湿阑干花著露。愁到眉峰碧聚。此恨平分取。更无言语空相觑。\n\n断雨残云无意绪。寂寞朝朝暮暮。今夜山深处。断魂分付潮回去。";
const SHUIDIAO_LINES = [
  "明月几时有？把酒问青天。",
  "不知天上宫阙，今夕是何年。",
  "我欲乘风归去，又恐琼楼玉宇，高处不胜寒。",
  "起舞弄清影，何似在人间。",
  "转朱阁，低绮户，照无眠。",
  "不应有恨，何事长向别时圆？",
  "人有悲欢离合，月有阴晴圆缺，此事古难全。",
  "但愿人长久，千里共婵娟。",
];
const SHUIDIAO_FULL = SHUIDIAO_LINES.join("\n");
const SHUIDIAO_STANZA_SPLIT = [SHUIDIAO_LINES.slice(0, 4).join(""), SHUIDIAO_LINES.slice(4).join("")].join("\n\n");
const SHUIDIAO_MULTI_SPLIT = SHUIDIAO_FULL.replace(/\n(?=转朱阁)/, "\n\n");

test("有卡答文：词卡 6 例空行分片合并全篇，区间外评语不并入", () => {
  const splits = [
    ["huansha", HUANSHA_FULL, HUANSHA_SPLIT],
    ["shengzha", SHENGZHA_FULL, SHENGZHA_SPLIT],
    ["yiqine", YIQINE_FULL, YIQINE_SPLIT],
    ["xifenfei", XIFENFEI_FULL, XIFENFEI_SPLIT],
    ["shuidiaoStanza", SHUIDIAO_FULL, SHUIDIAO_STANZA_SPLIT],
    ["shuidiaoMulti", SHUIDIAO_FULL, SHUIDIAO_MULTI_SPLIT],
  ];
  for (const [name, full, split] of splits) {
    const chosen = chooseNotebookVerse({
      role: "assistant",
      content: split,
      presentation: cardFromVerse(full, "ci"),
    });
    assert.ok(chosen, name);
    assert.equal(chosen.source, "answer", name);
    assert.equal(chosen.text, split, `${name} 应合并为全篇`);
    assert.equal(chosen.needsConfirm, false, name);
    assert.equal(chosen.confirmReason, "", name);
  }

  const withOutsideComment = chooseNotebookVerse({
    role: "assistant",
    content: `赏析：两阕一气贯通。\n\n${HUANSHA_SPLIT}\n\n以上供参考。`,
    presentation: cardFromVerse(HUANSHA_FULL, "ci"),
  });
  assert.ok(withOutsideComment);
  assert.equal(withOutsideComment.source, "answer");
  assert.equal(withOutsideComment.text, HUANSHA_SPLIT);
  assert.equal(withOutsideComment.needsConfirm, false);
  assert.ok(!withOutsideComment.text.includes("赏析"));
  assert.ok(!withOutsideComment.text.includes("以上供参考"));

  const withExtraSlice = chooseNotebookVerse({
    role: "assistant",
    content: `${HUANSHA_SPLIT}\n\n无可奈何花落去，似曾相识燕归来。`,
    presentation: cardFromVerse(HUANSHA_FULL, "ci"),
  });
  assert.ok(withExtraSlice);
  assert.equal(withExtraSlice.source, "answer");
  assert.equal(withExtraSlice.text, HUANSHA_SPLIT, "区间外的多余块不并入全篇");
  assert.ok(!withExtraSlice.text.includes("无可奈何花落去，似曾相识燕归来。\n\n"));
  assert.equal(withExtraSlice.needsConfirm, true);
  assert.equal(withExtraSlice.confirmReason, "ambiguous-blocks");

  const realCiCard = presentTurn(
    [{ name: "checkCiPu", ok: true, result: checkCi({ cipai: "浣溪沙", text: HUANSHA_FULL }) }],
    { task: "polish" },
  );
  const realChosen = chooseNotebookVerse({
    role: "assistant",
    content: HUANSHA_SPLIT,
    presentation: realCiCard,
  });
  assert.ok(realChosen);
  assert.equal(realChosen.source, "answer");
  assert.equal(realChosen.text, HUANSHA_SPLIT);
  assert.equal(realChosen.needsConfirm, false);
});

test("有卡答文：诗卡不合并空行，前半+7+7改稿说明回落初检稿", () => {
  const poem7 = "两个黄鹂鸣翠柳，一行白鹭上青天。窗含西岭千秋雪，门泊东吴万里船。";
  const card = cardFromVerse(poem7);
  const content = "两个黄鹂鸣翠柳，一行白鹭上青天。\n\n第一稿先这样吧，后面我们继续改。";
  const chosen = chooseNotebookVerse({ role: "assistant", content, presentation: card });
  assert.ok(chosen);
  assert.equal(chosen.source, "card");
  assert.equal(chosen.text, poem7, "诗卡不把空行后的 7+7 说明并入全篇");
  assert.equal(chosen.needsConfirm, true);
  assert.equal(chosen.confirmReason, "incomplete");
  assert.ok(!chosen.text.includes("第一稿"));
});

test("有卡答文：两份不同草稿不拼接，词卡非精确合并回落不拼接", () => {
  const poemCard = cardFromVerse(FULL_REVISED_POEM);
  const secondPoem = "夜雨打窗急，孤灯照客愁。\n家书久未至，梦里到江楼。";
  const twoPoems = chooseNotebookVerse({
    role: "assistant",
    content: `${FULL_REVISED_POEM}\n\n${secondPoem}`,
    presentation: poemCard,
  });
  assert.ok(twoPoems);
  assert.equal(twoPoems.source, "answer");
  assert.ok(twoPoems.text === FULL_REVISED_POEM || twoPoems.text === secondPoem);
  assert.ok(!twoPoems.text.includes("\n\n"), "不能把两份草稿拼成一首长诗");
  assert.equal(twoPoems.needsConfirm, true);
  assert.equal(twoPoems.confirmReason, "ambiguous-blocks");

  const ciCard = cardFromVerse(CI_TEXT, "ci");
  const secondCi = CI_TEXT.replace("清秋节", "清秋夜");
  const twoCis = chooseNotebookVerse({
    role: "assistant",
    content: `${CI_TEXT}\n\n${secondCi}`,
    presentation: ciCard,
  });
  assert.ok(twoCis);
  assert.equal(twoCis.source, "answer");
  assert.ok(twoCis.text === CI_TEXT || twoCis.text === secondCi);
  assert.ok(!twoCis.text.includes("\n\n"), "两份不同词稿有卡也不拼接");
  assert.equal(twoCis.needsConfirm, true);
  assert.equal(twoCis.confirmReason, "ambiguous-blocks");

  const mismatchContent = [
    "一曲新词酒一杯，去年天气旧亭台。",
    "",
    "无可奈何花落，似曾相识燕归来时。",
    "小园香径独徘徊，夜来风雨送春归。",
  ].join("\n");
  const huanshaCard = cardFromVerse(HUANSHA_FULL, "ci");
  const mismatch = chooseNotebookVerse({
    role: "assistant",
    content: mismatchContent,
    presentation: huanshaCard,
  });
  assert.ok(mismatch);
  assert.equal(mismatch.source, "card", "词卡合并只接受句读精确一致，不精确多块不得作为 answer");
  assert.equal(mismatch.needsConfirm, true);
  assert.equal(mismatch.confirmReason, "incomplete");
  assert.equal(mismatch.text, HUANSHA_FULL);
  assert.ok(!mismatch.text.includes("燕归来时"));
  assert.ok(!mismatch.text.includes("\n\n"), "不把非精确多块拼接进文本");

  const mismatchRecheck = chooseNotebookVerse({
    role: "assistant",
    content: mismatchContent,
    presentation: { ...huanshaCard, latestLines: [HUANSHA_FULL] },
  });
  assert.ok(mismatchRecheck);
  assert.equal(mismatchRecheck.source, "recheck");
  assert.equal(mismatchRecheck.needsConfirm, false);
  assert.equal(mismatchRecheck.text, HUANSHA_FULL);
});

test("存诗笺确认原因：单块句读不符与多块不一致分别给出不同 confirmReason", () => {
  const initialCard = presentTurn([
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
  ], { task: "polish" });
  const shapeMismatchText = "夜雨打窗，急孤灯照客愁。\n家书久难至，梦里到江楼。";
  const shapeMismatch = chooseNotebookVerse({
    role: "assistant",
    content: shapeMismatchText,
    presentation: initialCard,
  });
  assert.ok(shapeMismatch);
  assert.equal(shapeMismatch.source, "answer");
  assert.equal(shapeMismatch.text, shapeMismatchText);
  assert.equal(shapeMismatch.needsConfirm, true);
  assert.equal(shapeMismatch.confirmReason, "shape-mismatch", "仅单块时不能声称有多处诗稿");

  const multi = chooseNotebookVerse({
    role: "assistant",
    content: `${FULL_REVISED_POEM}\n\n家书久难至，\n梦里到江楼。`,
    presentation: initialCard,
  });
  assert.ok(multi);
  assert.equal(multi.needsConfirm, true);
  assert.equal(multi.confirmReason, "ambiguous-blocks");

  const exact = chooseNotebookVerse({
    role: "assistant",
    content: FULL_REVISED_POEM,
    presentation: initialCard,
  });
  assert.ok(exact);
  assert.equal(exact.source, "answer");
  assert.equal(exact.needsConfirm, false);
  assert.equal(exact.confirmReason, "");
});

test("本地查律卡片存诗笺仍用卡片上的诗句", () => {
  const card = presentTurn([
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
  ]);
  const chosen = chooseNotebookVerse({
    role: "assistant",
    content: "",
    presentation: card,
    local: true,
  });
  assert.ok(chosen);
  assert.equal(chosen.source, "card");
  assert.equal(chosen.needsConfirm, false);
  assert.equal(chosen.text, cardVerseText(card));
});

test("有卡答文：诗后无空行紧邻中文评语取精确前缀并提示核对", () => {
  const lines = ["白日依山尽", "黄河入海流", "欲穷千里目", "更上一层楼"];
  const card = presentTurn([
    { name: "checkNianDui", ok: true, result: analyzeNianDui(lines) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(lines) },
  ], { task: "polish" });
  assert.equal(card.answerAfterCard, true);
  assert.deepEqual(card.latestLines, []);
  const poem = "白日依山尽，黄河入海流。\n欲穷千里目，更上一层楼。";
  const content = `${poem}\n全诗已改好，格律没问题。`;
  const chosen = chooseNotebookVerse({ role: "assistant", content, presentation: card });
  assert.ok(chosen);
  assert.equal(chosen.source, "answer");
  assert.equal(chosen.text, poem);
  assert.equal(chosen.needsConfirm, true);
  assert.equal(chosen.confirmReason, "extra-lines");
  assert.ok(!chosen.text.includes("全诗已改好"));

  const revisedPoem = "白日依山尽，黄河入海流。\n欲穷千里目，更上两层楼。";
  const revised = chooseNotebookVerse({
    role: "assistant",
    content: `${revisedPoem}\n全诗已改好，格律没问题。`,
    presentation: card,
  });
  assert.ok(revised);
  assert.equal(revised.source, "answer");
  assert.equal(revised.text, revisedPoem);
  assert.equal(revised.needsConfirm, true);
  assert.equal(revised.confirmReason, "extra-lines");
  assert.ok(revised.text.includes("更上两层楼"));
  assert.ok(!revised.text.includes("更上一层楼"));
  assert.ok(!revised.text.includes("全诗已改好"));

  const doubleWindow = chooseNotebookVerse({
    role: "assistant",
    content: `${poem}\n全诗已改好，格律没问题，\n意思也通顺，请您过目吧。`,
    presentation: card,
  });
  assert.ok(doubleWindow);
  assert.equal(doubleWindow.source, "answer");
  assert.equal(doubleWindow.text, poem);
  assert.equal(doubleWindow.needsConfirm, true);
  assert.equal(doubleWindow.confirmReason, "ambiguous-blocks", "块内还有同形窗口时走参照/歧义规则");
  assert.ok(!doubleWindow.text.includes("全诗已改好"));
});

test("有卡答文：多个同形块按原稿延续性选择，同形结束语不覆盖真诗", () => {
  const wujue = ["白日依山尽", "黄河入海流", "欲穷千里目", "更上一层楼"];
  const card = presentTurn([
    { name: "checkNianDui", ok: true, result: analyzeNianDui(wujue) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(wujue) },
  ], { task: "polish" });
  const closing = "全诗已改好，格律没问题，意思也通顺，请您过目吧。";
  const poem = "白日依山尽，黄河入海流。\n欲穷千里目，更上一层楼。";

  const chosen = chooseNotebookVerse({
    role: "assistant",
    content: `${poem}\n\n${closing}`,
    presentation: card,
  });
  assert.ok(chosen);
  assert.equal(chosen.source, "answer");
  assert.equal(chosen.text, poem, "同形结束语不得覆盖真实诗稿");
  assert.equal(chosen.needsConfirm, true);
  assert.equal(chosen.confirmReason, "ambiguous-blocks");
  assert.ok(!chosen.text.includes("全诗已改好"));

  const onlyClosing = chooseNotebookVerse({
    role: "assistant",
    content: closing,
    presentation: card,
  });
  assert.ok(onlyClosing);
  assert.equal(onlyClosing.source, "answer");
  assert.equal(onlyClosing.text, closing);
  assert.equal(onlyClosing.needsConfirm, true);
  assert.equal(onlyClosing.confirmReason, "different-verse", "与初检稿重合为 0 时不得静默预填");

  const revisedPoem = "白日依山尽，黄河入海流。\n欲穷千里目，更上两层楼。";
  const revised = chooseNotebookVerse({
    role: "assistant",
    content: `${revisedPoem}\n\n${closing}`,
    presentation: card,
  });
  assert.ok(revised);
  assert.equal(revised.source, "answer");
  assert.equal(revised.text, revisedPoem, "改稿保留部分原句时优先选改稿而非同形结束语");
  assert.equal(revised.needsConfirm, true);
  assert.equal(revised.confirmReason, "ambiguous-blocks");

  const twoUnknown = "春风拂柳绿，细雨润花红。\n山色连天碧，溪声入耳清。\n\n秋月照窗明，寒蛩鸣砌下。\n夜静人未眠，灯前读旧书。";
  const fallback = chooseNotebookVerse({
    role: "assistant",
    content: twoUnknown,
    presentation: card,
  });
  assert.ok(fallback);
  assert.equal(fallback.source, "card", "多个同形块与初检稿重合都为 0 时不做定稿");
  assert.equal(fallback.text, "白日依山尽\n黄河入海流\n欲穷千里目\n更上一层楼");
  assert.equal(fallback.needsConfirm, true);
  assert.equal(fallback.confirmReason, "ambiguous-blocks");
  assert.ok(!fallback.text.includes("春风"));
  assert.ok(!fallback.text.includes("秋月"));

  const noConfirmCard = { ...card, answerAfterCard: false };
  const fallbackNoConfirm = chooseNotebookVerse({
    role: "assistant",
    content: twoUnknown,
    presentation: noConfirmCard,
  });
  assert.ok(fallbackNoConfirm);
  assert.equal(fallbackNoConfirm.source, "card");
  assert.equal(fallbackNoConfirm.needsConfirm, true);
  assert.equal(fallbackNoConfirm.confirmReason, "ambiguous-blocks");

  const withLatest = chooseNotebookVerse({
    role: "assistant",
    content: twoUnknown,
    presentation: { ...card, latestLines: ["白日依山尽", "黄河入海流", "欲穷千里目", "更上两层楼"] },
  });
  assert.ok(withLatest);
  assert.equal(withLatest.source, "recheck");
  assert.equal(withLatest.needsConfirm, true);
  assert.equal(withLatest.confirmReason, "ambiguous-blocks");
  assert.ok(withLatest.text.includes("更上两层楼"));
});

test("有卡答文：并列或全 0 回落复核稿时保留确认，合并候选并列/全 0 同样确认", () => {
  const wujue = ["白日依山尽", "黄河入海流", "欲穷千里目", "更上一层楼"];
  const card = presentTurn([
    { name: "checkNianDui", ok: true, result: analyzeNianDui(wujue) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(wujue) },
  ], { task: "polish" });
  const latestLines = ["白日依山尽", "黄河入海流", "欲穷千里目", "更上两层楼"];
  const tie1 = "白日依山尽，春风拂柳绿。\n细雨润花红，山色连天碧。";
  const tie2 = "黄河入海流，春风拂柳绿。\n细雨润花红，山色连天碧。";
  const tieWithLatest = chooseNotebookVerse({
    role: "assistant",
    content: `${tie1}\n\n${tie2}`,
    presentation: { ...card, latestLines },
  });
  assert.ok(tieWithLatest);
  assert.equal(tieWithLatest.source, "recheck");
  assert.equal(tieWithLatest.needsConfirm, true);
  assert.equal(tieWithLatest.confirmReason, "ambiguous-blocks");
  assert.ok(tieWithLatest.text.includes("更上两层楼"));

  const tieNoLatest = chooseNotebookVerse({
    role: "assistant",
    content: `${tie1}\n\n${tie2}`,
    presentation: card,
  });
  assert.ok(tieNoLatest);
  assert.equal(tieNoLatest.source, "card");
  assert.equal(tieNoLatest.needsConfirm, true);
  assert.equal(tieNoLatest.confirmReason, "ambiguous-blocks");

  const ciCard = cardFromVerse("白日依山尽，黄河入海流。", "ci");
  const zeroMerge = chooseNotebookVerse({
    role: "assistant",
    content: "孤灯照客愁，\n\n夜雨打窗急。\n\n春风拂柳绿，\n\n细雨润花红。",
    presentation: { ...ciCard, latestLines: ["白日依山尽", "黄河入海流"] },
  });
  assert.ok(zeroMerge);
  assert.equal(zeroMerge.source, "recheck");
  assert.equal(zeroMerge.needsConfirm, true);
  assert.equal(zeroMerge.confirmReason, "ambiguous-blocks");
  assert.ok(zeroMerge.text.includes("白日依山尽"));
  assert.ok(!zeroMerge.text.includes("孤灯"));

  const tieMerge = chooseNotebookVerse({
    role: "assistant",
    content: "白日依山尽，\n\n孤灯照客愁。\n\n黄河入海流。",
    presentation: { ...ciCard, latestLines: ["白日依山尽", "黄河入海流"] },
  });
  assert.ok(tieMerge);
  assert.equal(tieMerge.source, "recheck");
  assert.equal(tieMerge.needsConfirm, true);
  assert.equal(tieMerge.confirmReason, "ambiguous-blocks");
});

test("有卡答文：前导评语或单句引子加完整诗无空行仍选完整诗", () => {
  const lines = ["白日依山尽", "黄河入海流", "欲穷千里目", "更上一层楼"];
  const card = presentTurn([
    { name: "checkNianDui", ok: true, result: analyzeNianDui(lines) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(lines) },
  ], { task: "polish" });
  const poem = "白日依山尽，黄河入海流。\n欲穷千里目，更上一层楼。";
  const withIntro = chooseNotebookVerse({
    role: "assistant",
    content: `全诗已改好，格律没问题。\n${poem}`,
    presentation: card,
  });
  assert.ok(withIntro);
  assert.equal(withIntro.source, "answer");
  assert.equal(withIntro.text, poem);
  assert.equal(withIntro.needsConfirm, true);
  assert.equal(withIntro.confirmReason, "ambiguous-blocks");
  assert.ok(!withIntro.text.includes("全诗已改好"));
  assert.ok(withIntro.text.includes("更上一层楼"));

  const revisedPoem = "白日依山尽，黄河入海流。\n欲穷千里目，更上两层楼。";
  const withIntroRevised = chooseNotebookVerse({
    role: "assistant",
    content: `全诗已改好，格律没问题。\n${revisedPoem}`,
    presentation: card,
  });
  assert.ok(withIntroRevised);
  assert.equal(withIntroRevised.source, "answer");
  assert.equal(withIntroRevised.text, revisedPoem);
  assert.equal(withIntroRevised.needsConfirm, true);
  assert.equal(withIntroRevised.confirmReason, "ambiguous-blocks");
  assert.ok(withIntroRevised.text.includes("更上两层楼"));
  assert.ok(!withIntroRevised.text.includes("更上一层楼"));
  assert.ok(!withIntroRevised.text.includes("全诗已改好"));

  const singleIntro = chooseNotebookVerse({
    role: "assistant",
    content: "全诗已改好\n白日依山尽\n黄河入海流\n欲穷千里目\n更上一层楼",
    presentation: card,
  });
  assert.ok(singleIntro);
  assert.equal(singleIntro.source, "answer");
  assert.equal(singleIntro.text, "白日依山尽\n黄河入海流\n欲穷千里目\n更上一层楼");
  assert.equal(singleIntro.needsConfirm, true);
  assert.equal(singleIntro.confirmReason, "ambiguous-blocks");
  assert.ok(!singleIntro.text.includes("全诗已改好"));
  assert.ok(singleIntro.text.includes("更上一层楼"));

  const trailing = chooseNotebookVerse({
    role: "assistant",
    content: `${poem}\n全诗已改好，格律没问题。`,
    presentation: card,
  });
  assert.ok(trailing);
  assert.equal(trailing.source, "answer");
  assert.equal(trailing.text, poem);
  assert.equal(trailing.needsConfirm, true);
  assert.equal(trailing.confirmReason, "extra-lines");
  assert.ok(!trailing.text.includes("全诗已改好"));
});

test("有卡答文：同一改稿重复两份按去重处理，带 latest 仍取改稿", () => {
  const wujue = ["白日依山尽", "黄河入海流", "欲穷千里目", "更上一层楼"];
  const card = presentTurn([
    { name: "checkNianDui", ok: true, result: analyzeNianDui(wujue) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(wujue) },
  ], { task: "polish" });
  const poem = "白日依山尽，黄河入海流。\n欲穷千里目，更上一层楼。";
  const revised = "白日依山尽，黄河入海流。\n欲穷千里目，更上两层楼。";

  const repeated = chooseNotebookVerse({
    role: "assistant",
    content: `${revised}\n\n${revised}`,
    presentation: card,
  });
  assert.ok(repeated);
  assert.equal(repeated.source, "answer");
  assert.equal(repeated.text, revised, "同一改稿重复两份仍取改稿，不回落初稿");
  assert.equal(repeated.needsConfirm, false);
  assert.equal(repeated.confirmReason, "");
  assert.ok(repeated.text.includes("更上两层楼"));
  assert.ok(!repeated.text.includes("更上一层楼"));

  const repeatedWithLatest = chooseNotebookVerse({
    role: "assistant",
    content: `${revised}\n\n${revised}`,
    presentation: { ...card, latestLines: ["白日依山尽", "黄河入海流", "欲穷千里目", "更上两层楼"] },
  });
  assert.ok(repeatedWithLatest);
  assert.equal(repeatedWithLatest.source, "answer");
  assert.equal(repeatedWithLatest.text, revised);
  assert.equal(repeatedWithLatest.needsConfirm, false);
  assert.equal(repeatedWithLatest.confirmReason, "");

  const repeatedTight = chooseNotebookVerse({
    role: "assistant",
    content: `${revised}\n${revised}`,
    presentation: card,
  });
  assert.ok(repeatedTight);
  assert.equal(repeatedTight.source, "answer");
  assert.equal(repeatedTight.text, revised);
  assert.equal(repeatedTight.needsConfirm, true);
  assert.equal(repeatedTight.confirmReason, "extra-lines");

  const originalTwice = chooseNotebookVerse({
    role: "assistant",
    content: `${poem}\n\n${poem}`,
    presentation: card,
  });
  assert.ok(originalTwice);
  assert.equal(originalTwice.source, "answer");
  assert.equal(originalTwice.text, poem);
  assert.equal(originalTwice.needsConfirm, false);
  assert.equal(originalTwice.confirmReason, "");

  const altRevised = "白日依山尽，黄河入海流。\n春风拂柳绿，细雨润花红。";
  const withDifferent = chooseNotebookVerse({
    role: "assistant",
    content: `${revised}\n\n${revised}\n\n${altRevised}`,
    presentation: card,
  });
  assert.ok(withDifferent);
  assert.equal(withDifferent.source, "answer");
  assert.equal(withDifferent.text, revised);
  assert.equal(withDifferent.needsConfirm, true);
  assert.equal(withDifferent.confirmReason, "ambiguous-blocks");

  const tieAlt = "白日依山尽，黄河入海流。\n欲穷千里目，春风拂柳绿。";
  const tieDistinct = chooseNotebookVerse({
    role: "assistant",
    content: `${revised}\n\n${revised}\n\n${tieAlt}`,
    presentation: card,
  });
  assert.ok(tieDistinct);
  assert.equal(tieDistinct.source, "card");
  assert.equal(tieDistinct.needsConfirm, true);
  assert.equal(tieDistinct.confirmReason, "ambiguous-blocks");
  assert.equal(tieDistinct.text, "白日依山尽\n黄河入海流\n欲穷千里目\n更上一层楼");

  const shapeMismatchText = "夜雨打窗，急孤灯照客愁。\n家书久难至，梦里到江楼。";
  const duplicateCount = chooseNotebookVerse({
    role: "assistant",
    content: `${shapeMismatchText}\n\n${shapeMismatchText}`,
    presentation: card,
  });
  assert.ok(duplicateCount);
  assert.equal(duplicateCount.source, "answer");
  assert.equal(duplicateCount.text, shapeMismatchText);
  assert.equal(duplicateCount.needsConfirm, true);
  assert.equal(duplicateCount.confirmReason, "shape-mismatch");

  const ciCard = cardFromVerse("白日依山尽，黄河入海流。", "ci");
  const duplicateMerge = chooseNotebookVerse({
    role: "assistant",
    content: "白日依山尽，\n\n黄河入海流。\n\n下面再抄一遍：\n\n白日依山尽，\n\n黄河入海流。",
    presentation: ciCard,
  });
  assert.ok(duplicateMerge);
  assert.equal(duplicateMerge.source, "answer");
  assert.equal(duplicateMerge.text, "白日依山尽，\n\n黄河入海流。");
  assert.equal(duplicateMerge.needsConfirm, false);
  assert.equal(duplicateMerge.confirmReason, "");
});

test("有卡答文：多个单块同字数句数不符时按原稿延续性选择，不盲取最后一个", () => {
  const lines = ["白日依山尽", "黄河入海流", "欲穷千里目", "更上一层楼"];
  const card = presentTurn([
    { name: "checkNianDui", ok: true, result: analyzeNianDui(lines) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(lines) },
  ], { task: "polish" });
  const closer = "白日依山，尽黄河入海流。\n欲穷千里目，更上一层楼。";
  const other = "春风拂柳，绿染江南岸边。\n秋月照窗明，夜听寒蛩鸣。";
  const chosen = chooseNotebookVerse({
    role: "assistant",
    content: `${closer}\n\n${other}`,
    presentation: card,
  });
  assert.ok(chosen);
  assert.equal(chosen.source, "answer");
  assert.equal(chosen.text, closer);
  assert.equal(chosen.needsConfirm, true);
  assert.equal(chosen.confirmReason, "ambiguous-blocks");
  assert.ok(!chosen.text.includes("春风"));
});

test("有卡答文：多个精确合并候选按原稿延续性选择，不盲取最后一个", () => {
  const card = cardFromVerse("白日依山尽，黄河入海流。", "ci");
  const content = "白日依山尽，\n\n黄河入海流。\n\n孤灯照客愁。\n\n夜雨打窗急。";
  const chosen = chooseNotebookVerse({ role: "assistant", content, presentation: card });
  assert.ok(chosen);
  assert.equal(chosen.source, "answer");
  assert.equal(chosen.needsConfirm, true);
  assert.equal(chosen.confirmReason, "ambiguous-blocks");
  assert.ok(chosen.text.includes("白日依山尽"));
  assert.ok(chosen.text.includes("黄河入海流"));
  assert.ok(!chosen.text.includes("孤灯"));
  assert.ok(!chosen.text.includes("夜雨"));
});

test("有卡答文：词卡合并大量空行短块性能回归", () => {
  const card = cardFromVerse(HUANSHA_FULL, "ci");
  const content = Array.from({ length: 2400 }, () => "天").join("\n\n");
  const startedAt = performance.now();
  const chosen = chooseNotebookVerse({ role: "assistant", content, presentation: card });
  const elapsed = performance.now() - startedAt;
  assert.ok(elapsed < 1000, `2400 个空行短块合并应在 1000ms 内完成，实际 ${elapsed.toFixed(1)}ms`);
  assert.ok(chosen);
  assert.equal(chosen.source, "card");
  assert.equal(chosen.text, HUANSHA_FULL);
  assert.equal(chosen.needsConfirm, true);
  assert.equal(chosen.confirmReason, "no-final");
});

/* ───────── 产品 P1-3：词谱韵脚与折叠 ───────── */

test("词谱韵脚：菩萨蛮八处韵脚按全词字序落在正确位置，平仄韵计数正确", () => {
  const result = getCiPu({ cipai: "菩萨蛮" });
  const view = layoutCipuForm(result.forms[0]);
  assert.deepEqual(view.feet.map((foot) => foot.at), [7, 14, 19, 24, 29, 34, 39, 44]);
  assert.equal(view.feetCount, 8);
  assert.equal(view.toneCounts.level + view.toneCounts.oblique, 8);
  assert.match(view.meta, /44 字 · 8 个韵脚/);
  assert.match(view.meta, /平韵 4/);
  assert.match(view.meta, /仄韵 4/);
  for (const foot of view.feet) {
    const line = view.lines.find((item) => item.line === foot.line);
    assert.ok(line);
    assert.ok(line.chars[foot.index - 1].foot, `第${foot.at}字应标成韵脚`);
  }
});

test("词谱韵脚：韵脚在句中也会标出，叶韵与平/仄韵有区分", () => {
  const view = layoutCipuForm({
    book: "测试谱",
    variant: 2,
    length: 12,
    feetCount: 2,
    feet: [{ at: 3, xie: false }, { at: 12, xie: true }],
    lines: [
      { line: 1, pattern: "中平中仄平平仄", length: 7, endsOnRhyme: false },
      { line: 2, pattern: "中仄仄平平", length: 5, endsOnRhyme: true },
    ],
  });
  assert.equal(view.lines[0].chars[2].foot.at, 3, "第 1 句第 3 字是句中韵脚");
  assert.equal(view.lines[0].chars[2].foot.tone, "中");
  assert.equal(view.lines[0].chars[6].foot, null);
  const last = view.lines[1].chars[4].foot;
  assert.equal(last.at, 12);
  assert.equal(last.tone, "平");
  assert.equal(last.toneLabel, "平韵");
  assert.equal(last.xie, true);
  assert.deepEqual(view.toneCounts, { level: 1, oblique: 0, unknown: 1 });
});

test("词谱多格：默认展开第一格，其余折叠，每格都带词谱、体号、字数与韵数", () => {
  const result = getCiPu({ cipai: "忆秦娥" });
  const views = cipuFormViews(result.forms);
  assert.ok(views.length > 1);
  assert.equal(views[0].collapsed, false);
  assert.ok(views.slice(1).every((view) => view.collapsed === true));
  assert.equal(views[0].title, "钦定词谱 · 第1格");
  assert.match(views[0].meta, /46 字 · 8 个韵脚/);
  assert.match(views[0].example, /箫声咽/, "layoutCipuForm 应把真实例词带给视图");
  assert.match(layoutCipuForm(result.forms[0]).example, /箫声咽/);
  for (const view of views) {
    assert.ok(view.length > 0);
    assert.ok(view.feetCount > 0);
    assert.match(view.meta, /字 · \d+ 个韵脚/);
    assert.equal(typeof view.example, "string");
  }
  assert.equal(layoutCipuForm({}).example, "");
});

/* ───────── 产品 P1-2：改一下/重新生成不误裁上下文 ───────── */

test("改一下/重新生成：本地查律消息不能被当真实提问去裁掉上一轮上下文", () => {
  const messages = [
    { role: "user", content: "先查原稿。" },
    { role: "assistant", content: "原稿如何如何。" },
    { role: "user", content: "夜雨打窗急，孤灯照客愁。", local: true },
    { role: "assistant", content: "", local: true },
  ];
  const history = [
    { role: "system", content: "系统" },
    { role: "user", content: "先查原稿。" },
    { role: "assistant", content: "原稿如何如何。" },
  ];
  assert.equal(trimForEdit(messages, history), null);
  assert.equal(trimForRegenerate(messages, history), null);
});

test("改一下/重新生成：agentHistory 末尾 user 与最后真实提问不匹配时，不裁历史上下文", () => {
  const messages = [
    { role: "user", content: "第一问" },
    { role: "assistant", content: "第一答" },
    { role: "user", content: "第二问" },
  ];
  const history = [
    { role: "system", content: "系统" },
    { role: "user", content: "第一问" },
    { role: "assistant", content: "第一答" },
  ];
  const edit = trimForEdit(messages, history);
  assert.ok(edit);
  assert.equal(edit.historyMatched, false);
  assert.deepEqual(edit.agentHistory, history, "第二问还没进历史，不能裁掉第一问");
  assert.deepEqual(edit.messages, messages.slice(0, 2));

  const regenMessages = [
    ...messages,
    { role: "assistant", content: "第二答" },
  ];
  const regen = trimForRegenerate(regenMessages, history);
  assert.ok(regen);
  assert.equal(regen.historyMatched, false);
  assert.deepEqual(regen.agentHistory, history);
  assert.deepEqual(regen.messages, messages.slice(0, 2));
});

test("改一下/重新生成：历史末尾确实是同一提问时同步裁到该提问之前", () => {
  const messages = [
    { role: "user", content: "第一问" },
    { role: "assistant", content: "第一答" },
    { role: "user", content: "第二问" },
    { role: "assistant", content: "第二答" },
  ];
  const history = [
    { role: "system", content: "系统" },
    { role: "user", content: "第一问" },
    { role: "assistant", content: "第一答" },
    { role: "user", content: "第二问" },
    { role: "assistant", content: "第二答" },
  ];
  const edit = trimForEdit(messages, history);
  assert.equal(edit.text, "第二问");
  assert.equal(edit.historyMatched, true);
  assert.deepEqual(edit.agentHistory, history.slice(0, 3));
  assert.deepEqual(edit.messages, messages.slice(0, 2));

  const regen = trimForRegenerate(messages, history);
  assert.equal(regen.text, "第二问");
  assert.equal(regen.historyMatched, true);
  assert.deepEqual(regen.agentHistory, history.slice(0, 3));
  assert.deepEqual(regen.messages, messages.slice(0, 2));
});

/* ───────── 产品 P2-2：侧栏搜索 ───────── */

test("侧栏搜索：能搜到卡片里的诗句、词牌和例词，而不只是消息正文", () => {
  const meterCard = presentTurn([
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(["白日依山尽", "黄河入海流"]) },
    { name: "checkNianDui", ok: true, result: analyzeNianDui(["白日依山尽", "黄河入海流"]) },
  ]);
  const localConversation = {
    title: "新的对话",
    messages: [
      { role: "user", content: "查一首诗", local: true },
      { role: "assistant", content: "", presentation: meterCard, local: true },
    ],
  };
  assert.equal(conversationMatchesFilter(localConversation, "黄河入海"), true);
  assert.equal(conversationMatchesFilter(localConversation, "没有的词"), false);

  const cipu = getCiPu({ cipai: "忆秦娥" });
  const cipuConversation = {
    title: "查谱",
    messages: [
      { role: "assistant", content: "", presentation: presentTurn([{ name: "getCiPu", ok: true, result: cipu }]) },
    ],
  };
  assert.equal(conversationMatchesFilter(cipuConversation, "忆秦娥"), true);
  assert.equal(conversationMatchesFilter(cipuConversation, "箫声咽"), true, "例词也能搜到");
  assert.equal(conversationMatchesFilter(cipuConversation, ""), true);
});

/* ───────── 产品 P1-2 / P1-10：本地结果带入陪改 ───────── */

test("本地查律的陪改入口会把原诗与真实提问带进输入框", () => {
  const prompt = buildPolishPrompt("夜雨打窗急，孤灯照客愁。", { kind: "poem" });
  assert.match(prompt, /先帮我查这首诗的平仄/);
  assert.match(prompt, /再陪我逐处改到合律/);
  assert.match(prompt, /夜雨打窗急，孤灯照客愁。/);
  assert.equal(buildPolishPrompt("   "), "");

  const ciPrompt = buildPolishPrompt("箫声咽，秦娥梦断秦楼月。", { kind: "ci" });
  assert.match(ciPrompt, /这首词/);
});

test("词谱卡「照着这格填词」会把词牌与谱面信息带入输入框", () => {
  const result = getCiPu({ cipai: "忆秦娥" });
  const card = presentTurn([{ name: "getCiPu", ok: true, result }]);
  const prompt = buildCipuPrompt(card);
  assert.match(prompt, /忆秦娥/);
  assert.match(prompt, /填一首词/);
  assert.match(prompt, /第1格/);
});

/* ───────── 代码 P2-7：本地服务未就绪/拒绝的提示 ───────── */

test("服务未就绪：401 显示真实拒绝原因，不误报成接口没配好", () => {
  const unauthorized = readyBannerText({
    ok: false,
    status: 401,
    data: { error: "缺少访问令牌。" },
  });
  assert.match(unauthorized, /缺少访问令牌/);
  assert.doesNotMatch(unauthorized, /接口还没配好/);

  const serverError = readyBannerText({
    ok: false,
    status: 500,
    data: { error: "内部错误" },
  });
  assert.match(serverError, /HTTP 500/);
  assert.match(serverError, /内部错误/);

  assert.equal(readyBannerText({ ok: true, data: { ready: false } }), "接口还没配好。点这里填写 DeepSeek 密钥。");
  assert.equal(readyBannerText({ ok: true, data: { ready: true } }), "");
});

/* ───────── 产品 P1-7：弹窗焦点循环 ───────── */

test("弹窗 Tab 循环：末尾向前回 0，开头向后回末尾，中间顺移", () => {
  assert.equal(nextFocusIndex(5, 3, false), 4);
  assert.equal(nextFocusIndex(5, 4, false), 0);
  assert.equal(nextFocusIndex(5, 0, true), 4);
  assert.equal(nextFocusIndex(5, 3, true), 2);
  assert.equal(nextFocusIndex(5, -1, false), 0);
  assert.equal(nextFocusIndex(5, -1, true), 4);
  assert.equal(nextFocusIndex(0, 0, false), -1);
});


/* ───────── 复制：本地查律/词谱卡片有可用文本，空内容有反馈 ───────── */

test("复制：本地诗词卡与词谱卡没有回答正文时复制卡片上的内容", () => {
  const poemCard = presentTurn([
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
  ]);
  const localPoem = { role: "assistant", content: "", presentation: poemCard, local: true };
  assert.equal(cardCopyText(poemCard), cardVerseText(poemCard));
  assert.equal(copyTextForMessage(localPoem), cardVerseText(poemCard));
  assert.match(copyTextForMessage(localPoem), /夜雨打窗急/);

  const cipuResult = getCiPu({ cipai: "忆秦娥" });
  const cipuCard = presentTurn([{ name: "getCiPu", ok: true, result: cipuResult }]);
  const localCipu = { role: "assistant", content: "", presentation: cipuCard, local: true };
  const cipuText = copyTextForMessage(localCipu);
  assert.match(cipuText, /忆秦娥/);
  assert.match(cipuText, /中中仄/);
  assert.equal(cardCopyText(cipuCard), cipuText);

  assert.equal(copyTextForMessage({ role: "assistant", content: "普通回答" }), "普通回答");
  assert.equal(copyTextForMessage({ role: "assistant", content: "" }), "");
});
