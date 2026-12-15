/**
 * 换字候选：模型按整句整诗想出候选字，本地只校验格律。
 *
 * 这里刻意不测「意思像不像」——那是模型的事，本地不做，也测不了。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { suggestChars } from "../lib/suggest.js";
import { getToolDefinitions, executeTool } from "../tools.js";

const POEM = "孤灯照客愁，夜雨打窗急。家书久未至，千里梦归期。";

// ---------------------------------------------------------------- verify 模式

test("传了 candidates 就逐个校验，不返回字表", () => {
  const r = suggestChars({ tone: "平", candidates: "秋流愁", avoid: POEM });
  assert.equal(r.mode, "verify");
  assert.ok(r.items.length > 0);
  // 字表模式才有 total，verify 模式不该有。
  assert.equal(r.total, undefined);
});

test("verify 模式只放行合乎格律的字", () => {
  const r = suggestChars({ tone: "平", rhyme: "下平十一尤", candidates: "秋流照映", avoid: POEM });
  const passed = r.items.map((i) => i.char);
  const rejected = r.rejected.map((x) => x.char);
  // 秋、流都在下平十一尤且平声；照、映是仄声，应被拒。
  assert.ok(passed.includes("秋"), "秋应通过");
  assert.ok(passed.includes("流"), "流应通过");
  assert.ok(rejected.includes("照"), "照是仄声应被拒");
  assert.ok(rejected.includes("映"), "映是仄声应被拒");
});

test("被拒的字要说明它实际的声调韵部", () => {
  // 注意 avoid 不能含「照」，否则会先被重字拦下，测不到声调拒绝。
  const r = suggestChars({ tone: "平", rhyme: "下平十一尤", candidates: "照" });
  assert.equal(r.items.length, 0);
  const rej = r.rejected.find((x) => x.char === "照");
  assert.ok(rej, "照应被拒");
  assert.ok(rej.reason.includes("仄"), `拒绝原因要写明是仄声，实际：${rej.reason}`);
  assert.ok(Array.isArray(rej.readings) && rej.readings.length > 0, "应给出实际读音");
});

test("韵书不收的字，说明是不收而不是声调不对", () => {
  const r = suggestChars({ tone: "平", candidates: "燃", avoid: POEM });
  const rej = r.rejected.find((x) => x.char === "燃");
  assert.ok(rej, "燃不在平水韵，应被拒");
  assert.ok(rej.reason.includes("不收"), `应说明韵书不收，实际：${rej.reason}`);
});

test("avoid 里的字被拒，理由是重字", () => {
  const r = suggestChars({ tone: "平", candidates: "愁", avoid: POEM });
  const rej = r.rejected.find((x) => x.char === "愁");
  assert.ok(rej, "愁已在诗中，应被拒");
  assert.ok(rej.reason.includes("重字"), `应说明会成重字，实际：${rej.reason}`);
});

test("全部被拒时，detail 要给出可操作的下一步", () => {
  const r = suggestChars({ tone: "平", rhyme: "下平十一尤", candidates: "照映影" });
  assert.equal(r.found, false);
  assert.ok(r.detail.includes("不带 rhyme"), `应提示可以放开韵部，实际：${r.detail}`);
  assert.ok(r.detail.includes("candidates"), `应提示可以换一批候选字，实际：${r.detail}`);
});

test("近体诗要仄时入声字也算", () => {
  const r = suggestChars({ tone: "仄", candidates: "客月雪", avoid: "孤灯照愁" });
  const passed = r.items.map((i) => i.char);
  assert.ok(passed.includes("客"), "客是入声，要仄时应放行");
});

test("verify 结果只带格律事实，不带意思评判", () => {
  const r = suggestChars({ tone: "平", candidates: "秋流", avoid: POEM });
  for (const item of r.items) {
    // 统计层已拆掉：不应再有共现强度、情感、情感同向这些伪精度字段。
    assert.equal(item.contextFit, undefined, "不应再有共现强度");
    assert.equal(item.emotion, undefined, "不应再有情感坐标");
    assert.equal(item.moodFit, undefined, "不应再有情感同向判断");
    assert.equal(typeof item.rank, "number", "字频排名可以留，它只是常用度");
  }
});

// ---------------------------------------------------------------- 字表模式

test("不传 candidates 就列出该韵部收字", () => {
  const r = suggestChars({ tone: "平", rhyme: "下平十一尤", avoid: POEM, limit: 10 });
  assert.equal(r.mode, "pool");
  assert.ok(r.items.length > 0 && r.items.length <= 10);
  assert.ok(r.total > r.items.length, "total 应是全部收字数");
  assert.ok(r.detail.includes("不是按意思排"), "要明说字表不是按意思排的");
});

test("字表避开诗中已有的字", () => {
  const r = suggestChars({ tone: "平", rhyme: "下平十一尤", avoid: POEM, limit: 60 });
  const chars = r.items.map((i) => i.char);
  assert.ok(!chars.includes("愁"), "愁已在诗中，不该再出现");
});

test("韵部不存在时如实说明", () => {
  const r = suggestChars({ tone: "平", rhyme: "下平九十九" });
  assert.equal(r.found, false);
  assert.ok(r.detail.includes("没有这个韵部"));
});

test("声调与韵部不匹配时如实说明", () => {
  const r = suggestChars({ tone: "入", rhyme: "下平十一尤" });
  assert.equal(r.found, false);
  assert.ok(r.detail.includes("没有入声"), `应说明该韵部没有入声，实际：${r.detail}`);
});

test("缺 tone 时抛出可读的错误", () => {
  assert.throws(() => suggestChars({}), /tone/);
});

// ---------------------------------------------------------------- 工具注册

test("suggestChars 已注册，说明里强调看整体", () => {
  const tools = getToolDefinitions();
  const suggest = tools.find((t) => t.function.name === "suggestChars");
  assert.ok(suggest, "suggestChars 应已注册");
  const desc = suggest.function.description;
  assert.ok(desc.includes("整句整诗"), "工具说明要强调看整体");
  assert.ok(desc.includes("只校验格律"), "要写明本地只管格律");
  assert.ok(!desc.includes("共现"), "说明里不该再提共现强度");
  // 「情感不跑」是让模型自己判断；不该出现的是「工具给出情感数据」的说法。
  assert.ok(!desc.includes("情感偏哪头"), "说明里不该再提工具给出情感倾向");
  assert.ok(!desc.includes("是否同向"), "说明里不该再提情感同向判断");
});

test("工具定义里已经没有统计层与典故反查", () => {
  const names = getToolDefinitions().map((t) => t.function.name);
  assert.ok(!names.includes("suggestAllusions"), "典故反查已拆掉，不该再注册");
  // suggestChars 的参数里也不该再有 line / poem。
  const suggest = getToolDefinitions().find((t) => t.function.name === "suggestChars");
  const props = suggest.function.parameters.properties;
  assert.equal(props.line, undefined, "不该再有 line 参数");
  assert.equal(props.poem, undefined, "不该再有 poem 参数");
});

test("通过 executeTool 调 suggestChars 能走通", async () => {
  const raw = await executeTool("suggestChars", { tone: "平", candidates: "秋", avoid: POEM });
  const payload = JSON.parse(typeof raw === "string" ? raw : JSON.stringify(raw));
  const body = payload.result ?? payload;
  assert.equal(body.mode, "verify");
  assert.ok(body.items.some((i) => i.char === "秋"));
});
