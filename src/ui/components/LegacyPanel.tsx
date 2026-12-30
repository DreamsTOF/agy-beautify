import type { PanelDefinition } from '../panels.js';

// Renders the legacy panel markup inside the React section shell. The component is
// static (no state/props updates), so direct DOM mutations made by the legacy UI
// script are never overwritten by a React re-render.
export function LegacyPanel({ panel }: { panel: PanelDefinition }) {
  return (
    <section
      id={panel.sectionId}
      className={panel.initialActive ? 'panel active' : 'panel'}
      dangerouslySetInnerHTML={{ __html: panel.html }}
    />
  );
}
