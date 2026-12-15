/**
 * ReAct 引擎的回归测试：流式拼接、自动重试、截断标记、用量累计、失败撤回。
 * 全部用假的 transport / streamTransport，不碰网络。
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { ReactAgent, isRetryableError, isAbortError, formatRequestError } from "../agent.js";

const BASE_CONFIG = {
  apiKey: "test-key",
  baseUrl: "https://example.test/v1",
  model: "test-model",
  maxIterations: 4,
};

const TOOLS = {
  definitions: [{
    type: "function",
    function: {
      name: "echo",
      description: "回声",
      parameters: { type: "object", properties: { text: { type: "string" } } },
    },
  }],
  execute: async (name, args) => JSON.stringify({ name, ...args }),
};

function reply(message, extra = {}) {
  return { choices: [{ index: 0, finish_reason: "stop", message }], ...extra };
}

/** 把一串 SSE 载荷按 data: 行拼出来，模拟网关。 */
function sseBody(chunks) {
  return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
}

test("非流式：一轮工具调用后给出最终回答", async () => {
  const agent = new ReactAgent({
    config: BASE_CONFIG,
    systemPrompt: "你是测试助手。",
    tools: TOOLS,
    transport: async (payload) => {
      const last = payload.messages.at(-1);
      if (last.role === "tool") return reply({ role: "assistant", content: "查完了。" });
      return reply({
        role: "assistant",
        content: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "echo", arguments: '{"text":"你好"}' } }],
      });
    },
  });

  const history = [];
  const answer = await agent.run(history, "在吗");
  assert.equal(answer, "查完了。");
  assert.equal(history[0].role, "system");
  assert.equal(history.at(-1).role, "assistant");
});

test("流式：正文增量按顺序拼出最终回答", async () => {
  const chunks = [
    { choices: [{ index: 0, delta: { role: "assistant", content: "白日" } }] },
    { choices: [{ index: 0, delta: { content: "依山尽，" } }] },
    { choices: [{ index: 0, delta: { content: "黄河入海流。" }, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } },
  ];
  const body = sseBody(chunks);

  const agent = new ReactAgent({
    config: BASE_CONFIG,
    systemPrompt: "你是测试助手。",
    tools: TOOLS,
    transport: async () => { throw new Error("不该走非流式"); },
    streamTransport: async (_payload, _runtime, _signal, onDelta) => {
      // 模拟 requestStream：把整段 SSE 拆成事件喂给 onDelta 的上游。
      for (const chunk of chunks) {
        const choice = chunk.choices?.[0];
        const delta = choice?.delta;
        if (delta?.content) onDelta(delta.content);
      }
      return {
        choices: [{
          index: 0,
          finish_reason: "stop",
          message: { role: "assistant", content: "白日依山尽，黄河入海流。" },
        }],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
      };
    },
  });

  const deltas = [];
  let finish = null;
  const history = [];
  const answer = await agent.run(history, "念诗", {
    onDelta: (text) => deltas.push(text),
    onFinish: (info) => { finish = info; },
  });

  assert.equal(answer, "白日依山尽，黄河入海流。");
  assert.deepEqual(deltas, ["白日", "依山尽，", "黄河入海流。"]);
  assert.equal(deltas.join(""), answer);
  assert.equal(finish.truncated, false);
  assert.equal(finish.usage.total_tokens, 20);
  assert.ok(body.length > 0);
});

test("流式：模型其实要调工具时，已流出的草稿被撤回", async () => {
  let call = 0;
  const agent = new ReactAgent({
    config: BASE_CONFIG,
    systemPrompt: "你是测试助手。",
    tools: TOOLS,
    transport: async () => { throw new Error("不该走非流式"); },
    streamTransport: async (_payload, _runtime, _signal, onDelta) => {
      call += 1;
      if (call === 1) {
        onDelta("我先查一下……");
        return {
          choices: [{
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: "我先查一下……",
              tool_calls: [{ id: "c1", type: "function", function: { name: "echo", arguments: "{}" } }],
            },
          }],
        };
      }
      onDelta("查完了。");
      return reply({ role: "assistant", content: "查完了。" });
    },
  });

  let resets = 0;
  const thoughts = [];
  const answer = await agent.run([], "在吗", {
    onDelta: () => {},
    onDeltaReset: () => { resets += 1; },
    onThought: (text) => thoughts.push(text),
  });

  assert.equal(answer, "查完了。");
  assert.equal(resets, 1, "工具轮次流出的草稿应撤回一次");
  assert.deepEqual(thoughts, ["我先查一下……"]);
});

test("限流与网关抖动会自动重试，成功后照常作答", async () => {
  let attempts = 0;
  const agent = new ReactAgent({
    config: { ...BASE_CONFIG, maxRetries: 2 },
    systemPrompt: "你是测试助手。",
    tools: TOOLS,
    transport: async () => {
      attempts += 1;
      if (attempts < 3) {
        throw Object.assign(new Error("模型服务返回错误（HTTP 429）。"), { status: 429 });
      }
      return reply({ role: "assistant", content: "终于通了。" });
    },
  });

  const retries = [];
  const answer = await agent.run([], "在吗", { onRetry: (info) => retries.push(info) });
  assert.equal(answer, "终于通了。");
  assert.equal(attempts, 3);
  assert.equal(retries.length, 2);
});

