/**
 * 密钥落盘加密。
 *
 * 桌面端（Electron）走系统凭据保护：Windows 是 DPAPI，macOS 是 Keychain，Linux 是 libsecret。
 * Linux 没有可用的 keyring 时，Electron 可能退到 basic_text（固定口令的弱混淆），这里不把它算作加密。
 * 命令行（纯 Node）没有 safeStorage，退回明文；保存时的 mode 0o600 只在类 Unix 上收紧权限，
 * Windows 会忽略 mode，文件权限沿用所在目录的 ACL。
 *
 * 用 createRequire 取 electron：在纯 Node 里 require("electron") 只会拿到一个可执行文件路径，
 * safeStorage 为 undefined，不会抛错，正好走明文回退。
 */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** @type {{ isEncryptionAvailable?: () => boolean, getSelectedStorageBackend?: () => string, encryptString?: (s: string) => Buffer, decryptString?: (b: Buffer) => string } | null} */
let safeStorage = null;
try {
  const electron = require("electron");
  safeStorage = electron && electron.safeStorage ? electron.safeStorage : null;
} catch {
  safeStorage = null;
}

/**
 * 当前环境能否加密保存。Linux 的 basic_text 只是弱混淆，不算可用加密。
 * @returns {boolean}
 */
export function canEncrypt() {
  try {
    if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== "function") return false;
    if (!safeStorage.isEncryptionAvailable()) return false;
    if (typeof safeStorage.getSelectedStorageBackend === "function"
      && safeStorage.getSelectedStorageBackend() === "basic_text") return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * 把明文密钥加密成 base64；不能加密时返回 null。
 * @param {string} plain
 * @returns {string | null}
 */
export function encryptString(plain) {
  if (!canEncrypt()) return null;
  try {
    return safeStorage.encryptString(plain).toString("base64");
  } catch {
    return null;
  }
}

/**
 * 把 base64 密文解回明文；解不开时返回 null（换了机器、换了用户都会解不开）。
 * @param {string} encoded
 * @returns {string | null}
 */
export function decryptString(encoded) {
  if (!canEncrypt() || typeof encoded !== "string" || !encoded) return null;
  try {
    return safeStorage.decryptString(Buffer.from(encoded, "base64"));
  } catch {
    return null;
  }
}
