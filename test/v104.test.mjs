import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeFileHeuristics } from '../core/providers/js-ts/heuristics.mjs';
import { findBin, isIgnoredPath } from '../core/providers/js-ts/tools.mjs';
import { checkRegression, computeHealthScore } from '../core/cache.mjs';
import { formatCompactMarkdown } from '../core/format.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOL_ROOT = path.resolve(TEST_DIR, '..');
const CLI_PATH = path.join(TOOL_ROOT, 'bin', 'cli.mjs');
const INNER_HTML = ['inner', 'HTML'].join('');

function withEnvTemp(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sch-v104-'));
  const cacheDir = path.join(root, '.cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  try { return fn(root, cacheDir); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

function writeFiles(baseDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(baseDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function runCli(args, { cwd = TOOL_ROOT, cacheDir } = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    env: { ...process.env, STICK_CODE_HEALTH_CACHE: cacheDir || path.join(os.tmpdir(), 'sch-unused-cache') },
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
}

function makeLogicBlock(idx, seed) {
  const lines = [`export function step${seed}_${idx}(input) {`, `  let val = input + ${idx * 3 + seed};`];
  const ops = ['+', '-', '*', '^'];
  for (let i = 0; i < 40; i += 1) {
    const op = ops[(i + idx + seed) % ops.length];
    lines.push(`  val = (val ${op} ${(i * 7 + idx * 11 + seed * 13) % 251}) & 0xffff;`);
  }
  lines.push(`  return val + ${idx * 17 + seed * 19};`, '}', '');
  return lines.join('\n');
}

function writeStubBin(baseDir, name = 'fake-oxlint') {
  const stubName = process.platform === 'win32' ? `${name}.cmd` : name;
  const stubBin = path.join(baseDir, 'node_modules', '.bin', stubName);
  fs.mkdirSync(path.dirname(stubBin), { recursive: true });
  fs.writeFileSync(stubBin, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', 'utf8');
  return stubBin;
}

test('v1.0.4: findBin walks hoisted toolRoot, prefers projectDir, and stops at .git boundary', () => {
  withEnvTemp((toolParent) => {
    withEnvTemp((separateRoot) => {
      const fakeToolRoot = path.join(toolParent, 'node_modules', 'stick-code-health');
      fs.mkdirSync(fakeToolRoot, { recursive: true });
      const hoistedBin = writeStubBin(toolParent);

      // (a) Separate projectDir without .git finds hoisted npx-style bin under toolRoot
      const unrelatedProj = path.join(separateRoot, 'unrelated-project');
      fs.mkdirSync(unrelatedProj, { recursive: true });
      assert.equal(findBin(unrelatedProj, fakeToolRoot, 'fake-oxlint'), hoistedBin);

      // (b) projectDir local bin wins over hoisted toolRoot bin
      const localBin = writeStubBin(unrelatedProj);
      assert.equal(findBin(unrelatedProj, fakeToolRoot, 'fake-oxlint'), localBin);

      // (c) Unrelated bin ABOVE projectDir/.git must NOT shadow toolRoot
      const parentAboveGit = path.join(separateRoot, 'parent-with-bin');
      const repoDir = path.join(parentAboveGit, 'repo');
      const subPkg = path.join(repoDir, 'packages', 'app');
      fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
      fs.mkdirSync(subPkg, { recursive: true });
      writeStubBin(parentAboveGit);
      assert.equal(findBin(subPkg, fakeToolRoot, 'fake-oxlint'), hoistedBin);
    });
  });
});

test('v1.0.4: hidden dot-dirs and minified bundles skipped unless explicitly passed via --roots', () => {
  assert.equal(isIgnoredPath('.launcher-profile/ext.js'), true);
  assert.equal(isIgnoredPath('src/.hidden/foo.js'), true);
  assert.equal(isIgnoredPath('.custom/ok.js', new Set(['.custom'])), false);
  assert.equal(isIgnoredPath('.custom/.nested/no.js', new Set(['.custom'])), true);

  withEnvTemp((root, cacheDir) => {
    const proj = path.join(root, 'proj');
    const dupChunk = Array.from({ length: 12 }, (_, i) => `  const item${i} = x + ${i};`).join('\n');
    writeFiles(proj, {
      'package.json': JSON.stringify({ name: 'dot-test', type: 'module', main: 'src/app.js' }),
      'src/app.js': 'export const ok = 1;\n',
      'src/vendor.min.js': `export function bad(el, v) { el.${INNER_HTML} = v; }\n`,
      'src/bundle.bundle.js': `export function bad2(el, v) { el.${INNER_HTML} = v; }\n`,
      '.launcher-profile/ext.js': `export function leaked(el, v) { el.${INNER_HTML} = v; }\n`,
      '.launcher-profile/nested/ext.js': `export function dupA(x) {\n${dupChunk}\n  return x;\n}\nexport function dupB(x) {\n${dupChunk}\n  return x;\n}\nexport function errFn() { debugger; }\n`,
      '.custom/ok.js': 'export function customFn(x) { return x + 1; }\n',
    });

    const defRes = runCli(['audit', proj, '--offline', '--json', '--no-save'], { cacheDir });
    assert.equal(defRes.status, 0, defRes.stderr);
    const defReport = JSON.parse(defRes.stdout);
    assert.equal(defReport.metrics.files, 1);
    assert.equal(defReport.metrics.securitySinks, 0);

    const rootDotRes = runCli(['audit', proj, '--offline', '--json', '--no-save', '--roots', '.custom'], { cacheDir });
    assert.equal(rootDotRes.status, 0, rootDotRes.stderr);
    const dotReport = JSON.parse(rootDotRes.stdout);
    assert.deepEqual(dotReport.roots, ['.custom']);
    assert.equal(dotReport.metrics.files, 1);
    assert.equal(dotReport.providers[0].reuse.catalog[0].file, '.custom/ok.js');

    const rootDotAllRes = runCli(['audit', proj, '--offline', '--json', '--no-save', '--roots', '.'], { cacheDir });
    assert.equal(rootDotAllRes.status, 0, rootDotAllRes.stderr);
    const dotAll = JSON.parse(rootDotAllRes.stdout);
    assert.equal(dotAll.metrics.files, 1, 'scanning "." must still skip .launcher-profile, .custom, .min.js, and .bundle.js');
    assert.equal(dotAll.metrics.oxlintErrors, 0);
    assert.equal(dotAll.metrics.dupClones, 0);
    assert.equal(dotAll.metrics.depcruiseErrors, 0);
    assert.equal(dotAll.metrics.unusedFiles, 0);
    assert.equal(dotAll.metrics.securitySinks, 0);
  });
});

function assertPureAscii(label, text) {
  const bad = [...text].find((ch) => ch.charCodeAt(0) > 0x7f);
  assert.equal(bad, undefined, `${label} stdout had non-ASCII char U+${bad ? bad.charCodeAt(0).toString(16) : ''}:\n${text}`);
}

test('v1.0.4: CLI markdown outputs are strictly pure ASCII', () => {
  withEnvTemp((root, cacheDir) => {
    const p1 = path.join(root, 'p1');
    const p2 = path.join(root, 'p2');
    writeFiles(p1, {
      'package.json': JSON.stringify({ name: 'ascii-a', type: 'module' }),
      'src/a.js': `export function a(el, x) {\n  el.${INNER_HTML} = x;\n}\n`,
    });
    writeFiles(p2, {
      'package.json': JSON.stringify({ name: 'ascii-b', type: 'module' }),
      'src/b.js': 'export function a(x) {\n  return x;\n}\n',
    });

    const auditOut = runCli(['audit', p1, '--offline', '--full'], { cacheDir });
    assert.equal(auditOut.status, 0, auditOut.stderr);
    assertPureAscii('audit', auditOut.stdout);

    const cacheOut = runCli(['audit', p1, '--check-cache'], { cacheDir });
    assert.equal(cacheOut.status, 0, cacheOut.stderr);
    assertPureAscii('check-cache', cacheOut.stdout);

    writeFiles(p1, { 'src/a.js': `export function a(el, x) {\n  el.${INNER_HTML} = String(x);\n}\n` });
    const diffOut = runCli(['audit', p1, '--diff'], { cacheDir });
    assert.equal(diffOut.status, 0, diffOut.stderr);
    assertPureAscii('diff', diffOut.stdout);

    const crossOut = runCli(['audit', '--cross', p1, p2], { cacheDir });
    assert.equal(crossOut.status, 0, crossOut.stderr);
    assertPureAscii('cross', crossOut.stdout);
  });
});

test('v1.0.4: splitting a 1600-line god-file into 3x 520-line modules improves score and passes --fail-on-regression', () => {
  withEnvTemp((root, cacheDir) => {
    const proj = path.join(root, 'mono');
    const blocks = Array.from({ length: 36 }, (_, i) => makeLogicBlock(i, i + 1));
    writeFiles(proj, {
      'package.json': JSON.stringify({ name: 'mono', type: 'module', main: 'src/index.js' }),
      'src/index.js': "export * from './monolith.js';\n",
      'src/monolith.js': blocks.join('\n'),
    });

    const baseRes = runCli(['audit', proj, '--offline', '--json'], { cacheDir });
    assert.equal(baseRes.status, 0, baseRes.stderr);
    const base = JSON.parse(baseRes.stdout);
    assert.equal(base.metrics.godFiles, 1);
    assert.ok(base.metrics.godFileExcessLoc >= 1100);

    fs.rmSync(path.join(proj, 'src/monolith.js'));
    writeFiles(proj, {
      'src/index.js': "export * from './partA.js';\nexport * from './partB.js';\nexport * from './partC.js';\n",
      'src/partA.js': blocks.slice(0, 12).join('\n'),
      'src/partB.js': blocks.slice(12, 24).join('\n'),
      'src/partC.js': blocks.slice(24, 36).join('\n'),
    });

    const splitRes = runCli(['audit', proj, '--offline', '--json', '--fail-on-regression'], { cacheDir });
    assert.equal(splitRes.status, 0, `Expected exit 0 after split, got ${splitRes.status}: ${splitRes.stdout}`);
    const split = JSON.parse(splitRes.stdout);
    assert.equal(split.metrics.godFiles, 3);
    assert.ok(split.metrics.godFileExcessLoc < base.metrics.godFileExcessLoc);
    assert.ok(split.metrics.score > base.metrics.score, `Expected score to improve: ${base.metrics.score} -> ${split.metrics.score}`);
    assert.equal(split.regression.regressed, false);

    // Fallback check for legacy v1.0.3 cache records without godFileExcessLoc
    const legacy = computeHealthScore({ godFiles: 2 });
    assert.equal(legacy.score, 94);
    assert.equal(checkRegression({ godFiles: 1, score: 97 }, { godFiles: 2, score: 94 }).regressed, true);

    // Compact delta must report godExcessLoc (better) instead of raw godFiles (worse)
    const splitMd = formatCompactMarkdown(split);
    assert.match(splitMd, /godExcessLoc \(-\d+ better\)/);
    assert.doesNotMatch(splitMd, /godFiles\(/);
  });
});

test('v1.0.4: growing a clean file into a 600-line logic god-file triggers --fail-on-regression', () => {
  withEnvTemp((root, cacheDir) => {
    const proj = path.join(root, 'grow');
    const cleanBlocks = Array.from({ length: 4 }, (_, i) => makeLogicBlock(i, i + 1));
    writeFiles(proj, {
      'package.json': JSON.stringify({ name: 'grow', type: 'module', main: 'src/index.js' }),
      'src/index.js': "export * from './logic.js';\n",
      'src/logic.js': cleanBlocks.join('\n'),
    });
    const baseRes = runCli(['audit', proj, '--offline', '--json'], { cacheDir });
    assert.equal(baseRes.status, 0, baseRes.stderr);
    assert.equal(JSON.parse(baseRes.stdout).metrics.godFiles, 0);

    const grownBlocks = Array.from({ length: 14 }, (_, i) => makeLogicBlock(i, i + 1));
    writeFiles(proj, { 'src/logic.js': grownBlocks.join('\n') });
    const regRes = runCli(['audit', proj, '--offline', '--json', '--fail-on-regression'], { cacheDir });
    assert.equal(regRes.status, 1, `Expected regression exit 1, got ${regRes.status}`);
    const reg = JSON.parse(regRes.stdout);
    assert.equal(reg.regression.regressed, true);
    assert.ok(reg.metrics.score < JSON.parse(baseRes.stdout).metrics.score);
  });
});

test('v1.0.4: pure data files are classified as dataFiles while imperative god-fns stay godFiles', () => {
  const seedLines = ['export const LEVEL_SEEDS = ['];
  for (let i = 0; i < 600; i += 1) seedLines.push(`  [${i}, ${i + 1}, ${i + 2}],`);
  seedLines.push('];', '');

  const res = analyzeFileHeuristics('src/level-seeds.js', seedLines.join('\n'), { maxLines: 450 });
  assert.equal(res.godFiles.length, 0);
  assert.equal(res.dataFiles.length, 1);
  assert.equal(res.dataFiles[0].file, 'src/level-seeds.js');

  const imperative = ['export function renderLevel(x) {'];
  for (let i = 0; i < 600; i += 1) imperative.push(`  const v${i} = x + ${i};`);
  imperative.push('  return x;', '}', '');
  for (const badName of ['src/levelRenderer.js', 'src/predict.js']) {
    const neg = analyzeFileHeuristics(badName, imperative.join('\n'), { maxLines: 450 });
    assert.equal(neg.dataFiles.length, 0, `${badName} must NOT be exempted as dataFile`);
    assert.equal(neg.godFiles.length, 1, `${badName} must remain a godFile`);
  }

  withEnvTemp((root, cacheDir) => {
    const proj = path.join(root, 'data-proj');
    writeFiles(proj, {
      'package.json': JSON.stringify({ name: 'data-proj', type: 'module' }),
      'src/level-seeds.js': seedLines.join('\n'),
    });
    const out = runCli(['audit', proj, '--offline'], { cacheDir });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /0 god-files \(\+1 data\)/);
  });
});
