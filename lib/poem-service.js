/**
 * 诗集检索的工作线程客户端。
 *
 * 诗集（45MB gzip，解压后 33 万首）与全量扫描都放在 worker_threads 里：
 * - 主线程只在需要时启动 worker；启动服务时不再预读整部诗集；
 * - 检索期间主线程继续处理 HTTP/SSE；
 * - 空闲一段时间后自动结束 worker，把内存还回去；
 * - 没有未完成任务时 worker 被 unref，脚本或测试可以自然退出。
 */

import { Worker } from "node:worker_threads";

const WORKER_URL = new URL("./poem-worker.js", import.meta.url);
const IDLE_SHUTDOWN_MS = 60_000;

/** @type {Worker | null} */
let worker = null;
let idleTimer = null;
let nextId = 1;
/** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void }>} */
const pending = new Map();

function rejectAll(error) {
  for (const item of pending.values()) item.reject(error);
  pending.clear();
}

function clearIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleShutdown() {
  clearIdleTimer();
  if (!worker) return;
  worker.unref();
  idleTimer = setTimeout(() => {
    idleTimer = null;
    void closePoemWorker();
  }, IDLE_SHUTDOWN_MS);
  idleTimer.unref?.();
}

function getWorker() {
  if (worker) return worker;
  // 不继承父进程 execArgv：内联脚本的 --input-type、测试环境注入的参数都可能让 Worker 起不来。
  const instance = new Worker(WORKER_URL, { type: "module", execArgv: [] });
  worker = instance;

  instance.on("message", (message) => {
    if (worker !== instance) return;
    const item = pending.get(message?.id);
    if (!item) return;
    pending.delete(message.id);
    if (message.ok) item.resolve(message.result);
    else item.reject(new Error(String(message.error || "诗集检索失败。")));
    if (!pending.size) scheduleIdleShutdown();
  });

  instance.on("error", (error) => {
    if (worker !== instance) return;
    worker = null;
    clearIdleTimer();
    rejectAll(error instanceof Error ? error : new Error(String(error)));
  });

  instance.on("exit", (code) => {
    if (worker !== instance) return;
    worker = null;
    clearIdleTimer();
    if (pending.size) {
      rejectAll(new Error(`诗集检索进程意外退出（代码 ${code}）。`));
    }
  });

  // 刚创建、还没任务时不要拖住进程退出。
  instance.unref();
  return instance;
}

/**
 * 向 worker 发一个任务。
 * @param {string} action
 * @param {object} args
 * @returns {Promise<any>}
 */
function request(action, args) {
  return new Promise((resolve, reject) => {
    let instance;
    try {
      instance = getWorker();
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    clearIdleTimer();
    instance.ref();
    const id = nextId;
    nextId += 1;
    pending.set(id, { resolve, reject });
    try {
      instance.postMessage({ id, action, args });
    } catch (error) {
      pending.delete(id);
      if (!pending.size) scheduleIdleShutdown();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/**
 * @param {string} author
 * @param {string} title
 */
export function findPoemsInWorker(author, title) {
  return request("findPoems", { author, title });
}

/**
 * @param {object} args 同 searchPoemLines
 */
export function searchPoemLinesInWorker(args) {
  return request("searchPoemLines", args);
}

/**
 * @param {object} args 同 searchPoemMeaning
 */
export function searchPoemMeaningInWorker(args) {
  return request("searchPoemMeaning", args);
}

/**
 * 结束 worker 并拒绝未完成的任务（服务关闭或空闲回收时调用）。
 * @returns {Promise<void>}
 */
export async function closePoemWorker() {
  clearIdleTimer();
  const instance = worker;
  worker = null;
  if (!instance) {
    rejectAll(new Error("诗集检索已关闭。"));
    return;
  }
  rejectAll(new Error("诗集检索已关闭。"));
  try {
    await instance.terminate();
  } catch {
    /* 已经退出就算了。 */
  }
}
