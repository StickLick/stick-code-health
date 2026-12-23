import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_IGNORE_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage', 'out',
  'android', 'ios', 'dist-bundles', '.next', '.nuxt', '.svelte-kit',
  '.cache', 'tmp', 'temp', 'vendor',
]);

export const MINIFIED_FILE_RE = /\.(min|bundle)\.(js|mjs|cjs)$/i;

export function extractAllowedDotSegments(roots) {
  const allowed = new Set();
  for (const r of Array.isArray(roots) ? roots : []) {
    for (const seg of String(r || '').replace(/\\/g, '/').split('/')) {
      if (seg.startsWith('.') && seg !== '.' && seg !== '..') allowed.add(seg);
    }
  }
  return allowed;
}

export function isIgnoredPath(filePath, allowedDotSegments = null) {
  const allowed = allowedDotSegments instanceof Set ? allowedDotSegments
    : (Array.isArray(allowedDotSegments) ? new Set(allowedDotSegments) : null);
  return String(filePath || '').replace(/\\/g, '/').split('/').some((seg) => {
    if (DEFAULT_IGNORE_DIRS.has(seg)) return true;
    return seg.startsWith('.') && seg !== '.' && seg !== '..' && !(allowed && allowed.has(seg));
  });
}

function quoteWinArg(arg) {
  const s = String(arg);
  if (s.length === 0) return '""';
  if (!/[\s"&|<>^%,;=()!']/.test(s)) return s;
  const escaped = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

export function runCmd(bin, args = [], opts = {}) {
  const { cwd, timeout = 30000, maxBuffer = 16 * 1024 * 1024, input, env } = opts;
  const isWin = process.platform === 'win32';
  const isCmdShim = isWin && /\.(cmd|bat)$/i.test(bin);
  const spawnOpts = {
    cwd,
    timeout,
    maxBuffer,
    input,
    env: env || process.env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  };
  let res;
  if (isCmdShim) {
    const cmdLine = [quoteWinArg(bin), ...args.map(quoteWinArg)].join(' ');
    res = spawnSync(
      process.env.ComSpec || 'cmd.exe',
      ['/d', '/s', '/c', `"${cmdLine}"`],
      { ...spawnOpts, windowsVerbatimArguments: true },
    );
  } else {
    res = spawnSync(bin, args, spawnOpts);
  }
  return { status: res.status ?? (res.error ? -1 : 0), stdout: res.stdout || '', stderr: res.stderr || '', error: res.error || null, timedOut: Boolean(res.error && res.error.code === 'ETIMEDOUT') };
}

function hasBinIn(dir, candidates) {
  for (const c of candidates) {
    const full = path.join(dir, 'node_modules', '.bin', c);
    if (fs.existsSync(full)) return full;
  }
  return null;
}
function hasWorkspaceMarker(dir) {
  if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return true;
  const pkgPath = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgPath)) return false;
  try { return Boolean(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).workspaces); } catch { return false; }
}
function collectProjectBinDirs(projectDir) {
  const start = path.resolve(projectDir);
  const chain = [];
  let cur = start;
  let wsMatch = null;
  for (let level = 0; level <= 4; level += 1) {
    chain.push(cur);
    if (fs.existsSync(path.join(cur, '.git'))) return chain;
    if (level > 0 && hasWorkspaceMarker(cur)) wsMatch = [...chain];
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return wsMatch || [start];
}
export function findBin(projectDir, toolRoot, name) {
  const candidates = process.platform === 'win32' ? [`${name}.cmd`, `${name}.exe`, name] : [name];
  if (projectDir) {
    for (const dir of collectProjectBinDirs(projectDir)) {
      const hit = hasBinIn(dir, candidates);
      if (hit) return hit;
    }
  }
  if (toolRoot) {
    let cur = path.resolve(toolRoot);
    for (let level = 0; level <= 6; level += 1) {
      const hit = hasBinIn(cur, candidates);
      if (hit) return hit;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return null;
}

export function resolveConfig(projectDir, toolRoot, candidates, fallbackRel) {
  for (const rel of candidates) {
    const target = path.join(projectDir, rel);
    if (fs.existsSync(target)) return { path: target, isFallback: false };
  }
  return { path: path.join(toolRoot, fallbackRel), isFallback: true };
}
function parseJsonSafe(raw) {
  if (!raw || !raw.trim()) return null;
  try { return JSON.parse(raw); } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { return JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
    }
    return null;
  }
}

function hasDotSegment(baseDir, list) {
  return list.some((t) => {
    const rel = path.isAbsolute(t) ? path.relative(baseDir, t) : String(t || '');
    return rel.replace(/\\/g, '/').split('/').some((seg) => seg.startsWith('.') && seg !== '.' && seg !== '..');
  });
}

function checkOxlintConfigWarning(cfgPath) {
  try {
    const raw = fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '');
    const stripped = raw.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '"' ? m : ''))
      .replace(/"(?:\\.|[^"\\])*"|,\s*([}\]])/g, (m, close) => (close || m));
    const parsed = JSON.parse(stripped);
    if (parsed && typeof parsed === 'object' && !parsed.categories && !parsed.extends) {
      return 'project .oxlintrc omits categories (correctness/suspicious/perf may be disabled)';
    }
  } catch {
    // ignore parse issues
  }
  return null;
}

