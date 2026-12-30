// Header markup is 1:1 compatible with legacy ui_html.mjs so the legacy script
// (#hdrVer, #hdrUpdBtn, #hdrLangBtn, #cdpBadge) keeps working unchanged.
export function AppHeader() {
  return (
    <div className="header">
      <div className="brand">
        <div className="brand-icon">✦</div>
        <div className="brand-title">
          AGY Beautify{' '}
          <span id="hdrVer" className="muted" style={{ fontSize: '11px', fontWeight: 600 }}></span>
        </div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexShrink: 0 }}>
        <button
          id="hdrLangBtn"
          type="button"
          className="hdr-btn"
          data-i18n-skip="1"
          title="Switch UI Language (中文 / English)"
        >
          EN
        </button>
        <button id="hdrUpdBtn" type="button" className="hdr-btn upd-btn" title="点击从 GitHub 检查最新版本">
          🔄 更新
        </button>
        <div id="cdpBadge" className="badge">连接中...</div>
      </div>
    </div>
  );
}
