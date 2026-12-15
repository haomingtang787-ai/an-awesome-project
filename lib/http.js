/**
 * 本机 HTTP 小封装。用 Node 自带 fetch，不再依赖 axios。
 */

/**
 * @param {AbortSignal | undefined} outer
 * @param {number} timeoutMs
 * @returns {{ signal: AbortSignal, cancel: () => void, timedOut: () => boolean, touch: () => void }}
 */
function withTimeout(outer, timeoutMs) {
  const ac = new AbortController();
  let timedOut = false;
  let timer = null;

  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      ac.abort(Object.assign(new Error("等待响应超时。"), { name: "TimeoutError", code: "ETIMEDOUT" }));
    }, timeoutMs);
  };
  arm();

  const onAbort = () => {
    ac.abort(outer?.reason || Object.assign(new Error("请求已取消。"), { name: "AbortError" }));
  };

  if (outer) {
    if (outer.aborted) onAbort();
    else outer.addEventListener("abort", onAbort, { once: true });
  }

  return {
    signal: ac.signal,
    timedOut: () => timedOut,
    /** 流式响应每收到一块就重新计时，超时按「多久没有新数据」算。 */
    touch: arm,
    cancel() {
      if (timer) clearTimeout(timer);
      if (outer) outer.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * 同一个错误对象的归一化：把超时、取消、网络不通都收成带 name / code 的 Error。
 * @param {unknown} error
 * @param {{ signal?: AbortSignal, timedOut: () => boolean }} scoped
 * @returns {Error}
 */
function normalizeError(error, scoped) {
  if (scoped.signal?.aborted && !scoped.timedOut()) {
    return Object.assign(new Error("请求已取消。"), { name: "AbortError" });
  }
  if (scoped.timedOut() || (error && (error.name === "TimeoutError" || error.code === "ETIMEDOUT"))) {
    return Object.assign(new Error("等待响应超时。"), { name: "TimeoutError", code: "ETIMEDOUT" });
  }
  if (error && error.name === "AbortError") {
    return Object.assign(new Error("请求已取消。"), { name: "AbortError" });
  }
  const code = error && typeof error.cause?.code === "string" ? error.cause.code : error?.code;
  if (code === "ENOTFOUND" || code === "ECONNREFUSED" || code === "EAI_AGAIN" || code === "ECONNRESET" || code === "EPIPE") {
    return Object.assign(new Error(`无法连接服务（${code}）。`), { name: "NetworkError", code });
  }
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string, string>, body?: unknown, signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<{ status: number, data: unknown }>}
 */
export async function requestJson(url, options = {}) {
  const method = options.method || "GET";
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 30000;
  const scoped = withTimeout(options.signal, timeoutMs);

  try {
    const response = await fetch(url, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(options.headers || {}),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: scoped.signal,
    });

    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    return { status: response.status, data };
  } catch (error) {
    throw normalizeError(error, scoped);
  } finally {
    scoped.cancel();
  }
}

/**
 * 流式请求。成功时逐条把 SSE 的 data 载荷交给 onEvent（已解析成对象），
 * 最后返回 { status, data }：data 为「整段响应不是 SSE」时的兜底 JSON。
 *
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string, string>, body?: unknown, signal?: AbortSignal, timeoutMs?: number, onEvent: (payload: object) => void }} options
 * @returns {Promise<{ status: number, data: unknown, sse: boolean, dropped?: number }>}
 */
export async function requestStream(url, options) {
  const method = options.method || "POST";
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 120000;
  const scoped = withTimeout(options.signal, timeoutMs);

  try {
    const response = await fetch(url, {
      method,
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        ...(options.headers || {}),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: scoped.signal,
    });

    const contentType = String(response.headers.get("content-type") || "");
    if (!response.ok || !response.body || !contentType.includes("text/event-stream")) {
      // 出错、或网关不支持流式：整段读回来，按普通 JSON 处理。
      const text = await response.text();
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      }
      return { status: response.status, data, sse: false };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let dropped = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      // 有新数据就重新计时：长回答只要一直在写，就不算超时。
      scoped.touch();
      buffer += decoder.decode(value, { stream: true });
      buffer = normalizeSseLineEndings(buffer);
      const chunks = buffer.split("\n\n");
      buffer = chunks.pop() || "";
      for (const chunk of chunks) {
        const payloads = parseSseData(chunk);
        dropped += payloads.dropped;
        for (const payload of payloads.items) options.onEvent(payload);
      }
    }
    buffer += decoder.decode();
    buffer = normalizeSseLineEndings(buffer).replace(/\r$/, "\n");
    if (buffer.trim()) {
      const payloads = parseSseData(buffer);
      dropped += payloads.dropped;
      for (const payload of payloads.items) options.onEvent(payload);
    }

    return { status: response.status, data: null, sse: true, dropped };
  } catch (error) {
    throw normalizeError(error, scoped);
  } finally {
    scoped.cancel();
  }
}

/**
 * 统一 SSE 行尾为 \n。末尾单独一个 \r 可能是跨块 CRLF 的前半，先留着等下一块。
 * @param {string} buffer
 * @returns {string}
 */
function normalizeSseLineEndings(buffer) {
  let pendingCr = false;
  let text = buffer;
  if (text.endsWith("\r")) {
    pendingCr = true;
    text = text.slice(0, -1);
  }
  text = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return pendingCr ? `${text}\r` : text;
}

/**
 * 取出一个 SSE 事件块里的 data 载荷。同一事件的多行 data: 先按 \n 拼接再解析，
 * `[DONE]` 跳过；解析失败的帧不能悄悄丢掉，单独计数返回。
 * @param {string} chunk
 * @returns {{ items: object[], dropped: number }}
 */
function parseSseData(chunk) {
  const items = [];
  let dropped = 0;
  const dataLines = [];
  for (const raw of String(chunk).split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line || line.startsWith(":") || !line.startsWith("data:")) continue;
    const value = line.slice(5);
    dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
  }
  const text = dataLines.join("\n").trim();
  if (!text || text === "[DONE]") return { items, dropped };
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") items.push(parsed);
    else dropped += 1;
  } catch {
    dropped += 1;
  }
  return { items, dropped };
}
