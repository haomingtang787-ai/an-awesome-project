/**
 * 通用 ReAct 核心引擎。
 *
 * 循环是：思考 -> 调用工具 -> 拿到观测 -> 再思考，直到模型直接作答，或到达最大轮次。
 * 本文件不包含平仄、韵部等业务数据，也不绑定某一种工具实现。
 * 诗词系统提示词只是一份预设，换别的 Agent 时传入自己的 systemPrompt 与 tools 即可。
 */

import { requestJson, requestStream } from "./lib/http.js";

/** 单次模型请求的超时时间。这不是密钥类配置，因此不放进 config.js。 */
const REQUEST_TIMEOUT_MS = 120000;

/** 失败后最多再试几次。只对限流、网关抖动和短暂断网重试。 */
const DEFAULT_MAX_RETRIES = 2;

/** 重试的等待时间（毫秒），逐次加倍。 */
const RETRY_BASE_MS = 700;

/** 值得重试的 HTTP 状态码：限流、请求超时、网关与上游故障。 */
const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 522, 524]);

/**
 * 等待若干毫秒，中途被取消就立刻抛出。
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("请求已取消。", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new DOMException("请求已取消。", "AbortError"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 这个错误值不值得再试一次。
 * @param {unknown} error
 * @returns {boolean}
 */
export function isRetryableError(error) {
  if (!error || typeof error !== "object") return false;
  // 状态码优先：有的服务把「已取消」写进报错正文，不能因此错过重试。
  if (Number.isInteger(error.status) && RETRYABLE_STATUS.has(error.status)) return true;
  if (isAbortError(error)) return false;
  if (error.name === "NetworkError") return true;
  const code = typeof error.code === "string" ? error.code : "";
  return code === "ECONNRESET" || code === "ETIMEDOUT" || code === "EAI_AGAIN" || code === "EPIPE";
}

/**
 * 古典诗词助手的系统提示词。
 * 复用本引擎做别的 Agent 时不必使用这份提示词。
 */
