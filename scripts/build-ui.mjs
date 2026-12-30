import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { build } = await import('esbuild');

// The legacy interaction layer is authored as createSidebarScript() and wrapped into a
// real ES function module so the React shell can mount it from an effect (compat path).
const { createSidebarScript } = await import(pathToFileURL(resolve(root, 'sidecars/beautify_hub/ui_script.mjs')).href);
const legacyScript = createSidebarScript();
if (!legacyScript || !legacyScript.trim()) {
  throw new Error('createSidebarScript() returned an empty legacy UI script');
}

const legacyUiScriptPlugin = {
  name: 'legacy-ui-script',
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^virtual:legacy-ui-script$/ }, () => ({
      path: 'virtual:legacy-ui-script',
      namespace: 'legacy-ui-script',
    }));
    pluginBuild.onLoad({ filter: /.*/, namespace: 'legacy-ui-script' }, () => ({
      contents: 'export function runLegacyUiScript() {\n' + legacyScript + '\n}\n',
      loader: 'js',
    }));
  },
};

const outFile = resolve(root, 'sidecars/beautify_hub/ui-bundle.js');
const result = await build({
  absWorkingDir: root,
  entryPoints: [resolve(root, 'src/ui/main.tsx')],
  outfile: outFile,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['chrome120'],
  jsx: 'automatic',
  minify: true,
  charset: 'utf8',
  legalComments: 'none',
  write: false,
  logLevel: 'warning',
  plugins: [legacyUiScriptPlugin],
  define: {
    'process.env.NODE_ENV': '"production"',
  },
});

const output = result.outputFiles?.[0];
if (!output) throw new Error('esbuild produced no UI bundle output');
mkdirSync(dirname(outFile), { recursive: true });
const tmpFile = outFile + '.tmp-' + process.pid;
writeFileSync(tmpFile, output.contents);
renameSync(tmpFile, outFile);
console.log('built src/ui/main.tsx -> sidecars/beautify_hub/ui-bundle.js (' + (output.contents.length / 1024).toFixed(1) + ' KiB)');
