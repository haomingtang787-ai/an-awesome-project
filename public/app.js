import {
  DELETE_CONFIRM_MS,
  MAX_CONVERSATIONS,
  armDelete,
  buildCipuPrompt,
  buildPolishPrompt,
  canCreateConversation,
  canRemoveConversation,
  chooseNotebookVerse,
  cipuFormViews,
  copyTextForMessage,
  conversationMatchesFilter,
  createSseDecoder,
  editNotebookDraft,
  emptyNotebookEditor,
  liveTextFor,
  newNotebookDraft,
  nextFocusIndex,
  notebookExportFilename,
  notebookExportText,
  readyBannerText,
  resolveStreamFailure,
  saveNotebookEntry,
  shouldBackfillDraft,
  trimForEdit,
  trimForRegenerate,
  usageForActive,
} from "./ui-logic.js";

const STORAGE_KEY = "shici-window-v1";
/** 用户点过「稍后」的版本号；同一版本不再自动弹出。 */
const UPDATE_DISMISS_KEY = "shici-update-dismissed";
/** 界面偏好：夜读、字号。 */
const PREFS_KEY = "shici-prefs-v1";
/** 诗笺：定稿的诗。 */
const NOTEBOOK_KEY = "shici-notebook-v1";

/**
 * 本地服务的访问令牌。
 * 桌面端把令牌拼在启动 URL 里（?t=...），页面从这里取出，之后每个 /api 请求都带上。
 * 本机其它程序没有令牌，读不到配置，也发不了对话请求。
 */
const accessToken = new URLSearchParams(location.search).get("t") || "";

(() => {
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    if (!accessToken || !url.startsWith("/api/")) return nativeFetch(input, init);
    const headers = new Headers((init && init.headers) || undefined);
    headers.set("X-ShiChuang-Token", accessToken);
    return nativeFetch(input, { ...(init || {}), headers });
  };
})();

const EXAMPLES = [
  {
    label: "查律陪改",
    text: "先帮我查这首诗的平仄、粘对、拗救和韵脚，再陪我逐处改到合律，尽量保留原意。\n夜雨打窗急，孤灯照客愁。\n家书久未至，梦里到江楼。",
  },
  {
    label: "拟作七绝",
    text: "以「秋夜听雨」为题，作一首七言绝句。先立意谋篇，定稿前再用格律工具终检。",
  },
  {
    label: "品评一句",
    text: "品评「孤舟蓑笠翁，独钓寒江雪」，从意境和炼字说。",
  },
  {
    label: "核对词律",
    text: "请按钦定词谱核对这首忆秦娥：箫声咽，秦娥梦断秦楼月。秦楼月，年年柳色，霸陵伤别。乐游原上清秋节，咸阳古道音尘绝。音尘绝，西风残照，汉家陵阙。",
  },
  {
    label: "看词谱",
    text: "我想填一首「水调歌头」，先把谱给我看看：几句、每句几字、韵脚落在哪里。",
  },
];

const sidebar = document.querySelector("#sidebar");
const historyEl = document.querySelector("#history");
const threadEl = document.querySelector("#thread");
const transcriptEl = document.querySelector("#transcript");
const titleEl = document.querySelector("#current-title");
const bannerEl = document.querySelector("#banner");
const updateBannerEl = document.querySelector("#update-banner");
const updateOpenEl = document.querySelector("#update-open");
const updateDismissEl = document.querySelector("#update-dismiss");
const checkUpdateEl = document.querySelector("#check-update");
const appVersionEl = document.querySelector("#app-version");
const versionUpdateEl = document.querySelector("#version-update");
const sideNoteEl = document.querySelector(".side-note");
const draftEl = document.querySelector("#draft");
const formEl = document.querySelector("#composer");
const sendEl = document.querySelector("#send");
const stopEl = document.querySelector("#stop");
const stopDockEl = document.querySelector("#stop-dock");
const modalEl = document.querySelector("#modal");
const searchChatsEl = document.querySelector("#search-chats");
const usageNoteEl = document.querySelector("#usage-note");
const toastEl = document.querySelector("#toast");

const meterFormEl = document.querySelector("#meter-form");
const meterTextEl = document.querySelector("#meter-text");
const meterTextLabelEl = document.querySelector("#meter-text-label");
const meterCipaiEl = document.querySelector("#meter-cipai");
const meterBookEl = document.querySelector("#meter-book");
const meterVariantEl = document.querySelector("#meter-variant");
const meterCipuFieldsEl = document.querySelector("#meter-cipu-fields");
const meterModePoemEl = document.querySelector("#meter-mode-poem");
const meterModeCipuEl = document.querySelector("#meter-mode-cipu");
const meterStatusEl = document.querySelector("#meter-status");
const meterRunEl = document.querySelector("#meter-run");
const toggleMeterEl = document.querySelector("#toggle-meter");
const toggleNightEl = document.querySelector("#toggle-night");
const cycleFontEl = document.querySelector("#cycle-font");

const notebookEl = document.querySelector("#notebook");
const notebookListEl = document.querySelector("#notebook-list");
const notebookCountEl = document.querySelector("#notebook-count");
const notebookEditorEl = document.querySelector("#notebook-editor");
const notebookTextEl = document.querySelector("#notebook-text");
const notebookTitleEl = document.querySelector("#notebook-title-input");
const notebookNewEl = document.querySelector("#notebook-new");

/** @type {{ current: string, latest: string, url: string, downloadUrl?: string, name?: string } | null} */
let pendingUpdate = null;
/** @type {ReturnType<typeof setTimeout> | null} */
let statusTimer = null;
/** @type {ReturnType<typeof setTimeout> | null} */
let toastTimer = null;

const TOOL_LABELS = {
  getPingZe: "查平仄",
  checkNianDui: "查粘对",
  findAoJiu: "查拗救",
  checkYun: "查诗韵",
  checkCiYun: "查词韵",
  getRhythmBook: "查韵部",
  getPoemOriginal: "查原诗",
  getAllusion: "查典故",
  searchPoemLines: "检索诗句",
  searchPoemMeaning: "近似检索",
  checkCiPu: "查词谱",
  getCiPu: "看词谱",
  suggestChars: "取换字候选",
  checkChongzi: "查重字",
};
const settingsEl = document.querySelector("#settings");
const settingsForm = document.querySelector("#settings-form");
const cfgKey = document.querySelector("#cfg-key");
const cfgBase = document.querySelector("#cfg-base");
const cfgModel = document.querySelector("#cfg-model");
const cfgModelHint = document.querySelector("#cfg-model-hint");
const cfgRounds = document.querySelector("#cfg-rounds");
const cfgHint = document.querySelector("#cfg-key-hint");
const cfgModelListEl = document.querySelector("#cfg-model-list");
const cfgError = document.querySelector("#cfg-error");
const fetchModelsEl = document.querySelector("#fetch-models");
const scrimEl = document.querySelector("#scrim");

const DEEPSEEK = {
  baseUrl: "https://api.deepseek.com",
};

/** @type {{ id: string, name: string }[]} */
let modelOptions = [];
/** 打开设置时是否已有保存的密钥。表单里密钥留空时仍可用来拉取模型。 */
let settingsHasKey = false;

/** @type {{ conversations: object[], activeId: string }} */
let state = loadState();
let notebook = loadNotebook();
let prefs = loadPrefs();
let inFlight = false;
/** @type {AbortController | null} */
let activeAbort = null;
/** 正在流出的正文。放在模块级，不进存储。 */
let liveText = "";
let liveConvId = "";
/** @type {HTMLElement | null} */
let streamNode = null;
/** 侧栏搜索词。 */
let chatFilter = "";
/** 诗笺编辑器的显式状态：点「改」才带 editingId，取消/关闭/保存后清空。 */
let notebookEditorState = emptyNotebookEditor();
/** 待二次确认的删除：{ key, at }。 */
let pendingDelete = null;
/** @type {ReturnType<typeof setTimeout> | null} */
let pendingDeleteTimer = null;
/** 打开弹窗前焦点所在，关闭时还回去。 */
let modalReturnFocus = null;
/** 本地查律面板当前模式：poem 查诗 / cipu 查词谱。 */
let meterMode = "poem";

document.querySelector("#new-chat").addEventListener("click", newConversation);
document.querySelector("#clear-chat").addEventListener("click", askClear);
document.querySelector("#modal-cancel").addEventListener("click", closeModal);
document.querySelector("#modal-confirm").addEventListener("click", confirmClear);
document.querySelector("#open-sidebar").addEventListener("click", () => setSidebar(true));
document.querySelector("#open-settings").addEventListener("click", () => openSettings());
document.querySelector("#settings-cancel").addEventListener("click", closeSettings);
document.querySelector("#use-deepseek").addEventListener("click", () => {
  fillDeepSeek();
  fetchModels();
});
fetchModelsEl.addEventListener("click", () => fetchModels());
cfgKey.addEventListener("change", () => {
  if (cfgKey.value.trim()) fetchModels();
});
bannerEl.addEventListener("click", () => openSettings());
checkUpdateEl.addEventListener("click", () => {
  setSidebar(false);
  checkUpdate({ quiet: false });
});
updateOpenEl.addEventListener("click", openUpdatePage);
updateDismissEl.addEventListener("click", dismissUpdateBanner);
versionUpdateEl.addEventListener("click", openUpdatePage);
settingsEl.addEventListener("click", (event) => {
  if (event.target === settingsEl) closeSettings();
});
settingsForm.addEventListener("submit", (event) => {
  event.preventDefault();
  saveSettings();
});
scrimEl.addEventListener("click", () => setSidebar(false));

formEl.addEventListener("submit", (event) => {
  event.preventDefault();
  sendDraft();
});

