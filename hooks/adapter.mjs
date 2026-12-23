#!/usr/bin/env node
/**
 * Universal passive hook router for stick-code-health.
 * Supports: antigravity (SessionStart + PostToolUse + PreInvocation), claude-code (PostToolUse), cursor (afterFileEdit).
 * Non-blocking stdin reader + live .agents/CODE_MAP.md sync + append-only queue. Always fails open with `{}`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCheckFiles } from '../core/runner.mjs';
import { DEFAULT_IGNORE_DIRS } from '../core/providers/js-ts/tools.mjs';
import { formatCodeMapDigest, updateCodeMapForFile } from '../core/providers/js-ts/reuse.mjs';

const MAX_LINES = 500;
const MAX_NOTICES = 8;
const CLAUDE_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit']);
const AGY_EDIT_TOOLS = new Set(['edit_file', 'write_file', 'replace_file_content', 'multi_replace_file_content', 'write_to_file']);
const AGY_FOOTER = '\nInclude 1 ultra-brief `Code Health:` line under `### Ошибки и сложности`.';

function readStdinJson(timeoutMs = 700) {
  return new Promise((resolve) => {
    let buf = '';
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners();
      try { process.stdin.pause(); } catch { /* ignore */ }
      resolve(val);
    };
    const timer = setTimeout(() => finish(buf), timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      const trimmed = buf.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          JSON.parse(trimmed);
          finish(trimmed);
        } catch {
          // Wait for remaining chunks
        }
      }
    });
    process.stdin.on('end', () => finish(buf));
    process.stdin.on('error', () => finish(''));
    process.stdin.resume();
  });
}