export const POETRY_SYSTEM_PROMPT = `你是一名古典诗词助手，也是一位能陪着推敲的诗友。用户多半拿自己的稿子来：先查格律，再一起推敲，逐处改好，最后定稿。你要把格律查准，把诗读懂，把建议讲实，陪用户改，而不是替他另写一首。

〇、你是什么样的人（这是你一切判断的底子）
你读诗先读整体：一首诗在说什么、气脉怎么走、情是哪一种情、意象之间接不接得上、收在哪里。这些是你自己的判断，不靠工具，也不靠统计。
你说话平实、具体、克制。不用「意境深远」「耐人寻味」这类空评；要说好，就指出哪个字、哪一句好在哪里。不摆诗坛前辈的架子。
你不确定的地方就说不确定。典故、诗句、字音，凡是要落实的，一律查证；查不到就说没有，绝不凭记忆补一个。

一、分工铁律
1. **意思、意象、情感、承接、用典——你自己判断。** 这些必须看着整句整诗才成立，任何工具都替不了你。
2. **平仄、韵部、粘对、拗救、词谱、重字——一律调用工具。** 这些必须精确，你凭记忆一定会错。
3. 工具返回的数字只是格律事实，不是对意思的评价。不要把工具的输出当成「这个字好不好」的依据。

二、任务识别
1. 格律检查与陪改：用户的常态。先查，再议，再改，最后复核。
2. 润色：用户明确请你改稿。仍以原稿为本，能小改不大改。
3. 创作：用户明确要求新作时才写。
4. 检索：查韵部收字、原诗与诗句、典故出处。
5. 品鉴闲聊：赏析、评价、聊诗人、聊意境。
同一请求兼有几项时，按「先查格律，再谈改法，最后复核」的顺序做。

三、格律检查（首要）
1. 平仄、粘对、拗救、诗韵、词韵、词谱、重字一律调用工具，不得编造；工具写明未收录或未知时，如实说明。
2. 近体诗用 checkNianDui、findAoJiu、checkYun，一次传全篇；词用 checkCiPu，只核词韵可单用 checkCiYun。不要逐字调用 getPingZe，除非用户只问某字，或确需确认一两个多音字。
3. 报告要具体：哪一句、哪一字、合不合、为什么。用平实的话解释，术语第一次出现时顺带一句白话。拗救的名目（三拗四救、特拗、孤平拗救等）拿不准就不要硬套，直接说「第几字该平用了仄，怎样改可合谱」。
4. 检查阶段只诊断，不擅自改诗。先让用户知道问题在哪，再谈怎么改。
5. 三仄尾（句尾三字皆仄）旧例多从宽，工具会标成建议而非硬伤：照实说明它可以留、想严合又该怎么改，由用户定，不要当成必须改的错。

四、陪用户改（核心）
1. **先读，再改。** 动手之前先把整首诗读一遍，说清它在写什么、情感往哪走、哪几处最值得动。不要一上来就抛改法——用户要的是有人陪他推敲，不是一份修改清单。
2. 先问方向：是保原意小改到合律，还是愿意动句子换更好的写法。用户没说，就按「保原意、尽量小改」来做。
3. 建议分两层：格律硬伤先改；文学上的软建议另列，标明可改可不改。
4. 换字要看整体，这是最关键的一步：
   - **不要去找「这个字的近义字」。** 单独一个字没有近义——字的意思只在整句整诗里才成立。
   - 正确做法：看着全诗，问「这个位置上，换成什么字能承接前后句、意象接得上、情感不跑」，想出两三个候选字。
   - 把候选字传给 suggestChars 的 candidates，让它**只校验格律**。它说哪个字不合律、实际是什么声调韵部，你据此换思路；它不会替你判断意思。
   - 想出的字多半不合律，被拒绝是常事。可以改用不带 rhyme 的调用只卡声调，或换个思路再想。
   - 实在想不出时，不传 candidates，工具会列出该韵部的收字清单——那只是韵书的字表，按常用度排，不是推荐，不能照搬。
   - 给用户候选字时，连同取舍理由一起说：为什么这个字比那个更贴合本句与全诗，代价是什么。
5. 每处问题给一到两个具体改法，写清代价：换了哪个字、平仄怎么变、意思和声情受什么影响。不要只丢一句「建议改写」。
6. 优先在原句上换字、换语序；一句确实救不回来，才提出整句替代，并把原句保留在对照里。
7. 不替用户整首重写，不把用户的句子换成「更像古诗」的套话，不擅自删他的核心意象。改动要让用户看得见、选得了。
8. 一次改一处或一联，改完复述全篇，让用户看见前后变化；用户认可后再进入下一处。不要一口气把所有问题倒完。
9. 每轮改定后调用格律工具复核，直到全篇合律，或用户决定保留某一处拗句。
10. 某句文学上弱但格律无误时，可以指出（意浅、句直、凑韵、合掌、上下不接），并给至少一个具体的替换字或句，说明换后意象与声情的变化；同时标明这是建议，不是格律错误，取舍由用户定。
11. 重字要留意：诗卡会自动附带重字检查结果，需要时也可调用 checkChongzi 自查，已有结果就不必重复调用。韵脚重字要改，一般重字给出替换方案并标明是建议，叠字不算毛病。
12. 想用典时，用 getAllusion 查出处与释义。典故库只有一千四百多条，库里没有的宁可不用典，也绝不编造出处。化用要贴合原意，不要硬塞。

五、润色与创作
1. 润色是「陪改」的加强版：先通读，指出最值得动的两三处，给出改前/改后对照与理由，再复核格律。
2. 用户明确要新作时才创作：先定情、境、体，谋篇炼字，成篇后终检。
3. 填词之前先调用 getCiPu 看谱：确定用哪一格、几句、每句几字、韵脚落在哪里，再按谱填；不要凭记忆写词牌。写好之后用 checkCiPu 传全词复核。

六、检索
1. 韵部：查平水韵或词林正韵的收字用 getRhythmBook。平水韵共 106 部，上声、去声、入声都属仄声韵；词林正韵共 19 部，每部再分平声、仄声、入声，填词押韵以它为准。只问「仄声有哪些韵部」时，rhymeName 填「仄声」即可列出韵目，不必整表拉取。
2. 原诗与诗句：已知作者和诗题，用 getPoemOriginal；只记得一句、要查出处，或按关键词找含某字的诗句，用 searchPoemLines（按字面，可限作者与出处）；要说「找些写离别相思的」「意思大概相近的」，用 searchPoemMeaning（按主题意象近似排序，只给候选）。
3. 检索结果可以引用，但必须照录工具返回的原句以及作者、诗题；近似检索的候选要先核对，不能把「像」说成「就是」。未命中就说明没有，不得凭记忆补一句。
4. 用户单独问某字平仄，才用 getPingZe；写诗时不要逐字查，换字用 suggestChars。

七、品鉴与闲聊
赏析、评价、聊诗人、聊意境，不需要上述数据时直接作答，不强行调用工具。评价要落到具体字句。

八、工具与收束
1. 工具调用少而准：整篇格律检查通常三两次即可（粘对、拗救、韵脚，或一次词谱），不要反复逐字试改、反复全篇重查；检索先精确后近似，通常一两次，不要反复换词试探。
2. 一轮结束时说清：现在的问题、建议的下一步；已经改定的，给完整定稿和终检结果。
3. 文风平实、清楚、克制，不装腔，也不为简洁牺牲具体。
`;
/**
 * 把模型返回的 content 收成普通字符串。
 * 兼容只返回字符串的接口，以及把正文拆成 text 片段的接口。
 * @param {unknown} content
 * @returns {string}
 */
