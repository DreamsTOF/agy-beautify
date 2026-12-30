import { useEffect } from 'react';
import { AppHeader } from './components/AppHeader.js';
import { CdpRepairBanner } from './components/CdpRepairBanner.js';
import { LegacyPanel } from './components/LegacyPanel.js';
import { MainTabs } from './components/MainTabs.js';
import { mountLegacyUiScript } from './legacyRuntime.js';
import { PANELS } from './panels.js';

export function App() {
  useEffect(() => {
    mountLegacyUiScript();
  }, []);

  return (
    <div className="app">
      <AppHeader />
      <CdpRepairBanner />
      <MainTabs />
      {PANELS.map(panel => (
        <LegacyPanel key={panel.id} panel={panel} />
      ))}
    </div>
  );
}
