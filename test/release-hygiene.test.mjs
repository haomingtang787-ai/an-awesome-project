import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative) => fs.readFileSync(path.join(root, relative), "utf8");
const exists = (relative) => fs.existsSync(path.join(root, relative));

const pkg = JSON.parse(read("package.json"));
const lock = JSON.parse(read("package-lock.json"));
const readme = read("README.md");
const npmHelp = read("scripts/npm-help.mjs");
const gitignore = read(".gitignore").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

test("发布卫生：版本号、许可、版权与打包配置彼此一致", () => {
  assert.equal(pkg.version, "1.6.0");
  assert.equal(pkg.license, "MIT");
  assert.equal(lock.version, "1.6.0");
  assert.equal(lock.packages[""].version, "1.6.0");
  assert.equal(lock.packages[""].license, "MIT");
  assert.equal(pkg.build.copyright, "Copyright (c) 2026 诗窗 contributors");
  assert.equal(pkg.build.appId, "local.shichuang.app");
  assert.equal(pkg.build.productName, "诗窗");
  assert.equal(pkg.build.nsis.artifactName, "ShiChuang-setup-${version}.${ext}");
  assert.equal(pkg.build.nsis.shortcutName, "诗窗");
  assert.equal(pkg.build.nsis.createDesktopShortcut, "always");
  assert.equal(pkg.build.nsis.createStartMenuShortcut, true);
  assert.equal(pkg.build.nsis.oneClick, false);
  assert.equal(pkg.build.nsis.allowToChangeInstallationDirectory, true);
  assert.equal(pkg.build.nsis.deleteAppDataOnUninstall, false);
  assert.deepEqual(Object.keys(pkg.dependencies), ["opencc-js"]);
  assert.deepEqual(Object.keys(lock.packages[""].dependencies), ["opencc-js"]);
  assert.equal(pkg.engines.node, ">=22");
  assert.equal(lock.packages[""].engines.node, ">=22");
});

test("发布卫生：安装包附带 data 时不再排除 SOURCES.txt，许可与数据来源随包附带", () => {
  const dataResource = pkg.build.extraResources.find((item) => item.from === "data");
  assert.ok(dataResource, "extraResources 应附带 data 目录");
  assert.deepEqual(dataResource.filter, ["**/*", "!**/poems.json", "!**/*.tmp"]);
  assert.ok(!dataResource.filter.some((pattern) => pattern.includes("SOURCES.txt")));
  assert.ok(!dataResource.filter.some((pattern) => pattern.includes("licenses")));

  const sources = read("data/SOURCES.txt");
  for (const key of ["平水韵", "词林正韵", "诗集", "词谱", "典故"]) {
    assert.ok(sources.includes(key), `SOURCES.txt 应说明 ${key} 的来源与许可`);
  }
  assert.ok((sources.match(/许可：MIT/g) || []).length >= 5);
  for (const license of ["chinese-word-rhyme.txt", "chinese-poetry.txt", "couyun.txt", "allusion-database.txt"]) {
    const relative = `data/licenses/${license}`;
    assert.ok(exists(relative), `应保留上游许可文件 ${relative}`);
    assert.ok(read(relative).trim().length > 0);
    assert.ok(sources.includes(`data/licenses/${license}`), `SOURCES.txt 应指向 ${relative}`);
  }
});

test("发布卫生：根目录 LICENSE 为 MIT 全文，与 package.json 版权一致", () => {
  const license = read("LICENSE");
  assert.match(license, /^MIT License\n/);
  assert.match(license, /Copyright \(c\) 2026 诗窗 contributors/);
  assert.match(license, /Permission is hereby granted, free of charge/);
  assert.match(license, /THE SOFTWARE IS PROVIDED "AS IS"/);
});

test("发布卫生：.gitignore 忽略本地构建产物与工作区，不忽略字频数据", () => {
  for (const rule of ["dist-build/", "dist-v*/", ".workbuddy/", "config.local.json", "dist/", "dist-out/", "node_modules/"]) {
    assert.ok(gitignore.includes(rule), `.gitignore 应包含 ${rule}`);
  }
  assert.ok(!gitignore.includes("data/charfreq.json"), "字频数据随仓库提供，不应忽略");
  assert.ok(exists("data/charfreq.json"));
});

