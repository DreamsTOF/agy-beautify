#!/usr/bin/env node
import { createProxyBridge } from "./proxy_bridge.mjs";
import { createSettingsStore, getConfigDir } from "./settings.mjs";
const store = createSettingsStore();
const bridge = createProxyBridge({
  configDir: getConfigDir(),
  getSettings: () => store.read()
});
const includeStartMenu = process.argv.includes("--start-menu");
const next = store.update({
  noTunEnabled: true,
  noTunShortcutBootstrapped: true,
  ...includeStartMenu ? { noTunStartMenuShortcut: true } : {}
});
const res = await bridge.ensureDesktopShortcut(next);
if (!res.ok) {
  console.error("[AGY Beautify] \u751F\u6210\u514D TUN \u684C\u9762\u5FEB\u6377\u65B9\u5F0F\u5931\u8D25\uFF1A", res.error || "\u672A\u77E5\u9519\u8BEF");
  process.exit(1);
}
const px = res.status?.effectiveProxy?.url || "\u7CFB\u7EDF\u4EE3\u7406\uFF08\u542F\u52A8\u65F6\u81EA\u52A8\u68C0\u6D4B\uFF09";
console.log("[AGY Beautify] \u5DF2\u6210\u529F\u751F\u6210\u684C\u9762\u5FEB\u6377\u65B9\u5F0F\uFF1A", res.desktopShortcut);
if (res.startMenuShortcut) {
  console.log("[AGY Beautify] \u5DF2\u540C\u6B65\u751F\u6210\u5F00\u59CB\u83DC\u5355/\u5E94\u7528\u7A0B\u5E8F\u5165\u53E3\uFF1A", res.startMenuShortcut);
}
console.log("[AGY Beautify] \u5F53\u524D\u63A2\u6D4B\u5230\u7684\u672C\u5730\u4EE3\u7406\uFF1A", px);
console.log("[AGY Beautify] \u4F7F\u7528\u65B9\u6CD5\uFF1A\u4FDD\u7559\u68AF\u5B50\u666E\u901A\u300C\u7CFB\u7EDF\u4EE3\u7406\u300D\u5E76\u5173\u95ED TUN \u6A21\u5F0F\uFF0C\u53CC\u51FB\u684C\u9762\u7684\u300CAntigravity (\u514D TUN)\u300D\u56FE\u6807\u542F\u52A8\u5373\u53EF\uFF01\uFF08\u52A0\u53C2\u6570 --start-menu \u53EF\u540C\u6B65\u521B\u5EFA\u5F00\u59CB\u83DC\u5355\u5FEB\u6377\u65B9\u5F0F\uFF09");
