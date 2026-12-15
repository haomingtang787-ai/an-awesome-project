/**
 * 更新检查对镜像返回内容的校验：伪造的版本、Release 链接与安装包地址都不能透传给前端。
 */

import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// 指向不存在的临时配置，避免测试进程读取工作区的真实配置。
process.env.SHICI_CONFIG = join(tmpdir(), `shici-update-test-${process.pid}`, "config.local.json");
const { parseReleaseInfo } = await import("../server.js");

const OFFICIAL_RELEASE = "https://github.com/haomingtang787-ai/an-awesome-project/releases/tag/v1.7.0";
const OFFICIAL_ASSET = "https://github.com/haomingtang787-ai/an-awesome-project/releases/download/v1.7.0/ShiChuang-setup-1.7.0.exe";

test("合法的 GitHub Release 返回官方链接与安装包地址", () => {
  const info = parseReleaseInfo({
    tag_name: "v1.7.0",
    html_url: OFFICIAL_RELEASE,
    name: "诗窗 v1.7.0",
    published_at: "2026-12-15T00:00:00Z",
    assets: [
      { name: "ShiChuang-setup-1.7.0.exe.blockmap", browser_download_url: "https://evil.example/a" },
      { name: "ShiChuang-setup-1.7.0.exe", browser_download_url: OFFICIAL_ASSET },
    ],
  }, "1.6.0");
  assert.ok(info);
  assert.equal(info.latest, "1.7.0");
  assert.equal(info.hasUpdate, true);
  assert.equal(info.url, OFFICIAL_RELEASE);
  assert.equal(info.downloadUrl, OFFICIAL_ASSET);
  assert.equal(info.name, "诗窗 v1.7.0");
});

test("伪造的 html_url 与安装包地址回退到 GitHub 官方 Release 页", () => {
  const info = parseReleaseInfo({
    tag_name: "v1.7.0",
    html_url: "https://evil.example/releases/v1.7.0",
    assets: [
      { name: "ShiChuang-setup-1.7.0.exe", browser_download_url: "https://evil.example/ShiChuang-setup-1.7.0.exe" },
      { name: "ShiChuang-setup-1.6.0.exe", browser_download_url: OFFICIAL_ASSET },
      { name: "other.exe", browser_download_url: OFFICIAL_ASSET },
    ],
  }, "1.6.0");
  assert.ok(info);
  assert.equal(info.url, OFFICIAL_RELEASE);
  assert.equal(info.downloadUrl, OFFICIAL_RELEASE, "可疑资产不能用，退回官方 Release 页");

  const spoofedRepo = parseReleaseInfo({
    tag_name: "1.7.0",
    html_url: "https://github.com/haomingtang787-ai/an-awesome-project-evil/releases/tag/v1.7.0",
    assets: [{ name: "ShiChuang-setup-1.7.0.exe", browser_download_url: "http://github.com/haomingtang787-ai/an-awesome-project/releases/download/v1.7.0/ShiChuang-setup-1.7.0.exe" }],
  }, "1.6.0");
  assert.ok(spoofedRepo);
  assert.equal(spoofedRepo.url, OFFICIAL_RELEASE, "仓库路径前缀不对要退回官方链接");
  assert.equal(spoofedRepo.downloadUrl, OFFICIAL_RELEASE, "非 https 下载地址要拒绝");
});

test("异常 tag_name 直接视为无效更新信息", () => {
  for (const tag of ["", "latest", "v1.2.3-beta", "v1", "1.7.0; rm -rf", "<script>"]) {
    assert.equal(parseReleaseInfo({ tag_name: tag, html_url: OFFICIAL_RELEASE }, "1.6.0"), null, `tag=${tag}`);
  }
});