export function runOxlint(projectDir, toolRoot, targets, opts = {}) {
  if (!Array.isArray(targets) || targets.length === 0) {
    return { available: true, skipped: true, parseError: false, errors: 0, warnings: 0, samples: [] };
  }
  const bin = findBin(projectDir, toolRoot, 'oxlint');
  if (!bin) return { available: false, parseError: false, errors: 0, warnings: 0, samples: [] };
  const cfg = resolveConfig(
    projectDir,
    toolRoot,
    ['.oxlintrc.json', '.oxlintrc.jsonc', 'oxlint.json'],
    'presets/oxlint.base.json',
  );
  const configWarning = cfg.isFallback ? null : checkOxlintConfigWarning(cfg.path);
  const hasDotTarget = hasDotSegment(projectDir, targets);
  const ignoreArgs = [
    ...(hasDotTarget ? [] : ['--ignore-pattern', '.*/**', '--ignore-pattern', '**/.*/**']),
    '--ignore-pattern', '**/*.min.js', '--ignore-pattern', '**/*.min.mjs', '--ignore-pattern', '**/*.min.cjs',
    '--ignore-pattern', '**/*.bundle.js', '--ignore-pattern', '**/*.bundle.mjs', '--ignore-pattern', '**/*.bundle.cjs',
  ];
  const res = runCmd(bin, ['-c', cfg.path, ...ignoreArgs, '--format', 'json', ...targets], {
    cwd: projectDir,
    timeout: opts.timeout || 25000,
  });
  const parsed = parseJsonSafe(res.stdout);
  if (!parsed) {
    return { available: true, isFallback: cfg.isFallback, configWarning, parseError: true, error: res.stderr.trim() || res.stdout.trim() || 'oxlint execution failed', errors: 0, warnings: 0, samples: [] };
  }
  const diags = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.diagnostics) ? parsed.diagnostics : []);
  let errors = 0;
  let warnings = 0;
  const errSamples = [];
  const warnSamples = [];
  for (const d of diags) {
    const sev = String(d.severity || '').toLowerCase();
    const isErr = sev === 'error' || sev === 'err';
    if (isErr) errors += 1;
    else warnings += 1;
    const bucket = isErr ? errSamples : warnSamples;
    if (bucket.length < 40) {
      const span = d.labels && d.labels[0] && d.labels[0].span ? d.labels[0].span : {};
      bucket.push({
        severity: isErr ? 'error' : 'warning',
        file: d.filename || '',
        line: span.line || 0,
        code: d.code || '',
        message: d.message || '',
      });
    }
  }
  const samples = [...errSamples, ...warnSamples].slice(0, 40);
  return { available: true, isFallback: cfg.isFallback, configWarning, parseError: false, errors, warnings, samples };
}

function isSolutionTsconfig(tsconfigPath) {
  try {
    const raw = fs.readFileSync(tsconfigPath, 'utf8').replace(/^\uFEFF/, '');
    const stripped = raw.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '"' ? m : ''))
      .replace(/"(?:\\.|[^"\\])*"|,\s*([}\]])/g, (m, close) => (close || m));
    const parsed = JSON.parse(stripped);
    if (!parsed || !Array.isArray(parsed.references) || parsed.references.length === 0) return false;
    return (Array.isArray(parsed.files) && parsed.files.length === 0) || !Array.isArray(parsed.include);
  } catch {
    return false;
  }
}