test("密钥错误不重试，直接报出来", async () => {
  let attempts = 0;
  const agent = new ReactAgent({
    config: { ...BASE_CONFIG, maxRetries: 3 },
    systemPrompt: "你是测试助手。",
    tools: TOOLS,
    transport: async () => {
      attempts += 1;
      throw Object.assign(new Error("模型服务拒绝了密钥（HTTP 401）。"), { status: 401 });
    },
  });

  await assert.rejects(() => agent.run([], "在吗"), /拒绝了密钥/);
  assert.equal(attempts, 1, "401 不该重试");
});

test("流式一旦流出正文就不再重试，避免重复文字", async () => {
  let attempts = 0;
  const agent = new ReactAgent({
    config: { ...BASE_CONFIG, maxRetries: 3 },
    systemPrompt: "你是测试助手。",
    tools: TOOLS,
    transport: async () => { throw new Error("不该走非流式"); },
    streamTransport: async (_payload, _runtime, _signal, onDelta) => {
      attempts += 1;
      onDelta("已经开口了");
      throw Object.assign(new Error("模型服务返回错误（HTTP 502）。"), { status: 502 });
    },
  });

  const deltas = [];
  await assert.rejects(
    () => agent.run([], "在吗", { onDelta: (text) => deltas.push(text) }),
    /502/,
  );
  assert.equal(attempts, 1, "已经流出正文后不该重试");
  assert.deepEqual(deltas, ["已经开口了"]);
});

test("finish_reason 为 length 时标记为截断", async () => {
  const agent = new ReactAgent({
    config: BASE_CONFIG,
    systemPrompt: "你是测试助手。",
    tools: TOOLS,
    transport: async () => ({
      choices: [{
        index: 0,
        finish_reason: "length",
        message: { role: "assistant", content: "写到一半" },
      }],
    }),
  });

  let finish = null;
  const answer = await agent.run([], "写长一点", { onFinish: (info) => { finish = info; } });
  assert.equal(answer, "写到一半");
  assert.equal(finish.truncated, true);
  assert.equal(finish.finishReason, "length");
});

test("失败时撤回本轮追加的消息，不留没有回应的 tool_calls", async () => {
  const agent = new ReactAgent({
    config: { ...BASE_CONFIG, maxRetries: 0 },
    systemPrompt: "你是测试助手。",
    tools: TOOLS,
    transport: async (payload) => {
      const last = payload.messages.at(-1);
      if (last.role === "tool") throw new Error("网络断了");
      return reply({
        role: "assistant",
        content: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "echo", arguments: "{}" } }],
      });
    },
  });

  const history = [];
  await assert.rejects(() => agent.run(history, "在吗"), /网络断了/);
  assert.equal(history.length, 1, "只剩系统提示词");
  assert.equal(history[0].role, "system");
});

test("工具失败不中断循环，模型可以接着改参数", async () => {
  const agent = new ReactAgent({
    config: BASE_CONFIG,
    systemPrompt: "你是测试助手。",
    tools: {
      definitions: TOOLS.definitions,
      execute: async () => { throw new Error("工具坏了"); },
    },
    transport: async (payload) => {
      const last = payload.messages.at(-1);
      if (last.role === "tool") {
        assert.match(last.content, /工具执行失败/);
        return reply({ role: "assistant", content: "换个办法。" });
      }
      return reply({
        role: "assistant",
        content: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "echo", arguments: "{}" } }],
      });
    },
  });

  const errors = [];
  const answer = await agent.run([], "在吗", { onToolError: (name, message) => errors.push([name, message]) });
  assert.equal(answer, "换个办法。");
  assert.deepEqual(errors, [["echo", "工具坏了"]]);
});

test("isRetryableError 认限流、网关与网络抖动，不认鉴权失败", () => {
  assert.equal(isRetryableError({ status: 429 }), true);
  assert.equal(isRetryableError({ status: 503 }), true);
  assert.equal(isRetryableError({ name: "NetworkError", code: "ECONNRESET" }), true);
  assert.equal(isRetryableError({ status: 401 }), false);
  assert.equal(isRetryableError({ status: 404 }), false);
  assert.equal(isRetryableError({ name: "AbortError", message: "请求已取消。" }), false);
  assert.equal(isRetryableError(null), false);
});

test("formatRequestError 不把密钥打出来", () => {
  const message = formatRequestError({ status: 401, data: { error: { message: "invalid api key" } } });
  assert.match(message, /拒绝了密钥/);
  assert.doesNotMatch(message, /sk-/);
});

test("isAbortError 只认真取消，带 HTTP 状态码的报错即使写着 aborted/取消 也不算", () => {
  assert.equal(
    isAbortError(Object.assign(new Error("模型服务返回错误（HTTP 500）。 upstream request aborted"), { status: 500, name: "RequestError" })),
    false,
  );
  assert.equal(isAbortError(Object.assign(new Error("请求已取消"), { status: 429 })), false);
  assert.equal(isAbortError(new DOMException("请求已取消。", "AbortError")), true);
  assert.equal(isAbortError(Object.assign(new Error("stop"), { name: "AbortError" })), true);
  assert.equal(isAbortError(Object.assign(new Error("x"), { code: "ERR_CANCELED" })), true);
  assert.equal(isAbortError(null), false);
});

