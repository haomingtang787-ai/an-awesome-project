/**
 * /api/chat 的端到端错误分类：上游 HTTP 报错正文写着 aborted/取消 时，
 * 不能误报成用户停止（「已停止。」/499），要把真实 HTTP 错误交给调用方。
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

let model = null;
let handle = null;
let base = "";
let hits = 0;

before(async () => {
  model = createServer(async (req, res) => {
    hits += 1;
    for await (const _chunk of req) { /* 读掉请求体 */ }
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "upstream request aborted" } }));
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));

  const dir = mkdtempSync(join(tmpdir(), "shici-chat-error-"));
  const configPath = join(dir, "config.local.json");
  writeFileSync(configPath, JSON.stringify({
    apiKey: "sk-test",
    baseUrl: `http://127.0.0.1:${model.address().port}`,
    model: "mock-model",
    maxIterations: 2,
    maxRetries: 0,
  }));
  process.env.SHICI_CONFIG = configPath;

  const { startServer } = await import("../server.js");
  handle = await startServer({ port: 0, quiet: true });
  base = `http://127.0.0.1:${handle.port}`;
});

after(async () => {
  await handle?.close();
  if (model) await new Promise((resolve) => model.close(resolve));
});

function postChat(stream) {
  return fetch(`${base}/api/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: stream ? "text/event-stream" : "application/json",
      "X-ShiChuang-Token": handle.token,
    },
    body: JSON.stringify({ text: "查一下。", history: [], stream }),
  });
}

test("上游 500 正文含 aborted：流式返回真实错误而不是「已停止。」", async () => {
  const response = await postChat(true);
  assert.equal(response.status, 200);
  const body = await response.text();
  const line = body.split("\n").find((item) => item.startsWith("data: ") && item.includes("error"));
  assert.ok(line, `应发出 error 事件：${body}`);
  const data = JSON.parse(line.slice(6));
  assert.match(data.error, /HTTP 500/);
  assert.match(data.error, /aborted/);
  assert.notEqual(data.error, "已停止。");
  assert.equal(hits, 1);
});

test("上游 500 正文含 aborted：非流式返回 502 真实错误而不是 499", async () => {
  const response = await postChat(false);
  const data = await response.json();
  assert.equal(response.status, 502);
  assert.match(data.error, /HTTP 500/);
  assert.notEqual(data.error, "已停止。");
  assert.equal(hits, 2);
});