meterFormEl.addEventListener("submit", (event) => {
  event.preventDefault();
  runLocalMeter();
});
document.querySelector("#meter-close").addEventListener("click", () => toggleMeter(false));
toggleMeterEl.addEventListener("click", () => toggleMeter(meterFormEl.hidden));
toggleNightEl.addEventListener("click", toggleNight);
cycleFontEl.addEventListener("click", cycleFont);

document.querySelector("#open-notebook").addEventListener("click", () => openNotebook());
document.querySelector("#notebook-close").addEventListener("click", closeNotebook);
document.querySelector("#notebook-new").addEventListener("click", startNewNotebookDraft);
document.querySelector("#notebook-export").addEventListener("click", exportNotebook);
document.querySelector("#notebook-cancel").addEventListener("click", () => {
  notebookEditorState = emptyNotebookEditor();
  syncNotebookEditor();
  notebookNewEl.focus();
});
document.querySelector("#notebook-save").addEventListener("click", saveNotebookDraft);
notebookEl.addEventListener("click", (event) => {
  if (event.target === notebookEl) closeNotebook();
});
meterModePoemEl.addEventListener("click", () => setMeterMode("poem"));
meterModeCipuEl.addEventListener("click", () => setMeterMode("cipu"));

searchChatsEl.addEventListener("input", () => {
  chatFilter = searchChatsEl.value.trim();
  renderHistory();
});

stopEl.addEventListener("click", () => {
  if (activeAbort) activeAbort.abort();
});

draftEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    formEl.requestSubmit();
  }
});

meterTextEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
    event.preventDefault();
    meterFormEl.requestSubmit();
  }
});

draftEl.addEventListener("input", fitDraft);
meterTextEl.addEventListener("input", () => fitTextarea(meterTextEl, 220));

document.addEventListener("keydown", (event) => {
  if (event.key === "Tab") {
    trapModalFocus(event);
    return;
  }
  if (event.key !== "Escape") return;
  if (!settingsEl.hidden) {
    closeSettings();
    return;
  }
  if (!notebookEl.hidden) {
    closeNotebook();
    return;
  }
  if (!modalEl.hidden) {
    closeModal();
    return;
  }
  setSidebar(false);
});

boot();

function boot() {
  applyPrefs();
  renderNotebookCount();
  render();
  fitDraft();
  loadReady().then(() => checkUpdate({ quiet: true }));
}

/* ───────── 偏好：夜读与字号 ───────── */

function loadPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) || "");
    if (saved && typeof saved === "object") {
      return { theme: saved.theme === "night" ? "night" : "day", font: ["normal", "large", "xlarge"].includes(saved.font) ? saved.font : "normal" };
    }
  } catch {
    /* 用默认值。 */
  }
  return { theme: "day", font: "normal" };
}

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* 存不下也不影响使用。 */
  }
}

function applyPrefs() {
  document.documentElement.dataset.theme = prefs.theme;
  document.documentElement.dataset.font = prefs.font;
  toggleNightEl.setAttribute("aria-pressed", String(prefs.theme === "night"));
  toggleNightEl.textContent = prefs.theme === "night" ? "日间" : "夜读";
  cycleFontEl.textContent = { normal: "字号", large: "字号＋", xlarge: "字号＋＋" }[prefs.font];
}

function toggleNight() {
  prefs.theme = prefs.theme === "night" ? "day" : "night";
  savePrefs();
  applyPrefs();
}

function cycleFont() {
  const order = ["normal", "large", "xlarge"];
  prefs.font = order[(order.indexOf(prefs.font) + 1) % order.length];
  savePrefs();
  applyPrefs();
}

/* ───────── 提示条 ───────── */

/**
 * @param {string} text
 */
function toast(text) {
  if (!toastEl) return;
  toastEl.textContent = text;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
    toastTimer = null;
  }, 2200);
}

async function loadReady() {
  try {
    const response = await fetch("/api/settings");
    const data = await response.json().catch(() => ({}));
    if (appVersionEl) {
      appVersionEl.textContent = data.version ? `v${data.version}` : "v—";
      appVersionEl.title = data.version ? `当前版本 ${data.version}` : "当前版本未知";
    }
    const text = readyBannerText({ ok: response.ok, status: response.status, data });
    bannerEl.hidden = !text;
    bannerEl.textContent = text;
    return response.ok ? data : null;
  } catch {
    bannerEl.hidden = false;
    bannerEl.textContent = "页面还没连上本地服务。";
    return null;
  }
}

/**
 * 向 GitHub Releases 查询是否有比当前 package.json 更新的版本。
 * @param {{ quiet?: boolean }} [options]
 */
async function checkUpdate(options = {}) {
  const quiet = Boolean(options.quiet);
  checkUpdateEl.disabled = true;
  if (!quiet) setUpdateStatus("正在查询 GitHub…");
  try {
    const response = await fetch("/api/update");
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (!quiet) setUpdateStatus(data.error || "查询更新失败。");
      return;
    }
    pendingUpdate = {
      current: String(data.current || ""),
      latest: String(data.latest || ""),
      url: String(data.url || ""),
      downloadUrl: String(data.downloadUrl || data.url || ""),
      name: String(data.name || ""),
    };
    if (data.hasUpdate && pendingUpdate.latest) {
      showUpdateBadge(pendingUpdate);
      showUpdateBanner(pendingUpdate, { force: !quiet });
      if (!quiet) setUpdateStatus(`发现新版本 ${pendingUpdate.latest}`);
    } else {
      hideUpdateBadge();
      hideUpdateBanner();
      if (!quiet) setUpdateStatus(`已是最新版 ${pendingUpdate.current || ""}`.trim());
    }
  } catch {
    if (!quiet) setUpdateStatus("无法连接更新服务，请检查网络。");
  } finally {
    checkUpdateEl.disabled = false;
  }
}

/**
 * @param {{ current: string, latest: string, url: string, name?: string }} info
 * @param {{ force?: boolean }} [options]
 */
function showUpdateBanner(info, options = {}) {
  const dismissed = localStorage.getItem(UPDATE_DISMISS_KEY) || "";
  if (!options.force && dismissed === info.latest) {
    hideUpdateBanner();
    return;
  }
  pendingUpdate = info;
  updateOpenEl.textContent = `有新版本 ${info.latest}（当前 ${info.current}）。点此打开 GitHub 下载页`;
  updateBannerEl.hidden = false;
}

function hideUpdateBanner() {
  updateBannerEl.hidden = true;
}

/**
 * 左下角的常驻更新徽标。即使点了顶部提醒的「稍后」，这里仍保留入口。
 * @param {{ current: string, latest: string }} info
 */
function showUpdateBadge(info) {
  if (!versionUpdateEl) return;
  versionUpdateEl.hidden = false;
  versionUpdateEl.textContent = `可更新 v${info.latest}`;
  versionUpdateEl.title = `当前 v${info.current}，点击打开下载页`;
}

function hideUpdateBadge() {
  if (!versionUpdateEl) return;
  versionUpdateEl.hidden = true;
  versionUpdateEl.textContent = "";
  versionUpdateEl.removeAttribute("title");
}

function dismissUpdateBanner() {
  if (pendingUpdate?.latest) {
    localStorage.setItem(UPDATE_DISMISS_KEY, pendingUpdate.latest);
  }
  hideUpdateBanner();
  setUpdateStatus("已忽略此版本提醒");
}

function openUpdatePage() {
  // 优先打开 Release 页，方便看说明；直链 exe 作为后备。
  const target = pendingUpdate?.url || pendingUpdate?.downloadUrl;
  if (!target) return;
  window.open(target, "_blank", "noopener,noreferrer");
}

/**
 * @param {string} text
 */
function setUpdateStatus(text) {
  if (!sideNoteEl) return;
  if (statusTimer) clearTimeout(statusTimer);
  const original = sideNoteEl.dataset.original || sideNoteEl.textContent || "";
  if (!sideNoteEl.dataset.original) sideNoteEl.dataset.original = original;
  sideNoteEl.textContent = text;
  sideNoteEl.classList.add("update-status");
  statusTimer = setTimeout(() => {
    sideNoteEl.textContent = sideNoteEl.dataset.original || original;
    sideNoteEl.classList.remove("update-status");
    statusTimer = null;
  }, 4200);
}

/* ───────── 接口设置 ───────── */

async function openSettings() {
  rememberModalFocus();
  setSidebar(false);
  cfgError.hidden = true;
  cfgError.textContent = "";
  settingsEl.hidden = false;
  cfgKey.focus();
  const data = await loadReady();
  if (settingsEl.hidden) return;
  if (data) fillSettings(data);
  cfgKey.focus();
  if (settingsHasKey || cfgKey.value.trim()) {
    await fetchModels({ quiet: true });
  }
}

function closeSettings() {
  settingsEl.hidden = true;
  restoreModalFocus();
}

function fillDeepSeek() {
  cfgBase.value = DEEPSEEK.baseUrl;
}

/**
 * 还没配过时，地址先放上 DeepSeek。模型等拉取开放平台名单后再选。
 * @param {object} data
 */
function fillSettings(data) {
  const fresh = !data.hasKey && !String(data.model || "").trim();
  const preset = data.deepseek || DEEPSEEK;
  settingsHasKey = Boolean(data.hasKey);
  cfgBase.value = fresh ? preset.baseUrl : (data.baseUrl || preset.baseUrl);
  cfgRounds.value = data.maxIterations || 8;
  cfgKey.value = "";
  cfgHint.textContent = data.hasKey
    ? `${data.keyHint}。留空则不修改。`
    : "到 DeepSeek 开放平台创建密钥，粘贴到上面。";
  renderModelOptions(modelOptions, data.model || "");
}

/**
 * @param {{ id: string, name?: string }[]} models
 * @param {string} [preferred]
 */
