/**
 * 构建脚本回归：
 * - build-charfreq 在只有 poems.json.gz（没有 poems.json）的数据目录里也能生成字频表；
 * - 缺少诗集数据时给出明确提示；
 * - build-data 不关闭 TLS 校验。
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = join(root, "data");
const script = join(root, "scripts", "build-charfreq.mjs");

function makeDataDir() {
  const dir = mkdtempSync(join(tmpdir(), "shici-charfreq-"));
  copyFileSync(join(dataDir, "pingshui.json"), join(dir, "pingshui.json"));
  copyFileSync(join(dataDir, "cilin.json"), join(dir, "cilin.json"));
  return dir;
}

test("build-charfreq 只靠 poems.json.gz 也能生成字频表", () => {
  const dir = makeDataDir();
  const poems = { poems: [["", "", "山水风月日天人"]] };
  writeFileSync(join(dir, "poems.json.gz"), gzipSync(Buffer.from(JSON.stringify(poems), "utf8")));

  const result = spawnSync(process.execPath, [script], {
    cwd: root,
    env: { ...process.env, SHICI_DATA: dir },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /字频表 \d+ 字/);

  const out = JSON.parse(readFileSync(join(dir, "charfreq.json"), "utf8"));
  assert.ok(out.size > 0);
  assert.equal(out.chars.length, out.counts.length);
  assert.ok(out.chars.includes("山"), "韵书收录的诗集用字应进入字频表");
  assert.ok(!existsSync(join(dir, "poems.json")), "测试目录不应有明文 poems.json");
});

test("build-charfreq 缺诗集数据时报错并提示先跑 build:data", () => {
  const dir = makeDataDir();
  const result = spawnSync(process.execPath, [script], {
    cwd: root,
    env: { ...process.env, SHICI_DATA: dir },
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /请先运行 npm run build:data/);
});

test("build-data 不再关闭 TLS 证书或吊销校验", () => {
  const source = readFileSync(join(root, "scripts", "build-data.mjs"), "utf8");
  assert.doesNotMatch(source, /sslVerify/i);
  assert.doesNotMatch(source, /ssl-no-revoke/i);
});
