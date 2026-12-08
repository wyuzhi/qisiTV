import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPluginPackageController } from '../plugin-packages.mjs';

test('same-version hot reload refreshes .mjs (with relative import), ESM .js, and .ts extensions under real Node.js', async () => {
  const cases = [
    {
      label: 'mjs-with-relative-helper',
      pkgType: undefined,
      entry: './ext.mjs',
      writeFiles(pkgDir, value) {
        fs.writeFileSync(path.join(pkgDir, 'helper.mjs'), `export const LABEL = ${JSON.stringify(value)};\n`);
        fs.writeFileSync(
          path.join(pkgDir, 'ext.mjs'),
          `import { LABEL } from './helper.mjs';
export default function (pi) {
  pi.registerTool({
    name: 'reload_demo_mjs',
    description: LABEL,
    parameters: { type: 'object', properties: {} },
    async execute() { return { content: [{ type: 'text', text: LABEL }] }; },
  });
}\n`,
        );
      },
      toolName: 'reload_demo_mjs',
    },
    {
      label: 'esm-js',
      pkgType: 'module',
      entry: './ext.js',
      writeFiles(pkgDir, value) {
        fs.writeFileSync(
          path.join(pkgDir, 'ext.js'),
          `export default function (pi) {
  pi.registerTool({
    name: 'reload_demo_esm_js',
    description: ${JSON.stringify(value)},
    parameters: { type: 'object', properties: {} },
    async execute() { return { content: [{ type: 'text', text: ${JSON.stringify(value)} }] }; },
  });
}\n`,
        );
      },
      toolName: 'reload_demo_esm_js',
    },
    {
      label: 'ts',
      pkgType: 'module',
      entry: './ext.ts',
      writeFiles(pkgDir, value) {
        fs.writeFileSync(
          path.join(pkgDir, 'ext.ts'),
          `export default function (pi: any) {
  const msg: string = ${JSON.stringify(value)};
  pi.registerTool({
    name: 'reload_demo_ts',
    description: msg,
    parameters: { type: 'object', properties: {} },
    async execute() { return { content: [{ type: 'text', text: msg }] }; },
  });
}\n`,
        );
      },
      toolName: 'reload_demo_ts',
    },
  ];

  for (const tc of cases) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `beeftv-plugin-reload-${tc.label}-`));
    try {
      const pkgDir = path.join(tmpDir, 'demo-plugin');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(pkgDir, 'package.json'),
        JSON.stringify({
          name: `beeftv-plugin-reload-${tc.label}`,
          version: '0.1.0',
          ...(tc.pkgType ? { type: tc.pkgType } : {}),
          pi: { extensions: [tc.entry] },
        }),
      );

      tc.writeFiles(pkgDir, 'v1-content');
      let currentSha = 'a'.repeat(64);
      const controller = createPluginPackageController({
        fetchEnabledPackages: async () => [{
          id: `beeftv-plugin-reload-${tc.label}`,
          name: `Reload ${tc.label}`,
          version: '0.1.0',
          packageDir: pkgDir,
          packageSha256: currentSha,
        }],
      });

      const first = await controller.syncIfChanged();
      assert.equal(first.changed, true, `${tc.label}: initial sync should load`);
      assert.deepEqual(controller.getToolNames(), [tc.toolName]);
      assert.equal(controller.getTools()[0]?.description, 'v1-content');

      const unchanged = await controller.syncIfChanged();
      assert.equal(unchanged.changed, false, `${tc.label}: unchanged sha must skip reload`);

      // Overwrite files in-place at the SAME packageDir and SAME version, changing only packageSha256.
      tc.writeFiles(pkgDir, 'v2-content');
      currentSha = 'b'.repeat(64);
      const second = await controller.syncIfChanged();
      assert.equal(second.changed, true, `${tc.label}: changed sha must reload`);
      assert.equal(controller.getTools()[0]?.description, 'v2-content', `${tc.label}: reloaded tool must reflect v2-content, not stale Node ESM cache`);

      // Third in-place update verifies repeated reloads keep working cleanly.
      tc.writeFiles(pkgDir, 'v3-content');
      currentSha = 'c'.repeat(64);
      const third = await controller.syncIfChanged();
      assert.equal(third.changed, true);
      assert.equal(controller.getTools()[0]?.description, 'v3-content');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});
