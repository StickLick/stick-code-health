#!/usr/bin/env node
/**
 * Cross-platform installer for stick-code-health across AI coding harnesses.
 * Usage: node scripts/install.mjs --harness <antigravity|claude-code|cursor|universal|git-hook>
 *        [--project <dir>] [--global] [--dest <dir>] [--dry-run] [--help]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOL_ROOT = path.resolve(SCRIPT_DIR, '..');
const VALID_HARNESSES = new Set(['antigravity', 'claude-code', 'cursor', 'universal', 'git-hook']);
const SKIP_NAMES = new Set(['node_modules', '.git', 'dist-bundles', 'test', '.DS_Store']);
const SECRET_RE = /^(\.env($|\.)|.*\.local\.json$|.*\.(key|pem)$|id_rsa)/i;
const MARKER_START = '<!-- stick-code-health:start -->';
const MARKER_END = '<!-- stick-code-health:end -->';
const HOOK_MARKER = '# stick-code-health-managed';

const toPosix = (p) => p.replace(/\\/g, '/');
const escapeShDouble = (s) => s.replace(/([\\"$`])/g, '\\$1');

function isEphemeralNpxRoot(dir) {
  return /[\\/]_npx[\\/]/.test(dir) || process.env.STICK_CODE_HEALTH_FORCE_NPX_STAGE === '1';
}

function resolveStableToolRoot(dryRun) {
  if (!isEphemeralNpxRoot(TOOL_ROOT)) return TOOL_ROOT;
  const stableDest = process.env.STICK_CODE_HEALTH_HOME
    ? path.resolve(process.env.STICK_CODE_HEALTH_HOME)
    : path.join(os.homedir(), '.stick-code-health');
  const entries = ['core', 'bin', 'hooks', 'presets', 'skills', 'rules', 'adapters', '.claude-plugin', 'plugin.json', 'hooks.json', 'package.json', 'LICENSE'];
  for (const rel of entries) {
    const src = path.join(TOOL_ROOT, rel);
    if (fs.existsSync(src)) copyTree(src, path.join(stableDest, rel), dryRun);
  }
  console.log(`Detected ephemeral npx cache; staged persistent runtime at ${stableDest}`);
  if (!dryRun && !fs.existsSync(path.join(stableDest, 'node_modules'))) {
    console.log(`Note: run "npm install --omit=dev" in ${stableDest} for bundled static analysis binaries.`);
  }
  return stableDest;
}

function printHelp() {
  console.log(`Usage:
  node scripts/install.mjs --harness <name> [options]

Harnesses:
  antigravity   Copy plugin bundle into ~/.gemini/config/plugins/stick-code-health (or --dest)
  claude-code   Install skill + merge .claude/settings.local.json hook (and print plugin-dir cmd)
  cursor        Install .cursor/rules, .cursor/skills, and merge .cursor/hooks.json
  universal     Install .agents/skills/stick-code-health/SKILL.md and merge AGENTS.md snippet
  git-hook      Install executable .git/hooks/pre-commit (backs up existing unmanaged hook)

Options:
  --project <dir>   Target project directory (default: cwd)
  --global          Install globally where supported (claude-code / antigravity)
  --dest <dir>      Override destination directory
  --dry-run         Preview actions without writing files
  --help            Show this help message`);
}

function parseArgs(argv) {
  const opts = { harness: '', project: process.cwd(), global: false, dest: '', dryRun: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--global') opts.global = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--harness' && argv[i + 1]) opts.harness = argv[++i];
    else if (a.startsWith('--harness=')) opts.harness = a.slice(10);
    else if (a === '--project' && argv[i + 1]) opts.project = argv[++i];
    else if (a.startsWith('--project=')) opts.project = a.slice(10);
    else if (a === '--dest' && argv[i + 1]) opts.dest = argv[++i];
    else if (a.startsWith('--dest=')) opts.dest = a.slice(7);
    else throw new Error(`Unknown argument: ${a}`);
  }
  opts.project = path.resolve(opts.project);
  if (opts.dest) opts.dest = path.resolve(opts.dest);
  return opts;
}

function requireAsset(relPath) {
  const full = path.join(TOOL_ROOT, relPath);
  if (!fs.existsSync(full)) {
    throw new Error(`Missing source asset "${relPath}" in ${TOOL_ROOT}. Run from the full repository or matching harness bundle.`);
  }
  return full;
}

function writeText(target, content, dryRun, mode) {
  if (dryRun) {
    console.log(`[dry-run] write ${target}`);
    return;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
  if (mode !== undefined) fs.chmodSync(target, mode);
  console.log(`wrote ${target}`);
}

function copyFileSafe(src, dst, dryRun) {
  if (!fs.existsSync(src)) throw new Error(`Missing source file: ${src}`);
  if (path.resolve(src) === path.resolve(dst)) {
    console.log(`skip identical path ${dst}`);
    return;
  }
  if (SECRET_RE.test(path.basename(dst)) && fs.existsSync(dst)) {
    console.log(`skip existing secret-like file ${dst}`);
    return;
  }
  if (dryRun) {
    console.log(`[dry-run] copy ${dst}`);
    return;
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  console.log(`copied ${dst}`);
}

function copyTree(src, dst, dryRun) {
  if (!fs.existsSync(src)) return;
  if (fs.statSync(src).isFile()) return copyFileSafe(src, dst, dryRun);
  if (!dryRun) fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (SKIP_NAMES.has(entry.name)) continue;
    copyTree(path.join(src, entry.name), path.join(dst, entry.name), dryRun);
  }
}

function installSkillFile(dst, dryRun, toolRoot = TOOL_ROOT) {
  const src = requireAsset(path.join('skills', 'stick-code-health', 'SKILL.md'));
  if (path.resolve(src) === path.resolve(dst)) {
    console.log(`skip identical path ${dst}`);
    return;
  }
  const rendered = fs.readFileSync(src, 'utf8').replaceAll('<toolDir>', () => toPosix(toolRoot));
  writeText(dst, rendered, dryRun);
}

function readJsonOrEmpty(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const text = fs.readFileSync(filePath, 'utf8').trim();
  return text ? JSON.parse(text) : {};
}

function resolveGitHooksDir(projectDir) {
  const dotGit = path.join(projectDir, '.git');
  if (!fs.existsSync(dotGit)) throw new Error(`No .git entry found at ${projectDir}`);
  let gitDir = dotGit;
  if (fs.statSync(dotGit).isFile()) {
    const content = fs.readFileSync(dotGit, 'utf8');
    const match = content.match(/^gitdir:\s*(.+)$/m);
    if (!match) throw new Error(`Invalid .git file at ${dotGit}`);
    gitDir = path.resolve(projectDir, match[1].trim());
  }
  const commonDirFile = path.join(gitDir, 'commondir');
  if (fs.existsSync(commonDirFile)) {
    const commonDir = path.resolve(gitDir, fs.readFileSync(commonDirFile, 'utf8').trim());
    return path.join(commonDir, 'hooks');
  }
  return path.join(gitDir, 'hooks');
}

function installAntigravity(opts) {
  const dest = opts.dest || path.join(os.homedir(), '.gemini', 'config', 'plugins', 'stick-code-health');
  const required = ['core', 'bin', 'hooks/adapter.mjs', 'presets', 'skills', 'rules', 'plugin.json', 'hooks.json', 'package.json', 'LICENSE'];
  for (const rel of required) copyTree(requireAsset(rel), path.join(dest, rel), opts.dryRun);
  const readme = path.join(TOOL_ROOT, 'README.md');
  if (fs.existsSync(readme)) copyFileSafe(readme, path.join(dest, 'README.md'), opts.dryRun);
  if (!fs.existsSync(path.join(dest, 'node_modules')) && !opts.dryRun) {
    console.log(`Note: run "npm install --omit=dev" in ${dest} if static analysis tools are not installed in target projects.`);
  }
  console.log(`Antigravity plugin installed to: ${dest}`);
}

function installClaudeCode(opts) {
  requireAsset(path.join('hooks', 'adapter.mjs'));
  const stableRoot = resolveStableToolRoot(opts.dryRun);
  const adapterPath = path.join(stableRoot, 'hooks', 'adapter.mjs');
  const adapterCmd = `node "${toPosix(adapterPath)}" --harness claude-code`;
  const skillDst = opts.dest
    ? path.join(opts.dest, 'SKILL.md')
    : opts.global
      ? path.join(os.homedir(), '.claude', 'skills', 'stick-code-health', 'SKILL.md')
      : path.join(opts.project, '.claude', 'skills', 'stick-code-health', 'SKILL.md');
  installSkillFile(skillDst, opts.dryRun, stableRoot);

  if (!opts.global) {
    const settingsPath = path.join(opts.project, '.claude', 'settings.local.json');
    const settings = readJsonOrEmpty(settingsPath);
    settings.hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
    const post = Array.isArray(settings.hooks.PostToolUse) ? settings.hooks.PostToolUse : [];
    const isManaged = (h) => String(h?.command || '').includes('hooks/adapter.mjs') && String(h?.command || '').includes('claude-code');
    let updated = false;
    for (const group of post) {
      if (!Array.isArray(group?.hooks)) continue;
      for (const h of group.hooks) {
        if (isManaged(h)) {
          if (h.command !== adapterCmd) h.command = adapterCmd;
          updated = true;
        }
      }
    }
    if (!updated) {
      post.push({ matcher: 'Edit|Write|MultiEdit', hooks: [{ type: 'command', command: adapterCmd, timeout: 8 }] });
    }
    settings.hooks.PostToolUse = post;
    writeText(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, opts.dryRun);
  }
  console.log(`Or load natively in Claude Code via: claude --plugin-dir "${toPosix(stableRoot)}"`);
}

function installCursor(opts) {
  const cursorDir = opts.dest || path.join(opts.project, '.cursor');
  const ruleSrc = requireAsset(path.join('adapters', 'cursor', 'stick-code-health.mdc'));
  requireAsset(path.join('hooks', 'adapter.mjs'));
  const stableRoot = resolveStableToolRoot(opts.dryRun);
  const adapterPath = path.join(stableRoot, 'hooks', 'adapter.mjs');
  copyFileSafe(ruleSrc, path.join(cursorDir, 'rules', 'stick-code-health.mdc'), opts.dryRun);
  installSkillFile(path.join(cursorDir, 'skills', 'stick-code-health', 'SKILL.md'), opts.dryRun, stableRoot);

  const hooksPath = path.join(cursorDir, 'hooks.json');
  const hooksCfg = readJsonOrEmpty(hooksPath);
  hooksCfg.version = hooksCfg.version ?? 1;
  hooksCfg.hooks = hooksCfg.hooks && typeof hooksCfg.hooks === 'object' ? hooksCfg.hooks : {};
  const list = Array.isArray(hooksCfg.hooks.afterFileEdit) ? hooksCfg.hooks.afterFileEdit : [];
  const cmd = `node "${toPosix(adapterPath)}" --harness cursor`;
  const idx = list.findIndex((h) => String(h?.command || '').includes('hooks/adapter.mjs') && String(h?.command || '').includes('cursor'));
  if (idx >= 0) list[idx] = { ...list[idx], command: cmd };
  else list.push({ command: cmd });
  hooksCfg.hooks.afterFileEdit = list;
  writeText(hooksPath, `${JSON.stringify(hooksCfg, null, 2)}\n`, opts.dryRun);
}

function installUniversal(opts) {
  const base = opts.dest || opts.project;
  const snippetSrc = requireAsset(path.join('adapters', 'universal', 'AGENTS.snippet.md'));
  const stableRoot = resolveStableToolRoot(opts.dryRun);
  installSkillFile(path.join(base, '.agents', 'skills', 'stick-code-health', 'SKILL.md'), opts.dryRun, stableRoot);
  const snippet = fs.readFileSync(snippetSrc, 'utf8').trim();
  const agentsPath = path.join(base, 'AGENTS.md');
  if (!fs.existsSync(agentsPath)) return writeText(agentsPath, `${snippet}\n`, opts.dryRun);

  const current = fs.readFileSync(agentsPath, 'utf8');
  const start = current.indexOf(MARKER_START);
  const endIdx = start >= 0 ? current.indexOf(MARKER_END, start) : -1;
  if (start >= 0 && endIdx >= 0) {
    const next = `${current.slice(0, start)}${snippet}${current.slice(endIdx + MARKER_END.length)}`;
    if (next === current) console.log(`snippet already up to date in ${agentsPath}`);
    else writeText(agentsPath, next, opts.dryRun);
    return;
  }
  const sep = current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n';
  writeText(agentsPath, `${current}${sep}${snippet}\n`, opts.dryRun);
}

function installGitHook(opts) {
  const templateSrc = requireAsset(path.join('adapters', 'universal', 'pre-commit.sh'));
  const stableRoot = resolveStableToolRoot(opts.dryRun);
  const hooksDir = resolveGitHooksDir(opts.project);
  const hookPath = path.join(hooksDir, 'pre-commit');
  if (fs.existsSync(hookPath)) {
    const prev = fs.readFileSync(hookPath, 'utf8');
    if (!prev.includes(HOOK_MARKER)) {
      let bakPath = `${hookPath}.bak`;
      if (fs.existsSync(bakPath)) bakPath = `${hookPath}.bak.${Date.now()}`;
      if (opts.dryRun) console.log(`[dry-run] backup ${hookPath} -> ${bakPath}`);
      else {
        fs.copyFileSync(hookPath, bakPath);
        console.log(`backed up existing pre-commit to ${bakPath}`);
      }
    }
  }
  const template = fs.readFileSync(templateSrc, 'utf8').replace(/\r\n/g, '\n');
  const script = template.replace('<TOOL_ROOT>', () => escapeShDouble(toPosix(stableRoot)));
  writeText(hookPath, script, opts.dryRun, 0o755);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.harness) {
    printHelp();
    process.exit(opts.help ? 0 : 1);
  }
  if (!VALID_HARNESSES.has(opts.harness)) {
    throw new Error(`Unsupported harness "${opts.harness}". Expected one of: ${[...VALID_HARNESSES].join(', ')}`);
  }
  if (opts.harness === 'antigravity') installAntigravity(opts);
  else if (opts.harness === 'claude-code') installClaudeCode(opts);
  else if (opts.harness === 'cursor') installCursor(opts);
  else if (opts.harness === 'universal') installUniversal(opts);
  else if (opts.harness === 'git-hook') installGitHook(opts);
}

try { main(); } catch (err) {
  console.error(`[stick-code-health install] ${err.message}`);
  process.exit(1);
}
