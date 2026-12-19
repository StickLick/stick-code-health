import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeFileHeuristics, stripCommentsAndStrings } from '../core/providers/js-ts/heuristics.mjs';
import { scanFileSecurity } from '../core/providers/js-ts/security.mjs';
import { extractExports } from '../core/providers/js-ts/reuse.mjs';
import { checkRegression } from '../core/cache.mjs';
import { formatCompactMarkdown, formatFullMarkdown } from '../core/format.mjs';
import { detectProfile } from '../core/profiles.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOL_ROOT = path.resolve(TEST_DIR, '..');
const CLI_PATH = path.join(TOOL_ROOT, 'bin', 'cli.mjs');
const INSTALL_PATH = path.join(TOOL_ROOT, 'scripts', 'install.mjs');
const INNER_HTML = ['inner', 'HTML'].join('');
const EVAL_FN = ['ev', 'al'].join('');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sch-v105-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('v1.0.5: detects multiline TS, generic, and object-return functions & preserves TSX braces', () => {
  const body = Array.from({ length: 75 }, (_, i) => `  const v${i} = a + ${i};`).join('\n');
  const tsSrc = [
    'export function multiLineGeneric<T extends Record<string, number>>(',
    '  a: number,',
    '  cb: (x: T) => void,',
    '): { sum: number; ok: boolean } {',
    body,
    '  return { sum: v0, ok: true };',
    '}',
  ].join('\n');
  const h = analyzeFileHeuristics('src/metrics.ts', tsSrc, { maxFnLines: 70 });
  assert.equal(h.godFunctions.length, 1);
  assert.equal(h.godFunctions[0].name, 'multiLineGeneric');
  assert.equal(h.godFunctions[0].line, 1);

  const tsx = 'export function Page() {\n  return <div><span>hi</span>{a ? <b>x</b> : null}</div>;\n}\n';
  const stripped = stripCommentsAndStrings(tsx);
  const opens = (stripped.match(/\{/g) || []).length;
  const closes = (stripped.match(/\}/g) || []).length;
  assert.equal(opens, closes, `Expected balanced braces in stripped TSX: ${stripped}`);
  assert.equal(opens, 2);
});

test('v1.0.5: leak detector handles AbortController option vars, one-shot rAF, and React useEffect', () => {
  const abortOpts = [
    'class Modal {',
    '  private ac = new AbortController();',
    '  bind(btn) {',
    '    const opts = { signal: this.ac.signal };',
    "    btn.addEventListener('click', () => {}, opts);",
    '  }',
    '  dispose() { this.ac.abort(); }',
    '}',
  ].join('\n');
  assert.equal(analyzeFileHeuristics('src/modal.ts', abortOpts).leaks.length, 0);

  const oneShotRaf = 'export function scrollLater(el) { requestAnimationFrame(() => { el.scrollTop = 0; }); }\n';
  assert.equal(analyzeFileHeuristics('src/scroll.ts', oneShotRaf).leaks.length, 0);

  const loopRaf = 'export function start() { function tick() { requestAnimationFrame(tick); } requestAnimationFrame(tick); }\n';
  assert.ok(analyzeFileHeuristics('src/loop.ts', loopRaf).leaks.some((l) => l.kind === 'requestAnimationFrame'));

  const badReact = [
    'export function Comp() {',
    '  useEffect(() => {',
    '    const id = setInterval(poll, 1000);',
    '  }, []);',
    '  return (',
    '    <div>hello</div>',
    '  );',
    '}',
  ].join('\n');
  assert.ok(analyzeFileHeuristics('src/Comp.tsx', badReact).leaks.some((l) => l.kind === 'React useEffect cleanup'));

  const goodReact = [
    'export function Comp() {',
    '  useEffect(() => {',
    '    const id = setInterval(poll, 1000);',
    '    return () => clearInterval(id);',
    '  }, []);',
    '  return (<div>ok</div>);',
    '}',
  ].join('\n');
  assert.equal(analyzeFileHeuristics('src/CompOk.tsx', goodReact).leaks.length, 0);
});

