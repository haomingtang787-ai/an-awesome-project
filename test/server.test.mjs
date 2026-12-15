/**
 * 本地服务的端到端测试：起一个假模型，再起真 server.js，走一遍 /api/chat 的流式协议，
 * 以及不调模型的 /api/meter 与 /api/cipu。
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const POEM = "夜雨打窗急，孤灯照客愁。\n家书久未至，梦里到江楼。";
const ANSWER = "第3句「家书久未至」句尾三字皆仄，属三仄尾，可以留。";

/** 假模型收到的每一轮请求消息，供测试检查服务端转发给上游的内容。 */
const forwarded = [];

/** 假模型：第一轮要工具（并先流一段草稿），第二轮流式给正文。 */
function createModel() {
  return createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    forwarded.push(body.messages);
    const last = body.messages.at(-1);

    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);

    if (last.role === "tool") {
      send({ choices: [{ index: 0, delta: { role: "assistant", content: ANSWER.slice(0, 8) } }] });
      await new Promise((resolve) => setTimeout(resolve, 10));
      send({ choices: [{ index: 0, delta: { content: ANSWER.slice(8, 20) } }] });
      send({
        choices: [{ index: 0, delta: { content: ANSWER.slice(20) }, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
      });
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    send({ choices: [{ index: 0, delta: { role: "assistant", content: "我先查一下格律。" } }] });
    send({
      choices: [{
        index: 0,
        delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "findAoJiu", arguments: "" } }] },
      }],
    });
    send({
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index: 0,
            function: { arguments: JSON.stringify({ lines: POEM.split(/[，。\n]/).filter(Boolean) }) },
          }],
        },
        finish_reason: "tool_calls",
      }],
    });
    res.write("data: [DONE]\n\n");
    res.end();
  });
}

/** @type {import("node:http").Server} */
let model;
let handle;
let base = "";

before(async () => {
  model = createModel();
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));

  const dir = mkdtempSync(join(tmpdir(), "shici-server-test-"));
  const configPath = join(dir, "config.local.json");
  writeFileSync(configPath, JSON.stringify({
    apiKey: "sk-test",
    baseUrl: `http://127.0.0.1:${model.address().port}`,
    model: "mock-model",
    maxIterations: 4,
  }));
  process.env.SHICI_CONFIG = configPath;

  const { startServer } = await import("../server.js");
  handle = await startServer({ port: 0, quiet: true });
  base = `http://127.0.0.1:${handle.port}`;
});

after(async () => {
  await handle?.close();
  model?.close();
});

/**
 * @param {string} path
 * @param {object} body
 */
function post(path, body) {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      "X-ShiChuang-Token": handle.token,
    },
    body: JSON.stringify(body),
  });
}

/**
 * 把一次 SSE 响应拆成事件数组。
 * @param {Response} response
 */
async function readSse(response) {
  const events = [];
  let buffer = "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split("\n\n");
    buffer = parts.pop() || "";
    for (const part of parts) {
      let event = "message";
      const data = [];
      for (const line of part.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      }
      if (data.length) events.push({ event, data: JSON.parse(data.join("\n")) });
    }
  }
  return events;
}

test("流式对话：草稿被撤回，正文增量拼出最终回答", async () => {
  const response = await post("/api/chat", { text: `帮我查格律。\n${POEM}`, history: [], stream: true });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") || "", /text\/event-stream/);

  const events = await readSse(response);
  const kinds = events.map((item) => item.event);
  for (const kind of ["progress", "delta", "delta_reset", "done"]) {
    assert.ok(kinds.includes(kind), `应出现 ${kind} 事件，实际：${kinds.join(",")}`);
  }

  // 前端在 delta_reset 处清空，所以只取最后一次 reset 之后的增量。
  const lastReset = kinds.lastIndexOf("delta_reset");
  const deltas = events.slice(lastReset + 1)
    .filter((item) => item.event === "delta")
    .map((item) => item.data.text)
    .join("");
  assert.equal(deltas, ANSWER);

  const done = events.find((item) => item.event === "done").data;
  assert.equal(done.answer, ANSWER);
  assert.equal(done.truncated, false);
  assert.equal(done.usage.total_tokens, 130);
  assert.deepEqual(done.tools, [{ name: "findAoJiu", ok: true }]);
  assert.equal(done.history[0].role, "system");
  assert.equal(done.history.filter((item) => item.role === "tool").length, 1);
});

test("流式对话：格律结果落成卡片，三仄尾标成建议", async () => {
  const response = await post("/api/chat", { text: `帮我查格律。\n${POEM}`, history: [], stream: true });
  const events = await readSse(response);
  const done = events.find((item) => item.event === "done").data;

  assert.equal(done.presentation.type, "meter");
  assert.equal(done.presentation.variant, "poem");
  assert.ok(done.presentation.chongzi, "卡片里应带重字检查");
  const sanzei = done.presentation.issues.find((item) => item.kind === "三仄尾");
  assert.ok(sanzei, "应报出三仄尾");
  assert.equal(sanzei.soft, true);
  assert.equal(sanzei.fault, false);
});

