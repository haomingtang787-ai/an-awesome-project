/**
 * 命令行输出：把流式正文、工具进度行与中断提示排成干净的终端文本。
 * 纯逻辑，写出口可注入，方便 node:test 直接验证。
 */

/**
 * 与界面同一套含义的未尽提示。
 * @param {{ finishReason?: string, truncated?: boolean } | null | undefined} info
 * @returns {string}
 */
export function cliNotice(info) {
  if (!info || typeof info !== "object") return "";
  const reason = String(info.finishReason || "");
  if (reason === "length") {
    return "（回答可能没写完：这次到了模型的输出上限。可以把要求拆小，或重新提问。）";
  }
  if (info.truncated || reason === "interrupted") {
    return "（回答没写完：这次传输中途断了，上面是已经写出来的部分。可以重新提问再试一次。）";
  }
  return "";
}

export class CliPrinter {
  /**
   * @param {{ write?: (text: string) => void, writeError?: (text: string) => void }} [options]
   */
  constructor(options = {}) {
    const hasWrite = typeof options.write === "function";
    this.write = hasWrite ? options.write : (text) => process.stdout.write(text);
    this.writeError = typeof options.writeError === "function"
      ? options.writeError
      : (hasWrite ? this.write : (text) => process.stderr.write(text));
    this.sameErrorSink = this.writeError === this.write;
    this.atLineStart = true;
    this.resetTurn();
  }

  /** 进入新的一轮问答，清掉上一轮的流式状态（保留终端当前行位置）。 */
  resetTurn() {
    this.answerStarted = false;
    this.streamed = "";
    this.pendingNotice = "";
    this.noticePrinted = false;
    this.finishInfo = null;
  }

  /**
   * @param {string} text
   */
  raw(text) {
    if (!text) return;
    this.write(text);
    this.atLineStart = text.endsWith("\n");
  }

  ensureNewline() {
    if (!this.atLineStart) this.raw("\n");
  }

  /**
   * 进度行：保证从新行开始、以换行结束，不会和已经流出的正文粘在一起。
   * @param {string} text
   */
  line(text) {
    const content = String(text ?? "");
    this.ensureNewline();
    this.raw(content.endsWith("\n") ? content : `${content}\n`);
  }

  /**
   * 错误行。默认写到 stderr；单测里可指向同一个写出口。
   * @param {string} text
   */
  error(text) {
    const content = String(text ?? "");
    const ending = content.endsWith("\n") ? "" : "\n";
    if (this.sameErrorSink) {
      this.ensureNewline();
      this.raw(`${content}${ending}`);
    } else {
      this.writeError(`${content}${ending}`);
    }
  }

  /**
   * 正文增量。第一次收到增量时先写「答：」标题。
   * @param {string} piece
   */
  delta(piece) {
    const text = String(piece ?? "");
    if (!text) return;
    if (!this.answerStarted) {
      this.answerStarted = true;
      this.ensureNewline();
      this.raw("\n答：\n");
    }
    this.streamed += text;
    this.raw(text);
  }

  /**
   * 工具轮次里流出的只是草稿：换行、标一句已撤回，再把流式状态清空。
   */
  discardDraft() {
    if (!this.answerStarted) return;
    if (this.streamed.trim()) {
      this.ensureNewline();
      this.raw("（工具调用前的草稿已撤回）\n");
    } else {
      this.ensureNewline();
    }
    this.answerStarted = false;
    this.streamed = "";
  }

  /**
   * 收到 agent 的结束信息。提示只在流式正文之后写一次。
   * @param {{ finishReason?: string, truncated?: boolean } | null | undefined} info
   */
  finish(info) {
    this.finishInfo = info || null;
    const notice = cliNotice(info);
    if (!notice) return;
    if (this.answerStarted) {
      this.ensureNewline();
      this.raw(`${notice}\n`);
      this.noticePrinted = true;
    } else {
      this.pendingNotice = notice;
    }
  }

  /**
   * 收尾正文。已经流式打出来的同一段不重复打印；没走流式则补「答：」。
   * @param {string} answer
   */
  printAnswer(answer) {
    const text = String(answer ?? "");
    if (this.answerStarted) {
      this.ensureNewline();
      if (this.streamed.trim() !== text.trim()) {
        this.raw(`${text}\n`);
      }
      if (this.pendingNotice && !this.noticePrinted) {
        this.ensureNewline();
        this.raw(`${this.pendingNotice}\n`);
      }
      this.raw("\n");
    } else {
      this.ensureNewline();
      this.raw(`\n答：\n${text}\n`);
      if (this.pendingNotice) {
        this.raw(`${this.pendingNotice}\n`);
        this.noticePrinted = true;
      }
      this.raw("\n");
    }
    this.answerStarted = false;
    this.streamed = "";
    this.pendingNotice = "";
    this.noticePrinted = false;
    this.finishInfo = null;
  }
}