function renderModelOptions(models, preferred = "") {
  modelOptions = Array.isArray(models) ? models : [];
  const current = String(preferred || "").trim();
  cfgModelListEl.replaceChildren();
  for (const item of modelOptions) {
    const option = document.createElement("option");
    option.value = item.id;
    option.label = item.name ? `${item.name}（${item.id}）` : item.id;
    cfgModelListEl.append(option);
  }
  cfgModel.value = current;
  if (!current && modelOptions.length) cfgModel.value = modelOptions[0].id;
  if (!modelOptions.length) {
    cfgModelHint.textContent = cfgModel.value.trim()
      ? "名单尚未刷新，可直接手动填写模型名，或点「拉取模型」更新；模型须支持工具调用。"
      : "可手动填写模型名（如 deepseek-chat），或填好密钥后点「拉取模型」选择；模型须支持工具调用。";
    return;
  }
  cfgModelHint.textContent = `已从开放平台拉取 ${modelOptions.length} 个模型，可直接输入或从列表选择；模型须支持工具调用。`;
}

/**
 * @param {{ quiet?: boolean }} [options]
 */
async function fetchModels(options = {}) {
  const quiet = Boolean(options.quiet);
  if (!quiet) {
    cfgError.hidden = true;
    cfgError.textContent = "";
  }
  const apiKey = cfgKey.value.trim();
  if (!apiKey && !settingsHasKey) {
    if (!quiet) {
      cfgError.hidden = false;
      cfgError.textContent = "请先填写 API 密钥，再拉取模型。";
    }
    return;
  }
  fetchModelsEl.disabled = true;
  cfgModelHint.textContent = "正在从开放平台拉取模型…";
  try {
    const response = await fetch("/api/models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        apiKey,
        baseUrl: cfgBase.value.trim(),
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (!quiet) {
        cfgError.hidden = false;
        cfgError.textContent = data.error || "没有拉到模型列表。";
      }
      cfgModelHint.textContent = "拉取失败。请检查密钥和接口地址。";
      return;
    }
    renderModelOptions(data.models || [], cfgModel.value);
  } catch {
    if (!quiet) {
      cfgError.hidden = false;
      cfgError.textContent = "页面与本地服务失去联系。";
    }
    cfgModelHint.textContent = "拉取失败。页面与本地服务失去联系。";
  } finally {
    fetchModelsEl.disabled = false;
  }
}

async function saveSettings() {
  cfgError.hidden = true;
  const model = cfgModel.value.trim();
  if (!model) {
    cfgError.hidden = false;
    cfgError.textContent = "请填写模型名，或先拉取并选择模型。";
    return;
  }
  try {
    const response = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        apiKey: cfgKey.value,
        baseUrl: cfgBase.value.trim(),
        model,
        maxIterations: Number(cfgRounds.value),
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      cfgError.hidden = false;
      cfgError.textContent = data.error || "没有保存成功。";
      return;
    }
    settingsHasKey = Boolean(data.hasKey);
    bannerEl.hidden = true;
    closeSettings();
  } catch {
    cfgError.hidden = false;
    cfgError.textContent = "页面与本地服务失去联系。";
  }
}

/* ───────── 存储 ───────── */

function loadState() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "");
    if (saved && Array.isArray(saved.conversations) && saved.conversations.length) {
      const activeId = saved.conversations.some((item) => item.id === saved.activeId)
        ? saved.activeId
        : saved.conversations[0].id;
      return { conversations: saved.conversations, activeId };
    }
  } catch {
    /* 空记录或旧格式，从新的一则开始。 */
  }
  const fresh = blankConversation();
  return { conversations: [fresh], activeId: fresh.id };
}

function loadNotebook() {
  try {
    const saved = JSON.parse(localStorage.getItem(NOTEBOOK_KEY) || "");
    if (Array.isArray(saved)) return saved.filter((item) => item && typeof item.text === "string");
  } catch {
    /* 读不了就从头来。 */
  }
  return [];
}

/**
 * 写盘。存不下时逐级降级，绝不抛错。
 *
 * 以前这里一抛错，已经拿到的回答会被当成失败丢掉——本地存储只有几 MB，
 * 一则长对话带几份工具观测就可能撑满。现在宁可丢旧数据，也不丢眼前这一轮。
 *
 * 每一级都先拿一份副本去试，写成了才把同样的裁剪落到内存里；
 * 全都写不成就原样保留内存数据，只提示用户。
 *
 * @returns {boolean} 是否存下
 */
function persist() {
  state.conversations = [...state.conversations].sort((a, b) => b.updatedAt - a.updatedAt);

  const activeId = state.activeId;
  /** 按裁剪力度生成一份要写的内容，不动 state。 */
  const shape = (level) => state.conversations.map((conversation) => {
    const isActive = conversation.id === activeId;
    if (level === 0 || isActive) return conversation;
    // 一级：扔掉非当前对话的模型上下文。只影响追问，不影响回看。
    if (level === 1) return { ...conversation, agentHistory: [] };
    // 二级：再扔掉非当前对话的卡片数据。卡片是工具结果的副本，可以重查。
    if (level === 2) {
      return {
        ...conversation,
        agentHistory: [],
        messages: (conversation.messages || []).map((message) => (
          message.presentation || message.tools
            ? { ...message, presentation: { type: "prose" }, tools: [] }
            : message
        )),
      };
    }
    return null;
  }).filter(Boolean);

  const notices = [
    "",
    "本机存储快满了，已收起旧对话的上下文。",
    "本机存储快满了，已收起旧对话的卡片。",
    "本机存储已满，只留下了当前这一则对话。",
  ];

  for (let level = 0; level <= 3; level += 1) {
    const conversations = shape(level);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ conversations, activeId }));
      // 写成了，内存跟着一起裁，之后读写一致。
      if (level > 0) {
        state.conversations = conversations;
        toast(notices[level]);
      }
      return true;
    } catch (error) {
      if (!isQuotaError(error)) return false;
    }
  }

  toast("本机存储已满，这一轮没能存下来。");
  return false;
}

/**
 * @param {unknown} error
 */
function isQuotaError(error) {
  if (!error || typeof error !== "object") return false;
  return error.name === "QuotaExceededError"
    || error.name === "NS_ERROR_DOM_QUOTA_REACHED"
    || error.code === 22
    || error.code === 1014;
}

function blankConversation() {
  return {
    id: crypto.randomUUID(),
    title: "新的对话",
    updatedAt: Date.now(),
    messages: [],
    agentHistory: [],
  };
}

function active() {
  return state.conversations.find((item) => item.id === state.activeId) || state.conversations[0];
}

function newConversation() {
  const current = active();
  if (current && current.messages.length === 0 && !inFlight) {
    draftEl.focus();
    setSidebar(false);
    return;
  }
  if (!canCreateConversation(state.conversations)) {
    toast(`最多保留 ${MAX_CONVERSATIONS} 则对话。请先删掉不用的对话，再新建。`);
    setSidebar(false);
    return;
  }
  const fresh = blankConversation();
  state.conversations.unshift(fresh);
  state.activeId = fresh.id;
  persist();
  render();
  setSidebar(false);
  draftEl.focus();
}

function askClear() {
  const current = active();
  if (!current || current.messages.length === 0 || inFlight) return;
  rememberModalFocus();
  modalEl.hidden = false;
  document.querySelector("#modal-cancel").focus();
}

function closeModal() {
  modalEl.hidden = true;
  restoreModalFocus();
}

function confirmClear() {
  const id = state.activeId;
  if (!canRemoveConversation({ id, inFlight, liveConvId })) {
    toast("这则对话正在生成回答，先停止再清空。");
    closeModal();
    return;
  }
  state.conversations = state.conversations.filter((item) => item.id !== id);
  const fresh = blankConversation();
  state.conversations.unshift(fresh);
  state.activeId = fresh.id;
  persist();
  closeModal();
  render();
}

function removeConversation(id) {
  if (!canRemoveConversation({ id, inFlight, liveConvId })) {
    toast("这则对话正在生成回答，先停止再删除。");
    return;
  }
  const index = state.conversations.findIndex((item) => item.id === id);
  if (index < 0) return;
  state.conversations.splice(index, 1);
  if (!state.conversations.length) {
    const fresh = blankConversation();
    state.conversations.push(fresh);
    state.activeId = fresh.id;
  } else if (state.activeId === id) {
    const next = state.conversations[Math.max(0, index - 1)] || state.conversations[0];
    state.activeId = next.id;
  }
  persist();
  render();
}

function openConversation(id) {
  if (id === state.activeId) {
    setSidebar(false);
    return;
  }
  state.activeId = id;
  persist();
  render();
  setSidebar(false);
}

function setSidebar(open) {
  sidebar.classList.toggle("open", open);
  scrimEl.hidden = !open;
}

/* ───────── 渲染 ───────── */

function render() {
  const current = active();
  titleEl.textContent = current?.title || "新的对话";
  document.title = current?.title && current.title !== "新的对话"
    ? `诗窗 · ${current.title}`
    : "诗窗";
  renderHistory();
  renderThread();
  showUsage(usageForActive(state.conversations, state.activeId));
}

function matchesFilter(conversation) {
  return conversationMatchesFilter(conversation, chatFilter);
}

