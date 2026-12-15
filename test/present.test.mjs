import test from "node:test";
import assert from "node:assert/strict";
import { analyzeAoJiu, analyzeNianDui } from "../lib/meter.js";
import { presentTurn } from "../lib/present.js";
import { splitVerse } from "../lib/text.js";
import { checkCi } from "../lib/cipu.js";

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

/**
 * 模拟陪改回合：先查原稿，再验证一个候选改法。
 */
function polishTrace() {
  return [
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
    { name: "checkYun", ok: true, result: YUN },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(CANDIDATE) },
  ];
}

test("陪改时卡片停在最先检查的原稿，不跟到最后验证的候选", () => {
  const card = presentTurn(polishTrace(), { task: "polish" });
  assert.equal(card.type, "meter");
  const text = card.lines.map((line) => line.map((item) => item.ch).join("")).join("/");
  assert.equal(text, ORIGINAL.join("/"));
  assert.equal(card.issues.length, 1);
  assert.equal(card.issues[0].line, 3);
  assert.equal(card.issues[0].position, 3);
});

test("润色的建议排在卡片之后，创作的诗作排在卡片之前", () => {
  assert.equal(presentTurn(polishTrace(), { task: "polish" }).answerAfterCard, true);
  assert.equal(presentTurn(polishTrace(), { task: "polish" }).answerBeforeCard, undefined);
  assert.equal(presentTurn(polishTrace(), { task: "create" }).answerBeforeCard, true);
  assert.equal(presentTurn(polishTrace(), { task: "create" }).answerAfterCard, undefined);
});

test("纯格律核查既不前置也不后置建议，报告留在卡片内", () => {
  const card = presentTurn(polishTrace(), { task: "check" });
  assert.equal(card.answerBeforeCard, undefined);
  assert.equal(card.answerAfterCard, undefined);
});

test("检索结果收成 search 卡片，建议排在卡片后", () => {
  const card = presentTurn([
    {
      name: "searchPoemLines",
      ok: true,
      result: {
        query: "明月几时有",
        mode: "exact",
        found: true,
        count: 1,
        items: [{
          author: "苏轼",
          title: "水调歌头",
          source: "宋词",
          line: "明月几时有，把酒问青天。",
          before: "",
          after: "",
          match: "line",
        }],
      },
    },
  ]);
  assert.equal(card.type, "search");
  assert.equal(card.variant, "exact");
  assert.equal(card.items[0].line, "明月几时有，把酒问青天。");
  assert.equal(card.answerAfterCard, true);
});

test("词韵校验单独调用也能成韵部卡", () => {
  const card = presentTurn([
    {
      name: "checkCiYun",
      ok: true,
      result: {
        book: "词林正韵",
        rhymeChars: ["东", "同"],
        sameRhyme: true,
        uniformTone: "平",
        rhyme: ["第一部"],
        options: [
          { char: "东", rhymes: ["第一部"], tones: ["平"] },
          { char: "同", rhymes: ["第一部"], tones: ["平"] },
        ],
        detail: "可以同入：第一部（平声）。",
      },
    },
  ]);
  assert.equal(card.type, "meter");
  assert.equal(card.variant, "rhyme");
  assert.equal(card.yun.book, "词林正韵");
  assert.equal(card.yun.sameRhyme, true);
});

// ------------------------------------------------ 卡片上的句读

test("诗词卡要带句读，标点挂在它前面那个字上", () => {
  const lines = splitVerse("白日依山尽，黄河入海流。欲穷千里目，更上一层楼。");
  const card = presentTurn([
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(lines) },
    { name: "checkNianDui", ok: true, result: analyzeNianDui(lines) },
  ]);
  const text = card.lines.map((line) => line.map((item) => `${item.ch}${item.punct || ""}`).join(""));
  assert.deepEqual(text, ["白日依山尽，", "黄河入海流。", "欲穷千里目，", "更上一层楼。"]);
});

