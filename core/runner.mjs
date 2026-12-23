import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectProfile } from './profiles.mjs';
import {
  readCache, writeCache, computeFileHashes, diffFileHashes,
  getGitHead, computeHealthScore, computeDelta, checkRegression,
} from './cache.mjs';
import {
  formatCompactMarkdown, formatFullMarkdown, formatCacheCheckMarkdown,
  formatDiffAuditMarkdown, formatCrossAuditMarkdown,
} from './format.mjs';
import { getProvidersForProject, listProviders } from './providers/registry.mjs';
import { DEFAULT_IGNORE_DIRS, extractAllowedDotSegments, isIgnoredPath, runTsc, runDepcruise } from './providers/js-ts/tools.mjs';
import { formatCatalogMarkdown, formatCodeMapMarkdown, getDefaultCodeMapPath, analyzeReuse } from './providers/js-ts/reuse.mjs';

export const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SUM_METRIC_KEYS = [
  'files', 'loc', 'tscErrors', 'oxlintErrors', 'oxlintWarns',
  'depcruiseErrors', 'cycles', 'orphans', 'unusedFiles', 'unusedExports',
  'unusedDeps', 'dupClones', 'dupLines', 'criticalSecrets', 'trackedEnv',
  'securitySinks', 'auditCritical', 'auditHigh', 'godFiles', 'dataFiles', 'godFileExcessLoc', 'godFnExcessLoc', 'godFunctions',
  'deepNesting', 'leaks', 'leakAllocs',
];

function mergeProviderMetrics(results) {
  const merged = { maxFileLoc: 0 };
  for (const key of SUM_METRIC_KEYS) merged[key] = 0;
  let dupTotal = 0;
  let dupCount = 0;
  for (const r of results) {
    const m = r.metrics || {};
    for (const key of SUM_METRIC_KEYS) merged[key] += Number(m[key] || 0);
    if (Number(m.maxFileLoc || 0) > merged.maxFileLoc) merged.maxFileLoc = Number(m.maxFileLoc);
    if (typeof m.dupPercent === 'number') { dupTotal += m.dupPercent; dupCount += 1; }
  }
  merged.dupPercent = dupCount > 0 ? Number((dupTotal / dupCount).toFixed(2)) : 0;
  const { score, grade } = computeHealthScore(merged);
  merged.score = score;
  merged.grade = grade;
  return merged;
}

function resolveCwdOut(filePath) {
  return path.isAbsolute(filePath) ? filePath : path.resolve(process.cwd(), filePath);
}