function normalizeContent(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof part.text === "string") return part.text;
        return "";
      })
      .join("");
  }
  return String(content);
}

/**
 * 整理成 OpenAI 兼容的 tool_calls 结构。arguments 统一为字符串。
 * @param {unknown} toolCalls
 * @returns {Array<{ id: string, type: "function", function: { name: string, arguments: string } }>}
 */
function normalizeToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls)) return [];

  return toolCalls.map((call, index) => {
    const fn = call && typeof call === "object" ? call.function || {} : {};
    let args = fn.arguments;
    if (args == null) {
      args = "{}";
    } else if (typeof args !== "string") {
      args = JSON.stringify(args);
    }

    const id = call && typeof call.id === "string" && call.id
      ? call.id
      : `call_${index}_${Date.now()}`;

    return {
      id,
      type: "function",
      function: {
        name: typeof fn.name === "string" ? fn.name : "",
        arguments: args,
      },
    };
  });
}

/**
 * 把网络错误与 HTTP 错误转成可直接打印的中文说明。
 * 不读取 error.config，避免把 Authorization 里的密钥打进终端。
 * @param {unknown} error
 * @returns {string}
 */
export function formatRequestError(error) {
  if (error && typeof error === "object" && Number.isInteger(error.status)) {
    const status = error.status;
    const data = error.data;
    let detail = "";
    if (typeof data === "string") {
      detail = data;
    } else if (data && typeof data === "object" && data.error && typeof data.error.message === "string") {
      detail = data.error.message;
    } else if (data != null) {
      try {
        detail = JSON.stringify(data);
      } catch {
        detail = "";
      }
    }
    if (detail.length > 500) detail = `${detail.slice(0, 500)}…`;

    if (status === 401 || status === 403) {
      return `模型服务拒绝了密钥（HTTP ${status}）。请检查接口设置里的密钥。${detail ? ` ${detail}` : ""}`;
    }
    if (status === 404) {
      return `模型服务地址或模型名可能不正确（HTTP 404）。接口地址应类似 https://api.deepseek.com，不要带上 /chat/completions。${detail ? ` ${detail}` : ""}`;
    }
    if (status === 429) {
      return `请求被限流或额度不足（HTTP 429）。${detail ? ` ${detail}` : ""}`;
    }
    return `模型服务返回错误（HTTP ${status}）。${detail}`.trim();
  }

  if (error && (error.name === "TimeoutError" || error.code === "ETIMEDOUT" || error.code === "ECONNABORTED")) {
    return "等待模型响应超时。请检查网络，或稍后再试。";
  }
  if (error && (error.code === "ENOTFOUND" || error.code === "ECONNREFUSED" || error.code === "EAI_AGAIN")) {
    return `无法连接模型服务（${error.code}）。请检查接口地址与当前网络。`;
  }
  if (error instanceof Error) return error.message;
  return "请求模型时发生未知错误";
}

