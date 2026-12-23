import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanFileSecurity } from '../core/providers/js-ts/security.mjs';
import { updateCodeMapForFile, formatCodeMapDigest } from '../core/providers/js-ts/reuse.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOL_ROOT = path.resolve(TEST_DIR, '..');
const CLI_PATH = path.join(TOOL_ROOT, 'bin', 'cli.mjs');
const ADAPTER_PATH = path.join(TOOL_ROOT, 'hooks', 'adapter.mjs');
const INNER_HTML = ['inner', 'HTML'].join('');

function withTemp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sch-v107-'));
  const cacheDir = path.join(dir, '.cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  try { return fn(dir, cacheDir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function writeFiles(baseDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(baseDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function runCli(args, cacheDir) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: TOOL_ROOT,
    env: { ...process.env, STICK_CODE_HEALTH_CACHE: cacheDir },
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
}

test('v1.0.7: 0-file audit fails instead of returning fake 100/100 Grade A', () => {
  withTemp((root, cacheDir) => {
    const emptyProj = path.join(root, 'empty-wrapper');
    fs.mkdirSync(emptyProj, { recursive: true });
    const res = runCli(['audit', emptyProj, '--offline', '--json'], cacheDir);
    assert.equal(res.status, 1);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.empty, true);
    assert.equal(parsed.metrics.files, 0);
    assert.equal(parsed.metrics.score, 0);
    assert.equal(parsed.metrics.grade, 'N/A');
  });
});

test('v1.0.7: static literal innerHTML is not a false positive while dynamic innerHTML still triggers', () => {
  const staticOk = [
    `el.${INNER_HTML} = '<svg><circle r="4"/></svg>';`,
    `el.${INNER_HTML} = "<span>OK</span>";`,
    `el.${INNER_HTML} = \`<div>static</div>\`;`,
  ].join('\n');
  assert.equal(scanFileSecurity('src/ui.ts', staticOk).sinks.length, 0);

  const dynamicBad = [
    `el.${INNER_HTML} = \`<div>\${userName}</div>\`;`,
    `el.${INNER_HTML} = '<b>' + title + '</b>';`,
  ].join('\n');
  assert.equal(scanFileSecurity('src/ui.ts', dynamicBad).sinks.length, 2);
});

test('v1.0.7: live Code Map generation, incremental update, and SessionStart/PreInvocation digest injection', () => {
  withTemp((root, cacheDir) => {
    const proj = path.join(root, 'game');
    const artifactDir = path.join(root, 'artifacts');
    writeFiles(proj, {
      'package.json': JSON.stringify({ name: 'demo-game', type: 'module' }),
      'src/sim/math.js': '/** Clamp value to [min, max] */\nexport function clampValue(v, min, max) {\n  return Math.max(min, Math.min(max, v));\n}\n',
      'src/ui/hud.js': 'export const formatHp = (hp, max) => `${hp}/${max}`;\n',
    });

    const mapRes = runCli(['map', proj], cacheDir);
    assert.equal(mapRes.status, 0, mapRes.stderr);
    const mapPath = path.join(proj, '.agents', 'CODE_MAP.md');
    assert.ok(fs.existsSync(mapPath));
    const mapText = fs.readFileSync(mapPath, 'utf8');
    assert.match(mapText, /## src\/sim/);
    assert.match(mapText, /L2:clampValue\(v, min, max\)/);
    assert.match(mapText, /Clamp value to \[min, max\]/);
    assert.match(mapText, /formatHp\(hp, max\)/);

    // Incremental update on edited file
    writeFiles(proj, {
      'src/sim/math.js': 'export function lerpValue(a, b, t) {\n  return a + (b - a) * t;\n}\n',
    });
    assert.equal(updateCodeMapForFile(proj, path.join(proj, 'src/sim/math.js')), true);
    const updated = fs.readFileSync(mapPath, 'utf8');
    assert.match(updated, /lerpValue\(a, b, t\)/);
    assert.ok(!updated.includes('clampValue'));

    // Digest + SessionStart injection (once per conversation)
    const digest = formatCodeMapDigest(proj);
    assert.ok(digest && digest.includes('.agents/CODE_MAP.md'));

    const ss1 = spawnSync(process.execPath, [ADAPTER_PATH, '--harness', 'antigravity'], {
      input: JSON.stringify({ hookEventName: 'SessionStart', conversationId: 'c-map', artifactDirectoryPath: artifactDir, workspaceRoots: [proj] }),
      encoding: 'utf8', shell: false, windowsHide: true,
    });
    assert.equal(ss1.status, 0);
    assert.match(JSON.parse(ss1.stdout).injectSteps[0].systemMessage.systemMessage, /CODE_MAP\.md/);

    // Subsequent PreInvocation should not re-inject map
    const pre = spawnSync(process.execPath, [ADAPTER_PATH, '--harness', 'antigravity'], {
      input: JSON.stringify({ hookEventName: 'PreInvocation', conversationId: 'c-map', artifactDirectoryPath: artifactDir, workspaceRoots: [proj] }),
      encoding: 'utf8', shell: false, windowsHide: true,
    });
    assert.deepEqual(JSON.parse(pre.stdout), {});

    // Lazy call_mcp_tool unwrapping + snake_case support
    writeFiles(proj, { 'src/ui/bad.js': `export function x(el, v) { el.${INNER_HTML} = v; }\n` });
    const postLazy = spawnSync(process.execPath, [ADAPTER_PATH, '--harness', 'antigravity'], {
      input: JSON.stringify({
        hook_event_name: 'PostToolUse',
        conversation_id: 'c-lazy',
        artifact_directory_path: artifactDir,
        tool_name: 'call_mcp_tool',
        tool_input: {
          ServerName: 'agy-fast_fast',
          ToolName: 'fast_apply_edits',
          Arguments: { cwd: proj, edits: [{ path: 'src/ui/bad.js' }] },
        },
      }),
      encoding: 'utf8', shell: false, windowsHide: true,
    });
    assert.equal(postLazy.status, 0);
    const preLazy = spawnSync(process.execPath, [ADAPTER_PATH, '--harness', 'antigravity'], {
      input: JSON.stringify({ hookEventName: 'PreInvocation', conversationId: 'c-lazy', artifactDirectoryPath: artifactDir }),
      encoding: 'utf8', shell: false, windowsHide: true,
    });
    const lazyMsg = JSON.parse(preLazy.stdout).injectSteps[0].systemMessage.systemMessage;
    assert.match(lazyMsg, /\[stick-code-health\]/);
    assert.match(lazyMsg, /\[security\]/);
  });
});

test('v1.0.7: oxlint configWarning + actionable Knip/DuplicateExports in --full report', () => {
  withTemp((root, cacheDir) => {
    const proj = path.join(root, 'lint-warn');
    writeFiles(proj, {
      'package.json': JSON.stringify({ name: 'lint-warn', type: 'module', main: 'src/index.js' }),
      '.oxlintrc.json': JSON.stringify({ rules: { eqeqeq: 'error' } }),
      'src/index.js': 'export function keepMe() { return 1; }\n',
      'src/a.js': 'export function sharedHelper(x) { return x + 1; }\n',
      'src/b.js': 'export function sharedHelper(x) { return x + 2; }\n',
    });
    const res = runCli(['audit', proj, '--offline', '--full', '--no-save'], cacheDir);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Config Warning:/);
    assert.match(res.stdout, /## Duplicate Export Names/);
    assert.match(res.stdout, /sharedHelper/);
  });
});
