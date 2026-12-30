// Repair banner shown when the Antigravity CDP debugging port is unavailable.
export function CdpRepairBanner() {
  return (
    <div
      id="cdpRepairBanner"
      className="mod-off-banner"
      style={{
        flexDirection: 'column',
        alignItems: 'stretch',
        gap: '7px',
        borderColor: 'rgba(248,113,113,0.48)',
        background: 'rgba(239,68,68,0.10)',
        overflowWrap: 'anywhere',
        wordBreak: 'break-word',
      }}
    >
      <div style={{ fontWeight: 700, color: 'var(--agy-text)' }}>
        ⚠️ 未检测到 Antigravity 调试端口（汉化 / 美化 / 仪表盘暂未挂载）
      </div>
      <div
        id="cdpRepairHint"
        className="sub-txt"
        style={{ lineHeight: 1.5, whiteSpace: 'normal', overflowWrap: 'anywhere', wordBreak: 'break-word' }}
      >
        常见原因：通过未带 <code>--remote-debugging-port=0</code> 的普通快捷方式启动（或客户端自动更新重启后）。点击下方按钮仅补回标准调试参数并重启，<b>不开免 TUN、零改程序文件</b>。
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
        <button id="btnRepairCdpRestart" type="button" className="btn primary">
          🔧 一键修复调试端口并重启
        </button>
        <button id="btnRepairCdpOnly" type="button" className="btn">
          仅修复快捷方式（下次生效）
        </button>
      </div>
      <div id="cdpRepairMsg" className="sub-txt"></div>
    </div>
  );
}