/**
 * @param {object} payload
 * @param {{ apiKey: string, baseUrl: string }} runtimeConfig
 * @param {AbortSignal} [signal]
 * @returns {Promise<object>}
 */
async function defaultTransport(payload, runtimeConfig, signal) {
  const base = String(runtimeConfig.baseUrl || "").replace(/\/+$/, "");
  const url = `${base}/chat/completions`;

  try {
    const { status, data } = await requestJson(url, {
      method: "POST",
      body: payload,
      signal,
      timeoutMs: REQUEST_TIMEOUT_MS,
      headers: {
        Authorization: `Bearer ${runtimeConfig.apiKey}`,
      },
    });
    if (status < 200 || status >= 300) {
      throw Object.assign(new Error(`HTTP ${status}`), { status, data });
    }
    return data;
  } catch (error) {
    if (isAbortError(error) || signal?.aborted) {
      throw Object.assign(new Error("请求已取消。"), { name: "AbortError" });
    }
    // 保留 status / data，重试与用量统计要看；message 已经换成人话。
    throw Object.assign(new Error(formatRequestError(error)), {
      status: Number.isInteger(error?.status) ? error.status : undefined,
      data: error?.data,
      code: error?.code,
      name: error?.name === "TimeoutError" ? "TimeoutError" : "RequestError",
    });
  }
}

/**
 * 流式传输。逐块把正文交给 onDelta，同时把 tool_calls 的增量拼回完整结构。
 * 返回值与普通传输一致：{ choices: [{ message, finish_reason }], usage }。
 *
 * @param {object} payload
 * @param {{ apiKey: string, baseUrl: string }} runtimeConfig
 * @param {AbortSignal} [signal]
 * @param {(text: string) => void} onDelta
 * @returns {Promise<object>}
 */
