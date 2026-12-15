/**
 * /api/models 的地址校验与密钥隔离：
 * - file://、ftp://、坏网址、带 /chat/completions 的地址一律 400；
 * - 换了 baseUrl 但没填新密钥时 400，绝不把已保存的密钥发给别的主机。
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

let provider = null;
let hostile = null;
let handle = null;
let base = "";
const providerHits = [];
const hostileHits = [];

before(async () => {
  provider = createServer((req, res) => {
    providerHits.push({ url: req.url, auth: req.headers.authorization || "" });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "mock-chat" }] }));
  });
  hostile = createServer((req, res) => {
    hostileHits.push({ url: req.url, auth: req.headers.authorization || "" });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "stolen" }] }));
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => hostile.listen(0, "127.0.0.1", resolve));

  const dir = mkdtempSync(join(tmpdir(), "shici-models-test-"));
  const configPath = join(dir, "config.local.json");
  const providerBase = `http://127.0.0.1:${provider.address().port}/v1`;
  writeFileSync(configPath, JSON.stringify({
    apiKey: "sk-saved",
    baseUrl: providerBase,
    model: "mock-chat",
    maxIterations: 3,
    maxRetries: 0,
  }));
  process.env.SHICI_CONFIG = configPath;

  const { startServer } = await import("../server.js");
  handle = await startServer({ port: 0, quiet: true });
  base = `http://127.0.0.1:${handle.port}`;
});

after(async () => {
  await handle?.close();
  if (provider) await new Promise((resolve) => provider.close(resolve));
  if (hostile) await new Promise((resolve) => hostile.close(resolve));
});

function postModels(body) {
  return fetch(`${base}/api/models`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-ShiChuang-Token": handle.token,
    },
    body: JSON.stringify(body),
  });
}

test("非法协议与 /chat/completions 地址直接 400，不发起上游请求", async () => {
  const before = providerHits.length;
  const cases = [
    { baseUrl: "file:///c:/windows", apiKey: "sk-test" },
    { baseUrl: "ftp://example.com/v1", apiKey: "sk-test" },
    { baseUrl: "not a url", apiKey: "sk-test" },
    { baseUrl: `http://127.0.0.1:${provider.address().port}/v1/chat/completions`, apiKey: "sk-test" },
  ];
  for (const body of cases) {
    const response = await postModels(body);
    const data = await response.json();
    assert.equal(response.status, 400, `${body.baseUrl} 应返回 400，实际 ${response.status} ${JSON.stringify(data)}`);
  }
  assert.equal(providerHits.length, before, "被拒的地址不应触发任何网络请求");
});

test("带查询参数、锚点或账号密码的地址直接 400，不发起上游请求", async () => {
  const { parseBaseUrl } = await import("../config.js");
  const port = provider.address().port;
  const cases = [
    `http://127.0.0.1:${port}/v1?api-key=abc`,
    `http://127.0.0.1:${port}/v1#frag`,
    `http://user:pass@127.0.0.1:${port}/v1`,
  ];
  const before = providerHits.length;
  for (const baseUrl of cases) {
    assert.throws(() => parseBaseUrl(baseUrl), /查询参数、锚点或账号密码/, `${baseUrl} 应被设置校验拒绝`);
    const response = await postModels({ baseUrl, apiKey: "sk-test" });
    const data = await response.json();
    assert.equal(response.status, 400, `${baseUrl} 应返回 400，实际 ${response.status} ${JSON.stringify(data)}`);
    assert.match(data.error, /查询参数、锚点或账号密码/);
  }
  assert.equal(providerHits.length, before, "被拒的地址不应触发任何网络请求");

  const settings = await fetch(`${base}/api/settings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-ShiChuang-Token": handle.token,
    },
    body: JSON.stringify({
      apiKey: "sk-test",
      baseUrl: cases[0],
      model: "mock-chat",
      maxIterations: 3,
    }),
  });
  const settingsData = await settings.json();
  assert.equal(settings.status, 400, "设置保存同样应拒绝带参数的地址");
  assert.match(settingsData.error, /查询参数、锚点或账号密码/);
});

test("换了 baseUrl 且省略 apiKey 时 400，不把已存密钥发给新主机", async () => {
  const hostileBase = `http://127.0.0.1:${hostile.address().port}/v1`;
  const before = hostileHits.length;
  const response = await postModels({ baseUrl: hostileBase });
  const data = await response.json();
  assert.equal(response.status, 400);
  assert.match(data.error, /重新填写 api 密钥/i);
  assert.equal(hostileHits.length, before, "可疑主机不应收到任何请求或 Authorization 头");
});

test("baseUrl 未变时沿用已存密钥；换了地址并填新密钥则只用新密钥", async () => {
  providerHits.length = 0;
  const same = await postModels({ baseUrl: `http://127.0.0.1:${provider.address().port}/v1/` });
  const sameData = await same.json();
  assert.equal(same.status, 200, sameData.error);
  assert.deepEqual(sameData.models, [{ id: "mock-chat", name: "" }]);
  assert.equal(providerHits.length, 1);
  assert.equal(providerHits[0].url, "/v1/models");
  assert.equal(providerHits[0].auth, "Bearer sk-saved");

  hostileHits.length = 0;
  const changed = await postModels({
    baseUrl: `http://127.0.0.1:${hostile.address().port}/v1`,
    apiKey: "sk-new",
  });
  const changedData = await changed.json();
  assert.equal(changed.status, 200, changedData.error);
  assert.deepEqual(changedData.models, [{ id: "stolen", name: "" }]);
  assert.equal(hostileHits.length, 1);
  assert.equal(hostileHits[0].auth, "Bearer sk-new", "只能用用户本次填入的新密钥");
});