test("只调用 checkNianDui 的回合，卡片也带句读", () => {
  const lines = splitVerse("白日依山尽，黄河入海流。欲穷千里目，更上一层楼。");
  const card = presentTurn([
    { name: "checkNianDui", ok: true, result: analyzeNianDui(lines) },
  ]);
  assert.equal(card.type, "meter");
  const text = card.lines.map((line) => line.map((item) => `${item.ch}${item.punct || ""}`).join(""));
  assert.deepEqual(text, ["白日依山尽，", "黄河入海流。", "欲穷千里目，", "更上一层楼。"]);
});

test("词牌卡同样带句读", () => {
  const result = checkCi({
    cipai: "忆秦娥",
    text: "箫声咽，秦娥梦断秦楼月。秦楼月，年年柳色，灞陵伤别。乐游原上清秋节，咸阳古道音尘绝。音尘绝，西风残照，汉家陵阙。",
  });
  const card = presentTurn([{ name: "checkCiPu", ok: true, result }]);
  assert.equal(card.variant, "ci");
  const text = card.lines.map((line) => line.map((item) => `${item.ch}${item.punct || ""}`).join(""));
  assert.ok(text.some((line) => line.includes("，")), "词牌卡要有逗号");
  assert.ok(text.some((line) => line.includes("。")), "词牌卡要有句号");
  // 句读不能影响平仄判定。
  assert.equal(card.issues.length, 0, `平仄应相合，实际：${JSON.stringify(card.issues)}`);
});

// ------------------------------------------------ 终稿（latestLines）必须覆盖全篇

test("诗卡：只有初检时 latestLines 为空；半首复核不覆盖，全篇复核才记终稿", () => {
  const initial = presentTurn([
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
  ], { task: "polish" });
  assert.deepEqual(initial.latestLines, [], "初检稿本身不算终稿");
  assert.equal(
    initial.lines.map((line) => line.map((item) => item.ch).join("")).join("/"),
    ORIGINAL.join("/"),
  );

  const half = presentTurn([
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(CANDIDATE.slice(0, 2)) },
  ], { task: "polish" });
  assert.deepEqual(half.latestLines, [], "半首复核不覆盖全篇");

  const full = presentTurn([
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(CANDIDATE) },
  ], { task: "polish" });
  assert.deepEqual(full.latestLines, CANDIDATE);
  assert.ok(
    full.lines.some((line) => line.some((item) => item.ch === "未")),
    "卡片显示的仍是初检原稿",
  );

  const trailingHalf = presentTurn([
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(CANDIDATE) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(CANDIDATE.slice(0, 2)) },
  ], { task: "polish" });
  assert.deepEqual(trailingHalf.latestLines, CANDIDATE, "最后一条半首复核应被忽略");
});

test("诗卡：只带粘对检查时，初检之后的整篇复核同样算终稿", () => {
  const card = presentTurn([
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
    { name: "checkNianDui", ok: true, result: analyzeNianDui(CANDIDATE) },
  ], { task: "polish" });
  assert.deepEqual(card.latestLines, CANDIDATE);
});

test("诗卡：反向工具顺序的两次初检都不算终稿，半首改稿复核也不覆盖全篇", () => {
  const aoFirst = presentTurn([
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
  ], { task: "polish" });
  const nianDuiFirst = presentTurn([
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
  ], { task: "polish" });
  assert.deepEqual(aoFirst.latestLines, [], "findAoJiu 在前时，后来的同文初检不算终稿");
  assert.deepEqual(nianDuiFirst.latestLines, [], "checkNianDui 在前时，后来的同文初检不算终稿");

  const halfAfterBoth = presentTurn([
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(CANDIDATE.slice(0, 2)) },
  ], { task: "polish" });
  assert.deepEqual(halfAfterBoth.latestLines, [], "两次同文初检后接半首改稿复核，仍不算终稿");
});

test("诗卡：全篇候选复核后末尾再查原稿，不覆盖已验证的改稿", () => {
  const trailingPairsOriginal = presentTurn([
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(CANDIDATE) },
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
  ], { task: "polish" });
  assert.deepEqual(trailingPairsOriginal.latestLines, CANDIDATE, "末尾复查原稿不应覆盖候选改稿");

  const trailingAoOriginal = presentTurn([
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(CANDIDATE) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
  ], { task: "polish" });
  assert.deepEqual(trailingAoOriginal.latestLines, CANDIDATE);
});

