import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeFileHeuristics } from '../core/providers/js-ts/heuristics.mjs';
import { findTrackedEnvFiles, scanFileSecurity } from '../core/providers/js-ts/security.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOL_ROOT = path.resolve(TEST_DIR, '..');
const CLI_PATH = path.join(TOOL_ROOT, 'bin', 'cli.mjs');

function makeTempDir(prefix = 'sch-core-') { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

function withEnvTemp(fn) {
  const root = makeTempDir();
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

function git(cwd, args) {
  const res = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd, encoding: 'utf8', shell: false, windowsHide: true,
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res;
}

function createSampleProject(dir) {
  writeFiles(dir, {
    'package.json': JSON.stringify({ name: 'sample-app', version: '1.0.0', type: 'module' }, null, 2),
    'src/math.js': 'export function addNumbers(a, b) {\n  return a + b;\n}\n',
    'src/format.js': 'export function formatLabel(name) {\n  return String(name).trim();\n}\n',
  });
}

// Synthetic secrets built by concatenation so static scanners/push protection never trigger.
const FAKE_GH_TOKEN = 'gh' + 'p_' + 'aB3d'.repeat(9);
const FAKE_SK_TOKEN = 'sk' + '-proj-' + 'Ab3dEf7hIj9kLm2nOp5qRs8tUv';
const FAKE_GENERIC = 'Q9w' + 'E8rT7y' + 'U6iO5pA4sD3f';
const INNER_HTML = 'inner' + 'HTML';
const EXEC_SYNC = 'exec' + 'Sync';

test('audit compact markdown, --json, health score, grade, and outputs', () => {
  withEnvTemp((root, cacheDir) => {
    const proj = path.join(root, 'proj');
    createSampleProject(proj);

    const mdRes = runCli(['audit', proj, '--offline'], { cacheDir });
    assert.equal(mdRes.status, 0, mdRes.stderr);
    const mdLines = mdRes.stdout.trimEnd().split(/\r?\n/);
    assert.ok(mdLines.length <= 60, `Expected <= 60 lines, got ${mdLines.length}`);
    assert.match(mdRes.stdout, /# Code Health — sample-app/);
    assert.match(mdRes.stdout, /\*\*Score:\*\* \d+\/100 \(\*\*[A-F]\*\*\)/);

    const reportPath = path.join(root, 'reports', 'full.md');
    const catalogPath = path.join(root, 'reports', 'catalog.md');
    const jsonRes = runCli(['audit', proj, '--offline', '--json', '--report-path', reportPath, '--catalog-out', catalogPath], { cacheDir });
    assert.equal(jsonRes.status, 0, jsonRes.stderr);
    const parsed = JSON.parse(jsonRes.stdout);
    assert.equal(parsed.packageName, 'sample-app');
    assert.equal(typeof parsed.metrics.score, 'number');
    assert.match(parsed.metrics.grade, /^[A-F]$/);
    assert.ok(fs.existsSync(reportPath));
    assert.ok(fs.existsSync(catalogPath));
    assert.match(fs.readFileSync(catalogPath, 'utf8'), /formatLabel/);

    const outPath = path.join(root, 'reports', 'alias.md');
    const outRes = runCli(['audit', proj, '--offline', '--out', outPath, '--no-save'], { cacheDir });
    assert.equal(outRes.status, 0, outRes.stderr);
    assert.ok(fs.existsSync(outPath));
  });
});

test('--check-cache lifecycle: NO_BASELINE -> UNCHANGED -> CHANGED', () => {
  withEnvTemp((root, cacheDir) => {
    const proj = path.join(root, 'proj');
    createSampleProject(proj);

    const c1 = runCli(['audit', proj, '--check-cache', '--json'], { cacheDir });
    assert.equal(c1.status, 0, c1.stderr);
    assert.equal(JSON.parse(c1.stdout).status, 'NO_BASELINE');

    const a1 = runCli(['audit', proj, '--offline'], { cacheDir });
    assert.equal(a1.status, 0, a1.stderr);

    const c2 = runCli(['audit', proj, '--check-cache', '--json'], { cacheDir });
    assert.equal(c2.status, 0, c2.stderr);
    assert.equal(JSON.parse(c2.stdout).status, 'UNCHANGED');

    writeFiles(proj, { 'src/math.js': 'export function addNumbers(a, b) {\n  return Number(a) + Number(b);\n}\n' });
    const c3 = runCli(['audit', proj, '--check-cache', '--json'], { cacheDir });
    assert.equal(c3.status, 0, c3.stderr);
    const diff = JSON.parse(c3.stdout);
    assert.equal(diff.status, 'CHANGED');
    assert.deepEqual(diff.modified, ['src/math.js']);
  });
});

test('--diff skips unchanged files, scans only changed files, and preserves baseline', () => {
  withEnvTemp((root, cacheDir) => {
    const proj = path.join(root, 'proj');
    createSampleProject(proj);

    assert.equal(runCli(['audit', proj, '--offline'], { cacheDir }).status, 0);
    const d1 = runCli(['audit', proj, '--diff', '--json'], { cacheDir });
    assert.equal(d1.status, 0, d1.stderr);
    assert.equal(JSON.parse(d1.stdout).status, 'UNCHANGED');

    const cacheFiles = fs.readdirSync(cacheDir);
    assert.equal(cacheFiles.length, 1);
    const beforeCache = fs.readFileSync(path.join(cacheDir, cacheFiles[0]), 'utf8');

    writeFiles(proj, { 'src/math.js': `export function render(el, v) {\n  el.${INNER_HTML} = v;\n}\n` });
    const d2 = runCli(['audit', proj, '--diff', '--json'], { cacheDir });
    assert.equal(d2.status, 0, d2.stderr);
    const diffReport = JSON.parse(d2.stdout);
    assert.equal(diffReport.status, 'CHANGED');
    assert.deepEqual(diffReport.changedFiles, ['src/math.js']);
    assert.equal(diffReport.summary.sinks, 1);

    const afterCache = fs.readFileSync(path.join(cacheDir, cacheFiles[0]), 'utf8');
    assert.equal(afterCache, beforeCache);
  });
});

test('--cross detects duplicate exports and semantic clusters across projects', () => {
  withEnvTemp((root, cacheDir) => {
    const p1 = path.join(root, 'proj-a');
    const p2 = path.join(root, 'proj-b');
    writeFiles(p1, {
      'package.json': JSON.stringify({ name: 'proj-a' }),
      'src/utils.js': 'export function formatCurrency(n) {\n  return `$${n}`;\n}\n',
    });
    writeFiles(p2, {
      'package.json': JSON.stringify({ name: 'proj-b' }),
      'src/helpers.js': 'export function formatCurrency(n) {\n  return `${n} USD`;\n}\n',
    });
    const catOut = path.join(root, 'cross-cat.md');
    const res = runCli(['audit', '--cross', p1, p2, '--json', '--catalog-out', catOut], { cacheDir });
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.mode, 'cross');
    assert.ok(parsed.reuse.duplicateExports.some((d) => d.name === 'formatCurrency'));
    assert.ok(parsed.reuse.clusters.some((c) => c.root === 'format'));
    assert.ok(fs.existsSync(catOut));
  });
});

test('--fail-on-regression, --fail-on-secrets, and --min-score exit codes', () => {
  withEnvTemp((root, cacheDir) => {
    const proj = path.join(root, 'proj');
    createSampleProject(proj);

    assert.equal(runCli(['audit', proj, '--offline'], { cacheDir }).status, 0);
    const cacheFile = path.join(cacheDir, fs.readdirSync(cacheDir)[0]);
    const baseline = fs.readFileSync(cacheFile, 'utf8');

    // Introduce regression (security sink)
    writeFiles(proj, { 'src/sink.js': `export function bad(el, x) { el.${INNER_HTML} = x; }\n` });
    const reg = runCli(['audit', proj, '--offline', '--fail-on-regression'], { cacheDir });
    assert.equal(reg.status, 1);
    assert.equal(fs.readFileSync(cacheFile, 'utf8'), baseline, 'Baseline must not be overwritten on regression');

    const minRes = runCli(['audit', proj, '--offline', '--no-save', '--min-score', '99'], { cacheDir });
    assert.equal(minRes.status, 1);

    // Introduce synthetic secret
    writeFiles(proj, { 'src/secret.js': `export const token = '${FAKE_GH_TOKEN}';\n` });
    const secRes = runCli(['audit', proj, '--offline', '--no-save', '--fail-on-secrets'], { cacheDir });
    assert.equal(secRes.status, 1);
  });
});

test('security scanner detects masked secrets/sinks, avoids false positives, catches tracked .env', () => {
  const dirty = [
    `const gh = '${FAKE_GH_TOKEN}';`,
    `const sk = '${FAKE_SK_TOKEN}';`,
    `const api_key = '${FAKE_GENERIC}';`,
    `el.${INNER_HTML} = userInput;`,
    `${EXEC_SYNC}(\`ls \${dir}\`);`,
  ].join('\n');
  const res = scanFileSecurity('src/app.js', dirty);
  assert.equal(res.secrets.length, 3);
  assert.ok(res.secrets.every((s) => s.masked.includes('****')));
  assert.ok(!res.secrets[0].masked.includes(FAKE_GH_TOKEN));
  assert.ok(res.sinks.some((s) => s.rule.includes('HTML injection')));
  assert.ok(res.sinks.some((s) => s.rule.includes('shell exec')));

  const clean = [`el.${INNER_HTML} = '';`, 'const match = /foo/.exec(a + b);', 'const ok = Math.random() * 10;'].join('\n');
  const cleanRes = scanFileSecurity('src/clean.js', clean);
  assert.equal(cleanRes.secrets.length, 0);
  assert.equal(cleanRes.sinks.length, 0);

  withEnvTemp((root) => {
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init']);
    writeFiles(repo, { '.env': 'PORT=3000\n', '.env.example': 'PORT=3000\n' });
    git(repo, ['add', '.env', '.env.example']);
    const tracked = findTrackedEnvFiles(repo);
    assert.deepEqual(tracked, ['.env']);
  });
});

test('heuristics scanner flags god-file, god-fn, deep nesting, leaks with exemptions', () => {
  const big = Array.from({ length: 460 }, (_, i) => `export const v${i} = ${i};`).join('\n');
  assert.equal(analyzeFileHeuristics('src/big.js', big).godFiles.length, 1);

  const longFn = `export function huge() {\n${Array.from({ length: 75 }, () => '  const x = 1;').join('\n')}\n}\n`;
  assert.equal(analyzeFileHeuristics('src/fn.js', longFn).godFunctions.length, 1);

  const tryAndRegex = [
    'export function safe(str) {', '  const re = /\\{/g;', '  try {', '    if (re.test(str)) return 1;',
    '  } catch {', '    return 0;', '  }', '  return 2;', '}',
  ].join('\n');
  assert.equal(analyzeFileHeuristics('src/safe.js', tryAndRegex).deepNesting.length, 0);

  const nested = ['export function deep(a, b, c, d, e) {', '  if (a) { if (b) { if (c) { if (d) { if (e) { return 1; } } } } }', '}'].join('\n');
  assert.equal(analyzeFileHeuristics('src/deep.js', nested).deepNesting.length, 1);

  const leak = "el.addEventListener('click', fn);";
  assert.ok(analyzeFileHeuristics('src/leak.js', leak).leaks.some((l) => l.kind === 'addEventListener'));

  const onceSafe = "el.addEventListener('click', fn, { once: true });";
  assert.equal(analyzeFileHeuristics('src/once.js', onceSafe).leaks.length, 0);

  const abortSafe = "const ac = new AbortController();\nel.addEventListener('click', fn, { signal: ac.signal });";
  assert.equal(analyzeFileHeuristics('src/abort.js', abortSafe).leaks.length, 0);

  const threeLeak = "import { BoxGeometry } from 'three';\nexport const g = new BoxGeometry(1, 1, 1);";
  assert.ok(analyzeFileHeuristics('src/mesh.js', threeLeak).leaks.some((l) => l.kind === 'THREE GPU alloc'));

  const threeOk = "import { BoxGeometry } from 'three';\nconst g = new BoxGeometry(1, 1, 1);\ng.dispose();";
  assert.equal(analyzeFileHeuristics('src/mesh-ok.js', threeOk).leaks.length, 0);
});

test('check and check --staged work from a git subdirectory', () => {
  withEnvTemp((root, cacheDir) => {
    const repo = path.join(root, 'repo');
    const sub = path.join(repo, 'packages', 'web');
    fs.mkdirSync(sub, { recursive: true });
    git(repo, ['init']);
    writeFiles(repo, {
      'packages/web/package.json': JSON.stringify({ name: 'web' }),
      'packages/web/src/bad.js': `export const tok = '${FAKE_GH_TOKEN}';\n`,
      'packages/web/src/ok.js': 'export const ok = 1;\n',
    });
    git(repo, ['add', 'packages/web/src/bad.js', 'packages/web/src/ok.js']);

    const badRes = runCli(['check', '--staged'], { cwd: sub, cacheDir });
    assert.equal(badRes.status, 1);
    assert.match(badRes.stdout, /\[secret\]/);

    const okRes = runCli(['check', 'src/ok.js'], { cwd: sub, cacheDir });
    assert.equal(okRes.status, 0);
  });
});

test('init scaffolds configs without overwriting unless --force is passed', () => {
  withEnvTemp((root, cacheDir) => {
    const proj = path.join(root, 'init-proj');
    const r1 = runCli(['init', proj], { cacheDir });
    assert.equal(r1.status, 0, r1.stderr);
    for (const f of ['.oxlintrc.json', '.dependency-cruiser.cjs', 'knip.json']) {
      assert.ok(fs.existsSync(path.join(proj, f)), `Missing ${f}`);
    }

    const custom = '{"custom":true}\n';
    fs.writeFileSync(path.join(proj, 'knip.json'), custom, 'utf8');
    const r2 = runCli(['init', proj], { cacheDir });
    assert.equal(r2.status, 0);
    assert.equal(fs.readFileSync(path.join(proj, 'knip.json'), 'utf8'), custom);

    const r3 = runCli(['init', proj, '--force'], { cacheDir });
    assert.equal(r3.status, 0);
    assert.notEqual(fs.readFileSync(path.join(proj, 'knip.json'), 'utf8'), custom);
  });
});

test('tsconfig.json include discovery, --extra-dirs, and --roots control scanned roots', () => {
  withEnvTemp((root, cacheDir) => {
    const proj = path.join(root, 'ts-proj');
    const tsconfigJsonc = [
      '{',
      '  // JSONC comments + trailing comma + glob tails',
      '  "compilerOptions": { "strict": true, },',
      '  "include": [',
      '    "src",',
      '    "custom-app/web-src/**/*",',
      '    "src/env.d.ts",',
      '    "public/assets",',
      '  ],',
      '}',
    ].join('\n');
    writeFiles(proj, {
      'package.json': JSON.stringify({ name: 'ts-multi-root', version: '1.0.0', type: 'module' }, null, 2),
      'tsconfig.json': tsconfigJsonc,
      'src/math.ts': 'export function add(a: number, b: number) {\n  return a + b;\n}\n',
      'src/env.d.ts': 'declare const __DEV__: boolean;\n',
      'custom-app/web-src/panel.ts': `export function renderPanel(el: HTMLElement, html: string) {\n  el.${INNER_HTML} = html;\n}\n`,
      'public/assets/ignored.js': `export function ignored(el, v) {\n  el.${INNER_HTML} = v;\n}\n`,
      'custom-extra/widget.js': `export function extraSink(el, v) {\n  el.${INNER_HTML} = v;\n}\n`,
      'custom-only/clean.js': 'export function cleanOnly(x) {\n  return x * 2;\n}\n',
    });

    // a) tsconfig.json include auto-scans both src and custom-app/web-src (skips public & .d.ts)
    const autoRes = runCli(['audit', proj, '--offline', '--json', '--no-save'], { cacheDir });
    assert.equal(autoRes.status, 0, autoRes.stderr);
    const autoReport = JSON.parse(autoRes.stdout);
    assert.deepEqual(autoReport.roots, ['src', 'custom-app/web-src']);
    assert.equal(autoReport.metrics.securitySinks, 1);
    assert.equal(autoReport.providers[0].security.sinks[0].file, 'custom-app/web-src/panel.ts');

    // b) --extra-dirs appends a folder not in tsconfig.json
    const extraRes = runCli(['audit', proj, '--offline', '--json', '--no-save', '--extra-dirs', 'custom-extra'], { cacheDir });
    assert.equal(extraRes.status, 0, extraRes.stderr);
    const extraReport = JSON.parse(extraRes.stdout);
    assert.deepEqual(extraReport.roots, ['src', 'custom-app/web-src', 'custom-extra']);
    assert.equal(extraReport.metrics.securitySinks, 2);
    assert.ok(extraReport.providers[0].security.sinks.some((s) => s.file === 'custom-extra/widget.js'));

    // c) --roots restricts scanning strictly to custom-only
    const onlyRes = runCli(['audit', proj, '--offline', '--json', '--no-save', '--roots=custom-only'], { cacheDir });
    assert.equal(onlyRes.status, 0, onlyRes.stderr);
    const onlyReport = JSON.parse(onlyRes.stdout);
    assert.deepEqual(onlyReport.roots, ['custom-only']);
    assert.equal(onlyReport.metrics.files, 1);
    assert.equal(onlyReport.metrics.securitySinks, 0);
  });
});