function renderHistory() {
  historyEl.replaceChildren();
  const ordered = [...state.conversations].sort((a, b) => b.updatedAt - a.updatedAt);
  const visible = ordered.filter(matchesFilter);

  if (!visible.length) {
    const note = document.createElement("li");
    note.className = "empty-note";
    note.textContent = chatFilter ? "没有匹配的对话。" : "还没有对话。";
    historyEl.append(note);
    return;
  }

  for (const conversation of visible) {
    const item = document.createElement("li");
    if (conversation.id === state.activeId) item.className = "active";

    const open = document.createElement("button");
    open.type = "button";
    open.className = "item";
    const title = document.createElement("span");
    title.className = "item-title";
    title.textContent = conversation.title || "新的对话";
    const meta = document.createElement("span");
    meta.className = "item-meta";
    meta.textContent = `${formatTime(conversation.updatedAt)}  ${previewOf(conversation)}`;
    open.append(title, meta);
    open.addEventListener("click", () => openConversation(conversation.id));

    const rename = document.createElement("button");
    rename.type = "button";
    rename.className = "remove rename";
    rename.setAttribute("aria-label", "给这则对话改名");
    rename.textContent = "✎";
    rename.addEventListener("click", (event) => {
      event.stopPropagation();
      startRename(item, conversation);
    });

    const remove = document.createElement("button");
    remove.type = "button";
    const armed = pendingDelete?.key === `conv:${conversation.id}`;
    remove.className = `remove${armed ? " armed" : ""}`;
    remove.setAttribute("aria-label", armed ? "再点一次确认删除这则对话" : "删除这则对话需再点一次确认");
    remove.textContent = armed ? "确认删?" : "×";
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      if (!canRemoveConversation({ id: conversation.id, inFlight, liveConvId })) {
        toast("这则对话正在生成回答，先停止再删除。");
        return;
      }
      const confirmed = armOrConfirmDelete(`conv:${conversation.id}`, () => {
        removeConversation(conversation.id);
        toast("已删除对话。");
      });
      if (!confirmed) {
        renderHistory();
        toast("再点一次确认删除这则对话。");
      }
    });

    item.append(open, ...(armed ? [remove] : [rename, remove]));
    historyEl.append(item);
  }
}

/**
 * 原地把标题换成输入框，回车或失焦时定下来。
 * @param {HTMLElement} item
 * @param {object} conversation
 */
function startRename(item, conversation) {
  const input = document.createElement("input");
  input.type = "text";
  input.className = "rename-input";
  input.value = conversation.title === "新的对话" ? "" : conversation.title;
  input.maxLength = 40;
  input.placeholder = "给这则对话起个名字";

  let done = false;
  const commit = (keep) => {
    if (done) return;
    done = true;
    const next = input.value.trim();
    if (keep && next) conversation.title = next;
    persist();
    render();
  };

  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      commit(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      commit(false);
    }
  });
  input.addEventListener("blur", () => commit(true));
  input.addEventListener("click", (event) => event.stopPropagation());

  item.replaceChildren(input);
  input.focus();
  input.select();
}

function renderThread() {
  const current = active();
  threadEl.replaceChildren();
  streamNode = null;

  if (!current || current.messages.length === 0) {
    threadEl.append(emptyState());
  } else {
    const lastUserIndex = lastIndexOf(current.messages, (item) => item.role === "user");
    current.messages.forEach((message, index) => {
      const isLast = index === current.messages.length - 1;
      const isLastUser = index === lastUserIndex;
      if (message.role === "user") {
        const wrap = document.createElement("div");
        wrap.className = "assistant-turn user-turn";
        wrap.append(block("bubble-user", message.content));
        wrap.append(actionsFor(message, { isLastUser, busy: inFlight }));
        threadEl.append(wrap);
        return;
      }

      const card = message.presentation;
      if (card?.type === "meter" || card?.type === "search") {
        if (card.answerBeforeCard && message.content) {
          const wrap = document.createElement("div");
          wrap.className = "assistant-turn";
          wrap.append(block("bubble-text", message.content));
          threadEl.append(wrap);
        }
        const node = card.type === "search"
          ? searchCard(card, card.answerAfterCard ? "" : message.content)
          : meterCard(card, card.answerBeforeCard || card.answerAfterCard ? "" : message.content);
        if (message.tools?.length) node.append(toolTrail(message.tools));
        // 动作条只出现一次：有后随正文就跟着正文走，否则收在卡片里。
        const trailing = card.answerAfterCard && message.content;
        if (!trailing) node.append(actionsFor(message, { isLast, busy: inFlight }));
        threadEl.append(node);
        if (trailing) {
          const wrap = document.createElement("div");
          wrap.className = "assistant-turn";
          wrap.append(block("bubble-text", message.content));
          wrap.append(actionsFor(message, { isLast, busy: inFlight }));
          threadEl.append(wrap);
        }
        return;
      }

      const wrap = document.createElement("div");
      wrap.className = "assistant-turn";
      wrap.append(block("bubble-text", message.content));
      if (message.tools?.length) wrap.append(toolTrail(message.tools));
      wrap.append(actionsFor(message, { isLast, busy: inFlight }));
      threadEl.append(wrap);
    });
  }

  const live = liveTextFor(current?.id, { convId: liveConvId, liveText });
  if (current?.pending && !live) {
    threadEl.append(block("pending", current.progress || "正在斟酌"));
  }
  if (current?.notice) {
    const note = block("notice", current.notice);
    threadEl.append(note);
  }
  if (current?.error) {
    const flash = block("flash", current.error);
    flash.setAttribute("role", "alert");
    threadEl.append(flash);
  }
  if (live) {
    streamNode = document.createElement("div");
    streamNode.className = "streaming";
    streamNode.textContent = live;
    threadEl.append(streamNode);
  }

  // 回答很长时别把人甩到末尾：正文开头正好贴在视口底边，看起来就像回答只有一句。
  // 长答案从开头读起才顺，所以把它的开头滚进视野；短答案照旧贴底。
  const lastText = [...threadEl.querySelectorAll(".bubble-text")].pop();
  const view = transcriptEl.getBoundingClientRect();
  const isTall = lastText && lastText.getBoundingClientRect().height > view.height * 0.55;
  if (!current?.pending && !live && isTall) {
    const box = lastText.getBoundingClientRect();
    transcriptEl.scrollTop += box.top - view.top - 32;
  } else {
    transcriptEl.scrollTop = transcriptEl.scrollHeight;
  }
}

function emptyState() {
  const wrap = document.createElement("div");
  wrap.className = "empty";
  const quote = document.createElement("p");
  quote.className = "verse-quote";
  quote.textContent = "欲穷千里目\n更上一层楼";
  const hint = document.createElement("p");
  hint.className = "hint";
  hint.textContent = "先查格律，再逐处推敲，改到定稿。";
  const examples = document.createElement("div");
  examples.className = "examples";
  for (const example of EXAMPLES) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = example.label;
    button.addEventListener("click", () => {
      draftEl.value = example.text;
      fitDraft();
      draftEl.focus();
    });
    examples.append(button);
  }
  wrap.append(quote, hint, examples);
  return wrap;
}

function block(className, text) {
  const node = document.createElement("div");
  node.className = className;
  node.textContent = text;
  return node;
}

/**
 * 一条消息下方的动作条：复制、存诗笺、重新生成、编辑。
 * @param {object} message
 * @param {{ isLast?: boolean, isLastUser?: boolean, busy?: boolean, inCard?: boolean }} options
 */
function actionsFor(message, options = {}) {
  const bar = document.createElement("div");
  bar.className = "turn-actions";
  const busy = Boolean(options.busy);

  const add = (label, handler, extra = {}) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    if (extra.title) button.title = extra.title;
    if (extra.disabled) button.disabled = true;
    if (extra.className) button.className = extra.className;
    button.addEventListener("click", handler);
    bar.append(button);
  };

  if (message.role === "user") {
    add("复制", () => copyText(message.content));
    if (options.isLastUser && !message.local) {
      add("改一下", () => editLastUser(), { disabled: busy, title: "把这条改掉重新问" });
    }
    return bar;
  }

  const card = message.presentation;
  const chosen = chooseNotebookVerse(message);
  add("复制", () => copyText(copyTextForMessage(message)));
  if (chosen) {
    add("存诗笺", () => {
      openNotebook({ text: chosen.text, title: "" });
      if (chosen.needsConfirm) {
        if (chosen.confirmReason === "shape-mismatch") {
          toast("回答里的诗稿与初检稿句读不完全一致，已预填一版，请核对后再存。");
        } else if (chosen.confirmReason === "extra-lines") {
          toast("回答里除诗稿外还有多余内容，已只取成诗部分，请核对后再存。");
        } else if (chosen.confirmReason === "different-verse") {
          toast("回答里的诗稿与初检稿差别较大，已预填一版，请核对后再存。");
        } else if (chosen.confirmReason === "ambiguous-blocks" && chosen.source === "answer") {
          toast("回答里有不止一处诗稿，已预填与初检稿最接近的一版，请核对后再存。");
        } else if (chosen.confirmReason === "ambiguous-blocks" && chosen.source === "recheck") {
          toast("回答里有不止一处诗稿，已预填整篇复核稿，请核对后再存。");
        } else {
          toast("回答里没有完整定稿，已预填初检稿，请核对后再存。");
        }
      }
    }, { title: chosen.needsConfirm ? "改稿还没有可靠终稿，先核对再存" : "把这首诗收进诗笺" });
  }
  if (card?.type === "meter" && card.variant === "cipu" && card.matched && card.forms?.length) {
    add("照着这格填词", () => fillDraftFromPrompt(buildCipuPrompt(card)), { title: "把词谱带进输入框，让模型陪你填词" });
  }
  if (message.local && chosen && (card?.variant === "poem" || card?.variant === "ci")) {
    add("拿去陪改", () => fillDraftFromPrompt(buildPolishPrompt(chosen.text, { kind: card.variant === "ci" ? "ci" : "poem" })), {
      title: "把这首诗带进对话，请模型陪着改",
    });
  }
  // 本地查律没走模型，重新生成没有意义。
  if (options.isLast && !message.local) {
    add("重新生成", () => regenerate(), { disabled: busy, title: "同一问题再答一遍" });
  }
  return bar;
}

/**
 * @param {string} text
 */