export function runTsc(projectDir, toolRoot, opts = {}) {
  const tsconfig = path.join(projectDir, 'tsconfig.json');
  if (!fs.existsSync(tsconfig)) {
    return { skipped: true, reason: 'no tsconfig.json', errors: 0, samples: [] };
  }
  const bin = findBin(projectDir, toolRoot, 'tsc');
  if (!bin) return { skipped: true, reason: 'tsc not installed', errors: 0, samples: [] };
  const tscArgs = isSolutionTsconfig(tsconfig)
    ? ['-b', '--noEmit', '--pretty', 'false', tsconfig]
    : ['--noEmit', '--pretty', 'false', '-p', tsconfig];
  const res = runCmd(bin, tscArgs, {
    cwd: projectDir,
    timeout: opts.timeout || 45000,
  });
  if (res.timedOut) return { skipped: true, reason: 'timeout', errors: 0, samples: [] };
  const errorLines = `${res.stdout}\n${res.stderr}`.split(/\r?\n/).filter((l) => /error TS\d+:/.test(l));
  return { skipped: false, errors: errorLines.length, samples: errorLines.slice(0, 30) };
}

export function runDepcruise(projectDir, toolRoot, roots, opts = {}) {
  if (!Array.isArray(roots) || roots.length === 0) {
    return { available: true, skipped: true, parseError: false, errors: 0, warnings: 0, cycles: 0, orphans: 0, samples: [] };
  }
  const bin = findBin(projectDir, toolRoot, 'depcruise');
  if (!bin) return { available: false, parseError: false, errors: 0, warnings: 0, cycles: 0, orphans: 0, samples: [] };
  const cfg = resolveConfig(
    projectDir,
    toolRoot,
    ['.dependency-cruiser.cjs', '.dependency-cruiser.js', '.dependency-cruiser.mjs', '.dependency-cruiser.json'],
    'presets/depcruise.base.cjs',
  );
  const res = runCmd(bin, ['--config', cfg.path, '--output-type', 'json', ...roots], {
    cwd: projectDir,
    timeout: opts.timeout || 35000,
  });
  const parsed = parseJsonSafe(res.stdout);
  if (!parsed || !parsed.summary) {
    return { available: true, isFallback: cfg.isFallback, parseError: true, error: res.stderr.trim() || res.stdout.trim() || 'depcruise execution failed', errors: 0, warnings: 0, cycles: 0, orphans: 0, samples: [] };
  }
  const violations = Array.isArray(parsed.summary.violations) ? parsed.summary.violations : [];
  let cycles = 0;
  let orphans = 0;
  const samples = [];
  for (const v of violations) {
    const ruleName = v.rule && v.rule.name ? v.rule.name : '';
    const sev = v.rule && v.rule.severity ? v.rule.severity : 'warn';
    if (ruleName === 'no-circular' || (Array.isArray(v.cycle) && v.cycle.length > 0)) cycles += 1;
    if (ruleName === 'no-orphans') orphans += 1;
    if (samples.length < 30) samples.push({ rule: ruleName, severity: sev, from: v.from || '', to: v.to || '' });
  }
  return {
    available: true,
    isFallback: cfg.isFallback,
    parseError: false,
    errors: Number(parsed.summary.error || 0),
    warnings: Number(parsed.summary.warn || 0),
    cycles,
    orphans,
    samples,
  };
}