test("诗卡：轨迹以首条格律检查为基准，另一工具首次初检不算改稿终稿", () => {
  const swapped = presentTurn([
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(CANDIDATE) },
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
  ], { task: "polish" });
  const swappedText = swapped.lines.map((line) => line.map((item) => item.ch).join("")).join("/");
  assert.equal(swappedText, CANDIDATE.join("/"), "首条格律检查决定卡片展示基准");
  assert.deepEqual(swapped.latestLines, [], "checkNianDui 首次出现对原稿的检查不算改稿终稿");

  const firstNianDui = presentTurn([
    { name: "checkNianDui", ok: true, result: analyzeNianDui(ORIGINAL) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(CANDIDATE) },
  ], { task: "polish" });
  const firstText = firstNianDui.lines.map((line) => line.map((item) => item.ch).join("")).join("/");
  assert.equal(firstText, ORIGINAL.join("/"), "checkNianDui 在前时同样取它作为基准");
  assert.deepEqual(firstNianDui.latestLines, [], "findAoJiu 首次出现对候选的检查不算改稿复核证据");

  const sameTool = presentTurn([
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(CANDIDATE) },
    { name: "findAoJiu", ok: true, result: analyzeAoJiu(ORIGINAL) },
  ], { task: "polish" });
  assert.deepEqual(sameTool.latestLines, ORIGINAL, "同一工具后续整篇检查仍按最后一条改稿证据");
});

const CI_TEXT = "箫声咽，秦娥梦断秦楼月。秦楼月，年年柳色，灞陵伤别。乐游原上清秋节，咸阳古道音尘绝。音尘绝，西风残照，汉家陵阙。";
const CI_REVISED = CI_TEXT.replace("清秋节", "清秋夜");

test("词卡：初检后整阕复核记入 latestLines，残句/未匹配复核不覆盖，卡片仍显示初检", () => {
  const original = checkCi({ cipai: "忆秦娥", text: CI_TEXT });
  const revised = checkCi({ cipai: "忆秦娥", text: CI_REVISED });
  const excerpt = checkCi({ cipai: "忆秦娥", text: "西风残照，汉家陵阙。" });

  const initial = presentTurn([{ name: "checkCiPu", ok: true, result: original }], { task: "polish" });
  assert.equal(initial.latestLines.length, 0, "只有初检时不把初检当终稿");

  const card = presentTurn([
    { name: "checkCiPu", ok: true, result: original },
    { name: "checkCiPu", ok: true, result: revised },
    { name: "checkCiPu", ok: true, result: excerpt },
  ], { task: "polish" });
  assert.equal(card.variant, "ci");
  assert.equal(card.latestLines.length, 10);
  assert.ok(card.latestLines.some((line) => line.includes("清秋夜")));
  assert.ok(!card.latestLines.some((line) => line.includes("清秋节")));
  assert.ok(
    card.lines.some((row) => row.map((item) => `${item.ch}${item.punct}`).join("").includes("清秋节")),
    "词卡显示仍停在初检稿",
  );
});

test("词卡：连续原稿复查不算终稿，整阕改稿后再查原稿仍取改稿", () => {
  const original = checkCi({ cipai: "忆秦娥", text: CI_TEXT });
  const revised = checkCi({ cipai: "忆秦娥", text: CI_REVISED });

  const repeatedOriginal = presentTurn([
    { name: "checkCiPu", ok: true, result: original },
    { name: "checkCiPu", ok: true, result: original },
  ], { task: "polish" });
  assert.deepEqual(repeatedOriginal.latestLines, [], "连续两次原稿检查都不算终稿");

  const trailingOriginal = presentTurn([
    { name: "checkCiPu", ok: true, result: original },
    { name: "checkCiPu", ok: true, result: revised },
    { name: "checkCiPu", ok: true, result: original },
  ], { task: "polish" });
  assert.equal(trailingOriginal.latestLines.length, 10);
  assert.ok(trailingOriginal.latestLines.some((line) => line.includes("清秋夜")));
  assert.ok(!trailingOriginal.latestLines.some((line) => line.includes("清秋节")), "末尾原稿复查不应覆盖改稿");
});
