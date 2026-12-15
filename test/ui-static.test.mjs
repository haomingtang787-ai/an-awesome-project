import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getCiPu } from "../lib/cipu.js";
import { cipuFormViews } from "../public/ui-logic.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative) => fs.readFileSync(path.join(root, relative), "utf8");

const html = read("public/index.html");
const app = read("public/app.js");
const css = read("public/styles.css");
const server = read("server.js");

function functionBody(source, name) {
  const pattern = new RegExp(`(?:async\\s+)?function\\s+${name}\\([\\s\\S]*?\\n\\}`);
  const match = source.match(pattern);
  assert.ok(match, `未找到函数 ${name}`);
  return match[0];
}

function rootVars(block) {
  const vars = {};
  for (const match of block.matchAll(/(--[a-z-]+)\s*:\s*([^;]+);/g)) {
    vars[match[1]] = match[2].trim();
  }
  return vars;
}

function luminance(hex) {
  const value = hex.replace("#", "");
  const channels = [0, 2, 4].map((offset) => parseInt(value.slice(offset, offset + 2), 16) / 255);
  const linear = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrast(a, b) {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

function blendHex(foreground, background, alpha) {
  const parse = (hex) => hex.replace("#", "").match(/../g).map((part) => parseInt(part, 16));
  const fg = parse(foreground);
  const bg = parse(background);
  const mixed = fg.map((channel, index) => Math.round(channel * alpha + bg[index] * (1 - alpha)));
  return `#${mixed.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

test("界面静态：id 不重复，label 的 for 都指向存在的控件", () => {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
  assert.deepEqual(duplicates, [], `发现重复 id：${duplicates.join(", ")}`);
  for (const match of html.matchAll(/<label\b[^>]*\bfor="([^"]+)"/g)) {
    assert.ok(ids.includes(match[1]), `label for="${match[1]}" 找不到对应控件`);
  }
  // 诗笺弹窗标题与题目输入框不再抢同一个 id。
  assert.match(html, /<h2 id="notebook-title">诗笺<\/h2>/);
  assert.match(html, /<input id="notebook-title-input"[^>]*>/);
  assert.match(html, /<label class="sr" for="notebook-title-input">题目<\/label>/);
  // 模型名是可编辑输入框 + datalist，不再是写死的 select。
  assert.match(html, /<input id="cfg-model" type="text" list="cfg-model-list"[^>]*>/);
  assert.match(html, /<datalist id="cfg-model-list"><\/datalist>/);
  assert.doesNotMatch(html, /<select id="cfg-model"/);
});

test("界面静态：三个弹窗都有对话框语义，遮罩层都不带语义冲突", () => {
  const dialogs = [...html.matchAll(/<[^>]*\brole="dialog"[^>]*>/g)].map((match) => match[0]);
  assert.equal(dialogs.length, 3, "设置、诗笺、清空确认三个弹窗都应有 role=dialog");
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  for (const tag of dialogs) {
    assert.match(tag, /aria-modal="true"/);
    const labelled = tag.match(/aria-labelledby="([^"]+)"/);
    assert.ok(labelled, `弹窗缺少 aria-labelledby：${tag}`);
    assert.ok(ids.has(labelled[1]), `aria-labelledby 指向不存在的 id：${labelled[1]}`);
  }
  assert.match(html, /id="settings-title"/);
  assert.match(html, /id="notebook-title"/);
  assert.match(html, /id="modal-title"/);
});

test("界面静态：CSP meta 与服务端响应头完全一致，页面无内联脚本/事件/样式属性", () => {
  const meta = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/);
  assert.ok(meta, "index.html 应有 CSP meta");
  const header = server.match(/"Content-Security-Policy":\s*"([^"]+)"/);
  assert.ok(header, "server.js 应有 CSP 响应头");
  assert.equal(meta[1], header[1]);
  assert.match(meta[1], /default-src 'self'/);
  assert.match(meta[1], /script-src 'self'/);
  assert.match(meta[1], /style-src 'self'/);
  assert.match(meta[1], /object-src 'none'/);

  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, "HTML 不应有内联事件属性");
  assert.doesNotMatch(html, /\sstyle\s*=/i, "HTML 不应有内联 style 属性");
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, "不应有内联脚本");
  assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
});

test("界面静态：停止按钮在输入区外单独停靠，本地查律展开时仍可见", () => {
  const composer = html.match(/<form id="composer"[\s\S]*?<\/form>/);
  assert.ok(composer, "应有 #composer");
  assert.doesNotMatch(composer[0], /id="stop"/);
  assert.match(composer[0], /<button id="send"/);
  const dock = html.match(/<div id="stop-dock"[^>]*hidden>\s*<button id="stop"[^>]*>停止<\/button>\s*<\/div>/);
  assert.ok(dock, "应有独立的 #stop-dock 包含 #stop");
  assert.ok(html.indexOf('id="stop-dock"') > html.indexOf('id="composer"'), "停止按钮应位于输入表单之后");
  assert.match(css, /\.stop-dock\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  assert.match(css, /\.stop-dock\s*\{[^}]*display:\s*flex/s);
  assert.match(css, /\.composer button\.stop,\s*\n\.stop-dock \.stop\s*\{/);
  assert.match(app, /if \(stopDockEl\) stopDockEl\.hidden = false;/);
  assert.match(app, /if \(stopDockEl\) stopDockEl\.hidden = true;/);
  assert.match(app, /toggleMeterEl\.setAttribute\("aria-pressed", String\(open\)\)/);
});

test("界面静态：本地查律含查诗/查词谱切换、词谱字段与「不会自动带入对话」说明", () => {
  assert.match(html, /<button id="toggle-meter"[^>]*aria-pressed="false"/);
  assert.match(html, /id="meter-mode-poem"[^>]*aria-pressed="true"[^>]*>查诗<\/button>/);
  assert.match(html, /id="meter-mode-cipu"[^>]*aria-pressed="false"[^>]*>查词谱<\/button>/);
  assert.match(html, /本地查律结果不会自动带入对话。/);
  assert.match(html, /id="meter-cipu-fields"[^>]*hidden/);
  assert.match(html, /<label[^>]*for="meter-cipai">词牌<\/label>/);
  assert.match(html, /<input id="meter-cipai"/);
  assert.match(html, /<select id="meter-book">/);
  assert.match(html, /<option value="钦定词谱">钦定词谱<\/option>/);
  assert.match(html, /<option value="龙榆生《唐宋词格律》">龙榆生《唐宋词格律》<\/option>/);
  assert.match(html, /<input id="meter-variant" type="number" min="1"/);
  assert.match(html, /<label class="sr" for="meter-text" id="meter-text-label">/);

  assert.match(app, /meterModePoemEl\.addEventListener\("click", \(\) => setMeterMode\("poem"\)\)/);
  assert.match(app, /meterModeCipuEl\.addEventListener\("click", \(\) => setMeterMode\("cipu"\)\)/);
  assert.match(app, /meterCipuFieldsEl\.hidden = !cipu/);

  const cipu = functionBody(app, "runLocalCipu");
  assert.match(cipu, /fetch\("\/api\/cipu"/);
  assert.match(cipu, /method:\s*"POST"/);
  assert.match(cipu, /"Content-Type":\s*"application\/json"/);
  assert.match(cipu, /body:\s*JSON\.stringify\(payload\)/);
  assert.doesNotMatch(cipu, /agentHistory/, "本地查词谱不写入模型上下文");
  assert.match(cipu, /local:\s*true/);
  assert.match(cipu, /presentation:\s*data\.presentation/);

  const meter = functionBody(app, "runLocalMeter");
  assert.match(meter, /if \(inFlight\)[\s\S]*meterStatusEl\.textContent = "正在生成回答，先停止或等它完成再查。"/);
  assert.match(meter, /if \(meterMode === "cipu"\)\s*\{\s*await runLocalCipu\(current\);/);
  assert.doesNotMatch(meter, /cipai:/, "查诗接口不再混入词牌参数");
});

test("界面静态：本地查律的陪改/填词入口与提示条", () => {
  const actions = functionBody(app, "actionsFor");
  assert.match(actions, /const chosen = chooseNotebookVerse\(message\)/);
  assert.match(actions, /if \(options\.isLastUser && !message\.local\)/);
  assert.match(actions, /add\("存诗笺"/);
  assert.match(actions, /openNotebook\(\{ text: chosen\.text, title: "" \}\)/);
  assert.match(actions, /chosen\.needsConfirm/);
  assert.match(actions, /chosen\.confirmReason === "shape-mismatch"/);
  assert.match(actions, /回答里的诗稿与初检稿句读不完全一致，已预填一版，请核对后再存。/);
  assert.match(actions, /chosen\.confirmReason === "extra-lines"/);
  assert.match(actions, /回答里除诗稿外还有多余内容，已只取成诗部分，请核对后再存。/);
  assert.match(actions, /chosen\.confirmReason === "different-verse"/);
  assert.match(actions, /回答里的诗稿与初检稿差别较大，已预填一版，请核对后再存。/);
  assert.match(actions, /chosen\.confirmReason === "ambiguous-blocks" && chosen\.source === "answer"/);
  assert.match(actions, /chosen\.confirmReason === "ambiguous-blocks" && chosen\.source === "recheck"/);
  assert.match(actions, /回答里有不止一处诗稿，已预填整篇复核稿，请核对后再存。/);
  assert.match(actions, /回答里没有完整定稿，已预填初检稿，请核对后再存。/);
  assert.match(actions, /add\("复制", \(\) => copyText\(copyTextForMessage\(message\)\)\)/);
  assert.match(actions, /回答里有不止一处诗稿，已预填与初检稿最接近的一版，请核对后再存。/);
  const copy = functionBody(app, "copyText");
  assert.match(copy, /if \(!value\)\s*\{\s*toast\("没有可复制的内容。"\);\s*return;/);
  assert.match(actions, /add\("照着这格填词", \(\) => fillDraftFromPrompt\(buildCipuPrompt\(card\)\)/);
  assert.match(actions, /add\("拿去陪改", \(\) => fillDraftFromPrompt\(buildPolishPrompt\(chosen\.text/);
  assert.match(actions, /if \(options\.isLast && !message\.local\)/);
  assert.doesNotMatch(actions, /verseOf|function extractVerse/);

  const fill = functionBody(app, "fillDraftFromPrompt");
  assert.match(fill, /if \(!meterFormEl\.hidden\) toggleMeter\(false\)/);
  assert.match(fill, /draftEl\.value = text/);
  assert.match(fill, /已带入输入框，发送后进入对话。/);
});

test("界面静态：流式、失败分支、会话切换与用量都接上纯逻辑", () => {
  const submit = functionBody(app, "submit");
  assert.match(submit, /if \(stopDockEl\) stopDockEl\.hidden = false;/);
  assert.match(submit, /resolveStreamFailure\(\{/);
  assert.match(submit, /const partial = String\(error\?\.partial \|\| liveText \|\| ""\)/);
  assert.match(submit, /if \(decision\.action === "keep"\)/);
  assert.match(submit, /if \(shouldBackfillDraft\(state\.activeId, id\)\)/);
  assert.doesNotMatch(submit, /draftEl\.value = text;\s*\n\s*fitDraft\(\);\s*\n\s*conversation\.error/s);

  const progress = submit.match(/onProgress\(event\)\s*\{([\s\S]*?)\n      \},/);
  assert.ok(progress, "submit 中应有 onProgress");
  assert.match(progress[1], /updateProgressNode\(conversation\)/);
  assert.doesNotMatch(progress[1], /render\(\)/, "进度事件不应每次整页重绘");

  assert.match(functionBody(app, "updateProgressNode"), /conversation\.progress/);
  assert.match(functionBody(app, "openConversation"), /state\.activeId = id;[\s\S]*render\(\)/);
  assert.doesNotMatch(functionBody(app, "openConversation"), /liveText\s*=|liveConvId\s*=|clearStreamNode/);
  assert.match(functionBody(app, "renderThread"), /liveTextFor\(current\?\.id, \{ convId: liveConvId, liveText \}\)/);
  assert.match(functionBody(app, "render"), /showUsage\(usageForActive\(state\.conversations, state\.activeId\)\)/);

  const stream = functionBody(app, "chatStream");
  assert.match(stream, /createSseDecoder\(\)/);
  assert.match(stream, /sse\.push\(textDecoder\.decode\(\)\)/);
  assert.match(stream, /sse\.flush\(\)/);
  assert.match(stream, /partial:\s*streamError\.partial \|\| streamed/);
  assert.match(stream, /if \(!donePayload\) throw Object\.assign\(new Error\("这次没有得到回答。"\), \{ partial: streamed \}\);/);
  assert.match(stream, /parsed\.event === "delta_reset"[\s\S]*streamed = ""/);

  assert.match(functionBody(app, "regenerate"), /trimForRegenerate\(current\.messages, current\.agentHistory \|\| \[\]\)/);
  assert.match(functionBody(app, "editLastUser"), /trimForEdit\(current\.messages, current\.agentHistory \|\| \[\]\)/);
});

test("界面静态：会话上限不再静默截断，删除需二次确认，正在生成的对话不可删", () => {
  const persist = functionBody(app, "persist");
  assert.doesNotMatch(persist, /conversations\.length\s*>\s*40|conversations\.length\s*=\s*40/);
  assert.doesNotMatch(app, /slice\(0,\s*40\)/);
  const create = functionBody(app, "newConversation");
  assert.match(create, /if \(!canCreateConversation\(state\.conversations\)\)/);
  assert.match(app, /最多保留 \$\{MAX_CONVERSATIONS\} 则对话。请先删掉不用的对话，再新建。/);

  assert.match(functionBody(app, "removeConversation"), /if \(!canRemoveConversation\(\{ id, inFlight, liveConvId \}\)\)/);
  assert.match(functionBody(app, "confirmClear"), /if \(!canRemoveConversation\(\{ id, inFlight, liveConvId \}\)\)/);
  const history = functionBody(app, "renderHistory");
  assert.match(history, /const armed = pendingDelete\?\.key === `conv:\$\{conversation\.id\}`/);
  assert.match(history, /if \(!canRemoveConversation\(\{ id: conversation\.id, inFlight, liveConvId \}\)\)/);
  assert.match(history, /armOrConfirmDelete\(`conv:\$\{conversation\.id\}`/);
  assert.match(history, /remove\.textContent = armed \? "确认删\?" : "×"/);
  assert.match(functionBody(app, "armOrConfirmDelete"), /armDelete\(pendingDelete, key, Date\.now\(\)\)/);
  assert.match(functionBody(app, "armOrConfirmDelete"), /DELETE_CONFIRM_MS/);
});

test("界面静态：设置模型可手填、loadReady 识别真实错误、弹窗焦点循环", () => {
  const modelOptions = functionBody(app, "renderModelOptions");
  assert.match(modelOptions, /cfgModelListEl\.replaceChildren\(\)/);
  assert.match(modelOptions, /cfgModel\.value = current/);
  assert.match(modelOptions, /if \(!current && modelOptions\.length\) cfgModel\.value = modelOptions\[0\]\.id/);
  assert.doesNotMatch(modelOptions, /cfgModel\.disabled\s*=\s*true/);
  assert.match(modelOptions, /模型须支持工具调用/);
  assert.match(html, /模型必须支持工具调用/);

  const save = functionBody(app, "saveSettings");
  assert.match(save, /const model = cfgModel\.value\.trim\(\)/);
  assert.match(save, /请填写模型名，或先拉取并选择模型。/);
  assert.match(functionBody(app, "fetchModels"), /cfgModelHint\.textContent = "拉取失败。请检查密钥和接口地址。"/);

  const ready = functionBody(app, "loadReady");
  assert.match(ready, /readyBannerText\(\{ ok: response\.ok, status: response\.status, data \}\)/);
  assert.match(ready, /return response\.ok \? data : null/);
  assert.doesNotMatch(ready, /response\.ok\s*\|\|[^)]*ready/);

  const open = functionBody(app, "openSettings");
  assert.match(open, /rememberModalFocus\(\)/);
  assert.match(open, /if \(settingsEl\.hidden\) return/);
  assert.match(functionBody(app, "closeSettings"), /restoreModalFocus\(\)/);
  const notebookClose = functionBody(app, "closeNotebook");
  assert.match(notebookClose, /notebookEditorState = emptyNotebookEditor\(\)/);
  assert.match(notebookClose, /restoreModalFocus\(\)/);
  assert.match(functionBody(app, "askClear"), /rememberModalFocus\(\)/);
  assert.match(functionBody(app, "closeModal"), /restoreModalFocus\(\)/);
  const trap = functionBody(app, "trapModalFocus");
  assert.match(trap, /nextFocusIndex\(items\.length, index, event\.shiftKey\)/);
  assert.match(app, /if \(event\.key === "Tab"\)\s*\{\s*trapModalFocus\(event\);/);
});

test("界面静态：诗笺显式编辑状态、底部新建、单条导出、本地日期文件名", () => {
  assert.match(html, /<button id="notebook-new" class="text-btn" type="button">新建<\/button>/);
  const sync = functionBody(app, "syncNotebookEditor");
  assert.match(sync, /notebookTitleEl\.value = notebookEditorState\.title/);
  assert.match(sync, /notebookTextEl\.value = notebookEditorState\.text/);
  assert.doesNotMatch(sync, /dataset\.editing\s*=/);
  const open = functionBody(app, "openNotebook");
  assert.match(open, /notebookEditorState = draft\s*\?\s*newNotebookDraft\(\{ text: draft\.text \|\| "", title: draft\.title \|\| "" \}\)\s*:\s*emptyNotebookEditor\(\)/);
  assert.match(functionBody(app, "startNewNotebookDraft"), /notebookEditorState = newNotebookDraft\(\)/);
  assert.match(functionBody(app, "saveNotebookDraft"), /editingId:\s*notebookEditorState\.editingId/);
  assert.match(functionBody(app, "saveNotebookDraft"), /saveNotebookEntry\(/);
  assert.match(app, /notebookEditorState = editNotebookDraft\(item\)/);
  assert.doesNotMatch(app, /dataset\.editing\s*=\s*item\.id|dataset\.editingId/);

  assert.match(app, /exportNotebookItems\(\[item\], true\)/);
  const exportFn = functionBody(app, "exportNotebookItems");
  assert.match(exportFn, /notebookExportText\(items\)/);
  assert.match(exportFn, /notebookExportFilename\(\{/);
  assert.match(exportFn, /date: new Date\(\)/);
  assert.doesNotMatch(app, /toISOString\(\)/);
  assert.doesNotMatch(functionBody(app, "renderNotebookList"), /exportNotebook\(\)/);
  assert.match(functionBody(app, "renderNotebookList"), /armOrConfirmDelete\(`note:\$\{item\.id\}`/);
});

test("界面静态：补丁要点对应的 helper 全部从 ui-logic 引入并调用", () => {
  assert.match(app, /from "\.\/ui-logic\.js"/);
  const expected = [
    "DELETE_CONFIRM_MS",
    "MAX_CONVERSATIONS",
    "armDelete",
    "buildCipuPrompt",
    "buildPolishPrompt",
    "canCreateConversation",
    "canRemoveConversation",
    "chooseNotebookVerse",
    "cipuFormViews",
    "conversationMatchesFilter",
    "copyTextForMessage",
    "createSseDecoder",
    "editNotebookDraft",
    "emptyNotebookEditor",
    "liveTextFor",
    "newNotebookDraft",
    "nextFocusIndex",
    "notebookExportFilename",
    "notebookExportText",
    "readyBannerText",
    "resolveStreamFailure",
    "saveNotebookEntry",
    "shouldBackfillDraft",
    "trimForEdit",
    "trimForRegenerate",
    "usageForActive",
  ];
  for (const name of expected) {
    const importBlock = app.match(/import\s*\{[\s\S]*?\}\s*from\s*"\.\/ui-logic\.js"/);
    assert.ok(importBlock, "应导入 ui-logic");
    assert.match(importBlock[0], new RegExp(`\\b${name}\\b`), `应从 ui-logic 导入 ${name}`);
    const uses = app.match(new RegExp(`\\b${name}\\b`, "g")) || [];
    assert.ok(uses.length >= 2, `${name} 应被实际调用而不只是导入`);
  }
  // 词谱卡片：[details] 折叠、韵脚鞋标与例词。
  const cipu = functionBody(app, "appendCiPu");
  assert.match(cipu, /cipuFormViews\(card\.forms\)/);
  assert.match(cipu, /document\.createElement\("details"\)/);
  assert.match(cipu, /box\.open = !view\.collapsed/);
  assert.match(cipu, /rhyme-mark \$\{tone\}\$\{item\.foot\.xie \? " xie" : ""\}/);
  assert.match(cipu, /item\.foot\.toneLabel/);
  assert.match(cipu, /view\.example/);
  // 用真实词谱数据核验例词确实进入视图，避免只匹配 dead code 的源码字符串。
  const ciPuView = cipuFormViews(getCiPu({ cipai: "忆秦娥" }).forms)[0];
  assert.match(ciPuView.example, /箫声咽/);
  // 表格统一包一层横向滚动容器。
  assert.match(functionBody(app, "scrollTable"), /className = "table-scroll"/);
  const meterCard = functionBody(app, "meterCard");
  assert.doesNotMatch(meterCard, /wrap\.append\((table|rhymes)\)/);
  assert.match(functionBody(app, "matchesFilter"), /conversationMatchesFilter\(conversation, chatFilter\)/);
});

test("样式静态：日间主题对比度、flash-bg 自引用、窄窗断点、动效条与词谱样式", () => {
  const dayBlock = css.match(/:root\s*\{([\s\S]*?)\n\}/);
  assert.ok(dayBlock, "应有 :root 日间变量");
  const day = rootVars(dayBlock[1]);
  const nightBlock = css.match(/:root\[data-theme="night"\]\s*\{([\s\S]*?)\n\}/);
  assert.ok(nightBlock, "应保留夜读变量");
  const night = rootVars(nightBlock[1]);

  assert.ok(day["--ink-soft"], "应定义日间 --ink-soft");
  assert.ok(day["--paper"] && day["--card"] && day["--sidebar"] && day["--paper-deep"]);
  for (const surface of ["--paper", "--paper-deep", "--sidebar", "--card"]) {
    const ratio = contrast(day["--ink-soft"], day[surface]);
    assert.ok(ratio >= 4.5, `日间 --ink-soft 在 ${surface} 上对比度 ${ratio.toFixed(2)} 应 >= 4.5`);
  }
  assert.ok(night["--ink-soft"], "夜读仍应覆盖 --ink-soft");

  assert.ok(day["--flash-bg"], "应定义日间 --flash-bg 具体值");
  assert.doesNotMatch(day["--flash-bg"], /var\(/, "--flash-bg 不能自引用或依赖变量");
  assert.match(day["--flash-bg"], /^#[0-9a-f]{6}$/i);
  assert.doesNotMatch(css, /--flash-bg\s*:\s*var\(--flash-bg\)/);
  // 所有主题变量都不能写成自引用。
  for (const [name, value] of [...Object.entries(day), ...Object.entries(night)]) {
    assert.ok(!value.includes(`var(${name})`), `${name} 不能自引用`);
  }
  // 提醒条、flash 提示、次要文字按钮、更新提醒关闭按钮、停止按钮都使用已定义的 --flash-bg。
  assert.match(css, /\.banner\s*\{[^}]*background:\s*var\(--flash-bg\)/s);
  assert.match(css, /\.flash\s*\{[^}]*background:\s*var\(--flash-bg\)/s);
  assert.match(css, /\.text-btn:hover\s*\{[^}]*background:\s*var\(--flash-bg\)/s);
  assert.match(css, /\.update-dismiss\s*\{[^}]*background:\s*var\(--flash-bg\)/s);
  assert.match(css, /\.stop-dock \.stop\s*\{[^}]*background:\s*var\(--flash-bg\)/s);

  assert.doesNotMatch(css, /@media\s*\(max-width:\s*640px\)/);
  assert.ok((css.match(/@media\s*\(max-width:\s*760px\)/g) || []).length >= 2, "760px 断点应覆盖侧栏与窄窗补充");
  const narrow = css.match(/@media\s*\(max-width:\s*760px\)\s*\{([\s\S]*?)\n\}/);
  assert.match(narrow[1], /\.sidebar\s*\{[^}]*position:\s*fixed/s);
  assert.match(narrow[1], /\.sidebar\.open\s*\{[^}]*transform:\s*none/s);
  const narrow2 = css.slice(css.lastIndexOf("@media (max-width: 760px)"));
  assert.match(narrow2, /\.stop-dock\s*\{\s*width:\s*calc\(100% - 32px\);/);
  assert.match(narrow2, /\.meter-cipu-fields\s*\{\s*flex-wrap:\s*wrap;/);

  assert.match(css, /\.table-scroll\s*\{[^}]*overflow-x:\s*auto/s);
  const actions = css.match(/\.turn-actions\s*\{([^}]*)\}/);
  assert.ok(actions, "应有 .turn-actions");
  const actionsOpacity = Number(actions[1].match(/opacity:\s*([0-9.]+)/)?.[1]);
  assert.ok(Number.isFinite(actionsOpacity), ".turn-actions 应写明常态透明度");
  const cardActions = css.match(/\.meter-card > \.turn-actions\s*\{([^}]*)\}/);
  assert.ok(cardActions, "应有卡片内 .turn-actions 规则");
  const cardActionsOpacity = Number(cardActions[1].match(/opacity:\s*([0-9.]+)/)?.[1]);
  assert.ok(Number.isFinite(cardActionsOpacity), "卡片内动作条应写明常态透明度");
  assert.match(css, /\.turn-actions button\s*\{[^}]*color:\s*var\(--ink-soft\)/s);
  assert.match(css, /\.turn-actions:hover,\s*\n\.turn-actions:focus-within\s*\{\s*opacity:\s*1;/);
  // 按真实背景与常态透明度做 alpha 混合，核算有效文字对比度（不再只查透明度区间）。
  const surfaces = ["--paper", "--paper-deep", "--sidebar", "--card", "--user"];
  for (const [themeName, vars] of [["日间", day], ["夜读", night]]) {
    assert.ok(vars["--ink-soft"], `${themeName}应定义 --ink-soft`);
    for (const surface of surfaces) {
      const bg = vars[surface];
      assert.match(bg, /^#[0-9a-f]{6}$/i, `${themeName} ${surface} 应为具体色值`);
      for (const [label, opacity] of [["动作条", actionsOpacity], ["卡片动作条", cardActionsOpacity]]) {
        const effective = blendHex(vars["--ink-soft"], bg, opacity);
        const ratio = contrast(effective, bg);
        assert.ok(
          ratio >= 4.5,
          `${themeName} ${label}（opacity ${opacity}）在 ${surface} 上有效对比度 ${ratio.toFixed(2)} 应 >= 4.5`,
        );
      }
    }
  }

  assert.match(css, /\.history \.remove\.armed\s*\{/);
  assert.match(css, /\.notebook-item-actions button\.armed\s*\{/);
  assert.match(css, /\.cipu-pattern \.rhyme-mark\.level\s*\{[^}]*border-bottom:\s*1px solid/s);
  assert.match(css, /\.cipu-pattern \.rhyme-mark\.oblique\s*\{[^}]*border-bottom:\s*3px double/s);
  assert.match(css, /\.cipu-pattern \.rhyme-mark\.unknown\s*\{[^}]*border-bottom:\s*1px dashed/s);
  assert.match(css, /\.cipu-pattern \.rhyme-mark\.xie\s*\{[^}]*color:\s*var\(--moss\)/s);
  assert.match(css, /summary\.cipu-head/);
  assert.match(css, /\.meter-cipu-fields input\[type="number"\]/);
});
