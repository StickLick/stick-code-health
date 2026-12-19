import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function getCacheDir() {
  return process.env.STICK_CODE_HEALTH_CACHE || path.join(os.homedir(), '.cache', 'stick-code-health');
}

export function getProjectKey(projectDir) {
  const resolved = path.resolve(projectDir);
  const normalized = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 12);
  const base = path.basename(resolved).replace(/[^a-zA-Z0-9._-]+/g, '_') || 'project';
  return `${base}-${hash}`;
}

export function getCacheFilePath(projectDir) {
  return path.join(getCacheDir(), `${getProjectKey(projectDir)}.json`);
}

export function hashContent(text) {
  return crypto.createHash('sha1').update(String(text || ''), 'utf8').digest('hex');
}

export function getGitHead(projectDir) {
  const res = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: projectDir,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 5000,
  });
  if (res.status !== 0 || !res.stdout) return null;
  return res.stdout.trim() || null;
}

export function computeFileHashes(fileEntries) {
  const hashes = {};
  for (const entry of fileEntries) {
    hashes[entry.relPath] = hashContent(entry.text);
  }
  return hashes;
}

export function diffFileHashes(prevHashes, currHashes) {
  if (!prevHashes || typeof prevHashes !== 'object') {
    return { status: 'NO_BASELINE', added: [], modified: [], removed: [], changed: [] };
  }
  const added = [];
  const modified = [];
  const removed = [];
  for (const [rel, hash] of Object.entries(currHashes)) {
    if (!(rel in prevHashes)) added.push(rel);
    else if (prevHashes[rel] !== hash) modified.push(rel);
  }
  for (const rel of Object.keys(prevHashes)) {
    if (!(rel in currHashes)) removed.push(rel);
  }
  added.sort();
  modified.sort();
  removed.sort();
  const changed = [...added, ...modified];
  const status = added.length === 0 && modified.length === 0 && removed.length === 0
    ? 'UNCHANGED'
    : 'CHANGED';
  return { status, added, modified, removed, changed };
}

export function readCache(projectDir) {
  const file = getCacheFilePath(projectDir);
  try {
    if (!fs.existsSync(file)) return null;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || !data.metrics) return null;
    return data;
  } catch {
    return null;
  }
}

export function writeCache(projectDir, payload) {
  const dir = getCacheDir();
  const file = getCacheFilePath(projectDir);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const record = {
      version: 1,
      projectDir: path.resolve(projectDir),
      updatedAt: new Date().toISOString(),
      ...payload,
    };
    fs.writeFileSync(file, JSON.stringify(record, null, 2), 'utf8');
    return file;
  } catch {
    return null;
  }
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function computeHealthScore(metrics) {
  let penalty = 0;

  penalty += Math.min(30, num(metrics.tscErrors) * 4);
  penalty += Math.min(25, num(metrics.oxlintErrors) * 3);
  penalty += Math.min(12, Math.floor(num(metrics.oxlintWarns) * 0.5));
  penalty += Math.min(20, num(metrics.depcruiseErrors) * 5);
  penalty += Math.min(18, num(metrics.cycles) * 6);

  penalty += Math.min(40, num(metrics.criticalSecrets) * 20);
  penalty += Math.min(25, num(metrics.trackedEnv) * 15);
  penalty += Math.min(20, num(metrics.securitySinks) * 4);
  penalty += Math.min(20, num(metrics.auditCritical) * 10);
  penalty += Math.min(12, num(metrics.auditHigh) * 3);

  const dupPct = num(metrics.dupPercent);
  if (dupPct > 2) penalty += Math.min(15, (dupPct - 2) * 1.5);
  if (typeof metrics.godFileExcessLoc === 'number' && Number.isFinite(metrics.godFileExcessLoc)) {
    const excess = Math.max(0, metrics.godFileExcessLoc);
    if (excess > 0) penalty += Math.min(18, Math.max(1, Math.round(excess / 350)));
    const maxLoc = num(metrics.maxFileLoc);
    if (maxLoc > 1500) penalty += Math.min(4, Math.floor((maxLoc - 1500) / 1000));
  } else {
    penalty += Math.min(12, num(metrics.godFiles) * 3);
  }
  penalty += Math.min(10, Math.floor(num(metrics.godFunctions) * 0.75));
  penalty += Math.min(6, Math.floor(num(metrics.deepNesting) * 0.5));
  penalty += Math.min(15, num(metrics.leaks) * 3);
  penalty += Math.min(5, Math.floor((num(metrics.unusedFiles) + num(metrics.unusedDeps)) * 0.5));

  const score = Math.max(0, Math.min(100, Math.round(100 - penalty)));
  let grade = 'F';
  if (score >= 90) grade = 'A';
  else if (score >= 75) grade = 'B';
  else if (score >= 60) grade = 'C';
  else if (score >= 45) grade = 'D';
  return { score, grade };
}