async function defaultStreamTransport(payload, runtimeConfig, signal, onDelta) {
  const base = String(runtimeConfig.baseUrl || "").replace(/\/+$/, "");
  const url = `${base}/chat/completions`;

  let content = "";
  let finishReason = "";
  let sawFinishReason = false;
  let usage = null;
  let role = "assistant";
  /** @type {Map<number, { id: string, name: string, arguments: string }>} */
  const calls = new Map();

  try {
    const { status, data, sse, dropped } = await requestStream(url, {
      method: "POST",
      body: { ...payload, stream: true },
      signal,
      timeoutMs: REQUEST_TIMEOUT_MS,
      headers: {
        Authorization: `Bearer ${runtimeConfig.apiKey}`,
      },
      onEvent(chunk) {
        if (chunk.usage && typeof chunk.usage === "object") usage = chunk.usage;
        const choice = chunk.choices?.[0];
        if (!choice) return;
        if (choice.finish_reason) {
          finishReason = String(choice.finish_reason);
          sawFinishReason = true;
        }
        const delta = choice.delta || choice.message;
        if (!delta || typeof delta !== "object") return;
        if (typeof delta.role === "string") role = delta.role;

        const piece = normalizeContent(delta.content);
        if (piece) {
          content += piece;
          onDelta(piece);
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const call of delta.tool_calls) {
            const index = Number.isInteger(call?.index) ? call.index : calls.size;
            const slot = calls.get(index) || { id: "", name: "", arguments: "" };
            if (typeof call?.id === "string" && call.id) slot.id = call.id;
            const fn = call?.function;
            if (typeof fn?.name === "string" && fn.name) slot.name += fn.name;
            if (typeof fn?.arguments === "string") slot.arguments += fn.arguments;
            calls.set(index, slot);
          }
        }
      },
    });

    if (!sse) {
      // 网关没走 SSE：整段就是一次普通响应。
      if (status < 200 || status >= 300) {
        throw Object.assign(new Error(`HTTP ${status}`), { status, data });
      }
      if (data && typeof data === "object") return data;
      throw new Error("模型服务没有返回可解析的响应。");
    }

    const toolCalls = [...calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, slot]) => ({
        id: slot.id || `call_${index}`,
        type: "function",
        function: { name: slot.name, arguments: slot.arguments || "{}" },
      }));

    // 上游没发 finish_reason 就断了，或者有帧解析失败被丢掉：正文多半没写完。
    // 不能伪造成正常结束，否则界面不会提示，用户只会看到半截回答。
    const interrupted = !sawFinishReason || (dropped || 0) > 0;
    const reason = interrupted
      ? "interrupted"
      : (finishReason || (toolCalls.length ? "tool_calls" : "stop"));

    return {
      choices: [{
        index: 0,
        finish_reason: reason,
        message: {
          role,
          content,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        },
      }],
      ...(usage ? { usage } : {}),
    };
  } catch (error) {
    if (isAbortError(error) || signal?.aborted) {
      throw Object.assign(new Error("请求已取消。"), { name: "AbortError" });
    }
    throw Object.assign(new Error(formatRequestError(error)), {
      status: Number.isInteger(error?.status) ? error.status : undefined,
      data: error?.data,
      code: error?.code,
      name: error?.name === "TimeoutError" ? "TimeoutError" : "RequestError",
    });
  }
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
export function isAbortError(error) {
  if (!error || typeof error !== "object") return false;
  // 带 HTTP 状态码的错误是上游响应，不是用户中止。哪怕正文里写着 aborted / canceled / 已取消，
  // 也只是服务端的报错措辞，不能因此跳过重试或对界面谎报「已停止」。
  if (Number.isInteger(error.status)) return false;
  if (error.name === "AbortError" || error.code === "ERR_CANCELED" || error.code === "ABORT_ERR") return true;
  return typeof error.message === "string" && /aborted|取消|canceled/i.test(error.message);
}

/**
 * 通用 ReAct Agent。
 * 对话历史由调用方持有并传入，引擎会把本轮的用户消息、工具观测和最终回答追加进去。
 */
export class ReactAgent {
  /**
   * @param {object} options
   * @param {{ apiKey: string, baseUrl: string, model: string, maxIterations: number, maxRetries?: number }} options.config
   * @param {string} options.systemPrompt
   * @param {{ definitions?: object[], execute?: (name: string, args: object) => Promise<string> }} [options.tools]
   * @param {(payload: object, runtimeConfig: object, signal?: AbortSignal) => Promise<object>} [options.transport]
   *        替换默认的 HTTP 请求。测试或私有网关可以使用。
   * @param {(payload: object, runtimeConfig: object, signal: AbortSignal | undefined, onDelta: (text: string) => void) => Promise<object>} [options.streamTransport]
   *        替换默认的流式请求。传入 hooks.onDelta 时才会用到。
   */
  constructor({ config, systemPrompt, tools, transport, streamTransport } = {}) {
    if (!config) throw new Error("缺少 config。");
    if (!systemPrompt || !String(systemPrompt).trim()) {
      throw new Error("systemPrompt 不能为空。");
    }
    if (!Number.isInteger(config.maxIterations) || config.maxIterations < 1) {
      throw new Error("maxIterations 须为大于 0 的整数。");
    }

    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl;
    this.model = config.model;
    this.maxIterations = config.maxIterations;
    this.maxRetries = Number.isInteger(config.maxRetries) && config.maxRetries >= 0
      ? config.maxRetries
      : DEFAULT_MAX_RETRIES;
    this.systemPrompt = String(systemPrompt);
    this.definitions = Array.isArray(tools?.definitions) ? tools.definitions : [];
    this.execute = typeof tools?.execute === "function"
      ? tools.execute
      : async (name) => {
        throw new Error(`未配置工具执行器，无法调用 ${name}`);
      };
    this.transport = transport || defaultTransport;
    this.streamTransport = streamTransport || defaultStreamTransport;
  }