async function copyText(text) {
  const value = String(text || "");
  if (!value) {
    toast("没有可复制的内容。");
    return;
  }
  try {
    await navigator.clipboard.writeText(value);
    toast("已复制");
    return;
  } catch {
    /* 剪贴板不可用时退回老办法。 */
  }
  const area = document.createElement("textarea");
  area.value = value;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  try {
    document.execCommand("copy");
    toast("已复制");
  } catch {
    toast("没能复制，请手动选中。");
  } finally {
    area.remove();
  }
}

/* ───────── 格律与检索卡片 ───────── */

/**
 * @param {object} card
 * @param {string} answer
 */
function meterCard(card, answer) {
  const wrap = document.createElement("article");
  wrap.className = "meter-card";

  const head = document.createElement("div");
  head.className = "meter-head";
  const kicker = document.createElement("span");
  kicker.className = "meter-kicker";
  kicker.textContent = card.variant === "chars"
    ? "平仄"
    : card.variant === "rhyme"
      ? "韵部"
      : card.variant === "ci"
        ? "词律"
        : card.variant === "cipu"
          ? "词谱"
          : "格律";
  head.append(kicker);
  if (card.form) {
    const form = document.createElement("span");
    form.className = "meter-form";
    form.textContent = card.form;
    head.append(form);
  }
  wrap.append(head);

  if (card.variant === "poem") appendPoem(wrap, card);
  if (card.variant === "ci") appendCi(wrap, card);
  if (card.variant === "cipu") appendCiPu(wrap, card);
  if (card.variant === "chars") appendCharTable(wrap, card.rows || []);
  if (card.variant === "poem" && card.pairs?.length) appendPairTable(wrap, card.pairs);
  if (card.variant === "poem") appendIssueTable(wrap, card.issues || []);
  if (card.variant === "poem" && card.chongzi?.repeated?.length) appendChongzi(wrap, card.chongzi);
  if (card.variant !== "ci" && card.variant !== "cipu" && card.yun) appendYun(wrap, card.yun);

  if (answer) {
    const note = document.createElement("div");
    note.className = "meter-note";
    note.textContent = answer;
    wrap.append(note);
  }

  const fine = document.createElement("p");
  fine.className = "fine";
  fine.textContent = card.variant === "ci"
    ? "平仄据平水韵，入声作仄。谱中「中」为可平可仄。韵脚并列平水韵与《词林正韵》；词韵同部可通押，平仄混押须看词牌。"
    : card.variant === "cipu"
      ? "谱中「中」为可平可仄，入声作仄。朱色下划线是韵脚所在（实线平韵、双线仄韵、虚线未定，绿色为叶韵）。同一词牌常有字数不同的几格，默认展开第一格，其余点开看。"
      : "平仄据平水韵。入声在字下仍标「入」，粘对与拗救中作仄。";
  wrap.append(fine);
  return wrap;
}

/**
 * 检索结果卡片。
 * @param {object} card
 * @param {string} answer
 */
function searchCard(card, answer) {
  const wrap = document.createElement("article");
  wrap.className = "meter-card search-card";

  const head = document.createElement("div");
  head.className = "meter-head";
  const kicker = document.createElement("span");
  kicker.className = "meter-kicker";
  kicker.textContent = card.variant === "meaning" ? "语义近似" : "语句检索";
  head.append(kicker);
  const form = document.createElement("span");
  form.className = "meter-form";
  form.textContent = card.themes?.length
    ? `「${card.query}」· ${card.themes.join("、")}`
    : `「${card.query}」`;
  head.append(form);
  wrap.append(head);

  if (!card.items?.length) {
    const note = document.createElement("p");
    note.className = "fine";
    note.textContent = card.detail || "没有找到相近的句子。";
    wrap.append(note);
  } else {
    const list = document.createElement("div");
    list.className = "search-list";
    for (const item of card.items) {
      const row = document.createElement("div");
      row.className = "search-item";

      const line = document.createElement("p");
      line.className = "search-line";
      line.textContent = item.match === "title" && !item.line ? `《${item.title}》` : item.line;
      row.append(line);

      const meta = document.createElement("p");
      meta.className = "search-meta";
      const parts = [item.author, item.title ? `《${item.title}》` : "", item.source];
      if (item.score !== null) parts.push(`相近度 ${item.score}`);
      meta.textContent = parts.filter(Boolean).join(" · ");
      row.append(meta);

      if (item.cues?.length) {
        const cues = document.createElement("p");
        cues.className = "search-cues";
        cues.textContent = `意象：${item.cues.join("、")}`;
        row.append(cues);
      }
      if (item.before || item.after) {
        const context = document.createElement("p");
        context.className = "search-context";
        context.textContent = [item.before, item.after].filter(Boolean).join(" / ");
        row.append(context);
      }
      list.append(row);
    }
    wrap.append(list);
  }

  if (answer) {
    const note = document.createElement("div");
    note.className = "meter-note";
    note.textContent = answer;
    wrap.append(note);
  }

  const fine = document.createElement("p");
  fine.className = "fine";
  fine.textContent = card.variant === "meaning"
    ? "按主题意象与字面重合度排序，属近似检索，不是严格语义判断。引用前宜核对原句。"
    : "按字面检索，原文照录；繁简与标点已兼容。";
  wrap.append(fine);
  return wrap;
}

/**
 * @param {HTMLElement} wrap
 * @param {object} card
 */
function appendPoem(wrap, card) {
  const verse = document.createElement("div");
  verse.className = "verse";
  let anyAo = false;
  let anyJiu = false;
  for (const line of card.lines || []) {
    const row = document.createElement("div");
    row.className = "verse-line";
    for (const syllable of line) {
      if (syllable.ao) anyAo = true;
      if (syllable.jiu) anyJiu = true;
      const cell = document.createElement("span");
      cell.className = `syllable${syllable.ao ? " ao" : ""}${syllable.jiu ? " jiu" : ""}`;
      if (syllable.title) cell.title = syllable.title;
      const char = document.createElement("span");
      char.className = "char";
      char.textContent = syllable.ch;
      const tone = document.createElement("span");
      tone.className = "tone";
      tone.textContent = syllable.tone;
      cell.append(char, tone);
      row.append(cell);
      // 标点跟在字后面，不占格律格，也不显示平仄。
      if (syllable.punct) {
        const punct = document.createElement("span");
        punct.className = "punct";
        punct.textContent = syllable.punct;
        row.append(punct);
      }
    }
    verse.append(row);
  }
  wrap.append(verse);

  if (anyAo || anyJiu) {
    const legend = document.createElement("p");
    legend.className = "legend";
    if (anyAo) {
      const mark = document.createElement("span");
      mark.className = "swatch";
      mark.textContent = card.aoLabel || "朱色为拗字";
      legend.append(mark);
    }
    if (anyJiu) {
      const mark = document.createElement("span");
      const sample = document.createElement("span");
      sample.className = "jiu-sample";
      sample.textContent = "救";
      mark.append(sample, document.createTextNode(" 为相救之字"));
      legend.append(mark);
    }
    wrap.append(legend);
  }

  if (card.unknownChars?.length) {
    const unknown = document.createElement("p");
    unknown.className = "fine";
    unknown.textContent = `平水韵未收：${card.unknownChars.join("、")}。这些字不作判。`;
    wrap.append(unknown);
  }
}

/**
 * @param {HTMLElement} wrap
 * @param {object} card
 */
function appendCi(wrap, card) {
  if (!card.matched) {
    const note = document.createElement("p");
    note.className = "fine";
    note.textContent = card.detail || "词谱未收录。";
    wrap.append(note);
    return;
  }

  appendPoem(wrap, card);
  wrap.append(heading("平仄"));
  const table = tableWith(["句", "位置", "字", "谱", "实际"]);
  const issues = card.issues || [];
  if (!issues.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 5;
    td.textContent = "平仄相合。";
    tr.append(td);
    table.append(tr);
  }
  for (const issue of issues) {
    const tr = document.createElement("tr");
    tr.append(
      cell(String(issue.line || "")),
      cell(String(issue.position || "")),
      cell(issue.ch || ""),
      cell(issue.expect === "中" ? "可" : `宜${issue.expect || ""}`),
      cell(issue.actual || "", "fault"),
    );
    table.append(tr);
  }
  wrap.append(scrollTable(table));

  for (const group of card.rhymeGroups || []) {
    wrap.append(heading(group.label || "韵脚"));
    const rhymes = tableWith(["字", "平水韵", "词林正韵"]);
    for (const foot of group.feet || []) {
      const tr = document.createElement("tr");
      const name = foot.xie ? `${foot.char}（协）` : foot.char;
      tr.append(
        cell(name || ""),
        cell((foot.rhymes || []).join("、") || "未收"),
        cell((foot.ciRhymes || []).join("、") || "未收"),
      );
      rhymes.append(tr);
    }
    const summary = document.createElement("tr");
    const verdict = group.same === true ? "同部" : group.same === false ? "不同部" : "未定";
    const ciVerdict = group.sameCi === true ? "同部" : group.sameCi === false ? "不同部" : "未定";
    const cls = group.same === true ? "ok" : "muted";
    const ciCls = group.sameCi === true ? "ok" : group.sameCi === false ? "fault" : "muted";
    summary.append(
      cell("结论", "muted"),
      cell(verdict, cls),
      cell(ciVerdict, ciCls),
    );
    rhymes.append(summary);
    wrap.append(scrollTable(rhymes));
  }
}

/**
 * 词牌谱面：每格一段，韵脚字加朱色下划线，后面附例词。
 * @param {HTMLElement} wrap
 * @param {object} card
 */
