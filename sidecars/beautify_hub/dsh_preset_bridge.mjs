// DSH headless one-shot runner composes no agent-preset roster by itself.
// This overlay plugin mounts the desktop default preset on agent/created so
// external subagents inherit the exact native tool surface and prompt sections.
export function apply(ctx) {
  const presetId = __DSH_PRESET_ID__;
  if (!presetId) return;
  ctx.inject(['agentPresets', 'agents'], child => {
    const presets = child.get('agentPresets');
    if (!presets || typeof presets.mount !== 'function') return;
    child.on('agent/created', ({ agent }) => {
      if (!agent?.ctx || presets.composedPreset(agent.ctx)) return;
      // The headless runner awaits agent/created listeners before composing the
      // first step; awaiting mount here prevents a race with turn/start.
      return Promise.resolve(presets.mount(agent.ctx, presetId)).catch(err => {
        child.logger?.warn?.(`[agy-beautify] preset mount failed: ${String(err)}`);
      });
    });
  });
}
