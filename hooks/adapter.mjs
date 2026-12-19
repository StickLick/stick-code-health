#!/usr/bin/env node
/**
 * Universal passive hook router for stick-code-health.
 * Supports: antigravity (PostToolUse + PreInvocation), claude-code (PostToolUse), cursor (afterFileEdit).
 * Always fails open: prints `{}` and exits 0 on empty/invalid stdin or unexpected errors.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCheckFiles } from '../core/runner.mjs';
import { DEFAULT_IGNORE_DIRS } from '../core/providers/js-ts/tools.mjs';

const MAX_LINES = 500;
const MAX_NOTICES = 8;
const CLAUDE_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit']);

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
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
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--harness' && argv[i + 1]) return argv[i + 1].trim().toLowerCase();
    if (arg.startsWith('--harness=')) return arg.slice('--harness='.length).trim().toLowerCase();
  }
  return '';
}

function detectHarness(payload) {
  const ev = payload?.hookEventName || '';
  const evSnake = payload?.hook_event_name || '';
  if (ev === 'PreInvocation' || payload?.toolCall) return 'antigravity';
  if (evSnake === 'PostToolUse' || payload?.tool_input) return 'claude-code';
  if (evSnake === 'afterFileEdit' || typeof payload?.file_path === 'string') return 'cursor';
  return '';
}

function hasProjectMarker(dir) {
  return fs.existsSync(path.join(dir, 'package.json')) || fs.existsSync(path.join(dir, 'tsconfig.json'));
}

function findProjectDir(filePath, baseDir) {
  let dir = path.dirname(filePath);
  for (let i = 0; i < 16; i++) {
    if (hasProjectMarker(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (baseDir && hasProjectMarker(baseDir)) return baseDir;
  return path.dirname(filePath);
}

function resolveExistingFiles(rawPaths, baseDir) {
  const out = [];
  const seen = new Set();
  for (const raw of rawPaths) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const abs = path.isAbsolute(raw) || !baseDir ? path.resolve(raw) : path.resolve(baseDir, raw);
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
  if (line.startsWith('[size]')) return 3;
  return 4;
}

function prioritizeNotices(items) {
  return [...new Set(items)]
    .sort((a, b) => noticePriority(a) - noticePriority(b))
    .slice(0, MAX_NOTICES);
}

function collectNotices(files, baseDir) {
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

function formatMessage(notices) {
  return `[stick-code-health] Issues detected in recently edited file(s):\n- ${notices.join('\n- ')}\nFix critical issues (secrets, security, errors) before finishing.`;
}

function getPendingPath(payload) {
  const base = payload?.artifactDirectoryPath
    ? path.join(payload.artifactDirectoryPath, 'scratch')
    : path.join(os.tmpdir(), 'stick-code-health');
  const convId = String(payload?.conversationId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(base, `code-health-pending-${convId}.json`);
}

function handleAntigravity(payload) {
  const ev = payload?.hookEventName || '';
  if (ev === 'PostToolUse') {
    if (payload?.error) return {};
    const toolName = String(payload?.toolCall?.name || '');
    const args = parseJsonObject(payload?.toolCall?.args);
    const baseDir = args.cwd || payload?.cwd || process.cwd();
    const raw = [];
    if (toolName === 'edit_file' || toolName === 'write_file') {
      for (const key of ['Path', 'path', 'TargetFile', 'file_path']) {
        if (typeof args[key] === 'string') raw.push(args[key]);
      }
    } else if (toolName.includes('apply_edits')) {
      for (const item of parseEditsArray(args.edits)) {
        if (item && typeof item.path === 'string') raw.push(item.path);
      }
    }
    const notices = collectNotices(resolveExistingFiles(raw, baseDir), baseDir);
    if (notices.length === 0) return {};
    const pendingPath = getPendingPath(payload);
    fs.mkdirSync(path.dirname(pendingPath), { recursive: true });
    let existing = [];
    if (fs.existsSync(pendingPath)) {
      try {
        const prev = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
        if (Array.isArray(prev)) existing = prev;
      } catch {
        existing = [];
      }
    }
    const tmpPath = `${pendingPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(prioritizeNotices([...existing, ...notices])), 'utf8');
    fs.renameSync(tmpPath, pendingPath);
    return {};
  }
  if (ev === 'PreInvocation') {
    const pendingPath = getPendingPath(payload);
    if (!fs.existsSync(pendingPath)) return {};
    let items = [];
    try {
      items = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
    } catch {
      items = [];
    }
    try { fs.unlinkSync(pendingPath); } catch { /* ignore */ }
    if (!Array.isArray(items) || items.length === 0) return {};
    return { injectSteps: [{ systemMessage: { systemMessage: formatMessage(items.slice(0, MAX_NOTICES)) } }] };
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
  const notices = collectNotices(resolveExistingFiles(raw, baseDir), baseDir);
  if (notices.length === 0) return {};
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: formatMessage(notices) } };
}

function handleCursor(payload) {
  const baseDir = payload?.cwd || (Array.isArray(payload?.workspace_roots) ? payload.workspace_roots[0] : '') || process.cwd();
  const raw = typeof payload?.file_path === 'string' ? [payload.file_path] : [];
  const notices = collectNotices(resolveExistingFiles(raw, baseDir), baseDir);
  if (notices.length === 0) return {};
  const msg = formatMessage(notices);
  process.stderr.write(`${msg}\n`);
  return { additional_context: msg };
}

function main() {
  const raw = readStdin().trim();
  if (!raw) return void process.stdout.write('{}');
  const payload = JSON.parse(raw);
  if (!payload || typeof payload !== 'object') return void process.stdout.write('{}');
  const harness = parseHarnessArg(process.argv.slice(2)) || detectHarness(payload);
  const out = harness === 'antigravity' ? handleAntigravity(payload) : harness === 'claude-code' ? handleClaudeCode(payload) : harness === 'cursor' ? handleCursor(payload) : {};
  process.stdout.write(JSON.stringify(out));
}

try { main(); } catch { process.stdout.write('{}'); }
