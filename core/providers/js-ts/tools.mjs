import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_IGNORE_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage', 'out',
  'android', 'ios', 'dist-bundles', '.next', '.nuxt', '.svelte-kit',
  '.cache', 'tmp', 'temp', 'vendor',
]);

export function isIgnoredPath(filePath) {
  const parts = String(filePath || '').replace(/\\/g, '/').split('/');
  return parts.some((seg) => DEFAULT_IGNORE_DIRS.has(seg));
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
  return {
    status: res.status ?? (res.error ? -1 : 0),
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null,
    timedOut: Boolean(res.error && res.error.code === 'ETIMEDOUT'),
  };
}

export function findBin(projectDir, toolRoot, name) {
  const candidates = process.platform === 'win32'
    ? [`${name}.cmd`, `${name}.exe`, name]
    : [name];
  const roots = [projectDir, toolRoot].filter(Boolean);
  for (const root of roots) {
    for (const c of candidates) {
      const full = path.join(root, 'node_modules', '.bin', c);
      if (fs.existsSync(full)) return full;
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
  try {
    return JSON.parse(raw);
  } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { return JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
    }
    return null;
  }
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
  const res = runCmd(bin, ['-c', cfg.path, '--format', 'json', ...targets], {
    cwd: projectDir,
    timeout: opts.timeout || 25000,
  });
  const parsed = parseJsonSafe(res.stdout);
  if (!parsed) {
    return {
      available: true,
      isFallback: cfg.isFallback,
      parseError: true,
      error: res.stderr.trim() || res.stdout.trim() || 'oxlint execution failed',
      errors: 0,
      warnings: 0,
      samples: [],
    };
  }
  const diags = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.diagnostics) ? parsed.diagnostics : []);
  let errors = 0;
  let warnings = 0;
  const samples = [];
  for (const d of diags) {
    const sev = String(d.severity || '').toLowerCase();
    const isErr = sev === 'error' || sev === 'err';
    if (isErr) errors += 1;
    else warnings += 1;
    if (samples.length < 40) {
      const span = d.labels && d.labels[0] && d.labels[0].span ? d.labels[0].span : {};
      samples.push({
        severity: isErr ? 'error' : 'warning',
        file: d.filename || '',
        line: span.line || 0,
        code: d.code || '',
        message: d.message || '',
      });
    }
  }
  return { available: true, isFallback: cfg.isFallback, parseError: false, errors, warnings, samples };
}

export function runTsc(projectDir, toolRoot, opts = {}) {
  const tsconfig = path.join(projectDir, 'tsconfig.json');
  if (!fs.existsSync(tsconfig)) {
    return { skipped: true, reason: 'no tsconfig.json', errors: 0, samples: [] };
  }
  const bin = findBin(projectDir, toolRoot, 'tsc');
  if (!bin) return { skipped: true, reason: 'tsc not installed', errors: 0, samples: [] };
  const res = runCmd(bin, ['--noEmit', '--pretty', 'false', '-p', tsconfig], {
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
    return {
      available: true,
      isFallback: cfg.isFallback,
      parseError: true,
      error: res.stderr.trim() || res.stdout.trim() || 'depcruise execution failed',
      errors: 0,
      warnings: 0,
      cycles: 0,
      orphans: 0,
      samples: [],
    };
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
  const empty = { unusedFiles: 0, unusedExports: 0, unusedTypes: 0, unusedDeps: 0, unresolved: 0 };
  if (!fs.existsSync(path.join(projectDir, 'package.json'))) {
    return { available: true, skipped: true, reason: 'no package.json', parseError: false, ...empty };
  }
  const bin = findBin(projectDir, toolRoot, 'knip');
  if (!bin) return { available: false, parseError: false, ...empty };
  const cfg = resolveConfig(
    projectDir,
    toolRoot,
    ['knip.json', 'knip.jsonc', 'knip.ts', 'knip.js', 'knip.cjs', '.knip.json'],
    'presets/knip.base.json',
  );
  const res = runCmd(bin, ['-c', cfg.path, '--reporter', 'json', '--no-progress'], {
    cwd: projectDir,
    timeout: opts.timeout || 35000,
  });
  const parsed = parseJsonSafe(res.stdout);
  if (!parsed) {
    return {
      available: true,
      isFallback: cfg.isFallback,
      parseError: true,
      error: res.stderr.trim() || res.stdout.trim() || 'knip returned empty or invalid JSON',
      ...empty,
    };
  }
  const unusedFiles = Array.isArray(parsed.files) ? parsed.files.length : 0;
  let unusedExports = 0;
  let unusedTypes = 0;
  let unusedDeps = 0;
  let unresolved = 0;
  for (const item of Array.isArray(parsed.issues) ? parsed.issues : []) {
    unusedExports += Array.isArray(item.exports) ? item.exports.length : 0;
    unusedTypes += Array.isArray(item.types) ? item.types.length : 0;
    unusedDeps += (Array.isArray(item.dependencies) ? item.dependencies.length : 0)
      + (Array.isArray(item.devDependencies) ? item.devDependencies.length : 0);
    unresolved += Array.isArray(item.unresolved) ? item.unresolved.length : 0;
  }
  return { available: true, isFallback: cfg.isFallback, parseError: false, unusedFiles, unusedExports, unusedTypes, unusedDeps, unresolved };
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
    const ignoreGlob = '**/node_modules/**,**/dist/**,**/build/**,**/coverage/**,**/android/**,**/ios/**,**/dist-bundles/**,**/*.min.js';
    const args = [
      '--reporters', 'json',
      '--output', tmpDir,
      '--min-lines', String(opts.minLines || 8),
      '--min-tokens', String(opts.minTokens || 50),
      '--ignore', ignoreGlob,
      '--silent',
      ...roots,
    ];
    const res = runCmd(bin, args, { cwd: projectDir, timeout: opts.timeout || 35000 });
    const reportFile = path.join(tmpDir, 'jscpd-report.json');
    if (!fs.existsSync(reportFile)) {
      const parseError = res.status !== 0 || Boolean(res.error);
      return {
        available: true,
        parseError,
        error: parseError ? (res.stderr.trim() || res.stdout.trim() || 'jscpd failed to produce report') : null,
        ...empty,
      };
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
    return {
      available: true,
      parseError: false,
      percent: Number(Number(total.percentage || 0).toFixed(2)),
      clones: Number(total.clones || 0),
      duplicatedLines: Number(total.duplicatedLines || 0),
      samples,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
