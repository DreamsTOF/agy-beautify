import { TAB_DASHBOARD_HTML } from './legacy/tab-dashboard.js';
import { TAB_MODULES_HTML } from './legacy/tab-modules.js';
import { TAB_REMOTE_HTML } from './legacy/tab-remote.js';
import { TAB_REVEAL_HTML } from './legacy/tab-reveal.js';
import { TAB_SUBAGENT_HTML } from './legacy/tab-subagent.js';
import { TAB_UI_HTML } from './legacy/tab-ui.js';
import { TAB_WALLPAPER_HTML } from './legacy/tab-wallpaper.js';

export type PanelId = 'wallpaper' | 'modules' | 'dashboard' | 'ui' | 'subagent' | 'remote' | 'reveal';

export interface PanelDefinition {
  id: PanelId;
  /** Exact DOM id expected by the legacy interaction layer (ui_script.mjs). */
  sectionId: `tab-${PanelId}`;
  html: string;
  initialActive?: boolean;
}

// Panel order matches the legacy tab bar and the original #tab-* DOM order.
export const PANELS: readonly PanelDefinition[] = [
  { id: 'wallpaper', sectionId: 'tab-wallpaper', html: TAB_WALLPAPER_HTML, initialActive: true },
  { id: 'modules', sectionId: 'tab-modules', html: TAB_MODULES_HTML },
  { id: 'dashboard', sectionId: 'tab-dashboard', html: TAB_DASHBOARD_HTML },
  { id: 'ui', sectionId: 'tab-ui', html: TAB_UI_HTML },
  { id: 'subagent', sectionId: 'tab-subagent', html: TAB_SUBAGENT_HTML },
  { id: 'remote', sectionId: 'tab-remote', html: TAB_REMOTE_HTML },
  { id: 'reveal', sectionId: 'tab-reveal', html: TAB_REVEAL_HTML },
];