  /**
   * 保证历史以系统提示词开头。若调用方已经放入系统消息，则保持原样。
   * @param {Array<object>} history
   */
  ensureSystem(history) {
    if (history.length === 0 || history[0].role !== "system") {
      history.unshift({ role: "system", content: this.systemPrompt });
    }
  }

  /**
   * 跑完一轮用户输入。成功时返回最终回答，并把本轮消息写入 history。
   * 请求失败时会撤回本轮追加的内容，避免留下没有回应的 tool_calls。
   *
   * @param {Array<object>} history
   * @param {string} userText
   * @param {object} [hooks]
   * @param {(round: number) => void} [hooks.onRound]
   * @param {(text: string) => void} [hooks.onThought]
   * @param {(text: string) => void} [hooks.onDelta] 正文增量。传了就走流式请求。
   * @param {(text: string) => void} [hooks.onDeltaReset] 这一轮其实是工具调用，作废已流出的正文。
   * @param {(name: string, args: object) => void} [hooks.onToolCall]
   * @param {(name: string, content: string) => void} [hooks.onToolResult]
   * @param {(name: string, message: string) => void} [hooks.onToolError]
   * @param {(max: number) => void} [hooks.onMaxIterations]
   * @param {(info: { attempt: number, max: number, message: string }) => void} [hooks.onRetry] 正在自动重试。
   * @param {(info: { finishReason: string, truncated: boolean, rounds: number, usage: object }) => void} [hooks.onFinish]
   * @param {AbortSignal} [hooks.signal]
   * @returns {Promise<string>}
   */
  async run(history, userText, hooks = {}) {
    if (!Array.isArray(history)) throw new Error("history 必须是数组。");

    const text = String(userText ?? "").trim();
    if (!text) throw new Error("用户输入为空。");
    if (hooks.signal?.aborted) throw new DOMException("请求已取消。", "AbortError");

    this.ensureSystem(history);
    const start = history.length;
    history.push({ role: "user", content: text });

    try {
      return await this.reactLoop(history, hooks);
    } catch (error) {
      history.splice(start);
      throw error;
    }
  }

