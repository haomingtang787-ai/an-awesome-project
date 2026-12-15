import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { CliPrinter, cliNotice } from "../lib/cli-output.js";

function makePrinter() {
  const out = [];
  const err = [];
  const printer = new CliPrinter({
    write: (text) => out.push(text),
    writeError: (text) => err.push(text),
  });
  return { printer, text: () => out.join(""), errors: () => err.join("") };
}

test("命令行未尽提示：输出上限与中途断流分开说明，完整回答不提示", () => {
  assert.match(cliNotice({ finishReason: "length" }), /输出上限/);
  assert.match(cliNotice({ finishReason: "length", truncated: true }), /输出上限/);
  assert.match(cliNotice({ finishReason: "interrupted", truncated: true }), /传输中途断了/);
  assert.match(cliNotice({ finishReason: "stop", truncated: true }), /传输中途断了/);
  assert.equal(cliNotice({ finishReason: "stop", truncated: false }), "");
  assert.equal(cliNotice(null), "");
});

test("命令行：流式正文之后的进度行另起一行，不粘在正文末尾", () => {
  const { printer, text } = makePrinter();
  printer.line("\n第 1 轮");
  printer.delta("春眠不觉晓");
  printer.line("  · getPingZe");

  const output = text();
  assert.ok(output.includes("春眠不觉晓\n  · getPingZe\n"), `正文与进度行之间应有换行：${JSON.stringify(output)}`);
  assert.ok(!/春眠不觉晓 {2}·/.test(output));
});

test("命令行：工具调用撤回草稿后标一句，再以新的「答：」开始终稿", () => {
  const { printer, text } = makePrinter();
  printer.line("第 1 轮");
  printer.delta("先流出来的草稿");
  printer.discardDraft();
  printer.line("  · getPingZe 「春」");
  printer.delta("终稿正文");
  printer.finish({ finishReason: "stop", truncated: false });
  printer.printAnswer("终稿正文");

  const output = text();
  assert.match(output, /先流出来的草稿\n（工具调用前的草稿已撤回）\n/);
  assert.match(output, /（工具调用前的草稿已撤回）\n {2}· getPingZe 「春」\n\n答：\n终稿正文\n/);
  assert.equal(output.match(/终稿正文/g)?.length, 1, "终稿不应重复打印");
  assert.equal(output.match(/答：/g)?.length, 2, "草稿被撤回后重新开始回答应再次标「答：」");
});

test("命令行：空白草稿撤回时不打撤回标记", () => {
  const { printer, text } = makePrinter();
  printer.delta("\n");
  printer.discardDraft();
  assert.equal(text(), "\n答：\n\n");
});

test("命令行：流式输出被截断时只提示一次，且不重复打印已流出的正文", () => {
  const { printer, text } = makePrinter();
  printer.line("第 1 轮");
  printer.delta("写到一半");
  printer.finish({ finishReason: "length", truncated: true });
  printer.printAnswer("写到一半");

  const output = text();
  assert.equal(output.match(/写到一半/g)?.length, 1);
  assert.equal(output.match(/回答可能没写完/g)?.length, 1);
  assert.match(output, /写到一半\n（回答可能没写完：这次到了模型的输出上限。可以把要求拆小，或重新提问。）\n\n$/);
});

test("命令行：未走流式（或没收到 delta）时仍完整打印回答与中断提示", () => {
  const { printer, text } = makePrinter();
  printer.line("第 1 轮");
  printer.finish({ finishReason: "interrupted", truncated: true });
  printer.printAnswer("只有终稿");

  const output = text();
  assert.match(output, /第 1 轮\n\n答：\n只有终稿\n（回答没写完：这次传输中途断了，上面是已经写出来的部分。可以重新提问再试一次。）\n\n$/);
  assert.equal(output.match(/回答没写完/g)?.length, 1);
});

test("命令行：流式终稿与最终回答不一致时以最终回答为准，不丢内容", () => {
  const { printer, text } = makePrinter();
  printer.delta("草稿");
  printer.discardDraft();
  printer.delta("流式部分");
  printer.printAnswer("完整定稿");
  assert.match(text(), /流式部分\n完整定稿\n\n$/);
});

test("命令行：工具错误写到 stderr，不与 stdout 正文混在一起", () => {
  const { printer, text, errors } = makePrinter();
  printer.delta("正在回答");
  printer.error("  · checkYun 未能完成：未收录");

  assert.ok(text().includes("正在回答"));
  assert.ok(!text().includes("未能完成"));
  assert.equal(errors(), "  · checkYun 未能完成：未收录\n");
});

test("命令行：单写出口时错误行先换行，不贴在正文末尾", () => {
  const out = [];
  const printer = new CliPrinter({ write: (text) => out.push(text) });
  printer.delta("正在回答");
  printer.error("出错：断网了");
  assert.ok(out.join("").includes("正在回答\n出错：断网了\n"));
});

test("cli.js：接入 CliPrinter 的流式/撤回/结束钩子，去掉占位提示旧逻辑", () => {
  const source = fs.readFileSync(new URL("../cli.js", import.meta.url), "utf8");
  assert.match(source, /import\s*\{\s*CliPrinter\s*\}\s*from\s*"\.\/lib\/cli-output\.js"/);
  assert.match(source, /printer\.resetTurn\(\)/);
  assert.match(source, /onDelta\(piece\)\s*\{\s*printer\.delta\(piece\);\s*\}/);
  assert.match(source, /onDeltaReset\(\)\s*\{\s*printer\.discardDraft\(\);\s*\}/);
  assert.match(source, /onFinish\(info\)\s*\{\s*printer\.finish\(info\);\s*\}/);
  assert.match(source, /printer\.printAnswer\(answer\)/);
  assert.doesNotMatch(source, /placeholderWarned/);
});
