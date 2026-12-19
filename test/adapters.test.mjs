import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOL_ROOT = path.resolve(TEST_DIR, '..');
const ADAPTER_PATH = path.join(TOOL_ROOT, 'hooks', 'adapter.mjs');
const INSTALL_PATH = path.join(TOOL_ROOT, 'scripts', 'install.mjs');
const BUILD_DIST_PATH = path.join(TOOL_ROOT, 'scripts', 'build-dist.mjs');

const FAKE_GH_TOKEN = 'gh' + 'p_' + 'cD4e'.repeat(9);
const INNER_HTML = 'inner' + 'HTML';

function makeTempDir(prefix = 'sch-adapt-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withTemp(fn) {
  const dir = makeTempDir();
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeFiles(baseDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(baseDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function runAdapter(harness, input, { cwd = TOOL_ROOT } = {}) {
  const args = harness ? [ADAPTER_PATH, '--harness', harness] : [ADAPTER_PATH];
  const res = spawnSync(process.execPath, args, {
    cwd,
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  return res;
}

function runInstall(args) {
  return spawnSync(process.execPath, [INSTALL_PATH, ...args], {
    cwd: TOOL_ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
}

test('adapter antigravity: PostToolUse queues notices, PreInvocation flushes once with no dupes', () => {
  withTemp((root) => {
    const proj = path.join(root, 'app');
    const artifactDir = path.join(root, 'artifacts');
    writeFiles(proj, {
      'package.json': JSON.stringify({ name: 'app' }),
      'src/dirty.js': `export const tok = '${FAKE_GH_TOKEN}';\nel.${INNER_HTML} = x;\n`,
      'dist/bundle.js': `export const tok = '${FAKE_GH_TOKEN}';\n`,
    });

    const post = runAdapter('antigravity', {
      hookEventName: 'PostToolUse',
      conversationId: 'conv-1',
      artifactDirectoryPath: artifactDir,
      toolCall: { name: 'edit_file', args: { Path: path.join(proj, 'src/dirty.js') } },
    });
    assert.equal(post.status, 0);
    assert.deepEqual(JSON.parse(post.stdout), {});

    const pre1 = runAdapter('antigravity', {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-1',
      artifactDirectoryPath: artifactDir,
    });
    assert.equal(pre1.status, 0);
    const out1 = JSON.parse(pre1.stdout);
    const msg = out1.injectSteps[0].systemMessage.systemMessage;
    assert.match(msg, /\[stick-code-health\]/);
    assert.match(msg, /\[secret\]/);
    assert.match(msg, /\[security\]/);
    const secretLines = msg.split('\n').filter((l) => l.includes('[secret]'));
    assert.equal(secretLines.length, 1, `Duplicate secret lines found: ${msg}`);

    const pre2 = runAdapter('antigravity', {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-1',
      artifactDirectoryPath: artifactDir,
    });
    assert.equal(pre2.status, 0);
    assert.deepEqual(JSON.parse(pre2.stdout), {});

    // Ignored dist/ path must be skipped
    const distPost = runAdapter('antigravity', {
      hookEventName: 'PostToolUse',
      conversationId: 'conv-2',
      artifactDirectoryPath: artifactDir,
      toolCall: { name: 'write_file', args: { path: path.join(proj, 'dist/bundle.js') } },
    });
    assert.deepEqual(JSON.parse(distPost.stdout), {});
    const distPre = runAdapter('antigravity', {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-2',
      artifactDirectoryPath: artifactDir,
    });
    assert.deepEqual(JSON.parse(distPre.stdout), {});

    // Priority check: [secret] must survive MAX_NOTICES truncation even after many noisy files
    const noisyFiles = {};
    const noisyEdits = [];
    for (let i = 0; i < 10; i++) {
      const rel = `src/big${i}.js`;
      noisyFiles[rel] = `export const v${i} = ${i};\n`.repeat(510);
      noisyEdits.push({ path: path.join(proj, rel) });
    }
    noisyFiles['src/late-secret.js'] = `export const leaked = '${FAKE_GH_TOKEN}';\n`;
    noisyEdits.push({ path: path.join(proj, 'src/late-secret.js') });
    writeFiles(proj, noisyFiles);
    runAdapter('antigravity', {
      hookEventName: 'PostToolUse',
      conversationId: 'conv-prio',
      artifactDirectoryPath: artifactDir,
      toolCall: { name: 'mcp_agy-fast_fast_apply_edits', args: { edits: noisyEdits } },
    });
    const prioPre = JSON.parse(runAdapter('antigravity', {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-prio',
      artifactDirectoryPath: artifactDir,
    }).stdout);
    const prioLines = prioPre.injectSteps[0].systemMessage.systemMessage.split('\n').filter((l) => l.startsWith('- '));
    assert.equal(prioLines.length, 8);
    assert.match(prioLines[0], /^- \[secret\]/);
  });
});

test('adapter antigravity: apply_edits JSON string + multi-project cwd auto-inference', () => {
  withTemp((root) => {
    const p1 = path.join(root, 'p1');
    const p2 = path.join(root, 'p2');
    const artifactDir = path.join(root, 'artifacts');
    writeFiles(p1, {
      'package.json': JSON.stringify({ name: 'p1' }),
      'src/a.js': `export const a = (el, v) => { el.${INNER_HTML} = v; };\n`,
    });
    writeFiles(p2, {
      'package.json': JSON.stringify({ name: 'p2' }),
      'src/b.js': `export const key = '${FAKE_GH_TOKEN}';\n`,
    });

    const editsJson = JSON.stringify([
      { path: path.join(p1, 'src/a.js') },
      { path: path.join(p2, 'src/b.js') },
    ]);
    const post = runAdapter('antigravity', {
      hookEventName: 'PostToolUse',
      conversationId: 'conv-multi',
      artifactDirectoryPath: artifactDir,
      toolCall: { name: 'mcp_agy-fast_fast_apply_edits', args: { edits: editsJson } },
    });
    assert.equal(post.status, 0);
    assert.deepEqual(JSON.parse(post.stdout), {});

    const pre = runAdapter('antigravity', {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-multi',
      artifactDirectoryPath: artifactDir,
    });
    const msg = JSON.parse(pre.stdout).injectSteps[0].systemMessage.systemMessage;
    assert.match(msg, /src\/a\.js/);
    assert.match(msg, /src\/b\.js/);
  });
});

test('adapter claude-code, cursor, and empty/invalid stdin fail-open', () => {
  withTemp((root) => {
    const proj = path.join(root, 'app');
    const dirty = path.join(proj, 'src/dirty.js');
    const clean = path.join(proj, 'src/clean.js');
    writeFiles(proj, {
      'package.json': JSON.stringify({ name: 'app' }),
      'src/dirty.js': `export function bad(el, v) { el.${INNER_HTML} = v; }\n`,
      'src/clean.js': 'export const ok = 42;\n',
    });

    const ccDirty = runAdapter('claude-code', { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: dirty }, cwd: proj });
    assert.equal(ccDirty.status, 0);
    const ccOut = JSON.parse(ccDirty.stdout);
    assert.equal(ccOut.hookSpecificOutput.hookEventName, 'PostToolUse');
    assert.match(ccOut.hookSpecificOutput.additionalContext, /\[security\]/);

    const ccClean = runAdapter('claude-code', { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: clean }, cwd: proj });
    assert.deepEqual(JSON.parse(ccClean.stdout), {});

    const curDirty = runAdapter('cursor', { hook_event_name: 'afterFileEdit', file_path: dirty, cwd: proj });
    assert.equal(curDirty.status, 0);
    assert.match(JSON.parse(curDirty.stdout).additional_context, /\[security\]/);
    assert.match(curDirty.stderr, /\[stick-code-health\]/);

    const curClean = runAdapter('cursor', { hook_event_name: 'afterFileEdit', file_path: clean, cwd: proj });
    assert.deepEqual(JSON.parse(curClean.stdout), {});
    assert.equal(curClean.stderr, '');

    for (const bad of ['', 'not-json{{{']) {
      const r = runAdapter('', bad);
      assert.equal(r.status, 0);
      assert.deepEqual(JSON.parse(r.stdout), {});
    }
  });
});

test('install.mjs: cursor, claude-code, universal, git-hook, antigravity', () => {
  withTemp((root) => {
    // Cursor + idempotent user hook preservation
    const curProj = path.join(root, 'cur');
    writeFiles(curProj, {
      '.cursor/hooks.json': JSON.stringify({ version: 1, hooks: { afterFileEdit: [{ command: 'echo user-hook' }] } }),
    });
    assert.equal(runInstall(['--harness', 'cursor', '--project', curProj]).status, 0);
    assert.equal(runInstall(['--harness', 'cursor', '--project', curProj]).status, 0);
    assert.ok(fs.existsSync(path.join(curProj, '.cursor/rules/stick-code-health.mdc')));
    const curSkill = fs.readFileSync(path.join(curProj, '.cursor/skills/stick-code-health/SKILL.md'), 'utf8');
    assert.ok(!curSkill.includes('<toolDir>'));
    const curHooks = JSON.parse(fs.readFileSync(path.join(curProj, '.cursor/hooks.json'), 'utf8'));
    assert.equal(curHooks.hooks.afterFileEdit.length, 2);
    assert.equal(curHooks.hooks.afterFileEdit[0].command, 'echo user-hook');

    // Claude Code + idempotency
    const ccProj = path.join(root, 'cc');
    assert.equal(runInstall(['--harness', 'claude-code', '--project', ccProj]).status, 0);
    assert.equal(runInstall(['--harness', 'claude-code', '--project', ccProj]).status, 0);
    const ccSkill = fs.readFileSync(path.join(ccProj, '.claude/skills/stick-code-health/SKILL.md'), 'utf8');
    assert.ok(!ccSkill.includes('<toolDir>'));
    const ccSettings = JSON.parse(fs.readFileSync(path.join(ccProj, '.claude/settings.local.json'), 'utf8'));
    assert.equal(ccSettings.hooks.PostToolUse.length, 1);

    // Universal + idempotent AGENTS.md marker block
    const uniProj = path.join(root, 'uni');
    writeFiles(uniProj, { 'AGENTS.md': '# Existing\n' });
    assert.equal(runInstall(['--harness', 'universal', '--project', uniProj]).status, 0);
    assert.equal(runInstall(['--harness', 'universal', '--project', uniProj]).status, 0);
    const uniSkill = fs.readFileSync(path.join(uniProj, '.agents/skills/stick-code-health/SKILL.md'), 'utf8');
    assert.ok(!uniSkill.includes('<toolDir>'));
    const agentsMd = fs.readFileSync(path.join(uniProj, 'AGENTS.md'), 'utf8');
    assert.equal((agentsMd.match(/stick-code-health:start/g) || []).length, 1);

    // Git hook with LF line endings and marker
    const gitProj = path.join(root, 'gitrepo');
    fs.mkdirSync(gitProj, { recursive: true });
    assert.equal(spawnSync('git', ['init'], { cwd: gitProj, shell: false, windowsHide: true }).status, 0);
    assert.equal(runInstall(['--harness', 'git-hook', '--project', gitProj]).status, 0);
    const hookText = fs.readFileSync(path.join(gitProj, '.git/hooks/pre-commit'), 'utf8');
    assert.ok(hookText.includes('# stick-code-health-managed'));
    assert.ok(!hookText.includes('\r\n'));

    // Antigravity plugin destination
    const agDest = path.join(root, 'ag-plugin');
    assert.equal(runInstall(['--harness', 'antigravity', '--dest', agDest]).status, 0);
    for (const rel of ['plugin.json', 'hooks.json', 'hooks/adapter.mjs', 'core/runner.mjs', 'bin/cli.mjs', 'skills/stick-code-health/SKILL.md', 'rules/AGENTS.md']) {
      assert.ok(fs.existsSync(path.join(agDest, rel)), `Missing ${rel}`);
    }
  });
});

test('build-dist.mjs produces 4 isolated harness bundles and manifest.json', () => {
  const res = spawnSync(process.execPath, [BUILD_DIST_PATH], {
    cwd: TOOL_ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  assert.equal(res.status, 0, res.stderr);

  const distRoot = path.join(TOOL_ROOT, 'dist-bundles');
  const manifestPath = path.join(distRoot, 'manifest.json');
  assert.ok(fs.existsSync(manifestPath));
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const names = manifest.bundles.map((b) => b.name);

  for (const expected of [
    'stick-code-health-antigravity',
    'stick-code-health-claude-code',
    'stick-code-health-cursor',
    'stick-code-health-universal',
  ]) {
    assert.ok(names.includes(expected), `Missing bundle ${expected}`);
    assert.ok(fs.existsSync(path.join(distRoot, expected)), `Missing dir ${expected}`);
  }

  assert.ok(fs.existsSync(path.join(distRoot, 'stick-code-health-claude-code/hooks/hooks.json')));
  assert.ok(!fs.existsSync(path.join(distRoot, 'stick-code-health-antigravity/hooks/hooks.json')));
  assert.ok(!fs.existsSync(path.join(distRoot, 'stick-code-health-cursor/hooks/hooks.json')));
});
