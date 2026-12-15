/**
 * 本地服务安全边界：安全响应头、Origin 校验、POST Content-Type 校验。
 * 这里显式打开 SHICI_DEV_NO_TOKEN=1，确认便利模式也不会放过跨站/非 JSON 请求。
 */

process.env.SHICI_DEV_NO_TOKEN = "1";

import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

let handle = null;
let configPath = "";
let diskBefore = "";

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "shici-security-test-"));
  configPath = join(dir, "config.local.json");
  writeFileSync(configPath, JSON.stringify({
    apiKey: "sk-test",
    baseUrl: "http://127.0.0.1:9/v1",
    model: "mock-model",
    maxIterations: 2,
    maxRetries: 0,
  }));
  diskBefore = readFileSync(configPath, "utf8");
  process.env.SHICI_CONFIG = configPath;

  const { startServer } = await import("../server.js");
  handle = await startServer({ port: 0, quiet: true });
});

after(async () => {
  await handle?.close();
});

/**
 * @param {string} method
 * @param {string} path
 * @param {Record<string, string>} [headers]
 * @param {string} [body]
 */
function rawRequest(method, path, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port: handle.port,
      path,
      method,
      headers: { Host: `127.0.0.1:${handle.port}`, ...headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode || 0,
        headers: res.headers,
        text: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function assertSecurityHeaders(headers, label) {
  const csp = String(headers["content-security-policy"] || "");
  assert.match(csp, /default-src 'self'/, `${label} 缺 CSP default-src`);
  assert.match(csp, /object-src 'none'/, `${label} 缺 CSP object-src`);
  assert.equal(headers["x-content-type-options"], "nosniff", `${label} 缺 nosniff`);
  assert.equal(headers["x-frame-options"], "DENY", `${label} 缺 X-Frame-Options`);
  assert.equal(headers["referrer-policy"], "no-referrer", `${label} 缺 Referrer-Policy`);
}

test("所有响应都带安全头：页面、404、405、204、500 与 SSE", async () => {
  const page = await rawRequest("GET", "/");
  assert.equal(page.status, 200);
  assertSecurityHeaders(page.headers, "首页");

  const missing = await rawRequest("GET", "/no-such-page");
  assert.equal(missing.status, 404);
  assertSecurityHeaders(missing.headers, "404");

  const favicon = await rawRequest("GET", "/favicon.ico");
  assert.equal(favicon.status, 204);
  assertSecurityHeaders(favicon.headers, "204");

  const wrongMethod = await rawRequest("PUT", "/api/settings");
  assert.equal(wrongMethod.status, 405);
  assertSecurityHeaders(wrongMethod.headers, "405");

  const brokenUrl = await rawRequest("GET", "/%E0%A4%A");
  assert.equal(brokenUrl.status, 500);
  assertSecurityHeaders(brokenUrl.headers, "500");

  const sse = await rawRequest("POST", "/api/chat", {
    "Content-Type": "application/json",
    Origin: `http://127.0.0.1:${handle.port}`,
  }, JSON.stringify({ text: "你好", stream: true }));
  assert.equal(sse.status, 200);
  assert.match(String(sse.headers["content-type"] || ""), /text\/event-stream/);
  assert.match(sse.text, /event: error/);
  assertSecurityHeaders(sse.headers, "SSE");
});

test("跨站 Origin 被拒，本机同源与无 Origin 放行", async () => {
  const evilGet = await rawRequest("GET", "/api/settings", { Origin: "https://evil.example" });
  assert.equal(evilGet.status, 403);
  assertSecurityHeaders(evilGet.headers, "403");

  const evilPost = await rawRequest("POST", "/api/settings", {
    "Content-Type": "application/json",
    Origin: "https://evil.example",
  }, JSON.stringify({
    apiKey: "sk-evil",
    baseUrl: "http://127.0.0.1:9/v1",
    model: "mock-model",
    maxIterations: 2,
  }));
  assert.equal(evilPost.status, 403);
  assert.equal(readFileSync(configPath, "utf8"), diskBefore, "被拒请求不能改写配置");

  const nullOrigin = await rawRequest("GET", "/api/settings", { Origin: "null" });
  assert.equal(nullOrigin.status, 403);

  const wrongPort = await rawRequest("GET", "/api/settings", { Origin: "http://127.0.0.1:1" });
  assert.equal(wrongPort.status, 403);

  const sameOrigin = await rawRequest("GET", "/api/settings", { Origin: `http://127.0.0.1:${handle.port}` });
  assert.equal(sameOrigin.status, 200);
  assert.deepEqual(JSON.parse(sameOrigin.text).hasKey, true);

  const localAlias = await rawRequest("GET", "/api/settings", { Origin: `http://localhost:${handle.port}` });
  assert.equal(localAlias.status, 200);

  const noOrigin = await rawRequest("GET", "/api/settings");
  assert.equal(noOrigin.status, 200);
});

test("API 的 POST 必须是 application/json，text/plain 被拒", async () => {
  const plain = await rawRequest("POST", "/api/meter", { "Content-Type": "text/plain" }, JSON.stringify({
    text: "白日依山尽，黄河入海流。欲穷千里目，更上一层楼。",
  }));
  assert.equal(plain.status, 415);
  assertSecurityHeaders(plain.headers, "415");

  const noType = await rawRequest("POST", "/api/meter", {}, "{}");
  assert.equal(noType.status, 415);

  const json = await rawRequest("POST", "/api/meter", {
    "Content-Type": "application/json; charset=utf-8",
    Origin: `http://127.0.0.1:${handle.port}`,
  }, JSON.stringify({ text: "白日依山尽，黄河入海流。欲穷千里目，更上一层楼。" }));
  assert.equal(json.status, 200);
  assert.equal(JSON.parse(json.text).presentation.type, "meter");
});
