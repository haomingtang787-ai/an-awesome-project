/**
 * 诗集检索的工作线程回归测试。
 *
 * - 工具路径（getPoemOriginal / searchPoemLines / searchPoemMeaning）改走 worker，结果与错误照常；
 * - 语义检索（全量扫描约 5 秒）期间，主线程仍能及时响应其它 HTTP 请求。
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { after, test } from "node:test";

import { executeTool } from "../tools.js";
import { closePoemWorker } from "../lib/poem-service.js";

/** @type {import("node:http").Server | null} */
let model = null;
/** @type {{ port: number, token: string, close: () => Promise<void> } | null} */
let handle = null;
let base = "";
let toolCallSent = null;
let notifyToolCall = null;

after(async () => {
  await closePoemWorker();
  if (handle) await handle.close();
  if (model) await new Promise((resolve) => model.close(resolve));
});

test("诗集工具走 worker：字面检索、原诗与参数错误都照常返回", async () => {
  const exact = JSON.parse(await executeTool("searchPoemLines", { query: "山重水复疑无路", limit: 5 }));
  assert.equal(exact.found, true, exact.detail);
  assert.ok(exact.items.some((item) => /陸游|陆游/.test(item.author)));

  const original = JSON.parse(await executeTool("getPoemOriginal", { author: "蘇軾", title: "題西林壁" }));
  assert.equal(original.found, true, original.detail);
  assert.ok(original.poems.length > 0);
  assert.ok(original.poems[0].text.length > 0);

  await assert.rejects(
    () => executeTool("searchPoemMeaning", { query: "啊" }),
    /太短/,
    "worker 里的参数校验错误要原样传回",
  );
});

test("语义检索进行期间主线程不阻塞，/api/settings 仍能及时响应", async () => {
  model = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const last = body.messages.at(-1);
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    if (last.role === "tool") {
      send({ choices: [{ index: 0, delta: { content: "查好了。" }, finish_reason: "stop" }] });
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    send({
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "searchPoemMeaning", arguments: "" } }],
        },
      }],
    });
    send({
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ query: "思乡", limit: 4 }) } }],
        },
        finish_reason: "tool_calls",
      }],
    });
    res.write("data: [DONE]\n\n");
    res.end();
    notifyToolCall?.();
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));

  const dir = mkdtempSync(join(tmpdir(), "shici-worker-test-"));
  const configPath = join(dir, "config.local.json");
  writeFileSync(configPath, JSON.stringify({
    apiKey: "sk-test",
    baseUrl: `http://127.0.0.1:${model.address().port}`,
    model: "mock-model",
    maxIterations: 3,
    maxRetries: 0,
  }));
  process.env.SHICI_CONFIG = configPath;

  const { startServer } = await import("../server.js");
  handle = await startServer({ port: 0, quiet: true });
  base = `http://127.0.0.1:${handle.port}`;

  toolCallSent = new Promise((resolve) => { notifyToolCall = resolve; });
  let chatSettled = false;
  const chatPromise = fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-ShiChuang-Token": handle.token },
    body: JSON.stringify({ text: "找些写思乡的诗句。", history: [] }),
  }).then(async (response) => {
    chatSettled = true;
    return { status: response.status, data: await response.json() };
  });

  await toolCallSent;
  const startedAt = performance.now();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(chatSettled, false, "语义检索还在跑，聊天请求不该已经结束");

  const settings = await fetch(`${base}/api/settings`, {
    headers: { "X-ShiChuang-Token": handle.token },
  });
  await settings.text();
  const elapsed = performance.now() - startedAt;
  assert.equal(settings.status, 200);
  assert.ok(elapsed < 1500, `语义检索期间主线程应保持响应，实际用了 ${Math.round(elapsed)} ms`);

  const chat = await chatPromise;
  assert.equal(chat.status, 200);
  assert.equal(chat.data.answer, "查好了。");
  assert.ok(chat.data.tools.some((item) => item.name === "searchPoemMeaning" && item.ok));
});
