/**
 * 密钥加密后端判断：Linux 的 basic_text 只是固定口令弱混淆，不能当作系统加密。
 * 用 Node 的模块钩子模拟 electron 的 safeStorage，不依赖 Electron 运行时。
 */

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { registerHooks } from "node:module";
import { test } from "node:test";

test("Linux basic_text 后端不算可用加密，仍退回明文保存", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shici-secret-"));
  const fake = join(dir, "electron-basic.cjs");
  writeFileSync(fake, `
    module.exports = { safeStorage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => "basic_text",
      encryptString: (s) => Buffer.from("weak:" + s, "utf8"),
      decryptString: (b) => Buffer.from(b).toString("utf8").replace(/^weak:/, ""),
    } };
  `);
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "electron") return { url: pathToFileURL(fake).href, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });

  const secret = await import(`../lib/secret.js?backend=basic_text_${Date.now()}`);
  assert.equal(secret.canEncrypt(), false);
  assert.equal(secret.encryptString("sk-weak"), null);
  assert.equal(secret.decryptString(Buffer.from("weak:sk-weak").toString("base64")), null);
});
