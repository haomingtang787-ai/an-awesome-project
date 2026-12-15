/**
 * 诗集工作线程：解压、加载与检索都在这里做，避免阻塞主线程（HTTP/SSE）。
 * 主线程通过 lib/poem-service.js 发消息，这里按 { id, action, args } 执行后回传。
 */

import { parentPort } from "node:worker_threads";
import { findPoems } from "./poems.js";
import { searchPoemLines, searchPoemMeaning } from "./poem-search.js";

const ACTIONS = {
  findPoems: (args) => findPoems(String(args?.author ?? ""), String(args?.title ?? "")),
  searchPoemLines: (args) => searchPoemLines(args || {}),
  searchPoemMeaning: (args) => searchPoemMeaning(args || {}),
};

parentPort.on("message", (message) => {
  const { id, action, args } = message || {};
  const run = ACTIONS[action];
  if (!run) {
    parentPort.postMessage({ id, ok: false, error: `未知的诗集任务：${action}` });
    return;
  }
  try {
    const result = run(args);
    parentPort.postMessage({ id, ok: true, result });
  } catch (error) {
    parentPort.postMessage({
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