function appendCiPu(wrap, card) {
  if (!card.matched || !card.forms?.length) {
    const note = document.createElement("p");
    note.className = "fine";
    note.textContent = card.detail || "词谱未收录。";
    wrap.append(note);
    return;
  }

  if (card.aliases?.length > 1) {
    const alias = document.createElement("p");
    alias.className = "fine";
    alias.textContent = `别名：${card.aliases.join("、")}`;
    wrap.append(alias);
  }

  const views = cipuFormViews(card.forms);
  for (const view of views) {
    const box = document.createElement("details");
    box.className = "cipu-form";
    box.open = !view.collapsed;

    const head = document.createElement("summary");
    head.className = "cipu-head";
    const left = document.createElement("strong");
    left.textContent = view.title;
    const right = document.createElement("span");
    right.textContent = view.meta;
    head.append(left, right);
    box.append(head);

    const pattern = document.createElement("p");
    pattern.className = "cipu-pattern";
    for (const line of view.lines) {
      if (line.line > 1) pattern.append(document.createTextNode(" / "));
      for (const item of line.chars) {
        if (item.foot) {
          const mark = document.createElement("span");
          const tone = item.foot.tone === "平" ? "level" : item.foot.tone === "仄" ? "oblique" : "unknown";
          mark.className = `rhyme-mark ${tone}${item.foot.xie ? " xie" : ""}`;
          mark.textContent = item.ch;
          mark.title = `${item.foot.toneLabel}${item.foot.xie ? " · 叶韵" : ""}（第${item.foot.at}字）`;
          pattern.append(mark);
        } else {
          pattern.append(document.createTextNode(item.ch));
        }
      }
    }
    box.append(pattern);

    if (view.example) {
      const example = document.createElement("p");
      example.className = "cipu-example";
      example.textContent = `例：${view.example}`;
      box.append(example);
    }
    wrap.append(box);
  }
}

/**
 * @param {HTMLElement} wrap
 * @param {object[]} rows
 */
function appendCharTable(wrap, rows) {
  const table = tableWith(["字", "声调", "说明"]);
  for (const row of rows) {
    const tr = document.createElement("tr");
    tr.append(
      cell(row.character),
      cell(row.label, row.found ? "" : "fault"),
      cell(row.detail || ""),
    );
    table.append(tr);
  }
  wrap.append(scrollTable(table));
}

/**
 * @param {HTMLElement} wrap
 * @param {object[]} pairs
 */
function appendPairTable(wrap, pairs) {
  wrap.append(heading("粘对"));
  const table = tableWith(["关系", "上句", "下句", "结果"]);
  for (const pair of pairs) {
    const tr = document.createElement("tr");
    tr.append(
      cell(pair.kind),
      cell(`${pair.upperChar || "—"}`),
      cell(`${pair.lowerChar || "—"}`),
      cell(pair.result, toneClass(pair.result)),
    );
    tr.title = pair.detail || "";
    table.append(tr);
  }
  wrap.append(scrollTable(table));
}

/**
 * @param {HTMLElement} wrap
 * @param {object[]} issues
 */
function appendIssueTable(wrap, issues) {
  wrap.append(heading("拗救"));
  const table = tableWith(["句", "位置", "判定", "说明"]);
  if (!issues.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 4;
    td.textContent = "未见需标出的拗字。";
    tr.append(td);
    table.append(tr);
  }
  for (const issue of issues) {
    const tr = document.createElement("tr");
    tr.append(
      cell(String(issue.line || "")),
      cell(String(issue.position || "—")),
      cell(issue.kind, issue.fault ? "fault" : issue.soft ? "muted" : "ok"),
      cell(issue.detail || ""),
    );
    table.append(tr);
  }
  wrap.append(scrollTable(table));
}

/**
 * 重字表。韵脚重字标硬伤，一般重字标建议，叠字标修辞。
 * @param {HTMLElement} wrap
 * @param {object} chongzi
 */
function appendChongzi(wrap, chongzi) {
  wrap.append(heading("重字"));
  const table = tableWith(["字", "次数", "位置", "说明"]);
  for (const item of chongzi.repeated) {
    const tr = document.createElement("tr");
    tr.className = "chongzi-row";

    const charCell = document.createElement("td");
    const tag = document.createElement("span");
    tag.className = `tag ${item.severity}`;
    tag.textContent = item.severity === "hard" ? "硬伤" : item.severity === "rhetoric" ? "修辞" : "建议";
    charCell.append(tag, document.createTextNode(item.char));

    tr.append(
      charCell,
      cell(String(item.count)),
      cell((item.positions || []).map((pos) => `${pos.line}:${pos.position}`).join("、")),
      cell(item.detail || ""),
    );
    table.append(tr);
  }
  wrap.append(scrollTable(table));
}

/**
 * @param {HTMLElement} wrap
 * @param {object} yun
 */
function appendYun(wrap, yun) {
  wrap.append(heading(yun.book ? `韵脚 · ${yun.book}` : "韵脚"));
  const table = tableWith(["字", "可入"]);
  for (const foot of yun.feet || []) {
    const tr = document.createElement("tr");
    const tones = (foot.tones || []).join("/");
    tr.append(cell(foot.char), cell(`${(foot.rhymes || []).join("、") || "未收"}${tones ? `（${tones}声）` : ""}`));
    table.append(tr);
  }
  const summary = document.createElement("tr");
  let verdict = "未定";
  let cls = "muted";
  if (yun.compatible === true) {
    verdict = "可通押";
    cls = "ok";
  } else if (yun.compatible === false) {
    if (yun.sameRhyme === true) {
      verdict = "同部·平仄相杂";
      cls = "muted";
    } else {
      verdict = "不同部";
      cls = "fault";
    }
  } else if (yun.sameRhyme === true) {
    verdict = "同部";
    cls = "ok";
  } else if (yun.sameRhyme === false) {
    verdict = "不同部";
    cls = "fault";
  }
  summary.append(cell(verdict, cls), cell(yun.detail || (yun.rhyme || []).join("、")));
  table.append(summary);
  wrap.append(scrollTable(table));
}

/**
 * @param {string} text
 */
function heading(text) {
  const node = document.createElement("h3");
  node.textContent = text;
  return node;
}

/**
 * @param {string[]} titles
 */
function tableWith(titles) {
  const table = document.createElement("table");
  table.className = "meter-table";
  const head = document.createElement("tr");
  for (const title of titles) head.append(cell(title, "", "th"));
  table.append(head);
  return table;
}

/**
 * 窄窗口里表格可以横向滚动，不把整张卡片撑破。
 * @param {HTMLElement} node
 */
function scrollTable(node) {
  const box = document.createElement("div");
  box.className = "table-scroll";
  box.append(node);
  return box;
}

/**
 * @param {string} text
 * @param {string} [className]
 * @param {string} [tag]
 */
function cell(text, className = "", tag = "td") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = text;
  return node;
}

/**
 * @param {string} result
 */
function toneClass(result) {
  if (result === "对" || result === "粘") return "ok";
  if (result === "未决" || result === "缺字") return "muted";
  return "fault";
}

/* ───────── 对话 ───────── */

/**
 * @param {Array<object>} list
 * @param {(item: object) => boolean} predicate
 */
function lastIndexOf(list, predicate) {
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (predicate(list[index])) return index;
  }
  return -1;
}

async function sendDraft() {
  const text = draftEl.value.trim();
  const current = active();
  if (!text || !current || inFlight) return;

  draftEl.value = "";
  fitDraft();
  await submit(text);
}

/**
 * 发一轮。草稿清空、标题生成都放在这里，重生成与改一下也走同一条路。
 * @param {string} text
 */
async function submit(text) {
  const current = active();
  if (!current || inFlight || !text) return;

  current.messages.push({ role: "user", content: text });
  current.pending = true;
  current.progress = "正在斟酌";
  current.error = "";
  current.notice = "";
  if (current.title === "新的对话") current.title = clip(text.replace(/\s+/g, ""), 16);
  current.updatedAt = Date.now();
  inFlight = true;
  sendEl.disabled = true;
  stopEl.hidden = false;
  if (stopDockEl) stopDockEl.hidden = false;
  const controller = new AbortController();
  activeAbort = controller;
  liveText = "";
  liveConvId = current.id;
  persist();
  render();

  const id = current.id;
  try {
    const data = await chatStream({
      history: current.agentHistory || [],
      text,
      signal: controller.signal,
      onProgress(event) {
        const conversation = state.conversations.find((item) => item.id === id);
        if (!conversation) return;
        conversation.progress = progressLabel(event);
        if (state.activeId === id) updateProgressNode(conversation);
      },
      onDelta(piece) {
        const conversation = state.conversations.find((item) => item.id === id);
        if (!conversation) return;
        liveText += piece;
        if (state.activeId !== id) return;
        // 流式期间只改一个节点，不整页重绘，免得滚动条跳。
        threadEl.querySelector(".pending")?.remove();
        if (!streamNode || !streamNode.isConnected) {
          streamNode = document.createElement("div");
          streamNode.className = "streaming";
          threadEl.append(streamNode);
        }
        streamNode.textContent = liveText;
        transcriptEl.scrollTop = transcriptEl.scrollHeight;
      },
      onDeltaReset() {
        liveText = "";
        clearStreamNode();
      },
    });

    const conversation = state.conversations.find((item) => item.id === id);
    if (!conversation) return;
    conversation.pending = false;
    conversation.progress = "";
    conversation.error = "";
    conversation.notice = "";
    conversation.agentHistory = Array.isArray(data.history) ? data.history : conversation.agentHistory;
    conversation.messages.push({
      role: "assistant",
      content: data.answer || "",
      presentation: data.presentation || { type: "prose" },
      tools: Array.isArray(data.tools) ? data.tools : [],
    });
    if (data.truncated) {
      conversation.notice = data.finishReason === "length"
        ? "回答可能没写完：模型这次到了输出上限。可以点「重新生成」，或把要求拆小再问。"
        : "回答没写完：这次传输中途断了，上面是已经写出来的部分。可以点「重新生成」再试一次。";
    }
    conversation.usage = data.usage || null;
    conversation.updatedAt = Date.now();
    persist();
  } catch (error) {
    const conversation = state.conversations.find((item) => item.id === id);
    if (!conversation) return;
    conversation.pending = false;
    conversation.progress = "";

    const stopped = controller.signal.aborted || error?.name === "AbortError";
    const partial = String(error?.partial || liveText || "");
    const decision = resolveStreamFailure({
      stopped,
      partial,
      message: error?.message || "页面与本地服务失去联系。",
    });

    if (decision.action === "keep") {
      // 已经有半成品就留着，标一句中断说明；不撤回提问，也不动草稿。
      conversation.messages.push({
        role: "assistant",
        content: decision.partial,
        presentation: { type: "prose" },
        tools: [],
      });
      conversation.notice = decision.notice;
      conversation.error = decision.error || "";
    } else {
      conversation.messages.pop();
      if (!conversation.messages.length) conversation.title = "新的对话";
      conversation.error = decision.error || "页面与本地服务失去联系。";
      if (shouldBackfillDraft(state.activeId, id)) {
        draftEl.value = text;
        fitDraft();
      }
    }
    persist();
  } finally {
    inFlight = false;
    activeAbort = null;
    liveText = "";
    liveConvId = "";
    clearStreamNode();
    sendEl.disabled = false;
    stopEl.hidden = true;
    if (stopDockEl) stopDockEl.hidden = true;
    if (state.activeId === id) render();
    else renderHistory();
  }
}