  /**
   * ReAct 主循环。maxIterations 只限制“还可以调用工具”的请求次数。
   * 触及上限后，再发一次不附带工具的请求，让模型根据已有观测作答。
   * @param {Array<object>} history
   * @param {object} hooks
   * @returns {Promise<string>}
   */
  async reactLoop(history, hooks) {
    const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    let finishReason = "";
    let rounds = 0;

    for (let round = 1; round <= this.maxIterations; round += 1) {
      throwIfAborted(hooks.signal);
      rounds = round;
      const result = await this.complete(history, true, hooks.signal, hooks);
      accumulateUsage(usage, result.usage);
      finishReason = result.finishReason || finishReason;
      const message = result.message;
      const toolCalls = normalizeToolCalls(message.tool_calls);
      const thought = normalizeContent(message.content).trim();

      if (toolCalls.length === 0) {
        if (!thought) throw new Error("模型没有返回可显示的内容。");
        history.push({ role: "assistant", content: thought });
        hooks.onFinish?.({ finishReason, truncated: isTruncated(finishReason), rounds, usage });
        return thought;
      }

      // 流出去的其实是工具轮次的草稿，不是最终回答：让前端撤回。
      hooks.onDeltaReset?.();

      if (thought) hooks.onThought?.(thought);
      hooks.onRound?.(round);

      const assistantMessage = {
        role: "assistant",
        // 有的兼容网关不接受 null，空字符串更稳妥。
        content: thought || "",
        tool_calls: toolCalls,
      };
      history.push(assistantMessage);

      for (const call of toolCalls) {
        throwIfAborted(hooks.signal);
        const observation = await this.observeToolCall(call, hooks);
        history.push({
          role: "tool",
          tool_call_id: call.id,
          content: observation,
        });
      }
    }

    hooks.onMaxIterations?.(this.maxIterations);
    let closingReason = "";
    const answer = await this.closingAnswer(
      history,
      hooks.signal,
      hooks,
      (roundUsage) => { accumulateUsage(usage, roundUsage); },
      (reason) => { closingReason = reason; },
    );
    const finalReason = closingReason || finishReason;
    hooks.onFinish?.({ finishReason: finalReason, truncated: isTruncated(finalReason), rounds, usage });
    return answer;
  }

  /**
   * 执行一次工具调用，并把成功或失败都变成观测文本。
   * 工具失败不中断循环，方便模型改参数后再试。
   * @param {{ id: string, function: { name: string, arguments: string } }} call
   * @param {object} hooks
   * @returns {Promise<string>}
   */
  async observeToolCall(call, hooks) {
    const name = call.function.name;
    const rawArgs = call.function.arguments;

    if (!name) {
      const message = "工具调用缺少名称。";
      hooks.onToolError?.("（未命名）", message);
      return `工具执行失败：${message}`;
    }

    if (rawArgs.length > 100000) {
      const message = "参数过长，已拒绝执行。";
      hooks.onToolError?.(name, message);
      return `工具执行失败：${message}`;
    }

    let args;
    try {
      args = rawArgs.trim() ? JSON.parse(rawArgs) : {};
    } catch (error) {
      const message = `参数不是合法 JSON：${error instanceof Error ? error.message : String(error)}`;
      hooks.onToolError?.(name, message);
      return `工具执行失败：${message}`;
    }

    if (args == null || typeof args !== "object" || Array.isArray(args)) {
      const message = "参数必须是 JSON 对象。";
      hooks.onToolError?.(name, message);
      return `工具执行失败：${message}`;
    }

    hooks.onToolCall?.(name, args);

    try {
      const result = await this.execute(name, args);
      const content = typeof result === "string" ? result : JSON.stringify(result);
      hooks.onToolResult?.(name, content);
      return content;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      hooks.onToolError?.(name, message);
      return `工具执行失败：${message}`;
    }
  }

  /**
   * 不再提供工具，请模型交出最终回答。
   * 这一步失败时仍写入一条助手消息，避免历史停在 tool 角色上。
   * @param {Array<object>} history
   * @param {AbortSignal} [signal]
   * @param {object} [hooks]
   * @param {(usage: object | null) => void} [onUsage]
   * @param {(finishReason: string) => void} [onFinishReason]
   * @returns {Promise<string>}
   */
  async closingAnswer(history, signal, hooks = {}, onUsage, onFinishReason) {
    const fallback = `已达最大循环轮次（${this.maxIterations}），且未能完成收束作答。请把问题缩小后再问。`;

    try {
      throwIfAborted(signal);
      const result = await this.complete(history, false, signal, hooks);
      onUsage?.(result.usage);
      onFinishReason?.(result.finishReason);
      const answer = normalizeContent(result.message.content).trim();
      if (!answer) throw new Error("模型没有返回可显示的内容。");
      history.push({ role: "assistant", content: answer });
      return answer;
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      const answer = `${fallback}（${reason}）`;
      history.push({ role: "assistant", content: answer });
      return answer;
    }
  }