export function runKnip(projectDir, toolRoot, opts = {}) {
  const empty = {
    unusedFiles: 0, unusedExports: 0, unusedTypes: 0, unusedDeps: 0, unresolved: 0,
    unusedFileList: [], unusedExportList: [], unusedDepList: [],
  };
  if (!fs.existsSync(path.join(projectDir, 'package.json'))) {
    return { available: true, skipped: true, reason: 'no package.json', parseError: false, ...empty };
  }
  const bin = findBin(projectDir, toolRoot, 'knip');
  if (!bin) return { available: false, parseError: false, ...empty };
  const cfg = resolveConfig(projectDir, toolRoot, ['knip.json', 'knip.jsonc', 'knip.ts', 'knip.js', 'knip.cjs', '.knip.json'], 'presets/knip.base.json');
  const res = runCmd(bin, ['-c', cfg.path, '--reporter', 'json', '--no-progress'], { cwd: projectDir, timeout: opts.timeout || 35000 });
  const parsed = parseJsonSafe(res.stdout);
  if (!parsed) {
    return { available: true, isFallback: cfg.isFallback, parseError: true, error: res.stderr.trim() || res.stdout.trim() || 'knip returned empty or invalid JSON', ...empty };
  }
  const rawFiles = Array.isArray(parsed.files) ? parsed.files : [];
  const unusedFiles = rawFiles.length;
  const unusedFileList = rawFiles.slice(0, 30).map((f) => String(f || '').replace(/\\/g, '/'));
  const unusedExportList = [];
  const unusedDepList = [];
  let unusedExports = 0;
  let unusedTypes = 0;
  let unusedDeps = 0;
  let unresolved = 0;
  for (const item of Array.isArray(parsed.issues) ? parsed.issues : []) {
    const file = String(item.file || '').replace(/\\/g, '/');
    const exps = Array.isArray(item.exports) ? item.exports : [];
    unusedExports += exps.length;
    for (const e of exps) {
      if (unusedExportList.length >= 40) break;
      const name = typeof e === 'string' ? e : (e && e.name ? e.name : '');
      if (name) unusedExportList.push({ file, name, line: (e && e.line) || 0 });
    }
    unusedTypes += Array.isArray(item.types) ? item.types.length : 0;
    const deps = [
      ...(Array.isArray(item.dependencies) ? item.dependencies : []),
      ...(Array.isArray(item.devDependencies) ? item.devDependencies : []),
    ];
    unusedDeps += deps.length;
    for (const d of deps) {
      if (unusedDepList.length >= 20) break;
      const name = typeof d === 'string' ? d : (d && d.name ? d.name : '');
      if (name) unusedDepList.push({ file, name });
    }
    unresolved += Array.isArray(item.unresolved) ? item.unresolved.length : 0;
  }
  return {
    available: true, isFallback: cfg.isFallback, parseError: false,
    unusedFiles, unusedExports, unusedTypes, unusedDeps, unresolved,
    unusedFileList, unusedExportList, unusedDepList,
  };
}

export function runJscpd(projectDir, toolRoot, roots, opts = {}) {
  const empty = { percent: 0, clones: 0, duplicatedLines: 0, samples: [] };
  if (!Array.isArray(roots) || roots.length === 0) {
    return { available: true, skipped: true, parseError: false, ...empty };
  }
  const bin = findBin(projectDir, toolRoot, 'jscpd');
  if (!bin) return { available: false, parseError: false, ...empty };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sch-jscpd-'));
  try {
    const hasDotRoot = hasDotSegment(projectDir, roots);
    const ignores = [
      '**/node_modules/**', '**/dist/**', '**/build/**', '**/coverage/**', '**/out/**',
      '**/android/**', '**/ios/**', '**/dist-bundles/**',
      '**/*.min.js', '**/*.min.mjs', '**/*.min.cjs', '**/*.bundle.js', '**/*.bundle.mjs', '**/*.bundle.cjs',
    ];
    if (!hasDotRoot) ignores.push('.*/**', '**/.*/**');
    const ignoreGlob = ignores.join(',');
    const args = ['--reporters', 'json', '--output', tmpDir, '--min-lines', String(opts.minLines || 8), '--min-tokens', String(opts.minTokens || 50), '--ignore', ignoreGlob, '--silent', ...roots];
    const res = runCmd(bin, args, { cwd: projectDir, timeout: opts.timeout || 35000 });
    const reportFile = path.join(tmpDir, 'jscpd-report.json');
    if (!fs.existsSync(reportFile)) {
      const parseError = res.status !== 0 || Boolean(res.error);
      return { available: true, parseError, error: parseError ? (res.stderr.trim() || res.stdout.trim() || 'jscpd failed to produce report') : null, ...empty };
    }
    const parsed = parseJsonSafe(fs.readFileSync(reportFile, 'utf8'));
    if (!parsed || !parsed.statistics || !parsed.statistics.total) {
      return { available: true, parseError: true, error: 'invalid jscpd report JSON', ...empty };
    }
    const total = parsed.statistics.total;
    const samples = (Array.isArray(parsed.duplicates) ? parsed.duplicates : []).slice(0, 20).map((d) => ({
      first: `${d.firstFile ? d.firstFile.name : ''}:${d.firstFile && d.firstFile.startLoc ? d.firstFile.startLoc.line : 0}`,
      second: `${d.secondFile ? d.secondFile.name : ''}:${d.secondFile && d.secondFile.startLoc ? d.secondFile.startLoc.line : 0}`,
      lines: Number(d.lines || 0),
    }));
    return { available: true, parseError: false, percent: Number(Number(total.percentage || 0).toFixed(2)), clones: Number(total.clones || 0), duplicatedLines: Number(total.duplicatedLines || 0), samples };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
