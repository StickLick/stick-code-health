#!/usr/bin/env node
/**
 * Builds 4 clean standalone harness release bundles under dist-bundles/.
 * Writes dist-bundles/manifest.json with bundle names, file counts, and version.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOL_ROOT = path.resolve(SCRIPT_DIR, '..');
const DIST_ROOT = path.join(TOOL_ROOT, 'dist-bundles');
const SKIP_NAMES = new Set(['node_modules', '.git', '.DS_Store', 'dist-bundles']);

const BUNDLES = [
  {
    name: 'stick-code-health-antigravity',
    entries: ['core', 'bin', 'hooks/adapter.mjs', 'presets', 'skills', 'rules', 'plugin.json', 'hooks.json', 'package.json', 'LICENSE'],
    optional: ['README.md'],
  },
  {
    name: 'stick-code-health-claude-code',
    entries: ['core', 'bin', 'hooks', 'presets', 'skills', '.claude-plugin', 'package.json', 'LICENSE'],
    optional: ['README.md'],
  },
  {
    name: 'stick-code-health-cursor',
    entries: ['core', 'bin', 'hooks/adapter.mjs', 'presets', 'skills', 'adapters/cursor', 'scripts/install.mjs', 'package.json', 'LICENSE'],
    optional: ['README.md'],
  },
  {
    name: 'stick-code-health-universal',
    entries: ['core', 'bin', 'presets', 'skills', 'adapters/universal', 'scripts/install.mjs', 'package.json', 'LICENSE'],
    optional: ['README.md'],
  },
];

function copyEntry(src, dst) {
  const stat = fs.statSync(src);
  if (stat.isFile()) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    return;
  }
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (SKIP_NAMES.has(entry.name) || entry.name.endsWith('.test.mjs')) continue;
    copyEntry(path.join(src, entry.name), path.join(dst, entry.name));
  }
}

function countFiles(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += countFiles(full);
    else if (entry.isFile()) total += 1;
  }
  return total;
}

function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(TOOL_ROOT, 'package.json'), 'utf8'));
  const version = pkg.version || '0.0.0';

  fs.rmSync(DIST_ROOT, { recursive: true, force: true });
  fs.mkdirSync(DIST_ROOT, { recursive: true });

  const manifestBundles = [];
  for (const bundle of BUNDLES) {
    const bundleDir = path.join(DIST_ROOT, bundle.name);
    fs.mkdirSync(bundleDir, { recursive: true });

    for (const rel of bundle.entries) {
      const src = path.join(TOOL_ROOT, rel);
      if (!fs.existsSync(src)) {
        throw new Error(`Missing required bundle entry "${rel}" for ${bundle.name}`);
      }
      copyEntry(src, path.join(bundleDir, rel));
    }

    for (const rel of bundle.optional) {
      const src = path.join(TOOL_ROOT, rel);
      if (fs.existsSync(src)) {
        copyEntry(src, path.join(bundleDir, rel));
      }
    }

    const fileCount = countFiles(bundleDir);
    manifestBundles.push({ name: bundle.name, path: bundle.name, fileCount });
    console.log(`built ${bundle.name}: ${fileCount} files`);
  }

  const manifest = {
    name: pkg.name || 'stick-code-health',
    version,
    generatedAt: new Date().toISOString(),
    bundles: manifestBundles,
  };
  const manifestPath = path.join(DIST_ROOT, 'manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`wrote ${manifestPath}`);
}

try {
  main();
} catch (err) {
  console.error(`[build-dist] ${err.message}`);
  process.exit(1);
}
