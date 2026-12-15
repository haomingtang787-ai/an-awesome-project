/**
 * 本机 HTTP 封装的回归测试：SSE 逐块解析、半截 JSON 拼回、非 SSE 降级、错误状态。
 * 用一个临时 http 服务当上游，不碰外网。
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";

import { requestJson, requestStream } from "../lib/http.js";

/** @type {import("node:http").Server} */
let server;
let base = "";

before(async () => {
  const half = JSON.stringify({ choices: [{ index: 0, delta: { content: "半截" } }] });

  server = createServer((req, res) => {
    if (req.url === "/sse") {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "白日" } }] })}\n\n`);
      res.write(": 心跳\n\n");
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "依山尽" } }] })}\n\n`);
      // 故意把一个事件劈成两段发，考验缓冲区。
      res.write(`data: ${half.slice(0, 30)}`);
      setTimeout(() => {
        res.write(`${half.slice(30)}\n\n`);
        res.write(`data: ${JSON.stringify({
          choices: [{ index: 0, delta: { content: "。" }, finish_reason: "stop" }],
          usage: { total_tokens: 9 },
        })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      }, 20);
      return;
    }
    if (req.url === "/plain") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "整段" } }] }));
      return;
    }
    res.writeHead(429, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "slow down" } }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server?.close());

test("SSE 逐块解析，半截事件能拼回来，心跳与 [DONE] 被丢掉", async () => {
  const events = [];
  const result = await requestStream(`${base}/sse`, {
    method: "POST",
    body: {},
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.sse, true);
  assert.equal(result.status, 200);
  const text = events.map((event) => event.choices?.[0]?.delta?.content || "").join("");
  assert.equal(text, "白日依山尽半截。");
  assert.equal(events.at(-1).usage.total_tokens, 9);
  assert.equal(events.at(-1).choices[0].finish_reason, "stop");
});

test("网关不支持流式时整段读回，不触发 onEvent", async () => {
  let called = false;
  const result = await requestStream(`${base}/plain`, {
    method: "POST",
    body: {},
    onEvent: () => { called = true; },
  });

  assert.equal(result.sse, false);
  assert.equal(called, false);
  assert.equal(result.data.choices[0].message.content, "整段");
});

test("流式请求出错时照常带回状态码与正文", async () => {
  const result = await requestStream(`${base}/err`, {
    method: "POST",
    body: {},
    onEvent: () => {},
  });

  assert.equal(result.status, 429);
  assert.equal(result.sse, false);
  assert.equal(result.data.error.message, "slow down");
});

test("requestJson 保留非 2xx 的状态码与正文", async () => {
  const result = await requestJson(`${base}/err`);
  assert.equal(result.status, 429);
  assert.equal(result.data.error.message, "slow down");
});

test("超时与取消都变成可辨认的错误", async () => {
  const slow = createServer(() => { /* 挂住不回 */ });
  await new Promise((resolve) => slow.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${slow.address().port}/`;

  await assert.rejects(
    () => requestJson(url, { timeoutMs: 60 }),
    (error) => error.name === "TimeoutError" && error.code === "ETIMEDOUT",
  );

  const ac = new AbortController();
  const pending = requestJson(url, { signal: ac.signal, timeoutMs: 5000 });
  ac.abort();
  await assert.rejects(() => pending, (error) => error.name === "AbortError");

  slow.close();
});

test("CRLF 事件分隔逐块解析，第一个事件在流结束前就触发", async () => {
  let releaseSecond;
  const gate = new Promise((resolve) => { releaseSecond = resolve; });
  let secondSent = false;
  let firstBeforeSecond = false;

  const srv = createServer(async (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    res.write(`data: ${JSON.stringify({ n: 1 })}\r\n\r`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    res.write("\n");
    const fallback = setTimeout(() => releaseSecond(), 300);
    await gate;
    clearTimeout(fallback);
    secondSent = true;
    res.write(`data: ${JSON.stringify({ n: 2 })}\r\n\r\n`);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  try {
    const events = [];
    const result = await requestStream(`http://127.0.0.1:${srv.address().port}/`, {
      method: "POST",
      body: {},
      onEvent: (event) => {
        events.push(event);
        if (event.n === 1) {
          firstBeforeSecond = !secondSent;
          releaseSecond();
        }
      },
    });
    assert.equal(result.sse, true);
    assert.equal(result.dropped, 0);
    assert.deepEqual(events.map((event) => event.n), [1, 2]);
    assert.equal(firstBeforeSecond, true, "CRLF 事件被整段缓冲到流结束才回放");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test("多行 data: 合并成一条解析且不记坏帧，坏事件仍计数", async () => {
  const srv = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    res.write('data: {"choices":[{"index":0,\ndata: "delta":{"content":"hi"}}],"usage":{"total_tokens":2}}\n\n');
    res.write("data: {坏帧}\n\n");
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "tail" } }] })}\n\n`);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  try {
    const events = [];
    const result = await requestStream(`http://127.0.0.1:${srv.address().port}/`, {
      method: "POST",
      body: {},
      onEvent: (event) => events.push(event),
    });
    assert.equal(result.sse, true);
    assert.equal(result.dropped, 1, "坏事件仍要计数");
    assert.equal(events.length, 2);
    assert.equal(events[0].choices[0].delta.content, "hi");
    assert.equal(events[0].usage.total_tokens, 2);
    assert.equal(events[1].choices[0].delta.content, "tail");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});