test("发布卫生：README 写清真实依赖、Node 版本、安装包产物、配置位置与密钥落盘", () => {
  assert.doesNotMatch(readme, /axios/i);
  assert.doesNotMatch(readme, /诗窗\.exe/);
  assert.doesNotMatch(readme, /Node\.js 18/);

  assert.match(readme, /Node\.js 22 或更高版本/);
  assert.match(readme, /HTTP 请求使用 Node\.js 内置 `fetch`/);
  assert.match(readme, /运行时依赖只有 `opencc-js`/);
  assert.match(readme, /ShiChuang-setup-<version>\.exe/);
  assert.match(readme, /ShiChuang-setup-1\.6\.0\.exe/);
  assert.match(readme, /NSIS 安装程序/);
  assert.match(readme, /桌面快捷方式/);
  assert.match(readme, /开始菜单快捷方式/);
  assert.match(readme, /卸载默认保留应用数据/);

  assert.match(readme, /SHICI_CONFIG/);
  assert.match(readme, /PORTABLE_EXECUTABLE_DIR/);
  assert.match(readme, /app\.getPath\("userData"\)/);
  assert.match(readme, /safeStorage/);
  assert.match(readme, /apiKeyEnc/);
  assert.match(readme, /DPAPI/);
  assert.match(readme, /apiKey` 明文/);
  assert.match(readme, /mode 0o600/);
  assert.match(readme, /Windows 会忽略 mode/);
  assert.match(readme, /ACL/);

  assert.match(readme, /本地查律/);
  assert.match(readme, /查诗 \/ 查词谱/);
  assert.match(readme, /POST \/api\/cipu/);
  assert.match(readme, /POST \/api\/meter/);
  assert.match(readme, /不会自动带入模型对话/);
  assert.match(readme, /单实例/);
  assert.match(readme, /最多保留 40 则/);
  assert.match(readme, /单条导出/);
  assert.match(readme, /本地日期/);
  assert.match(readme, /需要限时内再点一次确认/);
  assert.doesNotMatch(readme, /粒子位置/);
  assert.match(readme, /字位与平仄计数/);
  assert.match(readme, /带格律卡片（诗卡\/词卡）的回答另有「存诗笺」/);
  assert.match(readme, /无卡回答（纯赏析、闲聊、检索等）不显示该按钮/);
  assert.match(readme, /按词牌句读精确合并/);
  assert.match(readme, /覆盖全篇的成诗/);
  assert.match(readme, /整篇复核过的版本/);
  assert.match(readme, /诗稿前后有多余内容时只取成诗部分并提示核对/);
  assert.match(readme, /按与卡片原稿及整篇复核稿（如有）的整句延续性/);
  assert.match(readme, /无法判断或并列时回落到整篇复核稿（如有）或初检稿并提示核对/);
  assert.match(readme, /单块精确但与初检稿差别较大（与初检稿及复核稿均无整句重合）时仍预填该版并提示核对/);
  assert.match(readme, /回答里只有残句或引用时回落到整篇复核稿（如有，直接预填，不再另外提示）或初检稿；陪改回合回落初检稿时会提示核对/);
  assert.doesNotMatch(readme, /残句或引用时回落到整篇复核稿（如有）或初检稿并提示核对/);
  assert.doesNotMatch(readme, /只取最完整的一版/);
  assert.doesNotMatch(readme, /无法判断或与初检稿差别较大时回落到初检稿/);
  assert.match(readme, /谱格卡片上随格显示/);
  assert.match(readme, /可更新/);
  assert.match(readme, /data\/SOURCES\.txt/);
  assert.match(readme, /data\/licenses\//);
  assert.match(readme, /MIT 许可/);
});

test("发布卫生：npm run help 输出真实脚本与安装包/配置说明，无过期产物名", () => {
  const output = execFileSync(process.execPath, [path.join(root, "scripts/npm-help.mjs")], { encoding: "utf8" });
  assert.doesNotMatch(output, /axios/i);
  assert.doesNotMatch(output, /诗窗\.exe/);
  assert.match(output, /ShiChuang-setup-<version>\.exe/);
  assert.match(output, /npmmirror/);
  assert.match(output, /npm run desktop/);
  assert.match(output, /npm test/);
  assert.match(output, /「诗窗」/);
  assert.match(output, /desktop\/start-menu shortcuts/i);
  assert.match(output, /user data folder/);
  assert.match(output, /SHICI_CONFIG/);
  assert.match(output, /SHICI_DEV_NO_TOKEN=1/);
  assert.doesNotMatch(npmHelp, /诗窗\.exe/);
});

test("发布卫生：启动脚本不再指向旧的 dist\\诗窗.exe 或 Node.js 18+", () => {
  const ps1 = read("scripts/open-shichuang.ps1");
  assert.doesNotMatch(ps1, /诗窗\.exe/);
  assert.doesNotMatch(ps1, /Node\.js 18/);
  assert.match(ps1, /shichuang\.exe/);
  assert.match(ps1, /NSIS 安装包/);
  assert.match(ps1, /Node\.js 22\+/);
});

test("发布卫生：npm test 脚本跨平台可运行并覆盖所有测试文件", () => {
  assert.equal(pkg.scripts.test, "node --test \"test/*.test.mjs\"");
  assert.equal(pkg.scripts.desktop, "electron .");
  assert.equal(pkg.scripts["build:exe"], "node scripts/build-exe.mjs");
  assert.equal(pkg.scripts.help, "node scripts/npm-help.mjs");
  const testFiles = fs.readdirSync(path.join(root, "test")).filter((name) => name.endsWith(".test.mjs"));
  assert.ok(testFiles.length >= 22, `测试文件数量偏少：${testFiles.length}`);
});
