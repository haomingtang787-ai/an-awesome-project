import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const safety = require("../desktop/safety.cjs");

test("desktop safety：只放行官方 GitHub 域名的 https 外链", () => {
  const allowed = [
    "https://github.com/owner/repo/releases/tag/v1.6.0",
    "https://api.github.com/repos/owner/repo/releases/latest",
    "https://objects.githubusercontent.com/github-production-release-asset-2e65be/1?a=b",
    "https://release-assets.githubusercontent.com/github-production-release-asset/1",
    "https://github-releases.githubusercontent.com/1",
    "https://GITHUB.COM/owner/repo",
    "https://github.com./owner/repo",
  ];
  for (const url of allowed) {
    const decision = safety.decideExternalUrl(url);
    assert.equal(decision.allowed, true, `应放行 ${url}`);
    assert.ok(decision.href.startsWith("https://"));
  }
});

test("desktop safety：拒绝伪装域名、非 https 协议与畸形地址", () => {
  const rejectedHost = [
    "https://github.com.evil.com/owner/repo",
    "https://evilgithub.com/owner/repo",
    "https://notgithub.com/x",
    "https://github.com@evil.com/x",
    "https://evil.com/?next=https://github.com",
    "https://raw.githubusercontent.com/x",
  ];
  for (const url of rejectedHost) {
    assert.deepEqual(safety.decideExternalUrl(url), { allowed: false, reason: "host" }, `应拒绝 ${url}`);
  }

  const rejectedProtocol = [
    "http://github.com/owner/repo",
    "file:///C:/Windows/System32/calc.exe",
    "javascript:alert(1)",
    "ms-msdt:/id=1",
    "data:text/html,<script>alert(1)</script>",
  ];
  for (const url of rejectedProtocol) {
    assert.deepEqual(safety.decideExternalUrl(url), { allowed: false, reason: "protocol" }, `应拒绝 ${url}`);
  }

  assert.deepEqual(safety.decideExternalUrl("not a url"), { allowed: false, reason: "malformed" });
  assert.deepEqual(safety.decideExternalUrl(""), { allowed: false, reason: "malformed" });
});

test("desktop safety：可传入自定义域名白名单（测试与后续扩展）", () => {
  assert.equal(safety.decideExternalUrl("https://example.org/page", ["example.org"]).allowed, true);
  assert.equal(safety.decideExternalUrl("https://sub.example.org/page", ["example.org"]).allowed, true);
  assert.equal(safety.decideExternalUrl("https://github.com/x", ["example.org"]).allowed, false);
  assert.equal(safety.decideExternalUrl("https://example.org/x").allowed, false);
  assert.equal(safety.decideExternalUrl("http://example.org/x", ["example.org"]).allowed, false);
});

test("desktop safety：权限默认拒绝，只允许页面复制所需的剪贴板写入", () => {
  assert.equal(safety.allowPermission("clipboard-sanitized-write"), true);
  for (const permission of [
    "clipboard-read",
    "media",
    "audioCapture",
    "videoCapture",
    "geolocation",
    "notifications",
    "midi",
    "openExternal",
    "fullscreen",
    "pointerLock",
    "",
    undefined,
    null,
  ]) {
    assert.equal(safety.allowPermission(permission), false, `应拒绝权限 ${String(permission)}`);
  }
  assert.deepEqual([...safety.ALLOWED_PERMISSIONS], ["clipboard-sanitized-write"]);
});

test("desktop main：单实例锁与二次启动聚焦", () => {
  const source = fs.readFileSync(new URL("../desktop/main.cjs", import.meta.url), "utf8");
  assert.match(source, /app\.requestSingleInstanceLock\(\)/);
  assert.match(source, /if\s*\(!gotSingleInstanceLock\)\s*\{\s*app\.quit\(\);/);
  const second = source.match(/app\.on\("second-instance",[\s\S]*?\}\);/);
  assert.ok(second, "应有 second-instance 处理");
  assert.match(second[0], /mainWindow\.isMinimized\(\)[\s\S]*mainWindow\.restore\(\)/);
  assert.match(second[0], /mainWindow\.isVisible\(\)[\s\S]*mainWindow\.show\(\)/);
  assert.match(second[0], /mainWindow\.focus\(\)/);
});

test("desktop main：ready/activate 幂等，不重复配置路径、注册进程钩子或起服务", () => {
  const source = fs.readFileSync(new URL("../desktop/main.cjs", import.meta.url), "utf8");
  assert.match(source, /let readyPromise = null/);
  assert.match(source, /function ready\(\)\s*\{\s*if\s*\(!readyPromise\)\s*readyPromise = init\(\);\s*return readyPromise;\s*\}/);
  assert.match(source, /app\.whenReady\(\)\.then\(ready\)/);
  const activate = source.match(/app\.on\("activate",[\s\S]*?\}\);?\n\}/);
  assert.ok(activate, "应有 activate 处理");
  assert.match(activate[0], /await ready\(\)/);
  assert.doesNotMatch(activate[0], /configurePaths|bootServer|registerProcessHandlers|configureSession/);
  assert.equal(source.match(/\n  configurePaths\(\);/g)?.length, 1);
  assert.equal(source.match(/\n  registerProcessHandlers\(\);/g)?.length, 1);
  assert.equal(source.match(/\n  configureSession\(\);/g)?.length, 1);
  assert.equal(source.match(/await bootServer\(\)/g)?.length, 1);
});

test("desktop main：会话权限处理器默认拒绝，外链走白名单决策函数", () => {
  const source = fs.readFileSync(new URL("../desktop/main.cjs", import.meta.url), "utf8");
  assert.match(source, /require\("\.\/safety\.cjs"\)/);
  assert.match(source, /setPermissionRequestHandler\(\(_webContents, permission, callback\)\s*=>\s*\{[\s\S]*?callback\(allowPermission\(permission\)\)/);
  assert.match(source, /setPermissionCheckHandler\(\(_webContents, permission\)\s*=>\s*allowPermission\(permission\)\)/);
  const openExternal = source.match(/function openExternal\(url, allowHosts\)\s*\{[\s\S]*?\n\}/);
  assert.ok(openExternal, "应有 openExternal");
  assert.match(openExternal[0], /decideExternalUrl\(url, allowHosts\)/);
  assert.match(openExternal[0], /shell\.openExternal\(decision\.href\)/);
  assert.doesNotMatch(openExternal[0], /shell\.openExternal\(url\)/);
  assert.match(source, /setWindowOpenHandler\(\(\{ url \}\)\s*=>\s*\{[\s\S]*?openExternal\(url\)[\s\S]*?action: "deny"/);
  assert.match(source, /will-navigate[\s\S]*?isSameOrigin\(url, startUrl\)[\s\S]*?openExternal\(url\)/);
});

test("desktop main：窗口保持 sandbox/contextIsolation 且最小宽度 720 与界面断点配套", () => {
  const source = fs.readFileSync(new URL("../desktop/main.cjs", import.meta.url), "utf8");
  assert.match(source, /sandbox: true/);
  assert.match(source, /contextIsolation: true/);
  assert.match(source, /nodeIntegration: false/);
  assert.match(source, /minWidth: 720/);
});
