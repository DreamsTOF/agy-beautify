// 1:1 migration from sidecars/beautify_hub/injector.mjs (page/host shared pure helpers); remove incrementally
export function inspectQueuedItemIsCompact(item) {
  if (!item) return false;
  if (typeof item === 'string') return /^\s*\/compact(?:\s|$)/i.test(item);
  if (typeof item !== 'object') return false;
  try {
    const step = item.step && typeof item.step === 'object' ? item.step : item;
    if (typeof step.userResponse === 'string' && /^\s*\/compact(?:\s|$)/i.test(step.userResponse)) {
      return true;
    }
    if (typeof step.text === 'string' && /^\s*\/compact(?:\s|$)/i.test(step.text)) {
      return true;
    }
    const items = Array.isArray(step.items) ? step.items : [];
    for (const entry of items) {
      if (!entry || typeof entry !== 'object') continue;
      const ch = entry.chunk && typeof entry.chunk === 'object' ? entry.chunk : entry;
      if (ch.case === 'text' && typeof ch.value === 'string' && /^\s*\/compact(?:\s|$)/i.test(ch.value)) {
        return true;
      }
      if (ch.case === 'item' && ch.value && typeof ch.value === 'object') {
        const sc = ch.value.scopeItem;
        if (sc && sc.case === 'slashCommand') {
          const name = String(sc.value?.info?.name || sc.value?.name || '').trim().toLowerCase();
          if (name === 'compact') return true;
        }
      }
    }
  } catch {}
  return false;
}

export function evaluateAutoCompactGuard({
  threshold = 80,
  context = null,
  control = null,
  prevRecord = null,
  activeConversationId = '',
  now = Date.now(),
} = {}) {
  if (!control || control.isRunning) return { allow: false, reason: 'agent-running' };
  if (control.hasQueuedCompact) return { allow: false, reason: 'queued-compact-exists' };
  if (Number(control.queuedCount || 0) > 0) return { allow: false, reason: 'queued-messages-pending' };
  if (control.hasActiveBackgroundWork) return { allow: false, reason: 'background-work-active' };
  if (!context || typeof context !== 'object') return { allow: false, reason: 'no-context' };
  if (activeConversationId && context.conversationId && activeConversationId !== context.conversationId) {
    return { allow: false, reason: 'conversation-mismatch' };
  }
  if (context.hasPendingCompact) return { allow: false, reason: 'pending-compact-step' };
  if (context.activity?.running) return { allow: false, reason: 'telemetry-step-running' };
  if (context.compacted) return { allow: false, reason: 'already-compacted' };

  const pct = Number(context.contextPct || 0);
  if (pct <= Number(threshold ?? 80)) return { allow: false, reason: 'below-threshold' };

  if (prevRecord && typeof prevRecord === 'object') {
    const curCompleted = Number(context.completedCompactCount ?? 0);
    const prevCompleted = Number(prevRecord.completedCompactCount);
    // Do NOT auto-trigger another /compact until the previously triggered /compact actually completes in SQLite!
    if (Number.isFinite(prevCompleted) && prevCompleted >= 0 && curCompleted <= prevCompleted) {
      return { allow: false, reason: 'awaiting-previous-compact-completion' };
    }
    if (now - Number(prevRecord.at || 0) < 60_000) {
      return { allow: false, reason: 'cooldown' };
    }
    const reqCount = Number(context.requestCount || 0);
    if (reqCount > 0 && reqCount <= Number(prevRecord.reqCount || 0)) {
      return { allow: false, reason: 'no-new-requests' };
    }
  }
  return { allow: true, reason: 'ok' };
}

