/**
 * 本地服务：静态界面 + ReAct 接口。
 * 可被桌面端嵌入，也可直接 node server.js 启动。
 * 密钥只留在 config.local.json（或桌面端的用户目录）。
 */

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, normalize, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import config, { assertConfig, saveConfig, isKeyEncrypted, parseBaseUrl } from "./config.js";
import { ReactAgent, POETRY_SYSTEM_PROMPT, formatRequestError, isAbortError } from "./agent.js";
import { executeTool, getToolDefinitions } from "./tools.js";
import { presentTurn } from "./lib/present.js";
import { appRoot } from "./lib/paths.js";
import { requestJson } from "./lib/http.js";
import { analyzeAoJiu, analyzeNianDui } from "./lib/meter.js";
import { checkYunChars } from "./lib/pingshui.js";
import { checkCi, getCiPu } from "./lib/cipu.js";
import { hanzi, splitVerse } from "./lib/text.js";
import { closePoemWorker } from "./lib/poem-service.js";

/** 设为 1 时跳过 API 令牌校验，方便本机网页调试。桌面端仍会带令牌。 */
const DEV_NO_TOKEN = process.env.SHICI_DEV_NO_TOKEN === "1";

const bodyLimit = 1_500_000;

/** 允许访问的 Host 头。只认本机，挡住 DNS rebinding。 */
const ALLOWED_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** 所有响应都带的安全头：CSP 纵深防御，外加禁嗅探、禁嵌套、禁 Referer。 */
const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

/**
 * @param {import("node:http").ServerResponse} res
 */
function applySecurityHeaders(res) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
}

/**
 * @param {import("node:http").IncomingMessage} req
 * @returns {boolean}
 */
function isLocalHost(req) {
  const host = String(req.headers.host || "").toLowerCase();
  if (!host) return false;
  const hostname = host.replace(/:\d+$/, "");
  return ALLOWED_HOSTS.has(hostname);
}

/**
 * 浏览器带了 Origin 时必须指向本机同源页面；没有 Origin 的 curl/CLI 请求放行。
 * @param {import("node:http").IncomingMessage} req
 * @returns {boolean}
 */
function isAllowedOrigin(req) {
  const raw = req.headers.origin;
  if (raw === undefined) return true;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string" || !value.trim()) return false;
  let origin;
  try {
    origin = new URL(value.trim());
  } catch {
    return false;
  }
  if (origin.protocol !== "http:" || origin.username || origin.password) return false;
  if (origin.pathname !== "/" || origin.search || origin.hash) return false;

  const requestHost = String(req.headers.host || "").trim().toLowerCase();
  if (!requestHost) return false;
  if (origin.host.toLowerCase() === requestHost) return true;

  let hostUrl;
  try {
    hostUrl = new URL(`http://${requestHost}`);
  } catch {
    return false;
  }
  if (!ALLOWED_HOSTS.has(hostUrl.hostname.toLowerCase())) return false;
  if (!ALLOWED_HOSTS.has(origin.hostname.toLowerCase())) return false;
  const hostPort = hostUrl.port || "80";
  const originPort = origin.port || "80";
  return hostPort === originPort;
}

/**
 * @param {import("node:http").IncomingMessage} req
 * @returns {boolean}
 */
function isJsonContentType(req) {
  const raw = req.headers["content-type"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return false;
  return value.split(";")[0].trim().toLowerCase() === "application/json";
}

/**
 * @param {import("node:http").IncomingMessage} req
 * @param {string} token
 * @returns {boolean}
 */
function hasValidToken(req, token) {
  const raw = req.headers["x-shichuang-token"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string" || value.length !== token.length) return false;
  try {
    return timingSafeEqual(Buffer.from(value, "utf8"), Buffer.from(token, "utf8"));
  } catch {
    return false;
  }
}

const mime = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

/** DeepSeek 的 OpenAI 兼容地址。模型名从开放平台 GET /models 拉取，不在这里写死。 */
const DEEPSEEK = {
  baseUrl: "https://api.deepseek.com",
};

/** 当前应用版本。页面左下角显示，更新检查也拿它做基准。 */
const APP_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(resolve(appRoot(), "package.json"), "utf8"));
    return String(pkg.version || "");
  } catch {
    return "";
  }
})();

