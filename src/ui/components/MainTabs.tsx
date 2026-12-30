export interface TabDotDefinition {
  id: string;
  className: string;
}

export interface TabDefinition {
  id: string;
  label: string;
  dot?: TabDotDefinition;
  active?: boolean;
}

// Tab ids/labels reproduce the legacy tab bar exactly; the legacy script toggles
// .active on these buttons and on the matching #tab-* panels.
export const MAIN_TABS: readonly TabDefinition[] = [
  { id: 'wallpaper', label: '外观', active: true },
  { id: 'modules', label: '模块', dot: { id: 'tabConflictDot', className: 'tab-dot' } },
  { id: 'dashboard', label: '仪表' },
  { id: 'ui', label: '设置' },
  { id: 'subagent', label: '子代理', dot: { id: 'tabSubagentDot', className: 'tab-dot ok' } },
  { id: 'remote', label: '远程', dot: { id: 'tabImDot', className: 'tab-dot ok' } },
  { id: 'reveal', label: '文件' },
];

export function MainTabs() {
  return (
    <div className="tabs">
      {MAIN_TABS.map(tab => (
        <button
          key={tab.id}
          type="button"
          className={tab.active ? 'tab active' : 'tab'}
          data-tab={tab.id}
        >
          {tab.label}
          {tab.dot ? <span id={tab.dot.id} className={tab.dot.className}></span> : null}
        </button>
      ))}
    </div>
  );
}
