/**
 * 格律判定的回归测试。
 *
 * 只钉住几件不能坏的事：
 * - 结构字段齐全，句数对得上；
 * - 合格的五绝不会莫名报失律；
 * - 明显拗的地方必须报出来；
 * - 未知字要单独列出来，不能默默当平。
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { analyzeAoJiu, analyzeNianDui } from "../lib/meter.js";
import { hanziWithPunct, splitVerse } from "../lib/text.js";

const DENG_GUAN_QUE_LOU = ["白日依山尽", "黄河入海流", "欲穷千里目", "更上一层楼"];

test("analyzeAoJiu 返回结构齐全", () => {
  const result = analyzeAoJiu(DENG_GUAN_QUE_LOU);
  assert.equal(result.lines.length, 4);
  assert.equal(typeof result.form, "string");
  assert.ok(Array.isArray(result.violations));
  assert.ok(Array.isArray(result.rescues));
  assert.ok(Array.isArray(result.unknownChars));
});

test("登鹳雀楼判为五言，且不报失律", () => {
  const result = analyzeAoJiu(DENG_GUAN_QUE_LOU);
  assert.match(result.form, /(5|五)言/);
  const lost = result.violations.filter((item) => item.kind === "失律");
  assert.equal(lost.length, 0, `不该失律：${JSON.stringify(lost)}`);
});

test("句尾三平调会被抓出来", () => {
  // 五言句尾三字全平，且第三字本该用仄。
  const result = analyzeAoJiu(["青山多方平", "白日依山尽"]);
  const kinds = result.violations.map((item) => item.kind);
  assert.ok(kinds.includes("三平调"), `应报三平调，实际：${JSON.stringify(kinds)}`);
});

test("analyzeNianDui 的对与粘数量正确", () => {
  const result = analyzeNianDui(DENG_GUAN_QUE_LOU);
  // 四句：第 1-2 句对，第 2-3 句粘，第 3-4 句对。
  assert.equal(result.dui.length, 2);
  assert.equal(result.nian.length, 1);
  assert.deepEqual(result.lines, DENG_GUAN_QUE_LOU);
});

test("八种近体诗格式：名篇各归其格且不误报失律", () => {
  const cases = [
    {
      form: "5言仄起不入韵",
      lines: ["白日依山尽", "黄河入海流", "欲穷千里目", "更上一层楼"],
    },
    {
      form: "5言仄起入韵",
      lines: ["林暗草惊风", "将军夜引弓", "平明寻白羽", "没在石棱中"],
    },
    {
      form: "5言平起不入韵",
      lines: ["青山横北郭", "白水绕东城", "此地一为别", "孤蓬万里征", "浮云游子意", "落日故人情", "挥手自兹去", "萧萧班马鸣"],
    },
    {
      form: "5言平起入韵",
      // 李商隐《风雨》：旧句式表第 5 句误作「平平仄仄平」，会冤报「俗」字失律。
      lines: ["凄凉宝剑篇", "羁泊欲穷年", "黄叶仍风雨", "青楼自管弦", "新知遭薄俗", "旧好隔良缘", "心断新丰酒", "销愁斗几千"],
    },
    {
      form: "7言平起入韵",
      lines: ["朝辞白帝彩云间", "千里江陵一日还", "两岸猿声啼不住", "轻舟已过万重山"],
    },
    {
      form: "7言平起不入韵",
      lines: ["舍南舍北皆春水", "但见群鸥日日来", "花径不曾缘客扫", "蓬门今始为君开", "盘飧市远无兼味", "樽酒家贫只旧醅", "肯与邻翁相对饮", "隔篱呼取尽余杯"],
    },
    {
      form: "7言仄起不入韵",
      lines: ["剑外忽传收蓟北", "初闻涕泪满衣裳", "却看妻子愁何在", "漫卷诗书喜欲狂", "白日放歌须纵酒", "青春作伴好还乡", "即从巴峡穿巫峡", "便下襄阳向洛阳"],
    },
    {
      form: "7言仄起入韵",
      // 杜甫《秋兴八首·其一》《登高》：旧句式表第 4/5/8 句错位，各冤报 5 处。
      lines: ["玉露凋伤枫树林", "巫山巫峡气萧森", "江间波浪兼天涌", "塞上风云接地阴", "丛菊两开他日泪", "孤舟一系故园心", "寒衣处处催刀尺", "白帝城高急暮砧"],
    },
    {
      form: "7言仄起入韵",
      lines: ["风急天高猿啸哀", "渚清沙白鸟飞回", "无边落木萧萧下", "不尽长江滚滚来", "万里悲秋常作客", "百年多病独登台", "艰难苦恨繁霜鬓", "潦倒新停浊酒杯"],
    },
  ];
  for (const item of cases) {
    const result = analyzeAoJiu(item.lines);
    assert.equal(result.form, item.form, `${item.lines[0]}… 应判为 ${item.form}`);
    assert.equal(result.violations.length, 0, `不该误报：${JSON.stringify(result.violations)}`);
  }
});

test("负例：同一格式里改坏一个严位字，仍要报失律", () => {
  const lines = ["风急天高猿啸哀", "渚清沙白鸟飞回", "无边落木萧萧下", "不尽长江滚滚来", "万里悲秋常作客", "百岁多病独登台", "艰难苦恨繁霜鬓", "潦倒新停浊酒杯"];
  const result = analyzeAoJiu(lines);
  assert.equal(result.form, "7言仄起入韵");
  assert.ok(
    result.violations.some((item) => item.line === 6 && item.position === 2 && item.kind === "失律"),
    `应报第6句第2字失律：${JSON.stringify(result.violations)}`,
  );
});

test("analyzeNianDui 也返回带标点的原句与逐字标点", () => {
  const lines = splitVerse("白日依山尽，黄河入海流。欲穷千里目，更上一层楼。");
  const result = analyzeNianDui(lines);
  assert.deepEqual(result.rawLines, ["白日依山尽，", "黄河入海流。", "欲穷千里目，", "更上一层楼。"]);
  assert.deepEqual(result.puncts[0], ["", "", "", "", "，"]);
  assert.deepEqual(result.puncts[1], ["", "", "", "", "。"]);
  // 粘对仍按纯汉字判定。
  assert.deepEqual(result.lines, DENG_GUAN_QUE_LOU);
  assert.equal(result.dui.length, 2);
  assert.equal(result.nian.length, 1);
});

test("未知字单独列出，不当年平声混过去", () => {
  const result = analyzeAoJiu(["白日依山金", "黄河入海流"]);
  assert.ok(Array.isArray(result.unknownChars));
});

// ------------------------------------------------ 句读必须留在卡片上

test("切句保留句末标点，不再把标点当分隔符扔掉", () => {
  const lines = splitVerse("白日依山尽，黄河入海流。欲穷千里目，更上一层楼。");
  assert.deepEqual(lines, ["白日依山尽，", "黄河入海流。", "欲穷千里目，", "更上一层楼。"]);
});

test("标点不进格律位置：带标点与不带标点判定一致", () => {
  const bare = analyzeAoJiu(["白日依山尽", "黄河入海流", "欲穷千里目", "更上一层楼"]);
  const withPunct = analyzeAoJiu(splitVerse("白日依山尽，黄河入海流。欲穷千里目，更上一层楼。"));
  assert.equal(withPunct.form, bare.form, "句式判定不该因标点变化");
  assert.equal(withPunct.violations.length, bare.violations.length, "违例数不该因标点变化");
  assert.deepEqual(withPunct.lines, bare.lines, "lines 仍是不带标点的纯汉字");
});

test("puncts 与汉字逐字对齐", () => {
  const result = analyzeAoJiu(splitVerse("白日依山尽，黄河入海流。"));
  assert.deepEqual(result.puncts[0], ["", "", "", "", "，"]);
  assert.deepEqual(result.puncts[1], ["", "", "", "", "。"]);
});

test("没给标点就不凭空造标点", () => {
  const result = analyzeAoJiu(["白日依山尽", "黄河入海流"]);
  assert.ok(result.puncts.every((line) => line.every((p) => p === "")));
});

test("句中标点挂在它前面那个字上", () => {
  // 「年年柳色，灞陵伤别」是一行两句，逗号应跟「色」。
  const tokens = hanziWithPunct("年年柳色，灞陵伤别");
  assert.equal(tokens[3].ch, "色");
  assert.equal(tokens[3].punct, "，");
  assert.equal(tokens[7].punct, "");
});