const agent = new ReactAgent({
  config,
  systemPrompt: POETRY_SYSTEM_PROMPT,
  tools: {
    definitions: getToolDefinitions(),
    execute: executeTool,
  },
});

/** 页面保存后，正在跑的这轮引擎也要用新配置。 */
function applyConfigToAgent() {
  agent.apiKey = config.apiKey;
  agent.baseUrl = config.baseUrl;
  agent.model = config.model;
  agent.maxIterations = config.maxIterations;
  agent.maxRetries = config.maxRetries;
}

/**
 * 给页面看的配置。不返回密钥本身。
 */
function settingsView() {
  let ready = true;
  try {
    assertConfig();
  } catch {
    ready = false;
  }
  const key = String(config.apiKey || "").trim();
  return {
    ready,
    version: APP_VERSION,
    baseUrl: config.baseUrl,
    model: config.model,
    maxIterations: config.maxIterations,
    maxRetries: config.maxRetries,
    hasKey: key.length > 0,
    keyHint: key ? (isKeyEncrypted() ? "已保存（系统加密）" : "已保存（命令行模式，明文）") : "",
    deepseek: DEEPSEEK,
  };
}

/**
 * @param {import("node:http").ServerResponse} res
 * @param {number} status
 * @param {object} payload
 */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * @param {import("node:http").IncomingMessage} req
 * @returns {Promise<string>}
 */
function readBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > bodyLimit) {
        reject(Object.assign(new Error("这段对话太长了，请新开一则再继续。"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * @param {import("node:http").ServerResponse} res
 * @param {string} event
 * @param {object} data
 */
function writeSse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * @param {unknown} req
 * @param {object} payload
 */
function wantsStream(req, payload) {
  if (payload && payload.stream === true) return true;
  const accept = String(req.headers?.accept || "");
  return accept.includes("text/event-stream");
}

/**
 * @param {Array<{ name: string, ok?: boolean }>} trace
 */
function toolsSummary(trace) {
  return (Array.isArray(trace) ? trace : []).map((item) => ({
    name: item.name,
    ok: Boolean(item.ok),
  }));
}

/**
 * 判断这一轮更像创作、润色陪改还是纯格律校验。只用于前端呈现：
 * 创作时诗作排在卡片之前；润色陪改时卡片先出、建议后随。
 * @param {string} text
 * @returns {"create" | "polish" | "check" | "auto"}
 */
function detectTask(text) {
  const value = String(text || "");
  if (/润色|修改|改写|重写|改一改|改一下|改改|帮我改|陪我|逐处|推敲|改到|改好|怎么改|如何改|锤炼|打磨|炼字/.test(value)) return "polish";
  if (/创作|作一首|写一首|拟一首|填一首|题一首|来一首|作首|写首|拟首|填首|作一阕|填一阕|写一阕|以.{1,12}为题/.test(value)) {
    return "create";
  }
  if (/核查|校验|检查|平仄|格律|粘对|拗救|韵脚|词谱|词律|入声|用韵|押韵/.test(value)) return "check";
  return "auto";
}

/**
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 */
async function handleChat(req, res) {
  let payload;
  try {
    payload = JSON.parse(await readBody(req) || "{}");
  } catch (error) {
    const status = error && error.status === 413 ? 413 : 400;
    sendJson(res, status, { error: status === 413 ? error.message : "请求不是合法的 JSON。" });
    return;
  }

  const text = String(payload.text ?? "").trim();
  if (!text) {
    sendJson(res, 400, { error: "请先写一点内容。" });
    return;
  }
  if (text.length > 8000) {
    sendJson(res, 400, { error: "这段文字太长了，请分成几次发送。" });
    return;
  }

  try {
    assertConfig();
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }

  const stream = wantsStream(req, payload);
  const history = sanitizeHistory(payload.history);
  const trace = [];
  const ac = new AbortController();
  let settled = false;
  const onResponseClose = () => {
    // 客户端断开或主动 abort fetch 时取消模型请求；正常结束时 settled 已为 true。
    if (!settled) ac.abort();
  };
  res.on("close", onResponseClose);

  if (stream) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
  }

  const emitProgress = (data) => {
    if (stream && !res.writableEnded) writeSse(res, "progress", data);
  };

  /** 正文增量。只在流式响应里发，前端据此逐字显示。 */
  const emitDelta = (text) => {
    if (stream && !res.writableEnded && text) writeSse(res, "delta", { text });
  };

  let finishInfo = null;
  let partial = "";

  try {
    const answer = await agent.run(history, text, {
      signal: ac.signal,
      onRound(round) {
        emitProgress({ kind: "round", round });
      },
      onThought(thought) {
        const clipped = String(thought || "").trim().slice(0, 80);
        if (clipped) emitProgress({ kind: "thought", text: clipped });
      },
      onDelta(piece) {
        partial += piece;
        emitDelta(piece);
      },
      onDeltaReset() {
        // 这一轮其实是工具调用，刚才流出的是草稿，撤掉。
        partial = "";
        if (stream && !res.writableEnded) writeSse(res, "delta_reset", {});
      },
      onRetry(info) {
        emitProgress({ kind: "retry", attempt: info.attempt, max: info.max, message: info.message });
      },
      onToolCall(name) {
        emitProgress({ kind: "tool", name });
      },
      onToolResult(name, content) {
        let result = null;
        let ok = false;
        try {
          result = JSON.parse(content);
          ok = true;
        } catch {
          ok = false;
        }
        trace.push({ name, ok, result });
        emitProgress({ kind: "tool_done", name, ok });
      },
      onToolError(name) {
        trace.push({ name, ok: false, result: null });
        emitProgress({ kind: "tool_done", name, ok: false });
      },
      onMaxIterations(max) {
        emitProgress({ kind: "max", max });
      },
      onFinish(info) {
        finishInfo = info;
      },
    });
    settled = true;
    const body = {
      answer,
      history,
      presentation: presentTurn(trace, { task: detectTask(text) }),
      tools: toolsSummary(trace),
      truncated: Boolean(finishInfo?.truncated),
      finishReason: finishInfo?.finishReason || "",
      usage: finishInfo?.usage || null,
    };
    if (stream) {
      writeSse(res, "done", body);
      res.end();
    } else {
      sendJson(res, 200, body);
    }
  } catch (error) {
    settled = true;
    if (isAbortError(error) || ac.signal.aborted) {
      if (stream) {
        if (!res.writableEnded) {
          // 已经流出来的部分留着，别让用户白等。
          writeSse(res, "error", { error: "已停止。", partial });
          res.end();
        }
      } else if (!res.headersSent) {
        sendJson(res, 499, { error: "已停止。" });
      }
      return;
    }
    const message = formatRequestError(error);
    if (stream) {
      if (!res.writableEnded) {
        writeSse(res, "error", { error: message, partial });
        res.end();
      }
    } else {
      sendJson(res, 502, { error: message });
    }
  } finally {
    res.off("close", onResponseClose);
  }
}

/**
 * @param {unknown} history
 */
/** 每轮送进模型的历史预算（粗略按字估算，中文约 2 字一个 token）。 */
const HISTORY_CHAR_BUDGET = 24000;

/**
 * 整理前端回传的历史：
 * - 丢掉客户端带来的 system 消息与未知角色。系统提示词始终由服务端提供，
 *   这样提示词更新能立刻作用于旧对话，客户端也无法自行注入系统指令；
 * - 从尾部按完整消息组保留最近约 80 条：assistant 的 tool_calls 与紧随其后的所有 tool
 *   响应算一组，普通 user/assistant 单条算一组，绝不从配对中间切开；
 * - 对称清理：删掉孤立/伪造的 tool 消息；assistant 的 tool_calls 若缺响应或格式不全，
 *   整组降级为普通文本，不再带上 tool_calls；
 * - 较早的大段工具观测（韵部字表、诗集正文）折叠成占位，避免每轮重复上传；
 * - 总字数超预算时，从最早的消息开始折叠正文与工具参数（tool_calls 参数也计入预算）。
 *
 * @param {unknown} history
 * @returns {object[]}
 */
export function sanitizeHistory(history) {
  if (!Array.isArray(history)) return [];
  const allowed = new Set(["user", "assistant", "tool"]);
  const source = history
    .filter((item) => item && typeof item === "object" && allowed.has(item.role))
    .map((item) => ({ ...item }));

  // 从尾部向前按组切分，保证 assistant(tool_calls) 与紧随其后的 tool 结果不被拆开。
  /** @type {object[][]} */
  const groups = [];
  let cursor = source.length - 1;
  while (cursor >= 0) {
    const row = source[cursor];
    if (row.role === "tool") {
      let start = cursor;
      while (start > 0 && source[start - 1].role === "tool") start -= 1;
      const before = start > 0 ? source[start - 1] : null;
      if (before && before.role === "assistant" && Array.isArray(before.tool_calls) && before.tool_calls.length) {
        start -= 1;
      }
      groups.push(source.slice(start, cursor + 1));
      cursor = start - 1;
    } else {
      groups.push([row]);
      cursor -= 1;
    }
  }
  groups.reverse();

  const WINDOW = 80;
  const kept = [];
  let count = 0;
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index];
    if (count + group.length > WINDOW && kept.length > 0) break;
    kept.unshift(...group);
    count += group.length;
    if (count >= WINDOW) break;
  }

  // 对称清理：只保留与紧邻 assistant tool_calls 一一对应的 tool 消息。
  const rows = [];
  for (let index = 0; index < kept.length; index += 1) {
    const row = kept[index];
    if (row.role === "tool") continue; // 前面没有对应 tool_calls 的孤立/伪造消息

    if (row.role !== "assistant") {
      rows.push(row);
      continue;
    }

    if (!Array.isArray(row.tool_calls) || !row.tool_calls.length) {
      delete row.tool_calls;
      rows.push(row);
      continue;
    }

    const following = [];
    let end = index + 1;
    while (end < kept.length && kept[end].role === "tool") {
      following.push(kept[end]);
      end += 1;
    }

    const validCalls = [];
    for (const call of row.tool_calls) {
      const id = call && typeof call === "object" && typeof call.id === "string" ? call.id : "";
      const fn = call && typeof call === "object" && call.function && typeof call.function === "object"
        ? call.function
        : null;
      const name = fn && typeof fn.name === "string" ? fn.name : "";
      if (!id || !name) continue;
      let args = fn.arguments;
      if (args == null) args = "{}";
      else if (typeof args !== "string") {
        try {
          args = JSON.stringify(args);
        } catch {
          args = "{}";
        }
      }
      validCalls.push({ id, type: "function", function: { name, arguments: args } });
    }

    const byId = new Map();
    for (const toolMessage of following) {
      const id = typeof toolMessage.tool_call_id === "string" ? toolMessage.tool_call_id : "";
      if (id && !byId.has(id)) byId.set(id, toolMessage);
    }
    const uniqueIds = new Set(validCalls.map((call) => call.id));
    const paired = validCalls.length === row.tool_calls.length
      && validCalls.length > 0
      && uniqueIds.size === validCalls.length
      && validCalls.every((call) => byId.has(call.id));

    if (paired) {
      row.tool_calls = validCalls;
      rows.push(row);
      for (const call of validCalls) {
        rows.push({ ...byId.get(call.id), role: "tool", tool_call_id: call.id });
      }
    } else {
      // 缺响应或格式损坏：整组降级，工具结果也一并丢弃，避免留下孤立 tool。
      delete row.tool_calls;
      const text = typeof row.content === "string" ? row.content.trim() : "";
      if (text) rows.push(row);
    }
    index = end - 1;
  }

  const keepFrom = Math.max(0, rows.length - 6);
  let budget = HISTORY_CHAR_BUDGET;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const content = typeof row.content === "string" ? row.content : "";
    let callsSize = Array.isArray(row.tool_calls) ? JSON.stringify(row.tool_calls).length : 0;
    let size = content.length + callsSize;

    if (i < keepFrom && row.role === "tool" && content.length > 600) {
      row.content = `（较早的工具结果已省略，原有 ${content.length} 字）`;
      size = row.content.length + callsSize;
    }

    if (budget - size < 0 && i < keepFrom) {
      const original = size;
      row.content = `（较早的对话已省略，原有 ${original} 字）`;
      if (Array.isArray(row.tool_calls) && row.tool_calls.length) {
        row.tool_calls = row.tool_calls.map((call) => ({
          ...call,
          function: { ...(call.function || {}), arguments: "{}" },
        }));
      }
      callsSize = Array.isArray(row.tool_calls) ? JSON.stringify(row.tool_calls).length : 0;
      size = row.content.length + callsSize;
    }

    budget -= size;
  }

  return rows;
}