/**
 * 进度变化时只改当前等待节点，不整页重绘。
 * @param {object} conversation
 */
function updateProgressNode(conversation) {
  if (state.activeId !== conversation.id) return;
  const live = liveTextFor(conversation.id, { convId: liveConvId, liveText });
  if (live) return;
  let node = threadEl.querySelector(".pending");
  if (!node) {
    node = block("pending", conversation.progress || "正在斟酌");
    threadEl.append(node);
  } else {
    node.textContent = conversation.progress || "正在斟酌";
  }
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
}

function clearStreamNode() {
  if (streamNode) {
    streamNode.remove();
    streamNode = null;
  }
}

/**
 * 把最后一轮回答撤掉，同一个问题再问一遍。
 */
function regenerate() {
  const current = active();
  if (!current || inFlight) return;
  const trimmed = trimForRegenerate(current.messages, current.agentHistory || []);
  if (!trimmed) return;
  const text = trimmed.text;
  current.messages = trimmed.messages;
  current.agentHistory = trimmed.agentHistory;
  current.notice = "";
  current.error = "";
  persist();
  render();
  submit(text);
}

/**
 * 把最后一条提问改掉：撤掉它之后的内容，把文字放回输入框。
 */
function editLastUser() {
  const current = active();
  if (!current || inFlight) return;
  const trimmed = trimForEdit(current.messages, current.agentHistory || []);
  if (!trimmed) return;
  const text = trimmed.text;
  current.messages = trimmed.messages;
  current.agentHistory = trimmed.agentHistory;
  if (!current.messages.length) current.title = "新的对话";
  current.notice = "";
  current.error = "";
  draftEl.value = text;
  fitDraft();
  persist();
  render();
  draftEl.focus();
  draftEl.setSelectionRange(text.length, text.length);
}

/**
 * @param {object | null} usage
 */
function showUsage(usage) {
  if (!usageNoteEl) return;
  const total = Number(usage?.total_tokens);
  if (!Number.isFinite(total) || total <= 0) {
    usageNoteEl.hidden = true;
    return;
  }
  const prompt = Number(usage?.prompt_tokens) || 0;
  const completion = Number(usage?.completion_tokens) || 0;
  usageNoteEl.textContent = `上一轮用量 ${total} tokens（输入 ${prompt} · 输出 ${completion}）`;
  usageNoteEl.hidden = false;
}

/**
 * @param {{ history: object[], text: string, signal: AbortSignal, onProgress: (event: object) => void, onDelta: (text: string) => void, onDeltaReset: () => void }} options
 */
async function chatStream({ history, text, signal, onProgress, onDelta, onDeltaReset }) {
  const response = await fetch("/api/chat", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify({ history, text, stream: true }),
    signal,
  });

  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || "这次没有得到回答。");
  }

  if (!response.body) {
    throw new Error("本地服务没有返回可读的响应流。");
  }

  const reader = response.body.getReader();
  const textDecoder = new TextDecoder();
  const sse = createSseDecoder();
  let donePayload = null;
  let streamError = null;
  let streamed = "";

  const handleEvent = (parsed) => {
    if (parsed.event === "progress") {
      onProgress(parsed.data || {});
    } else if (parsed.event === "delta") {
      const text = parsed.data?.text || "";
      streamed += text;
      onDelta(text);
    } else if (parsed.event === "delta_reset") {
      streamed = "";
      onDeltaReset();
    } else if (parsed.event === "done") {
      donePayload = parsed.data;
    } else if (parsed.event === "error") {
      streamError = {
        message: parsed.data?.error || "这次没有得到回答。",
        partial: parsed.data?.partial || "",
      };
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    for (const parsed of sse.push(textDecoder.decode(value, { stream: true }))) {
      handleEvent(parsed);
    }
  }

  // 收尾：先把解码器与 SSE 缓冲里压着的最后一帧冲出来。
  for (const parsed of sse.push(textDecoder.decode())) handleEvent(parsed);
  for (const parsed of sse.flush()) handleEvent(parsed);

  if (streamError) {
    throw Object.assign(new Error(streamError.message), { partial: streamError.partial || streamed });
  }
  if (!donePayload) throw Object.assign(new Error("这次没有得到回答。"), { partial: streamed });
  return donePayload;
}

/**
 * @param {object} event
 */
function progressLabel(event) {
  if (!event || typeof event !== "object") return "正在斟酌";
  if (event.kind === "tool" && event.name) {
    return `正在${toolLabel(event.name)}`;
  }
  if (event.kind === "tool_done" && event.name) {
    return event.ok === false
      ? `${toolLabel(event.name)}未果，继续…`
      : `已完成${toolLabel(event.name)}`;
  }
  if (event.kind === "round" && event.round) {
    return `第 ${event.round} 轮 · 正在斟酌`;
  }
  if (event.kind === "thought" && event.text) {
    return clip(String(event.text).replace(/\s+/g, " "), 28);
  }
  if (event.kind === "retry") {
    return `服务繁忙，正在重试（${event.attempt}/${event.max}）…`;
  }
  if (event.kind === "max") {
    return "工具轮次已满，正在收束作答";
  }
  return "正在斟酌";
}

/**
 * @param {string} name
 */
function toolLabel(name) {
  return TOOL_LABELS[name] || name;
}

/**
 * @param {Array<{ name: string, ok?: boolean }>} tools
 */
function toolTrail(tools) {
  const node = document.createElement("p");
  node.className = "tool-trail";
  const labels = tools.map((item) => {
    const label = toolLabel(item.name);
    return item.ok === false ? `${label}（未果）` : label;
  });
  node.textContent = `已调用：${labels.join(" · ")}`;
  return node;
}

/* ───────── 本地查律 ───────── */

/**
 * @param {boolean} open
 */
function toggleMeter(open) {
  meterFormEl.hidden = !open;
  toggleMeterEl.classList.toggle("on", open);
  toggleMeterEl.setAttribute("aria-pressed", String(open));
  if (open) {
    formEl.hidden = true;
    focusMeterField();
  } else {
    formEl.hidden = false;
    draftEl.focus();
  }
}

/**
 * @param {"poem" | "cipu"} mode
 */
function setMeterMode(mode) {
  meterMode = mode === "cipu" ? "cipu" : "poem";
  const cipu = meterMode === "cipu";
  meterModePoemEl.setAttribute("aria-pressed", String(!cipu));
  meterModeCipuEl.setAttribute("aria-pressed", String(cipu));
  meterCipuFieldsEl.hidden = !cipu;
  meterTextEl.hidden = cipu;
  meterTextLabelEl.hidden = cipu;
  meterRunEl.textContent = cipu ? "查词谱" : "查格律";
  meterStatusEl.textContent = "";
  if (!meterFormEl.hidden) focusMeterField();
}

function focusMeterField() {
  if (meterMode === "cipu") meterCipaiEl.focus();
  else meterTextEl.focus();
}

/**
 * 把本地结果带入真实提问：填进输入框，关掉本地面板，让用户确认后发送。
 * @param {string} text
 */
function fillDraftFromPrompt(text) {
  if (!text) return;
  if (!meterFormEl.hidden) toggleMeter(false);
  setSidebar(false);
  draftEl.value = text;
  fitDraft();
  draftEl.focus();
  draftEl.setSelectionRange(text.length, text.length);
  toast("已带入输入框，发送后进入对话。");
}

async function runLocalMeter() {
  if (inFlight) {
    meterStatusEl.textContent = "正在生成回答，先停止或等它完成再查。";
    toast("正在生成回答，先停止或等它完成再查。");
    return;
  }
  const current = active();
  if (!current) return;
  if (meterMode === "cipu") {
    await runLocalCipu(current);
    return;
  }

  const text = meterTextEl.value.trim();
  if (!text) {
    meterStatusEl.textContent = "先贴上要查的诗。";
    meterTextEl.focus();
    return;
  }

  meterRunEl.disabled = true;
  meterStatusEl.textContent = "正在查…";
  try {
    const response = await fetch("/api/meter", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      meterStatusEl.textContent = data.error || "没查成。";
      return;
    }

    // 本地查律不进模型上下文，只是给用户看的一页结果。
    current.messages.push({ role: "user", content: text, local: true });
    current.messages.push({
      role: "assistant",
      content: "",
      presentation: data.presentation || { type: "prose" },
      tools: Array.isArray(data.tools) ? data.tools : [],
      local: true,
    });
    if (current.title === "新的对话") current.title = clip(text.replace(/\s+/g, ""), 16);
    current.updatedAt = Date.now();
    current.notice = "";
    current.error = "";
    meterStatusEl.textContent = "已出结果。";
    persist();
    render();
  } catch {
    meterStatusEl.textContent = "页面与本地服务失去联系。";
  } finally {
    meterRunEl.disabled = false;
  }
}