test("本地查律：不调模型，直接给卡片", async () => {
  const response = await post("/api/meter", { text: POEM });
  assert.equal(response.status, 200);
  const data = await response.json();

  assert.equal(data.presentation.type, "meter");
  assert.equal(data.presentation.variant, "poem");
  const text = data.presentation.lines
    .map((line) => line.map((item) => item.ch).join(""))
    .join("/");
  assert.equal(text, "夜雨打窗急/孤灯照客愁/家书久未至/梦里到江楼");
  assert.equal(data.presentation.pairs.length, 3, "四句：一对、一粘、一对");
  assert.equal(data.presentation.yun.sameRhyme, true);
  assert.equal(data.presentation.chongzi.clean, true);
});

test("本地查律：给词牌就走词谱", async () => {
  const ci = "箫声咽，秦娥梦断秦楼月。秦楼月，年年柳色，灞陵伤别。乐游原上清秋节，咸阳古道音尘绝。音尘绝，西风残照，汉家陵阙。";
  const response = await post("/api/meter", { text: ci, cipai: "忆秦娥" });
  const data = await response.json();
  assert.equal(data.presentation.variant, "ci");
  assert.equal(data.presentation.matched, true);
  assert.equal(data.presentation.issues.length, 0, "李白《忆秦娥》应合谱");
});

test("本地查律：空输入与超长输入都被挡住", async () => {
  const empty = await post("/api/meter", { text: "   " });
  assert.equal(empty.status, 400);
  assert.match((await empty.json()).error, /贴上要查的诗/);

  const tooLong = await post("/api/meter", { text: "字".repeat(8001) });
  assert.equal(tooLong.status, 400);
  assert.match((await tooLong.json()).error, /太长/);
});

test("本地查词谱：返回谱面与例词", async () => {
  const response = await post("/api/cipu", { cipai: "忆秦娥", book: "钦定词谱", variant: 1 });
  assert.equal(response.status, 200);
  const data = await response.json();

  assert.equal(data.presentation.variant, "cipu");
  assert.equal(data.presentation.matched, true);
  assert.equal(data.presentation.forms.length, 1);
  assert.equal(data.raw.forms[0].length, 46);
  assert.deepEqual(data.raw.forms[0].feet.map((foot) => foot.at), [3, 10, 13, 21, 28, 35, 38, 46]);
});

test("本地查词谱：没填词牌直接拒绝", async () => {
  const response = await post("/api/cipu", { cipai: "  " });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /词牌名/);
});

test("接口都要令牌，没有令牌一律 401", async () => {
  for (const path of ["/api/meter", "/api/cipu", "/api/chat"]) {
    const response = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(response.status, 401, `${path} 应拒绝无令牌请求`);
  }
});

test("非本机 Host 一律 403", async () => {
  // fetch 不允许改 Host 头，这里直接用 http 发原始请求。
  const { request } = await import("node:http");
  const status = await new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port: handle.port,
      path: "/api/settings",
      method: "GET",
      headers: { Host: "evil.example.com" },
    }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(status, 403);
});

test("非 JSON 请求体返回 400", async () => {
  const response = await fetch(`${base}/api/meter`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-ShiChuang-Token": handle.token },
    body: "这不是 JSON",
  });
  assert.equal(response.status, 400);
});

test("静态资源照常提供，越界路径拿不到", async () => {
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /诗窗/);

  const script = await fetch(`${base}/app.js`);
  assert.equal(script.status, 200);

  const escaped = await fetch(`${base}/..%2f..%2fconfig.local.json`);
  assert.notEqual(escaped.status, 200);

  const font = await fetch(`${base}/fonts/lxgw/files/lxgwwenkaigbscreen-subset-100.woff2`);
  assert.equal(font.status, 200);
  assert.equal(font.headers.get("content-type"), "font/woff2");
});

// ------------------------------------------------ 历史清理：配对完整、不越预算

function ordinaryHistory(count) {
  const rows = [];
  for (let index = 0; index < count; index += 1) {
    rows.push(index % 2 === 0
      ? { role: "user", content: `问题 ${index}` }
      : { role: "assistant", content: `回答 ${index}` });
  }
  return rows;
}

