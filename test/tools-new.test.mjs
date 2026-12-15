/**
 * 新增格律能力的回归测试：换字候选、词谱浏览、重字检查、三仄尾。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { analyzeAoJiu, analyzeChongzi } from "../lib/meter.js";
import { getCiPu } from "../lib/cipu.js";
import { suggestChars } from "../lib/suggest.js";
import { presentTurn } from "../lib/present.js";
import { POETRY_SYSTEM_PROMPT } from "../agent.js";
import { executeTool } from "../tools.js";

test("三仄尾标成建议，不算硬伤", () => {
  // 家书久未至：平平仄仄仄，句尾三字皆仄。
  const result = analyzeAoJiu(["夜雨打窗急", "孤灯照客愁", "家书久未至", "梦里到江楼"]);
  const sanzei = result.violations.find((item) => item.kind === "三仄尾");
  assert.ok(sanzei, `应报三仄尾，实际：${JSON.stringify(result.violations)}`);
  assert.equal(sanzei.soft, true);
  assert.equal(sanzei.line, 3);
  assert.equal(sanzei.position, 3);

  const card = presentTurn([{ name: "findAoJiu", ok: true, result }]);
  const row = card.issues.find((item) => item.kind === "三仄尾");
  assert.equal(row.fault, false, "三仄尾在卡片里不标成硬伤");
});

test("三仄尾不会和拗而未救重复报同一处", () => {
  const result = analyzeAoJiu(["夜雨打窗急", "孤灯照客愁", "家书久未至", "梦里到江楼"]);
  const atThird = result.violations.filter((item) => item.line === 3 && item.position === 3);
  assert.equal(atThird.length, 1, `同一处只报一次：${JSON.stringify(atThird)}`);
});

test("三平调仍然是硬伤", () => {
  const result = analyzeAoJiu(["青山多方平", "白日依山尽"]);
  const sanping = result.violations.find((item) => item.kind === "三平调");
  assert.ok(sanping);
  assert.equal(sanping.soft, undefined);
});

test("重字：全篇无重字时干净", () => {
  const result = analyzeChongzi(["白日依山尽", "黄河入海流", "欲穷千里目", "更上一层楼"]);
  assert.equal(result.clean, true);
  assert.equal(result.repeated.length, 0);
  assert.match(result.detail, /没有重字/);
});

test("重字：韵脚重字是硬伤", () => {
  const result = analyzeChongzi(["白日依山尽", "黄河入海流", "欲穷千里目", "更上层楼流"]);
  const liu = result.repeated.find((item) => item.char === "流");
  assert.ok(liu, "「流」重复应报出来");
  assert.equal(liu.severity, "hard");
  assert.deepEqual(liu.atFeet, [2, 4]);
  assert.equal(result.clean, false);
});

test("重字：一般重字是建议，叠字是修辞", () => {
  const soft = analyzeChongzi(["白日依山尽", "黄河入海流", "欲穷千里目", "更上白楼"]);
  const bai = soft.repeated.find((item) => item.char === "白");
  assert.equal(bai.severity, "soft");

  const redu = analyzeChongzi(["寻寻觅觅", "冷冷清清", "凄凄惨惨戚戚"]);
  assert.equal(redu.clean, true, "叠字不算毛病");
  assert.ok(redu.repeated.every((item) => item.severity === "rhetoric"));
  assert.match(redu.detail, /叠字/);
});

test("换字候选：同韵同调，按诗集常用度排序", () => {
  const result = suggestChars({ tone: "平", rhyme: "下平十一尤", limit: 20 });
  assert.equal(result.found, true);
  assert.ok(result.total > 20);
  for (const item of result.items) {
    assert.ok(item.rhymes.includes("下平十一尤"), `「${item.char}」应在十一尤`);
    assert.ok(item.tones.includes("平"), `「${item.char}」应是平声`);
  }
  for (let index = 1; index < result.items.length; index += 1) {
    assert.ok(
      result.items[index - 1].rank <= result.items[index].rank,
      "应按常用度降序",
    );
  }
});

test("换字候选：要仄时入声字也算数", () => {
  const result = suggestChars({ tone: "仄", limit: 40 });
  const tones = new Set(result.items.flatMap((item) => item.tones));
  assert.ok(tones.has("仄"), "应含上声、去声");
  assert.ok(tones.has("入"), "入声作仄，也应入选");
});

test("换字候选：avoid 避开诗中已有的字", () => {
  const poem = "夜雨打窗急孤灯照客愁家书久未至梦里到江楼";
  const result = suggestChars({ tone: "平", rhyme: "下平十一尤", avoid: poem, limit: 30 });
  for (const item of result.items) {
    assert.ok(!poem.includes(item.char), `「${item.char}」已在诗中，不该再出现`);
  }
});

test("换字候选：查不到的韵部如实说明，不编造", () => {
  const result = suggestChars({ tone: "平", rhyme: "下平九十九" });
  assert.equal(result.found, false);
  assert.equal(result.items.length, 0);
  assert.match(result.detail, /没有这个韵部/);
});

test("换字候选：声调必填", () => {
  assert.throws(() => suggestChars({}), /tone/);
});

test("词谱浏览：给谱面、字数、韵脚位置和例词", () => {
  const result = getCiPu({ cipai: "忆秦娥", book: "钦定词谱", variant: 1 });
  assert.equal(result.found, true);
  assert.equal(result.matched, true);
  assert.equal(result.forms.length, 1);

  const form = result.forms[0];
  assert.equal(form.book, "钦定词谱");
  assert.equal(form.length, 46);
  assert.equal(form.feetCount, 8);
  // 李白《忆秦娥》韵脚：咽、月、月、别、节、绝、绝、阙。
  assert.deepEqual(form.feet.map((foot) => foot.at), [3, 10, 13, 21, 28, 35, 38, 46]);
  assert.ok(form.example.includes("箫声咽"));
  assert.ok(form.lines.every((line) => /^[\u4e00-\u9fff平仄中]+$/.test(line.pattern)));
  assert.equal(form.lines.filter((line) => line.endsOnRhyme).length, 8);
});

test("词谱浏览：别名可查，未收录不编造", () => {
  const byAlias = getCiPu({ cipai: "秦楼月" });
  assert.equal(byAlias.found, true);
  assert.ok(byAlias.aliases.includes("忆秦娥"));

  const missing = getCiPu({ cipai: "这不是词牌" });
  assert.equal(missing.found, false);
  assert.match(missing.detail, /未收录/);
});

test("词谱浏览：限定词谱后只列那一部", () => {
  const qin = getCiPu({ cipai: "忆秦娥", book: "钦定词谱" });
  assert.ok(qin.forms.every((form) => form.book === "钦定词谱"));

  const unknownBook = getCiPu({ cipai: "忆秦娥", book: "花间集" });
  assert.equal(unknownBook.found, false);
  assert.match(unknownBook.detail, /只收录两部词谱/);
});

test("词谱结果能收成卡片", () => {
  const card = presentTurn([{ name: "getCiPu", ok: true, result: getCiPu({ cipai: "忆秦娥" }) }]);
  assert.equal(card.type, "meter");
  assert.equal(card.variant, "cipu");
  assert.equal(card.matched, true);
  assert.equal(card.form, "忆秦娥");
  assert.ok(card.forms.length > 1);
  assert.ok(card.forms[0].lines.length > 0);
});

test("三个新工具都已注册，可以按名调用", async () => {
  const names = ["getCiPu", "suggestChars", "checkChongzi"];
  for (const name of names) {
    const args = name === "getCiPu"
      ? { cipai: "忆秦娥" }
      : name === "suggestChars"
        ? { tone: "平", limit: 3 }
        : { lines: ["白日依山尽", "黄河入海流"] };
    const raw = await executeTool(name, args);
    const parsed = JSON.parse(raw);
    assert.equal(typeof parsed, "object", `${name} 应返回 JSON`);
  }
});

test("重字提示词不再要求定稿重复调用，checkChongzi 注释如实说明", () => {
  assert.doesNotMatch(POETRY_SYSTEM_PROMPT, /用户定稿时，用 checkChongzi 查一遍重字/);
  assert.match(POETRY_SYSTEM_PROMPT, /诗卡会自动附带重字检查结果/);
  assert.match(POETRY_SYSTEM_PROMPT, /不必重复调用/);

  const source = readFileSync(new URL("../tools.js", import.meta.url), "utf8");
  const fnIndex = source.indexOf("async function checkChongziTool");
  assert.ok(fnIndex > 0, "应找到 checkChongziTool 函数");
  const docStart = source.lastIndexOf("/**", fnIndex);
  assert.ok(docStart >= 0, "应找到 checkChongziTool 的函数注释");
  const doc = source.slice(docStart, fnIndex);
  assert.match(doc, /重字/);
  assert.doesNotMatch(doc, /按字面检索诗句/);
});
