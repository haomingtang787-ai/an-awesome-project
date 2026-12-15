/**
 * 设置页的密钥保护提示要跟随实际落盘方式更新：
 * 启动时是命令行留下的明文配置，用户在设置页保存后改为系统加密，提示不能还停留在「明文」。
 * 用模块钩子模拟 Electron safeStorage 可用，不依赖真实 Electron 运行时。
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { registerHooks } from "node:module";
import { after, test } from "node:test";

let handle = null;

after(async () => {
  if (handle) await handle.close();
});

test("明文配置在系统加密可用后保存，keyHint 与 isKeyEncrypted 同步更新", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shici-secret-status-"));
  const configPath = join(dir, "config.local.json");
  writeFileSync(configPath, JSON.stringify({
    apiKey: "sk-old",
    baseUrl: "http://127.0.0.1:9/v1",
    model: "mock-model",
    maxIterations: 3,
    maxRetries: 0,
  }));
  process.env.SHICI_CONFIG = configPath;

  const fake = join(dir, "electron-dpapi.cjs");
  writeFileSync(fake, `
    module.exports = { safeStorage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => "dpapi",
      encryptString: (s) => Buffer.from("enc:" + s, "utf8"),
      decryptString: (b) => {
        const text = Buffer.from(b).toString("utf8");
        if (!text.startsWith("enc:")) throw new Error("bad");
        return text.slice(4);
      },
    } };
  `);
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "electron") return { url: pathToFileURL(fake).href, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });

  const { startServer } = await import("../server.js");
  handle = await startServer({ port: 0, quiet: true });
  const base = `http://127.0.0.1:${handle.port}`;
  const headers = {
    "Content-Type": "application/json",
    "X-ShiChuang-Token": handle.token,
  };

  const before = await fetch(`${base}/api/settings`, { headers });
  const beforeView = await before.json();
  assert.equal(before.status, 200);
  assert.equal(beforeView.keyHint, "已保存（命令行模式，明文）");

  const saved = await fetch(`${base}/api/settings`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      apiKey: "sk-new",
      baseUrl: "http://127.0.0.1:9/v1",
      model: "mock-model",
      maxIterations: 3,
    }),
  });
  const savedView = await saved.json();
  assert.equal(saved.status, 200, savedView.error);
  assert.equal(savedView.keyHint, "已保存（系统加密）");

  const onDisk = JSON.parse(readFileSync(configPath, "utf8"));
  assert.equal(onDisk.apiKey, undefined);
  assert.equal(Buffer.from(onDisk.apiKeyEnc, "base64").toString("utf8"), "enc:sk-new");

  const configModule = await import("../config.js");
  assert.equal(configModule.isKeyEncrypted(), true);
});
