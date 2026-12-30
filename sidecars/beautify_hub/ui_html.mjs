export function createSidebarHtml() {
  return `<!doctype html>
<html lang="zh-CN" data-ui-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>AGY Beautify</title>
  <script src="/preload.js"></script>
  <style>
    /* Use --agy-* prefixed tokens so Antigravity preload.js shadcn variables (like --muted: rgba(255,255,255,0.05)) NEVER collide with text colors */
    :root,
    html[data-ui-theme="dark"] {
      color-scheme: dark;
      --agy-bg: #0b101d;
      --agy-card: #141c2f;
      --agy-card-alt: rgba(255, 255, 255, 0.06);
      --agy-select-bg: #111827;
      --agy-border: rgba(148, 163, 184, 0.24);
      --agy-text: #f8fafc;
      --agy-text-sub: #cbd5e1;
      --agy-text-muted: #9fb0c7;
      --agy-accent: #6366f1;
      --agy-accent-text: #ffffff;
      --agy-input-bg: rgba(15, 23, 42, 0.65);
      --agy-ok: #4ade80;
      --agy-warn: #fbbf24;
      --agy-err: #f87171;
    }
    html[data-ui-theme="light"] {
      color-scheme: light;
      --agy-bg: #f3f6fc;
      --agy-card: #ffffff;
      --agy-card-alt: #eef2f9;
      --agy-select-bg: #ffffff;
      --agy-border: rgba(15, 23, 42, 0.13);
      --agy-text: #0f172a;
      --agy-text-sub: #334155;
      --agy-text-muted: #475569;
      --agy-accent: #4f46e5;
      --agy-accent-text: #ffffff;
      --agy-input-bg: #ffffff;
      --agy-ok: #16a34a;
      --agy-warn: #d97706;
      --agy-err: #dc2626;
    }
    html[data-ui-skin="cyberpunk"] {
      color-scheme: dark;
      --agy-bg: #05060c;
      --agy-card: #0c0e1c;
      --agy-card-alt: rgba(0, 245, 255, 0.08);
      --agy-select-bg: #0a0c1a;
      --agy-border: rgba(0, 245, 255, 0.28);
      --agy-text: #eef6ff;
      --agy-text-sub: #d7c7ff;
      --agy-text-muted: #8ea6c8;
      --agy-accent: #d946ef;
      --agy-accent-text: #ffffff;
      --agy-input-bg: #070914;
      --agy-ok: #4ade80;
      --agy-warn: #facc15;
      --agy-err: #ff3366;
    }
    html[data-ui-skin="cyberpunk"] .card,
    html[data-ui-skin="cyberpunk"] .preset-card,
    html[data-ui-skin="cyberpunk"] .btn { border-radius: 6px; }
    html[data-ui-skin="organic-biophilic"] {
      color-scheme: light;
      --agy-bg: #f5f1e8;
      --agy-card: #fcf9f2;
      --agy-card-alt: #ebe3d2;
      --agy-select-bg: #fcf9f2;
      --agy-border: #d8ceba;
      --agy-text: #2c3623;
      --agy-text-sub: #465339;
      --agy-text-muted: #5d6b4d;
      --agy-accent: #5d6b4d;
      --agy-accent-text: #faf8f2;
      --agy-input-bg: #ffffff;
      --agy-ok: #3e6b3a;
      --agy-warn: #a66c1f;
      --agy-err: #b54534;
    }
    html[data-ui-skin="organic-biophilic"] .card { border-radius: 18px; }
    html[data-ui-skin="organic-biophilic"] .preset-card { border-radius: 14px; }
    * { box-sizing: border-box; }
    html, body {
      margin: 0 !important;
      padding: 0 !important;
      min-height: 100%;
      background: var(--agy-bg) !important;
      color: var(--agy-text) !important;
    }
    .app {
      min-height: 100vh;
      padding: 11px;
      font-family: var(--agy-font-body, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif);
      background: var(--agy-bg);
      color: var(--agy-text);
      font-size: 12.5px;
      line-height: 1.45;
    }
    .app button, .app input, .app select, .app textarea {
      font-family: inherit;
    }
    .brand-title, .card h3 {
      font-family: var(--agy-font-display, var(--agy-font-body, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif));
    }
    .font-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
    .font-pill {
      border: 1.5px solid var(--agy-border); background: var(--agy-card-alt); color: var(--agy-text);
      border-radius: 10px; padding: 7px 6px; text-align: center; cursor: pointer;
      font-size: 11.5px; font-weight: 600; transition: all .14s ease;
      display: flex; align-items: center; justify-content: center; gap: 4px; white-space: nowrap;
    }
    .font-pill:hover { border-color: rgba(99,102,241,0.58); transform: translateY(-1px); }
    .font-pill.active {
      border-color: var(--agy-accent);
      background: linear-gradient(135deg, rgba(37,99,235,0.22), rgba(124,58,237,0.24));
      color: var(--agy-text);
    }
    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 10px;
    }
    .brand { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .brand-icon {
      width: 26px; height: 26px; border-radius: 8px;
      background: linear-gradient(135deg, #2563eb, #7c3aed, #06b6d4);
      display: grid; place-items: center; color: #fff; font-weight: 700; font-size: 13px;
      box-shadow: 0 2px 10px rgba(79,70,229,0.28);
      flex-shrink: 0;
    }
    .brand-title { font-weight: 700; font-size: 13.5px; color: var(--agy-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .badge {
      font-size: 10.5px; font-weight: 600; padding: 2.5px 8px; border-radius: 999px;
      border: 1px solid var(--agy-border); background: var(--agy-card-alt);
      color: var(--agy-text-sub); white-space: nowrap;
    }
    .hdr-btn {
      font-size: 10.5px; font-weight: 600; padding: 3px 7px; border-radius: 7px;
      border: 1px solid var(--agy-border); background: var(--agy-card);
      color: var(--agy-text-sub); white-space: nowrap; cursor: pointer;
      transition: all .14s ease;
    }
    .hdr-btn:hover { border-color: var(--agy-accent); color: var(--agy-text); background: var(--agy-card-alt); }
    .hdr-btn:disabled { opacity: 0.65; cursor: wait; }
    .badge.upd-btn {
      cursor: pointer; border-color: rgba(99,102,241,0.38);
      background: rgba(99,102,241,0.12); color: var(--agy-text);
      transition: all .14s ease;
    }
    .badge.upd-btn:hover { border-color: var(--agy-accent); background: rgba(99,102,241,0.22); }
    .badge.upd-btn:disabled { opacity: 0.7; cursor: wait; }
    .badge.ok { color: var(--agy-ok); border-color: rgba(74,222,128,0.45); }
    .badge.warn { color: var(--agy-warn); border-color: rgba(251,191,36,0.45); }
    .badge.err { color: var(--agy-err); border-color: rgba(248,113,113,0.45); }
    .tabs {
      display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 2px;
      margin-bottom: 12px; padding: 3px; border-radius: 12px;
      background: var(--agy-card); border: 1px solid var(--agy-border);
    }
    .tab {
      border: 0; background: transparent; color: var(--agy-text-sub);
      padding: 6px 1px; border-radius: 9px; cursor: pointer;
      font-size: 10.5px; font-weight: 600; transition: all .14s ease;
      display: inline-flex; align-items: center; justify-content: center; gap: 2px; white-space: nowrap; min-width: 0;
    }
    .tab-dot {
      display: none; background: #ef4444; color: #fff;
      font-size: 8.5px; font-weight: 800; padding: 0 3.5px; border-radius: 999px; line-height: 1.35;
    }
    .tab-dot.show { display: inline-block; }
    .tab-dot.ok { background: #10b981; }
    .dsh-meta-box {
      padding: 8px 10px; border-radius: 10px; background: var(--agy-card-alt);
      border: 1px solid var(--agy-border); font-size: 11px; color: var(--agy-text-sub); line-height: 1.55;
    }
    .dsh-job {
      padding: 9px 10px; border-radius: 11px; margin-bottom: 8px;
      border: 1px solid var(--agy-border); background: var(--agy-card-alt);
    }
    .dsh-job.running { border-color: rgba(56,189,248,0.62); box-shadow: 0 0 0 1px rgba(56,189,248,0.18); }
    .dsh-job.error { border-color: rgba(248,113,113,0.52); }
    .dsh-job.completed { border-color: rgba(74,222,128,0.38); }
    .dsh-job-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-weight: 700; font-size: 11.5px; }
    .dsh-job-sub { font-size: 10.5px; color: var(--agy-text-muted); margin-top: 3px; word-break: break-word; }
    .dsh-log-box {
      margin-top: 6px; padding: 6px 8px; border-radius: 8px;
      background: var(--agy-input-bg); border: 1px solid var(--agy-border);
      font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 10.5px;
      max-height: 150px; overflow-y: auto; line-height: 1.45; white-space: pre-wrap; word-break: break-word;
    }
    .dsh-ev { margin-bottom: 3px; }
    .dsh-ev-kind { font-weight: 700; color: var(--agy-accent); margin-right: 4px; }
    .dsh-ev-err { color: var(--agy-err); }
    .dsh-final {
      margin-top: 6px; padding: 7px 9px; border-radius: 8px;
      background: var(--agy-card); border: 1px solid var(--agy-border);
      font-size: 11px; color: var(--agy-text); max-height: 160px; overflow-y: auto;
      white-space: pre-wrap; word-break: break-word; line-height: 1.45;
    }
    .dsh-select {
      width: 100%; border: 1px solid var(--agy-border); background: var(--agy-select-bg);
      color: var(--agy-text); border-radius: 9px; padding: 7px 9px; font-size: 11.5px;
      outline: none;
    }
    select option, select optgroup, .dsh-select option, .dsh-select optgroup {
      background-color: var(--agy-select-bg);
      color: var(--agy-text);
    }
    .dsh-select:focus { border-color: var(--agy-accent); }
    .dsh-role-row {
      display: grid; grid-template-columns: 96px 1fr; gap: 6px; align-items: center;
      margin-bottom: 6px;
    }
    .dsh-breaker {
      display: none; padding: 8px 10px; border-radius: 10px; margin-top: 8px;
      background: rgba(239,68,68,0.12); border: 1px solid rgba(248,113,113,0.48);
      font-size: 11px; color: var(--agy-text); line-height: 1.45;
    }
    .dsh-breaker.show { display: block; }
    .mod-item {
      display: flex; align-items: flex-start; gap: 8px;
      padding: 7px 9px; border-radius: 9px;
      border: 1px solid var(--agy-border); background: var(--agy-card-alt);
      cursor: pointer; margin-bottom: 5px;
    }
    .mod-group-title {
      font-size: 10.5px; font-weight: 700; color: var(--agy-text-muted);
      margin: 9px 0 4px; letter-spacing: 0.03em;
    }
    .mod-group-title:first-child { margin-top: 2px; }
    .mod-item.conflict { border-color: rgba(248,113,113,0.55); background: rgba(239,68,68,0.08); }
    .mod-item-main { flex: 1; min-width: 0; }
    .mod-item-top { display: flex; align-items: center; gap: 5px; font-weight: 600; font-size: 12px; color: var(--agy-text); flex-wrap: wrap; }
    .mod-cat {
      font-size: 9.5px; padding: 1px 6px; border-radius: 999px;
      background: var(--agy-card); border: 1px solid var(--agy-border); color: var(--agy-text-muted);
    }
    .cf-box {
      padding: 9px 10px; border-radius: 11px; margin-bottom: 7px;
      border: 1px solid var(--agy-border); background: var(--agy-card-alt);
    }
    .cf-box.active { border-color: rgba(248,113,113,0.55); background: rgba(239,68,68,0.09); }
    .cf-box.avoided { border-color: rgba(52,211,153,0.45); background: rgba(16,185,129,0.08); }
    .cf-tag {
      display: inline-block; font-size: 10px; font-weight: 700; padding: 1.5px 6px; border-radius: 999px;
    }
    .cf-tag.err { background: rgba(239,68,68,0.2); color: var(--agy-err); }
    .cf-tag.warn { background: rgba(245,158,11,0.2); color: var(--agy-warn); }
    .cf-tag.ok { background: rgba(16,185,129,0.2); color: var(--agy-ok); }
    .cf-tag.muted { background: var(--agy-card); color: var(--agy-text-muted); }
    .ev-mini {
      display: inline-block; font-size: 10px; padding: 1px 5px; border-radius: 5px;
      background: var(--agy-card); border: 1px solid var(--agy-border); color: var(--agy-text-muted);
      margin: 2px 3px 0 0; font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    }
    .mod-off-banner {
      display: none; align-items: center; justify-content: space-between; gap: 8px;
      padding: 9px 11px; border-radius: 11px; margin-bottom: 10px;
      background: rgba(245,158,11,0.12); border: 1px solid rgba(251,191,36,0.42);
      font-size: 11.5px; color: var(--agy-text);
    }
    .mod-off-banner.show { display: flex; }
    .tab:hover { color: var(--agy-text); background: var(--agy-card-alt); }
    .tab.active {
      background: linear-gradient(135deg, #2563eb, #7c3aed);
      color: #ffffff;
      box-shadow: 0 2px 10px rgba(79,70,229,0.28);
    }
    .panel { display: none; }
    .panel.active { display: block; }
    .card {
      background: var(--agy-card); border: 1px solid var(--agy-border);
      border-radius: 12px; padding: 11px 12px; margin-bottom: 9px;
      box-shadow: 0 2px 10px rgba(0,0,0,0.06);
    }
    .card h3 {
      margin: 0 0 8px; font-size: 12.5px; font-weight: 700;
      color: var(--agy-text); letter-spacing: 0.01em;
      display: flex; align-items: center; justify-content: space-between; gap: 6px;
    }
    .seg {
      display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px;
      padding: 3px; border-radius: 11px; background: var(--agy-card-alt); border: 1px solid var(--agy-border);
    }
    .seg button {
      border: 0; background: transparent; color: var(--agy-text-sub);
      padding: 7px 6px; border-radius: 8px; cursor: pointer;
      font-size: 12px; font-weight: 500; transition: all .14s ease;
    }
    .seg button:hover { color: var(--agy-text); background: rgba(99,102,241,0.12); }
    .seg button.active {
      background: linear-gradient(135deg, #2563eb, #7c3aed);
      color: #ffffff; font-weight: 600;
      box-shadow: 0 2px 10px rgba(79,70,229,0.3);
    }
    .preset-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; }
    .preset-card {
      border: 1.5px solid var(--agy-border); background: var(--agy-card-alt); color: var(--agy-text);
      border-radius: 11px; padding: 9px 10px; text-align: left; cursor: pointer;
      transition: all .15s ease;
    }
    .preset-card:hover { border-color: rgba(99,102,241,0.6); transform: translateY(-1px); }
    .preset-card.active {
      border-color: var(--agy-accent);
      background: linear-gradient(135deg, rgba(37,99,235,0.2), rgba(124,58,237,0.22));
    }
    .preset-top { display: flex; align-items: center; gap: 5px; font-weight: 600; font-size: 12px; color: var(--agy-text); }
    .preset-desc { font-size: 11px; color: var(--agy-text-muted); margin-top: 3px; line-height: 1.38; }
    .filter-pills { display: flex; gap: 5px; margin-bottom: 9px; flex-wrap: wrap; }
    .f-pill {
      border: 1px solid var(--agy-border); background: var(--agy-card-alt); color: var(--agy-text-sub);
      border-radius: 999px; padding: 4px 10px; font-size: 11.5px; font-weight: 500; cursor: pointer;
    }
    .f-pill:hover { color: var(--agy-text); border-color: rgba(99,102,241,0.5); }
    .f-pill.active {
      border-color: var(--agy-accent); color: #ffffff; font-weight: 600;
      background: linear-gradient(135deg, #2563eb, #7c3aed);
    }
    .dropzone {
      border: 1.5px dashed var(--agy-border); border-radius: 11px; padding: 11px;
      text-align: center; color: var(--agy-text-sub); font-size: 12px;
      margin-bottom: 9px; transition: all .15s ease; background: var(--agy-card-alt);
      cursor: pointer;
    }
    .dropzone b { color: var(--agy-text); }
    .dropzone:hover, .dropzone.dragover {
      border-color: var(--agy-accent); background: rgba(99,102,241,0.14); color: var(--agy-text);
    }
    .wp-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .wp-card {
      position: relative; border-radius: 11px; overflow: hidden;
      border: 2px solid var(--agy-border); cursor: pointer; background: var(--agy-card-alt);
      transition: border-color .15s ease, transform .15s ease;
    }
    .wp-card:hover { transform: translateY(-1px); border-color: rgba(99,102,241,0.55); }
    .wp-card.active { border-color: #38bdf8; box-shadow: 0 0 0 1px #38bdf8; }
    .wp-thumb {
      height: 76px; width: 100%; background-size: cover; background-position: center;
      display: grid; place-items: center; color: var(--agy-text-sub); font-size: 11.5px; position: relative;
    }
    .wp-tone {
      position: absolute; top: 5px; left: 5px;
      padding: 2px 7px; border-radius: 999px; font-size: 10px; font-weight: 600;
      background: rgba(15,23,42,0.72); color: #f8fafc; backdrop-filter: blur(8px);
    }
    .wp-name {
      padding: 6px 8px; font-size: 11.5px; font-weight: 600; color: var(--agy-text);
      display: flex; align-items: center; justify-content: space-between; gap: 4px;
    }
    .wp-name span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .wp-del {
      border: 0; background: transparent; color: var(--agy-text-muted);
      cursor: pointer; padding: 0 3px; font-size: 12px;
    }
    .wp-del:hover { color: var(--agy-err); }
    details.advanced {
      border-top: 1px solid var(--agy-border); margin-top: 9px; padding-top: 8px;
    }
    details.advanced summary {
      cursor: pointer; font-size: 11.5px; font-weight: 600; color: var(--agy-text-sub);
      list-style: none; display: flex; align-items: center; justify-content: space-between; gap: 6px;
    }
    details.advanced summary::-webkit-details-marker { display: none; }
    details.advanced summary:hover { color: var(--agy-text); }
    details.advanced summary::after { content: '▸'; font-size: 11px; color: var(--agy-text-muted); flex-shrink: 0; }
    details.advanced[open] summary::after { content: '▾'; color: var(--agy-text-muted); }
    .gauge-row { display: flex; align-items: center; gap: 12px; }
    .gauge-meta { flex: 1; min-width: 0; }
    .big-num { font-size: 18px; font-weight: 700; color: var(--agy-text); }
    .sub-txt { font-size: 11.5px; color: var(--agy-text-muted); }
    .stats-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-top: 8px; }
    .stat-box {
      padding: 8px 10px; border-radius: 10px;
      background: var(--agy-card-alt); border: 1px solid var(--agy-border);
    }
    .stat-label { font-size: 11px; color: var(--agy-text-muted); }
    .stat-val { font-size: 14px; font-weight: 700; margin-top: 2px; color: var(--agy-text); }
    .bar-row { margin-top: 6px; }
    .bar-head { display: flex; justify-content: space-between; font-size: 11.5px; margin-bottom: 3px; color: var(--agy-text-sub); }
    .bar-track { height: 6px; border-radius: 999px; background: var(--agy-card-alt); overflow: hidden; border: 1px solid var(--agy-border); }
    .bar-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, #2563eb, #7c3aed, #06b6d4); }
    .daily-chart { display: flex; align-items: flex-end; gap: 3px; height: 74px; padding: 6px 2px 0; }
    .d-col { flex: 1; display: flex; flex-direction: column; align-items: center; height: 100%; justify-content: flex-end; }
    .d-bar { width: 100%; min-height: 3px; border-radius: 3px 3px 0 0; background: linear-gradient(180deg, #38bdf8, #6366f1); }
    .d-lbl { font-size: 9.5px; color: var(--agy-text-muted); margin-top: 3px; }
    .slider-row { margin: 9px 0; }
    .slider-head { display: flex; justify-content: space-between; font-size: 12px; margin-bottom: 3px; color: var(--agy-text-sub); }
    input[type="range"] { width: 100%; accent-color: var(--agy-accent); cursor: pointer; }
    .toggle-row {
      display: flex; align-items: center; justify-content: space-between;
      gap: 10px; padding: 8px 0;
    }
    .toggle-row + .toggle-row { border-top: 1px solid var(--agy-border); }
    .toggle-title { font-weight: 600; color: var(--agy-text); font-size: 12.5px; }
    .toggle-sub { font-size: 11px; color: var(--agy-text-muted); margin-top: 1px; }
    input[type="checkbox"] { width: 16px; height: 16px; accent-color: var(--agy-accent); cursor: pointer; flex-shrink: 0; }
    .row-actions { display: flex; gap: 6px; margin-top: 7px; }
    input[type="text"], input[type="password"] {
      flex: 1; min-width: 0; padding: 7px 10px; border-radius: 8px;
      border: 1px solid var(--agy-border); background: var(--agy-input-bg);
      color: var(--agy-text); font-size: 12px; outline: none;
    }
    input[type="text"]:focus, input[type="password"]:focus { border-color: var(--agy-accent); }
    input[type="text"]::placeholder, input[type="password"]::placeholder { color: var(--agy-text-muted); }
    .btn {
      display: inline-flex; align-items: center; justify-content: center;
      border: 1px solid var(--agy-border); background: var(--agy-card-alt); color: var(--agy-text);
      border-radius: 8px; padding: 6px 11px; font-size: 11.5px; font-weight: 600;
      cursor: pointer; white-space: nowrap; text-decoration: none;
    }
    .btn:hover { border-color: rgba(99,102,241,0.55); }
    .btn.primary {
      background: linear-gradient(135deg, #2563eb, #7c3aed);
      border-color: transparent; color: #ffffff;
      box-shadow: 0 2px 10px rgba(79,70,229,0.28);
    }
    .preview-strip {
      margin-top: 8px; padding: 10px 12px; border-radius: 15px;
      border: 1px solid rgba(139,92,246,0.38);
      background: linear-gradient(135deg, rgba(37,99,235,0.16), rgba(124,58,237,0.16));
      color: var(--agy-text);
    }
    .preview-bar {
      height: 18px; border-radius: 999px; margin-top: 7px; position: relative;
      background: linear-gradient(90deg, #2563eb, #4f46e5, #7c3aed);
    }
    .preview-thumb {
      position: absolute; right: 2px; top: 2px; width: 14px; height: 14px;
      border-radius: 50%; background: #fff; box-shadow: 0 1px 4px rgba(0,0,0,0.3);
    }
    .hist-item {
      display: flex; align-items: center; justify-content: space-between;
      gap: 6px; padding: 7px 0; border-top: 1px solid var(--agy-border);
    }
    .hist-item:first-child { border-top: 0; padding-top: 0; }
    .hist-main { min-width: 0; flex: 1; }
    .hist-name { font-size: 12px; color: var(--agy-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .hist-dir { font-size: 10.5px; color: var(--agy-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .muted { color: var(--agy-text-muted); font-weight: 500; }
    .attr-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; margin-bottom: 8px; }
    .attr-box {
      padding: 8px 9px; border-radius: 10px; background: var(--agy-card-alt);
      border: 1px solid var(--agy-border); font-size: 11px; line-height: 1.45;
    }
    .attr-box.main { border-color: rgba(99,102,241,0.42); }
    .attr-box.dsh { border-color: rgba(52,211,153,0.42); }
    .attr-title { font-weight: 700; font-size: 11.5px; color: var(--agy-text); margin-bottom: 4px; display: flex; align-items: center; justify-content: space-between; gap: 4px; }
    .attr-num { font-size: 14px; font-weight: 700; color: var(--agy-text); }
    .attr-sub { font-size: 10.2px; color: var(--agy-text-sub); margin-top: 2px; }
    .attr-chips { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 5px; }
    .attr-chip {
      font-size: 10px; padding: 1.5px 6px; border-radius: 999px;
      background: rgba(148,163,184,0.14); color: var(--agy-text-sub); border: 1px solid var(--agy-border);
    }
    .attr-bar-wrap { height: 7px; border-radius: 999px; overflow: hidden; display: flex; background: rgba(148,163,184,0.2); margin: 6px 0 4px; }
    .attr-bar-main { background: linear-gradient(90deg, #6366f1, #8b5cf6); height: 100%; transition: width .2s; }
    .attr-bar-dsh { background: linear-gradient(90deg, #10b981, #34d399); height: 100%; transition: width .2s; }
    .attr-tl { max-height: 220px; overflow-y: auto; display: flex; flex-direction: column; gap: 5px; margin-top: 6px; }
    .attr-item {
      padding: 6px 8px; border-radius: 8px; background: var(--agy-card-alt);
      border-left: 3px solid #6366f1; font-size: 10.8px; line-height: 1.4;
    }
    .attr-item.actor-dsh { border-left-color: #10b981; background: rgba(16,185,129,0.08); }
    .attr-item.actor-user { border-left-color: #38bdf8; background: rgba(56,189,248,0.08); }
    .attr-item-h { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-weight: 600; color: var(--agy-text); }
    .attr-item-d { font-size: 10.2px; color: var(--agy-text-sub); margin-top: 2px; word-break: break-word; }
    .ab-table { width: 100%; border-collapse: collapse; font-size: 10.8px; margin-top: 8px; }
    .ab-table th, .ab-table td { padding: 5px 6px; border-bottom: 1px solid var(--agy-border); text-align: right; }
    .ab-table th:first-child, .ab-table td:first-child { text-align: left; }
    .ab-table th { color: var(--agy-text-muted); font-weight: 600; font-size: 10.2px; }
    .ab-good { color: #34d399; font-weight: 700; }
    .ab-warn { color: #fbbf24; font-weight: 700; }
    .recipe-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; margin-top: 6px; }
    .recipe-btn {
      border: 1px solid var(--agy-border); background: var(--agy-card-alt); color: var(--agy-text);
      border-radius: 9px; padding: 7px 6px; font-size: 11px; font-weight: 600; cursor: pointer;
      text-align: center; transition: all .14s ease; font-family: inherit;
    }
    .recipe-btn:hover { border-color: var(--agy-accent); background: rgba(99,102,241,0.12); }
    .pair-box {
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
      padding: 10px 12px; border-radius: 10px; margin-top: 8px;
      background: rgba(99,102,241,0.11); border: 1px solid rgba(99,102,241,0.34);
    }
    .pair-code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 20px; font-weight: 800; letter-spacing: 3px; color: var(--agy-text);
    }
    .im-log-box {
      max-height: 150px; overflow-y: auto; padding: 7px 8px; border-radius: 8px;
      background: rgba(0,0,0,0.22); border: 1px solid var(--agy-border);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 10.2px; line-height: 1.45; color: var(--agy-text-sub);
    }
    .qr-btn-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; margin: 9px 0 8px; }
    .qr-cta-btn {
      display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px;
      padding: 10px 8px; border-radius: 11px; border: 1px solid rgba(99,102,241,0.45);
      background: linear-gradient(135deg, rgba(37,99,235,0.22), rgba(124,58,237,0.24));
      color: var(--agy-text); cursor: pointer; font-family: inherit; transition: all .15s ease;
    }
    .qr-cta-btn:hover { transform: translateY(-1px); border-color: var(--agy-accent); box-shadow: 0 4px 14px rgba(79,70,229,0.28); }
    .qr-cta-btn.wecom {
      border-color: rgba(16,185,129,0.45);
      background: linear-gradient(135deg, rgba(16,185,129,0.18), rgba(6,182,212,0.20));
    }
    .qr-cta-btn.wecom:hover { border-color: #10b981; box-shadow: 0 4px 14px rgba(16,185,129,0.25); }
    .qr-cta-title { font-size: 12px; font-weight: 700; }
    .qr-cta-sub { font-size: 10px; color: var(--agy-text-sub); }
    .qr-status-row { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-bottom: 8px; }
    .qr-status-pill {
      display: flex; align-items: center; justify-content: space-between; gap: 5px;
      padding: 6px 8px; border-radius: 9px; background: var(--agy-card-alt);
      border: 1px solid var(--agy-border); font-size: 11px;
    }
    .qr-stage {
      display: none; flex-direction: column; align-items: center; text-align: center;
      padding: 12px; margin: 8px 0; border-radius: 12px;
      background: rgba(99,102,241,0.09); border: 1px solid rgba(99,102,241,0.34);
    }
    .qr-stage.show { display: flex; }
    .qr-stage.ok { background: rgba(16,185,129,0.10); border-color: rgba(52,211,153,0.42); }
    .qr-stage.err { background: rgba(239,68,68,0.10); border-color: rgba(248,113,113,0.42); }
    .qr-frame {
      background: #ffffff; padding: 8px; border-radius: 12px;
      box-shadow: 0 6px 20px rgba(0,0,0,0.26); margin: 8px 0;
      display: inline-flex; align-items: center; justify-content: center;
    }
    .qr-frame svg { display: block; border-radius: 4px; }
    .wx-thread { display: flex; flex-direction: column; gap: 14px; margin-top: 8px; }
    .wx-turn { display: flex; flex-direction: column; gap: 10px; }
    .wx-time-div { text-align: center; font-size: 10px; color: var(--agy-text-muted); opacity: .72; font-variant-numeric: tabular-nums; }
    .wx-eng { display: inline-flex; align-items: center; padding: 1px 6px; border-radius: 999px; font-size: 9.8px; font-weight: 600; }
    .wx-eng.codex { background: rgba(16,185,129,0.14); color: var(--agy-ok); }
    .wx-eng.dsh { background: rgba(99,102,241,0.15); color: #818cf8; }
    .wx-eng.api { background: rgba(245,158,11,0.15); color: var(--agy-warn); }
    .wx-row { display: flex; align-items: flex-start; gap: 8px; }
    .wx-row.out { justify-content: flex-end; }
    .wx-row.in { justify-content: flex-start; }
    .wx-avatar { width: 24px; height: 24px; border-radius: 50%; flex-shrink: 0; margin-top: 2px; display: grid; place-items: center; font-size: 10.5px; font-weight: 700; }
    .wx-avatar.out { background: rgba(99,102,241,0.18); color: var(--agy-text); }
    .wx-avatar.in.codex { background: rgba(16,185,129,0.16); color: var(--agy-ok); }
    .wx-avatar.in.dsh { background: rgba(99,102,241,0.16); color: #818cf8; }
    .wx-avatar.in.api { background: rgba(245,158,11,0.16); color: var(--agy-warn); }
    .wx-col { display: flex; flex-direction: column; min-width: 0; }
    .wx-col.out { align-items: flex-end; max-width: 86%; }
    .wx-col.in { align-items: flex-start; flex: 1; max-width: 88%; }
    .wx-sender { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; font-size: 10.5px; color: var(--agy-text-muted); margin-bottom: 4px; }
    .wx-sender.out { justify-content: flex-end; }
    .wx-sender-name { font-weight: 600; color: var(--agy-text); font-size: 11px; }
    .wx-bubble { border-radius: 13px; font-size: 11.5px; line-height: 1.56; word-break: break-word; max-width: 100%; border: 1px solid var(--agy-border); overflow: hidden; }
    .wx-bubble.out { padding: 8px 11px; background: rgba(99,102,241,0.16); border-color: rgba(129,140,248,0.28); border-top-right-radius: 4px; color: var(--agy-text); }
    .wx-bubble.in { background: var(--agy-card-alt); border-top-left-radius: 4px; width: 100%; color: var(--agy-text); }
    .wx-bubble.in.err { border-color: rgba(248,113,113,0.45); color: var(--agy-err); }
    .wx-task-txt { white-space: pre-wrap; }
    .wx-steps { width: 100%; border-bottom: 1px solid var(--agy-border); background: rgba(0,0,0,0.12); font-size: 10.5px; }
    .wx-steps summary { padding: 6px 10px; cursor: pointer; font-weight: 500; color: var(--agy-text-muted); user-select: none; }
    .wx-steps-list { padding: 5px 10px 7px; display: flex; flex-direction: column; gap: 3px; max-height: 130px; overflow-y: auto; }
    .wx-step { display: flex; align-items: baseline; gap: 6px; font-size: 10.2px; line-height: 1.4; padding-left: 7px; border-left: 1.5px solid var(--agy-border); word-break: break-word; }
    .wx-step-k { flex-shrink: 0; font-size: 9.8px; font-weight: 600; color: var(--agy-text-muted); min-width: 24px; }
    .wx-md-wrap { padding: 9px 11px; }
    .wx-md p { margin: 0 0 5px; }
    .wx-md p:last-child { margin-bottom: 0; }
    .wx-md pre { margin: 5px 0; padding: 7px 9px; border-radius: 7px; overflow-x: auto; background: var(--agy-input-bg); border: 1px solid var(--agy-border); font-size: 10.2px; }
    .wx-md code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 10.4px; }
    .wx-foot-in { width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-top: 4px; font-size: 10px; color: var(--agy-text-muted); }
    .wx-acts { display: flex; gap: 10px; align-items: center; }
    .wx-act-link { border: 0; background: transparent; color: var(--agy-text-muted); padding: 0; font-size: 10.5px; font-weight: 500; cursor: pointer; font-family: inherit; }
    .wx-act-link:hover { color: var(--agy-text); }
    .wx-act-link.danger { color: var(--agy-err); }
    .wx-expand-btn { margin-top: 5px; border: 0; background: transparent; color: var(--agy-accent); font-size: 10.5px; font-weight: 600; padding: 0; cursor: pointer; font-family: inherit; }
  </style>
</head>
<body>
  <div id="root"></div>
  <script src="/app.js"></script>
</body>
</html>`;
}