test("上游报错正文含 aborted/取消 时仍按失败重试，不当作中止", async () => {
  let attempts = 0;
  const agent = new ReactAgent({
    config: { ...BASE_CONFIG, maxRetries: 1 },
    systemPrompt: "你是测试助手。",
    tools: TOOLS,
    transport: async () => {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error("模型服务返回错误（HTTP 500）。 upstream: request aborted / 请求已取消"), {
          status: 500,
          name: "RequestError",
        });
      }
      return reply({ role: "assistant", content: "重试成功。" });
    },
  });

  const retries = [];
  const answer = await agent.run([], "在吗", { onRetry: (info) => retries.push(info) });
  assert.equal(answer, "重试成功。");
  assert.equal(attempts, 2, "误判成中止就不会重试");
  assert.equal(retries.length, 1);
});

// ------------------------------------------------ 真实传输：流被掐断不能装作正常结束

/**
 * 起一个假的模型服务，按给定方式回 SSE。
 * @param {(res: import("node:http").ServerResponse) => void} write
 */
async function fakeModelServer(write) {
  const { createServer } = await import("node:http");
  const server = createServer((req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
    });
    write(res);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/v1`, close: () => new Promise((r) => server.close(r)) };
}

function deltaFrame(text, extra = {}) {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, ...extra }] })}\n\n`;
}

test("上游没发 finish_reason 就断流：要标记为没写完，不能伪造成正常结束", async () => {
  const server = await fakeModelServer((res) => {
    res.write(deltaFrame("验证下来了，给您两条改法："));
    // 故意不发 finish_reason，也不发 [DONE]
  });

  const agent = new ReactAgent({
    config: { ...BASE_CONFIG, baseUrl: server.url },
    systemPrompt: "你是测试助手。",
    tools: { definitions: [], execute: async () => "{}" },
  });

  let finish = null;
  try {
    const answer = await agent.run([], "改一下", { onDelta() {}, onFinish: (info) => { finish = info; } });
    assert.equal(answer, "验证下来了，给您两条改法：", "已写出的部分要留着");
    assert.equal(finish.finishReason, "interrupted", "要如实标成被掐断");
    assert.equal(finish.truncated, true, "界面要能据此提示");
  } finally {
    await server.close();
  }
});

test("正常收尾（带 finish_reason）不算截断", async () => {
  const server = await fakeModelServer((res) => {
    res.write(deltaFrame("改好了。"));
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.write("data: [DONE]\n\n");
  });

  const agent = new ReactAgent({
    config: { ...BASE_CONFIG, baseUrl: server.url },
    systemPrompt: "你是测试助手。",
    tools: { definitions: [], execute: async () => "{}" },
  });

  let finish = null;
  try {
    await agent.run([], "改一下", { onDelta() {}, onFinish: (info) => { finish = info; } });
    assert.equal(finish.finishReason, "stop");
    assert.equal(finish.truncated, false);
  } finally {
    await server.close();
  }
});

test("真实传输：上游 500 报错正文写着 aborted，仍会重试并把内容流完", async () => {
  const { createServer } = await import("node:http");
  let calls = 0;
  const server = createServer((req, res) => {
    calls += 1;
    if (calls === 1) {
      const body = JSON.stringify({ error: { message: "upstream request aborted / 请求已取消" } });
      res.writeHead(500, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
      res.end(body);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    res.write(deltaFrame("重试后答完。"));
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const agent = new ReactAgent({
    config: { ...BASE_CONFIG, baseUrl: `http://127.0.0.1:${port}/v1`, maxRetries: 1 },
    systemPrompt: "你是测试助手。",
    tools: { definitions: [], execute: async () => "{}" },
  });

  const deltas = [];
  try {
    const answer = await agent.run([], "改一下", { onDelta: (text) => deltas.push(text) });
    assert.equal(answer, "重试后答完。");
    assert.deepEqual(deltas, ["重试后答完。"]);
    assert.equal(calls, 2, "第一次 500 应重试");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("有帧解析失败被丢掉时，也要标记为没写完", async () => {
  const server = await fakeModelServer((res) => {
    res.write(deltaFrame("前半段。"));
    res.write("data: {这不是合法 JSON\n\n"); // 坏帧：正文会缺字
    res.write(deltaFrame("后半段。"));
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
  });

  const agent = new ReactAgent({
    config: { ...BASE_CONFIG, baseUrl: server.url },
    systemPrompt: "你是测试助手。",
    tools: { definitions: [], execute: async () => "{}" },
  });

  let finish = null;
  try {
    await agent.run([], "改一下", { onDelta() {}, onFinish: (info) => { finish = info; } });
    assert.equal(finish.truncated, true, "丢了帧就不能当完整回答");
    assert.equal(finish.finishReason, "interrupted");
  } finally {
    await server.close();
  }
});
