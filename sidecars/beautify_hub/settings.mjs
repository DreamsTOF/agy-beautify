import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveUiLanguage } from "./ui_i18n.mjs";
const ONBOARDING_VERSION = 1;
const MODULES_CATALOG = [
  {
    id: "appearance",
    settingKey: "appearanceEnabled",
    name: "\u6DB2\u6001\u73BB\u7483\u3001\u4E3B\u9898\u4E0E\u58C1\u7EB8\u7F8E\u5316",
    shortName: "\u5916\u89C2\u7F8E\u5316",
    icon: "\u{1F3A8}",
    category: "\u89C6\u89C9\u7F8E\u5316",
    desc: "\u6DF1\u6D45\u8272\u5207\u6362\u3001\u6DB2\u6001\u73BB\u7483/\u78E8\u7802\u6750\u8D28\u3001\u5185\u7F6E\u4E0E\u81EA\u5B9A\u4E49\u58C1\u7EB8\u3001\u9605\u8BFB\u62A4\u773C\u73BB\u7483\u53CA\u5BBD\u8868\u683C\u9632\u6EA2\u51FA",
    defaultEnabled: true,
    conflictRisk: "high"
  },
  {
    id: "chinese",
    settingKey: "autoChinese",
    name: "\u5168\u754C\u9762\u81EA\u52A8\u6C49\u5316 (zh-CN)",
    shortName: "\u754C\u9762\u6C49\u5316",
    icon: "\u{1F524}",
    category: "\u89C6\u89C9\u7F8E\u5316",
    desc: "\u81EA\u52A8\u6C49\u5316 Antigravity \u83DC\u5355\u3001\u6309\u94AE\u4E0E\u8BBE\u7F6E\u9879\uFF0C\u667A\u80FD\u8DF3\u8FC7\u5BF9\u8BDD\u6B63\u6587\u4E0E\u4EE3\u7801\u5757\uFF0C\u5173\u95ED\u5373\u523B\u8FD8\u539F\u82F1\u6587",
    defaultEnabled: true,
    conflictRisk: "high"
  },
  {
    id: "modelPicker",
    settingKey: "geminiModelPicker",
    name: "Gemini \u661F\u5C18\u6A21\u578B\u4E0E\u63A8\u7406\u6ED1\u6761",
    shortName: "\u661F\u5C18\u6ED1\u6761",
    icon: "\u2726",
    category: "\u5BF9\u8BDD\u589E\u5F3A",
    desc: "\u60AC\u6D6E\u4E8E\u5BF9\u8BDD\u6846\u4E0A\u65B9\u7684\u6DB2\u6001\u73BB\u7483\u6A21\u578B\u5BB6\u65CF\u5207\u6362\u4E0E\u63A8\u7406\u6DF1\u5EA6\u6ED1\u6761\uFF08Shift \u70B9\u51FB\u53EF\u8C03\u51FA\u539F\u751F\u83DC\u5355\uFF09",
    defaultEnabled: true,
    conflictRisk: "high"
  },
  {
    id: "liveThought",
    settingKey: "showLiveThoughtChain",
    name: "\u8FD0\u884C\u4E2D\u5B9E\u65F6\u601D\u7EF4\u94FE\u4E0E\u5FC3\u8DF3\u63D0\u793A",
    shortName: "\u5B9E\u65F6\u601D\u7EF4\u94FE",
    icon: "\u{1F9E0}",
    category: "\u5BF9\u8BDD\u589E\u5F3A",
    desc: "\u957F\u4EFB\u52A1\u6267\u884C\u671F\u95F4\u5B9E\u65F6\u663E\u793A\u601D\u8003\u6458\u8981\u3001\u5F53\u524D\u8C03\u7528\u5DE5\u5177\u4E0E\u6D3B\u8DC3\u5FC3\u8DF3\uFF0C\u907F\u514D\u53EA\u770B\u8BA1\u65F6\u5668\u8BEF\u4EE5\u4E3A\u6389\u7EBF",
    defaultEnabled: true,
    conflictRisk: "medium"
  },
  {
    id: "contextCompact",
    settingKey: "contextCompactEnabled",
    name: "\u4E0A\u4E0B\u6587\u538B\u7F29\u4E0E\u81EA\u52A8\u9608\u503C (/compact)",
    shortName: "\u4E0A\u4E0B\u6587\u538B\u7F29",
    icon: "\u26A1",
    category: "\u6548\u7387\u5DE5\u5177",
    desc: "\u4E00\u952E\u7ACB\u5373\u538B\u7F29\u6216\u62D6\u52A8\u9608\u503C\u8FDB\u5EA6\u6761\uFF0C\u5BF9\u8BDD\u7ED3\u675F\u540E\u8D85\u8FC7\u8BBE\u5B9A\u6BD4\u4F8B\u81EA\u52A8\u6267\u884C /compact \u91CA\u653E\u4E0A\u4E0B\u6587",
    defaultEnabled: true,
    conflictRisk: "high"
  },
  {
    id: "sidebarDock",
    settingKey: "showSidebarDock",
    name: "\u5DE6\u4E0B\u89D2\u914D\u989D\u91CD\u7F6E\u3001\u901F\u7387\u4E0E\u72B6\u6001\u5361",
    shortName: "\u5DE6\u4E0B\u89D2\u72B6\u6001\u5361",
    icon: "\u{1F4CA}",
    category: "\u76D1\u63A7\u914D\u989D",
    desc: "\u5728\u5DE6\u4FA7\u680F\u5E95\u90E8\u5E38\u9A7B\u663E\u793A 5h/\u5468\u914D\u989D\u91CD\u7F6E\u5012\u8BA1\u65F6\u3001\u9AD8\u4EAE tok/s \u751F\u6210\u901F\u7387\u53CA\u4E0A\u4E0B\u6587\u8FDB\u5EA6",
    defaultEnabled: true,
    conflictRisk: "medium"
  },
  {
    id: "sidebarMonitor",
    settingKey: "showSidebarMonitor",
    name: "\u5DE6\u4FA7\u5BFC\u822A\u680F\u300C\u76D1\u63A7\u53F0\u300D\u4E0E Token/\u7F8E\u5143\u5206\u6790",
    shortName: "\u5168\u5C4F\u76D1\u63A7\u53F0",
    icon: "\u{1F4C8}",
    category: "\u76D1\u63A7\u914D\u989D",
    desc: "\u5728\u5DE6\u4FA7\u5BFC\u822A\u680F\u65B0\u589E\u300C\u76D1\u63A7\u53F0\u300D\u5165\u53E3\uFF0C\u5168\u5C4F\u5C55\u793A\u4ECA\u65E5/7\u5929/30\u5929 Token\u3001\u7F8E\u5143\u8D39\u7528\u3001\u7F13\u5B58\u7701\u8D39\u4E0E\u6A21\u578B\u5206\u5E03",
    defaultEnabled: true,
    conflictRisk: "medium"
  },
  {
    id: "contextCapsule",
    settingKey: "showContextCapsule",
    name: "\u5E95\u680F\u5FEB\u6377\u80F6\u56CA\u4E0E\u6D6E\u7A97\u63A7\u5236\u4E2D\u5FC3",
    shortName: "\u5E95\u680F\u80F6\u56CA",
    icon: "\u{1F48A}",
    category: "\u76D1\u63A7\u914D\u989D",
    desc: "\u5728\u8F93\u5165\u6846\u5E95\u680F\u5C55\u793A\u4E0A\u4E0B\u6587\u5360\u6BD4\u3001\u751F\u6210\u901F\u7387\u4E0E\u5FEB\u6377\u5165\u53E3\uFF0C\u70B9\u51FB\u5C55\u5F00\u6DB2\u6001\u73BB\u7483\u6D6E\u7A97\u5FEB\u901F\u8C03\u53C2",
    defaultEnabled: true,
    conflictRisk: "medium"
  },
  {
    id: "officePreview",
    settingKey: "officePreviewEnabled",
    name: "\u4FA7\u8FB9\u680F Office \u6587\u6863\u5B9E\u65F6\u9884\u89C8",
    shortName: "Office \u9884\u89C8",
    icon: "\u{1F4C4}",
    category: "\u6587\u6863\u6587\u4EF6",
    desc: "\u96F6\u4F9D\u8D56\u76F4\u63A5\u5728\u4FA7\u8FB9\u680F\u6E32\u67D3 Word (.docx) / Excel (.xlsx) / PPT (.pptx) / CSV\uFF0C\u6587\u4EF6\u6539\u52A8\u81EA\u52A8\u5237\u65B0",
    defaultEnabled: true,
    conflictRisk: "medium"
  },
  {
    id: "revealFile",
    settingKey: "revealEnabled",
    name: "\u6587\u4EF6\u53F3\u952E\u5B9A\u4F4D (\u6253\u5F00\u6587\u4EF6\u5939 / \u7EC8\u7AEF)",
    shortName: "\u53F3\u952E\u5B9A\u4F4D",
    icon: "\u{1F4C2}",
    category: "\u6587\u6863\u6587\u4EF6",
    desc: "\u53F3\u952E\u5BF9\u8BDD\u4E2D\u751F\u6210\u7684\u6587\u4EF6\u94FE\u63A5\u3001Artifact \u6216\u4EE3\u7801\u8DEF\u5F84\uFF0C\u76F4\u63A5\u6253\u5F00\u6240\u5728\u6587\u4EF6\u5939\u3001\u590D\u5236\u8DEF\u5F84\u6216\u5728\u7EC8\u7AEF\u6253\u5F00",
    defaultEnabled: true,
    conflictRisk: "high"
  },
  {
    id: "noTunProxy",
    settingKey: "noTunModuleEnabled",
    name: "\u514D TUN \u4EE3\u7406\u515C\u5E95\u52A9\u624B (\u65E7\u7248/\u5F02\u5E38\u5907\u7528)",
    shortName: "\u514D TUN \u4EE3\u7406",
    icon: "\u{1F310}",
    category: "\u7F51\u7EDC\u7CFB\u7EDF",
    desc: "Antigravity 2.39+ \u5DF2\u539F\u751F\u652F\u6301\u7CFB\u7EDF\u4EE3\u7406\uFF0C\u9ED8\u8BA4\u5173\u95ED\u4F5C\u515C\u5E95\u5907\u7528\uFF1B\u7CFB\u7EDF\u4EE3\u7406\u5F02\u5E38\u65F6\u53EF\u6309\u9700\u5F00\u542F\u751F\u6210\u514D TUN \u5165\u53E3",
    defaultEnabled: false,
    conflictRisk: "high"
  },
  {
    id: "autoUpdate",
    settingKey: "autoCheckUpdate",
    name: "GitHub Release \u81EA\u52A8\u68C0\u67E5\u66F4\u65B0",
    shortName: "\u81EA\u52A8\u66F4\u65B0",
    icon: "\u{1F504}",
    category: "\u7F51\u7EDC\u7CFB\u7EDF",
    desc: "\u542F\u52A8\u4E0E\u5B9A\u65F6\u68C0\u67E5 GitHub Releases \u7A33\u5B9A\u65B0\u7248\uFF0C\u652F\u6301 SHA-256 \u6821\u9A8C\u4E00\u952E\u70ED\u66F4\u65B0\uFF08\u4FDD\u7559\u4E2A\u4EBA\u914D\u7F6E\uFF09",
    defaultEnabled: true,
    conflictRisk: "low"
  },
  {
    id: "extSubagent",
    settingKey: "extSubagentEnabled",
    name: "\u5916\u90E8\u5B50\u4EE3\u7406\u534F\u4F5C\uFF08Codex / DSH / OpenAI API\uFF09",
    shortName: "\u5916\u90E8\u5B50\u4EE3\u7406",
    icon: "\u{1F916}",
    category: "\u6548\u7387\u5DE5\u5177",
    desc: "\u5728\u4F1A\u8BDD\u5185\u5D4C\u63A7\u5236\u9762\u677F\u4E0E\u5FAE\u4FE1\u5F0F\u5BF9\u8BDD\u4FA7\u680F\uFF0C\u652F\u6301\u8C03\u5EA6 Codex CLI / DeepSeek Harness (dsh) / OpenAI \u517C\u5BB9 API \u4E09\u79CD\u5F15\u64CE\u4F5C\u4E3A\u5916\u90E8\u5B50\u4EE3\u7406\u8282\u7701\u4E3B\u6A21\u578B\u989D\u5EA6\uFF08\u9ED8\u8BA4\u5173\u95ED\uFF09",
    defaultEnabled: false,
    conflictRisk: "low"
  },
  {
    id: "imBridge",
    settingKey: "imBridgeEnabled",
    name: "\u98DE\u4E66 / \u4F01\u4E1A\u5FAE\u4FE1\u667A\u80FD\u673A\u5668\u4EBA\u8FDC\u7A0B\u6865\u63A5",
    shortName: "\u8FDC\u7A0B\u6865\u63A5",
    icon: "\u{1F4F1}",
    category: "\u7F51\u7EDC\u7CFB\u7EDF",
    desc: "\u514D\u516C\u7F51 IP \u957F\u8FDE\u63A5\u6253\u901A\u98DE\u4E66\u4E0E\u4F01\u4E1A\u5FAE\u4FE1\u667A\u80FD\u673A\u5668\u4EBA\uFF0C\u652F\u6301\u624B\u673A\u53D1\u6307\u4EE4\u3001\u5BA1\u6279\u653E\u884C\u3001\u67E5\u72B6\u6001/\u622A\u5C4F\u53CA\u4EFB\u52A1\u5B8C\u6210/\u5361\u5BA1\u6279\u63A8\u9001\uFF08\u9ED8\u8BA4\u5173\u95ED\uFF09",
    defaultEnabled: false,
    conflictRisk: "low"
  }
];
const MODULE_PROFILES = [
  {
    id: "full",
    name: "\u2728 \u5168\u80FD\u6EE1\u8840\u7248",
    desc: "\u5F00\u542F\u5168\u90E8\u5E38\u7528\u6838\u5FC3\u6A21\u5757\uFF08\u4E0D\u542B\u8FDB\u9636\u4E0E\u515C\u5E95\u6A21\u5757\uFF09",
    patch: {
      appearanceEnabled: true,
      autoChinese: true,
      geminiModelPicker: true,
      showLiveThoughtChain: true,
      contextCompactEnabled: true,
      showSidebarDock: true,
      showSidebarMonitor: true,
      showContextCapsule: true,
      officePreviewEnabled: true,
      revealEnabled: true,
      noTunModuleEnabled: false,
      autoCheckUpdate: true
    }
  },
  {
    id: "efficiency",
    name: "\u26A1 \u7EAF\u6548\u7387\u6A21\u5F0F (\u4E0D\u542B\u7F8E\u5316)",
    desc: "\u5173\u95ED\u7F8E\u5316\u4E0E\u58C1\u7EB8\uFF0C\u5B8C\u7F8E\u517C\u5BB9\u5176\u4ED6\u7F8E\u5316/\u4E3B\u9898\u63D2\u4EF6",
    patch: {
      appearanceEnabled: false,
      autoChinese: true,
      geminiModelPicker: true,
      showLiveThoughtChain: true,
      contextCompactEnabled: true,
      showSidebarDock: true,
      showSidebarMonitor: true,
      showContextCapsule: true,
      officePreviewEnabled: true,
      revealEnabled: true,
      noTunModuleEnabled: false,
      autoCheckUpdate: true
    }
  },
  {
    id: "visual",
    name: "\u{1F3A8} \u7EAF\u7F8E\u5B66\u8F7B\u4EAB\u7248",
    desc: "\u53EA\u4FDD\u7559\u6DB2\u6001\u73BB\u7483\u58C1\u7EB8\u7F8E\u5316\u3001\u81EA\u52A8\u6C49\u5316\u4E0E\u661F\u5C18\u6ED1\u6761",
    patch: {
      appearanceEnabled: true,
      autoChinese: true,
      geminiModelPicker: true,
      showLiveThoughtChain: false,
      contextCompactEnabled: false,
      showSidebarDock: false,
      showSidebarMonitor: false,
      showContextCapsule: true,
      officePreviewEnabled: false,
      revealEnabled: false,
      noTunModuleEnabled: false,
      autoCheckUpdate: true
    }
  }
];
const DEFAULT_SETTINGS = {
  // Modular Onboarding Wizard state
  onboardingCompleted: false,
  onboardingVersion: 0,
  lastSeenOfficialVersion: "",
  // Module 1: Gemini-style model & effort picker
  geminiModelPicker: true,
  // Module 2: Auto Chinese localization & Plugin own UI language
  autoChinese: true,
  uiLanguage: "auto",
  // 'auto' | 'zh-CN' | 'en'
  // Module 3: Context & token telemetry footer pill + Sidebar Monitor + Auto Compact
  showContextCapsule: true,
  showQuotaInFooter: true,
  compactCapsule: "auto",
  // 'auto' | 'compact' | 'full'
  showSidebarMonitor: true,
  monitorSinceMs: 0,
  showSidebarDock: true,
  sidebarDockCollapsed: false,
  contextCompactEnabled: true,
  autoCompactEnabled: false,
  autoCompactThreshold: 80,
  // 40..95 (%)
  // Module 4: Right-click reveal file in folder
  revealEnabled: true,
  revealDetectCodePaths: true,
  revealUseNativeMenu: true,
  revealShowOpenFile: true,
  revealShowCopyActions: true,
  revealShowTerminal: true,
  // Module 5: Humanized Appearance, Liquid Glass & Wallpaper Engine
  appearanceEnabled: true,
  themeMode: "dark",
  // 'auto' | 'light' | 'dark'
  themeSkin: "default",
  // 'default' | 'cyberpunk' | 'organic-biophilic'
  themeFont: "auto",
  // 'auto' | 'native' | 'cyberpunk' | 'organic-biophilic' | 'wenkai' | 'editorial' | 'mono' | 'custom'
  customFontFamily: "",
  glassStyle: "liquid",
  // 'liquid' | 'frosted' | 'solid'
  glassStrength: 0.78,
  // 0.2 .. 1.0
  readingSurface: true,
  activePreset: "liquid-dark",
  wallpaperId: "deep-ocean-glass",
  wallpaperOpacity: 0.95,
  wallpaperBlur: 0,
  wallpaperScrim: 0.36,
  wallpaperGlass: true,
  wallpaperFit: "cover",
  // 'cover' | 'contain'
  wallpaperPosition: "center",
  // 'center' | 'top' | 'bottom'
  wallpaperBrightness: 0.96,
  wallpaperSaturation: 1.12,
  // Module 8: Built-in GitHub Release Auto-Updater
  autoCheckUpdate: true,
  // Module 9: No-TUN Proxy Bridge (Antigravity 2.39+ supports system proxy natively; fallback default OFF)
  noTunModuleEnabled: false,
  noTunEnabled: false,
  noTunSource: "auto",
  // 'auto' | 'manual'
  noTunProxyUrl: "",
  noTunNoProxy: "localhost,127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,.local",
  noTunSyncShortcuts: true,
  noTunStartMenuShortcut: false,
  noTunSyncUserEnv: false,
  noTunShortcutBootstrapped: false,
  noTunNoticeDismissed: false,
  // Module 10: In-Pane Office Document Preview (Word / Excel / PowerPoint / CSV)
  officePreviewEnabled: true,
  // Module 11: Live Chain-of-Thought & Step Activity Ticker
  showLiveThoughtChain: true,
  thoughtTranslateMode: "off",
  // 'off' | 'machine' | 'ai' (opt-in by default; zero unsolicited network calls)
  thoughtTranslateScope: "live",
  // 'live' | 'native' | 'both'
  thoughtTranslateView: "translated",
  // 'translated' | 'bilingual' | 'raw'
  thoughtTranslateTargetLang: "auto",
  // 'auto' | 'zh-CN' | 'zh-TW' | 'en' | 'ja' | 'ko'
  thoughtTranslateMtProvider: "auto",
  // 'auto' | 'bing' | 'google'
  thoughtTranslateAiConnId: "",
  // optional reuse of extSubagentApiConnections id
  thoughtTranslateAiBaseUrl: "",
  thoughtTranslateAiModel: "",
  thoughtTranslateAiStyle: "faithful",
  // 'faithful' | 'technical' | 'concise'
  thoughtTranslateAiFallback: true,
  thoughtTranslateAiDisableThinking: true,
  thoughtTranslateStreamPolicy: "hybrid",
  // 'hybrid' | 'realtime' | 'settled'
  thoughtTranslateKeepAfterDone: true,
  // Module 13: Multi-Backend External Subagent Orchestrator (DSH / Codex CLI / OpenAI API)
  extSubagentEnabled: false,
  extSubagentGlobalEnabled: false,
  extSubagentBackend: "deepseek-harness",
  // 'deepseek-harness' | 'codex-cli' | 'openai-api'
  extSubagentDshPath: "",
  extSubagentCodexPath: "",
  extSubagentApiConnections: [],
  extSubagentAuthMode: "desktop-models",
  // 'desktop-models' | 'auto' | 'deepseek-account' | 'deepseek-official'
  extSubagentProvider: "",
  // '' = auto-pick Desktop 0x free model
  extSubagentModel: "",
  extSubagentReasoningEffort: "",
  // '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  extSubagentRoutingPolicy: "orchestrator-free",
  // 'user-locked' | 'orchestrator-free' | 'orchestrator-any'
  extSubagentAllowedModels: [],
  extSubagentRolePresets: [
    { id: "research", name: "\u4EE3\u7801\u8C03\u7814\u5458", icon: "\u{1F50D}", permissionMode: "read-only", modelKey: "" },
    { id: "coder", name: "\u7F16\u7801\u5B9E\u73B0\u5458", icon: "\u{1F6E0}\uFE0F", permissionMode: "workspace-write", modelKey: "" },
    { id: "debugger", name: "\u6392\u9519\u67B6\u6784\u5E08", icon: "\u{1F9E0}", permissionMode: "read-only", modelKey: "" },
    { id: "tester", name: "\u5355\u6D4B\u5BA1\u67E5\u5458", icon: "\u{1F9EA}", permissionMode: "workspace-write", modelKey: "" }
  ],
  extSubagentPermissionMode: "read-only",
  // 'read-only' | 'workspace-write' | 'danger-full-access'
  extSubagentOrchestrationMode: "balanced",
  // 'balanced' | 'aggressive' | 'manual' | 'smart-matrix'
  extSubagentAutoReuseSession: true,
  extSubagentWakeup: true,
  // native zero-polling wakeup via Antigravity agentapi send-message
  extSubagentDshTransport: "auto",
  // 'auto' | 'acp' | 'headless' — DSH subagent transport (auto = ACP with headless fallback)
  extSubagentCustomDirective: "",
  extSubagentTimeoutSec: 0,
  // 0 = unlimited total task time (ACP keeps a 10-minute no-output idle watchdog)
  extSubagentMaxConcurrent: 2,
  extSubagentCooldownSec: 2,
  extSubagentShowDrawer: true,
  // Module 14: Zero-Dependency IM Remote Bridge (Feishu WS + WeCom Smart Robot WS + Group Webhook)
  imBridgeEnabled: false,
  imFeishuEnabled: false,
  imFeishuAppId: "",
  imFeishuDomain: "feishu",
  // 'feishu' | 'lark'
  imWecomEnabled: false,
  imWecomBotId: "",
  imWecomWsUrl: "wss://openws.work.weixin.qq.com",
  imWebhookEnabled: false,
  imNotifyOnDone: true,
  imNotifyOnApproval: true,
  // History
  recentReveals: []
};
const FONT_PRESETS = [
  {
    id: "auto",
    name: "\u8DDF\u968F\u4E3B\u9898",
    icon: "\u2728",
    desc: "\u81EA\u52A8\u5339\u914D\u5F53\u524D\u6C1B\u56F4\u9884\u8BBE\u4E13\u5C5E\u5B57\u4F53\uFF08\u8D5B\u535A\u2192Orbitron/\u9EC4\u6CB9 \xB7 \u68EE\u5C7F\u2192Garamond/\u6587\u6977\uFF09"
  },
  {
    id: "native",
    name: "\u539F\u751F\u9ED8\u8BA4",
    icon: "\u{1F524}",
    desc: "\u4FDD\u7559 Antigravity \u539F\u751F Google Sans Flex + Google Sans Code"
  },
  {
    id: "cyberpunk",
    name: "\u8D5B\u535A\u673A\u7532",
    icon: "\u26A1",
    desc: "Orbitron / \u7AD9\u9177\u9EC4\u6CB9\u6807\u9898 + Chakra Petch / \u601D\u6E90\u9ED1\u4F53\u6B63\u6587 + Share Tech Mono \u4EE3\u7801"
  },
  {
    id: "organic-biophilic",
    name: "\u68EE\u5C7F\u4EBA\u6587",
    icon: "\u{1F33F}",
    desc: "Cormorant Garamond + \u601D\u6E90\u5B8B\u4F53\u6807\u9898 + Nunito / \u971E\u9E5C\u6587\u6977\u6B63\u6587"
  },
  {
    id: "wenkai",
    name: "\u971E\u9E5C\u6587\u6977",
    icon: "\u2712\uFE0F",
    desc: "Nunito + LXGW WenKai GB Screen \u6E29\u6DA6\u6E05\u6717\u5C4F\u5E55\u6977\u4F53"
  },
  {
    id: "editorial",
    name: "\u4E66\u5377\u886C\u7EBF",
    icon: "\u{1F4D6}",
    desc: "Cormorant Garamond + \u601D\u6E90\u5B8B\u4F53 (Noto Serif SC) \u7EB8\u611F\u6392\u7248"
  },
  {
    id: "mono",
    name: "\u6781\u5BA2\u7B49\u5BBD",
    icon: "\u{1F4BB}",
    desc: "JetBrains Mono + \u7B49\u5BBD\u4EE3\u7801\u7EC8\u7AEF\u6392\u7248\u98CE\u683C"
  },
  {
    id: "custom",
    name: "\u81EA\u5B9A\u4E49\u5B57\u4F53",
    icon: "\u270D\uFE0F",
    desc: "\u624B\u52A8\u6307\u5B9A\u672C\u673A\u5DF2\u5B89\u88C5\u7684\u4EFB\u610F\u4E2D\u82F1\u6587\u5B57\u4F53\u540D\u79F0"
  }
];
const VALID_THEME_FONTS = FONT_PRESETS.map((f) => f.id);
function sanitizeCustomFontFamily(raw) {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\r\n\t;{}<>\\/*`]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}
function resolveEffectiveFontKey(settings) {
  const tf = settings?.themeFont || "auto";
  if (tf !== "auto") return VALID_THEME_FONTS.includes(tf) ? tf : "native";
  const skin = settings?.themeSkin || "default";
  if (skin === "cyberpunk") return "cyberpunk";
  if (skin === "organic-biophilic") return "organic-biophilic";
  return "native";
}
const PRESETS = [
  {
    id: "liquid-dark",
    name: "\u6DF1\u6D77\u6DB2\u6001 \xB7 \u6697\u591C",
    desc: "\u6DF1\u6D77\u6D41\u5149 + \u6697\u591C\u6DB2\u6001\u73BB\u7483\uFF0C\u6C89\u9759\u9AD8\u7EA7",
    icon: "\u{1F30C}",
    patch: {
      themeMode: "dark",
      themeSkin: "default",
      glassStyle: "liquid",
      glassStrength: 0.84,
      readingSurface: true,
      wallpaperId: "deep-ocean-glass",
      wallpaperOpacity: 0.95,
      wallpaperBlur: 0,
      wallpaperScrim: 0.36,
      wallpaperGlass: true,
      wallpaperPosition: "center",
      wallpaperBrightness: 0.96,
      wallpaperSaturation: 1.12
    }
  },
  {
    id: "liquid-light",
    name: "\u6DB2\u6001\u7409\u7483 \xB7 \u6D45\u8272",
    desc: "\u82F9\u679C\u98CE\u6D45\u8272\u6DB2\u6001\u68F1\u955C\uFF0C\u660E\u4EAE\u901A\u900F",
    icon: "\u{1F4A7}",
    patch: {
      themeMode: "light",
      themeSkin: "default",
      glassStyle: "liquid",
      glassStrength: 0.84,
      readingSurface: true,
      wallpaperId: "liquid-prism-light",
      wallpaperOpacity: 0.96,
      wallpaperBlur: 0,
      wallpaperScrim: 0.22,
      wallpaperGlass: true,
      wallpaperPosition: "center",
      wallpaperBrightness: 1.02,
      wallpaperSaturation: 1.12
    }
  },
  {
    id: "gemini-starlight",
    name: "Gemini \u661F\u4E91 \xB7 \u6DF1\u7A7A",
    desc: "\u84DD\u7D2B\u661F\u4E91\u6781\u5149\uFF0C\u4E0E\u661F\u5C18\u6ED1\u6761\u6D51\u7136\u4E00\u4F53",
    icon: "\u2726",
    patch: {
      themeMode: "dark",
      themeSkin: "default",
      glassStyle: "liquid",
      glassStrength: 0.82,
      readingSurface: true,
      wallpaperId: "gemini-aurora",
      wallpaperOpacity: 0.96,
      wallpaperBlur: 0,
      wallpaperScrim: 0.38,
      wallpaperGlass: true,
      wallpaperPosition: "center",
      wallpaperBrightness: 0.98,
      wallpaperSaturation: 1.12
    }
  },
  {
    id: "cyberpunk-night",
    name: "\u8D5B\u535A\u9713\u8679 \xB7 \u591C\u57CE",
    desc: "\u9713\u8679\u54C1\u7EA2\u4E0E\u7535\u5149\u9752\u63CF\u8FB9\u3001\u5FAE\u626B\u63CF\u7EBF\u4E0E\u6781\u5BA2\u7EC8\u7AEF\u8D28\u611F",
    icon: "\u26A1",
    patch: {
      themeMode: "dark",
      themeSkin: "cyberpunk",
      glassStyle: "liquid",
      glassStrength: 0.76,
      readingSurface: true,
      wallpaperId: "cyberpunk-neon-city",
      wallpaperOpacity: 0.96,
      wallpaperBlur: 0,
      wallpaperScrim: 0.34,
      wallpaperGlass: true,
      wallpaperPosition: "center",
      wallpaperBrightness: 0.96,
      wallpaperSaturation: 1.16
    }
  },
  {
    id: "organic-biophilic",
    name: "\u68EE\u5C7F\u81EA\u7136 \xB7 \u6D45\u8272",
    desc: "\u6696\u7C73\u4E9A\u9EBB\u3001\u9F20\u5C3E\u8349\u7EFF\u4E0E\u67D4\u6DA6\u5927\u5706\u89D2\uFF0C\u5B81\u9759\u62A4\u773C\u547C\u5438\u611F",
    icon: "\u{1F33F}",
    patch: {
      themeMode: "light",
      themeSkin: "organic-biophilic",
      glassStyle: "frosted",
      glassStrength: 0.72,
      readingSurface: true,
      wallpaperId: "organic-biophilic-grove",
      wallpaperOpacity: 0.98,
      wallpaperBlur: 0,
      wallpaperScrim: 0.14,
      wallpaperGlass: true,
      wallpaperPosition: "center",
      wallpaperBrightness: 1,
      wallpaperSaturation: 1.04
    }
  },
  {
    id: "clean-native",
    name: "\u7EAF\u51C0\u539F\u751F",
    desc: "\u5173\u95ED\u58C1\u7EB8\u4E0E\u73BB\u7483\uFF0C\u4FDD\u7559\u76D1\u63A7\u53F0/\u6A21\u578B/\u6C49\u5316",
    icon: "\u{1F4C4}",
    patch: {
      themeMode: "auto",
      themeSkin: "default",
      glassStyle: "solid",
      wallpaperId: "none",
      wallpaperGlass: false,
      readingSurface: false
    }
  }
];
const MAX_HISTORY = 25;
const MAX_SUBAGENT_TIMEOUT_SEC = 3600;
function getConfigDir() {
  return join(homedir(), ".gemini", "config", "agy-beautify");
}
function getSettingsFilePath() {
  return join(getConfigDir(), "settings.json");
}
function getCustomWallpapersDir() {
  return join(getConfigDir(), "wallpapers");
}
const MIME_BY_EXT = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml"
};
const SVG_LIQUID_PRISM_LIGHT = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080">
  <defs>
    <linearGradient id="base" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#EBF3FF"/>
      <stop offset="48%" stop-color="#F4EEFF"/>
      <stop offset="100%" stop-color="#E4F7FB"/>
    </linearGradient>
    <radialGradient id="b1" cx="18%" cy="22%" r="48%">
      <stop offset="0%" stop-color="#60A5FA" stop-opacity="0.62"/>
      <stop offset="60%" stop-color="#818CF8" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="#EBF3FF" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="b2" cx="82%" cy="28%" r="46%">
      <stop offset="0%" stop-color="#C084FC" stop-opacity="0.52"/>
      <stop offset="55%" stop-color="#F472B6" stop-opacity="0.24"/>
      <stop offset="100%" stop-color="#F4EEFF" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="b3" cx="54%" cy="82%" r="52%">
      <stop offset="0%" stop-color="#22D3EE" stop-opacity="0.52"/>
      <stop offset="58%" stop-color="#38BDF8" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="#E4F7FB" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="ribbon" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.68"/>
      <stop offset="50%" stop-color="#BAE6FD" stop-opacity="0.34"/>
      <stop offset="100%" stop-color="#DDD6FE" stop-opacity="0.48"/>
    </linearGradient>
  </defs>
  <rect width="1920" height="1080" fill="url(#base)"/>
  <rect width="1920" height="1080" fill="url(#b1)"/>
  <rect width="1920" height="1080" fill="url(#b2)"/>
  <rect width="1920" height="1080" fill="url(#b3)"/>
  <path d="M-120,760 C280,520 560,920 1020,620 C1420,360 1660,520 2040,260 L2040,560 C1660,820 1400,640 990,890 C540,1160 260,780 -120,980 Z" fill="url(#ribbon)"/>
  <circle cx="1440" cy="760" r="240" fill="#FFFFFF" fill-opacity="0.22"/>
  <circle cx="420" cy="280" r="190" fill="#FFFFFF" fill-opacity="0.26"/>
</svg>`;
const SVG_SAKURA_MIST_LIGHT = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#FFF5F7"/>
      <stop offset="50%" stop-color="#FEF3E8"/>
      <stop offset="100%" stop-color="#EEF6FF"/>
    </linearGradient>
    <radialGradient id="s1" cx="24%" cy="32%" r="52%">
      <stop offset="0%" stop-color="#FDA4AF" stop-opacity="0.52"/>
      <stop offset="100%" stop-color="#FFF5F7" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="s2" cx="76%" cy="24%" r="48%">
      <stop offset="0%" stop-color="#FDBA74" stop-opacity="0.44"/>
      <stop offset="100%" stop-color="#FEF3E8" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="s3" cx="68%" cy="80%" r="54%">
      <stop offset="0%" stop-color="#93C5FD" stop-opacity="0.48"/>
      <stop offset="100%" stop-color="#EEF6FF" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1920" height="1080" fill="url(#sky)"/>
  <rect width="1920" height="1080" fill="url(#s1)"/>
  <rect width="1920" height="1080" fill="url(#s2)"/>
  <rect width="1920" height="1080" fill="url(#s3)"/>
  <ellipse cx="960" cy="640" rx="760" ry="180" fill="#FFFFFF" fill-opacity="0.34"/>
</svg>`;
const SVG_DEEP_OCEAN_GLASS = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080">
  <defs>
    <linearGradient id="sea" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#030712"/>
      <stop offset="48%" stop-color="#0A192F"/>
      <stop offset="100%" stop-color="#0C142B"/>
    </linearGradient>
    <radialGradient id="w1" cx="22%" cy="28%" r="52%">
      <stop offset="0%" stop-color="#0EA5E9" stop-opacity="0.52"/>
      <stop offset="55%" stop-color="#2563EB" stop-opacity="0.2"/>
      <stop offset="100%" stop-color="#030712" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="w2" cx="78%" cy="68%" r="54%">
      <stop offset="0%" stop-color="#14B8A6" stop-opacity="0.44"/>
      <stop offset="55%" stop-color="#6366F1" stop-opacity="0.24"/>
      <stop offset="100%" stop-color="#030712" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="wave" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#38BDF8" stop-opacity="0.16"/>
      <stop offset="50%" stop-color="#A78BFA" stop-opacity="0.24"/>
      <stop offset="100%" stop-color="#2DD4BF" stop-opacity="0.18"/>
    </linearGradient>
  </defs>
  <rect width="1920" height="1080" fill="url(#sea)"/>
  <rect width="1920" height="1080" fill="url(#w1)"/>
  <rect width="1920" height="1080" fill="url(#w2)"/>
  <path d="M-80,680 Q460,440 960,640 T2000,560 L2000,820 Q1460,960 960,790 T-80,860 Z" fill="url(#wave)"/>
  <path d="M-80,340 Q520,160 1060,360 T2000,260 L2000,420 Q1480,540 1020,450 T-80,460 Z" fill="#FFFFFF" fill-opacity="0.04"/>
</svg>`;
const SVG_GEMINI_AURORA = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#060B1E"/>
      <stop offset="45%" stop-color="#0F173A"/>
      <stop offset="100%" stop-color="#1E103C"/>
    </linearGradient>
    <radialGradient id="g1" cx="25%" cy="30%" r="55%">
      <stop offset="0%" stop-color="#3B82F6" stop-opacity="0.58"/>
      <stop offset="55%" stop-color="#6366F1" stop-opacity="0.24"/>
      <stop offset="100%" stop-color="#060B1E" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="g2" cx="78%" cy="68%" r="52%">
      <stop offset="0%" stop-color="#A855F7" stop-opacity="0.54"/>
      <stop offset="50%" stop-color="#06B6D4" stop-opacity="0.26"/>
      <stop offset="100%" stop-color="#060B1E" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="g3" cx="62%" cy="22%" r="36%">
      <stop offset="0%" stop-color="#38BDF8" stop-opacity="0.42"/>
      <stop offset="100%" stop-color="#060B1E" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1920" height="1080" fill="url(#sky)"/>
  <rect width="1920" height="1080" fill="url(#g1)"/>
  <rect width="1920" height="1080" fill="url(#g2)"/>
  <rect width="1920" height="1080" fill="url(#g3)"/>
  <g fill="#E0F2FE" opacity="0.72">
    <circle cx="240" cy="180" r="2.2"/><circle cx="480" cy="120" r="1.5"/><circle cx="710" cy="290" r="2"/>
    <circle cx="960" cy="140" r="2.5"/><circle cx="1220" cy="210" r="1.8"/><circle cx="1490" cy="150" r="2.3"/>
    <circle cx="1690" cy="340" r="1.7"/><circle cx="320" cy="640" r="1.6"/><circle cx="620" cy="820" r="2.1"/>
    <circle cx="1090" cy="760" r="1.7"/><circle cx="1420" cy="880" r="2.4"/><circle cx="1760" cy="710" r="1.9"/>
  </g>
  <path d="M960 440C972 505 1015 548 1080 560C1015 572 972 615 960 680C948 615 905 572 840 560C905 548 948 505 960 440Z" fill="#BAE6FD" opacity="0.24"/>
</svg>`;
const SVG_MIDNIGHT_GRID = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#090D16"/>
      <stop offset="100%" stop-color="#111827"/>
    </linearGradient>
    <pattern id="grid" width="64" height="64" patternUnits="userSpaceOnUse">
      <path d="M 64 0 L 0 0 0 64" fill="none" stroke="#38BDF8" stroke-opacity="0.12" stroke-width="1"/>
    </pattern>
    <radialGradient id="glow" cx="50%" cy="40%" r="60%">
      <stop offset="0%" stop-color="#2563EB" stop-opacity="0.28"/>
      <stop offset="100%" stop-color="#090D16" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1920" height="1080" fill="url(#bg)"/>
  <rect width="1920" height="1080" fill="url(#grid)"/>
  <rect width="1920" height="1080" fill="url(#glow)"/>
</svg>`;
const SVG_CYBERPUNK_NEON_CITY = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080">
  <defs>
    <linearGradient id="cpSky" x1="0" y1="0" x2="0.8" y2="1">
      <stop offset="0%" stop-color="#04040A"/>
      <stop offset="48%" stop-color="#0D061D"/>
      <stop offset="82%" stop-color="#081224"/>
      <stop offset="100%" stop-color="#05060C"/>
    </linearGradient>
    <radialGradient id="cpMag" cx="22%" cy="24%" r="52%">
      <stop offset="0%" stop-color="#E879F9" stop-opacity="0.34"/>
      <stop offset="46%" stop-color="#C026D3" stop-opacity="0.15"/>
      <stop offset="100%" stop-color="#04040A" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="cpCyan" cx="80%" cy="34%" r="50%">
      <stop offset="0%" stop-color="#00F5FF" stop-opacity="0.30"/>
      <stop offset="50%" stop-color="#0891B2" stop-opacity="0.12"/>
      <stop offset="100%" stop-color="#04040A" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="cpGold" cx="52%" cy="74%" r="42%">
      <stop offset="0%" stop-color="#FACC15" stop-opacity="0.16"/>
      <stop offset="100%" stop-color="#04040A" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="cpHorizon" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#FF00FF" stop-opacity="0.08"/>
      <stop offset="35%" stop-color="#D946EF" stop-opacity="0.48"/>
      <stop offset="68%" stop-color="#00F5FF" stop-opacity="0.52"/>
      <stop offset="100%" stop-color="#FACC15" stop-opacity="0.18"/>
    </linearGradient>
    <pattern id="cpGrid" width="80" height="44" patternUnits="userSpaceOnUse">
      <path d="M 80 0 L 0 0 0 44" fill="none" stroke="#00F5FF" stroke-opacity="0.13" stroke-width="1"/>
    </pattern>
  </defs>
  <rect width="1920" height="1080" fill="url(#cpSky)"/>
  <rect width="1920" height="1080" fill="url(#cpMag)"/>
  <rect width="1920" height="1080" fill="url(#cpCyan)"/>
  <rect width="1920" height="1080" fill="url(#cpGold)"/>
  <!-- Cyber Horizon Perspective Floor -->
  <rect x="0" y="710" width="1920" height="370" fill="url(#cpGrid)" opacity="0.85"/>
  <g stroke="#D946EF" stroke-opacity="0.18" stroke-width="1.2">
    <line x1="960" y1="710" x2="80" y2="1080"/>
    <line x1="960" y1="710" x2="420" y2="1080"/>
    <line x1="960" y1="710" x2="720" y2="1080"/>
    <line x1="960" y1="710" x2="1200" y2="1080"/>
    <line x1="960" y1="710" x2="1500" y2="1080"/>
    <line x1="960" y1="710" x2="1840" y2="1080"/>
  </g>
  <!-- Distant Geometric Night City Skyline -->
  <g fill="#070914" opacity="0.88">
    <rect x="60" y="540" width="110" height="175"/>
    <rect x="195" y="470" width="90" height="245"/>
    <rect x="310" y="575" width="130" height="140"/>
    <rect x="470" y="420" width="105" height="295"/>
    <rect x="615" y="515" width="85" height="200"/>
    <rect x="1220" y="490" width="110" height="225"/>
    <rect x="1360" y="395" width="118" height="320"/>
    <rect x="1505" y="520" width="92" height="195"/>
    <rect x="1635" y="455" width="115" height="260"/>
    <rect x="1775" y="555" width="95" height="160"/>
  </g>
  <!-- Subtle Neon Rim Accents on Towers -->
  <g opacity="0.58">
    <rect x="195" y="470" width="90" height="3" fill="#00F5FF"/>
    <rect x="470" y="420" width="105" height="3" fill="#E879F9"/>
    <rect x="520" y="445" width="24" height="4" fill="#FACC15"/>
    <rect x="1360" y="395" width="118" height="3" fill="#00F5FF"/>
    <rect x="1395" y="425" width="46" height="4" fill="#E879F9"/>
    <rect x="1635" y="455" width="115" height="3" fill="#FACC15"/>
    <rect x="220" y="510" width="18" height="3" fill="#22C55E"/>
    <rect x="1245" y="530" width="30" height="3" fill="#00F5FF"/>
  </g>
  <rect x="0" y="709" width="1920" height="2.5" fill="url(#cpHorizon)"/>
</svg>`;
const SVG_ORGANIC_BIOPHILIC_GROVE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080">
  <defs>
    <linearGradient id="bioBase" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#F7F4EC"/>
      <stop offset="52%" stop-color="#F5F1E8"/>
      <stop offset="100%" stop-color="#ECE5D5"/>
    </linearGradient>
    <radialGradient id="bioLeaf" cx="18%" cy="22%" r="48%">
      <stop offset="0%" stop-color="#D4E4C1" stop-opacity="0.72"/>
      <stop offset="62%" stop-color="#8FBC8F" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="#F5F1E8" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="bioMoss" cx="84%" cy="24%" r="46%">
      <stop offset="0%" stop-color="#8FBC8F" stop-opacity="0.34"/>
      <stop offset="58%" stop-color="#D4E4C1" stop-opacity="0.26"/>
      <stop offset="100%" stop-color="#F5F1E8" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="bioSand" cx="62%" cy="84%" r="54%">
      <stop offset="0%" stop-color="#C8B89E" stop-opacity="0.42"/>
      <stop offset="60%" stop-color="#E8E0D0" stop-opacity="0.30"/>
      <stop offset="100%" stop-color="#F5F1E8" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1920" height="1080" fill="url(#bioBase)"/>
  <rect width="1920" height="1080" fill="url(#bioLeaf)"/>
  <rect width="1920" height="1080" fill="url(#bioMoss)"/>
  <rect width="1920" height="1080" fill="url(#bioSand)"/>
  <!-- Flowing Organic Hills -->
  <path d="M-120,760 C280,580 580,820 1040,660 C1420,530 1680,620 2040,490 L2040,1140 L-120,1140 Z" fill="#E8E0D0" fill-opacity="0.58"/>
  <path d="M-120,860 C340,720 720,930 1180,790 C1520,690 1760,760 2040,670 L2040,1140 L-120,1140 Z" fill="#D4E4C1" fill-opacity="0.46"/>
  <!-- Soft Botanical Leaf & Pebble Accents -->
  <path d="M1610,130 C1740,110 1835,195 1820,310 C1695,335 1600,255 1610,130 Z" fill="#8FBC8F" fill-opacity="0.20"/>
  <path d="M1620,140 C1705,205 1760,255 1812,302" stroke="#5D6B4D" stroke-opacity="0.18" stroke-width="3" fill="none" stroke-linecap="round"/>
  <path d="M110,720 C220,690 315,765 295,880 C180,905 95,830 110,720 Z" fill="#5D6B4D" fill-opacity="0.11"/>
  <circle cx="380" cy="210" r="145" fill="#FFFFFF" fill-opacity="0.28"/>
</svg>`;
const BUILTIN_WALLPAPERS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "assets", "wallpapers");
function toDataUri(buf, mime) {
  return `data:${mime};base64,${buf.toString("base64")}`;
}
function listWallpapers(customDir = getCustomWallpapersDir()) {
  const cyberpunkJpgPath = join(BUILTIN_WALLPAPERS_DIR, "cyberpunk-neon-city.jpg");
  const cyberpunkEntry = existsSync(cyberpunkJpgPath) ? {
    id: "cyberpunk-neon-city",
    name: "\u8D5B\u535A\u591C\u57CE \xB7 \u6DF1\u8272",
    tone: "dark",
    builtin: true,
    kind: "file",
    filePath: cyberpunkJpgPath,
    mime: "image/jpeg"
  } : {
    id: "cyberpunk-neon-city",
    name: "\u8D5B\u535A\u591C\u57CE \xB7 \u6DF1\u8272",
    tone: "dark",
    builtin: true,
    kind: "svg",
    dataUri: toDataUri(Buffer.from(SVG_CYBERPUNK_NEON_CITY, "utf8"), "image/svg+xml")
  };
  const list = [
    { id: "none", name: "\u7EAF\u51C0\u65E0\u58C1\u7EB8", tone: "both", builtin: true, kind: "none" },
    {
      id: "deep-ocean-glass",
      name: "\u6DF1\u6D77\u6D41\u5149 \xB7 \u6DF1\u8272",
      tone: "dark",
      builtin: true,
      kind: "svg",
      dataUri: toDataUri(Buffer.from(SVG_DEEP_OCEAN_GLASS, "utf8"), "image/svg+xml")
    },
    {
      id: "liquid-prism-light",
      name: "\u6DB2\u6001\u68F1\u955C \xB7 \u6D45\u8272",
      tone: "light",
      builtin: true,
      kind: "svg",
      dataUri: toDataUri(Buffer.from(SVG_LIQUID_PRISM_LIGHT, "utf8"), "image/svg+xml")
    },
    {
      id: "sakura-mist-light",
      name: "\u6668\u66E6\u4E91\u971E \xB7 \u6D45\u8272",
      tone: "light",
      builtin: true,
      kind: "svg",
      dataUri: toDataUri(Buffer.from(SVG_SAKURA_MIST_LIGHT, "utf8"), "image/svg+xml")
    },
    {
      id: "gemini-aurora",
      name: "Gemini \u661F\u4E91 \xB7 \u6DF1\u8272",
      tone: "dark",
      builtin: true,
      kind: "svg",
      dataUri: toDataUri(Buffer.from(SVG_GEMINI_AURORA, "utf8"), "image/svg+xml")
    },
    {
      id: "midnight-grid",
      name: "\u5348\u591C\u6781\u5BA2 \xB7 \u6DF1\u8272",
      tone: "dark",
      builtin: true,
      kind: "svg",
      dataUri: toDataUri(Buffer.from(SVG_MIDNIGHT_GRID, "utf8"), "image/svg+xml")
    },
    cyberpunkEntry,
    {
      id: "organic-biophilic-grove",
      name: "\u68EE\u5C7F\u6696\u6797 \xB7 \u6D45\u8272",
      tone: "light",
      builtin: true,
      kind: "svg",
      dataUri: toDataUri(Buffer.from(SVG_ORGANIC_BIOPHILIC_GROVE, "utf8"), "image/svg+xml")
    }
  ];
  if (existsSync(customDir)) {
    for (const file of readdirSync(customDir).sort()) {
      const ext = extname(file).toLowerCase();
      const mime = MIME_BY_EXT[ext];
      if (!mime) continue;
      list.push({
        id: `custom:${file}`,
        name: file.replace(/\.[^.]+$/, ""),
        tone: "custom",
        builtin: false,
        kind: "file",
        filePath: join(customDir, file),
        mime
      });
    }
  }
  return list;
}
const _dataUriCache = /* @__PURE__ */ new Map();
function resolveWallpaperDataUri(wallpaperId, customDir = getCustomWallpapersDir()) {
  if (!wallpaperId || wallpaperId === "none") return "";
  const all = listWallpapers(customDir);
  const found = all.find((w) => w.id === wallpaperId);
  if (!found) return "";
  if (found.kind === "svg") return found.dataUri;
  if (found.kind === "file" && found.filePath && existsSync(found.filePath)) {
    const cached = _dataUriCache.get(found.filePath);
    if (cached) return cached;
    const uri = toDataUri(readFileSync(found.filePath), found.mime || "image/jpeg");
    _dataUriCache.set(found.filePath, uri);
    return uri;
  }
  return "";
}
function saveCustomWallpaper(filename, base64Data, customDir = getCustomWallpapersDir()) {
  const safeBase = String(filename || "wallpaper.jpg").replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]+/g, "_").slice(0, 64);
  const ext = extname(safeBase).toLowerCase();
  if (!MIME_BY_EXT[ext]) throw new Error("\u4EC5\u652F\u6301 jpg / png / webp / gif / svg \u56FE\u7247\u683C\u5F0F");
  const raw = String(base64Data || "").replace(/^data:[^;]+;base64,/, "");
  const buf = Buffer.from(raw, "base64");
  if (buf.length === 0 || buf.length > 18 * 1024 * 1024) {
    throw new Error("\u58C1\u7EB8\u56FE\u7247\u65E0\u6548\u6216\u8D85\u8FC7 18 MB \u5927\u5C0F\u9650\u5236");
  }
  mkdirSync(customDir, { recursive: true });
  const target = join(customDir, safeBase);
  writeFileSync(target, buf);
  _dataUriCache.delete(target);
  return `custom:${safeBase}`;
}
function importWallpaperFromLocalPath(localPath, customDir = getCustomWallpapersDir(), home = homedir()) {
  let cleaned = String(localPath || "").trim().replace(/^["']|["']$/g, "");
  if (/^file:\//i.test(cleaned)) {
    let rest = cleaned.replace(/[?#].*$/, "").replace(/^file:\/\/(?:localhost)?/i, "").replace(/^file:/i, "");
    try {
      rest = decodeURIComponent(rest);
    } catch {
    }
    if (/^\/[A-Za-z]:/.test(rest)) rest = rest.slice(1);
    cleaned = rest;
  }
  if (cleaned === "~" || cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    cleaned = join(home, cleaned.slice(2));
  }
  if (cleaned && !existsSync(cleaned) && /\\[\s()[\]']/.test(cleaned)) {
    const unescaped = cleaned.replace(/\\([\s()[\]'])/g, "$1");
    if (existsSync(unescaped)) cleaned = unescaped;
  }
  if (!cleaned || !existsSync(cleaned)) {
    throw new Error("\u627E\u4E0D\u5230\u8BE5\u56FE\u7247\u6587\u4EF6\uFF0C\u8BF7\u68C0\u67E5\u8DEF\u5F84");
  }
  const ext = extname(cleaned).toLowerCase();
  if (!MIME_BY_EXT[ext]) throw new Error("\u4EC5\u652F\u6301 jpg / png / webp / gif / svg \u56FE\u7247\u683C\u5F0F");
  const buf = readFileSync(cleaned);
  if (buf.length === 0 || buf.length > 18 * 1024 * 1024) {
    throw new Error("\u58C1\u7EB8\u56FE\u7247\u65E0\u6548\u6216\u8D85\u8FC7 18 MB \u5927\u5C0F\u9650\u5236");
  }
  const safeBase = basename(cleaned).replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]+/g, "_").slice(0, 64);
  mkdirSync(customDir, { recursive: true });
  const target = join(customDir, safeBase);
  writeFileSync(target, buf);
  _dataUriCache.delete(target);
  return `custom:${safeBase}`;
}
function deleteCustomWallpaper(wallpaperId, customDir = getCustomWallpapersDir()) {
  if (!wallpaperId?.startsWith("custom:")) return false;
  const fname = wallpaperId.slice("custom:".length);
  if (!fname || fname.includes("/") || fname.includes("\\") || fname.includes("..")) return false;
  const target = join(customDir, fname);
  if (existsSync(target)) {
    unlinkSync(target);
    _dataUriCache.delete(target);
    return true;
  }
  return false;
}
function getPresetPatch(presetId) {
  const found = PRESETS.find((p) => p.id === presetId);
  return found ? { ...found.patch, activePreset: found.id } : null;
}
function clamp(v, min, max, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}
function oneOf(val, allowed, fallback) {
  return allowed.includes(val) ? val : fallback;
}
function sanitizeSettings(raw) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const bool = (k, def) => typeof obj[k] === "boolean" ? obj[k] : def;
  const history = Array.isArray(obj.recentReveals) ? obj.recentReveals.filter((i) => i && typeof i.path === "string" && i.path).slice(0, MAX_HISTORY) : [];
  const legacyGlass = typeof obj.wallpaperGlass === "boolean" ? obj.wallpaperGlass : DEFAULT_SETTINGS.wallpaperGlass;
  const glassStyle = oneOf(
    obj.glassStyle,
    ["liquid", "frosted", "solid"],
    legacyGlass ? DEFAULT_SETTINGS.glassStyle : "solid"
  );
  let wpId = typeof obj.wallpaperId === "string" ? obj.wallpaperId : DEFAULT_SETTINGS.wallpaperId;
  if (wpId === "gta6" || wpId === "pixel-art-gameboy") wpId = DEFAULT_SETTINGS.wallpaperId;
  let preset = typeof obj.activePreset === "string" ? obj.activePreset : DEFAULT_SETTINGS.activePreset;
  if (preset === "gta-neon" || preset === "pixel-art-retro" || preset === "focus-minimal") preset = DEFAULT_SETTINGS.activePreset;
  return {
    onboardingCompleted: bool("onboardingCompleted", DEFAULT_SETTINGS.onboardingCompleted),
    onboardingVersion: Math.max(0, Math.round(clamp(obj.onboardingVersion, 0, 999, DEFAULT_SETTINGS.onboardingVersion))),
    lastSeenOfficialVersion: typeof obj.lastSeenOfficialVersion === "string" ? obj.lastSeenOfficialVersion.trim().slice(0, 40) : "",
    geminiModelPicker: bool("geminiModelPicker", DEFAULT_SETTINGS.geminiModelPicker),
    autoChinese: bool("autoChinese", DEFAULT_SETTINGS.autoChinese),
    uiLanguage: oneOf(obj.uiLanguage, ["auto", "zh-CN", "en"], DEFAULT_SETTINGS.uiLanguage),
    showContextCapsule: bool("showContextCapsule", DEFAULT_SETTINGS.showContextCapsule),
    showQuotaInFooter: bool("showQuotaInFooter", DEFAULT_SETTINGS.showQuotaInFooter),
    compactCapsule: oneOf(obj.compactCapsule, ["auto", "compact", "full"], DEFAULT_SETTINGS.compactCapsule),
    showSidebarMonitor: bool("showSidebarMonitor", DEFAULT_SETTINGS.showSidebarMonitor),
    monitorSinceMs: Math.max(0, Math.floor(Number(obj.monitorSinceMs) || 0)),
    showSidebarDock: bool("showSidebarDock", DEFAULT_SETTINGS.showSidebarDock),
    sidebarDockCollapsed: bool("sidebarDockCollapsed", DEFAULT_SETTINGS.sidebarDockCollapsed),
    contextCompactEnabled: bool("contextCompactEnabled", DEFAULT_SETTINGS.contextCompactEnabled),
    autoCompactEnabled: bool("autoCompactEnabled", DEFAULT_SETTINGS.autoCompactEnabled),
    autoCompactThreshold: Math.round(clamp(obj.autoCompactThreshold, 40, 95, DEFAULT_SETTINGS.autoCompactThreshold)),
    revealEnabled: bool("revealEnabled", DEFAULT_SETTINGS.revealEnabled),
    revealDetectCodePaths: bool("revealDetectCodePaths", DEFAULT_SETTINGS.revealDetectCodePaths),
    revealUseNativeMenu: bool("revealUseNativeMenu", DEFAULT_SETTINGS.revealUseNativeMenu),
    revealShowOpenFile: bool("revealShowOpenFile", DEFAULT_SETTINGS.revealShowOpenFile),
    revealShowCopyActions: bool("revealShowCopyActions", DEFAULT_SETTINGS.revealShowCopyActions),
    revealShowTerminal: bool("revealShowTerminal", DEFAULT_SETTINGS.revealShowTerminal),
    appearanceEnabled: bool("appearanceEnabled", DEFAULT_SETTINGS.appearanceEnabled),
    themeMode: oneOf(obj.themeMode, ["auto", "light", "dark"], DEFAULT_SETTINGS.themeMode),
    themeSkin: oneOf(obj.themeSkin, ["default", "cyberpunk", "organic-biophilic"], DEFAULT_SETTINGS.themeSkin),
    themeFont: oneOf(obj.themeFont, VALID_THEME_FONTS, DEFAULT_SETTINGS.themeFont),
    customFontFamily: sanitizeCustomFontFamily(obj.customFontFamily ?? DEFAULT_SETTINGS.customFontFamily),
    glassStyle,
    glassStrength: clamp(obj.glassStrength, 0.2, 1, DEFAULT_SETTINGS.glassStrength),
    readingSurface: bool("readingSurface", DEFAULT_SETTINGS.readingSurface),
    activePreset: preset,
    wallpaperId: wpId,
    wallpaperOpacity: clamp(obj.wallpaperOpacity, 0.1, 1, DEFAULT_SETTINGS.wallpaperOpacity),
    wallpaperBlur: clamp(obj.wallpaperBlur, 0, 24, DEFAULT_SETTINGS.wallpaperBlur),
    wallpaperScrim: clamp(obj.wallpaperScrim, 0, 0.92, DEFAULT_SETTINGS.wallpaperScrim),
    wallpaperGlass: glassStyle !== "solid",
    wallpaperFit: oneOf(obj.wallpaperFit, ["cover", "contain"], DEFAULT_SETTINGS.wallpaperFit),
    wallpaperPosition: oneOf(obj.wallpaperPosition, ["center", "top", "bottom"], DEFAULT_SETTINGS.wallpaperPosition),
    wallpaperBrightness: clamp(obj.wallpaperBrightness, 0.5, 1.35, DEFAULT_SETTINGS.wallpaperBrightness),
    wallpaperSaturation: clamp(obj.wallpaperSaturation, 0.6, 1.6, DEFAULT_SETTINGS.wallpaperSaturation),
    autoCheckUpdate: bool("autoCheckUpdate", DEFAULT_SETTINGS.autoCheckUpdate),
    noTunModuleEnabled: typeof obj.noTunModuleEnabled === "boolean" ? obj.noTunModuleEnabled : bool("noTunEnabled", DEFAULT_SETTINGS.noTunEnabled) ? true : DEFAULT_SETTINGS.noTunModuleEnabled,
    noTunEnabled: bool("noTunEnabled", DEFAULT_SETTINGS.noTunEnabled),
    noTunSource: oneOf(obj.noTunSource, ["auto", "manual"], DEFAULT_SETTINGS.noTunSource),
    noTunProxyUrl: typeof obj.noTunProxyUrl === "string" ? obj.noTunProxyUrl.trim().slice(0, 180) : DEFAULT_SETTINGS.noTunProxyUrl,
    noTunNoProxy: typeof obj.noTunNoProxy === "string" && obj.noTunNoProxy.trim() ? obj.noTunNoProxy.trim().slice(0, 400) : DEFAULT_SETTINGS.noTunNoProxy,
    noTunSyncShortcuts: bool("noTunSyncShortcuts", DEFAULT_SETTINGS.noTunSyncShortcuts),
    noTunStartMenuShortcut: bool("noTunStartMenuShortcut", DEFAULT_SETTINGS.noTunStartMenuShortcut),
    noTunSyncUserEnv: bool("noTunSyncUserEnv", DEFAULT_SETTINGS.noTunSyncUserEnv),
    noTunShortcutBootstrapped: bool("noTunShortcutBootstrapped", DEFAULT_SETTINGS.noTunShortcutBootstrapped),
    noTunNoticeDismissed: bool("noTunNoticeDismissed", DEFAULT_SETTINGS.noTunNoticeDismissed),
    officePreviewEnabled: bool("officePreviewEnabled", DEFAULT_SETTINGS.officePreviewEnabled),
    showLiveThoughtChain: bool("showLiveThoughtChain", DEFAULT_SETTINGS.showLiveThoughtChain),
    thoughtTranslateMode: oneOf(obj.thoughtTranslateMode, ["off", "machine", "ai"], DEFAULT_SETTINGS.thoughtTranslateMode),
    thoughtTranslateScope: oneOf(obj.thoughtTranslateScope, ["live", "native", "both"], DEFAULT_SETTINGS.thoughtTranslateScope),
    thoughtTranslateView: oneOf(obj.thoughtTranslateView, ["translated", "bilingual", "raw"], DEFAULT_SETTINGS.thoughtTranslateView),
    thoughtTranslateTargetLang: oneOf(obj.thoughtTranslateTargetLang, ["auto", "zh-CN", "zh-TW", "en", "ja", "ko"], DEFAULT_SETTINGS.thoughtTranslateTargetLang),
    thoughtTranslateMtProvider: oneOf(obj.thoughtTranslateMtProvider, ["auto", "bing", "google"], DEFAULT_SETTINGS.thoughtTranslateMtProvider),
    thoughtTranslateAiConnId: typeof obj.thoughtTranslateAiConnId === "string" ? obj.thoughtTranslateAiConnId.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 32) : DEFAULT_SETTINGS.thoughtTranslateAiConnId,
    thoughtTranslateAiBaseUrl: typeof obj.thoughtTranslateAiBaseUrl === "string" ? obj.thoughtTranslateAiBaseUrl.trim().slice(0, 240) : DEFAULT_SETTINGS.thoughtTranslateAiBaseUrl,
    thoughtTranslateAiModel: typeof obj.thoughtTranslateAiModel === "string" ? obj.thoughtTranslateAiModel.trim().slice(0, 96) : DEFAULT_SETTINGS.thoughtTranslateAiModel,
    thoughtTranslateAiStyle: oneOf(obj.thoughtTranslateAiStyle, ["faithful", "technical", "concise"], DEFAULT_SETTINGS.thoughtTranslateAiStyle),
    thoughtTranslateAiFallback: bool("thoughtTranslateAiFallback", DEFAULT_SETTINGS.thoughtTranslateAiFallback),
    thoughtTranslateAiDisableThinking: bool("thoughtTranslateAiDisableThinking", DEFAULT_SETTINGS.thoughtTranslateAiDisableThinking),
    thoughtTranslateStreamPolicy: oneOf(obj.thoughtTranslateStreamPolicy, ["hybrid", "realtime", "settled"], DEFAULT_SETTINGS.thoughtTranslateStreamPolicy),
    thoughtTranslateKeepAfterDone: bool("thoughtTranslateKeepAfterDone", DEFAULT_SETTINGS.thoughtTranslateKeepAfterDone),
    extSubagentEnabled: bool("extSubagentEnabled", DEFAULT_SETTINGS.extSubagentEnabled),
    extSubagentGlobalEnabled: bool("extSubagentGlobalEnabled", DEFAULT_SETTINGS.extSubagentGlobalEnabled),
    extSubagentBackend: oneOf(obj.extSubagentBackend, ["deepseek-harness", "codex-cli", "openai-api"], DEFAULT_SETTINGS.extSubagentBackend),
    extSubagentDshPath: typeof obj.extSubagentDshPath === "string" ? obj.extSubagentDshPath.trim().slice(0, 320) : DEFAULT_SETTINGS.extSubagentDshPath,
    extSubagentCodexPath: typeof obj.extSubagentCodexPath === "string" ? obj.extSubagentCodexPath.trim().slice(0, 320) : DEFAULT_SETTINGS.extSubagentCodexPath,
    extSubagentApiConnections: Array.isArray(obj.extSubagentApiConnections) ? obj.extSubagentApiConnections.filter((c) => c && typeof c === "object" && typeof c.id === "string" && typeof c.baseUrl === "string").slice(0, 12).map((c) => ({
      id: String(c.id).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28),
      name: String(c.name || c.id).trim().slice(0, 40),
      baseUrl: String(c.baseUrl).trim().slice(0, 240),
      wireApi: oneOf(c.wireApi, ["auto", "chat", "responses"], "auto"),
      reasoningEffort: oneOf(c.reasoningEffort, ["", "none", "minimal", "low", "medium", "high", "xhigh", "max"], ""),
      models: Array.isArray(c.models) ? c.models.slice(0, 120).map((m) => typeof m === "string" ? { id: m.trim().slice(0, 96), name: m.trim().slice(0, 96) } : {
        id: String(m?.id || "").trim().slice(0, 96),
        name: String(m?.name || m?.id || "").trim().slice(0, 96),
        ...Number.isInteger(Number(m?.contextTokens)) && Number(m.contextTokens) > 0 ? { contextTokens: Number(m.contextTokens) } : {}
      }).filter((m) => m.id) : [],
      enabled: c.enabled !== false
    })).filter((c) => c.id && c.baseUrl) : DEFAULT_SETTINGS.extSubagentApiConnections,
    extSubagentAuthMode: oneOf(obj.extSubagentAuthMode, ["desktop-models", "auto", "deepseek-account", "deepseek-official"], DEFAULT_SETTINGS.extSubagentAuthMode),
    extSubagentProvider: typeof obj.extSubagentProvider === "string" && /^[a-zA-Z0-9._-]{0,64}$/.test(obj.extSubagentProvider.trim()) && obj.extSubagentProvider.trim() !== "chatgpt-siwc" ? obj.extSubagentProvider.trim() : DEFAULT_SETTINGS.extSubagentProvider,
    extSubagentModel: typeof obj.extSubagentModel === "string" && /^[a-zA-Z0-9._:/-]{0,96}$/.test(obj.extSubagentModel.trim()) && String(obj.extSubagentProvider || "").trim() !== "chatgpt-siwc" ? obj.extSubagentModel.trim() : DEFAULT_SETTINGS.extSubagentModel,
    extSubagentReasoningEffort: oneOf(obj.extSubagentReasoningEffort, ["", "none", "minimal", "low", "medium", "high", "xhigh", "max"], DEFAULT_SETTINGS.extSubagentReasoningEffort),
    extSubagentRoutingPolicy: oneOf(obj.extSubagentRoutingPolicy, ["user-locked", "orchestrator-free", "orchestrator-any"], DEFAULT_SETTINGS.extSubagentRoutingPolicy),
    extSubagentAllowedModels: Array.isArray(obj.extSubagentAllowedModels) ? obj.extSubagentAllowedModels.filter((x) => typeof x === "string" && /^[a-zA-Z0-9._-]+::[a-zA-Z0-9._:/-]+$/.test(x.trim())).map((x) => x.trim()).slice(0, 60) : DEFAULT_SETTINGS.extSubagentAllowedModels,
    extSubagentRolePresets: Array.isArray(obj.extSubagentRolePresets) && obj.extSubagentRolePresets.length ? obj.extSubagentRolePresets.slice(0, 12) : DEFAULT_SETTINGS.extSubagentRolePresets,
    extSubagentPermissionMode: oneOf(obj.extSubagentPermissionMode, ["read-only", "workspace-write", "danger-full-access"], DEFAULT_SETTINGS.extSubagentPermissionMode),
    extSubagentOrchestrationMode: oneOf(obj.extSubagentOrchestrationMode, ["balanced", "aggressive", "manual", "smart-matrix"], DEFAULT_SETTINGS.extSubagentOrchestrationMode),
    extSubagentAutoReuseSession: bool("extSubagentAutoReuseSession", DEFAULT_SETTINGS.extSubagentAutoReuseSession),
    extSubagentWakeup: bool("extSubagentWakeup", DEFAULT_SETTINGS.extSubagentWakeup),
    extSubagentDshTransport: oneOf(obj.extSubagentDshTransport, ["auto", "acp", "headless"], DEFAULT_SETTINGS.extSubagentDshTransport),
    extSubagentCustomDirective: typeof obj.extSubagentCustomDirective === "string" ? obj.extSubagentCustomDirective.trim().slice(0, 400) : DEFAULT_SETTINGS.extSubagentCustomDirective,
    extSubagentTimeoutSec: Math.round(clamp(obj.extSubagentTimeoutSec, 0, MAX_SUBAGENT_TIMEOUT_SEC, DEFAULT_SETTINGS.extSubagentTimeoutSec)),
    extSubagentMaxConcurrent: Math.round(clamp(obj.extSubagentMaxConcurrent, 1, 16, DEFAULT_SETTINGS.extSubagentMaxConcurrent)),
    extSubagentCooldownSec: Math.round(clamp(obj.extSubagentCooldownSec, 0, 30, DEFAULT_SETTINGS.extSubagentCooldownSec)),
    extSubagentShowDrawer: bool("extSubagentShowDrawer", DEFAULT_SETTINGS.extSubagentShowDrawer),
    imBridgeEnabled: bool("imBridgeEnabled", DEFAULT_SETTINGS.imBridgeEnabled),
    imFeishuEnabled: bool("imFeishuEnabled", DEFAULT_SETTINGS.imFeishuEnabled),
    imFeishuAppId: typeof obj.imFeishuAppId === "string" ? obj.imFeishuAppId.trim().slice(0, 120) : DEFAULT_SETTINGS.imFeishuAppId,
    imFeishuDomain: oneOf(obj.imFeishuDomain, ["feishu", "lark"], DEFAULT_SETTINGS.imFeishuDomain),
    imWecomEnabled: bool("imWecomEnabled", DEFAULT_SETTINGS.imWecomEnabled),
    imWecomBotId: typeof obj.imWecomBotId === "string" ? obj.imWecomBotId.trim().slice(0, 120) : DEFAULT_SETTINGS.imWecomBotId,
    imWecomWsUrl: typeof obj.imWecomWsUrl === "string" && /^wss?:\/\//i.test(obj.imWecomWsUrl.trim()) ? obj.imWecomWsUrl.trim().slice(0, 240) : DEFAULT_SETTINGS.imWecomWsUrl,
    imWebhookEnabled: bool("imWebhookEnabled", DEFAULT_SETTINGS.imWebhookEnabled),
    imNotifyOnDone: bool("imNotifyOnDone", DEFAULT_SETTINGS.imNotifyOnDone),
    imNotifyOnApproval: bool("imNotifyOnApproval", DEFAULT_SETTINGS.imNotifyOnApproval),
    recentReveals: history
  };
}
function createSettingsStore(filePath = getSettingsFilePath()) {
  let cached = null;
  let cachedMtimeMs = -1;
  const existedAtStart = existsSync(filePath);
  const read = () => {
    let diskMtimeMs = -1;
    try {
      diskMtimeMs = statSync(filePath).mtimeMs;
    } catch {
    }
    if (cached && diskMtimeMs === cachedMtimeMs) return cached;
    try {
      cached = sanitizeSettings(JSON.parse(readFileSync(filePath, "utf8")));
      cachedMtimeMs = diskMtimeMs;
    } catch {
      cached = sanitizeSettings(DEFAULT_SETTINGS);
      cachedMtimeMs = -1;
    }
    return cached;
  };
  const write = (next) => {
    cached = sanitizeSettings(next);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(cached, null, 2) + "\n", "utf8");
    try {
      cachedMtimeMs = statSync(filePath).mtimeMs;
    } catch {
    }
    return cached;
  };
  const update = (patch) => write({ ...read(), ...patch && typeof patch === "object" ? patch : {} });
  const recordReveal = (entry) => {
    const cur = read();
    const filtered = cur.recentReveals.filter((x) => x.path !== entry.path);
    return write({ ...cur, recentReveals: [{ ...entry, at: Date.now() }, ...filtered].slice(0, MAX_HISTORY) });
  };
  const clearReveals = () => update({ recentReveals: [] });
  return { read, update, recordReveal, clearReveals, filePath, existedAtStart };
}
export {
  DEFAULT_SETTINGS,
  FONT_PRESETS,
  MAX_SUBAGENT_TIMEOUT_SEC,
  MODULES_CATALOG,
  MODULE_PROFILES,
  ONBOARDING_VERSION,
  PRESETS,
  VALID_THEME_FONTS,
  createSettingsStore,
  deleteCustomWallpaper,
  getConfigDir,
  getCustomWallpapersDir,
  getPresetPatch,
  getSettingsFilePath,
  importWallpaperFromLocalPath,
  listWallpapers,
  resolveEffectiveFontKey,
  resolveUiLanguage,
  resolveWallpaperDataUri,
  sanitizeCustomFontFamily,
  sanitizeSettings,
  saveCustomWallpaper
};
