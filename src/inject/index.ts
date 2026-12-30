// Browser-side entry bundled into a prebuilt IIFE string by scripts/build-inject.mjs.
// It wires the page runtime to the shared pure helpers and i18n dictionaries.
import { pageInstallBeautifyRuntime } from './page-runtime.js';
import {
  computeChatPopoverLayout,
  computeSubagentSidebarLayout,
  evaluateAutoCompactGuard,
  inspectQueuedItemIsCompact,
  isForeignThemeStyle,
} from './helpers.js';
import { ZH_ATTR_PATTERNS, ZH_EXACT, ZH_PATTERNS } from '../../sidecars/beautify_hub/i18n_dict.js';
import {
  ThoughtFragmentScheduler,
  assembleThoughtFragments,
  reasoningFragments,
} from '../../sidecars/beautify_hub/thought_fragments.js';
import {
  UI_EN_EXACT,
  UI_EN_PATTERNS,
  applyPluginDomLanguage,
  resolveUiLanguage,
  translatePluginUiText,
} from '../../sidecars/beautify_hub/ui_i18n.js';

export function installBeautifyRuntime(owner, hash, bindingName, initialSettings) {
  return pageInstallBeautifyRuntime(
    owner,
    hash,
    bindingName,
    ZH_EXACT,
    ZH_PATTERNS,
    ZH_ATTR_PATTERNS,
    initialSettings,
    inspectQueuedItemIsCompact,
    evaluateAutoCompactGuard,
    isForeignThemeStyle,
    computeChatPopoverLayout,
    computeSubagentSidebarLayout,
    UI_EN_EXACT,
    UI_EN_PATTERNS,
    resolveUiLanguage,
    translatePluginUiText,
    applyPluginDomLanguage,
    reasoningFragments,
    assembleThoughtFragments,
    ThoughtFragmentScheduler,
  );
}