export function computeDelta(prevMetrics, currMetrics) {
  if (!prevMetrics) return null;
  const keys = [
    'score', 'tscErrors', 'oxlintErrors', 'oxlintWarns', 'depcruiseErrors',
    'cycles', 'criticalSecrets', 'trackedEnv', 'securitySinks', 'auditCritical',
    'auditHigh', 'dupPercent', 'godFiles', 'dataFiles', 'godFileExcessLoc', 'godFnExcessLoc',
    'maxFileLoc', 'godFunctions', 'deepNesting',
    'leaks', 'leakAllocs', 'unusedFiles', 'unusedExports', 'unusedDeps',
  ];
  const delta = {};
  for (const key of keys) {
    const diff = Number((num(currMetrics[key]) - num(prevMetrics[key])).toFixed(2));
    if (diff !== 0) delta[key] = diff;
  }
  return delta;
}

const REGRESSION_RULES = [
  { key: 'criticalSecrets', label: 'critical secrets' },
  { key: 'trackedEnv', label: 'tracked .env files' },
  { key: 'tscErrors', label: 'type errors' },
  { key: 'oxlintErrors', label: 'oxlint errors' },
  { key: 'depcruiseErrors', label: 'architecture errors' },
  { key: 'cycles', label: 'circular dependencies' },
  { key: 'securitySinks', label: 'security sinks' },
  { key: 'auditCritical', label: 'critical prod CVEs' },
  { key: 'auditHigh', label: 'high prod CVEs' },
];

function checkPairedMetric(prevMetrics, currMetrics, primaryKey, primaryLabel, fallbackKey, fallbackLabel, reasons) {
  const hasPrev = typeof prevMetrics[primaryKey] === 'number' && Number.isFinite(prevMetrics[primaryKey]);
  const hasCurr = typeof currMetrics[primaryKey] === 'number' && Number.isFinite(currMetrics[primaryKey]);
  if (hasPrev && hasCurr) {
    if (currMetrics[primaryKey] > prevMetrics[primaryKey]) {
      reasons.push(`${primaryLabel}: ${prevMetrics[primaryKey]} -> ${currMetrics[primaryKey]} (+${currMetrics[primaryKey] - prevMetrics[primaryKey]})`);
    }
    return;
  }
  const prev = num(prevMetrics[fallbackKey]);
  const curr = num(currMetrics[fallbackKey]);
  if (curr > prev) reasons.push(`${fallbackLabel}: ${prev} -> ${curr} (+${curr - prev})`);
}

export function checkRegression(prevMetrics, currMetrics) {
  if (!prevMetrics || !currMetrics) return { regressed: false, reasons: [] };
  const reasons = [];
  for (const rule of REGRESSION_RULES) {
    const prev = num(prevMetrics[rule.key]);
    const curr = num(currMetrics[rule.key]);
    if (curr > prev) reasons.push(`${rule.label}: ${prev} -> ${curr} (+${curr - prev})`);
  }
  checkPairedMetric(prevMetrics, currMetrics, 'godFileExcessLoc', 'god-file excess LOC', 'godFiles', 'god-files', reasons);
  checkPairedMetric(prevMetrics, currMetrics, 'godFnExcessLoc', 'god-function excess LOC', 'godFunctions', 'god-functions', reasons);
  checkPairedMetric(prevMetrics, currMetrics, 'leakAllocs', 'resource leak allocs', 'leaks', 'resource leaks', reasons);
  const prevScore = num(prevMetrics.score);
  const currScore = num(currMetrics.score);
  if (currScore < prevScore) {
    reasons.push(`health score: ${prevScore} -> ${currScore} (${currScore - prevScore})`);
  }
  return { regressed: reasons.length > 0, reasons };
}