test("历史截断不拆工具配对：81 条跨界时不留下孤立 tool，内部配对完整转发上游", async () => {
  // 第一条 assistant(tool_calls) 在旧实现里会被 slice(-80) 切掉，留下第 2 条孤立 tool。
  const history = [
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "call_edge", type: "function", function: { name: "findAoJiu", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "call_edge", content: "边界工具结果" },
    { role: "user", content: "第一问" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "call_keep", type: "function", function: { name: "findAoJiu", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "call_keep", content: "窗口内工具结果" },
    ...ordinaryHistory(76),
  ];
  assert.equal(history.length, 81);

  forwarded.length = 0;
  const response = await post("/api/chat", { text: "帮我看诗。", history, stream: true });
  assert.equal(response.status, 200);
  await readSse(response);
  assert.ok(forwarded.length >= 1, "上游应收到请求");

  const sent = forwarded[0].slice(1); // 去掉服务端补的 system
  assert.ok(sent.length > 0);
  assert.notEqual(sent[0].role, "tool", "首条非 system 消息不能是孤立 tool");

  const openIds = new Set();
  const answeredIds = new Set();
  for (const row of sent) {
    if (row.role === "assistant" && Array.isArray(row.tool_calls) && row.tool_calls.length) {
      assert.equal(openIds.size, 0, "上一条 assistant 的 tool_calls 尚未配对完");
      for (const call of row.tool_calls) openIds.add(call.id);
    } else if (row.role === "tool") {
      assert.ok(openIds.has(row.tool_call_id), `tool ${row.tool_call_id} 找不到对应的 tool_calls`);
      answeredIds.add(row.tool_call_id);
      openIds.delete(row.tool_call_id);
    } else {
      assert.equal(openIds.size, 0, "tool_calls 与响应必须紧邻");
    }
  }
  assert.equal(openIds.size, 0, "所有 tool_calls 都应有响应");
  assert.ok(answeredIds.has("call_keep"), "窗口内的工具配对应保留");
  assert.ok(!answeredIds.has("call_edge"), "被截掉的边界工具组应整组丢弃");
});

test("历史清理：伪造的孤立 tool 被删，缺响应的 tool_calls 整组降级", async () => {
  const history = [
    { role: "tool", tool_call_id: "forged", content: "伪造的工具结果" },
    { role: "user", content: "你好" },
    {
      role: "assistant",
      content: "我查一下。",
      tool_calls: [
        { id: "c1", type: "function", function: { name: "findAoJiu", arguments: "{}" } },
        { id: "c2", type: "function", function: { name: "checkYun", arguments: "{}" } },
      ],
    },
    { role: "tool", tool_call_id: "c1", content: "只有一半结果" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "c3", type: "function", function: { name: "checkNianDui", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "c3", content: "完整结果" },
    { role: "tool", tool_call_id: "c4", content: "凭空多出来的结果" },
    { role: "assistant", content: "好了。" },
  ];

  forwarded.length = 0;
  const response = await post("/api/chat", { text: "继续。", history, stream: true });
  assert.equal(response.status, 200);
  await readSse(response);

  const sent = forwarded[0].slice(1);
  assert.ok(!sent.some((row) => row.role === "tool" && row.tool_call_id === "forged"));
  assert.ok(!sent.some((row) => row.role === "tool" && row.tool_call_id === "c4"));
  assert.ok(!sent.some((row) => row.role === "tool" && row.tool_call_id === "c1"), "缺响应的 tool_calls 其残留响应也要删");
  const degraded = sent.find((row) => row.role === "assistant" && row.content === "我查一下。");
  assert.ok(degraded, "有正文的 assistant 应降级保留");
  assert.equal(degraded.tool_calls, undefined, "缺响应的 tool_calls 要摘掉");

  const kept = sent.find((row) => row.role === "assistant" && Array.isArray(row.tool_calls) && row.tool_calls.length);
  assert.ok(kept, "完整配对应保留");
  assert.deepEqual(kept.tool_calls.map((call) => call.id), ["c3"]);
  const keptTool = sent.find((row) => row.role === "tool");
  assert.equal(keptTool.tool_call_id, "c3");
});

test("历史清理：超预算时较早的工具参数也计入并折叠", async () => {
  const bigArgs = JSON.stringify({ lines: ["白日依山尽", "黄河入海流"] }).padEnd(30000, " ");
  const history = [
    { role: "user", content: "早先的问题" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "call_big", type: "function", function: { name: "findAoJiu", arguments: bigArgs } }],
    },
    { role: "tool", tool_call_id: "call_big", content: "结".repeat(30000) },
    ...ordinaryHistory(10),
  ];

  forwarded.length = 0;
  const response = await post("/api/chat", { text: "接着聊。", history, stream: true });
  assert.equal(response.status, 200);
  await readSse(response);

  const sent = forwarded[0].slice(1);
  const bigCall = sent.find((row) => row.role === "assistant" && row.tool_calls?.some((call) => call.id === "call_big"));
  assert.ok(bigCall, "折叠参数后配对仍应保留");
  assert.equal(bigCall.tool_calls[0].function.arguments, "{}", "较早的超长工具参数应折叠");
  assert.match(bigCall.content || "", /较早的对话已省略/);

  const bigResult = sent.find((row) => row.role === "tool" && row.tool_call_id === "call_big");
  assert.ok(bigResult);
  assert.match(bigResult.content, /较早的工具结果已省略，原有 30000 字/);
  assert.ok(JSON.stringify(sent).length < 20000, "清理后的历史不应仍夹带 3 万字参数");
});