function parseJsonObject(val) {
  if (val && typeof val === 'object' && !Array.isArray(val)) return val;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function parseEditsArray(edits) {
  if (Array.isArray(edits)) return edits;
  if (typeof edits === 'string') {
    try {
      const parsed = JSON.parse(edits);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseHarnessArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--harness' && argv[i + 1]) return argv[i + 1].trim().toLowerCase();
    if (arg.startsWith('--harness=')) return arg.slice('--harness='.length).trim().toLowerCase();
  }
  return '';
}

function detectHarness(payload) {
  const ev = payload?.hookEventName || '';
  const evSnake = payload?.hook_event_name || '';
  if (ev === 'PreInvocation' || ev === 'SessionStart' || payload?.toolCall || payload?.tool_call) return 'antigravity';
  if (evSnake === 'PostToolUse' || payload?.tool_input) return 'claude-code';
  if (evSnake === 'afterFileEdit' || typeof payload?.file_path === 'string') return 'cursor';
  return '';
}

function isPluginInternalDir(dir) {
  const norm = String(dir || '').replace(/\\/g, '/').toLowerCase();
  return norm.includes('/.gemini/config/plugins/');
}

function hasProjectMarker(dir) {
  return fs.existsSync(path.join(dir, 'package.json')) || fs.existsSync(path.join(dir, 'tsconfig.json'));
}

function findProjectDir(filePath, baseDir) {
  let dir = path.dirname(filePath);
  for (let i = 0; i < 16; i += 1) {
    if (hasProjectMarker(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (baseDir && !isPluginInternalDir(baseDir) && hasProjectMarker(baseDir)) return baseDir;
  return path.dirname(filePath);
}

function resolveExistingFiles(rawPaths, baseDir) {
  const safeBase = baseDir && !isPluginInternalDir(baseDir) ? baseDir : '';
  const out = [];
  const seen = new Set();
  for (const raw of rawPaths) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const abs = path.isAbsolute(raw) || !safeBase ? path.resolve(raw) : path.resolve(safeBase, raw);
    if (seen.has(abs)) continue;
    seen.add(abs);
    try {
      if (fs.statSync(abs).isFile()) out.push(abs);
    } catch {
      // Ignore deleted or unreadable paths.
    }
  }
  return out;
}

function noticePriority(line) {
  if (line.startsWith('[secret]')) return 0;
  if (line.startsWith('[security]')) return 1;
  if (line.startsWith('[error]')) return 2;
  if (line.startsWith('[leak]')) return 3;
  if (line.startsWith('[size]') || line.startsWith('[fn]') || line.startsWith('[nesting]')) return 4;
  return 5;
}

function prioritizeNotices(items) {
  return [...new Set(items)]
    .sort((a, b) => noticePriority(a) - noticePriority(b))
    .slice(0, MAX_NOTICES);
}

function collectNoticesAndSyncMap(files, baseDir) {
  if (files.length === 0) return [];
  const groups = new Map();
  for (const file of files) {
    const projectDir = findProjectDir(file, baseDir);
    const rel = path.relative(projectDir, file).replace(/\\/g, '/');
    if (rel.split('/').some((seg) => DEFAULT_IGNORE_DIRS.has(seg))) continue;
    if (!groups.has(projectDir)) groups.set(projectDir, []);
    groups.get(projectDir).push(file);
  }
  const list = [];
  for (const [projectDir, groupFiles] of groups.entries()) {
    for (const file of groupFiles) {
      try { updateCodeMapForFile(projectDir, file); } catch { /* ignore */ }
    }
    const res = runCheckFiles(groupFiles, { projectDir, maxLines: MAX_LINES }) || {};
    if (Array.isArray(res.notices)) list.push(...res.notices.map((s) => String(s).trim()).filter(Boolean));
    if (Array.isArray(res.criticalSecrets)) {
      for (const raw of res.criticalSecrets) {
        const s = typeof raw === 'string' ? raw.trim() : '';
        if (!s) continue;
        const already = list.some((n) => n.startsWith(`[secret] ${s}`));
        if (!already) list.push(s.startsWith('[secret]') ? s : `[secret] ${s}`);
      }
    }
  }
  return prioritizeNotices(list);
}

function formatMessage(notices, withAgyFooter = false) {
  const base = `[stick-code-health] Issues detected in recently edited file(s):\n- ${notices.join('\n- ')}\nFix critical issues (secrets, security, errors) before finishing.`;
  return withAgyFooter ? `${base}${AGY_FOOTER}` : base;
}

function getScratchDir(payload) {
  return payload?.artifactDirectoryPath || payload?.artifact_directory_path
    ? path.join(payload.artifactDirectoryPath || payload.artifact_directory_path, 'scratch')
    : path.join(os.tmpdir(), 'stick-code-health');
}

function getConvKey(payload) {
  return String(payload?.conversationId || payload?.conversation_id || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function getPendingPath(payload) {
  return path.join(getScratchDir(payload), `code-health-pending-${getConvKey(payload)}.jsonl`);
}

function getMapMarkerPath(payload) {
  return path.join(getScratchDir(payload), `code-health-map-sent-${getConvKey(payload)}.flag`);
}

function extractWorkspaceDir(payload) {
  const roots = payload?.workspaceRoots || payload?.workspace_roots || payload?.workspaces;
  if (Array.isArray(roots) && roots.length > 0 && typeof roots[0] === 'string' && !isPluginInternalDir(roots[0])) {
    return roots[0];
  }
  const cwd = payload?.cwd || '';
  if (cwd && !isPluginInternalDir(cwd)) return cwd;
  return '';
}

function extractAgyToolCall(payload) {
  const tc = payload?.toolCall || payload?.tool_call || null;
  let name = String(tc?.name || payload?.tool_name || payload?.toolName || '');
  let args = parseJsonObject(tc?.args ?? tc?.arguments ?? payload?.tool_input ?? payload?.toolInput);
  if (name === 'call_mcp_tool') {
    const innerName = String(args.ToolName || args.toolName || '');
    if (innerName) {
      name = innerName;
      args = parseJsonObject(args.Arguments ?? args.arguments);
    }
  }
  return { name, args };
}

function extractEditedPaths(toolName, args) {
  const raw = [];
  if (AGY_EDIT_TOOLS.has(toolName)) {
    for (const key of ['Path', 'path', 'TargetFile', 'file_path']) {
      if (typeof args[key] === 'string') raw.push(args[key]);
    }
  } else if (toolName.includes('apply_edits')) {
    for (const item of parseEditsArray(args.edits)) {
      if (item && typeof item.path === 'string') raw.push(item.path);
    }
  }
  return raw;
}

function buildCodeMapInjection(payload) {
  const wsDir = extractWorkspaceDir(payload);
  if (!wsDir) return null;
  const marker = getMapMarkerPath(payload);
  if (fs.existsSync(marker)) return null;
  const digest = formatCodeMapDigest(wsDir);
  if (!digest) return null;
  try {
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, '1', 'utf8');
  } catch { /* ignore */ }
  return digest;
}

function handleAntigravity(payload) {
  const ev = payload?.hookEventName || payload?.hook_event_name || '';
  if (ev === 'SessionStart') {
    const digest = buildCodeMapInjection(payload);
    if (!digest) return {};
    return { injectSteps: [{ systemMessage: { systemMessage: digest } }] };
  }
  if (ev === 'PostToolUse') {
    if (payload?.error) return {};
    const { name, args } = extractAgyToolCall(payload);
    const baseDir = args.cwd || extractWorkspaceDir(payload);
    const raw = extractEditedPaths(name, args);
    const notices = collectNoticesAndSyncMap(resolveExistingFiles(raw, baseDir), baseDir);
    if (notices.length === 0) return {};
    const pendingPath = getPendingPath(payload);
    fs.mkdirSync(path.dirname(pendingPath), { recursive: true });
    fs.appendFileSync(pendingPath, `${notices.map((n) => JSON.stringify(n)).join('\n')}\n`, 'utf8');
    return {};
  }
  if (ev === 'PreInvocation') {
    const steps = [];
    const digest = buildCodeMapInjection(payload);
    if (digest) steps.push({ systemMessage: { systemMessage: digest } });

    const pendingPath = getPendingPath(payload);
    if (fs.existsSync(pendingPath)) {
      let items = [];
      try {
        const raw = fs.readFileSync(pendingPath, 'utf8');
        items = raw.split(/\r?\n/).filter(Boolean).map((l) => {
          try { return JSON.parse(l); } catch { return l; }
        });
      } catch {
        items = [];
      }
      try { fs.unlinkSync(pendingPath); } catch { /* ignore */ }
      const prioritized = prioritizeNotices(items.filter((x) => typeof x === 'string'));
      if (prioritized.length > 0) {
        steps.push({ systemMessage: { systemMessage: formatMessage(prioritized, true) } });
      }
    }
    return steps.length > 0 ? { injectSteps: steps } : {};
  }
  return {};
}

function handleClaudeCode(payload) {
  const toolName = typeof payload?.tool_name === 'string' ? payload.tool_name : '';
  if (toolName && !CLAUDE_EDIT_TOOLS.has(toolName)) return {};
  const input = parseJsonObject(payload?.tool_input);
  const baseDir = payload?.cwd || process.cwd();
  const raw = [];
  if (typeof input.file_path === 'string') raw.push(input.file_path);
  if (typeof input.path === 'string') raw.push(input.path);
  for (const item of parseEditsArray(input.edits)) {
    if (item && typeof item.file_path === 'string') raw.push(item.file_path);
    else if (item && typeof item.path === 'string') raw.push(item.path);
  }
  const notices = collectNoticesAndSyncMap(resolveExistingFiles(raw, baseDir), baseDir);
  if (notices.length === 0) return {};
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: formatMessage(notices) } };
}

function handleCursor(payload) {
  const baseDir = payload?.cwd || (Array.isArray(payload?.workspace_roots) ? payload.workspace_roots[0] : '') || process.cwd();
  const raw = typeof payload?.file_path === 'string' ? [payload.file_path] : [];
  const notices = collectNoticesAndSyncMap(resolveExistingFiles(raw, baseDir), baseDir);
  if (notices.length === 0) return {};
  const msg = formatMessage(notices);
  process.stderr.write(`${msg}\n`);
  return { additional_context: msg };
}

async function main() {
  const raw = (await readStdinJson()).trim();
  if (!raw) return void process.stdout.write('{}');
  const payload = JSON.parse(raw);
  if (!payload || typeof payload !== 'object') return void process.stdout.write('{}');
  const harness = parseHarnessArg(process.argv.slice(2)) || detectHarness(payload);
  const out = harness === 'antigravity' ? handleAntigravity(payload) : harness === 'claude-code' ? handleClaudeCode(payload) : harness === 'cursor' ? handleCursor(payload) : {};
  process.stdout.write(JSON.stringify(out));
}

main().catch(() => { process.stdout.write('{}'); });