/**
 * 本地查词谱：POST /api/cipu，不调模型，也不进 agentHistory。
 * @param {object} current
 */
async function runLocalCipu(current) {
  const cipai = meterCipaiEl.value.trim();
  if (!cipai) {
    meterStatusEl.textContent = "先填词牌名。";
    meterCipaiEl.focus();
    return;
  }
  const payload = { cipai };
  const book = meterBookEl.value;
  if (book) payload.book = book;
  const rawVariant = Number(meterVariantEl.value);
  if (Number.isInteger(rawVariant) && rawVariant >= 1) payload.variant = rawVariant;

  meterRunEl.disabled = true;
  meterStatusEl.textContent = "正在查词谱…";
  try {
    const response = await fetch("/api/cipu", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      meterStatusEl.textContent = data.error || "没查成。";
      return;
    }

    current.messages.push({
      role: "user",
      content: `查词谱：${cipai}${book ? `（${book}）` : ""}`,
      local: true,
    });
    current.messages.push({
      role: "assistant",
      content: "",
      presentation: data.presentation || { type: "prose" },
      tools: [{ name: "getCiPu", ok: true }],
      local: true,
    });
    if (current.title === "新的对话") current.title = clip(`词谱·${cipai}`, 16);
    current.updatedAt = Date.now();
    current.notice = "";
    current.error = "";
    meterStatusEl.textContent = data.presentation?.matched === false ? "词谱未收录。" : "已出词谱。";
    persist();
    render();
  } catch {
    meterStatusEl.textContent = "页面与本地服务失去联系。";
  } finally {
    meterRunEl.disabled = false;
  }
}

/* ───────── 诗笺 ───────── */

function renderNotebookCount() {
  if (!notebookCountEl) return;
  notebookCountEl.hidden = notebook.length === 0;
  notebookCountEl.textContent = String(notebook.length);
}

function saveNotebook() {
  try {
    localStorage.setItem(NOTEBOOK_KEY, JSON.stringify(notebook));
  } catch {
    toast("本机存储已满，诗笺没能存下。");
  }
  renderNotebookCount();
}

/**
 * @param {{ text?: string, title?: string }} [draft]
 */
function openNotebook(draft) {
  rememberModalFocus();
  setSidebar(false);
  notebookEl.hidden = false;
  notebookEditorState = draft
    ? newNotebookDraft({ text: draft.text || "", title: draft.title || "" })
    : emptyNotebookEditor();
  syncNotebookEditor();
  renderNotebookList();
  if (draft) notebookTextEl.focus();
  else notebookNewEl.focus();
}

function startNewNotebookDraft() {
  notebookEditorState = newNotebookDraft();
  syncNotebookEditor();
  notebookTitleEl.focus();
}

function closeNotebook() {
  notebookEl.hidden = true;
  notebookEditorState = emptyNotebookEditor();
  syncNotebookEditor();
  restoreModalFocus();
}

function syncNotebookEditor() {
  notebookEditorEl.hidden = !notebookEditorState.open;
  delete notebookEditorEl.dataset.editing;
  notebookTitleEl.value = notebookEditorState.title;
  notebookTextEl.value = notebookEditorState.text;
}

function renderNotebookList() {
  notebookListEl.replaceChildren();
  if (!notebook.length) {
    const empty = document.createElement("p");
    empty.className = "notebook-empty";
    empty.textContent = "诗笺还是空的。回答下方点「存诗笺」，定稿就会收在这里。";
    notebookListEl.append(empty);
    return;
  }

  for (const item of notebook) {
    const box = document.createElement("div");
    box.className = "notebook-item";

    const pre = document.createElement("pre");
    pre.textContent = item.text;
    box.append(pre);

    const meta = document.createElement("p");
    meta.className = "notebook-meta";
    meta.textContent = [item.title ? `《${item.title}》` : "", formatTime(item.savedAt)].filter(Boolean).join(" · ");
    box.append(meta);

    const actions = document.createElement("div");
    actions.className = "notebook-item-actions";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.textContent = "复制";
    copy.addEventListener("click", () => copyText(item.text));
    const edit = document.createElement("button");
    edit.type = "button";
    edit.textContent = "改";
    edit.addEventListener("click", () => {
      notebookEditorState = editNotebookDraft(item);
      syncNotebookEditor();
      notebookTextEl.focus();
      notebookTextEl.setSelectionRange(item.text.length, item.text.length);
    });
    const singleExport = document.createElement("button");
    singleExport.type = "button";
    singleExport.textContent = "导出";
    singleExport.addEventListener("click", () => exportNotebookItems([item], true));
    const remove = document.createElement("button");
    remove.type = "button";
    const armed = pendingDelete?.key === `note:${item.id}`;
    remove.className = armed ? "armed" : "";
    remove.textContent = armed ? "确认删?" : "删";
    remove.addEventListener("click", () => {
      const confirmed = armOrConfirmDelete(`note:${item.id}`, () => {
        notebook = notebook.filter((entry) => entry.id !== item.id);
        if (notebookEditorState.editingId === item.id) {
          notebookEditorState = emptyNotebookEditor();
          syncNotebookEditor();
        }
        saveNotebook();
        renderNotebookList();
        toast("已删除诗笺。");
      });
      if (!confirmed) {
        renderNotebookList();
        toast("再点一次确认删除这条诗笺。");
      }
    });
    actions.append(copy, edit, singleExport, remove);
    box.append(actions);

    notebookListEl.append(box);
  }
}

function saveNotebookDraft() {
  const result = saveNotebookEntry(
    notebook,
    {
      editingId: notebookEditorState.editingId,
      title: notebookTitleEl.value.trim(),
      text: notebookTextEl.value.trim(),
    },
    { id: crypto.randomUUID(), savedAt: Date.now() },
  );
  if (!result.ok) {
    toast(result.error || "先写上诗句。");
    notebookTextEl.focus();
    return;
  }
  notebook = result.notebook;
  notebookEditorState = result.editor;
  syncNotebookEditor();
  saveNotebook();
  renderNotebookList();
  toast(result.mode === "edit" ? "已更新诗笺" : "已存入诗笺");
}

function exportNotebookItems(items, single = false) {
  if (!items.length) {
    toast("诗笺还是空的。");
    return;
  }
  const body = notebookExportText(items);
  const blob = new Blob([`${body}\n`], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = notebookExportFilename({
    title: single ? items[0].title || "" : "",
    date: new Date(),
    single,
  });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(single ? "已导出这一条" : "已导出");
}

function exportNotebook() {
  exportNotebookItems(notebook, false);
}

/* ───────── 小工具 ───────── */

function rememberModalFocus() {
  if (document.activeElement instanceof HTMLElement) modalReturnFocus = document.activeElement;
}

function restoreModalFocus() {
  const target = modalReturnFocus;
  modalReturnFocus = null;
  if (target && target.isConnected && typeof target.focus === "function") target.focus();
}

function activeDialog() {
  if (!settingsEl.hidden) return settingsForm;
  if (!notebookEl.hidden) return notebookEl.querySelector(".dialog");
  if (!modalEl.hidden) return modalEl.querySelector(".dialog");
  return null;
}

/**
 * @param {HTMLElement} root
 */
function focusableIn(root) {
  return [...root.querySelectorAll("button, input, select, textarea, a[href], [tabindex]")]
    .filter((node) => !node.disabled && !node.hidden && node.tabIndex >= 0 && node.getClientRects().length > 0);
}

/**
 * 弹窗内 Tab 循环，不让焦点跑到背后的页面。
 * @param {KeyboardEvent} event
 */
function trapModalFocus(event) {
  const dialog = activeDialog();
  if (!dialog) return;
  const items = focusableIn(dialog);
  if (!items.length) return;
  const index = items.indexOf(document.activeElement);
  const next = nextFocusIndex(items.length, index, event.shiftKey);
  const natural = index < 0 ? -1 : (event.shiftKey ? index - 1 : index + 1);
  if (next >= 0 && next !== natural) {
    event.preventDefault();
    items[next].focus();
  }
}

/**
 * 轻量二次确认：同目标限时内再点一次才真正执行。
 * @param {string} key
 * @param {() => void} action
 */
function armOrConfirmDelete(key, action) {
  const result = armDelete(pendingDelete, key, Date.now());
  if (pendingDeleteTimer) {
    clearTimeout(pendingDeleteTimer);
    pendingDeleteTimer = null;
  }
  if (result.action === "confirm") {
    pendingDelete = null;
    action();
    return true;
  }
  pendingDelete = result.armed;
  pendingDeleteTimer = setTimeout(() => {
    pendingDelete = null;
    pendingDeleteTimer = null;
    renderHistory();
    if (!notebookEl.hidden) renderNotebookList();
  }, DELETE_CONFIRM_MS);
  return false;
}

function previewOf(conversation) {
  const last = [...(conversation.messages || [])].reverse().find((item) => item.content);
  if (!last) return "尚无消息";
  return clip(last.content.replace(/\s+/g, " ").trim(), 18);
}

function formatTime(ts) {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "";
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${month}月${day}日 ${hour}:${minute}`;
}

function clip(text, count) {
  return [...text].slice(0, count).join("");
}

function fitDraft() {
  fitTextarea(draftEl, 180);
}

/**
 * @param {HTMLTextAreaElement} area
 * @param {number} max
 */
function fitTextarea(area, max) {
  area.style.height = "auto";
  area.style.height = `${Math.min(area.scrollHeight, max)}px`;
}
