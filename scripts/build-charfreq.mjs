/**
 * 从本地诗集统计字频，生成 data/charfreq.json。
 * 运行：node scripts/build-charfreq.mjs
 *
 * 换字候选要挑「诗人真会用」的字，而不是把韵书里的生僻字一股脑端出来。
 * 平水韵收字约八千，其中大半是生僻字；按诗集出现次数排序后，
 * 前列的字才适合拿来给用户做替换建议。
 *
 * 只保留平水韵或《词林正韵》收有的字，诗集里没有的字不进表。
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = process.env.SHICI_DATA ? resolve(process.env.SHICI_DATA) : join(root, "data");

/** 保留前多少个字。够覆盖常用字，又不至于让文件过大。 */
const KEEP = 8000;

/**
 * @param {string} name
 * @returns {object}
 */
function readJson(name) {
  return JSON.parse(readFileSync(join(dataDir, name), "utf8"));
}

function readPoems() {
  const gzipPath = join(dataDir, "poems.json.gz");
  const plainPath = join(dataDir, "poems.json");
  let gzError = null;
  if (existsSync(gzipPath)) {
    try {
      const raw = gunzipSync(readFileSync(gzipPath));
      return JSON.parse(raw.toString("utf8"));
    } catch (error) {
      gzError = error;
    }
  }
  if (existsSync(plainPath)) {
    try {
      return JSON.parse(readFileSync(plainPath, "utf8"));
    } catch (error) {
      if (gzError) {
        throw new Error(`读取 ${gzipPath} 失败（${gzError.message}），回退读取 ${plainPath} 也失败（${error.message}）。`);
      }
      throw error;
    }
  }
  if (gzError) {
    throw new Error(`读取 ${gzipPath} 失败（${gzError.message}），也没有找到 ${plainPath}；请先运行 npm run build:data。`);
  }
  throw new Error(`没有找到 ${gzipPath} 或 ${plainPath}；请先运行 npm run build:data。`);
}

const pingshui = readJson("pingshui.json");
const cilin = readJson("cilin.json");

/** 韵书收有的字才留。 */
const known = new Set();
for (const group of [...pingshui.groups, ...cilin.groups]) {
  for (const ch of group.chars) known.add(ch);
}
// 简繁别名也算收有，否则简体查询会漏。
for (const key of Object.keys(pingshui.alias || {})) known.add(key);
for (const key of Object.keys(cilin.alias || {})) known.add(key);

const poems = readPoems();
const counts = new Map();
const han = /\p{Script=Han}/u;

for (const row of poems.poems) {
  const text = String(row[2] || "");
  for (const ch of text) {
    if (!han.test(ch) || !known.has(ch)) continue;
    counts.set(ch, (counts.get(ch) || 0) + 1);
  }
}

const ranked = [...counts.entries()]
  .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh"))
  .slice(0, KEEP);

/**
 * 紧凑写法：一串按频次降序排好的字，加一串同序的次数。
 * 读的时候按下标取，rank 就是下标。
 */
const out = {
  note: "诗集字频，按出现次数降序。chars[i] 的次数是 counts[i]，名次是 i。",
  source: "data/poems.json（chinese-poetry）",
  size: ranked.length,
  chars: ranked.map(([ch]) => ch).join(""),
  counts: ranked.map(([, count]) => count),
};

writeFileSync(join(dataDir, "charfreq.json"), `${JSON.stringify(out)}\n`, "utf8");
console.log(`字频表 ${ranked.length} 字，最高 ${ranked[0][1]} 次，最低 ${ranked.at(-1)[1]} 次。`);