export function isForeignThemeStyle({
  id = '',
  text = '',
  inRoot = false,
  inHomeGreeting = false,
  isReactOwned = false,
  hasViteDevId = false,
} = {}) {
  const sid = String(id || '').trim();
  if (sid && sid.startsWith('agy-beautify')) return false;
  if (hasViteDevId) return false;
  if (inHomeGreeting) return false;
  const txt = String(text || '');
  if (!txt || txt.length > 140000) return false;

  const isKnownForeignThemeId = Boolean(
    sid && /^(agy-|antigravity-)(capsule|theme|wallpaper|glass|motion|beautify|backdrop|acrylic|mica)/i.test(sid)
  );

  // Skip Antigravity's own React-mounted component <style> tags (e.g. [data-testid="home-greeting"],
  // .agy-layout-vars, remark-github-blockquote-alert, xterm) unless tagged with a foreign plugin id.
  if (!isKnownForeignThemeId) {
    if (isReactOwned) return false;
    if (inRoot && !sid) return false;
    if (!sid && /(?:^|[\s,}])\.(?:home-greeting-mark|home-greeting-frosted|home-greeting-title|agy-layout-vars|markdown-alert|xterm)\b/.test(txt)) {
      return false;
    }
  }

  // Require an actual global shell/root target OR a CSS theme variable override (`--background:`,
  // NOT merely reading `var(--background)` inside a scoped component) paired with a theme/wallpaper/blur rule.
  const hasGlobalThemeTarget =
    /(?:^|[\s},])(?::root|html\b|body\b|\.agy-shell\b|\.agy-inset-shell\b|\[data-testid=["']conversation-view["']\]|\[data-agy-(?:theme|wallpaper|glass))/im.test(txt)
    || /(?:^|[\s{;])(?:--background|--card|--sidebar|--foreground|--agy-bg)\s*:/i.test(txt);

  const hasVisualThemeOverride =
    /backdrop-filter\s*:/i.test(txt)
    || /background-image\s*:\s*url\(/i.test(txt)
    || /(?:--wallpaper|wallpaper-layer|motion-theme)/i.test(txt)
    || /(?:^|[\s{;])--background\s*:[^;{}]*!important/i.test(txt);

  if (isKnownForeignThemeId && (hasGlobalThemeTarget || hasVisualThemeOverride)) return true;
  return hasGlobalThemeTarget && hasVisualThemeOverride;
}

export function computeChatPopoverLayout({
  viewportWidth = 1280,
  viewportHeight = 800,
  anchorRect = null,
  inputBoxRect = null,
  chatPaneRect = null,
  rightPaneLefts = [],
  preferredWidth = 360,
  measuredWidth = 360,
  measuredHeight = 320,
  align = 'left-offset',
  pad = 12,
  minWidth = 240,
} = {}) {
  const vw = Math.max(260, Number(viewportWidth) || 1280);
  const vh = Math.max(240, Number(viewportHeight) || 800);
  const hardLeft = pad;

  let safeRight = vw - pad;
  if (chatPaneRect && chatPaneRect.width > 80 && chatPaneRect.right > pad + 80) {
    safeRight = Math.min(safeRight, chatPaneRect.right - pad);
  }
  const refLeft = (inputBoxRect && inputBoxRect.width > 0)
    ? inputBoxRect.left
    : (anchorRect ? anchorRect.left : 0);
  for (const paneLeft of rightPaneLefts) {
    if (Number.isFinite(paneLeft) && paneLeft > 120 && paneLeft >= refLeft + 80) {
      safeRight = Math.min(safeRight, paneLeft - pad);
    }
  }
  const minRight = Math.min(vw - pad, hardLeft + minWidth);
  safeRight = Math.min(vw - pad, Math.max(minRight, safeRight));

  const maxWidth = Math.max(Math.min(minWidth, Math.floor(vw - pad * 2)), Math.floor(safeRight - hardLeft));
  const effectiveWidth = Math.min(Math.max(1, Number(measuredWidth) || preferredWidth), maxWidth);
  const effectiveHeight = Math.max(1, Number(measuredHeight) || 200);
  const chatLeft = (chatPaneRect && chatPaneRect.width > 80 && chatPaneRect.left >= 0)
    ? Math.max(hardLeft, chatPaneRect.left + 8)
    : hardLeft;

  let preferredLeft;
  if (align === 'center') {
    preferredLeft = anchorRect
      ? (anchorRect.left + anchorRect.width / 2 - effectiveWidth / 2)
      : (chatLeft + (safeRight - chatLeft - effectiveWidth) / 2);
  } else if (align === 'input-left') {
    preferredLeft = (inputBoxRect && inputBoxRect.width > 0)
      ? Math.max(inputBoxRect.left + 4, (anchorRect?.left ?? inputBoxRect.left) - 8)
      : (anchorRect?.left ?? chatLeft);
  } else {
    preferredLeft = anchorRect
      ? (anchorRect.left - 24)
      : (chatLeft + (safeRight - chatLeft - effectiveWidth) / 2);
  }

  // Prefer keeping the popover inside the chat column; when a right-side WebContentsView pane
  // makes the chat column narrower than the popover, allow shifting left over the renderer DOM sidebar.
  const minLeft = effectiveWidth <= (safeRight - chatLeft) ? chatLeft : hardLeft;
  const maxLeft = Math.max(minLeft, safeRight - effectiveWidth);
  const left = Math.round(Math.max(minLeft, Math.min(maxLeft, preferredLeft)));

  let anchorTop;
  if (align === 'input-left') {
    anchorTop = (inputBoxRect && inputBoxRect.height > 0 && anchorRect)
      ? Math.min(anchorRect.top, inputBoxRect.top)
      : (anchorRect?.top ?? vh - 90);
  } else {
    anchorTop = (inputBoxRect && inputBoxRect.height > 0)
      ? inputBoxRect.top
      : (anchorRect ? anchorRect.top : vh - 90);
  }
  const top = Math.round(Math.max(pad, Math.min(vh - effectiveHeight - pad, anchorTop - effectiveHeight - 10)));

  return {
    left,
    top,
    maxWidth,
    safeRight: Math.round(safeRight),
    isNarrow: maxWidth < 400,
  };
}

export function computeSubagentSidebarLayout({
  viewportWidth = 1280,
  viewportHeight = 800,
  rightPaneLefts = [],
  preferredWidth = 420,
  topInset = 44,
  bottomInset = 14,
  pad = 12,
  minWidth = 300,
  maxWidth = 580,
} = {}) {
  const vw = Math.max(320, Number(viewportWidth) || 1280);
  const vh = Math.max(320, Number(viewportHeight) || 800);
  let rightEdge = vw - pad;
  for (const paneLeft of rightPaneLefts) {
    if (Number.isFinite(paneLeft) && paneLeft > pad + 180) {
      rightEdge = Math.min(rightEdge, paneLeft - 8);
    }
  }
  const availWidth = Math.max(160, Math.floor(rightEdge - pad));
  const clampedPref = Math.max(minWidth, Math.min(maxWidth, Number(preferredWidth) || 420));
  const width = Math.min(clampedPref, availWidth);
  const left = Math.max(pad, Math.round(rightEdge - width));
  const top = Math.max(8, Math.round(Number(topInset) || 44));
  const height = Math.max(240, Math.round(vh - top - (Number(bottomInset) || 14)));
  return {
    left,
    top,
    width,
    height,
    rightEdge: Math.round(rightEdge),
    isNarrow: width < 380,
  };
}
