/**
 * Print Shichuang npm scripts.
 */

const lines = [
  "Shichuang (诗窗) npm scripts:",
  "",
  "  npm run desktop      Open the desktop window (dev)",
  "  npm run build:exe    Build the NSIS installer dist/ShiChuang-setup-<version>.exe (uses npmmirror Electron binaries)",
  "  npm start            Local web server only (use the printed URL with ?t=)",
  "  npm run cli          Terminal chat",
  "  npm test             Run the node:test regression suite",
  "  npm run build:data   Rebuild data/",
  "  npm run build:charfreq  Rebuild data/charfreq.json from local poems",
  "  npm run help         Show this list",
  "",
  "  Installer: run ShiChuang-setup-<version>.exe, choose an install folder; it creates the 「诗窗」 desktop/start-menu shortcuts.",
  "  Config: desktop stores config.local.json under the user data folder (or portable exe folder); override with SHICI_CONFIG.",
  "  Web debug tip: open the full URL printed by npm start (includes ?t=).",
  "  Or set SHICI_DEV_NO_TOKEN=1 to skip the token check on localhost (Origin and JSON checks still apply).",
];

console.log(lines.join("\n"));