test('v1.0.5: security scanner catches multiline sinks & npm/HF/Stripe/DB secrets without comment/string FPs', () => {
  const fakeNpm = ['npm', '_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('');
  const fakeHf = ['hf', '_AbCdEfGhIjKlMnOpQrStUvWxYz012345'].join('');
  const fakeDb = ['postgres', '://admin:S3cr3tP4ss99@db.prod.internal:5432/app'].join('');
  const dirty = [
    `const n = "${fakeNpm}";`,
    `const h = "${fakeHf}";`,
    `const db = "${fakeDb}";`,
    ['import { sp', 'awn } from "node:child_process";'].join(''),
    ['const q = `SEL', 'ECT *\n  FROM users WHERE id = ${uid}`;'].join(''),
    `window.${EVAL_FN}(payload);`,
    ['sp', 'awn(cmd, { sh', 'ell: true });'].join(''),
  ].join('\n');
  const res = scanFileSecurity('src/bad.ts', dirty);
  assert.equal(res.secrets.length, 3);
  assert.ok(res.sinks.some((s) => s.rule.includes('SQL')));
  assert.ok(res.sinks.some((s) => s.rule.includes('eval')));
  assert.ok(res.sinks.some((s) => s.rule.includes('shell: true')));

  const clean = [
    '/*',
    `  el.${INNER_HTML} = x;`,
    `  ${EVAL_FN}(y);`,
    '*/',
    `const safe = 1; // avoid ${EVAL_FN}(x) and el.${INNER_HTML} = y`,
    `const docText = "never call el.${INNER_HTML} = x or ${EVAL_FN}(y)";`,
    'const sampleDb = "postgres://user:placeholder@localhost/dev";',
  ].join('\n');
  const cleanRes = scanFileSecurity('src/clean.ts', clean);
  assert.equal(cleanRes.secrets.length, 0);
  assert.equal(cleanRes.sinks.length, 0);
});

test('v1.0.5: ratchet uses leakAllocs & godFnExcessLoc; format aggregates multi-provider; reuse strips comments', () => {
  const prev = { score: 40, godFileExcessLoc: 4000, godFnExcessLoc: 200, leakAllocs: 50, leaks: 2, godFunctions: 2 };
  const afterSplit = { score: 55, godFileExcessLoc: 1500, godFnExcessLoc: 150, leakAllocs: 45, leaks: 5, godFunctions: 3 };
  assert.equal(checkRegression(prev, afterSplit).regressed, false);

  const worsened = { score: 55, godFileExcessLoc: 1500, godFnExcessLoc: 150, leakAllocs: 55, leaks: 5, godFunctions: 3 };
  assert.equal(checkRegression(prev, worsened).regressed, true);

  const multiReport = {
    packageName: 'polyglot',
    profile: 'node',
    roots: ['src'],
    metrics: {
      score: 80, grade: 'B', files: 2, loc: 100, tscErrors: 0, oxlintErrors: 0, oxlintWarns: 0,
      depcruiseErrors: 0, cycles: 0, orphans: 0, unusedFiles: 0, unusedExports: 0, unusedDeps: 0,
      dupPercent: 0, dupClones: 0, dupLines: 0, criticalSecrets: 0, trackedEnv: 0, securitySinks: 1,
      auditCritical: 0, auditHigh: 0, godFiles: 0, dataFiles: 0, godFunctions: 0, deepNesting: 0, leaks: 0,
    },
    providers: [
      { id: 'js-ts', tools: {}, security: { secrets: [], trackedEnv: [], sinks: [] }, heuristics: {}, reuse: {} },
      { id: 'python', tools: {}, security: { secrets: [], trackedEnv: [], sinks: [{ file: 'app.py', line: 9, rule: 'py eval' }] }, heuristics: {}, reuse: {} },
    ],
  };
  assert.ok(formatCompactMarkdown(multiReport).includes('app.py:9'));
  assert.ok(formatFullMarkdown(multiReport).includes('app.py:9'));

  const exports = extractExports('// export function fake() {}\nconst s = "export const nope = 1";\nexport function real() {}\nexport { alpha, beta as gamma };\n');
  assert.deepEqual(exports, ['real', 'alpha', 'gamma']);
});

test('v1.0.5: solution-style tsconfig discovery, CLI numeric flag validation, and npx install staging', () => {
  withTempDir((root) => {
    fs.mkdirSync(path.join(root, 'client'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({ files: [], references: [{ path: './tsconfig.app.json' }] }));
    fs.writeFileSync(path.join(root, 'tsconfig.app.json'), JSON.stringify({ include: ['client/**/*'] }));
    const prof = detectProfile(root);
    assert.ok(prof.roots.includes('client'), `Expected client in roots: ${prof.roots}`);

    const badScore = spawnSync(process.execPath, [CLI_PATH, 'audit', root, '--min-score', 'abc'], { encoding: 'utf8', shell: false });
    assert.equal(badScore.status, 1);
    assert.match(badScore.stderr, /Invalid value for --min-score/);

    const badLines = spawnSync(process.execPath, [CLI_PATH, 'check', '--max-lines', '0'], { encoding: 'utf8', shell: false });
    assert.equal(badLines.status, 1);

    const proj = path.join(root, 'proj');
    const stagedHome = path.join(root, 'stable-home');
    fs.mkdirSync(proj, { recursive: true });
    const inst = spawnSync(process.execPath, [INSTALL_PATH, '--harness', 'cursor', '--project', proj], {
      env: { ...process.env, STICK_CODE_HEALTH_FORCE_NPX_STAGE: '1', STICK_CODE_HEALTH_HOME: stagedHome },
      encoding: 'utf8',
      shell: false,
    });
    assert.equal(inst.status, 0, inst.stderr);
    const hooksCfg = JSON.parse(fs.readFileSync(path.join(proj, '.cursor', 'hooks.json'), 'utf8'));
    assert.ok(hooksCfg.hooks.afterFileEdit[0].command.includes(stagedHome.replace(/\\/g, '/')));
    assert.ok(fs.existsSync(path.join(stagedHome, 'hooks', 'adapter.mjs')));

    // Regression: projects residing under /tmp/ or /build/ parent directories must NOT be skipped by adapter.mjs
    const tmpParentProj = path.join(root, 'tmp', 'demo-proj');
    const badFile = path.join(tmpParentProj, 'src', 'bad.js');
    fs.mkdirSync(path.dirname(badFile), { recursive: true });
    fs.writeFileSync(path.join(tmpParentProj, 'package.json'), JSON.stringify({ name: 'tmp-demo', type: 'module' }));
    fs.writeFileSync(badFile, `export function f(el, x) { el.${INNER_HTML} = x; }\n`);
    const adapterPath = path.join(TOOL_ROOT, 'hooks', 'adapter.mjs');
    const hookRes = spawnSync(process.execPath, [adapterPath, '--harness', 'claude-code'], {
      input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: badFile }, cwd: tmpParentProj }),
      encoding: 'utf8',
      shell: false,
    });
    assert.equal(hookRes.status, 0, hookRes.stderr);
    const hookOut = JSON.parse(hookRes.stdout);
    assert.match(hookOut.hookSpecificOutput?.additionalContext || '', /HTML injection/);
  });
});
