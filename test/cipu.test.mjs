/**
 * 词谱解析的回归测试。
 *
 * 谱面 marks 里夹着「句」「读」「叠」「韵」「叶」「换平韵」等标注；早先只挑平/仄/中三个字，
 * 把「平韵」「仄韵」里的声调也当成了谱字，导致整格平仄后移、字数虚增。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { checkCi, getCiPu, parseCipuFormPieces } from "../lib/cipu.js";

const DATA = JSON.parse(readFileSync(new URL("../data/cipu.json", import.meta.url), "utf8"));

function formOf(name, book, variant) {
  const tune = DATA.tunes.find((item) => (item.names || []).includes(name));
  return tune[book][variant - 1];
}

function exampleLineLengths(example) {
  return String(example || "")
    .split(/[，。！？、；：,.;!?]+/)
    .map((part) => part.replace(/\s+/g, ""))
    .filter(Boolean)
    .map((part) => [...part].length);
}

test("词谱解析：句读标注拆句、韵前冗余声调按例词字数裁掉", () => {
  const split = parseCipuFormPieces({
    marks: ["平中仄句平中仄叠中仄仄平平韵"],
    example: "",
  });
  assert.deepEqual(split.map((row) => row.join("")), ["平中仄", "平中仄", "中仄仄平平"]);

  // 「仄韵」里的仄是标注而不是谱字：例词只有 7 字，应裁成 7 个符号。
  const trimmed = parseCipuFormPieces({
    marks: ["中平中仄平平仄仄韵"],
    example: "平林漠漠烟如织。",
  });
  assert.deepEqual(trimmed, [["中", "平", "中", "仄", "平", "平", "仄"]]);
});

test("菩萨蛮：八句 7/7/5/5/5/5/5/5，不再把「韵」前的声调算成谱字", () => {
  const form = getCiPu({ cipai: "菩萨蛮", book: "钦定词谱", variant: 1 }).forms[0];
  assert.equal(form.length, 44);
  assert.deepEqual(form.lines.map((line) => line.length), [7, 7, 5, 5, 5, 5, 5, 5]);
  assert.equal(form.pattern, "中平中仄平平仄 / 中平中仄平平仄 / 中仄仄平平 / 中平中仄平 / 中平平仄仄 / 中仄中平仄 / 中仄仄平平 / 中平中仄平");
  // 数据里韵脚是 0-based，导出为 1-based。
  assert.deepEqual(form.feet.map((foot) => foot.at), [19, 24, 39, 44, 7, 14, 29, 34]);
  assert.equal(form.lines.filter((line) => line.endsOnRhyme).length, 8);
});

test("常见词牌逐格对齐：句数、字数、韵脚与例词一致", () => {
  const cases = [
    { cipai: "菩萨蛮", lines: [7, 7, 5, 5, 5, 5, 5, 5] },
    { cipai: "清平乐", lines: [4, 5, 7, 6, 6, 6, 6, 6] },
    { cipai: "相见欢", lines: [6, 3, 6, 3, 3, 3, 3, 6, 3] },
    { cipai: "南乡子", lines: [4, 7, 7, 2, 7] },
    { cipai: "水调歌头", lines: [5, 5, 4, 7, 6, 6, 5, 5, 5, 3, 3, 3, 4, 7, 6, 6, 5, 5, 5] },
    { cipai: "荷叶杯", lines: [6, 2, 3, 7, 2, 3] },
    { cipai: "忆秦娥", lines: [3, 7, 3, 4, 4, 7, 7, 3, 4, 4] },
  ];
  for (const item of cases) {
    const rawForm = formOf(item.cipai, "qin", 1);
    const form = getCiPu({ cipai: item.cipai, book: "钦定词谱", variant: 1 }).forms[0];
    assert.deepEqual(form.lines.map((line) => line.length), item.lines, `${item.cipai} 句长`);
    assert.equal(form.length, item.lines.reduce((sum, n) => sum + n, 0), `${item.cipai} 总字数`);

    const rawFeet = rawForm.groups.flat().map((pos) => ({ at: Math.abs(pos) + 1, xie: pos < 0 }));
    assert.deepEqual(form.feet, rawFeet, `${item.cipai} 韵脚坐标`);
    let cursor = 0;
    const footAt = new Set(form.feet.map((foot) => foot.at));
    for (const line of form.lines) {
      cursor += line.length;
      assert.equal(line.endsOnRhyme, footAt.has(cursor), `${item.cipai} 第${line.line}句韵脚标记`);
      assert.match(line.pattern, /^[平仄中]+$/);
    }

    const report = checkCi({ cipai: item.cipai, text: rawForm.example, book: "钦定词谱", variant: 1 });
    assert.equal(report.variant, 1);
    assert.equal(report.badCount, 0, `${item.cipai} 例词不该报不合谱：${JSON.stringify(report.issues.slice(0, 3))}`);
    assert.deepEqual(report.lines.map((line) => line.length), item.lines, `${item.cipai} 核对时句长`);
  }
});

test("叠句与换韵标注不占谱字位置", () => {
  // 忆秦娥第三句「秦楼月」是叠句，三字；不得把「叠」或后一句的声调混进来。
  const form = getCiPu({ cipai: "忆秦娥", book: "钦定词谱", variant: 1 }).forms[0];
  assert.equal(form.lines[2].pattern, "平平仄");
  assert.equal(form.lines[2].length, 3);
  assert.equal(form.lines[2].endsOnRhyme, true);

  // 菩萨蛮下片换平韵：「换平韵」整段是标注，第七句仍是五字。
  const ban = parseCipuFormPieces(formOf("菩萨蛮", "qin", 1));
  assert.equal(ban[6].join(""), "中仄仄平平");
});

test("全量词谱不变量：解析出的句长与例词一致，韵脚落在句末", () => {
  // 四格原始数据本身有缺损，不参与对齐断言：
  // - 贺圣朝·钦谱第9格：例词末尾多出三句，谱面只录了前九句；
  // - 雨中花令·钦谱第11格：marks 混入词句文字，groups 下标超过全词字数；
  // - 水龙吟·钦谱第24格：例词末句多一个「些」声，谱面未录；
  // - 瑞鹤仙·钦谱第15格：例词末句多一个「也」声，谱面未录。
  const EXPECTED_MISMATCH_IDS = ["贺圣朝|qin|9", "水龙吟|qin|24", "瑞鹤仙|qin|15", "雨中花令|qin|11"];
  const EXPECTED_BAD_FEET = [
    "雨中花令|qin|11@28",
    "雨中花令|qin|11@36",
    "雨中花令|qin|11@44",
    "雨中花令|qin|11@53",
    "雨中花令|qin|11@60",
  ];

  const mismatches = [];
  const badFeet = [];
  let formsChecked = 0;
  for (const tune of DATA.tunes) {
    for (const book of ["qin", "long"]) {
      (tune[book] || []).forEach((form, index) => {
        formsChecked += 1;
        const id = `${tune.names[0]}|${book}|${index + 1}`;
        const pieces = parseCipuFormPieces(form);
        assert.ok(pieces.length > 0, `${id} 应解析出句子`);
        for (const row of pieces) {
          assert.ok(row.length > 0, `${id} 不该有空句`);
          assert.ok(row.every((ch) => ch === "平" || ch === "仄" || ch === "中"), `${id} 只能含平仄中`);
        }
        const lengths = pieces.map((row) => row.length);
        const expected = exampleLineLengths(form.example);
        if (JSON.stringify(lengths) !== JSON.stringify(expected)) mismatches.push(id);

        const ends = new Set();
        let cursor = 0;
        for (const row of pieces) {
          cursor += row.length;
          ends.add(cursor - 1);
        }
        for (const group of form.groups || []) {
          for (const pos of group) {
            if (!ends.has(Math.abs(pos))) badFeet.push(`${id}@${Math.abs(pos)}`);
          }
        }
      });
    }
  }

  assert.ok(formsChecked > 2500, `应遍历全量词谱，实际 ${formsChecked} 格`);
  assert.deepEqual(mismatches.sort(), EXPECTED_MISMATCH_IDS.sort());
  assert.deepEqual(badFeet.sort(), EXPECTED_BAD_FEET.sort());
});