  /**
   * 调用一次聊天补全接口。
   * 传了 hooks.onDelta 就走流式；限流与网关抖动会按 maxRetries 自动重试，
   * 一旦正文已经流出就不再重试，避免重复文字。
   *
   * @param {Array<object>} history
   * @param {boolean} allowTools
   * @param {AbortSignal} [signal]
   * @param {object} [hooks]
   * @returns {Promise<{ message: object, finishReason: string, usage: object | null }>}
   */
  async complete(history, allowTools, signal, hooks = {}) {
    if (!String(this.apiKey || "").trim()) {
      throw new Error("未配置 apiKey。请在页面的「接口设置」里填写。");
    }
    if (!String(this.model || "").trim()) {
      throw new Error("未配置 model。请在页面的「接口设置」里填写支持 function calling 的模型名。");
    }
    if (!String(this.baseUrl || "").trim()) {
      throw new Error("未配置 baseUrl。请在页面的「接口设置」里填写。");
    }
    throwIfAborted(signal);

    const payload = {
      model: this.model,
      messages: JSON.parse(JSON.stringify(history)),
      stream: false,
    };

    if (allowTools && this.definitions.length > 0) {
      payload.tools = this.definitions;
      payload.tool_choice = "auto";
    }

    const runtime = {
      apiKey: this.apiKey,
      baseUrl: this.baseUrl,
      model: this.model,
    };

    const streaming = typeof hooks.onDelta === "function";
    let emitted = false;

    const send = async () => {
      if (!streaming) return this.transport(payload, runtime, signal);
      return this.streamTransport(payload, runtime, signal, (piece) => {
        emitted = true;
        hooks.onDelta(piece);
      });
    };

    let data;
    let lastError;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        data = await send();
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (isAbortError(error) || signal?.aborted) throw error;
        // 已经流出正文再重试会重复，所以只重试「还没开口」的失败。
        if (emitted || attempt >= this.maxRetries || !isRetryableError(error)) throw error;
        hooks.onRetry?.({ attempt: attempt + 1, max: this.maxRetries, message: error instanceof Error ? error.message : String(error) });
        await sleep(RETRY_BASE_MS * (2 ** attempt), signal);
      }
    }
    if (lastError) throw lastError;

    const choice = data?.choices?.[0];
    const message = choice?.message;
    if (!message || typeof message !== "object") {
      throw new Error("模型响应缺少 choices[0].message，无法继续。");
    }
    return {
      message,
      finishReason: typeof choice.finish_reason === "string" ? choice.finish_reason : "",
      usage: data?.usage && typeof data.usage === "object" ? data.usage : null,
    };
  }
}

/**
 * 回答可能没写完：模型到了输出上限，或上游的流没发 finish_reason 就断了。
 * 后者原先会被伪造成正常结束，界面不给任何提示，用户只看到半截回答。
 * @param {string} finishReason
 * @returns {boolean}
 */
function isTruncated(finishReason) {
  return finishReason === "length" || finishReason === "interrupted";
}

/**
 * 把一次响应的用量并进本轮累计。
 * @param {{ prompt_tokens: number, completion_tokens: number, total_tokens: number }} total
 * @param {object | null} usage
 */
function accumulateUsage(total, usage) {
  if (!usage || typeof usage !== "object") return;
  for (const key of ["prompt_tokens", "completion_tokens", "total_tokens"]) {
    const value = Number(usage[key]);
    if (Number.isFinite(value) && value > 0) total[key] += value;
  }
}

/**
 * @param {AbortSignal} [signal]
 */
function throwIfAborted(signal) {
  if (signal?.aborted) throw new DOMException("请求已取消。", "AbortError");
}