function isInsideDir(parentDir, childPath) {
  const rel = path.relative(parentDir, childPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function findNearestProjectRoot(absFile) {
  let dir = path.dirname(absFile);
  while (true) {
    if (fs.existsSync(path.join(dir, 'package.json')) || fs.existsSync(path.join(dir, 'tsconfig.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return path.dirname(absFile);
    dir = parent;
  }
}

function getGitChangedFiles(projectDir) {
  const topRes = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: projectDir, encoding: 'utf8', shell: false, windowsHide: true,
  });
  if (topRes.status !== 0 || !topRes.stdout) return [];
  const topLevel = topRes.stdout.trim();
  const statusRes = spawnSync('git', ['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall'], {
    cwd: topLevel, encoding: 'utf8', shell: false, windowsHide: true,
  });
  if (statusRes.status !== 0 || !statusRes.stdout) return [];
  const out = [];
  for (const line of statusRes.stdout.split(/\r?\n/)) {
    if (line.length < 4) continue;
    let rel = line.slice(3).trim();
    if (rel.includes(' -> ')) rel = rel.split(' -> ').pop().trim();
    if (rel.startsWith('"') && rel.endsWith('"')) rel = rel.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    const abs = path.resolve(topLevel, rel);
    if (!fs.existsSync(abs)) continue;
    if (!isInsideDir(projectDir, abs)) continue;
    out.push(path.relative(projectDir, abs).replace(/\\/g, '/'));
  }
  return out;
}

function runCheckCache(projectDir, profileInfo, opts) {
  const providers = getProvidersForProject(projectDir, { ...opts, roots: profileInfo.roots });
  const allFiles = providers.flatMap((p) => p.collectFiles(projectDir, { roots: profileInfo.roots }));
  const currHashes = computeFileHashes(allFiles);
  const cached = opts.noCache ? null : readCache(projectDir);
  const diff = diffFileHashes(cached ? cached.fileHashes : null, currHashes);
  const report = {
    mode: 'check-cache',
    projectDir,
    packageName: profileInfo.packageName,
    status: diff.status,
    totalFiles: allFiles.length,
    added: diff.added,
    modified: diff.modified,
    removed: diff.removed,
    cachedScore: cached && cached.metrics ? cached.metrics.score : null,
    cachedAt: cached ? cached.updatedAt : null,
    gitHead: cached ? cached.gitHead || null : null,
    lastReportPath: cached ? cached.lastReportPath || null : null,
  };
  return { exitCode: 0, markdown: formatCacheCheckMarkdown(report), json: JSON.stringify(report, null, 2), report };
}

function runDiffAudit(projectDir, profileInfo, opts) {
  const providers = getProvidersForProject(projectDir, { ...opts, roots: profileInfo.roots });
  const allFiles = providers.flatMap((p) => p.collectFiles(projectDir, { roots: profileInfo.roots }));
  const currHashes = computeFileHashes(allFiles);
  const cached = opts.noCache ? null : readCache(projectDir);
  let changedRel;
  let source;
  if (cached && cached.fileHashes) {
    changedRel = diffFileHashes(cached.fileHashes, currHashes).changed;
    source = 'cache';
  } else {
    changedRel = getGitChangedFiles(projectDir);
    source = 'git-status';
  }
  const changedSet = new Set(changedRel.map((r) => r.replace(/\\/g, '/')));
  const changedEntries = allFiles.filter((f) => changedSet.has(f.relPath));

  if (changedEntries.length === 0) {
    const report = { mode: 'diff', projectDir, packageName: profileInfo.packageName, status: 'UNCHANGED', source, summary: null, hotspots: [] };
    return { exitCode: 0, markdown: formatDiffAuditMarkdown(report), json: JSON.stringify(report, null, 2), report };
  }

  const summary = {
    files: 0, loc: 0, oxlintErrors: 0, oxlintWarns: 0, secrets: 0, sinks: 0,
    godFiles: 0, godFunctions: 0, deepNesting: 0, leaks: 0,
    strict: Boolean(opts.strict), tscErrors: 0, depcruiseErrors: 0, cycles: 0,
  };
  const hotspots = [];
  for (const p of providers) {
    if (typeof p.auditFiles !== 'function') continue;
    const extSet = new Set(p.extensions || []);
    const subset = changedEntries.filter((f) => extSet.has(path.extname(f.absPath)));
    if (subset.length === 0) continue;
    const res = p.auditFiles(subset, { projectDir, toolRoot: TOOL_ROOT, opts });
    summary.files += res.files;
    summary.loc += res.loc;
    summary.oxlintErrors += res.oxlint.errors || 0;
    summary.oxlintWarns += res.oxlint.warnings || 0;
    summary.secrets += res.security.secrets.length;
    summary.sinks += res.security.sinks.length;
    summary.godFiles += res.heuristics.godFiles.length;
    summary.godFunctions += res.heuristics.godFunctions.length;
    summary.deepNesting += res.heuristics.deepNesting.length;
    summary.leaks += res.heuristics.leaks.length;
    for (const s of res.security.secrets) hotspots.push(`[secret] \`${s.file}:${s.line}\` - ${s.rule} (${s.masked})`);
    for (const k of res.security.sinks) hotspots.push(`[security] \`${k.file}:${k.line}\` - ${k.rule}`);
    for (const l of res.heuristics.leaks) hotspots.push(`[leak] \`${l.file}\` - ${l.kind}`);
    for (const g of res.heuristics.godFiles) hotspots.push(`[size] \`${g.file}\` - ${g.lines} lines`);
  }
  if (opts.strict) {
    const tsc = runTsc(projectDir, TOOL_ROOT);
    const dep = runDepcruise(projectDir, TOOL_ROOT, profileInfo.roots);
    summary.tscErrors = tsc.errors || 0;
    summary.depcruiseErrors = dep.errors || 0;
    summary.cycles = dep.cycles || 0;
    for (const line of (tsc.samples || []).slice(0, 8)) hotspots.push(`[tsc] \`${line}\``);
    for (const v of (dep.samples || []).slice(0, 8)) hotspots.push(`[arch] \`${v.from}\` -> \`${v.to}\` (${v.rule})`);
  }
  const report = { mode: 'diff', projectDir, packageName: profileInfo.packageName, status: 'CHANGED', source, changedFiles: changedEntries.map((f) => f.relPath), summary, hotspots };
  const strictFailed = Boolean(opts.strict) && (summary.secrets > 0 || summary.oxlintErrors > 0 || summary.tscErrors > 0 || summary.depcruiseErrors > 0 || summary.cycles > 0);
  const exitCode = strictFailed || (opts.failOnSecrets && summary.secrets > 0) ? 1 : 0;
  return { exitCode, markdown: formatDiffAuditMarkdown(report), json: JSON.stringify(report, null, 2), report };
}

function runCrossAudit(dirs, opts) {
  const targetDirs = dirs && dirs.length > 0 ? dirs : [opts.projectDir || process.cwd()];
  const rootOpts = { roots: opts.roots, extraDirs: opts.extraDirs };
  const profileInfo = detectProfile(path.resolve(targetDirs[0]), opts.profile || 'auto', rootOpts);
  const hasRootFilter = Boolean((opts.roots && opts.roots.length > 0) || (opts.extraDirs && opts.extraDirs.length > 0));
  const dirRoots = hasRootFilter
    ? targetDirs.map((d) => ({ dir: path.resolve(d), roots: detectProfile(path.resolve(d), opts.profile || 'auto', rootOpts).roots }))
    : null;
  const provider = listProviders().find((p) => typeof p.crossAudit === 'function');
  const res = provider
    ? provider.crossAudit(targetDirs, { toolRoot: TOOL_ROOT, semanticRoots: profileInfo.semanticRoots, dirRoots, opts })
    : { dirs: targetDirs.map((d) => path.resolve(d)), files: 0, jscpd: {}, reuse: { exportCount: 0, catalog: [], clusters: [], duplicateExports: [] } };
  const report = { mode: 'cross', ...res };
  if (opts.catalogOut) {
    const catPath = resolveCwdOut(opts.catalogOut);
    fs.mkdirSync(path.dirname(catPath), { recursive: true });
    fs.writeFileSync(catPath, formatCatalogMarkdown(res.reuse.catalog, 'Cross-Project Symbol Catalog'), 'utf8');
  }
  return { exitCode: 0, markdown: formatCrossAuditMarkdown(report), json: JSON.stringify(report, null, 2), report };
}

function writeAuditOutputs(projectDir, profileInfo, report, providerResults, resolvedReportOut, opts) {
  if (resolvedReportOut) {
    fs.mkdirSync(path.dirname(resolvedReportOut), { recursive: true });
    fs.writeFileSync(resolvedReportOut, formatFullMarkdown(report), 'utf8');
  }
  const mergedCatalog = providerResults.flatMap((r) => (r.reuse && r.reuse.catalog) || []);
  if (opts.catalogOut) {
    const catPath = resolveCwdOut(opts.catalogOut);
    fs.mkdirSync(path.dirname(catPath), { recursive: true });
    fs.writeFileSync(catPath, formatCatalogMarkdown(mergedCatalog, `${profileInfo.packageName} - Code Map`), 'utf8');
  }
  const defaultMapPath = getDefaultCodeMapPath(projectDir);
  if (!report.empty && !opts.noMap && !opts.noSave && (opts.map || fs.existsSync(defaultMapPath))) {
    fs.mkdirSync(path.dirname(defaultMapPath), { recursive: true });
    fs.writeFileSync(
      defaultMapPath,
      formatCodeMapMarkdown(mergedCatalog, `${profileInfo.packageName} - Code Map`, { updatedAt: report.timestamp.slice(0, 10) }),
      'utf8',
    );
  }
}

export function runAudit(opts = {}) {
  if (opts.cross) return runCrossAudit(opts.dirs || [], opts);
  const projectDir = path.resolve(opts.projectDir || opts.dir || process.cwd());
  const profileInfo = detectProfile(projectDir, opts.profile || 'auto', { roots: opts.roots, extraDirs: opts.extraDirs });
  if (opts.checkCache) return runCheckCache(projectDir, profileInfo, opts);
  if (opts.diff) return runDiffAudit(projectDir, profileInfo, opts);

  const providers = getProvidersForProject(projectDir, { ...opts, roots: profileInfo.roots });
  const precollected = providers.map((p) => p.collectFiles(projectDir, { roots: profileInfo.roots }));
  const fileHashes = computeFileHashes(precollected.flat());
  const gitHead = getGitHead(projectDir);
  const providerResults = providers.map((provider, i) => provider.audit({
    projectDir, toolRoot: TOOL_ROOT, profile: profileInfo.profile, roots: profileInfo.roots,
    semanticRoots: profileInfo.semanticRoots, precollectedFiles: precollected[i], opts,
  }));

  const metrics = mergeProviderMetrics(providerResults);
  const empty = metrics.files === 0;
  if (empty) { metrics.score = 0; metrics.grade = 'N/A'; }
  const previous = opts.noCache ? null : readCache(projectDir);
  const prevMetrics = previous ? previous.metrics : null;
  const resolvedReportOut = (opts.out || opts.reportPath) ? resolveCwdOut(opts.out || opts.reportPath) : null;
  const report = {
    version: 1, timestamp: new Date().toISOString(), projectDir, packageName: profileInfo.packageName,
    profile: profileInfo.profile, roots: profileInfo.roots, gitHead, empty,
    previousTimestamp: previous ? previous.updatedAt : null, metrics,
    delta: empty ? null : computeDelta(prevMetrics, metrics),
    regression: empty ? { regressed: false, reasons: [] } : checkRegression(prevMetrics, metrics),
    providers: providerResults,
  };

  let exitCode = empty ? 1 : 0;
  if (!empty && opts.failOnRegression && report.regression.regressed) exitCode = 1;
  if (!empty && typeof opts.minScore === 'number' && Number.isFinite(opts.minScore) && metrics.score < opts.minScore) exitCode = 1;
  if (!empty && opts.failOnSecrets && (metrics.criticalSecrets > 0 || metrics.trackedEnv > 0)) exitCode = 1;
  if (!empty && !opts.noSave && exitCode === 0) {
    writeCache(projectDir, {
      profile: report.profile, gitHead, fileHashes, metrics,
      lastReportPath: resolvedReportOut || (previous ? previous.lastReportPath || null : null),
    });
  }

  writeAuditOutputs(projectDir, profileInfo, report, providerResults, resolvedReportOut, opts);
  const markdown = opts.full ? formatFullMarkdown(report) : formatCompactMarkdown(report);
  return { exitCode, markdown, json: JSON.stringify(report, null, 2), report };
}

export function runMap(opts = {}) {
  const projectDir = path.resolve(opts.projectDir || opts.dir || process.cwd());
  const profileInfo = detectProfile(projectDir, opts.profile || 'auto', { roots: opts.roots, extraDirs: opts.extraDirs });
  const providers = getProvidersForProject(projectDir, { ...opts, roots: profileInfo.roots });
  const files = providers.flatMap((p) => p.collectFiles(projectDir, { roots: profileInfo.roots }));
  if (files.length === 0) {
    const msg = `No supported source files found in ${projectDir} (roots: ${profileInfo.roots.join(', ')}).\n`;
    return { exitCode: 1, mapPath: null, modules: 0, exports: 0, markdown: msg, json: JSON.stringify({ ok: false, error: msg.trim(), projectDir }, null, 2) };
  }
  const reuse = analyzeReuse(files, profileInfo.semanticRoots);
  const mapPath = opts.out ? resolveCwdOut(opts.out) : getDefaultCodeMapPath(projectDir);
  const content = formatCodeMapMarkdown(reuse.catalog, `${profileInfo.packageName} - Code Map`, { updatedAt: new Date().toISOString().slice(0, 10) });
  fs.mkdirSync(path.dirname(mapPath), { recursive: true });
  fs.writeFileSync(mapPath, content, 'utf8');
  const summary = `Code Map written: ${mapPath} (${reuse.catalog.length} modules, ${reuse.exportCount} exports)\n`;
  return {
    exitCode: 0,
    mapPath,
    modules: reuse.catalog.length,
    exports: reuse.exportCount,
    markdown: summary,
    json: JSON.stringify({ ok: true, mapPath, modules: reuse.catalog.length, exports: reuse.exportCount, projectDir }, null, 2),
  };
}

export function runCheckFiles(files, opts = {}) {
  const list = Array.isArray(files) ? files.filter(Boolean) : [];
  if (list.length === 0) return { ok: true, notices: [], criticalSecrets: [], filesChecked: 0 };

  const allProviders = listProviders();
  const explicitDir = opts.projectDir ? path.resolve(opts.projectDir) : null;
  const groups = new Map();

  for (const raw of list) {
    const base = explicitDir || process.cwd();
    const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(base, raw);
    if (!fs.existsSync(abs)) continue;
    const ext = path.extname(abs);
    const matching = allProviders.filter((p) => (p.extensions || []).includes(ext));
    if (matching.length === 0) continue;

    const projectDir = explicitDir && isInsideDir(explicitDir, abs)
      && (fs.existsSync(path.join(explicitDir, 'package.json')) || fs.existsSync(path.join(explicitDir, 'tsconfig.json')))
      ? explicitDir
      : findNearestProjectRoot(abs);
    const relToRoot = path.relative(projectDir, abs).replace(/\\/g, '/');
    if (relToRoot.split('/').some((seg) => DEFAULT_IGNORE_DIRS.has(seg))) continue;
    if (opts.roots && isIgnoredPath(relToRoot, extractAllowedDotSegments(opts.roots))) continue;

    for (const provider of matching) {
      const key = `${projectDir}::${provider.id}`;
      if (!groups.has(key)) groups.set(key, { projectDir, provider, files: [] });
      groups.get(key).files.push(abs);
    }
  }

  const notices = [];
  const criticalSecrets = [];
  let filesChecked = 0;
  for (const group of groups.values()) {
    const res = group.provider.checkFiles(group.files, { projectDir: group.projectDir, toolRoot: TOOL_ROOT, opts });
    filesChecked += res.filesChecked || 0;
    for (const n of res.notices || []) notices.push(n);
    for (const s of res.criticalSecrets || []) criticalSecrets.push(s);
  }
  const hasHardFailure = notices.some((n) => n.startsWith('[error]') || n.startsWith('[secret]'));
  return { ok: !hasHardFailure, notices, criticalSecrets, filesChecked };
}

export function runInit(projectDir, opts = {}) {
  const targetDir = path.resolve(projectDir || process.cwd());
  fs.mkdirSync(targetDir, { recursive: true });
  const mappings = [
    { src: 'presets/oxlint.base.json', dest: '.oxlintrc.json' },
    { src: 'presets/depcruise.base.cjs', dest: '.dependency-cruiser.cjs' },
    { src: 'presets/knip.base.json', dest: 'knip.json' },
  ];
  const created = [];
  const skipped = [];
  for (const item of mappings) {
    const destPath = path.join(targetDir, item.dest);
    if (fs.existsSync(destPath) && !opts.force) { skipped.push(item.dest); continue; }
    fs.copyFileSync(path.join(TOOL_ROOT, item.src), destPath);
    created.push(item.dest);
  }
  return { targetDir, created, skipped };
}
