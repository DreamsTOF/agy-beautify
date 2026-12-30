import { runLegacyUiScript } from 'virtual:legacy-ui-script';

// The legacy interaction layer (ui_script.mjs, ~4000 lines) is bundled as a real ES
// function by scripts/build-ui.mjs (virtual:legacy-ui-script) and mounted from a React
// effect after the shell commits its DOM. This keeps every existing panel/behavior
// working while the UI is migrated to React incrementally; panels can move to native
// React handlers later.
let mounted = false;

export function mountLegacyUiScript(): void {
  if (mounted) return;
  mounted = true;
  try {
    runLegacyUiScript();
  } catch (error) {
    console.error('[agy-beautify] failed to mount legacy UI script:', error);
  }
}
