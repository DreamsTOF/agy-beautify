import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcRoot = resolve(root, 'src');
const { transform, build: esbuildBuild } = await import('esbuild');

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git') continue;
    const full = resolve(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

// Source imports use the TypeScript NodeNext convention (`./foo.js`) for
// migrated modules; emitted .mjs files and runtime imports use `.mjs`.
function rewriteRelativeJsSpecifiers(code) {
  return code.replace(/(\b(?:from|import)\s*(?:\(\s*)?['"])(\.{1,2}\/[^'"]+?)\.js(['"]\s*\)?)/g, (m, pre, spec, post) => pre + spec + '.mjs' + post);
}

const files = existsSync(srcRoot) ? walk(srcRoot) : [];
const tsFiles = files.filter(f => /\.ts$/.test(f) && !/\.d\.ts$/.test(f));
const nodeFiles = tsFiles.filter(f => {
  const rel = relative(srcRoot, f).split('\\').join('/');
  return !rel.startsWith('ui/') && !rel.startsWith('inject/') && !rel.startsWith('sidecars/beautify_hub/dsh_acp/');
});
let built = 0;
for (const file of nodeFiles) {
  const rel = relative(srcRoot, file).split('\\').join('/');
  const outFile = resolve(root, rel.replace(/\.ts$/, '.mjs'));
  const source = rewriteRelativeJsSpecifiers(readFileSync(file, 'utf8'));
  const result = await transform(source, { loader: 'ts', format: 'esm', target: 'node22', sourcemap: false, legalComments: 'inline', sourcefile: rel });
  mkdirSync(dirname(outFile), { recursive: true });
  const tmpFile = outFile + '.tmp-' + process.pid;
  writeFileSync(tmpFile, result.code, 'utf8');
  renameSync(tmpFile, outFile);
  built += 1;
  console.log('built ' + rel + ' -> ' + relative(root, outFile).split('\\').join('/'));
}
console.log('built ' + built + ' node module(s)');

// Bundle the DSH ACP transport as a single runtime file: its transitive
// dependencies (@agentclientprotocol/sdk, js-yaml) are devDependencies, so
// they must be inlined rather than imported from node_modules at runtime.
const acpEntry = resolve(srcRoot, 'sidecars/beautify_hub/dsh_acp/index.ts');
if (existsSync(acpEntry)) {
  const acpOut = resolve(root, 'sidecars/beautify_hub/dsh_acp.mjs');
  await esbuildBuild({
    entryPoints: [acpEntry],
    outfile: acpOut,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    sourcemap: false,
    logLevel: 'warning',
    banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  });
  console.log('bundled sidecars/beautify_hub/dsh_acp/index.ts -> sidecars/beautify_hub/dsh_acp.mjs');
}