/**
 * @param {string} pathname
 * @param {string} publicDir
 * @returns {string | null}
 */
function fileFor(pathname, publicDir) {
  const decoded = decodeURIComponent(pathname);
  const cleaned = normalize(decoded).replace(/^([/\\])+/, "");
  const full = resolve(publicDir, cleaned);
  if (full !== publicDir && !full.startsWith(publicDir + sep)) return null;
  return full;
}

/**
 * 向 OpenAI 兼容的 /models 拉取当前可用模型。密钥只用于这次请求，不写进日志。
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 */
async function handleModels(req, res) {
  let payload;
  try {
    payload = JSON.parse(await readBody(req) || "{}");
  } catch (error) {
    const status = error && error.status === 413 ? 413 : 400;
    sendJson(res, status, { error: status === 413 ? error.message : "请求不是合法的 JSON。" });
    return;
  }

  const payloadKey = String(payload.apiKey ?? "").trim();
  const savedBaseUrl = String(config.baseUrl || "").trim().replace(/\/+$/, "");
  const baseUrl = String(payload.baseUrl ?? "").trim().replace(/\/+$/, "") || savedBaseUrl;

  if (!baseUrl) {
    sendJson(res, 400, { error: "请先填写接口地址。" });
    return;
  }
  try {
    parseBaseUrl(baseUrl);
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }

  let apiKey = payloadKey;
  if (!apiKey) {
    if (baseUrl !== savedBaseUrl) {
      sendJson(res, 400, { error: "更换接口地址时请重新填写 API 密钥。" });
      return;
    }
    apiKey = String(config.apiKey || "").trim();
  }
  if (!apiKey) {
    sendJson(res, 400, { error: "请先填写 API 密钥，再拉取模型。" });
    return;
  }

  try {
    const { status, data } = await requestJson(`${baseUrl}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      timeoutMs: 30000,
    });
    if (status < 200 || status >= 300) {
      const detail = typeof data === "object" && data
        ? (data.error?.message || data.message || "")
        : "";
      throw Object.assign(new Error(detail || `HTTP ${status}`), { status, data });
    }
    const rows = Array.isArray(data?.data) ? data.data : [];
    const models = [];
    const seen = new Set();
    for (const row of rows) {
      const id = String(row?.id || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const name = String(row?.name || "").trim();
      models.push({ id, name: name && name !== id ? name : "" });
    }
    if (!models.length) {
      sendJson(res, 502, { error: "开放平台没有返回可用模型。" });
      return;
    }
    sendJson(res, 200, { models, baseUrl });
  } catch (error) {
    sendJson(res, 502, { error: formatRequestError(error) });
  }
}

/**
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 */
async function handleSettings(req, res) {
  let payload;
  try {
    payload = JSON.parse(await readBody(req) || "{}");
  } catch (error) {
    const status = error && error.status === 413 ? 413 : 400;
    sendJson(res, status, { error: status === 413 ? error.message : "请求不是合法的 JSON。" });
    return;
  }

  const apiKey = String(payload.apiKey ?? "").trim() || String(config.apiKey || "").trim();
  const baseUrl = String(payload.baseUrl ?? "").trim();
  const model = String(payload.model ?? "").trim();
  const maxIterations = Number(payload.maxIterations);

  if (!apiKey) {
    sendJson(res, 400, { error: "请填写 API 密钥。" });
    return;
  }
  if (!Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > 32) {
    sendJson(res, 400, { error: "工具轮次须为 1 到 32 的整数。" });
    return;
  }

  try {
    await saveConfig({ apiKey, baseUrl, model, maxIterations });
    applyConfigToAgent();
    sendJson(res, 200, settingsView());
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * @param {import("node:http").ServerResponse} res
 * @param {string} filePath
 */
async function sendFile(res, filePath) {
  try {
    const data = await readFile(filePath);
    res.writeHead(200, {
      "Content-Type": mime[extname(filePath)] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    res.end(data);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("未找到页面。");
      return;
    }
    throw error;
  }
}

/**
 * 简单版号比较：只认 x.y.z。返回 1 / 0 / -1。
 * @param {string} a
 * @param {string} b
 */
function compareVersions(a, b) {
  const left = String(a || "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const right = String(b || "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    const x = left[i] || 0;
    const y = right[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

const UPDATE_RELEASE_API = "https://api.github.com/repos/haomingtang787-ai/an-awesome-project/releases/latest";
/** 国内直连 api.github.com 常失败时的回退地址（同一 JSON）。 */
const UPDATE_RELEASE_MIRRORS = [
  UPDATE_RELEASE_API,
  "https://ghfast.top/" + UPDATE_RELEASE_API,
  "https://mirror.ghproxy.com/" + UPDATE_RELEASE_API,
];
const RELEASE_URL_PREFIX = "https://github.com/haomingtang787-ai/an-awesome-project/releases/";
const RELEASE_TAG_PATTERN = /^v?\d+(?:\.\d+){1,2}$/i;
const SETUP_ASSET_PATTERN = /^ShiChuang-setup-(\d+\.\d+\.\d+)\.exe$/;
const RELEASE_DOWNLOAD_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
]);

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isOfficialReleaseUrl(value) {
  return typeof value === "string" && value.startsWith(RELEASE_URL_PREFIX);
}

/**
 * @param {unknown} value
 * @param {string} assetName
 * @returns {boolean}
 */
function isAllowedDownloadUrl(value, assetName) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  if (!RELEASE_DOWNLOAD_HOSTS.has(host)) return false;
  if (host === "github.com" && !url.pathname.startsWith("/haomingtang787-ai/an-awesome-project/releases/")) {
    return false;
  }
  let pathname = url.pathname;
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  return pathname.endsWith(`/${assetName}`);
}

/**
 * 校验镜像返回的 release JSON，只保留白名单内的链接与安装包资产。
 * 版本号不合规时返回 null；链接不合规时退回 GitHub 官方 Release 页。
 *
 * @param {unknown} data
 * @param {string} currentVersion
 * @returns {{ current: string, latest: string, hasUpdate: boolean, url: string, downloadUrl: string, name: string, publishedAt: string } | null}
 */
export function parseReleaseInfo(data, currentVersion) {
  const rawTag = typeof data?.tag_name === "string" ? data.tag_name.trim() : "";
  if (!RELEASE_TAG_PATTERN.test(rawTag)) return null;
  const latest = rawTag.replace(/^v/i, "");
  const fallbackUrl = `${RELEASE_URL_PREFIX}tag/v${latest}`;

  const htmlUrl = typeof data?.html_url === "string" ? data.html_url.trim() : "";
  const url = isOfficialReleaseUrl(htmlUrl) ? htmlUrl : fallbackUrl;

  let downloadUrl = url;
  const assets = Array.isArray(data?.assets) ? data.assets : [];
  for (const item of assets) {
    const assetName = typeof item?.name === "string" ? item.name : "";
    const match = SETUP_ASSET_PATTERN.exec(assetName);
    if (!match || match[1] !== latest) continue;
    const candidate = typeof item?.browser_download_url === "string" ? item.browser_download_url.trim() : "";
    if (!isAllowedDownloadUrl(candidate, assetName)) continue;
    downloadUrl = candidate;
    break;
  }

  const rawName = typeof data?.name === "string" ? data.name.trim() : "";
  return {
    current: currentVersion,
    latest,
    hasUpdate: compareVersions(latest, currentVersion) > 0,
    url,
    downloadUrl,
    name: (rawName || `诗窗 v${latest}`).slice(0, 200),
    publishedAt: typeof data?.published_at === "string" ? data.published_at.slice(0, 64) : "",
  };
}

/**
 * 查一下 GitHub 上最新版是多少。离线时返回错误，不阻断使用。
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 */
async function handleUpdateCheck(req, res) {
  const current = APP_VERSION || "0.0.0";

  let lastError = "查询更新失败。";
  for (const endpoint of UPDATE_RELEASE_MIRRORS) {
    try {
      const { status, data } = await requestJson(endpoint, {
        headers: { "User-Agent": "shichuang", Accept: "application/vnd.github+json" },
        timeoutMs: 15000,
      });
      if (status !== 200) {
        lastError = `查询更新失败（HTTP ${status}）。`;
        continue;
      }
      const info = parseReleaseInfo(data, current);
      if (!info) {
        lastError = "更新信息格式不对。";
        continue;
      }
      sendJson(res, 200, info);
      return;
    } catch (error) {
      const code = error && typeof error.code === "string" ? error.code : "";
      if (code === "ENOTFOUND" || code === "ECONNREFUSED" || code === "EAI_AGAIN" || code === "ETIMEDOUT") {
        lastError = "无法连接 GitHub，请检查网络后再试。";
      } else if (error && (error.name === "TimeoutError" || /超时/.test(String(error.message || "")))) {
        lastError = "查询更新超时，请稍后再试。";
      } else {
        const detail = error instanceof Error ? error.message : String(error);
        lastError = /fetch failed/i.test(detail) ? "无法连接 GitHub，请检查网络后再试。" : detail;
      }
    }
  }

  sendJson(res, 502, { error: lastError });
}

/**
 * 按换行和句读把一段文字切成诗句。
 * @param {string} text
 * @returns {string[]}
 */
function splitPoemText(text) {
  return splitVerse(text);
}

/**
 * 纯本地格律核查。不调模型，不花额度，瞬时返回。
 * 近体诗查粘对、拗救、韵脚；给了词牌就查词谱。
 *
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 */
async function handleMeter(req, res) {
  let payload;
  try {
    payload = JSON.parse(await readBody(req) || "{}");
  } catch (error) {
    const status = error && error.status === 413 ? 413 : 400;
    sendJson(res, status, { error: status === 413 ? error.message : "请求不是合法的 JSON。" });
    return;
  }

  const text = String(payload.text ?? "").trim();
  if (!text) {
    sendJson(res, 400, { error: "请先贴上要查的诗。" });
    return;
  }
  if (text.length > 8000) {
    sendJson(res, 400, { error: "这段文字太长了，请分成几次查。" });
    return;
  }

  const cipai = String(payload.cipai ?? "").trim();
  const book = String(payload.book ?? "").trim();
  /** @type {Array<{ name: string, ok: boolean, result: object | null }>} */
  const trace = [];

  try {
    if (cipai) {
      const result = checkCi({ cipai, text, book: book || undefined });
      trace.push({ name: "checkCiPu", ok: true, result });
    } else {
      const lines = splitPoemText(text);
      if (!lines.length) {
        sendJson(res, 400, { error: "没有找到可查的汉字。" });
        return;
      }
      trace.push({ name: "findAoJiu", ok: true, result: analyzeAoJiu(lines) });
      if (lines.length >= 2) {
        trace.push({ name: "checkNianDui", ok: true, result: analyzeNianDui(lines) });
        // 近体诗韵脚取偶句末字；首句是否入韵由拗救结果里的 rhymeDecision 交代。
        const feet = lines
          .filter((_, index) => index % 2 === 1)
          .map((line) => hanzi(line).at(-1))
          .filter(Boolean);
        if (feet.length >= 2) {
          trace.push({ name: "checkYun", ok: true, result: checkYunChars(feet) });
        }
      }
    }
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }

  sendJson(res, 200, {
    presentation: presentTurn(trace, { task: "check" }),
    tools: toolsSummary(trace),
  });
}

/**
 * 纯本地查词牌谱面。不调模型。
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 */
async function handleCiPu(req, res) {
  let payload;
  try {
    payload = JSON.parse(await readBody(req) || "{}");
  } catch (error) {
    const status = error && error.status === 413 ? 413 : 400;
    sendJson(res, status, { error: status === 413 ? error.message : "请求不是合法的 JSON。" });
    return;
  }

  const cipai = String(payload.cipai ?? "").trim();
  if (!cipai) {
    sendJson(res, 400, { error: "请填写词牌名。" });
    return;
  }

  try {
    const result = getCiPu({
      cipai,
      book: String(payload.book ?? "").trim() || undefined,
      variant: payload.variant,
    });
    sendJson(res, 200, {
      presentation: presentTurn([{ name: "getCiPu", ok: true, result }], { task: "check" }),
      raw: result,
    });
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * 启动本地服务。port 为 0 时由系统分配空闲端口。
 * @param {{ host?: string, port?: number, quiet?: boolean }} [options]
 * @returns {Promise<{ host: string, port: number, close: () => Promise<void> }>}
 */
export async function startServer(options = {}) {
  const host = options.host || "127.0.0.1";
  const token = options.token || randomBytes(16).toString("hex");
  const listenPort = options.port === undefined
    ? (Number(process.env.PORT) || 8787)
    : options.port;
  const quiet = Boolean(options.quiet);
  const publicDir = resolve(appRoot(), "public");

  const server = createServer(async (req, res) => {
    applySecurityHeaders(res);
    try {
      const url = new URL(req.url || "/", `http://${host}`);

      if (url.pathname.startsWith("/api/")) {
        if (!isLocalHost(req)) {
          sendJson(res, 403, { error: "只接受本机访问。" });
          return;
        }
        if (!isAllowedOrigin(req)) {
          sendJson(res, 403, { error: "不接受跨站请求。" });
          return;
        }
        if (req.method === "POST" && !isJsonContentType(req)) {
          sendJson(res, 415, { error: "请求内容须为 application/json。" });
          return;
        }
        if (!DEV_NO_TOKEN && !hasValidToken(req, token)) {
          sendJson(res, 401, { error: "缺少访问令牌。请用终端打印的完整地址打开（带 ?t=），或设置 SHICI_DEV_NO_TOKEN=1 做本机调试。" });
          return;
        }
      }

      if (req.method === "GET" && (url.pathname === "/api/ready" || url.pathname === "/api/settings")) {
        sendJson(res, 200, settingsView());
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/update") {
        await handleUpdateCheck(req, res);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/settings") {
        await handleSettings(req, res);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/models") {
        await handleModels(req, res);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/chat") {
        await handleChat(req, res);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/meter") {
        await handleMeter(req, res);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/cipu") {
        await handleCiPu(req, res);
        return;
      }

      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "不支持这个请求方法。" });
        return;
      }

      if (url.pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }

      const pathname = url.pathname === "/" ? "/index.html" : url.pathname;
      const filePath = fileFor(pathname, publicDir);
      if (!filePath || filePath === publicDir) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("未找到页面。");
        return;
      }
      if (req.method === "HEAD") {
        res.writeHead(200, { "Content-Type": mime[extname(filePath)] || "application/octet-stream" });
        res.end();
        return;
      }
      await sendFile(res, filePath);
    } catch (error) {
      if (res.headersSent) return;
      sendJson(res, 500, { error: "页面服务出错了。" });
      if (!quiet) console.error(error instanceof Error ? error.message : error);
    }
  });

  const address = await new Promise((resolveListen, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      if (error && error.code === "EADDRINUSE") {
        reject(new Error(`端口 ${listenPort} 已被占用。可以换一个，例如：PORT=8788 npm start`));
        return;
      }
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolveListen(server.address());
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(listenPort, host);
  });

  const port = typeof address === "object" && address ? address.port : listenPort;
  // 诗集不再随服务启动预读：第一次真正检索时才在 worker 里加载，空载不占这份内存。
  if (!quiet) {
    if (DEV_NO_TOKEN) {
      console.log(`诗窗已打开：http://${host}:${port}/（已关闭令牌校验）`);
    } else {
      console.log(`诗窗已打开：http://${host}:${port}/?t=${token}`);
      console.log("请用上面的完整地址打开；只开端口号会因缺少令牌无法调用接口。");
    }
    console.log("命令行版本仍可用：npm run cli");
  }

  return {
    host,
    port,
    token,
    close: () => new Promise((resolveClose, reject) => {
      closePoemWorker().catch(() => {}).finally(() => {
        server.close((error) => (error ? reject(error) : resolveClose()));
      });
    }),
  };
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entry === import.meta.url) {
  startServer().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
