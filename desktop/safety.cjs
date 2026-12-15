/**
 * 桌面端纯逻辑：外链白名单与权限决策。不依赖 electron，方便直接做单元测试。
 */

/** 官方 GitHub 域名（更新页与发布资产会跳到这些域名）。 */
const OFFICIAL_HOSTS = Object.freeze([
  "github.com",
  "api.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
]);

/** 只放行页面复制所需的剪贴板写入，其余权限默认拒绝。 */
const ALLOWED_PERMISSIONS = Object.freeze(["clipboard-sanitized-write"]);

/**
 * @param {string} hostname
 * @param {string[]} [allowHosts]
 */
function hostAllowed(hostname, allowHosts = OFFICIAL_HOSTS) {
  const host = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (!host) return false;
  return allowHosts.some((allowed) => {
    const base = String(allowed || "").toLowerCase();
    return Boolean(base) && (host === base || host.endsWith(`.${base}`));
  });
}

/**
 * 外链决策：只允许 https 且主机在官方白名单内（http、file:、javascript: 等一律拒绝）。
 * @param {string} url
 * @param {string[]} [allowHosts]
 * @returns {{ allowed: boolean, href?: string, reason?: string }}
 */
function decideExternalUrl(url, allowHosts = OFFICIAL_HOSTS) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return { allowed: false, reason: "malformed" };
  }
  if (parsed.protocol !== "https:") {
    return { allowed: false, reason: "protocol" };
  }
  if (!hostAllowed(parsed.hostname, allowHosts)) {
    return { allowed: false, reason: "host" };
  }
  return { allowed: true, href: parsed.href };
}

/**
 * 权限请求/检查的默认拒绝策略。
 * @param {string} permission
 */
function allowPermission(permission) {
  return ALLOWED_PERMISSIONS.includes(String(permission || ""));
}

module.exports = {
  OFFICIAL_HOSTS,
  ALLOWED_PERMISSIONS,
  hostAllowed,
  decideExternalUrl,
  allowPermission,
};
